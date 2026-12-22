import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  actionKey,
  EVENTS,
  type Event,
  type OfficeFilter,
  officeMatches,
  toAction,
  type UserRule,
} from '../src/actions.ts';
import { groupByPerson } from '../src/bot.ts';
import { rec } from './fakes.ts';

const key = (event: Event, shifts: number | null = null) =>
  actionKey(toAction({ event, offices: [], shifts }));

test('every row of the table in SPEC §5', () => {
  const expected: Record<Event, string> = {
    departure: '7|АВТОБУС',
    sp_assigned: '7|3_МСК',
    list_sent: '7|1_',
    list_reserve: '14|1_',
    no_show: '14|',
    left: 'ask',
    adaptation: 'WON|',
    set_registered: '7|',
    set_not_registered: '14|',
    set_working: 'WON|',
    set_not_working: 'LOSE|',
    transfer: 'nothing',
    refused: 'ask',
    unknown: 'ask',
  };
  for (const event of EVENTS) assert.equal(key(event), expected[event], event);
  assert.equal(key('left', 0), 'LOSE|3_МСК');
  assert.equal(key('left', 4), 'LOSE|3_МСК');
  assert.equal(key('left', 5), 'ask');
});

test('offices of the record replace the default filter', () => {
  const action = toAction({ event: 'departure', offices: ['2_МСК', '2_СПБ'], shifts: null });
  assert.equal(actionKey(action), '7|2_МСК,2_СПБ');
});

test('office filters', () => {
  assert.ok(officeMatches('1_МСК_м. Пролетарская', ['1_']));
  assert.ok(!officeMatches('11_МСК', ['1_']));
  assert.ok(!officeMatches('12_МСК', ['2_МСК']));
  assert.ok(officeMatches('2_СПБ_м.Лиговский', ['2_МСК', '2_СПБ']));
  assert.ok(officeMatches('АВТОБУС', []));
});

const people = (...records: ReturnType<typeof rec>[]) =>
  groupByPerson(records.map((r, i) => ({ ...r, rule: r.rule ?? null, block: `блок ${i}` })));

test('one person twice: the same result is one action, different results are a question', () => {
  const same = people(rec('Зорин Глеб', 'departure'), rec('Зорин Глеб Ильич', 'departure'));
  assert.equal(same.length, 1);
  assert.equal(same[0]?.action.do, 'move');
  for (const other of ['unknown', 'transfer', 'set_not_registered', 'set_registered'] as const) {
    const [p, ...more] = people(rec('Зорин Глеб', 'departure'), rec('Зорин Глеб', other));
    assert.equal(more.length, 0);
    assert.equal(p?.action.do, 'ask', other);
    assert.deepEqual(p?.blocks, ['блок 0', 'блок 1']);
  }
});

test('namesakes with different patronymics stay separate', () => {
  const list = people(
    rec('Зорин Глеб', 'departure'),
    rec('Зорин Глеб Ильич', 'departure'),
    rec('Зорин Глеб Львович', 'no_show'),
  );
  assert.deepEqual(
    list.map((p) => [p.fio, p.action.do]),
    [
      ['Зорин Глеб', 'move'],
      ['Зорин Глеб Ильич', 'move'],
      ['Зорин Глеб Львович', 'move'],
    ],
  );
});

const RULES: UserRule[] = [
  { id: 3, kind: 'rule', when: 'статус «вышел на линию»', action: 'WON', offices: [] },
  { id: 4, kind: 'rule', when: 'выезд на Спортмастер', action: '7', offices: ['2_МСК'] },
  { id: 5, kind: 'rule', when: 'статус «думает»', action: 'ask', offices: [] },
  { id: 6, kind: 'rule', when: 'статус «архив»', action: 'nothing', offices: [] },
  { id: 7, kind: 'hint', when: 'статус стоит в колонке «Итог»', action: null, offices: [] },
];
const said = (event: Event, rule: number | null, offices: OfficeFilter[] = []) =>
  toAction({ event, offices, shifts: null, rule }, RULES);

test('a rule of the user gives the action and is stronger than the built-in table', () => {
  assert.deepEqual(said('unknown', 3), { do: 'move', target: 'WON', offices: [], rule: 3 });
  assert.deepEqual(said('departure', 4), {
    do: 'move',
    target: '7',
    offices: ['2_МСК'],
    rule: 4,
    officesOf: { rule: 4 },
  });
  assert.deepEqual(said('departure', null), {
    do: 'move',
    target: '7',
    offices: ['АВТОБУС'],
    officesOf: { event: 'departure' },
  });
  assert.equal(said('departure', 5).do, 'ask');
  assert.deepEqual(said('set_working', 6), { do: 'nothing', note: 'ничего не делаю по правилу 6', rule: 6 });
});

test('offices of the message are stronger than offices of the rule', () => {
  assert.deepEqual(said('departure', 4, ['АВТОБУС']), {
    do: 'move',
    target: '7',
    offices: ['АВТОБУС'],
    rule: 4,
  });
});

test('an unknown rule number, the number of a hint, a rule that is not sent: a question', () => {
  for (const rule of [99, 7, 0, -1]) {
    const action = said('departure', rule);
    assert.equal(action.do, 'ask', String(rule));
    assert.equal(action.rule, undefined);
  }
  assert.equal(toAction({ event: 'departure', offices: [], shifts: null, rule: 3 }).do, 'ask');
});

test('one person, a rule in one block and another result in the other: a question', () => {
  const two = groupByPerson(
    [
      { ...rec('Зорин Глеб', 'unknown'), rule: 3, block: 'а' },
      { ...rec('Зорин Глеб', 'departure'), rule: null, block: 'б' },
    ],
    RULES,
  );
  assert.equal(two[0]?.action.do, 'ask');
  const same = groupByPerson(
    [
      { ...rec('Зорин Глеб', 'unknown'), rule: 3, block: 'а' },
      { ...rec('Зорин Глеб', 'set_working'), rule: null, block: 'б' },
    ],
    RULES,
  );
  assert.deepEqual(same[0]?.action, { do: 'move', target: 'WON', offices: [], rule: 3 });
});
