import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { readConfig } from '../src/config.ts';
import { parsePeople } from '../src/import-people.ts';
import type { LlmRecord } from '../src/llm.ts';
import { ownLines, renderPlan } from '../src/messages.ts';
import { Store } from '../src/store.ts';
import { proxyFetch, TelegramClient } from '../src/telegram.ts';
import { collectLog, type FakePortal, llmBody, noSleep, rec, setup, USER, xlsx } from './fakes.ts';

test('plan, «Без изменений» and questions', async () => {
  const t = setup([
    rec('Петренко Олег Игоревич', 'departure'),
    rec('Зорин Глеб', 'departure'),
    rec('Белов Иван', 'departure'),
    rec('Крылов Семён', 'transfer'),
    rec('Лужин Пётр Ильич', 'unknown'),
  ]);
  const id = t.portal.person('Петренко Олег Игоревич', '5', 'АВТОБУС');
  t.portal.person('Зорин Глеб', '7', 'АВТОБУС');
  await t.say(
    'Петренко Олег Игоревич\nЗорин Глеб\nБелов Иван\nвыезд\n\nКрылов Семён\n\nЛужин Пётр Ильич\nКюне <33> смены',
  );
  assert.equal(t.telegram.sent.length, 2);
  assert.equal(
    t.telegram.sent[0]?.html,
    `Переведу 1, вопросов: 1

<b>ОФОРМЛЕН</b>
1. Петренко Олег Игоревич
   АВТОБУС, сейчас Приглашен · <a href="https://portal.bitrix24.ru/crm/deal/details/${id}/">сделка</a>

<b>Без изменений</b>
Крылов Семён: перевод на другой объект
Зорин Глеб: уже ОФОРМЛЕН
Белов Иван: не нашёл сделку: такого человека в CRM нет

Пробный режим: сделки не двигаю.`,
  );
  const q = t.telegram.sent[1];
  assert.match(q?.html ?? '', /Лужин Пётр Ильич: что сделать\?.*Кюне &lt;33&gt; смены.*не сказано/s);
  assert.deepEqual(
    q?.buttons.map((b) => b.text),
    ['Оформлен', 'Не оформлен', 'Работает', 'Не работает', 'Пропустить'],
  );
});

test('the plan says why there is no deal', async () => {
  const t = setup([rec('Зорин Глеб', 'departure'), rec('Белов Иван', 'departure')]);
  const c = t.portal.contact('Зорин', 'Глеб');
  t.portal.deal(c, '16', '2_МСК', '2026-01-01');
  const ids = [
    t.portal.deal(c, '16', 'АВТОБУС', '2026-02-03'),
    t.portal.deal(c, '14', '2_МСК', '2026-02-02'),
    t.portal.deal(c, 'WON', 'АВТОБУС', '2026-02-01'),
  ];
  t.portal.deal(c, '9', '', '');
  t.portal.person('Белов Иван', '9', '', '');
  await t.say('Зорин Глеб\nБелов Иван\nвыезд');
  const link = (i: number) => `<a href="https://portal.bitrix24.ru/crm/deal/details/${ids[i]}/">сделка</a>`;
  const html = t.telegram.sent[0]?.html ?? '';
  assert.ok(
    html.includes(
      `Зорин Глеб: не нашёл сделку в ПРИГЛАШЕН или ЕДЕТ, есть: АВТОБУС, ОТКАЗ · ${link(0)}; 2_МСК, НЕ ОФОРМЛЕН · ${link(1)}; АВТОБУС, РАБОТАЕТ · ${link(2)}\n`,
    ),
    html,
  );
  assert.ok(html.includes('Белов Иван: не нашёл сделку\n'), html);
});

test('a card with a typo in the last name: the plan says what is true about it and names it', async () => {
  const people = [
    'Петренко Ольга Игоревна',
    'Сидорчук Анна Львовна',
    'Лужин Пётр Ильич',
    'Белов Иван Юрьевич',
  ];
  const t = setup(people.map((fio) => rec(fio, 'list_reserve')));
  const done = t.portal.contact('Петренкова', 'Ольга', 'Игоревна');
  t.portal.deal(done, '14', '1_МСК', '2026-02-03');
  t.portal.deal(done, '14', '1_МСК', '2026-02-04');
  t.portal.deal(done, '16', '1_МСК', '2026-02-05');
  const id = t.portal.person('Сидорчюк Анна Львовна', '16', 'АВТОБУС');
  t.portal.person('Лужен Пётр Ильич', '5', '', '');
  await t.say(people.map((fio) => `${fio} Резерв`).join('\n'));
  assert.equal(
    t.telegram.sent[0]?.html,
    `Переводить нечего.

<b>Без изменений</b>
Петренко Ольга Игоревна: уже НЕ ОФОРМЛЕН (в CRM: Петренкова Ольга Игоревна)
Сидорчук Анна Львовна: не нашёл сделку в ПРИГЛАШЕН или ЕДЕТ, есть: АВТОБУС, ОТКАЗ · <a href="https://portal.bitrix24.ru/crm/deal/details/${id}/">сделка</a> (в CRM: Сидорчюк Анна Львовна)
Лужин Пётр Ильич: не нашёл сделку (в CRM: Лужен Пётр Ильич)
Белов Иван Юрьевич: не нашёл сделку: такого человека в CRM нет

Пробный режим: сделки не двигаю.`,
  );
  assert.equal(t.telegram.sent.length, 1);
});

test('an empty plan', async () => {
  const t = setup([rec('Белов Иван', 'departure')]);
  await t.say('Белов Иван выезд');
  assert.match(
    t.telegram.sent[0]?.html ?? '',
    /^Переводить нечего\.\n\n<b>Без изменений.*не нашёл сделку: такого человека в CRM нет/s,
  );
});

test('stage question → small plan; the second press does nothing', async () => {
  const t = setup([rec('Лужин Пётр', 'unknown')]);
  t.portal.person('Лужин Пётр', '5', '2_МСК');
  await t.say('Лужин Пётр\nКюне');
  const q = t.telegram.sent[1];
  await t.press(q, 'Не оформлен');
  assert.match(t.telegram.sent[2]?.html ?? '', /^Переведу 1, вопросов: 0.*НЕ ОФОРМЛЕН.*2_МСК, сейчас/s);
  assert.match(t.telegram.sent[1]?.html ?? '', /Ответ: Не оформлен$/);
  await t.press(q, 'Работает');
  assert.equal(t.telegram.sent.length, 4);
  assert.equal(t.telegram.sent[3]?.html, 'Делать так всегда, когда написано так же?');
  assert.equal(t.telegram.toasts.at(-1), 'Уже отвечено.');
});

test('deal question → applicant question → small plan', async () => {
  const t = setup([rec('Петренко Олег', 'departure')]);
  const id = t.portal.person('Петренко Олег', '5', '2_МСК', '2026-02-03', ['Сидорчук Анна']);
  await t.say('Петренко Олег выезд');
  assert.match(t.telegram.sent[1]?.html ?? '', /\nСделка есть, но не там, где я искал: офис АВТОБУС\.\n1\. /);
  await t.press(t.telegram.sent[1], '2_МСК, 03.02, Приглашен');
  const q = t.telegram.sent[2];
  assert.match(q?.html ?? '', /переводить\?.*Сидорчук Анна: своей сделки нет/s);
  // The office of the chosen deal was not the one of the case: the offer to remember it (SPEC §5).
  assert.match(t.telegram.sent[3]?.html ?? '', /всегда искать и в офисе 2_МСК\?$/);
  await t.press(q, 'Перевести всё равно');
  assert.match(t.telegram.sent[4]?.html ?? '', new RegExp(`Переведу 1.*details/${id}/`, 's'));
});

test('every question about a deal says the stage; «что сделать?» does not', async () => {
  const ask = async (record: LlmRecord, text: string, prepare: (p: FakePortal) => void) => {
    const t = setup([record]);
    prepare(t.portal);
    await t.say(text);
    assert.equal(t.telegram.sent.length, 2, text);
    return t.telegram.sent[1]?.html ?? '';
  };
  const says = (stage: string) =>
    new RegExp(`\\?</b>\n<blockquote>.*</blockquote>\nХочу перевести в <b>${stage}</b>\\.\n`, 's');
  const departure = rec('Зорин Глеб Ильич', 'departure');

  const several = await ask(departure, 'Зорин Глеб Ильич выезд', (p) => {
    const c = p.contact('Зорин', 'Глеб', 'Ильич');
    p.deal(c, '5', 'АВТОБУС', '2026-02-03');
    p.deal(c, '6', 'АВТОБУС', '2026-02-05');
  });
  assert.match(several, /какая сделка\?.*несколько подходящих сделок/s);
  assert.match(several, says('ОФОРМЛЕН'));

  const office = await ask(rec('Зорин Глеб Ильич', 'list_reserve'), 'Зорин Глеб Ильич Резерв', (p) =>
    p.person('Зорин Глеб Ильич', '5', '3_МСК'),
  );
  assert.match(office, /какая сделка\?.*\nСделка есть, но не там, где я искал: офис 1_\.\n/s);
  assert.match(office, says('НЕ ОФОРМЛЕН'));

  const similar = await ask(rec('Зорин Глеб Ильич', 'adaptation'), 'Зорин Глеб Ильич адаптация', (p) =>
    p.person('Зорина Глеб Ильич', '5', 'АВТОБУС'),
  );
  assert.match(similar, /какая сделка\?.*есть похожие/s);
  assert.match(similar, says('РАБОТАЕТ'));

  const shared = await ask(rec('Зорин Глеб Ильич', 'set_not_working'), 'Зорин Глеб Ильич не работает', (p) =>
    p.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Зорин Глеб Ильич']),
  );
  assert.match(
    shared,
    /переводить\?.*Зорин Глеб Ильич — дополнительный соискатель в сделке: Петренко Олег, своей сделки нет\./s,
  );
  assert.match(shared, says('НЕ РАБОТАЕТ'));

  const applicant = await ask(departure, 'Зорин Глеб Ильич выезд', (p) =>
    p.person('Зорин Глеб Ильич', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']),
  );
  assert.match(applicant, /переводить\?.*есть соискатель/s);
  assert.match(applicant, says('ОФОРМЛЕН'));

  const stage = await ask(rec('Зорин Глеб Ильич', 'unknown'), 'Зорин Глеб Ильич\nКюне', () => {});
  assert.match(stage, /что сделать\?/);
  assert.doesNotMatch(stage, /Хочу перевести/);
});

const LIST = [
  'Ирина, [Dec 18, 2026 at 12:36:40 PM]:',
  'Петренко Олег Игоревич        Направлен на работу',
  'Сидорчук Анна Львовна        Резерв',
  'Лужин Пётр Ильич        Резерв',
  'Крылов Семён Андреевич        Направлен на работу',
].join('\n');
const LIST_PEOPLE = [
  'Петренко Олег Игоревич',
  'Сидорчук Анна Львовна',
  'Лужин Пётр Ильич',
  'Крылов Семён Андреевич',
];

test('the quote of a question: in a list with own statuses only the line of the person', async () => {
  const t = setup(LIST_PEOPLE.map((fio, i) => rec(fio, i % 3 === 0 ? 'list_sent' : 'list_reserve')));
  const id = t.portal.person('Лужин Пётр Ильич', '5', '3_МСК', '2026-12-21');
  await t.say(LIST);
  assert.equal(
    t.telegram.sent[1]?.html,
    `<b>Лужин Пётр Ильич: какая сделка?</b>
<blockquote>Лужин Пётр Ильич        Резерв</blockquote>
Хочу перевести в <b>НЕ ОФОРМЛЕН</b>.
Сделка есть, но не там, где я искал: офис 1_.
1. Лужин Пётр Ильич: 3_МСК, 21.12, Приглашен · <a href="https://portal.bitrix24.ru/crm/deal/details/${id}/">сделка</a>`,
  );
  // The reading LLM still gets the whole message.
  assert.equal(t.llm.requests[0]?.user, `Сообщение:\n${LIST.replace(/ {2,}/g, ' ')}`);
});

test('the quote of a question: the whole block when the status is not on the line of the person', () => {
  const others = (fio: string) => LIST_PEOPLE.filter((p) => p !== fio);
  const quote = (block: string, fio: string) => ownLines(block, fio, others(fio));
  assert.equal(quote(LIST, 'Сидорчук Анна Львовна'), 'Сидорчук Анна Львовна        Резерв');
  // Case, Ё/Е and a name without the patronymic.
  assert.equal(quote(LIST, 'ЛУЖИН Петр'), 'Лужин Пётр Ильич        Резерв');

  // Two names followed by one common line; phones and dates are not a status.
  const event =
    'Петренко Олег Игоревич 8(999)000-00-01\nСидорчук Анна Львовна 03.02.1990 г.р.\n5 февраля выезд';
  assert.equal(quote(event, 'Петренко Олег Игоревич'), event);
  assert.equal(quote(event, 'Сидорчук Анна Львовна'), event);
  // The patronymic is in the text, but not in the name the LLM returned.
  assert.equal(quote(event, 'Сидорчук Анна'), event);

  // Names with the stage once at the end.
  const atEnd = 'Петренко Олег Игоревич\nСидорчук Анна Львовна\nЛужин Пётр Ильич оформлены';
  assert.equal(quote(atEnd, 'Петренко Олег Игоревич'), atEnd);
  assert.equal(quote(atEnd, 'Лужин Пётр Ильич'), 'Лужин Пётр Ильич оформлены');

  // A note on the line of a name is not an own status when a common line follows.
  const note =
    'Петренко Олег Игоревич 8(999)000-00-01 Мах\nСидорчук Анна Львовна 03.02.1990\nОзон 33 смены выезд\nТверь';
  assert.equal(quote(note, 'Петренко Олег Игоревич'), note);
  // A header pasted from Telegram is not such a line.
  const pasted = `Ирина, [Dec 18, 2026 at 12:36:40 PM]:\n${LIST}`;
  assert.equal(quote(pasted, 'Сидорчук Анна Львовна'), 'Сидорчук Анна Львовна        Резерв');

  // One person in a block.
  const alone = 'Лужин Пётр Ильич отказался\nКюне 33 смены';
  assert.equal(quote(alone, 'Лужин Пётр Ильич'), alone);
  assert.equal(quote('Зорин Глеб выезд', 'Зорин Глеб'), 'Зорин Глеб выезд');

  // Two people with one last name: each has an own line.
  const family = 'Петренко Олег Игоревич Резерв\nПетренко Анна Львовна Направлен на работу';
  assert.equal(
    ownLines(family, 'Петренко Анна Львовна', ['Петренко Олег Игоревич']),
    'Петренко Анна Львовна Направлен на работу',
  );
});

test('«Пропустить», and a press when Bitrix is down can be repeated', async () => {
  const t = setup([rec('Лужин Пётр', 'refused')]);
  t.portal.person('Лужин Пётр', '5', '2_МСК');
  await t.say('Лужин Пётр отказался');
  const q = t.telegram.sent[1];
  t.portal.down = true;
  await t.press(q, 'Не оформлен');
  assert.match(t.telegram.sent[2]?.html ?? '', /Битрикс24 сейчас не отвечает/);
  t.portal.down = false;
  await t.press(q, 'Пропустить');
  assert.equal(t.telegram.sent.length, 3);
  assert.match(t.telegram.sent[1]?.html ?? '', /Ответ: Пропустить$/);
});

test('two people on one deal: one move; with different stages both become questions', async () => {
  const same = setup([rec('Петренко Олег', 'departure'), rec('Сидорчук Анна', 'departure')]);
  same.portal.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']);
  await same.say('Петренко Олег\nСидорчук Анна\nвыезд');
  assert.match(
    same.telegram.sent[0]?.html ?? '',
    /Переведу 1, вопросов: 0.*Сидорчук Анна: соискатель в сделке: Петренко Олег, она уже в плане/s,
  );

  // The applicant first: the deal stays in the plan under the name of the main person.
  const reversed = setup([rec('Сидорчук Анна', 'departure'), rec('Петренко Олег', 'departure')]);
  reversed.portal.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']);
  await reversed.say('Сидорчук Анна\nПетренко Олег\nвыезд');
  const plan = reversed.telegram.sent[0]?.html ?? '';
  assert.match(plan, /Переведу 1, вопросов: 0\n\n<b>ОФОРМЛЕН<\/b>\n1\. Петренко Олег\n/);
  assert.match(plan, /Сидорчук Анна: соискатель в сделке: Петренко Олег, она уже в плане/);

  const differ = setup([rec('Петренко Олег', 'departure'), rec('Сидорчук Анна', 'no_show')]);
  differ.portal.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']);
  await differ.say('Петренко Олег выезд\n\nСидорчук Анна в офисе нет');
  assert.match(differ.telegram.sent[0]?.html ?? '', /Переведу 0, вопросов: 2/);
});

test('a shared deal without its main person in the message is a question', async () => {
  const t = setup([rec('Сидорчук Анна', 'departure')]);
  t.portal.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна', 'Зорин Глеб']);
  await t.say('Сидорчук Анна выезд');
  assert.match(t.telegram.sent[0]?.html ?? '', /^Переведу 0, вопросов: 1/);
  const q = t.telegram.sent[1];
  assert.match(
    q?.html ?? '',
    /Сидорчук Анна: переводить\?<\/b>\n<blockquote>.*<\/blockquote>\nХочу перевести в <b>ОФОРМЛЕН<\/b>\.\nСидорчук Анна — дополнительный соискатель в сделке: Петренко Олег, своей сделки нет\.\nСделка: /s,
  );
  assert.deepEqual(
    q?.buttons.map((b) => b.text),
    ['Перевести всё равно', 'Пропустить'],
  );
  // The other applicant is still checked.
  await t.press(q, 'Перевести всё равно');
  assert.match(t.telegram.sent[2]?.html ?? '', /Зорин Глеб: своей сделки нет/);
  await t.press(t.telegram.sent[2], 'Перевести всё равно');
  assert.match(t.telegram.sent[3]?.html ?? '', /^Переведу 1.*соискатель в сделке: Петренко Олег/s);
});

test('no «общая сделка» is left in the texts of the user', async () => {
  const { readFileSync } = await import('node:fs');
  for (const file of ['src/messages.ts', 'src/bot.ts', 'src/resolve.ts']) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /общ(ая|ей|ую) сделк/i, file);
  }
});

test('a stage question remembers who was in the message', async () => {
  const t = setup([rec('Сидорчук Анна', 'unknown'), rec('Петренко Олег', 'transfer')]);
  t.portal.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']);
  await t.say('Сидорчук Анна\n\nПетренко Олег перевод');
  await t.press(t.telegram.sent[1], 'Оформлен');
  assert.match(t.telegram.sent[2]?.html ?? '', /^Переведу 1, вопросов: 0/);
});

test('names of earlier messages count for the applicants check', async () => {
  const t = setup([
    () => llmBody([rec('Сидорчук Анна Львовна', 'transfer')]),
    () => llmBody([rec('Петренко Олег', 'departure')]),
  ]);
  t.portal.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']);
  await t.say('Сидорчук Анна Львовна перевод');
  await t.say('Петренко Олег выезд');
  assert.match(t.telegram.sent[1]?.html ?? '', /Переведу 1, вопросов: 0/);
});

test('xlsx file, a lost row becomes a question with that row, the caption is not lost silently', async () => {
  const t = setup([rec('Зорин Глеб', 'list_reserve')]);
  t.portal.person('Зорин Глеб', '5', '1_МСК');
  const file = xlsx([
    {
      name: 'А',
      rows: [
        ['ФИО', 'Статус'],
        ['Зорин Глеб', 'Резерв'],
        ['Белов Иван', 'Резерв'],
      ],
    },
  ]);
  await t.sendFile('Список.xlsx', file, { caption: 'срочно' });
  const [plan, caption, q] = t.telegram.sent;
  assert.match(caption?.html ?? '', /Подпись к файлу не читаю/);
  assert.match(plan?.html ?? '', /Переведу 1, вопросов: 1.*НЕ ОФОРМЛЕН/s);
  assert.match(
    q?.html ?? '',
    /Белов Иван: что сделать\?.*<blockquote>ФИО: Белов Иван\nСтатус: Резерв<\/blockquote>/s,
  );
});

test('the report of the operators: rows with a source are not people', async () => {
  const people = ['Зорин Глеб Олегович', 'Белов Иван Юрьевич', 'Лужин Пётр Ильич'];
  const t = setup(people.map((fio) => rec(fio, 'list_reserve')));
  for (const fio of people) t.portal.person(fio, '5', '1_МСК');
  const row = (fio: string) => [fio, null, 'Резерв', 'Комплектовщик', null, '03.02.2026', 30, 'Вахта'];
  const group = (name: string, mail: string) => [name, null, mail, null, null, null, null, null];
  const file = xlsx([
    {
      name: 'Отчет',
      merges: ['A1:H1', 'A2:B2', 'C2:H2', 'A3:B3', 'A4:B4', 'C4:H4', 'A5:B5', 'A6:B6', 'A7:B7', 'C7:H7'],
      rows: [
        ['Отчет о работе операторов подбора [Отправка источникам]Период: 3 февраля 2026 г.'],
        ['Источник привлечения', null, 'Адрес источника'],
        [
          'Кандидат',
          null,
          'Статус',
          'Вакансия.Позиция.Объект',
          'Причина отправки в резерв',
          'Дата создания',
          'Срок вахты',
          'Тип работы',
        ],
        group('КА Ромашка (ROMA)', 'agency@example.com'),
        row('Зорин Глеб Олегович'),
        row('Белов Иван Юрьевич'),
        group('Василёк Подбор', 'second@example.com'),
        row('Лужин Пётр Ильич'),
      ],
    },
  ]);
  await t.sendFile('Отчет.xlsx', file);
  assert.equal(t.llm.requests.length, 1);
  assert.equal(t.telegram.sent.length, 1);
  assert.match(t.telegram.sent[0]?.html ?? '', /^Переведу 3, вопросов: 0/);
});

test('a large table: several LLM requests, one plan', async () => {
  const t = setup([
    () => {
      // The fake reads the names from the request, as the real LLM does.
      const names = t.llm.requests.at(-1)?.user.match(/^.+(?= \| Резерв$)/gm) ?? [];
      return llmBody(names.map((fio) => rec(fio, 'list_reserve')));
    },
  ]);
  const rows = Array.from({ length: 50 }, (_, i) => [`Зорин${'а'.repeat(i + 1)} Глеб`, 'Резерв']);
  await t.sendFile('a.xlsx', xlsx([{ name: 'А', rows: [['ФИО', 'Статус'], ...rows] }]));
  assert.equal(t.llm.requests.length, 2);
  // One plan; with the longer text of fix round 05b it takes two messages.
  const all = t.telegram.sent.map((s) => s.html).join('\n');
  assert.equal(all.match(/^Переводить нечего\./gm)?.length, 1);
  assert.equal(all.match(/не нашёл сделку: такого человека в CRM нет/g)?.length, 50);
});

test('an invented person: the message is shown as a question', async () => {
  const t = setup([rec('Выдуман Кто', 'departure')]);
  await t.say('Зорин Глеб выезд');
  assert.match(t.telegram.sent[1]?.html ?? '', /Зорин Глеб выезд.*Не понял, о ком/s);
});

test('a stranger and a group get no answer', async () => {
  const t = setup([rec('Зорин Глеб', 'departure')]);
  await t.say('Зорин Глеб выезд', 666);
  await t.say('/start', 666);
  t.bot.handle(t.message({ text: 'Зорин Глеб выезд', chat: { id: -5, type: 'group' } }));
  await t.bot.idle();
  assert.equal(t.telegram.sent.length, 0);
  assert.equal(t.llm.requests.length, 0);
});

test('/start, /help, a picture, a pdf, a broken xlsx', async () => {
  const t = setup();
  await t.say('/start');
  await t.say('/help');
  t.bot.handle(t.message({ photo: [{}], caption: 'Зорин Глеб' }));
  await t.sendFile('a.pdf', new Uint8Array(3));
  await t.sendFile('a.xlsx', new Uint8Array(3));
  const [start, help, ...bad] = t.telegram.sent.map((s) => s.html);
  assert.match(start ?? '', /^Я читаю рабочие сообщения.*пока не читаю\.$/s);
  assert.equal(help, start);
  assert.deepEqual(bad, Array(3).fill('Не могу прочитать такой файл. Пришлите текст или таблицу Excel.'));
});

test('LLM down, Bitrix down, changed stages', async () => {
  const llm = setup([() => new Response('', { status: 500 })]);
  await llm.say('Зорин Глеб выезд');
  assert.equal(llm.telegram.sent[0]?.html, 'Нейросеть сейчас не отвечает. Попробуйте позже.');

  const crm = setup([rec('Зорин Глеб', 'departure')]);
  crm.portal.down = true;
  await crm.say('Зорин Глеб выезд');
  assert.match(crm.telegram.sent[0]?.html ?? '', /Битрикс24 сейчас не отвечает/);

  const changed = setup([rec('Зорин Глеб', 'departure')]);
  changed.portal.stages['14'] = 'АРХИВ';
  await changed.say('Зорин Глеб выезд');
  assert.match(changed.telegram.sent[0]?.html ?? '', /изменились стадии или поля: НЕ ОФОРМЛЕН/);
});

test('the user sees why the LLM or Bitrix24 does not work', async () => {
  const http = (status: number) => () => new Response('', { status });
  const llmText = async (answers: (() => Response)[]) => {
    const t = setup(answers);
    await t.say('Зорин Глеб выезд');
    return t.telegram.sent[0]?.html ?? '';
  };
  for (const code of [401, 402, 403]) assert.match(await llmText([http(code)]), /Проверьте ключ и баланс/);
  assert.match(await llmText([http(403), http(500)]), /Проверьте ключ и баланс/);
  assert.match(await llmText([http(429)]), /Слишком много запросов/);
  assert.match(await llmText([http(400)]), /сейчас не отвечает/);

  const inBatch = (error: unknown) => () =>
    Response.json({ result: { result: [], result_error: Object.fromEntries([[0, error]]) } });
  const crmText = async (failure: () => Response) => {
    const t = setup([rec('Зорин Глеб', 'departure')]);
    t.portal.failures = [failure];
    await t.say('Зорин Глеб выезд');
    return t.telegram.sent[0]?.html ?? '';
  };
  for (const denied of [
    () => new Response('<html>', { status: 401 }),
    () => Response.json({ error: 'SOMETHING_NEW' }, { status: 403 }),
    () => Response.json({ error: 'INVALID_CREDENTIALS' }, { status: 400 }),
    inBatch({ error: 'insufficient_scope' }),
  ]) {
    assert.match(await crmText(denied), /не принимает вебхук/);
  }
  assert.match(await crmText(() => Response.json({ error: 'X' }, { status: 400 })), /сейчас не отвечает/);
  // An error without a code must not look like an empty list.
  assert.match(await crmText(inBatch({ error: '' })), /сейчас не отвечает/);
});

test('split text is joined, a late message is not', async () => {
  const t = setup([rec('Зорин Глеб', 'departure')]);
  const long = 'а'.repeat(4000);
  t.bot.handle(t.message({ text: long }));
  t.bot.handle(t.message({ text: 'Зорин Глеб выезд' }));
  await t.bot.idle();
  assert.equal(t.llm.requests.length, 1);
  assert.ok(t.llm.requests[0]?.user.endsWith('а\n\nЗорин Глеб выезд'));

  t.bot.handle(t.message({ text: long }));
  t.bot.handle(t.message({ text: 'Зорин Глеб выезд', date: 1_770_000_006 }));
  await t.bot.idle();
  assert.equal(t.llm.requests.length, 3);

  t.bot.handle(t.message({ text: long }));
  await wait(60); // nothing comes: the text goes on alone
  await t.bot.idle();
  assert.equal(t.llm.requests.length, 4);
});

test('a repeated update is processed once, an unfinished message goes on after a restart', async () => {
  const t = setup([rec('Зорин Глеб', 'departure')]);
  const update = t.message({ text: 'Зорин Глеб выезд' });
  t.bot.handle(update);
  t.bot.handle(update);
  await t.bot.idle();
  assert.equal(t.llm.requests.length, 1);

  const lost = t.store.addMessage({ userId: USER, telegramId: 900, sentAt: 1, text: 'Зорин Глеб выезд' });
  t.bot.resume();
  await t.bot.idle();
  assert.equal(t.llm.requests.length, 2);
  assert.ok(lost);
  assert.equal(t.store.unfinished().length, 0);

  const poison = t.store.addMessage({ userId: USER, telegramId: 901, sentAt: 1, text: 'x' });
  t.store.startAttempt([poison?.id ?? 0]);
  t.store.startAttempt([poison?.id ?? 0]);
  t.bot.resume();
  await t.bot.idle();
  assert.match(t.telegram.sent.at(-1)?.html ?? '', /не обработано/);
  assert.equal(t.store.unfinished().length, 0);
});

test('a long plan is split between people', () => {
  const items = Array.from({ length: 80 }, (_, i) => ({
    fio: `Петренко Олег Номер${i}`,
    target: '7' as const,
    deal: {
      id: String(i),
      stage: '5',
      contactId: '1',
      office: 'АВТОБУС',
      date: '2026-02-03',
      applicants: [],
    },
    notes: [],
  }));
  const messages = renderPlan({ items, unchanged: [], questions: 0 }, () => 'ПРИГЛАШЕН');
  assert.ok(messages.length > 1);
  for (const [i, m] of messages.entries()) {
    assert.ok(m.length <= 4096);
    if (i > 0) assert.match(m, /^<b>ОФОРМЛЕН<\/b>\n\d+\. /);
    assert.equal(m.match(/<a /g)?.length, m.match(/\d+\. Петренко/g)?.length);
  }
  assert.match(messages.at(-1) ?? '', /80\. Петренко.*Пробный режим: сделки не двигаю\.$/s);
});

test('logs of a full run have no personal data and no secrets', async () => {
  const t = setup([
    () => new Response('Петренко', { status: 500 }),
    () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'Петренко' } }] }),
    () => llmBody([rec('Петренко Олег', 'departure', { phones: ['[ТЕЛ1]'] }), rec('Зорин Глеб', 'unknown')]),
  ]);
  t.portal.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']);
  await t.say('Петренко Олег 89990000001 выезд\n\nЗорин Глеб');
  t.portal.down = true;
  await t.press(
    t.telegram.sent.find((s) => s.html.includes('что сделать')),
    'Оформлен',
  );
  await t.sendFile('Петренко.xlsx', new Uint8Array(3));

  const { log, lines } = collectLog();
  const token = '123:telegram-secret';
  let calls = 0;
  const client = new TelegramClient({
    token,
    log,
    sleep: noSleep,
    fetch: async (url) => {
      if (calls++ === 0) throw new TypeError(`connect failed ${url}`);
      return Response.json({ ok: true, result: {} });
    },
  });
  await client.send(1, 'Петренко Олег');
  assert.equal(calls, 2);

  const all = [...t.lines, ...lines].join('\n');
  assert.ok(t.lines.length > 8 && lines.length === 1);
  assert.doesNotMatch(all, /[а-яё]/i);
  assert.doesNotMatch(all, /999000|secret|portal\.invalid|https?:/);
});

test('the proxy gets the domain name, so DNS goes through it', async () => {
  const { createServer } = await import('node:net');
  let asked = Buffer.alloc(0);
  const server = createServer((socket) => {
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]));
      socket.once('data', (d) => {
        asked = Buffer.from(d);
        socket.destroy();
      });
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const get = proxyFetch(`socks5://127.0.0.1:${port}`);
  await assert.rejects(
    get('https://api.telegram.org/x', { method: 'GET', signal: AbortSignal.timeout(2000) }),
  );
  server.close();
  assert.equal(asked[3], 3); // address type: domain name
  assert.ok(asked.includes('api.telegram.org'));
});

test('import of old names', () => {
  const { names, skipped } = parsePeople(`# Правила
- не это: Чужой Человек
## Все ФИО из списков
- 03.02 12:30: Петренко Олег Игоревич; Зорин Глеб (повтор); Белов Иван.
- без списка
## Дальше
- и не это: Чужой Человек`);
  assert.deepEqual(names, ['Петренко Олег Игоревич', 'Зорин Глеб', 'Белов Иван']);
  assert.equal(skipped, 1);
  const store = new Store(':memory:');
  assert.equal(store.addPeople(names), 3);
  assert.equal(store.addPeople(['зорин глеб']), 0);
});

test('cleanup after 30 days keeps people_seen', () => {
  let now = 0;
  const store = new Store(':memory:', () => now);
  store.addMessage({ userId: 1, telegramId: 1, sentAt: 1, text: 'x' });
  const q = store.addQuestion(1, {});
  store.addPeople(['Зорин Глеб']);
  now = 29 * 24 * 3600 * 1000;
  store.cleanup();
  assert.ok(store.question(q, 1));
  now = 31 * 24 * 3600 * 1000;
  store.cleanup();
  assert.equal(store.question(q, 1), null);
  assert.equal(store.unfinished().length, 0);
  assert.equal(store.peopleSeen().length, 1);
});

test('settings: wrong ones are named without their values', () => {
  const env = {
    TELEGRAM_BOT_TOKEN: 'oops-secret',
    TELEGRAM_PROXY_URL: 'socks5://egress-prod:1080',
    ALLOWED_USER_IDS: '1, 2',
    BITRIX_WEBHOOK_URL: 'https://x.invalid/rest/1/k',
    YC_API_KEY: 'k',
    YC_FOLDER_ID: 'f',
    DB_PATH: ':memory:',
    MOVES_ENABLED: 'true',
  };
  assert.throws(() => readConfig({ ...env, MOVES_ENABLED: 'yes' }), {
    message: 'Missing or wrong settings: TELEGRAM_BOT_TOKEN, MOVES_ENABLED',
  });
  const ok = readConfig({ ...env, TELEGRAM_BOT_TOKEN: '1:a', MOVES_ENABLED: 'false' });
  // The owner's switch: off unless it is exactly «true».
  assert.equal(ok.movesEnabled, false);
  assert.equal(readConfig({ ...env, TELEGRAM_BOT_TOKEN: '1:a', MOVES_ENABLED: '' }).movesEnabled, false);
  assert.equal(readConfig({ ...env, TELEGRAM_BOT_TOKEN: '1:a' }).movesEnabled, true);
  assert.deepEqual([...ok.allowedUsers], [1, 2]);
  assert.equal(ok.bitrixWebhook, 'https://x.invalid/rest/1/k/');
});
