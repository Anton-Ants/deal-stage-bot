// Fix round 05b: «не нашёл сделку», «искать как …», «ждут ОС», the words of the user. All people here are invented.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cannotTalk, noDealOf, PHRASES, TEXT, wordingProblem } from '../src/messages.ts';
import { renderReport } from '../src/report.ts';
import { Store } from '../src/store.ts';
import type { WaitData } from '../src/talk.ts';
import { rec, type Sent, setup, talkBody } from './fakes.ts';

type T = ReturnType<typeof setup>;
const FORWARDED = { forward_origin: { type: 'user' }, forward_date: 1 };
const last = (t: T): Sent | undefined => t.telegram.sent.at(-1);
const labels = (sent: Sent | undefined): string[] => sent?.buttons.map((b) => b.text) ?? [];
const htmls = (t: T): string[] => t.telegram.sent.map((s) => s.html);
/** The next answers of the talk, one by one; the last one repeats. */
function talks(t: T, ...answers: Record<string, unknown>[]): void {
  t.llm.talks.length = 0;
  t.llm.talks.push(...answers.map((a) => () => talkBody(a)));
}
const named = (person: number, name: string, stage = 'same') => ({
  kind: 'change',
  reply: '',
  changes: [{ person, stage, name }],
});
async function forward(t: T, text: string): Promise<void> {
  t.bot.handle(t.message({ text, ...FORWARDED }));
  await t.bot.idle();
}
const entries = (t: T, kind: string) =>
  t.store
    .journal()
    .filter((e) => e.kind === kind)
    .map((e) => e.data);

test('R05-2: «не нашёл сделку» in three forms; counted by its kind, old plans and journal entries too', async () => {
  const t = setup([
    rec('Петренко Олег Игоревич', 'departure'),
    rec('Белов Иван Юрьевич', 'departure'),
    rec('Зорин Глеб Олегович', 'departure'),
  ]);
  t.portal.contact('Белов', 'Иван', 'Юрьевич');
  t.portal.person('Зорин Глеб Олегович', '16', 'АВТОБУС');
  t.bot.handle(
    t.message({
      text: 'Петренко Олег Игоревич\nБелов Иван Юрьевич\nЗорин Глеб Олегович\nвыезд',
      ...FORWARDED,
    }),
  );
  await t.bot.idle();
  const html = t.telegram.sent[0]?.html ?? '';
  assert.ok(html.includes('\nПетренко Олег Игоревич: не нашёл сделку: такого человека в CRM нет\n'), html);
  assert.ok(html.includes('\nБелов Иван Юрьевич: не нашёл сделку\n'), html);
  assert.match(
    html,
    /\nЗорин Глеб Олегович: не нашёл сделку в ПРИГЛАШЕН или ЕДЕТ, есть: АВТОБУС, ОТКАЗ · <a /,
  );
  assert.deepEqual(
    { ...entries(t, 'message')[0], ms: 0 },
    {
      people: 3,
      items: 0,
      unchanged: 2,
      questions: 0,
      notFound: 1,
      table: false,
      ms: 0,
    },
  );
  // A plan of the days before keeps only the old text.
  assert.equal(noDealOf({ note: 'не найден в CRM' }), 'missing');
  assert.equal(noDealOf({ note: 'нет подходящей сделки' }), 'noDeal');
  assert.equal(noDealOf({ note: 'нет сделки в ПРИГЛАШЕН или ЕДЕТ, есть: ' }), 'otherStages');
  assert.equal(noDealOf({ note: TEXT.noDeal, is: 'noDeal' }), 'noDeal');
  assert.equal(noDealOf({ note: 'уже ОФОРМЛЕН' }), undefined);
  // The journal keeps the count, not the text: an old entry and a new one are counted together.
  const old = { people: 2, items: 0, unchanged: 1, questions: 0, notFound: 1, table: false, ms: 1 };
  const now = Date.now();
  const journal = [old, entries(t, 'message')[0] ?? {}].map((data) => ({
    at: now,
    userId: 1,
    kind: 'message',
    data,
  }));
  const [report] = renderReport(journal, 2, now);
  assert.match(report ?? '', /без изменений: 3 · не найдено в CRM: 2 ·/);
});

test('R05-1: «в срм он …» for a person «не нашёл сделку»: the card is found only by the given name', async () => {
  const t = setup([rec('Петренко Олег Игоревич', 'departure')], { movesEnabled: true });
  const deal = t.portal.person('Олейник Олег Игоревич', '5', 'АВТОБУС');
  await forward(t, 'Петренко Олег Игоревич выезд');
  assert.match(htmls(t)[0] ?? '', /Петренко Олег Игоревич: не нашёл сделку: такого человека в CRM нет/);
  talks(t, named(1, 'Олейник Олег Игоревич'));
  await t.say('в срм он Олейник Олег Игоревич');
  assert.equal(
    last(t)?.html,
    'Понял так:\n• Петренко Олег Игоревич: искать в CRM как «Олейник Олег Игоревич», ОФОРМЛЕН',
  );
  assert.deepEqual(labels(last(t)), ['Да, так', 'Нет']);
  await t.press(last(t), 'Да, так');
  const small = t.telegram.sent.find((s) => s.html.startsWith('Переведу 1, вопросов: 0'));
  assert.ok(small, htmls(t).join('\n---\n'));
  assert.match(small.html, /<b>ОФОРМЛЕН<\/b>\n1\. Олейник Олег Игоревич\n {3}АВТОБУС, сейчас Приглашен/);
  // The stage is the one the plan had: nothing to teach.
  assert.doesNotMatch(htmls(t).join('\n'), /Делать так всегда/);
  await t.press(small, 'Перевести 1');
  assert.equal(t.portal.deals.find((d) => d.ID === deal)?.STAGE_ID, '7');
  // Nothing is remembered: the next message with the old spelling is searched as written.
  await forward(t, 'Петренко Олег Игоревич выезд');
  assert.match(last(t)?.html ?? '', /Петренко Олег Игоревич: не нашёл сделку: такого человека в CRM нет/);
});

test('R05-1: a plan item searched under another name leaves its plan; with a stage, «Всегда так» names the plan', async () => {
  const t = setup([rec('Белов Иван Юрьевич', 'departure'), rec('Зорин Глеб', 'departure')], {
    movesEnabled: true,
  });
  t.portal.person('Белов Иван Юрьевич', '5', 'АВТОБУС');
  t.portal.person('Зорин Глеб', '5', 'АВТОБУС');
  t.portal.person('Беловой Иван Юрьевич', '6', 'АВТОБУС');
  await forward(t, 'Белов Иван Юрьевич выезд\n\nЗорин Глеб выезд');
  talks(t, named(1, 'Беловой  Иван Юрьевич', 'working'));
  await t.say('ищи его как Беловой Иван Юрьевич, и он уже работает');
  assert.equal(
    last(t)?.html,
    'Понял так:\n• Белов Иван Юрьевич: искать в CRM как «Беловой Иван Юрьевич», РАБОТАЕТ вместо ОФОРМЛЕН',
  );
  await t.press(last(t), 'Да, так');
  assert.match(t.telegram.sent[0]?.html ?? '', /^Переведу 1, вопросов: 0/);
  assert.doesNotMatch(t.telegram.sent[0]?.html ?? '', /Белов Иван/);
  assert.ok(
    t.telegram.sent.some((s) =>
      /^Переведу 1.*РАБОТАЕТ.*Беловой Иван Юрьевич\n {3}АВТОБУС, сейчас ЕДЕТ/s.test(s.html),
    ),
  );
  assert.equal(last(t)?.html, 'Белов Иван Юрьевич → РАБОТАЕТ. Делать так всегда, когда написано так же?');
});

test('R05-1: «какая сделка?» and «что сделать?» get the name; the old question is closed', async () => {
  const t = setup([rec('Белов Иван Юрьевич', 'departure'), rec('Лужин Пётр Ильич', 'unknown')], {
    movesEnabled: true,
  });
  const c = t.portal.contact('Белов', 'Иван', 'Юрьевич');
  t.portal.deal(c, '5', 'АВТОБУС', '2026-02-03');
  t.portal.deal(c, '6', 'АВТОБУС', '2026-02-04');
  t.portal.person('Беловой Иван Юрьевич', '5', 'АВТОБУС');
  t.portal.person('Лужин Петр Ильич', '5', 'АВТОБУС');
  await forward(t, 'Белов Иван Юрьевич выезд\n\nЛужин Пётр Ильич\nКюне');
  const [, stageQ, dealQ] = t.telegram.sent;
  assert.match(dealQ?.html ?? '', /^<b>Белов Иван Юрьевич: какая сделка\?/);
  assert.match(stageQ?.html ?? '', /^<b>Лужин Пётр Ильич: что сделать\?/);
  assert.ok(t.llm.talkRequests.length === 0);
  talks(t, {
    kind: 'change',
    reply: '',
    changes: [
      { person: 2, stage: 'same', name: 'Беловой Иван Юрьевич' },
      { person: 1, stage: 'same', name: 'Лужин Петр Ильич' },
    ],
  });
  await t.say('Белов в срм Беловой Иван Юрьевич, а Лужин там через е: Лужин Петр Ильич');
  assert.equal(
    last(t)?.html,
    'Понял так:\n• Белов Иван Юрьевич: искать в CRM как «Беловой Иван Юрьевич», ОФОРМЛЕН\n' +
      '• Лужин Пётр Ильич: искать в CRM как «Лужин Петр Ильич»',
  );
  await t.press(last(t), 'Да, так');
  assert.match(
    t.telegram.sent[2]?.html ?? '',
    /\n\nОтвет: искать в CRM как «Беловой Иван Юрьевич», ОФОРМЛЕН$/,
  );
  assert.match(t.telegram.sent[1]?.html ?? '', /\n\nОтвет: искать в CRM как «Лужин Петр Ильич»$/);
  await t.press(dealQ, 'Пропустить');
  assert.equal(t.telegram.toasts.at(-1), TEXT.answered);
  const small = t.telegram.sent.find((s) => /^Переведу 1, вопросов: 1.*Беловой Иван Юрьевич/s.test(s.html));
  assert.ok(small, htmls(t).join('\n---\n'));
  // «что сделать?» has no stage: the same question again, with the name.
  const again = last(t);
  assert.match(
    again?.html ?? '',
    /^<b>Лужин Петр Ильич: что сделать\?<\/b>\n<blockquote>Лужин Пётр Ильич\nКюне/,
  );
  assert.match(again?.html ?? '', new RegExp(TEXT.unknown.replace(/[.?]/g, '\\$&')));
  await t.press(again, 'Оформлен');
  assert.ok(t.telegram.sent.some((s) => /^Переведу 1.*ОФОРМЛЕН.*Лужин Петр Ильич/s.test(s.html)));
});

test('R05-1: a name of one word is asked again; «same» without a name is not understood', async () => {
  const t = setup([rec('Петренко Олег Игоревич', 'departure')]);
  await forward(t, 'Петренко Олег Игоревич выезд');
  talks(t, named(1, 'Петренков'));
  await t.say('в срм он Петренков');
  assert.equal(last(t)?.html, 'Напишите фамилию и имя, как в CRM.');
  assert.deepEqual(labels(last(t)), []);
  talks(t, named(1, ''));
  await t.say('ищи его по-другому');
  assert.equal(last(t)?.html, TEXT.talkUnclear);
});

const wording = (phrase: string, text: string) => ({ kind: 'wording', reply: '', phrase, text });

test('R05-4: every check of a new text', () => {
  assert.equal(wordingProblem('shared', '{fio} в чужой сделке у {main}'), undefined);
  assert.equal(
    wordingProblem('shared', '{fio} в чужой сделке'),
    'Не получилось: в тексте должно остаться {fio} и {main}.',
  );
  assert.equal(
    wordingProblem('shared', '{fio} {main} {stage}'),
    'Не получилось: в фигурных скобках можно писать только {fio} и {main}.',
  );
  assert.equal(
    wordingProblem('no_deal', 'нет {сделки}'),
    'Не получилось: в этом тексте не должно быть фигурных скобок.',
  );
  assert.equal(
    wordingProblem('no_deal', 'нет } сделки'),
    'Не получилось: в этом тексте не должно быть фигурных скобок.',
  );
  assert.equal(wordingProblem('no_deal', 'а'.repeat(151)), 'Не получилось: текст длиннее 150 знаков.');
  assert.equal(wordingProblem('no_deal', 'а'.repeat(150)), undefined);
  assert.equal(
    wordingProblem('no_deal', '<b>нет</b>'),
    'Не получилось: в тексте не должно быть знаков < и >.',
  );
  assert.equal(wordingProblem('no_deal', ' '), 'Не получилось: текст пустой.');
  assert.equal(
    wordingProblem('will_move', 'Переведу {n}'),
    'Не получилось: в тексте должно остаться {n} и {q}.',
  );
});

test('R05-4: a new text with an example, «Да, так», used in a plan and a question; «Удалить» brings back the default', async () => {
  const t = setup([rec('Петренко Олег Игоревич', 'departure'), rec('Лужин Пётр Ильич', 'unknown')]);
  t.portal.contact('Петренко', 'Олег', 'Игоревич');
  const text = 'Петренко Олег Игоревич выезд\n\nЛужин Пётр Ильич\nКюне';
  await forward(t, text);
  talks(t, wording('no_deal', 'сделку не нашёл, уточни по нему ОС'));
  await t.say('вместо «не нашёл сделку» пиши «сделку не нашёл, уточни по нему ОС»');
  const request = t.llm.talkRequests.at(-1)?.user ?? '';
  assert.ok(
    request.includes(
      '\nТексты бота, которые можно изменить\n- not_found: «не нашёл сделку: такого человека в CRM нет»\n',
    ),
  );
  assert.ok(
    request.includes('\n- shared: «{fio} — дополнительный соискатель в сделке: {main}, своей сделки нет.»\n'),
  );
  const confirm = last(t);
  assert.equal(
    confirm?.html,
    'Понял так: вместо «не нашёл сделку» писать «сделку не нашёл, уточни по нему ОС»\n' +
      'Например: Петренко Олег Игоревич: сделку не нашёл, уточни по нему ОС',
  );
  assert.deepEqual(labels(confirm), ['Да, так', 'Нет']);
  assert.equal(t.store.settings().length, 0);
  await t.press(confirm, 'Да, так');
  assert.equal(
    t.telegram.sent.find((s) => s.id === confirm?.id)?.html,
    `${confirm?.html}\n\nОтвет: Да, так\nИзменить или вернуть как было: /rules`,
  );
  assert.deepEqual(entries(t, 'talk').at(-1), {
    kind: 'wording',
    phrase: 'no_deal',
    change: 2,
    confirmed: true,
  });
  talks(t, wording('unknown', 'Не понял, что с ним. Ответь кнопкой.'));
  await t.say('вопрос «не понял, что с человеком» пиши короче: «Не понял, что с ним. Ответь кнопкой.»');
  await t.press(last(t), 'Да, так');
  const request2 = t.llm.talkRequests.at(-1)?.user ?? '';
  assert.ok(
    request2.includes('\n- no_deal: «не нашёл сделку», сейчас «сделку не нашёл, уточни по нему ОС»\n'),
  );

  await forward(t, text);
  const plan = t.telegram.sent.at(-2)?.html ?? '';
  assert.ok(plan.includes('\nПетренко Олег Игоревич: сделку не нашёл, уточни по нему ОС\n'), plan);
  assert.match(last(t)?.html ?? '', /<\/blockquote>\nНе понял, что с ним\. Ответь кнопкой\.$/);
  // The report and the journal keep the reason as it is.
  assert.equal(entries(t, 'question').at(-1)?.reason, PHRASES.unknown);

  await t.say('/rules');
  const settings = t.telegram.sent.filter((s) => s.html.startsWith('<b>Настройка'));
  assert.deepEqual(
    settings.map((s) => s.html),
    [
      '<b>Настройка 1</b>: вместо «не нашёл сделку» писать «сделку не нашёл, уточни по нему ОС»',
      `<b>Настройка 2</b>: вместо «${PHRASES.unknown}» писать «Не понял, что с ним. Ответь кнопкой.»`,
    ],
  );
  await t.press(settings[0], 'Удалить');
  await t.press(
    t.telegram.sent.find((s) => s.id === settings[0]?.id),
    'Да, удалить',
  );
  await forward(t, text);
  assert.ok((t.telegram.sent.at(-2)?.html ?? '').includes('\nПетренко Олег Игоревич: не нашёл сделку\n'));
  await t.say('/report');
  assert.match(
    last(t)?.html ?? '',
    /\n• \d\d\.\d\d настройка 1: вместо «не нашёл сделку» писать «сделку не нашёл, уточни по нему ОС»\n/,
  );
  assert.match(last(t)?.html ?? '', /текст бота 2 \(подтверждено 2\)/);
});

test('R05-4: the other phrases in a plan and in the questions about a deal', async () => {
  const t = setup([
    rec('Белов Иван Юрьевич', 'departure'),
    rec('Зорин Глеб', 'departure'),
    rec('Лужин Пётр', 'departure'),
  ]);
  for (const [key, value] of [
    ['want', 'Предлагаю {stage}.'],
    ['will_move', 'В план: {n}, спрошу: {q}'],
    ['unchanged', 'Не трогаю'],
    ['already', 'и так в {stage}'],
    ['shared', '{fio} есть только в сделке {main}.'],
    ['elsewhere', 'Нашёл в другом офисе, не в {offices}.'],
  ]) {
    t.store.saveSetting('text', key ?? '', value ?? '', 1);
  }
  t.portal.person('Белов Иван Юрьевич', '5', '2_МСК');
  t.portal.person('Зорин Глеб', '7', 'АВТОБУС');
  t.portal.person('Петренко Олег Игоревич', '5', 'АВТОБУС', '2026-02-03', ['Лужин Пётр']);
  await forward(t, 'Белов Иван Юрьевич\nЗорин Глеб\nЛужин Пётр\nвыезд');
  const [plan, ...questions] = htmls(t);
  assert.match(plan ?? '', /^В план: 0, спрошу: 2\n\n<b>Не трогаю<\/b>\nЗорин Глеб: и так в ОФОРМЛЕН\n/);
  const deal = questions.find((q) => q.includes('Белов Иван Юрьевич: какая сделка?')) ?? '';
  assert.match(
    deal,
    /<\/blockquote>\nПредлагаю <b>ОФОРМЛЕН<\/b>\.\nНашёл в другом офисе, не в офис АВТОБУС\.\n1\./,
  );
  const shared = questions.find((q) => q.includes('Лужин Пётр: переводить?')) ?? '';
  assert.match(
    shared,
    /\nПредлагаю <b>ОФОРМЛЕН<\/b>\.\nЛужин Пётр есть только в сделке Петренко Олег Игоревич\.\nСделка: /,
  );
  // The journal keeps the reasons as they are, for the report.
  const reasons = entries(t, 'question').map((q) => q.reason);
  assert.ok(reasons.includes('Сделка есть, но не там, где я искал: офис АВТОБУС.'), String(reasons));
});

test('R05-4: a text that cannot be changed, a wrong key, a text the code refuses; «cannot» with and without a reason', async () => {
  const t = setup([]);
  talks(t, wording('help', 'Привет'));
  await t.say('пиши в справке «Привет»');
  assert.equal(last(t)?.html, TEXT.talkUnclear);
  talks(t, wording('will_move', 'Готово к переводу'));
  await t.say('вместо «Переведу 1, вопросов: 0» пиши «Готово к переводу»');
  assert.equal(last(t)?.html, 'Не получилось: в тексте должно остаться {n} и {q}.');
  assert.deepEqual(labels(last(t)), []);
  talks(t, { kind: 'cannot', reply: '' });
  await t.say('пиши НЕ ОФОРМЛЕН как «резерв»');
  assert.equal(last(t)?.html, 'Пока так не умею, записал на доработку.');
  talks(t, { kind: 'cannot', reply: 'Авторежим включается командой /mode' });
  await t.say('переводи сам');
  assert.equal(last(t)?.html, 'Авторежим включается командой /mode. Пока так не умею, записал на доработку.');
  assert.equal(t.store.settings().length, 0);
  assert.equal(cannotTalk('Я пока не могу так', 'а'), TEXT.cannotTalk);
  assert.equal(cannotTalk('бот не умеет звонить', 'а'), TEXT.cannotTalk);
});

const DAY = 24 * 3600 * 1000;
/** A bot whose clock the test moves. The model reads every person whose last name is in the text. */
function clocked(records: ReturnType<typeof rec>[]) {
  const clock = { now: Date.parse('2026-12-19T09:00:00Z') };
  const store = new Store(':memory:', () => clock.now);
  const t = setup(
    [
      (request) =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    records: records
                      .filter((r) => request.user.includes(r.fio.split(' ')[0] ?? ''))
                      .map(({ rule: _, ...r }) => r),
                  }),
                },
              },
            ],
          }),
        ),
    ],
    { store, movesEnabled: true },
  );
  return { t, clock };
}
const section = (html: string | undefined): string =>
  html?.match(/<b>Ждут ОС[\s\S]*?(?=\n\nРежим)/)?.[0] ?? '';

test('R05-3: into the list (a plan, each form of «не нашёл сделку»; a question of a day); the section without the people of the message', async () => {
  const { t, clock } = clocked([
    rec('Петренко Олег Игоревич', 'departure'),
    rec('Белов Иван Юрьевич', 'departure'),
    rec('Зорин Глеб Олегович', 'departure'),
    rec('Лужин Пётр Ильич', 'unknown'),
    rec('Крылов Семён', 'departure'),
  ]);
  t.portal.contact('Белов', 'Иван', 'Юрьевич');
  t.portal.person('Зорин Глеб Олегович', '16', 'АВТОБУС');
  t.portal.person('Крылов Семён', '5', 'АВТОБУС');
  await forward(
    t,
    'Петренко Олег Игоревич\nБелов Иван Юрьевич\nЗорин Глеб Олегович\nвыезд\n\nЛужин Пётр Ильич\nКюне',
  );
  // The people of this message are not repeated under its plan.
  assert.equal(section(t.telegram.sent[0]?.html), '');
  assert.deepEqual(
    t.store.waiting(42).map((r) => r.key),
    ['петренко олег игоревич', 'белов иван юрьевич', 'зорин глеб олегович'],
  );
  clock.now += DAY + 1;
  await forward(t, 'Крылов Семён выезд');
  const list =
    '• Петренко Олег Игоревич, 19.12: не нашёл сделку\n• Белов Иван Юрьевич, 19.12: не нашёл сделку\n' +
    '• Зорин Глеб Олегович, 19.12: не нашёл сделку\n• Лужин Пётр Ильич, 19.12: вопрос без ответа';
  assert.equal(section(t.telegram.sent.at(-1)?.html), `<b>Ждут ОС (с прошлых сообщений): 4</b>\n${list}`);
  await t.say('/wait');
  assert.equal(last(t)?.html, `<b>Ждут ОС: 4</b>\n${list}`);
  assert.deepEqual(
    entries(t, 'wait').map((e) => `${e.change} ${e.reason}`),
    ['added noDeal', 'added noDeal', 'added noDeal', 'added question'],
  );
  // Personal data: never in the logs.
  assert.doesNotMatch(t.lines.join('\n'), /Петренко|Лужин|Кюне/);
});

test('R05-3: out of the list: a plan item, «уже …», «не жди» in the talk, an answered question, 14 days; the report', async () => {
  const { t, clock } = clocked([
    rec('Петренко Олег Игоревич', 'departure'),
    rec('Белов Иван Юрьевич', 'departure'),
    rec('Зорин Глеб', 'departure'),
    rec('Лужин Пётр Ильич', 'unknown'),
    rec('Крылов Семён', 'departure'),
    rec('Сидорчук Анна Львовна', 'departure'),
  ]);
  await forward(
    t,
    'Петренко Олег Игоревич\nБелов Иван Юрьевич\nЗорин Глеб\nКрылов Семён\nСидорчук Анна Львовна\nвыезд\n\nЛужин Пётр Ильич\nКюне',
  );
  const question = t.telegram.sent.find((s) => s.html.includes('Лужин Пётр Ильич: что сделать?'));
  assert.equal(t.store.waiting(42).length, 5);
  // A plan item and «уже …» in a later message.
  t.portal.person('Петренко Олег Игоревич', '5', 'АВТОБУС');
  t.portal.person('Белов Иван Юрьевич', '7', 'АВТОБУС');
  await forward(t, 'Петренко Олег Игоревич\nБелов Иван Юрьевич\nвыезд');
  assert.deepEqual(
    t.store.waiting<WaitData>(42).map((r) => r.data.fio),
    ['Зорин Глеб', 'Крылов Семён', 'Сидорчук Анна Львовна'],
  );
  // «не жди» in the talk: the list is numbered after the plan; nothing changes before «Да, так».
  talks(t, { kind: 'change', reply: '', changes: [{ person: 3, stage: 'leave_out' }] });
  await t.say('Зорина больше не жди');
  const request = t.llm.talkRequests.at(-1)?.user ?? '';
  assert.match(
    request,
    /\nПоследний план\n1\. Петренко Олег Игоревич: хочу перевести в ОФОРМЛЕН[^\n]*\n2\. Белов Иван Юрьевич: без изменений: уже ОФОРМЛЕН\nРежим: по кнопке\.\n\nЖдут ОС \(с прошлых сообщений\)\n3\. Зорин Глеб: ждёт ОС с 19\.12: не нашёл сделку\nТекст о человеке:\n> /,
  );
  assert.match(request, /\n5\. Сидорчук Анна Львовна: ждёт ОС с 19\.12: не нашёл сделку\n/);
  assert.equal(last(t)?.html, 'Понял так:\n• Зорин Глеб: не ждать ОС');
  assert.equal(t.store.waiting(42).length, 3);
  await t.press(last(t), 'Да, так');
  assert.deepEqual(
    t.store.waiting<WaitData>(42).map((r) => r.data.fio),
    ['Крылов Семён', 'Сидорчук Анна Львовна'],
  );
  // A question without an answer for a day is in the list; the answer takes it out.
  clock.now += DAY + 1;
  await t.say('/wait');
  assert.match(last(t)?.html ?? '', /Лужин Пётр Ильич, 19\.12: вопрос без ответа/);
  await t.press(question, 'Пропустить');
  assert.ok(!t.store.waiting<WaitData>(42).some((r) => r.data.fio.startsWith('Лужин')));
  // Seen again on day 10: the date is renewed. 14 days after the last word: dropped silently.
  clock.now += 9 * DAY;
  await forward(t, 'Сидорчук Анна Львовна выезд');
  clock.now += 5 * DAY;
  await t.say('/wait');
  assert.equal(last(t)?.html, '<b>Ждут ОС: 1</b>\n• Сидорчук Анна Львовна, 29.12: не нашёл сделку');
  assert.deepEqual(
    entries(t, 'wait')
      .map((e) => e.change)
      .slice(-1),
    ['expired'],
  );
  await t.say('/report 30');
  assert.match(last(t)?.html ?? '', /\nЖдут ОС: 6 \(снято: 4, истекло: 1\)\n/);
  clock.now += 15 * DAY;
  await t.say('/wait');
  assert.equal(last(t)?.html, 'Сейчас никого не жду.');
});

test('R05-3: the section shows at most 10 lines and «ещё N»; no section when the list is empty', async () => {
  const names = Array.from({ length: 12 }, (_, i) => `Зорин${'а'.repeat(i + 1)} Глеб`);
  const { t } = clocked([...names.map((fio) => rec(fio, 'departure')), rec('Крылов Семён', 'departure')]);
  t.portal.person('Крылов Семён', '5', 'АВТОБУС');
  await forward(t, 'Крылов Семён выезд');
  assert.equal(section(t.telegram.sent[0]?.html), '');
  await forward(t, `${names.join('\n')}\nвыезд`);
  await forward(t, 'Крылов Семён выезд');
  const shown = section(t.telegram.sent.at(-1)?.html).split('\n');
  assert.equal(shown[0], '<b>Ждут ОС (с прошлых сообщений): 12</b>');
  assert.equal(shown.length, 12);
  assert.equal(shown.at(-1), '• ещё 2');
});

test('R05-3: a talk change gives a person of the list a result: out of the list', async () => {
  const { t, clock } = clocked([rec('Петренко Олег Игоревич', 'departure')]);
  await forward(t, 'Петренко Олег Игоревич выезд');
  t.portal.person('Олейник Олег Игоревич', '5', 'АВТОБУС');
  // No plan of the last day: the list alone is numbered from 1.
  clock.now += DAY + 1;
  talks(t, {
    kind: 'change',
    reply: '',
    changes: [{ person: 1, stage: 'same', name: 'Олейник Олег Игоревич' }],
  });
  await t.say('Петренко в срм Олейник Олег Игоревич');
  assert.ok(
    t.llm.talkRequests
      .at(-1)
      ?.user.includes(
        '\nПоследний план\nЗа последние сутки плана нет.\n\nЖдут ОС (с прошлых сообщений)\n1. Петренко Олег Игоревич: ждёт ОС с 19.12: не нашёл сделку\n',
      ),
  );
  assert.equal(
    last(t)?.html,
    'Понял так:\n• Петренко Олег Игоревич: искать в CRM как «Олейник Олег Игоревич», ОФОРМЛЕН',
  );
  await t.press(last(t), 'Да, так');
  assert.ok(t.telegram.sent.some((s) => /^Переведу 1.*Олейник Олег Игоревич/s.test(s.html)));
  assert.deepEqual(t.store.waiting(42), []);
  assert.equal(entries(t, 'wait').at(-1)?.change, 'left');
});
