// The journal for the owner, «Что-то не так», what the bot cannot do, the report (phase 03).
// All people here are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { LlmRecord } from '../src/llm.ts';
import { renderReport, reportDays } from '../src/report.ts';
import { type JournalEntry, Store } from '../src/store.ts';
import { draftBody, type LlmAnswer, llmBody, rec, setup, xlsx } from './fakes.ts';

type T = ReturnType<typeof setup>;
const entries = (t: T, kind: string) =>
  t.store
    .journal()
    .filter((e) => e.kind === kind)
    .map((e) => e.data);
const htmls = (t: T) => t.telegram.sent.map((s) => s.html);
/** The model returns only the people whose last name is in the text. */
const reads = (...records: LlmRecord[]): LlmAnswer[] => [
  (request) =>
    llmBody(
      records.filter((r) => request.user.includes(r.fio.split(' ')[0] ?? '')),
      request,
    ),
];
const FORWARDED = { forward_origin: { type: 'hidden_user', date: 1 } };
const NOBODY = `Не понял это сообщение: людей в нём не нашёл.
• рабочее сообщение или таблицу просто перешлите мне
• научить новому: /rule
• сообщить об ошибке: /problem`;

test('journal: a message and a table', async () => {
  const t = setup([
    rec('Петренко Олег', 'departure'),
    rec('Зорин Глеб', 'departure'),
    rec('Белов Иван', 'departure'),
    rec('Крылов Семён', 'transfer'),
    rec('Лужин Пётр', 'unknown'),
  ]);
  t.portal.person('Петренко Олег', '5', 'АВТОБУС');
  t.portal.person('Зорин Глеб', '7', 'АВТОБУС');
  await t.say('Петренко Олег\nЗорин Глеб\nБелов Иван\nвыезд\n\nКрылов Семён\n\nЛужин Пётр\nКюне');
  const [first] = entries(t, 'message');
  assert.equal(typeof first?.ms, 'number');
  assert.deepEqual(
    { ...first, ms: 0 },
    { people: 5, items: 1, unchanged: 2, questions: 1, notFound: 1, table: false, ms: 0 },
  );
  const rows = ['Петренко Олег', 'Зорин Глеб', 'Белов Иван', 'Крылов Семён', 'Лужин Пётр'].map((fio) => [
    fio,
    '',
  ]);
  await t.sendFile('a.xlsx', xlsx([{ name: 'А', rows: [['ФИО', 'Статус'], ...rows] }]));
  assert.equal(entries(t, 'message')[1]?.table, true);
});

test('journal: a question has no phone, no date and no word of the name of the person', async () => {
  const t = setup([
    rec('Лужин Пётр Ильич', 'unknown'),
    rec('Зорин Глеб', 'list_reserve', { rule: 1 }),
    rec('Белов Иван', 'unknown', { rule: 2 }),
  ]);
  t.rule('в резерве', '14', ['1_']);
  t.rule('ждёт звонка', 'ask');
  t.portal.person('Зорин Глеб', '5', '3_МСК');
  await t.say(
    'ЛУЖИН Пётр Ильич +79990000000 01.02.1990 luzhin@example.com\nКюне 33 смены, Петру позвонить\n\nЗорин Глеб в резерве\n\nБелов Иван ждёт звонка',
  );
  assert.deepEqual(entries(t, 'question'), [
    {
      question: 1,
      reason: 'Не понял, что с человеком: об этом не сказано или сказано противоречиво.',
      quote: '… [ТЕЛ1] [почта]\nКюне 33 смены, Петру позвонить',
      unknown: true,
    },
    {
      question: 2,
      reason: 'По правилу N о таком нужно спросить.',
      rule: 2,
      quote: '… ждёт звонка',
      unknown: false,
    },
    {
      question: 3,
      reason: 'Сделка есть, но не там, где я искал: офис 1_.',
      target: 'НЕ ОФОРМЛЕН',
      rule: 1,
      quote: '… в резерве',
      unknown: false,
    },
  ]);
});

test('journal: the question about a shared deal has no names', async () => {
  const t = setup([rec('Сидорчук Анна', 'departure')]);
  t.portal.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']);
  await t.say('Сидорчук Анна выезд');
  assert.equal(
    entries(t, 'question')[0]?.reason,
    'Дополнительный соискатель в чужой сделке, своей сделки нет.',
  );
});

test('journal: answers and offers', async () => {
  const t = setup([
    rec('Лужин Пётр', 'unknown'),
    rec('Зорин Глеб', 'list_reserve'),
    rec('Белов Иван', 'departure'),
    rec('Крылов Семён', 'departure'),
  ]);
  t.portal.person('Лужин Пётр', '5', '2_МСК');
  t.portal.person('Зорин Глеб', '5', '3_МСК');
  t.portal.person('Белов Иван', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']);
  t.portal.person('Крылов Семён', '5', '2_МСК');
  await t.say('Лужин Пётр\nКюне\n\nЗорин Глеб Резерв\n\nБелов Иван\nКрылов Семён\nвыезд');
  const question = (title: RegExp) => t.telegram.sent.find((s) => title.test(s.html));
  await t.press(question(/Лужин Пётр: что сделать/), 'Оформлен');
  await t.press(question(/Зорин Глеб: какая сделка/), '3_МСК');
  await t.press(question(/Белов Иван: переводить/), 'Перевести всё равно');
  await t.press(question(/Крылов Семён: какая сделка/), 'Пропустить');
  assert.deepEqual(entries(t, 'answer'), [
    { question: 1, kind: 'stage', label: 'Оформлен' },
    { question: 2, kind: 'deal', label: 'выбрана сделка' },
    { question: 3, kind: 'force', label: 'Перевести всё равно' },
    { question: 4, kind: 'skip', label: 'Пропустить' },
  ]);
  await t.press(question(/Делать так всегда/), 'Только сейчас');
  await t.press(question(/всегда искать и в офисе/), 'Только сейчас');
  assert.deepEqual(entries(t, 'offer'), [
    { offer: 'rule', always: false, question: 1 },
    { offer: 'office', always: false, question: 2 },
  ]);
});

test('journal: every end of a lesson', async () => {
  const t = setup([rec('Лужин Пётр Ильич', 'unknown')]);
  const lesson = async (
    draft: Record<string, unknown> | Error,
    text = 'Запомни: вышел на линию = работает',
  ) => {
    t.llm.drafts.length = 0;
    t.llm.drafts.push(() => {
      if (draft instanceof Error) throw draft;
      return draftBody(draft);
    });
    await t.say(text);
    return t.telegram.sent.at(-1);
  };
  const rule = { kind: 'rule', when: 'статус «вышел на линию»', action: 'working' };
  await t.press(await lesson(rule), 'Запомнить');
  await t.press(await lesson(rule), 'Отмена');
  await lesson(rule);
  await lesson(
    { kind: 'cannot', reason: 'Бот не умеет удалять сделки' },
    'Запомни: если отказался, удали сделку',
  );
  await lesson({ kind: 'unclear', reason: 'Не сказано, что делать.' });
  await lesson({ kind: 'rule', when: 'я'.repeat(301), action: 'working' });
  await lesson(new Error('network'));
  const text = 'Запомни: вышел на линию = работает';
  assert.deepEqual(entries(t, 'lesson'), [
    { from: 'message', text, outcome: 'saved', rule: 1 },
    { from: 'message', text, outcome: 'cancelled', rule: 2 },
    { from: 'message', text, outcome: 'unconfirmed', rule: 3 },
    {
      from: 'message',
      text: 'Запомни: если отказался, удали сделку',
      outcome: 'cannot',
      reason: 'Бот не умеет удалять сделки',
    },
    { from: 'message', text, outcome: 'unclear', reason: 'Не сказано, что делать.' },
    { from: 'message', text, outcome: 'long' },
    { from: 'message', text, outcome: 'failed' },
  ]);
  assert.deepEqual(entries(t, 'failure'), [{ where: 'llm', during: 'lesson' }]);

  // «Всегда так»: the quote without the name; a name in the rule.
  t.portal.person('Лужин Пётр Ильич', '5', '2_МСК');
  await t.say('Лужин Пётр Ильич +79990000000\nЖдёт звонка');
  await t.press(t.telegram.sent.at(-1), 'Не оформлен');
  t.llm.drafts.length = 0;
  t.llm.drafts.push(() => draftBody({ kind: 'rule', when: 'Лужин ждёт звонка', action: 'not_registered' }));
  await t.press(t.telegram.sent.at(-1), 'Всегда так');
  assert.deepEqual(entries(t, 'lesson').at(-1), {
    from: 'always',
    stage: 'НЕ ОФОРМЛЕН',
    text: '… [ТЕЛ1]\nЖдёт звонка',
    outcome: 'name',
  });

  for (let i = 0; i < 40; i++) t.rule(`статус ${i}`, 'WON');
  await lesson(rule);
  assert.equal(entries(t, 'lesson').at(-1)?.outcome, 'limit');
});

test('journal: rules and settings with the line the user sees', async () => {
  const t = setup([rec('Зорин Глеб', 'list_reserve')]);
  t.llm.drafts.push(() => draftBody({ kind: 'hint', when: 'статус стоит в колонке «Итог»' }));
  await t.say('Подсказка: статус в колонке Итог');
  await t.press(t.telegram.sent.at(-1), 'Запомнить');
  await t.say('/rules');
  const shown = t.telegram.sent.at(-2);
  await t.press(shown, 'Выключить');
  await t.press(
    t.telegram.sent.find((s) => s.id === shown?.id),
    'Включить',
  );
  await t.press(
    t.telegram.sent.find((s) => s.id === shown?.id),
    'Удалить',
  );
  await t.press(
    t.telegram.sent.find((s) => s.id === shown?.id),
    'Да, удалить',
  );
  const line = 'подсказка: статус стоит в колонке «Итог»';
  assert.deepEqual(
    entries(t, 'rule'),
    ['saved', 'off', 'on', 'deleted'].map((change) => ({ change, rule: 1, hint: true, line })),
  );

  t.portal.person('Зорин Глеб', '5', '3_МСК');
  await t.say('Зорин Глеб Резерв');
  await t.press(t.telegram.sent.at(-1), '3_МСК');
  await t.press(t.telegram.sent.at(-1), 'Всегда так');
  await t.say('/rules');
  const setting = t.telegram.sent.at(-2);
  await t.press(setting, 'Удалить');
  await t.press(
    t.telegram.sent.find((s) => s.id === setting?.id),
    'Да, удалить',
  );
  const office = 'статус «Резерв» → искать также в офисе 3_МСК';
  assert.deepEqual(entries(t, 'setting'), [
    { change: 'saved', setting: 1, line: office },
    { change: 'deleted', setting: 1, line: office },
  ]);
});

test('journal: failures say where and during what', async () => {
  const t = setup([() => new Response('', { status: 401 })]);
  await t.say('Петренко Олег выезд');
  assert.deepEqual(entries(t, 'failure'), [{ where: 'llm', during: 'message' }]);

  const b = setup([rec('Лужин Пётр', 'unknown'), rec('Зорин Глеб', 'departure')]);
  await b.say('Лужин Пётр\nКюне\n\nЗорин Глеб выезд');
  b.portal.down = true;
  await b.press(b.telegram.sent[1], 'Оформлен');
  b.telegram.send = async () => {
    throw new Error('no telegram');
  };
  await b.say('/help');
  assert.deepEqual(entries(b, 'failure'), [
    { where: 'bitrix', during: 'answer' },
    { where: 'bot', during: 'other' },
  ]);

  const c = setup([rec('Зорин Глеб', 'departure')]);
  c.portal.stages['7'] = 'ПРИНЯТ';
  await c.say('Зорин Глеб выезд');
  assert.deepEqual(entries(c, 'failure'), [{ where: 'bitrix', during: 'message' }]);
  assert.deepEqual(entries(c, 'message'), []);
});

test('nothing of the journal is in the logs', async () => {
  const t = setup(reads(rec('Лужин Пётр Ильич', 'unknown')));
  t.llm.drafts.push(() => draftBody({ kind: 'cannot', reason: 'Бот не умеет удалять сделки' }));
  t.portal.person('Лужин Пётр Ильич', '5', '2_МСК');
  await t.say('Лужин Пётр Ильич\nКюне 33 смены');
  await t.press(t.telegram.sent[1], 'Оформлен');
  await t.press(t.telegram.sent[0], 'Что-то не так');
  await t.say('Он уже работает, а ты пишешь оформлен');
  await t.say('Запомни: если отказался, удали сделку');
  await t.say('почему не перевёл вчерашних?');
  const journal = t.store.journal();
  assert.deepEqual([...new Set(journal.map((e) => e.kind))].sort(), [
    'answer',
    'lesson',
    'message',
    'not_understood',
    'problem',
    'question',
    'talk',
  ]);
  const logs = t.lines.join('\n');
  for (const { data } of journal) {
    for (const field of ['text', 'quote', 'reason', 'line', 'label']) {
      const value = data[field];
      if (typeof value === 'string' && value) assert.ok(!logs.includes(value), value);
    }
  }
  assert.ok(!/Лужин|Кюне|сделку|вчерашних/.test(logs));
});

test('the journal is kept 90 days', () => {
  let now = Date.now();
  const store = new Store(':memory:', () => now);
  store.addJournal(1, 'problem', { text: 'старое' });
  now += 89 * 24 * 3600 * 1000;
  store.addJournal(1, 'problem', { text: 'новое' });
  store.cleanup();
  assert.equal(store.journal().length, 2);
  now += 2 * 24 * 3600 * 1000;
  store.cleanup();
  assert.deepEqual(
    store.journal().map((e) => e.data.text),
    ['новое'],
  );
});

test('«Что-то не так»: the next typed text is the problem, a forwarded one is not', async () => {
  const t = setup(reads(rec('Петренко Олег', 'departure'), rec('Лужин Пётр', 'unknown')));
  t.portal.person('Петренко Олег', '5', 'АВТОБУС');
  await t.say('Петренко Олег выезд\n\nЛужин Пётр\nКюне');
  const plan = t.telegram.sent[0];
  assert.deepEqual(
    plan?.buttons.map((b) => b.text),
    ['Что-то не так'],
  );
  await t.press(plan, 'Что-то не так');
  assert.equal(htmls(t).at(-1), 'Напишите одним сообщением, что не так. Я добавлю это в список доработок.');
  const requests = t.llm.requests.length;
  await t.say('Запомни: Петренко уже работает');
  assert.equal(htmls(t).at(-1), 'Записал в список доработок.');
  assert.deepEqual(entries(t, 'problem'), [
    { text: 'Запомни: Петренко уже работает', plan: { people: 2, items: 1, questions: 1 } },
  ]);
  // The problem is never read by the LLM and changes nothing; the button stays.
  assert.equal(t.llm.requests.length, requests);
  assert.equal(t.store.userRules().length, 0);
  assert.deepEqual(
    t.telegram.sent[0]?.buttons.map((b) => b.text),
    ['Что-то не так'],
  );

  // A forwarded text is a work message, and the bot waits no longer.
  await t.press(plan, 'Что-то не так');
  t.bot.handle(t.message({ text: 'Петренко Олег выезд', ...FORWARDED }));
  await t.bot.idle();
  assert.match(htmls(t).at(-1) ?? '', /^Переведу 1/);
  await t.say('Петренко Олег выезд');
  assert.match(htmls(t).at(-1) ?? '', /^Переведу 1/);
  assert.equal(entries(t, 'problem').length, 1);

  // The plan after an answer has the button too.
  await t.press(t.telegram.sent[1], 'Пропустить');
  t.portal.person('Лужин Пётр', '5', '2_МСК');
  await t.say('Лужин Пётр\nКюне');
  await t.press(t.telegram.sent.at(-1), 'Оформлен');
  const small = t.telegram.sent.find((s) => /^Переведу 1, вопросов: 0.*Лужин/s.test(s.html));
  assert.deepEqual(
    small?.buttons.map((b) => b.text),
    ['Что-то не так'],
  );
});

test('/problem: the same without a plan; a command cancels it', async () => {
  const t = setup([rec('Петренко Олег', 'departure')]);
  await t.say('/problem');
  assert.equal(htmls(t).at(-1), 'Напишите одним сообщением, что не так. Я добавлю это в список доработок.');
  await t.say(`Хун уже работает ${'!'.repeat(600)}`);
  assert.equal(htmls(t).at(-1), 'Записал в список доработок.');
  const [problem] = entries(t, 'problem');
  assert.equal(String(problem?.text).length, 500);
  assert.equal(problem?.plan, undefined);
  assert.equal(t.llm.requests.length, 0);

  await t.say('/problem');
  await t.say('/help');
  await t.say('Петренко Олег выезд');
  assert.equal(entries(t, 'problem').length, 1);
  assert.equal(t.llm.requests.length, 1);
});

test('a typed text without people: what the bot can do; a forwarded one and a table keep the old answer', async () => {
  const t = setup([]);
  await t.say('почему не перевёл вчерашних?');
  assert.equal(htmls(t).at(-1), NOBODY);
  assert.deepEqual(entries(t, 'not_understood'), [{ text: 'почему не перевёл вчерашних?' }]);
  assert.deepEqual(entries(t, 'message'), []);

  t.bot.handle(t.message({ text: 'Всем доброе утро', ...FORWARDED }));
  await t.bot.idle();
  assert.equal(htmls(t).at(-1), 'Не нашёл в сообщении людей.');
  await t.sendFile(
    'a.xlsx',
    xlsx([
      {
        name: 'А',
        rows: [
          ['Объект', 'Смены'],
          ['Склад', '3'],
        ],
      },
    ]),
  );
  assert.equal(htmls(t).at(-1), 'Не нашёл в сообщении людей.');
  assert.equal(entries(t, 'not_understood').length, 1);
});

test('the menu and the help name /problem and /report', async () => {
  const { commands, TEXT } = await import('../src/messages.ts');
  assert.deepEqual(
    commands(false).map((c) => `/${c.command} ${c.description}`),
    [
      '/help Как пользоваться',
      '/rule Научить новому',
      '/rules Мои правила',
      '/wait Ждут ОС',
      '/problem Сообщить о проблеме',
      '/report Отчёт',
    ],
  );
  assert.match(TEXT.help, /«Что-то не так» под планом/);
  assert.match(TEXT.help, /\/problem/);
});

// ---------- The report ----------

const NOW = Date.UTC(2026, 11, 19, 12);
const at = (daysAgo: number, kind: string, data: Record<string, unknown>): JournalEntry => ({
  at: NOW - daysAgo * 24 * 3600 * 1000,
  userId: 42,
  kind,
  data,
});

test('the report counts the old reason of a shared deal under the new text', () => {
  const [text] = renderReport(
    [
      at(1, 'question', { question: 1, reason: 'Это общая сделка, основного в сообщении нет.' }),
      at(1, 'question', {
        question: 2,
        reason: 'Дополнительный соискатель в чужой сделке, своей сделки нет.',
      }),
      at(1, 'answer', { question: 1, kind: 'force', label: 'Перевести всё равно' }),
    ],
    7,
    NOW,
  );
  assert.match(
    text ?? '',
    /• Дополнительный соискатель в чужой сделке, своей сделки нет: 2\. Ответы: Перевести всё равно 1, без ответа 1/,
  );
  assert.doesNotMatch(text ?? '', /общая сделка/);
});

test('the report: every section', () => {
  const message = { people: 8, items: 3, unchanged: 2, questions: 2, notFound: 1, table: false, ms: 5 };
  const unknown = 'Не понял, что с человеком: об этом не сказано или сказано противоречиво.';
  const quote = '… [ТЕЛ1]\nТаблоджикс Крекшино 33 смены (КА Ургант)\nМО';
  const [text] = renderReport(
    [
      at(1, 'message', message),
      at(1, 'message', { ...message, table: true }),
      at(1, 'failure', { where: 'bitrix', during: 'message' }),
      at(1, 'failure', { where: 'telegram', during: 'other' }),
      at(1, 'question', { question: 1, reason: unknown, quote, unknown: true }),
      at(1, 'question', { question: 2, reason: unknown, quote: '… ждёт', unknown: true }),
      at(1, 'question', { question: 3, reason: unknown, quote: '… думает', unknown: true }),
      at(1, 'question', { question: 4, reason: 'Сделка есть, но не там, где я искал: офис 1_.', quote: '' }),
      at(1, 'question', { question: 5, reason: 'Сделка есть, но не там, где я искал: офис АВТОБУС.' }),
      at(1, 'answer', { question: 1, kind: 'skip', label: 'Пропустить' }),
      at(1, 'answer', { question: 2, kind: 'stage', label: 'Оформлен' }),
      at(1, 'answer', { question: 4, kind: 'deal', label: 'выбрана сделка' }),
      at(1, 'answer', { question: 5, kind: 'deal', label: 'выбрана сделка' }),
      at(0, 'rule', {
        change: 'saved',
        rule: 3,
        hint: false,
        line: 'если вышел на линию → РАБОТАЕТ, любой офис',
      }),
      at(0, 'rule', { change: 'deleted', rule: 1, hint: true, line: 'подсказка: статус в колонке «Итог»' }),
      at(0, 'setting', { change: 'saved', setting: 5, line: 'статус «Резерв» → искать также в офисе 3_МСК' }),
      at(0, 'setting', {
        change: 'deleted',
        setting: 4,
        line: 'слово «ОТКАЗ» в фамилии карточки не учитывать',
      }),
      at(0, 'lesson', { from: 'message', text: 'Запомни: вышел на линию', outcome: 'saved', rule: 3 }),
      at(0, 'lesson', {
        from: 'message',
        text: 'Запомни: если отказался, удали сделку',
        outcome: 'cannot',
        reason: 'Бот не умеет удалять сделки.',
      }),
      at(0, 'lesson', {
        from: 'always',
        stage: 'РАБОТАЕТ',
        text: '… на линии',
        outcome: 'unconfirmed',
        rule: 4,
      }),
      at(0, 'problem', {
        text: 'Хун уже работает, а ты пишешь оформлен',
        plan: { people: 8, items: 3, questions: 2 },
      }),
      at(0, 'problem', { text: 'не то' }),
      at(0, 'not_understood', { text: 'почему не перевёл вчерашних?' }),
    ],
    2,
    NOW,
  );
  assert.equal(
    text,
    `Отчёт за 2 дня (18.12–19.12)

Сообщений: 2, из них таблиц 1. Людей: 16
В план: 6 · без изменений: 4 · не найдено в CRM: 2 · вопросов: 4
Сбои: нейросеть 0, Битрикс24 1, другое 1

Вопросы
• Не понял, что с человеком: 3. Ответы: Пропустить 1, Оформлен 1, без ответа 1
• Сделка есть, но не там, где я искал: 2. Ответы: выбрана сделка 2

Правила и настройки
• 19.12 сохранено правило 3: если вышел на линию → РАБОТАЕТ, любой офис
• 19.12 удалена подсказка 1: подсказка: статус в колонке «Итог»
• 19.12 настройка 5: статус «Резерв» → искать также в офисе 3_МСК
• 19.12 удалена настройка 4: слово «ОТКАЗ» в фамилии карточки не учитывать

Уроки, которые не получились
• 19.12 «Запомни: если отказался, удали сделку» → не умею: Бот не умеет удалять сделки.
• 19.12 «Всегда так», РАБОТАЕТ: «… на линии» → не подтверждено

Что-то не так
• 19.12, план на 8 человек: «Хун уже работает, а ты пишешь оформлен»
• 19.12: «не то»

Не понял сообщение
• 19.12 «почему не перевёл вчерашних?»

О чём спрашивал «не понял, что с человеком»
• «… [ТЕЛ1]\\nТаблоджикс Крекшино 33 смены (КА Ургант)\\nМО» → Пропустить
• «… ждёт» → Оформлен
• «… думает» → без ответа`,
  );
});

test('the report: empty, the days, a long list', () => {
  assert.deepEqual(renderReport([], 1, NOW), ['Отчёт за 1 день (19.12)\n\nЗа это время ничего не было.']);
  assert.match(renderReport([], 7, NOW)[0] ?? '', /^Отчёт за 7 дней \(13\.12–19\.12\)/);
  // Moscow days: 22:00 UTC is already the next day there.
  assert.match(renderReport([], 2, Date.UTC(2026, 11, 31, 22))[0] ?? '', /\(31\.12–01\.01\)/);
  assert.deepEqual(['7', '30', undefined, '0', '31', 'x', '1.5'].map(reportDays), [7, 30, 2, 2, 2, 2, 2]);

  const problems = Array.from({ length: 20 }, (_, i) =>
    at(0, 'problem', { text: `№${i} ${'я'.repeat(480)}` }),
  );
  const parts = renderReport(problems, 2, NOW);
  assert.equal(parts.length, 2);
  for (const part of parts) assert.ok(part.length <= 4096);
  const whole = parts.join('\n');
  assert.ok(!whole.includes('«№4 ') && whole.includes('«№5 ') && whole.includes('«№19 '));
  assert.ok(whole.endsWith('• ещё 5'));
  // No section without lines.
  assert.ok(!whole.includes('Вопросы') && !whole.includes('Не понял'));
});

test('/report in the chat and from the command line give the same text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'report-'));
  const path = join(dir, 'bot.sqlite');
  try {
    const t = setup([rec('Петренко Олег', 'departure'), rec('Лужин Пётр', 'unknown')], {
      store: new Store(path),
    });
    t.portal.person('Петренко Олег', '5', 'АВТОБУС');
    await t.say('Петренко Олег выезд\n\nЛужин Пётр\nКюне 33 смены');
    await t.press(t.telegram.sent[1], 'Пропустить');
    await t.say('/problem');
    await t.say('не то');
    const before = t.telegram.sent.length;
    await t.say('/report');
    const chat = htmls(t).slice(before).join('\n');
    assert.match(chat, /^Отчёт за 2 дня \(/);
    assert.match(
      chat,
      /\nСообщений: 1, из них таблиц 0\. Людей: 2\nВ план: 1 · без изменений: 0 · не найдено в CRM: 0 · вопросов: 1\n/,
    );
    assert.match(chat, /\n• Не понял, что с человеком: 1\. Ответы: Пропустить 1\n/);
    assert.match(chat, /\n• «…\\nКюне 33 смены» → Пропустить$/);
    // The bot keeps the database open while the report is read.
    const run = (...args: string[]) =>
      execFileSync(process.execPath, ['src/report.ts', ...args], {
        env: { ...process.env, DB_PATH: path },
        encoding: 'utf8',
      });
    assert.equal(run(), `${chat}\n`);
    await t.say('/report 7');
    assert.equal(run('7'), `${htmls(t).at(-1)}\n`);
    assert.match(htmls(t).at(-1) ?? '', /^Отчёт за 7 дней/);
    t.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the report is escaped for Telegram', async () => {
  const t = setup([]);
  await t.say('/problem');
  await t.say('<b>не то</b> & всё');
  await t.say('/report');
  assert.match(htmls(t).at(-1) ?? '', /«&lt;b&gt;не то&lt;\/b&gt; &amp; всё»/);
});
