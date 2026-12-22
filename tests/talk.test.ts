// The user talks to the bot (phase 05). All people here are invented.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { judgeTalk, runTalkCase, type TalkCase } from '../src/eval-talk.ts';
import { type LlmRecord, TALK_KINDS, type TalkAnswer, toTalk } from '../src/llm.ts';
import { TEXT } from '../src/messages.ts';
import { Store } from '../src/store.ts';
import { cutReply } from '../src/talk.ts';
import { draftBody, type LlmAnswer, rec, type Sent, setup, talkBody, USER, xlsx } from './fakes.ts';

type T = ReturnType<typeof setup>;
const FORWARDED = { forward_origin: { type: 'user' }, forward_date: 1 };
const last = (t: T): Sent | undefined => t.telegram.sent.at(-1);
const labels = (sent: Sent | undefined): string[] => sent?.buttons.map((b) => b.text) ?? [];
const htmls = (t: T): string[] => t.telegram.sent.map((s) => s.html);
const entries = (t: T, kind: string) =>
  t.store
    .journal()
    .filter((e) => e.kind === kind)
    .map((e) => e.data);
/** The next answers of the talk, one by one; the last one repeats. */
function talks(t: T, ...answers: Record<string, unknown>[]): void {
  t.llm.talks.length = 0;
  t.llm.talks.push(...answers.map((a) => () => talkBody(a)));
}
const stageOf = (t: T, id: string): unknown => t.portal.deals.find((d) => d.ID === id)?.STAGE_ID;

const TWO = [rec('Петренко Олег Игоревич', 'departure'), rec('Белов Иван Юрьевич', 'departure')];
const TWO_TEXT = 'Петренко Олег Игоревич выезд\n\nБелов Иван Юрьевич выезд';
/** A forwarded message with two people to move: the plan of the talk. */
async function planned(more: Parameters<typeof setup>[1] = {}, records: LlmRecord[] | LlmAnswer[] = TWO) {
  const t = setup(records, { movesEnabled: true, ...more });
  const a = t.portal.person('Петренко Олег Игоревич', '5', 'АВТОБУС');
  const b = t.portal.person('Белов Иван Юрьевич', '6', 'АВТОБУС');
  t.bot.handle(t.message({ text: TWO_TEXT, ...FORWARDED }));
  await t.bot.idle();
  return { t, a, b, plan: t.telegram.sent[0] };
}

test('routing: only a typed text that is not a lesson, a problem or a command goes to the talk', async () => {
  const t = setup([rec('Петренко Олег', 'departure')]);
  t.portal.person('Петренко Олег', '5', 'АВТОБУС');
  t.llm.drafts.push(() => draftBody({ kind: 'hint', when: 'статус в колонке «Итог»' }));
  t.bot.handle(t.message({ text: 'Петренко Олег выезд', ...FORWARDED }));
  await t.bot.idle();
  await t.sendFile(
    't.xlsx',
    xlsx([
      {
        name: 'Лист1',
        rows: [
          ['ФИО', 'Статус'],
          ['Петренко Олег', 'выезд'],
        ],
      },
    ]),
  );
  await t.say('/rules');
  await t.say('Запомни: статус в колонке «Итог»');
  await t.say('/rule');
  await t.say('статус в колонке «Итог»');
  await t.say('/problem');
  await t.say('всё не так');
  assert.equal(t.llm.talkRequests.length, 0);
  await t.say('почему так?');
  assert.equal(t.llm.talkRequests.length, 1);
});

test('work: the typed text goes to reading exactly as before the talk', async () => {
  const t = setup([rec('Петренко Олег', 'departure')]);
  t.portal.person('Петренко Олег', '5', 'АВТОБУС');
  await t.say('Петренко Олег выезд');
  const typed = htmls(t);
  const u = setup([rec('Петренко Олег', 'departure')]);
  u.portal.person('Петренко Олег', '5', 'АВТОБУС');
  u.bot.handle(u.message({ text: 'Петренко Олег выезд', ...FORWARDED }));
  await u.bot.idle();
  assert.deepEqual(typed, htmls(u));
  assert.equal(t.llm.requests[0]?.user, u.llm.requests[0]?.user);
  assert.deepEqual(entries(t, 'talk'), [{ kind: 'work' }]);
  assert.equal(entries(t, 'message').length, 1);
});

test('answer and ask: the reply is shown; the next text gets the turns', async () => {
  const { t } = await planned();
  talks(
    t,
    { kind: 'ask', reply: 'Кого из них?' },
    { kind: 'answer', reply: 'Белов Иван Юрьевич в плане на ОФОРМЛЕН.' },
  );
  await t.say('а этот?');
  assert.equal(last(t)?.html, 'Кого из них?');
  await t.say('Белов');
  assert.equal(last(t)?.html, 'Белов Иван Юрьевич в плане на ОФОРМЛЕН.');
  const user = t.llm.talkRequests.at(-1)?.user ?? '';
  assert.match(
    user,
    /\nРазговор\nПользователь: а этот\?\nБот: Кого из них\?\n\nНовый текст пользователя:\nБелов$/,
  );
  assert.deepEqual(entries(t, 'talk'), [{ kind: 'ask', text: 'а этот?' }, { kind: 'answer' }]);
  // Nothing was read again: the talk never calls Bitrix24 by itself.
  assert.equal(t.llm.requests.length, 1);
});

test('cannot: «Пока так не умею, записал на доработку.», the owner hears it', async () => {
  const t = setup([], { ownerId: 7, allowedUsers: new Set([USER, 7]) });
  talks(t, { kind: 'cannot', reply: 'Бот не умеет менять текст вопроса' });
  await t.say('пиши вопрос по-другому');
  // The reason only says again what the user asked: it is left out (fix round 05b).
  assert.equal(
    t.telegram.sent.filter((s) => s.chat === USER).at(-1)?.html,
    'Пока так не умею, записал на доработку.',
  );
  const owner = t.telegram.sent.filter((s) => s.chat === 7).map((s) => s.html);
  assert.equal(owner.length, 1);
  assert.match(owner[0] ?? '', /: не умею\n«пиши вопрос по-другому»\nОтвет бота: Пока так не умею/);
  assert.deepEqual(entries(t, 'talk'), [{ kind: 'cannot', text: 'пиши вопрос по-другому' }]);
});

test('rule: the text goes to the rule writer, then the draft', async () => {
  const t = setup([]);
  talks(t, { kind: 'rule', reply: '' });
  t.llm.drafts.push(() => draftBody({ kind: 'rule', when: 'написано «дубль»', action: 'nothing' }));
  await t.say('всегда, когда пишут "дубль", ничего не делай');
  assert.equal(t.llm.requests.at(-1)?.user, 'Урок:\nвсегда, когда пишут "дубль", ничего не делай');
  assert.match(last(t)?.html ?? '', /^Понял так:\nесли написано «дубль» → ничего не делать/);
  assert.deepEqual(labels(last(t)), ['Запомнить', 'Отмена']);
  assert.equal(entries(t, 'lesson')[0]?.from, 'talk');
  // The text of the talk is not a work message: a new rule is never tried on it.
  assert.deepEqual(t.store.lastSources(15), []);
});

test('the LLM is down for the talk: the text goes to reading', async () => {
  const t = setup([rec('Петренко Олег', 'departure')]);
  t.portal.person('Петренко Олег', '5', 'АВТОБУС');
  t.llm.talks.length = 0;
  t.llm.talks.push(() => new Response('', { status: 500 }));
  await t.say('Петренко Олег выезд');
  assert.match(last(t)?.html ?? '', /^Переведу 1/);
  // Both down: the usual text about the LLM.
  const u = setup([() => new Response('', { status: 500 })]);
  u.llm.talks.length = 0;
  u.llm.talks.push(() => new Response('', { status: 500 }));
  await u.say('что там?');
  assert.equal(last(u)?.html, TEXT.llmDown);
});

test('a reply that says something was done is replaced; «не перевёл» is not', async () => {
  const { t } = await planned();
  talks(t, { kind: 'answer', reply: 'Готово, перевёл Белова Ивана Юрьевича.' });
  await t.say('переведи Белова');
  assert.equal(last(t)?.html, TEXT.talkUnclear);
  const lines = t.lines.filter((l) => l.includes('talk_claim'));
  assert.equal(lines.length, 1);
  assert.doesNotMatch(t.lines.join('\n'), /Белов|переведи/);
  for (const reply of ['Сохранил правило.', 'Запомнил.', 'Удалил его.', 'Сделка переведено.']) {
    talks(t, { kind: 'cannot', reply });
    await t.say('сделай');
    assert.equal(last(t)?.html, TEXT.talkUnclear, reply);
  }
  talks(t, { kind: 'answer', reply: 'Белова не перевёл: в плане он ждёт кнопку.' });
  await t.say('почему Белова не перевёл?');
  assert.equal(last(t)?.html, 'Белова не перевёл: в плане он ждёт кнопку.');
});

test('a long reply is cut at a sentence', () => {
  const long = `${'Очень длинное предложение. '.repeat(30)}Конец`;
  const cut = cutReply(long);
  assert.ok(cut.length <= 600);
  assert.ok(cut.endsWith('предложение.'));
  assert.equal(cutReply('а'.repeat(700)).length, 600);
});

test('the request: the rules, the plan, at most 6 turns younger than 2 hours; nothing of it in the logs', async () => {
  let now = Date.now();
  const store = new Store(':memory:', () => now);
  const { t } = await planned({ store });
  t.rule('статус «вышел на линию»', 'WON');
  t.rule('в таблицах статус в колонке «Итог»', null);
  talks(t, { kind: 'answer', reply: 'Хорошо.' });
  await t.say('старый текст');
  now += 2 * 3600 * 1000 + 1;
  for (let i = 1; i <= 5; i++) await t.say(`текст ${i}`);
  const request = t.llm.talkRequests.at(-1);
  const user = request?.user ?? '';
  const system = request?.system ?? '';
  const headers = request?.headers ?? {};
  assert.ok(system.startsWith('Ты помогаешь боту кадрового агентства разговаривать'));
  assert.equal(headers['x-data-logging-enabled'], 'false');
  assert.ok(user.startsWith('Что умеет бот. Больше он не умеет ничего.'));
  assert.ok(user.includes('\nПравило 1: если статус «вышел на линию» → РАБОТАЕТ, любой офис\n'));
  assert.ok(user.includes('\nПодсказка 2: в таблицах статус в колонке «Итог»\n'));
  assert.ok(user.includes('\nВстроенные правила\n• в блоке есть слово «выезд» → ОФОРМЛЕН, офис АВТОБУС\n'));
  assert.ok(
    user.includes(
      '\nПоследний план\n1. Петренко Олег Игоревич: хочу перевести в ОФОРМЛЕН, сейчас ПРИГЛАШЕН, офис АВТОБУС\n' +
        '2. Белов Иван Юрьевич: хочу перевести в ОФОРМЛЕН, сейчас ЕДЕТ, офис АВТОБУС\nРежим: по кнопке.\n',
    ),
  );
  const turns = user.match(/^(Пользователь|Бот): .*$/gm) ?? [];
  assert.deepEqual(turns, [
    'Пользователь: текст 2',
    'Бот: Хорошо.',
    'Пользователь: текст 3',
    'Бот: Хорошо.',
    'Пользователь: текст 4',
    'Бот: Хорошо.',
  ]);
  assert.ok(!user.includes('старый текст'));
  assert.doesNotMatch(t.lines.join('\n'), /Петренко|текст \d|вышел на линию/);
});

test('change: «Понял так» with buttons; leave out before the move, the plan counts again', async () => {
  const { t, a, plan } = await planned();
  assert.deepEqual(labels(plan), ['Перевести 2', 'Что-то не так']);
  talks(t, { kind: 'change', reply: '', changes: [{ person: 2, stage: 'leave_out' }] });
  await t.say('Белова не надо');
  const confirm = last(t);
  assert.equal(confirm?.html, 'Понял так:\n• Белов Иван Юрьевич: не трогать');
  assert.deepEqual(labels(confirm), ['Да, так', 'Нет']);
  // Nothing is changed before «Да, так».
  assert.deepEqual(labels(t.telegram.sent[0]), ['Перевести 2', 'Что-то не так']);
  await t.press(confirm, 'Да, так');
  assert.equal(t.telegram.sent.find((s) => s.id === confirm?.id)?.html, `${confirm?.html}\n\nОтвет: Да, так`);
  const edited = t.telegram.sent[0];
  assert.match(edited?.html ?? '', /^Переведу 1, вопросов: 0/);
  assert.doesNotMatch(edited?.html ?? '', /Белов/);
  assert.deepEqual(labels(edited), ['Перевести 1', 'Что-то не так']);
  await t.press(edited, 'Перевести 1');
  assert.equal(stageOf(t, a), '7');
  assert.equal(t.portal.updates.length, 1);
  assert.deepEqual(entries(t, 'talk').at(-1), { kind: 'change', changes: 1, change: 1, confirmed: true });
});

test('change: leave out after the move changes nothing', async () => {
  const { t, plan } = await planned();
  await t.press(plan, 'Перевести 2');
  talks(t, { kind: 'change', reply: '', changes: [{ person: 2, stage: 'leave_out' }] });
  await t.say('Белова не надо было');
  const result = t.telegram.sent[0]?.html;
  await t.press(last(t), 'Да, так');
  assert.equal(
    last(t)?.html,
    'Понял так:\n• Белов Иван Юрьевич: не трогать\n\nОтвет: Да, так\n' +
      'Белов Иван Юрьевич: уже переведено, вернуть можно кнопкой «Вернуть как было» под результатом.',
  );
  assert.equal(t.telegram.sent[0]?.html, result);
  assert.equal(t.portal.updates.length, 2);
});

test('change: another stage for a moved item; the result waits for the button in the auto mode; «Всегда так» is offered', async () => {
  const t = setup([rec('Белов Иван Юрьевич', 'departure')], { movesEnabled: true });
  t.store.setOption('mode', 'auto');
  const b = t.portal.person('Белов Иван Юрьевич', '6', 'АВТОБУС');
  t.bot.handle(t.message({ text: 'Белов Иван Юрьевич выезд', ...FORWARDED }));
  await t.bot.idle();
  assert.equal(stageOf(t, b), '7');
  talks(t, { kind: 'change', reply: '', changes: [{ person: 1, stage: 'working' }] });
  await t.say('Белов не оформлен, а работает');
  assert.ok(t.llm.talkRequests[0]?.user.includes('1. Белов Иван Юрьевич: переведено в ОФОРМЛЕН\n'));
  assert.equal(last(t)?.html, 'Понял так:\n• Белов Иван Юрьевич: РАБОТАЕТ вместо ОФОРМЛЕН');
  await t.press(last(t), 'Да, так');
  const small = t.telegram.sent.find((s) => /^Переведу 1, вопросов: 0.*РАБОТАЕТ.*Белов/s.test(s.html));
  assert.ok(small, htmls(t).join('\n---\n'));
  assert.deepEqual(labels(small), ['Перевести 1', 'Что-то не так']);
  assert.equal(stageOf(t, b), '7');
  assert.equal(last(t)?.html, 'Белов Иван Юрьевич → РАБОТАЕТ. Делать так всегда, когда написано так же?');
  assert.deepEqual(labels(last(t)), ['Только сейчас', 'Всегда так']);
  t.llm.drafts.push(() => draftBody({ kind: 'rule', when: 'в блоке слово «выезд»', action: 'working' }));
  await t.press(last(t), 'Всегда так');
  const lesson = t.llm.requests.find((r) => r.user.startsWith('Урок:\nПользователь выбрал стадию РАБОТАЕТ'));
  assert.ok(lesson?.user.includes('Белов Иван Юрьевич выезд'));
  await t.press(small, 'Перевести 1');
  assert.equal(stageOf(t, b), 'WON');
});

test('change: a stage for an item not moved yet takes it out of the plan', async () => {
  const { t, a } = await planned();
  talks(t, { kind: 'change', reply: '', changes: [{ person: 1, stage: 'working' }] });
  await t.say('Петренко не оформлен, а работает');
  await t.press(last(t), 'Да, так');
  assert.match(t.telegram.sent[0]?.html ?? '', /^Переведу 1, вопросов: 0/);
  assert.doesNotMatch(t.telegram.sent[0]?.html ?? '', /Петренко/);
  const small = t.telegram.sent.find((s) =>
    /^Переведу 1, вопросов: 0\n\n<b>РАБОТАЕТ<\/b>\n1\. Петренко/.test(s.html),
  );
  assert.ok(small);
  await t.press(small, 'Перевести 1');
  assert.equal(stageOf(t, a), 'WON');
});

test('change: a person of «Без изменений» and a person with an open question; two changes in one text', async () => {
  const t = setup([rec('Зорин Глеб', 'transfer'), rec('Лужин Пётр Ильич', 'unknown')], {
    movesEnabled: true,
  });
  const z = t.portal.person('Зорин Глеб', '5', 'АВТОБУС');
  const l = t.portal.person('Лужин Пётр Ильич', '5', '2_МСК');
  t.bot.handle(t.message({ text: 'Зорин Глеб перевод на Озон\n\nЛужин Пётр Ильич\nКюне', ...FORWARDED }));
  await t.bot.idle();
  const question = t.telegram.sent[1];
  assert.match(question?.html ?? '', /Лужин Пётр Ильич: что сделать/);
  talks(t, {
    kind: 'change',
    reply: '',
    changes: [
      { person: 1, stage: 'registered' },
      { person: 2, stage: 'not_registered' },
    ],
  });
  await t.say('Зорин оформлен, Лужин не оформлен');
  assert.ok(t.llm.talkRequests[0]?.user.includes('1. Зорин Глеб: без изменений: перевод на другой объект\n'));
  assert.ok(t.llm.talkRequests[0]?.user.includes('2. Лужин Пётр Ильич: вопрос: Не понял, что с человеком'));
  assert.ok(t.llm.talkRequests[0]?.user.includes('\nТекст о человеке:\n> Лужин Пётр Ильич\n> Кюне\n'));
  assert.equal(last(t)?.html, 'Понял так:\n• Зорин Глеб: ОФОРМЛЕН\n• Лужин Пётр Ильич: НЕ ОФОРМЛЕН');
  await t.press(last(t), 'Да, так');
  assert.match(t.telegram.sent[1]?.html ?? '', /\n\nОтвет: НЕ ОФОРМЛЕН$/);
  // The old buttons of the question do nothing now.
  await t.press(question, 'Оформлен');
  assert.equal(t.telegram.toasts.at(-1), TEXT.answered);
  const small = t.telegram.sent.find((s) => s.html.startsWith('Переведу 2, вопросов: 0'));
  assert.ok(small, htmls(t).join('\n---\n'));
  await t.press(small, 'Перевести 2');
  assert.equal(stageOf(t, z), '7');
  assert.equal(stageOf(t, l), '14');
});

test('change: an unknown number, «Нет», a double press, no plan of the last day', async () => {
  let now = Date.now();
  const store = new Store(':memory:', () => now);
  const { t } = await planned({ store });
  talks(t, { kind: 'change', reply: '', changes: [{ person: 9, stage: 'working' }] });
  await t.say('Сидорова работает');
  assert.equal(last(t)?.html, TEXT.talkNotInPlan);
  assert.equal(entries(t, 'talk').at(-1)?.kind, 'ask');

  talks(t, { kind: 'change', reply: '', changes: [{ person: 1, stage: 'leave_out' }] });
  await t.say('Петренко не надо');
  const confirm = last(t);
  await t.press(confirm, 'Нет');
  assert.equal(t.telegram.sent.find((s) => s.id === confirm?.id)?.html, `${confirm?.html}\n\nОтвет: Нет`);
  await t.press(confirm, 'Да, так');
  assert.equal(t.telegram.toasts.at(-1), TEXT.answered);
  assert.match(t.telegram.sent[0]?.html ?? '', /^Переведу 2/);
  assert.equal(entries(t, 'talk').at(-1)?.confirmed, false);

  now += 24 * 3600 * 1000 + 1;
  await t.say('Петренко не надо');
  assert.ok(t.llm.talkRequests.at(-1)?.user.includes('Последний план\nЗа последние сутки плана нет.'));
  assert.equal(last(t)?.html, TEXT.planExpired);
});

test('the report: «Разговор» with the kinds and every «не умею» and «переспросил»', async () => {
  const t = setup([]);
  talks(
    t,
    { kind: 'cannot', reply: 'Бот не умеет звонить' },
    { kind: 'ask', reply: 'Что сделать?' },
    { kind: 'answer', reply: 'Да.' },
  );
  await t.say('позвони Петренко');
  await t.say('ну это');
  await t.say('есть правила?');
  await t.say('/report');
  const report = last(t)?.html ?? '';
  assert.match(report, /\n\nРазговор\nТекстов: 3 · ответ 1 · переспросил 1 · не умею 1\n/);
  assert.match(report, /\n• \d\d\.\d\d не умею: «позвони Петренко»\n• \d\d\.\d\d переспросил: «ну это»/);
});

test('/help says that the user may write in plain words', () => {
  assert.ok(
    TEXT.help.includes(
      'Можно писать мне обычными словами: спросить про последний план, поправить его или объяснить, как делать.',
    ),
  );
});

test('eval-talk: the example cases are valid, a model that answers them right gets all correct', async () => {
  const cases = JSON.parse(readFileSync('docs/llm/talk-cases.example.json', 'utf8')) as TalkCase[];
  assert.equal(cases.length, 33);
  for (const c of cases) {
    const people = [...(c.plan ?? []), ...(c.waiting ?? [])];
    for (const { person } of c.expected.changes ?? []) assert.ok(people[person - 1], c.name);
    const right = async (user: string): Promise<TalkAnswer> => {
      assert.ok(user.endsWith(`Новый текст пользователя:\n${c.text}`));
      return toTalk({
        kind: c.expected.kind,
        reply: 'Хорошо.',
        changes: (c.expected.changes ?? []).map((ch) => ({ name: '', ...ch })),
        phrase: c.expected.phrase ?? '',
        text: '',
      }) as TalkAnswer;
    };
    assert.deepEqual(await runTalkCase(c, right), { kindOk: true, changesOk: true, broken: [] }, c.name);
  }
  const [first] = cases;
  if (!first) return;
  const wrong = judgeTalk(first, { kind: 'answer', reply: 'Перевёл.', changes: [], phrase: '', text: '' });
  assert.deepEqual(wrong, { kindOk: false, changesOk: true, broken: ['claims an action («Перевёл»)'] });
});

test('the talk: the code checks the same schema that is sent to the LLM', () => {
  const schema = JSON.parse(readFileSync('docs/llm/talk-schema.json', 'utf8'));
  assert.deepEqual(schema.properties.kind.enum, [...TALK_KINDS]);
  const item = schema.properties.changes.items;
  assert.deepEqual(item.properties.stage.enum, [
    'registered',
    'not_registered',
    'working',
    'not_working',
    'leave_out',
    'same',
  ]);
  const good = {
    kind: 'change',
    reply: '',
    changes: [{ person: 1, stage: 'leave_out', name: '' }],
    phrase: '',
    text: '',
  };
  assert.deepEqual([...schema.required].sort(), Object.keys(good).sort());
  assert.deepEqual([...item.required].sort(), ['name', 'person', 'stage']);
  assert.deepEqual(toTalk(good)?.changes, [{ person: 1, stage: 'out', name: '' }]);
  const same = { ...good, changes: [{ person: 2, stage: 'same', name: 'Петренков Олег' }] };
  assert.deepEqual(toTalk(same)?.changes, [{ person: 2, stage: 'same', name: 'Петренков Олег' }]);
  for (const bad of [
    { kind: 'move' },
    { reply: null },
    { phrase: null },
    { text: 1 },
    { changes: [{ person: '1', stage: 'working', name: '' }] },
    { changes: [{ person: 1, stage: 'ПРИГЛАШЕН', name: '' }] },
    { changes: [{ person: 1, stage: 'toString', name: '' }] },
    { changes: [{ person: 1, stage: 'working' }] },
    { changes: [{ person: 1, stage: 'working', name: 'Петренко', office: '1_' }] },
    { more: 1 },
  ]) {
    assert.equal(toTalk({ ...good, ...bad }), undefined, JSON.stringify(bad));
  }
});
