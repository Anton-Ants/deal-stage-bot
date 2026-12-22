import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTable, rowWithHeaders, textSource, UnreadableFile } from '../src/table.ts';
import { xlsx } from './fakes.ts';

const fileToTexts = async (name: string, bytes: Uint8Array) =>
  (await readTable(name, bytes)).map((s) => s.text);
const csv = (s: string) => new TextEncoder().encode(s);

test('merged title and header, empty columns and rows, dropped columns, number cells', async () => {
  const file = xlsx([
    {
      name: 'Лист1',
      merges: ['A1:F1', 'A2:B2'],
      rows: [
        ['Отчет о работе', null, null, null, null, null],
        ['ФИО', null, 'Возраст', null, 'Дата рождения', 'Статус'],
        [null, null, null, null, null, null],
        ['Петренко Олег Игоревич', null, 33, null, '01.02.1990', 'Резерв'],
        ['Зорин Глеб', null, 41, null, '01.02.1980', null],
      ],
    },
  ]);
  const [{ text, people } = { text: '', people: [] }] = await readTable('список.xlsx', file);
  assert.equal(
    text,
    'Таблица из файла:\nОтчет о работе\nФИО | Статус\nПетренко Олег Игоревич | Резерв\nЗорин Глеб',
  );
  assert.deepEqual(
    people.map((r) => r.fio),
    ['Петренко Олег Игоревич', 'Зорин Глеб'],
  );
});

test('a note with the word «возраст» does not drop its column', async () => {
  const [text = ''] = await fileToTexts('a.csv', csv('ФИО;Примечание\nЗорин Глеб;возраст не подошёл'));
  assert.match(text, /Зорин Глеб \| возраст не подошёл/);
});

test('another column order and a name in three columns', async () => {
  const [text = ''] = await fileToTexts(
    'a.csv',
    csv('Статус;Отчество;Имя;Фамилия;ФИО оператора\nРезерв;Игоревич;Олег;Петренко;Лужин Пётр Ильич'),
  );
  assert.deepEqual(
    textSource(text).people.map((r) => r.fio),
    ['Петренко Олег Игоревич'],
  );
});

test('a table without a header', () => {
  const rows = textSource(
    'Таблица из файла:\n1 | Петренко Олег Игоревич | выезд\n2 | Озон Хоругвино | 33',
  ).people;
  assert.deepEqual(
    rows.map((r) => r.fio),
    ['Петренко Олег Игоревич'],
  );
});

test('companies and group rows are not people, a column with e-mails does not hide people', () => {
  const people = (...lines: string[]) =>
    textSource(['Таблица из файла:', ...lines].join('\n')).people.map((r) => r.fio);
  assert.deepEqual(
    people('Кандидат | Статус', 'КА Ромашка | (пусто)', 'ООО РОМАШКА | (пусто)', 'Ромашка | a@example.com'),
    [],
  );
  assert.deepEqual(people('ФИО | Почта', 'Зорин Глеб | a@example.com'), ['Зорин Глеб']);
  assert.deepEqual(people('ФИО | Статус', 'ЗОРИН ГЛЕБ | Резерв'), ['ЗОРИН ГЛЕБ']);
});

test('all visible sheets, hidden ones are skipped', async () => {
  const row = (fio: string) => [
    ['ФИО', 'Статус'],
    [fio, 'Резерв'],
  ];
  const texts = await fileToTexts(
    'a.xlsx',
    xlsx([
      { name: 'Один', rows: row('Зорин Глеб') },
      { name: 'Скрытый', state: 'hidden', rows: row('Лужин Пётр') },
      { name: 'Два', rows: row('Белов Иван') },
    ]),
  );
  assert.equal(texts.length, 2);
  assert.ok(texts[0]?.includes('Зорин') && texts[1]?.includes('Белов'));
});

test('csv: quotes, line break in a cell, commas, windows-1251', async () => {
  const [a] = await fileToTexts('a.CSV', csv('ФИО,Примечание\r\n"Зорин\nГлеб","сказал ""да"", едет"\r\n'));
  assert.equal(a, 'Таблица из файла:\nФИО | Примечание\nЗорин Глеб | сказал "да", едет');
  const cp1251 = Uint8Array.from([0xd4, 0xc8, 0xce, 0x3b, 0x41, 0x0a, 0xdf, 0x3b, 0x42]);
  assert.deepEqual(await fileToTexts('a.csv', cp1251), ['Таблица из файла:\nФИО | A\nЯ | B']);
});

test('unreadable files', async () => {
  await assert.rejects(fileToTexts('a.pdf', csv('x')), UnreadableFile);
  await assert.rejects(fileToTexts('a.xlsx', csv('not a zip')), UnreadableFile);
});

const LETTERS = 'абвгдежзиклмнопрстуфхцчшэюя';
/** Invented people with different last names. */
const crowd = (n: number) =>
  Array.from({ length: n }, (_, i) => `Зорин${LETTERS[i % 27]}${LETTERS[Math.floor(i / 27)]} Глеб Ильич`);

test('a large sheet goes in parts of 40 people, each with the header', async () => {
  const parts = async (head: string[], people: string[]) =>
    readTable('a.csv', csv([...head, ...people.map((fio) => `${fio};Резерв`)].join('\n')));
  const head = ['Отчет;', 'ФИО;Статус'];
  assert.equal((await parts(head, crowd(40))).length, 1);

  const large = await parts(head, crowd(81));
  assert.deepEqual(
    large.map((p) => p.people.length),
    [40, 40, 1],
  );
  for (const p of large) assert.ok(p.text.startsWith('Таблица из файла:\nОтчет\nФИО | Статус\nЗорин'));
  assert.deepEqual(
    large.flatMap((p) => p.people.map((r) => r.fio)),
    crowd(81),
  );

  const bare = await parts([], crowd(41));
  assert.deepEqual(
    bare.map((p) => p.text.split('\n').length),
    [41, 2],
  );
});

test('a table row in a quote: one cell per line with the header of its column', () => {
  const text = [
    'Таблица из файла:',
    'Отчет о работе операторов подбора',
    'Кандидат | Статус | Вакансия.Позиция.Объект | Причина отправки в резерв',
    'КА Ромашка | agency@example.com | (пусто) | (пусто)',
    'Петренко Олег Игоревич | Направлен на работу | БКК Подольск | Уровень зарплаты',
    'Зорин Глеб Ильич | Резерв | (пусто) | (пусто)',
    'Итого | 2',
    'Белов Иван Юрьевич',
  ].join('\n');
  const { people } = textSource(text);
  const lines = text.split('\n').slice(1);
  const quote = (line: string) => rowWithHeaders(lines, line, people);
  assert.equal(
    quote(lines[3] ?? ''),
    'Кандидат: Петренко Олег Игоревич\nСтатус: Направлен на работу\nВакансия.Позиция.Объект: БКК Подольск\nПричина отправки в резерв: Уровень зарплаты',
  );
  // Empty cells are left out. The row of the source and the row of another person are not headers.
  assert.equal(quote(lines[4] ?? ''), 'Кандидат: Зорин Глеб Ильич\nСтатус: Резерв');
  // No row above with the same number of cells: the row as it is.
  assert.equal(quote('Итого | 2'), 'Итого | 2');
  assert.equal(quote('Белов Иван Юрьевич'), 'Белов Иван Юрьевич');
  assert.equal(
    rowWithHeaders(['Зорин Глеб Ильич | Резерв'], 'Зорин Глеб Ильич | Резерв', []),
    'Зорин Глеб Ильич | Резерв',
  );
});
