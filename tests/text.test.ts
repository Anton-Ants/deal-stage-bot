import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shortOffice } from '../src/messages.ts';
import { fullMatch, halfMatch, nameWords, similar } from '../src/names.ts';
import { clean } from '../src/text.ts';

test('Latin look-alikes inside Cyrillic words become Cyrillic, Latin words stay', () => {
  // A, e, o, p are Latin here
  assert.equal(clean('Aнна Пeтрeнкo Ozon').text, 'Анна Петренко Ozon');
});

test('invisible characters and NFKC', () => {
  assert.equal(clean('Пет\u200bренко\u00a0Олег').text, 'Петренко Олег');
});

test('phones in all formats become labels', () => {
  const { text, phones } = clean(
    'Петренко Олег +79990000001\nЗорин Глеб 8(999)000-00-02\nБелов Иван 8 999 000 00 03, 9990000004',
  );
  assert.equal(text, 'Петренко Олег [ТЕЛ1]\nЗорин Глеб [ТЕЛ2]\nБелов Иван [ТЕЛ3], [ТЕЛ4]');
  assert.deepEqual([...phones.values()], ['79990000001', '79990000002', '79990000003', '79990000004']);
});

test('two phones side by side, the same phone has one label, a foreign one is hidden too', () => {
  const { text, phones } = clean('89990000001 89990000002 / +7 (999) 000-00-01 +998 90 000-00-00');
  assert.equal(text, '[ТЕЛ1] [ТЕЛ2] / [ТЕЛ1] [ТЕЛ3]');
  assert.equal(phones.get('[ТЕЛ3]'), '998900000000');
});

test('labels typed by the user do not count', () => {
  assert.equal(clean('Зорин [ТЕЛ1] Глеб').phones.size, 0);
});

test('full dates go away, dates in words and shifts stay', () => {
  assert.equal(
    clean('Зорин Глеб 01.02.1990 г.р.\n3 февраля 2026 г. ОС 01.02 33 смены').text,
    'Зорин Глеб\n3 февраля 2026 г. ОС 01.02 33 смены',
  );
});

test('a line with only a date does not split the block', () => {
  assert.equal(
    clean('Зорин Глеб\n01.02.1990\nОзон выезд\n\nБелов Иван').text,
    'Зорин Глеб\nОзон выезд\n\nБелов Иван',
  );
});

test('brackets with articles go away, other brackets stay', () => {
  assert.equal(
    clean('Зорин (Ст.000 ч.1) Глеб (000ч1) (33 смены) (УРГАНТ) (ст.111, не оформлен)').text,
    'Зорин Глеб (33 смены) (УРГАНТ) (ст.111, не оформлен)',
  );
});

test('e-mail', () => assert.equal(clean('почта oleg.p@example.com ок').text, 'почта [почта] ок'));

const full = (a: string, b: string) => fullMatch(nameWords(a), nameWords(b));

test('full match of names', () => {
  assert.ok(full('Крылов Семён Андреевич', 'КРЫЛОВ  СЕМЕН андреевич'));
  assert.ok(full('Семён Крылов', 'Крылов Семен Андреевич'));
  assert.ok(full('Крылов Семён Андреевич', 'Крылов Семен'));
  assert.ok(full('Римская - Корсакова Анна', 'Анна Римская-Корсакова'));
  assert.ok(full('Мамедов Али Вагиф оглы', 'Мамедов Али'));
});

test('a hyphen, a space or nothing inside a double name', () => {
  const forms = ['Аль-Варис', 'Аль Варис', 'Альварис', 'аль - варис'];
  for (const a of forms) {
    for (const b of forms) {
      assert.ok(full(`${a} Камелия Яхья`, `${b} Камелия Яхья`), `${a} / ${b}`);
      assert.ok(full(`${a} Камелия`, `${b} Камелия Яхья`), `${a} / ${b}, no patronymic`);
      assert.ok(!full(`${a} Камелия Яхья`, `${b} Камелия Омар`), `${a} / ${b}, another patronymic`);
      assert.ok(!full(`${a} Камелия`, `${b} Амина`), `${a} / ${b}, another name`);
    }
  }
  assert.ok(full('Зорин Магомед-рамзан Ильич', 'Зорин Магомед Рамзан'));
  assert.ok(full('Зорин Магомедрамзан', 'Магомед Рамзан Зорин'));
  assert.ok(!full('Аль-Варис Камелия', 'Варис Камелия'));
  // two people in one applicant field
  assert.ok(!full('Зорин Глеб', 'Зорин Глеб Белов Иван'));
  assert.ok(!full('Зорин Глеб Ильич', 'Зорин Глеб Ильич Белов Иван'));
});

test('a half of a double name', () => {
  const half = (a: string, b: string) => halfMatch(nameWords(a), nameWords(b));
  assert.ok(half('Аль-Варис Камелия', 'Варис Камелия Яхья'));
  assert.ok(half('Варис Камелия Яхья', 'Аль-Варис Камелия'));
  assert.ok(half('Аль Варис Камелия Яхья', 'Варис Камелия'));
  assert.ok(!half('Аль-Варис Камелия', 'Аль Камелия'));
  assert.ok(!half('Аль-Варис Камелия', 'Варис Амина'));
});

test('not a full match', () => {
  assert.ok(!full('Крылов Семён Андреевич', 'Крылов Семён Ильич'));
  assert.ok(!full('Крылов Семён', 'Крылов Степан'));
  assert.ok(!full('Анна Львовна', 'Сидорчук Анна Львовна'));
  assert.ok(!full('Анна Львовна', 'Анна Львовна'));
  assert.ok(!full('Олег Игоревич', 'Олег Игоревич Мацкевич'));
  assert.ok(!full('Крылов', 'Крылов'));
  assert.ok(!full('', ''));
});

test('similar names', () => {
  const sim = (a: string, b: string) => similar(nameWords(a), nameWords(b));
  assert.ok(sim('Сидорчук Наталья Львовна', 'Сидорчук Наталия Львовна'));
  assert.ok(sim('Сидорчук Елена', 'Сидорчук Алена Львовна'));
  assert.ok(sim('Петренка Олег', 'Петренко Олег'));
  assert.ok(sim('Аль Вариз Камелия', 'Аль-Варис Камелия'));
  assert.ok(!sim('Петренко Олег Игоревич', 'Петренко Ольга Игоревич'));
  assert.ok(!sim('Петренко Олег', 'Петренко Ольга'));
  assert.ok(!sim('Петренко', 'Петренко Олег'));
});

test('the office is shown without the station and the notes of the list', () => {
  assert.equal(shortOffice('АВТОБУС [33+ смен, до 50 лет ]'), 'АВТОБУС');
  assert.equal(shortOffice('2_МСК_м.Тульская [15+ Склады/Фабрики]'), '2_МСК');
  assert.equal(shortOffice('1_УФА_ул.Зорге [30+ смен Фабрики]'), '1_УФА_ул.Зорге');
});
