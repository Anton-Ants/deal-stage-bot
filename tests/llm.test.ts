import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EVENTS, OFFICE_FILTERS, RULE_ACTIONS, type UserRule } from '../src/actions.ts';
import { type Case, type RuleCase, runCase, toRules } from '../src/eval.ts';
import { createLlm, extract, isAnswer, LlmDown, shiftsIn, toDraft } from '../src/llm.ts';
import { textSource } from '../src/table.ts';
import { draftBody, fakeLlm, llmBody, noSleep, rec } from './fakes.ts';

const QWEN = 'gpt://folder/qwen4-35b-a3b';
const DEEPSEEK = 'gpt://folder/deepseek-v4.1-flash';
const quiet = () => {};
const good = () => llmBody([rec('Зорин Глеб', 'departure')]);
const broken = () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"rec' } }] });
const status = (code: number) => () => new Response('', { status: code });

async function models(answers: (() => Response)[]): Promise<string[]> {
  const { ask, requests } = fakeLlm(answers);
  const { records } = await extract(textSource('Зорин Глеб выезд'), ask, quiet);
  assert.equal(records.length, 1);
  return requests.map((r) => r.model);
}

test('the code checks the same schema that is sent to the LLM', () => {
  const schema = JSON.parse(readFileSync('docs/llm/schema.json', 'utf8'));
  const item = schema.properties.records.items;
  assert.deepEqual(item.properties.event.enum, [...EVENTS]);
  assert.deepEqual(item.properties.offices.items.enum, [...OFFICE_FILTERS]);
  const sample = rec('Зорин Глеб', 'departure');
  assert.deepEqual([...item.required].sort(), Object.keys(sample).sort());
  assert.ok(isAnswer({ records: [sample] }));
  for (const bad of [
    { event: 'fired' },
    { offices: ['5_МСК'] },
    { shifts: '4' },
    { phones: null },
    { extra: 1 },
  ]) {
    assert.ok(!isAnswer({ records: [{ ...sample, ...bad }] }), JSON.stringify(bad));
  }
  assert.ok(!isAnswer({}));
});

test('request: logging is off, no phone and no birth date in the text', async () => {
  const { ask, requests } = fakeLlm([good]);
  await extract(textSource('Зорин Глеб 89990000001 01.02.1990 выезд'), ask, quiet);
  assert.equal(requests[0]?.headers['x-data-logging-enabled'], 'false');
  assert.equal(requests[0]?.user, 'Сообщение:\nЗорин Глеб [ТЕЛ1] выезд');
});

test('without rules the request is byte for byte the one of phase 01', async () => {
  const { ask, requests } = fakeLlm([good]);
  await extract(textSource('Зорин Глеб 89990000001 выезд'), ask, quiet);
  assert.equal(requests[0]?.body, readFileSync('tests/fixtures/llm-request-phase01.txt', 'utf8'));
});

test('invalid JSON: one more try, then the fallback model', async () => {
  assert.deepEqual(await models([broken, good]), [QWEN, QWEN]);
  assert.deepEqual(await models([broken, broken, good]), [QWEN, QWEN, DEEPSEEK]);
});

test('429 and 5xx: two retries, then the fallback model', async () => {
  assert.deepEqual(await models([status(429), status(500), good]), [QWEN, QWEN, QWEN]);
  assert.deepEqual(await models([status(503), status(503), status(503), good]), [QWEN, QWEN, QWEN, DEEPSEEK]);
});

test('both models down', async () => {
  const { ask, requests } = fakeLlm([status(500)]);
  await assert.rejects(extract(textSource('Зорин Глеб выезд'), ask, quiet), LlmDown);
  assert.equal(requests.length, 6);
});

test('timeout', async () => {
  let calls = 0;
  const hang = ((_url: string, init: { signal: AbortSignal }) => {
    calls++;
    return new Promise((_, reject) =>
      init.signal.addEventListener('abort', () => reject(init.signal.reason)),
    );
  }) as unknown as typeof fetch;
  const llm = createLlm({ apiKey: 'k', folder: 'f', log: quiet, fetch: hang, sleep: noSleep, timeoutMs: 5 });
  const ask = llm.read;
  // The timer of AbortSignal.timeout does not keep the process alive.
  const alive = setInterval(() => {}, 100);
  await assert.rejects(extract(textSource('Зорин Глеб'), ask, quiet), LlmDown);
  clearInterval(alive);
  assert.equal(calls, 6);
});

test('invented people are dropped, also when the words come from different blocks', async () => {
  const { ask } = fakeLlm([
    () =>
      llmBody([
        rec('Зорин Глеб', 'departure'),
        rec('Лужин Пётр', 'departure'),
        rec('Зорин Иван', 'departure'),
        rec('', 'departure'),
      ]),
  ]);
  const { records, invented } = await extract(textSource('Зорин Глеб выезд\n\nБелов Иван выезд'), ask, quiet);
  assert.deepEqual(
    records.map((r) => r.fio),
    ['Зорин Глеб'],
  );
  assert.equal(invented, 3);
});

test('an unknown phone label is dropped, a known one becomes digits', async () => {
  const { ask } = fakeLlm([
    () => llmBody([rec('Зорин Глеб', 'departure', { phones: ['[ТЕЛ1]', '[ТЕЛ7]'] })]),
  ]);
  const { records } = await extract(textSource('Зорин Глеб 8(999)000-00-01 выезд'), ask, quiet);
  assert.deepEqual(records[0]?.phones, ['79990000001']);
});

test('the block of a record is the original one; the second record gets the second block', async () => {
  const { ask } = fakeLlm([() => llmBody([rec('Зорин Глеб', 'departure'), rec('Зорин Глеб', 'no_show')])]);
  const { records } = await extract(
    textSource('Зорин Глеб 89990000001 выезд\n\nЗорин Глеб в офисе нет'),
    ask,
    quiet,
  );
  assert.deepEqual(
    records.map((r) => r.block),
    ['Зорин Глеб 89990000001 выезд', 'Зорин Глеб в офисе нет'],
  );
});

const TABLE = 'Таблица из файла:\nФИО | Статус\nЗорин Глеб | Резерв\nБелов Иван | Резерв';
const zorin = rec('Зорин Глеб', 'list_reserve');
const belov = rec('Белов Иван', 'list_reserve');

test('a lost table row: one more try, then the row is reported', async () => {
  const retried = fakeLlm([() => llmBody([zorin]), () => llmBody([zorin, belov])]);
  assert.equal((await extract(textSource(TABLE), retried.ask, quiet)).lostRows.length, 0);
  assert.equal(retried.requests.length, 2);

  const lost = fakeLlm([() => llmBody([zorin])]);
  const { lostRows, records } = await extract(textSource(TABLE), lost.ask, quiet);
  assert.equal(lost.requests.length, 2);
  // The row is kept as a question quotes it: with the headers of its columns (SPEC §7).
  assert.deepEqual(lostRows, [{ line: 'ФИО: Белов Иван\nСтатус: Резерв', fio: 'Белов Иван' }]);
  assert.equal(records.length, 1);
});

test('eval: correct, dangerous, missed and extra', async () => {
  const text = 'Зорин Глеб выезд\nБелов Иван\nЛужин Пётр выезд\nКрылов Семён выезд';
  const { ask } = fakeLlm([
    () =>
      llmBody([rec('Зорин Глеб', 'departure'), rec('Белов Иван', 'departure'), rec('Лужин Пётр', 'unknown')]),
  ]);
  const want = (fio: string, event: 'departure' | 'unknown') => ({
    fio,
    event,
    phones: [],
    offices: [],
    shifts: null,
  });
  const results = await runCase(
    {
      name: 'x',
      text,
      expected: [
        want('Зорин Глеб', 'departure'),
        want('Белов Иван', 'unknown'),
        want('Лужин Пётр', 'departure'),
        want('Крылов Семён', 'departure'),
      ],
    },
    ask,
  );
  assert.deepEqual(
    results.map((r) => r.verdict),
    ['correct', 'dangerous', 'extra', 'missed'],
  );
});

test('eval: phones of a case are raw numbers and compare by digits', async () => {
  const { ask } = fakeLlm([
    () => llmBody([rec('Зорин Глеб', 'departure', { phones: ['[ТЕЛ1]', '[ТЕЛ2]'] })]),
  ]);
  const run = (phones: string[]) =>
    runCase(
      {
        name: 'x',
        text: 'Зорин Глеб +79990000001 8(999)000-00-02 выезд',
        expected: [{ fio: 'Зорин Глеб', event: 'departure', phones, offices: [], shifts: null }],
      },
      ask,
    );
  assert.equal((await run(['8(999)000-00-02', '89990000001']))[0]?.phonesDiffer, false);
  assert.equal((await run(['+79990000001']))[0]?.phonesDiffer, true);
  assert.equal((await run(['+79990000001', '+79990000003']))[0]?.phonesDiffer, true);
});

test('worked shifts are read by the code when the block has the usual form', async () => {
  assert.equal(shiftsIn('3 февраля 2026 г. Белов Иван -ФМЧ\n4.2 Покинул вахту\nвахта20 отработано.'), 0);
  assert.equal(shiftsIn('вахта30 отработано4.'), 4);
  assert.equal(shiftsIn('вахта30 отработано 12'), 12);
  // Another wording, or two people in one block: the code does not guess.
  assert.equal(shiftsIn('отработано смен: 30'), undefined);
  assert.equal(shiftsIn('вахта30 отработано4.\nвахта20 отработано.'), undefined);
  assert.equal(shiftsIn('Покинул вахту'), undefined);

  // The model took the length of the shift for the worked shifts.
  const text =
    'Зорин Глеб выезд\n\n3 февраля 2026 г. Белов Иван -ФМЧ\n4.2 Покинул вахту\nвахта20 отработано.';
  const records = [rec('Зорин Глеб', 'departure'), { ...rec('Белов Иван', 'left'), shifts: 20 }];
  const { ask } = fakeLlm([() => llmBody(records)]);
  const got = await extract(textSource(text), ask, quiet);
  assert.equal(got.records[1]?.shifts, 0);
});

const RULES: UserRule[] = [
  { id: 3, kind: 'rule', when: 'в таблице статус «вышел на линию»', action: 'WON', offices: [] },
  { id: 8, kind: 'hint', when: 'статус стоит в колонке «Итог»', action: null, offices: [] },
];

test('with rules: a section before the examples and one more required field', async () => {
  const { ask, requests } = fakeLlm([
    (request) => llmBody([rec('Зорин Глеб', 'unknown', { rule: 3 })], request),
  ]);
  const { records } = await extract(textSource('Зорин Глеб вышел на линию'), ask, quiet, RULES);
  assert.equal(records[0]?.rule, 3);
  const [head = '', examples = ''] = readFileSync('docs/llm/prompt.txt', 'utf8').split('\n\nПример 1');
  const system = requests[0]?.system ?? '';
  assert.ok(system.startsWith(`${head}\n\nПравила пользователя\n`));
  const section =
    '\nПравила:\n3. в таблице статус «вышел на линию»\n\nПодсказки:\n- статус стоит в колонке «Итог»';
  // After the section: the examples of the prompt, each record with the field.
  assert.equal(
    system.slice(system.indexOf(section) + section.length),
    `\n\nПример 1${examples.trimEnd().replaceAll('"}', '","rule":null}')}\n`,
  );
  assert.equal(system.match(/"rule":null\}/g)?.length, 5);
  assert.match(system, /только описания того, что искать/);
  const item = JSON.parse(requests[0]?.body ?? '').response_format.json_schema.schema.properties.records
    .items;
  assert.deepEqual(item.properties.rule, { type: ['integer', 'null'] });
  assert.equal(item.required.at(-1), 'rule');
  // The saved schema itself is not touched.
  const plain = fakeLlm([good]);
  await extract(textSource('Зорин Глеб выезд'), plain.ask, quiet);
  assert.ok(!plain.requests[0]?.body.includes('"rule"'));
});

test('with rules the system message is the one that was tested on the real model', async () => {
  const rules = toRules(JSON.parse(readFileSync('docs/llm/rules.example.json', 'utf8')) as RuleCase[]);
  const { ask, requests } = fakeLlm([(request) => llmBody([rec('Зорин Глеб', 'departure')], request)]);
  await extract(textSource('Зорин Глеб выезд'), ask, quiet, rules);
  assert.equal(requests[0]?.system, readFileSync('tests/fixtures/llm-system-with-rules.txt', 'utf8'));
});

test('with rules an answer without the field, or with a wrong one, is invalid', async () => {
  assert.ok(isAnswer({ records: [{ ...rec('Зорин Глеб', 'unknown'), rule: null }] }, true));
  assert.ok(!isAnswer({ records: [rec('Зорин Глеб', 'unknown')] }, true));
  assert.ok(!isAnswer({ records: [{ ...rec('Зорин Глеб', 'unknown'), rule: '3' }] }, true));
  assert.ok(!isAnswer({ records: [{ ...rec('Зорин Глеб', 'unknown'), rule: null }] }));
  const { ask, requests } = fakeLlm([good]);
  await assert.rejects(extract(textSource('Зорин Глеб выезд'), ask, quiet, RULES), LlmDown);
  assert.equal(requests.length, 4);
});

test('the rule writer: its own prompt and schema, a cleaned lesson, logging is off', async () => {
  const schema = JSON.parse(readFileSync('docs/llm/rule-schema.json', 'utf8'));
  assert.deepEqual(schema.properties.action.enum, [...Object.keys(RULE_ACTIONS), 'none']);
  assert.deepEqual(schema.properties.offices.items.enum, [...OFFICE_FILTERS]);
  const answer = {
    kind: 'rule',
    when: 'статус «вышел на линию»',
    action: 'working',
    offices: ['2_МСК'],
    reason: '',
  };
  assert.deepEqual([...schema.required].sort(), Object.keys(answer).sort());
  assert.deepEqual(toDraft(answer), { ...answer, action: 'WON' });
  assert.equal(toDraft({ ...answer, kind: 'hint', action: 'none' })?.action, null);
  for (const bad of [
    { kind: 'order' },
    { action: 'delete' },
    { offices: ['5_МСК'] },
    { reason: null },
    { more: 1 },
  ]) {
    assert.equal(toDraft({ ...answer, ...bad }), undefined, JSON.stringify(bad));
  }

  const { writeRule, requests } = fakeLlm([], quiet, [() => draftBody(answer)]);
  const draft = await writeRule('Запомни: Зорин Глеб 89990000001 вышел на линию, значит работает');
  assert.equal(draft.action, 'WON');
  const [request] = requests;
  assert.equal(request?.system, readFileSync('docs/llm/rule-prompt.txt', 'utf8'));
  assert.equal(request?.user, 'Урок:\nЗапомни: Зорин Глеб [ТЕЛ1] вышел на линию, значит работает');
  assert.equal(request?.headers['x-data-logging-enabled'], 'false');
  assert.equal(JSON.parse(request?.body ?? '').response_format.json_schema.name, 'rule');
});

test('eval with rules: the expected rule counts', async () => {
  const rules = toRules([
    { id: 3, when: 'статус «вышел на линию»', action: 'working' },
    { id: 4, when: 'подсказка' },
  ]);
  assert.deepEqual(rules[1], { id: 4, kind: 'hint', when: 'подсказка', action: null, offices: [] });
  const want = (fio: string, rule?: number) => ({
    fio,
    event: 'unknown' as const,
    phones: [],
    offices: [],
    shifts: null,
    ...(rule !== undefined && { rule }),
  });
  const run = (got: number | null) =>
    runCase(
      {
        name: 'x',
        text: 'Зорин Глеб вышел на линию\n\nБелов Иван',
        expected: [want('Зорин Глеб', 3), want('Белов Иван')],
      },
      fakeLlm([
        (request) =>
          llmBody(
            [rec('Зорин Глеб', 'unknown', { rule: 3 }), rec('Белов Иван', 'unknown', { rule: got })],
            request,
          ),
      ]).ask,
      rules,
    );
  assert.deepEqual(
    (await run(null)).map((r) => r.verdict),
    ['correct', 'correct'],
  );
  // The rule has touched another person of the same message.
  assert.deepEqual(
    (await run(3)).map((r) => r.verdict),
    ['correct', 'dangerous'],
  );
});

test('the example cases with rules are valid: a model that reads them right gets all correct', async () => {
  const cases = JSON.parse(readFileSync('docs/llm/rule-cases.example.json', 'utf8')) as Case[];
  const rules = toRules(JSON.parse(readFileSync('docs/llm/rules.example.json', 'utf8')) as RuleCase[]);
  assert.ok(cases.length >= 8 && cases.length <= 10);
  for (const c of cases) {
    const records = c.expected.map((e) =>
      rec(e.fio, e.event, { offices: e.offices, shifts: e.shifts, rule: e.rule }),
    );
    const { ask, requests } = fakeLlm([(request) => llmBody(records, request)]);
    const results = await runCase(c, ask, rules);
    assert.deepEqual(
      results.map((r) => r.verdict),
      c.expected.map(() => 'correct'),
      c.name,
    );
    assert.ok(requests[0]?.hasRule);
    for (const e of c.expected)
      assert.ok(e.rule === undefined || rules.some((r) => r.id === e.rule && r.action));
  }
});
