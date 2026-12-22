import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OfficeFilter, Target } from '../src/actions.ts';
import { BitrixError } from '../src/batch.ts';
import { nameWords } from '../src/names.ts';
import { type Outcome, resolve, type Task } from '../src/resolve.ts';
import { FakePortal, WEBHOOK } from './fakes.ts';

const find = (p: FakePortal, fio: string, more: Partial<Task> = {}, seen: string[] = []): Promise<Outcome> =>
  resolve({ fio, phones: [], target: '7', offices: ['АВТОБУС'], ...more }, p.client(), seen.map(nameWords));

function deals(o: Outcome): string[] {
  assert.equal(o.is, 'askDeal');
  return o.is === 'askDeal' ? o.deals.map((d) => d.deal.id) : [];
}
function moves(o: Outcome, id: string): string[] {
  assert.equal(o.is, 'move', JSON.stringify(o));
  if (o.is !== 'move') return [];
  assert.equal(o.deal.id, id);
  return o.notes;
}

test('simple case, Ё in CRM and Е in the message', async () => {
  const p = new FakePortal();
  const id = p.person('Дёмин Семён Андреевич', '5', 'АВТОБУС');
  assert.deepEqual(moves(await find(p, 'Демин Семен'), id), []);
});

test('the full name is in the NAME field, in any order', async () => {
  const p = new FakePortal();
  const a = p.deal(p.contact('', 'Петренко Олег Игоревич'), '5', 'АВТОБУС', '2026-02-03');
  const b = p.deal(p.contact('', 'Глеб Зорин'), '6', 'АВТОБУС', '2026-02-03');
  moves(await find(p, 'Петренко Олег'), a);
  moves(await find(p, 'Зорин Глеб'), b);
  moves(await find(p, 'Олег Петренко'), a);
});

test('a short last name is found among many that contain it', async () => {
  const p = new FakePortal();
  for (let i = 0; i < 60; i++) p.contact(`Филин${i}`, 'Олег');
  const id = p.person('Ли Олег', '5', 'АВТОБУС');
  moves(await find(p, 'Ли Олег'), id);
});

test('a hyphen, a space or nothing in the last name; only a half of it is a question', async () => {
  const p = new FakePortal();
  const id = p.person('Римская-Корсакова Анна Львовна', '5', 'АВТОБУС');
  moves(await find(p, 'Римская-Корсакова Анна'), id);
  const half = new FakePortal();
  const halfId = half.person('Римская-Корсакова Анна Львовна', '5', 'АВТОБУС');
  half.contacts[0] = { ...half.contacts[0], LAST_NAME: 'Римская' };
  const o = await find(half, 'Римская-Корсакова Анна');
  // Without the same phone it is not certain.
  assert.deepEqual(deals(o), [halfId]);
  half.contacts[0] = { ...half.contacts[0], PHONE: [{ VALUE: '+79990000001' }] };
  assert.deepEqual(deals(await find(half, 'Римская-Корсакова Анна', { phones: ['79990000001'] })), [halfId]);
});

test('double names: the card is found in every form', async () => {
  const forms = ['Аль-Варис', 'Аль Варис', 'Альварис'];
  for (const inCrm of forms) {
    const p = new FakePortal();
    const id = p.deal(p.contact(inCrm, 'Камелия', 'Яхья'), '5', 'АВТОБУС', '2026-02-03');
    const whole = new FakePortal();
    const wholeId = whole.deal(whole.contact('', `${inCrm} Камелия Яхья`), '5', 'АВТОБУС', '2026-02-03');
    // The search cannot know where «Альварис» is divided: see the report.
    for (const written of inCrm === 'Альварис' ? forms : forms.slice(0, 2)) {
      for (const rest of ['Камелия', 'Камелия Яхья']) {
        moves(await find(p, `${written} ${rest}`), id);
        moves(await find(whole, `${written} ${rest}`), wholeId);
      }
    }
    const shared = new FakePortal();
    const sharedId = shared.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', [`${inCrm} Камелия`]);
    moves(await find(shared, 'Аль-Варис Камелия', { message: ['Петренко Олег'] }), sharedId);
  }
  const half = new FakePortal();
  const id = half.person('Варис Камелия Яхья', '5', 'АВТОБУС');
  for (const written of ['Аль-Варис Камелия', 'Аль Варис Камелия', 'Аль Варис Камелия Яхья']) {
    assert.deepEqual(deals(await find(half, written)), [id], written);
  }
});

test('a typo with the same phone is the person, the plan shows the CRM name', async () => {
  const p = new FakePortal();
  const id = p.deal(
    p.contact('Сидорчук', 'Наталия', 'Львовна', '8(999)000-00-01'),
    '5',
    'АВТОБУС',
    '2026-02-03',
  );
  p.contacts[0] = { ...p.contacts[0], PHONE: [{ VALUE: '89990000001' }] };
  const phones = ['79990000001'];
  assert.deepEqual(moves(await find(p, 'Сидорчук Наталья Львовна', { phones }), id), [
    'в CRM: Сидорчук Наталия Львовна',
  ]);
  assert.deepEqual(deals(await find(p, 'Сидорчук Наталья Львовна')), [id]);
  // the same phone, quite another person
  assert.deepEqual(deals(await find(p, 'Зорин Глеб', { phones })), [id]);
});

test('a typo in the last name without a phone is a question', async () => {
  const pairs = [
    ['Рахаева Камелия Яхьевна', 'Рахайева Камелия Яхьевна'],
    ['Россиева Алёна Фёдоровна', 'Расиева Алена Федоровна'],
    ['Расиева Алена Федоровна', 'Россиева Алёна Фёдоровна'],
  ];
  for (const [written = '', inCrm = ''] of pairs) {
    const p = new FakePortal();
    const id = p.person(inCrm, '5', 'АВТОБУС');
    p.person(`Никитина ${inCrm.split(' ').slice(1).join(' ')}`, '5', 'АВТОБУС');
    const o = await find(p, written);
    assert.deepEqual(deals(o), [id], written);
    assert.ok(o.is === 'askDeal' && o.why === 'Точно такого человека в CRM нет, есть похожие.');

    // Inside the NAME field only the first name can be at the beginning: the middle is not searched.
    const inName = new FakePortal();
    const [last = '', ...names] = inCrm.split(' ');
    const card = inName.contact('', [...names, last].join(' '));
    const nameId = inName.deal(card, '5', '2_МСК', '2026-02-03');
    assert.deepEqual(deals(await find(inName, written)), [nameId], `${written}, the NAME field`);
  }
  // Without a patronymic there is nothing to search by.
  const p = new FakePortal();
  p.person('Рахайева Камелия', '5', 'АВТОБУС');
  assert.equal((await find(p, 'Рахаева Камелия')).is, 'missing');
});

test('a card with a typo in the last name and no deal to ask about is not «missing»', async () => {
  const reserve: Partial<Task> = { target: '14', offices: ['1_'] };
  const written = 'Петренко Ольга Игоревна';
  const inCrm = 'Петренкова Ольга Игоревна';
  const card = (p: FakePortal) => p.contact('Петренкова', 'Ольга', 'Игоревна');

  // Already in the target stage, in an office of the filter.
  const done = new FakePortal();
  const c = card(done);
  const old = done.deal(c, '14', '1_МСК', '2026-02-01');
  const newest = done.deal(c, '14', '1_МСК', '2026-02-05');
  done.deal(c, '16', '1_МСК', '2026-02-03');
  assert.deepEqual(await find(done, written, reserve), {
    is: 'already',
    deal: {
      id: newest,
      stage: '14',
      contactId: c,
      office: '1_МСК_м. Пролетарская',
      date: '2026-02-05',
      applicants: [],
    },
    person: inCrm,
  });
  assert.notEqual(old, newest);

  // In the target stage only in another office: as for a sure person.
  const elsewhere = new FakePortal();
  const there = elsewhere.deal(card(elsewhere), '14', '2_МСК', '2026-02-01');
  const o = await find(elsewhere, written, reserve);
  assert.ok(o.is === 'already' && o.deal.id === there && o.person === inCrm);

  // Deals in other stages, the newest first; deals without office and date are not mentioned.
  const stages = new FakePortal();
  const s = card(stages);
  const a = stages.deal(s, '16', '1_МСК', '2026-02-01');
  const b = stages.deal(s, '7', 'АВТОБУС', '2026-02-05');
  stages.deal(s, '5', '', '');
  const other = await find(stages, written, reserve);
  assert.ok(other.is === 'noDeal' && other.person === inCrm);
  assert.deepEqual(
    other.deals.map((d) => d.id),
    [b, a],
  );

  // Nothing with office and date.
  const empty = new FakePortal();
  empty.deal(card(empty), '5', '', '');
  assert.deepEqual(await find(empty, written, reserve), { is: 'noDeal', deals: [], person: inCrm });

  // Several similar cards: the one with the newest deal.
  const two = new FakePortal();
  two.deal(card(two), '16', '1_МСК', '2026-02-01');
  two.person('Петренка Ольга Игоревна', '7', '1_МСК', '2026-02-09');
  two.contact('Петренкина', 'Ольга', 'Игоревна');
  const closest = await find(two, written, reserve);
  assert.ok(closest.is === 'noDeal' && closest.person === 'Петренка Ольга Игоревна');

  // A similar card with a deal that can leave its stage is a question, as before.
  two.person('Петренкова Ольга Игоревна', '5', '3_МСК', '2026-01-01');
  const asked = await find(two, written, reserve);
  assert.ok(asked.is === 'askDeal' && asked.why === 'Точно такого человека в CRM нет, есть похожие.');

  // РАБОТАЕТ: any other stage can leave, so only «already» is left for this answer.
  const works = new FakePortal();
  works.deal(card(works), 'WON', '3_МСК', '2026-02-01');
  const won = await find(works, written, { target: 'WON', offices: [] });
  assert.ok(won.is === 'already' && won.person === inCrm);

  // No similar card at all: another first name and patronymic, or quite another last name.
  const none = new FakePortal();
  none.person('Петренкова Анна Львовна', '14', '1_МСК');
  none.person('Никитина Ольга Игоревна', '14', '1_МСК');
  assert.deepEqual(await find(none, written, reserve), { is: 'missing' });
});

test('the search by first name and patronymic is skipped when it is too large', async () => {
  const p = new FakePortal();
  p.person('Рахайева Камелия Яхьевна', '5', 'АВТОБУС');
  for (let i = 0; i < 500; i++) p.contact(`Никитина${i}`, 'Камелия', 'Яхьевна');
  assert.equal((await find(p, 'Рахаева Камелия Яхьевна')).is, 'missing');
});

test('another patronymic or first name without the phone is a question', async () => {
  const p = new FakePortal();
  const id = p.person('Зорин Глеб Ильич', '5', 'АВТОБУС');
  assert.deepEqual(deals(await find(p, 'Зорин Глеб Львович')), [id]);
  assert.deepEqual(deals(await find(p, 'Зорин Пётр')), [id]);
});

test('another phone with the full name is still the person, with a note', async () => {
  const p = new FakePortal();
  const id = p.deal(p.contact('Зорин', 'Глеб', '', '+79990000009'), '5', 'АВТОБУС', '2026-02-03');
  assert.deepEqual(moves(await find(p, 'Зорин Глеб', { phones: ['79990000001'] }), id), [
    'в CRM другой телефон',
  ]);
});

test('two different people fit: a question, the phone decides', async () => {
  const p = new FakePortal();
  const a = p.deal(p.contact('Зорин', 'Глеб', 'Ильич', '+79990000001'), '5', 'АВТОБУС', '2026-02-03');
  const b = p.person('Зорин Глеб Львович', '5', 'АВТОБУС');
  assert.deepEqual(deals(await find(p, 'Зорин Глеб')).sort(), [a, b]);
  moves(await find(p, 'Зорин Глеб Львович'), b);
  moves(await find(p, 'Зорин Глеб', { phones: ['79990000001'] }), a);
});

test('a namesake without a suitable deal does not matter', async () => {
  const p = new FakePortal();
  p.person('Зорин Глеб Львович', '16', 'АВТОБУС');
  const id = p.person('Зорин Глеб Ильич', '5', 'АВТОБУС');
  moves(await find(p, 'Зорин Глеб'), id);
});

test('two cards of one person, the deal is on the second one', async () => {
  const p = new FakePortal();
  p.contact('Зорин', 'Глеб', 'Ильич');
  const id = p.person('Зорин Глеб', '5', 'АВТОБУС');
  moves(await find(p, 'Зорин Глеб Ильич'), id);
});

test('duplicate deals, wrong office, already in the stage, nothing', async () => {
  const p = new FakePortal();
  const c = p.contact('Зорин', 'Глеб');
  const a = p.deal(c, '5', 'АВТОБУС', '2026-02-03');
  p.deal(c, '9', '', '');
  p.deal(c, '16', 'АВТОБУС', '2026-01-03');
  moves(await find(p, 'Зорин Глеб'), a);
  const b = p.deal(c, '6', 'АВТОБУС', '2026-02-05');
  assert.deepEqual(deals(await find(p, 'Зорин Глеб')), [a, b]);

  const other = p.person('Белов Иван', '5', '2_МСК');
  assert.deepEqual(deals(await find(p, 'Белов Иван')), [other]);
  const two = await find(p, 'Белов Иван', { offices: ['3_МСК', 'АВТОБУС'] });
  assert.ok(
    two.is === 'askDeal' && two.why === 'Сделка есть, но не там, где я искал: офис 3_МСК или АВТОБУС.',
  );
  moves(await find(p, 'Белов Иван', { offices: [] }), other);

  p.person('Лужин Пётр', '7', 'АВТОБУС');
  assert.equal((await find(p, 'Лужин Пётр')).is, 'already');

  p.person('Крылов Семён', '9', '', '');
  assert.deepEqual(await find(p, 'Крылов Семён'), { is: 'noDeal', deals: [] });
  assert.equal((await find(p, 'Никто Такой')).is, 'missing');
});

test('a card without a suitable deal and a namesake with one', async () => {
  const p = new FakePortal();
  p.person('Зорин Глеб', '16', 'АВТОБУС');
  const id = p.person('Зорин Пётр', '5', 'АВТОБУС');
  const o = await find(p, 'Зорин Глеб');
  assert.deepEqual(deals(o), [id]);
  assert.ok(o.is === 'askDeal' && o.why.startsWith('У этого человека нет подходящей сделки'));
});

test('РАБОТАЕТ and НЕ РАБОТАЕТ: from any stage, but a second deal is a question', async () => {
  const p = new FakePortal();
  const c = p.contact('Зорин', 'Глеб');
  const old = p.deal(c, 'LOSE', '3_МСК', '2026-01-03');
  const task = { target: 'WON' as Target, offices: [] as OfficeFilter[] };
  moves(await find(p, 'Зорин Глеб', task), old);
  p.deal(c, 'WON', '3_МСК', '2026-02-03');
  assert.deepEqual(deals(await find(p, 'Зорин Глеб', task)), [old]);
});

test('shared deal: the person is only an applicant of another deal', async () => {
  const p = new FakePortal();
  const id = p.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна Львовна 89990000001']);
  p.contact('Сидорчук', 'Анна', 'Львовна');
  const note = 'соискатель в сделке: Петренко Олег';
  const message = ['Сидорчук Анна', 'Петренко Олег Игоревич'];
  assert.deepEqual(moves(await find(p, 'Сидорчук Анна', { message }), id), [note]);

  // The main person is not in this message, it does not matter that he was in an earlier one.
  const asked = await find(p, 'Сидорчук Анна', { message: ['Сидорчук Анна'] }, ['Петренко Олег']);
  assert.ok(asked.is === 'askShared' && asked.main === 'Петренко Олег' && asked.deal.id === id);
  assert.equal((await find(p, 'Сидорчук Анна', { dealId: id })).is, 'askShared');
  assert.deepEqual(moves(await find(p, 'Сидорчук Анна', { dealId: id, ignoreMain: true }), id), [note]);
});

test('applicants: known, unknown, own deal 3 and 4 days away, another office', async () => {
  const p = new FakePortal();
  const id = p.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-27', ['Сидорчук Анна Львовна']);
  moves(await find(p, 'Петренко Олег', {}, ['Сидорчук Анна']), id);

  const unknown = await find(p, 'Петренко Олег');
  assert.ok(unknown.is === 'askApplicant' && unknown.applicants[0]?.name === 'Сидорчук Анна Львовна');
  moves(await find(p, 'Петренко Олег', { dealId: id, ignoreApplicants: true }), id);

  const own = p.person('Сидорчук Анна Львовна', '7', 'АВТОБУС', '2026-03-02');
  assert.deepEqual(moves(await find(p, 'Петренко Олег'), id), [
    'соискатель Сидорчук Анна Львовна: есть своя сделка',
  ]);
  const row = p.deals.find((d) => d.ID === own);
  if (row) row.UF_CRM_1605219332 = '2026-03-03T03:00:00+03:00';
  const far = await find(p, 'Петренко Олег');
  assert.ok(far.is === 'askApplicant' && far.applicants[0]?.deal?.id === own);
  if (row) Object.assign(row, { UF_CRM_1605219332: '2026-02-27', UF_CRM_1605219022: '6984' });
  assert.equal((await find(p, 'Петренко Олег')).is, 'askApplicant');
});

test('the chosen deal is read again', async () => {
  const p = new FakePortal();
  const id = p.person('Зорин Глеб', '5', '2_МСК');
  moves(await find(p, 'Зорин Глеб', { dealId: id }), id);
  Object.assign(p.deals[0] ?? {}, { STAGE_ID: '16' });
  assert.equal((await find(p, 'Зорин Глеб', { dealId: id })).is, 'changed');
});

test('paging: all namesakes are read', async () => {
  const p = new FakePortal();
  for (let i = 0; i < 120; i++) p.contact('Зорин', `Имя${i}`);
  const id = p.person('Зорин Пётр', '5', 'АВТОБУС');
  assert.deepEqual(deals(await find(p, 'Зорин Глеб')), [id]);
});

test('limits and 5xx are retried, calls travel in batches, only reading methods are used', async () => {
  const p = new FakePortal();
  const id = p.person('Зорин Глеб', '5', 'АВТОБУС');
  p.failures = [
    () => new Response('<html>', { status: 502 }),
    () => Response.json({ error: 'QUERY_LIMIT_EXCEEDED' }, { status: 503 }),
    () =>
      Response.json({
        result: {
          result: [],
          result_error: Object.fromEntries(
            Array.from({ length: 50 }, (_, i) => [i, { error: 'QUERY_LIMIT_EXCEEDED' }]),
          ),
        },
      }),
  ];
  moves(await find(p, 'Зорин Глеб'), id);
  assert.ok(p.requests.length < p.methods.length);
  assert.ok(p.methods.every((m) => /\.(list|fields|findbycomm)$/.test(m)));
});

test('Bitrix down: an error without the webhook URL', async () => {
  const p = new FakePortal();
  p.down = true;
  await assert.rejects(
    find(p, 'Зорин Глеб'),
    (e: Error) => e instanceof BitrixError && !e.message.includes(WEBHOOK),
  );
});

test('a very short last name does not bring thousands of shared deals', async () => {
  const p = new FakePortal();
  const main = p.contact('Петренко', 'Олег');
  // «Ли» is a part of «Галина». Together these deals are more than the bot may read.
  for (let i = 0; i < 2600; i++) p.deal(main, '5', 'АВТОБУС', '2026-02-03', ['Зорина Галина']);
  const id = p.deal(main, '5', 'АВТОБУС', '2026-02-03', ['Ли Анна']);
  moves(await find(p, 'Ли Анна', { message: ['Ли Анна', 'Петренко Олег'] }), id);
});

test('a card with a space or an invisible character before the last name is the person', async () => {
  for (const before of [' ', '\u200b']) {
    const p = new FakePortal();
    const id = p.deal(p.contact(`${before}Зорин`, 'Глеб', 'Ильич'), '5', 'АВТОБУС', '2026-02-03');
    moves(await find(p, 'Зорин Глеб Ильич'), id);
  }
});

test('shared deals: only recent ones, for ОФОРМЛЕН only in stages that matter', async () => {
  const p = new FakePortal();
  const task = { message: ['Сидорчук Анна', 'Петренко Олег'] };
  const id = p.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']);
  moves(await find(p, 'Сидорчук Анна', task), id);
  const row = p.deals[0] ?? {};
  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 3600 * 1000).toISOString();
  row.DATE_CREATE = daysAgo(179);
  moves(await find(p, 'Сидорчук Анна', task), id);
  row.DATE_CREATE = daysAgo(182);
  assert.equal((await find(p, 'Сидорчук Анна', task)).is, 'missing');

  Object.assign(row, { DATE_CREATE: daysAgo(1), STAGE_ID: '7' });
  assert.equal((await find(p, 'Сидорчук Анна', task)).is, 'already');
  moves(await find(p, 'Сидорчук Анна', { ...task, target: 'WON' }), id);
});

test('a last name that is the beginning of a common first name', async () => {
  const p = new FakePortal();
  for (let i = 0; i < 2600; i++) p.contact(`Никитин${i}`, 'Роман');
  const a = p.deal(p.contact('', 'Роман Олег Игоревич'), '5', 'АВТОБУС', '2026-02-03');
  const b = p.person('Зорин Роман', '5', 'АВТОБУС');
  moves(await find(p, 'Роман Олег'), a);
  moves(await find(p, 'Роман Зорин'), b);
  assert.ok(p.methods.length < 50, String(p.methods.length));
});

test('the number of commands for one person', async () => {
  const count = async (p: FakePortal, fio: string, is: Outcome['is']) => {
    const crm = p.client();
    await crm.portal();
    p.methods = [];
    const task = { fio, phones: ['79990000001'], target: '7' as Target, offices: [] };
    assert.equal((await resolve(task, crm, [])).is, is, fio);
    return p.methods.length;
  };
  const p = new FakePortal();
  p.deal(p.contact('Зорин', 'Глеб', 'Ильич', '79990000001'), '5', 'АВТОБУС', '2026-02-03');
  const found = await count(p, 'Зорин Глеб Ильич', 'move');
  assert.ok(found <= 8, String(found));
  for (const fio of [
    'Зорин Глеб Ильич',
    'Ли Анна Львовна',
    'Римская-Корсакова Анна Львовна',
    'Аль-Варис Камелия Яхья',
    'Аль Варис Камелия',
    'Аль Варис Камелия Яхья',
  ]) {
    const missing = await count(new FakePortal(), fio, 'missing');
    assert.ok(missing <= 25, `${fio}: ${missing}`);
  }
});
