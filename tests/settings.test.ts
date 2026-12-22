// Answers the bot remembers (phase 03, SPEC §5 and §6). All people here are invented.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toAction } from '../src/actions.ts';
import type { LlmRecord } from '../src/llm.ts';
import { nameWords } from '../src/names.ts';
import { resolve, type Task } from '../src/resolve.ts';
import { FakePortal, rec, setup } from './fakes.ts';

type T = ReturnType<typeof setup>;
const htmls = (t: T) => t.telegram.sent.map((s) => s.html);
const last = (t: T) => t.telegram.sent.at(-1);
const labels = (t: T) => last(t)?.buttons.map((b) => b.text);
/** What the bot answers to the next message: all new messages. */
const say = async (t: T, text: string): Promise<string[]> => {
  const before = t.telegram.sent.length;
  await t.say(text);
  return htmls(t).slice(before);
};

// ---------- 4a: another office ----------

const RESERVE = 'Зорин Глеб Резерв';
const OFFER = 'Для случая «статус «Резерв»» всегда искать и в офисе 3_МСК?';

function reserve(record: LlmRecord = rec('Зорин Глеб', 'list_reserve')) {
  const t = setup([record]);
  const deal = t.portal.person('Зорин Глеб', '5', '3_МСК');
  return { t, deal };
}

test('another office, a built-in case: the offer, «Всегда так», the next message has no question', async () => {
  const { t, deal } = reserve();
  const first = await say(t, RESERVE);
  assert.match(first[1] ?? '', /какая сделка\?.*Сделка есть, но не там, где я искал: офис 1_\./s);
  await t.press(last(t), '3_МСК');
  assert.match(htmls(t).at(-2) ?? '', /^Переведу 1, вопросов: 0/);
  assert.equal(last(t)?.html, OFFER);
  assert.deepEqual(labels(t), ['Только сейчас', 'Всегда так']);
  await t.press(last(t), 'Всегда так');
  assert.equal(last(t)?.html, 'Запомнил: статус «Резерв» → ищу также в офисе 3_МСК. Изменить: /rules');
  assert.deepEqual(last(t)?.buttons, []);
  assert.deepEqual(
    t.store.settings().map(({ id, kind, key, value }) => ({ id, kind, key, value })),
    [{ id: 1, kind: 'office', key: 'list_reserve', value: '3_МСК' }],
  );

  const next = await say(t, RESERVE);
  assert.equal(next.length, 1);
  assert.match(
    next[0] ?? '',
    new RegExp(`^Переведу 1, вопросов: 0.*НЕ ОФОРМЛЕН.*3_МСК, сейчас.*details/${deal}/`, 's'),
  );
  // The request to the LLM knows nothing about settings.
  assert.equal(t.llm.requests.at(-1)?.body, t.llm.requests[0]?.body);

  // `/rules`: the setting after the rules, before the built-in ones, which show only their own offices.
  const rules = await say(t, '/rules');
  assert.equal(rules[1], '<b>Настройка 1</b>: статус «Резерв» → искать также в офисе 3_МСК');
  assert.match(rules[2] ?? '', /статус «Резерв» → НЕ ОФОРМЛЕН, офис 1_\n/);
  const shown = t.telegram.sent.at(-2);
  assert.deepEqual(
    shown?.buttons.map((b) => b.text),
    ['Удалить'],
  );
  await t.press(shown, 'Удалить');
  const asking = t.telegram.sent.find((s) => s.id === shown?.id);
  assert.match(asking?.html ?? '', /\n\nУдалить насовсем\?$/);
  await t.press(asking, 'Нет');
  assert.equal(t.store.settings().length, 1);
  await t.press(
    t.telegram.sent.find((s) => s.id === shown?.id),
    'Удалить',
  );
  await t.press(
    t.telegram.sent.find((s) => s.id === shown?.id),
    'Да, удалить',
  );
  assert.equal(t.telegram.sent.find((s) => s.id === shown?.id)?.html, 'Настройка 1: удалено.');
  assert.equal(t.store.settings().length, 0);
  assert.equal(t.store.setting(1)?.state, 'deleted');

  // Without the setting the question is back.
  const again = await say(t, RESERVE);
  assert.match(again[1] ?? '', /какая сделка\?.*офис 1_\./s);
});

test('another office: «Только сейчас» saves nothing; the same answer twice is one setting', async () => {
  const { t } = reserve();
  await t.say(RESERVE);
  await t.press(last(t), '3_МСК');
  await t.press(last(t), 'Только сейчас');
  assert.equal(last(t)?.html, 'Хорошо, только в этот раз.');
  assert.equal(t.store.settings().length, 0);
  // Two questions asked before the setting existed, both answered «Всегда так».
  await t.say(RESERVE);
  const first = last(t);
  await t.say(RESERVE);
  for (const question of [first, last(t)]) {
    await t.press(question, '3_МСК');
    await t.press(last(t), 'Всегда так');
    assert.match(last(t)?.html ?? '', /^Запомнил: статус «Резерв»/);
  }
  assert.equal(t.store.settings().length, 1);
});

test('another office: no offer when the office was named in the message or passes no filter', async () => {
  const named = reserve(rec('Зорин Глеб', 'list_reserve', { offices: ['1_'] }));
  const first = await say(named.t, 'Зорин Глеб Резерв мск1');
  assert.match(first[1] ?? '', /не там, где я искал: офис 1_\./);
  const answer = await (async () => {
    const before = named.t.telegram.sent.length;
    await named.t.press(last(named.t), '3_МСК');
    return htmls(named.t).slice(before);
  })();
  assert.equal(answer.length, 1);
  assert.match(answer[0] ?? '', /^Переведу 1/);

  const t = setup([rec('Зорин Глеб', 'list_reserve')]);
  t.portal.person('Зорин Глеб', '5', '11_МСК');
  await t.say(RESERVE);
  await t.press(last(t), '11_МСК');
  assert.match(last(t)?.html ?? '', /^Переведу 1/);

  // After a stage chosen by the user there is no case to remember the office for.
  const u = setup([rec('Зорин Глеб', 'unknown', { offices: ['1_'] })]);
  u.portal.person('Зорин Глеб', '5', '3_МСК');
  await u.say('Зорин Глеб мск1');
  await u.press(last(u), 'Не оформлен');
  await u.press(
    u.telegram.sent.find((s) => /какая сделка/.test(s.html)),
    '3_МСК',
  );
  assert.ok(!htmls(u).some((h) => h.includes('всегда искать')));
});

test('another office, a rule of the user: the office is added to the rule', async () => {
  const t = setup([rec('Зорин Глеб', 'unknown', { rule: 1 })]);
  const rule = t.rule('выезд на объект «Спортмастер»', '7', ['2_МСК']);
  t.portal.person('Зорин Глеб', '5', 'АВТОБУС');
  const first = await say(t, 'Зорин Глеб выезд Спортмастер');
  assert.match(
    first[1] ?? '',
    /Хочу перевести в <b>ОФОРМЛЕН<\/b>, по правилу 1\.\nСделка есть, но не там, где я искал: офис 2_МСК\./,
  );
  await t.press(last(t), 'АВТОБУС');
  assert.equal(last(t)?.html, 'Для правила 1 всегда искать и в офисе АВТОБУС?');
  await t.press(last(t), 'Всегда так');
  assert.equal(last(t)?.html, 'Запомнил: правило 1 → ищу также в офисе АВТОБУС. Изменить: /rules');
  assert.deepEqual(t.store.rule(rule)?.offices, ['2_МСК', 'АВТОБУС']);
  assert.equal(t.store.settings().length, 0);
  const next = await say(t, 'Зорин Глеб выезд Спортмастер');
  assert.equal(next.length, 1);
  assert.match(next[0] ?? '', /^Переведу 1, вопросов: 0.*по правилу 1/s);
  assert.match((await say(t, '/rules'))[0] ?? '', /→ ОФОРМЛЕН, офис 2_МСК или АВТОБУС$/);

  // The rule was deleted while the offer waited.
  const d = setup([rec('Зорин Глеб', 'unknown', { rule: 1 })]);
  const gone = d.rule('выезд на объект «Спортмастер»', '7', ['2_МСК']);
  d.portal.person('Зорин Глеб', '5', 'АВТОБУС');
  await d.say('Зорин Глеб выезд Спортмастер');
  await d.press(last(d), 'АВТОБУС');
  d.store.setRuleState(gone, ['on'], 'deleted');
  await d.press(last(d), 'Всегда так');
  assert.equal(last(d)?.html, 'Правило 1: удалено.');
  assert.deepEqual(d.store.rule(gone)?.offices, ['2_МСК']);
});

test('extra offices: only for a built-in case with own offices, never for offices of the message', () => {
  const said = (event: 'list_reserve' | 'no_show', offices: ('1_' | '2_МСК')[] = []) =>
    toAction({ event, offices, shifts: null }, [], { list_reserve: ['3_МСК', '1_'], no_show: ['3_МСК'] });
  assert.deepEqual(said('list_reserve'), {
    do: 'move',
    target: '14',
    offices: ['1_', '3_МСК'],
    officesOf: { event: 'list_reserve' },
  });
  assert.deepEqual(said('list_reserve', ['2_МСК']), { do: 'move', target: '14', offices: ['2_МСК'] });
  assert.deepEqual(said('no_show'), { do: 'move', target: '14', offices: [] });
});

// ---------- 4b: a word instead of the last name ----------

const PERSON = 'Петренко Олег Игоревич';
const TEXT = `${PERSON} Резерв`;
const QUESTION = `<b>${PERSON}: это тот же человек?</b>
<blockquote>${TEXT}</blockquote>
Хочу перевести в <b>НЕ ОФОРМЛЕН</b>.
В CRM есть карточка «ОТКАЗ ${PERSON}»: в поле «Фамилия» стоит слово «ОТКАЗ».`;

/** A card «ОТКАЗ | Петренко Олег Игоревич» with one deal. */
function wordCard(stage = '5', office = '1_МСК', applicants: string[] = []) {
  const t = setup([rec(PERSON, 'list_reserve')]);
  const deal = t.portal.deal(t.portal.contact('ОТКАЗ', PERSON), stage, office, '2026-02-03', applicants);
  return { t, deal };
}

test('a word in «Фамилия»: the question', async () => {
  const { t } = wordCard();
  const answer = await say(t, TEXT);
  assert.match(answer[0] ?? '', /^Переведу 0, вопросов: 1/);
  assert.equal(answer[1], QUESTION);
  assert.deepEqual(labels(t), [
    'Да, и всегда считать так',
    'Да, только сейчас',
    'Нет, такие карточки не трогать',
    'Пропустить',
  ]);
});

test('a word in «Фамилия»: «Да, и всегда считать так»', async () => {
  const { t, deal } = wordCard();
  await t.say(TEXT);
  await t.press(last(t), 'Да, и всегда');
  assert.match(
    last(t)?.html ?? '',
    new RegExp(
      `^Переведу 1, вопросов: 0.*details/${deal}/.*\n\nЗапомнил: слово «ОТКАЗ» в фамилии карточки не учитываю\\. Изменить: /rules$`,
      's',
    ),
  );
  assert.deepEqual(
    t.store.settings().map(({ kind, key, value }) => ({ kind, key, value })),
    [{ kind: 'word', key: 'ОТКАЗ', value: 'use' }],
  );
  const next = await say(t, TEXT);
  assert.equal(next.length, 1);
  assert.match(next[0] ?? '', /^Переведу 1, вопросов: 0/);
  assert.ok(!next[0]?.includes('Запомнил'));
  assert.match(
    (await say(t, '/rules'))[1] ?? '',
    /^<b>Настройка 1<\/b>: слово «ОТКАЗ» в фамилии карточки не учитывать$/,
  );
});

test('a word in «Фамилия»: «Да, только сейчас» saves nothing', async () => {
  const { t } = wordCard();
  await t.say(TEXT);
  await t.press(last(t), 'Да, только сейчас');
  assert.match(last(t)?.html ?? '', /^Переведу 1, вопросов: 0/);
  assert.ok(!last(t)?.html.includes('Запомнил'));
  assert.equal(t.store.settings().length, 0);
  assert.equal((await say(t, TEXT))[1], QUESTION);
});

test('a word in «Фамилия»: «Нет, такие карточки не трогать»', async () => {
  const { t } = wordCard();
  await t.say(TEXT);
  await t.press(last(t), 'Нет, такие');
  assert.match(
    last(t)?.html ?? '',
    /^Переводить нечего\..*Петренко Олег Игоревич: не нашёл сделку: такого человека в CRM нет.*\n\nЗапомнил: карточки со словом «ОТКАЗ» в фамилии не трогаю\. Изменить: \/rules$/s,
  );
  const next = await say(t, TEXT);
  assert.equal(next.length, 1);
  assert.match(next[0] ?? '', /не нашёл сделку: такого человека в CRM нет/);
  assert.equal(
    (await say(t, '/rules'))[1],
    '<b>Настройка 1</b>: карточки со словом «ОТКАЗ» в фамилии не трогать',
  );

  // Another answer about the same word replaces the setting.
  const [setting, isNew] = t.store.saveSetting('word', 'ОТКАЗ', 'use', 42);
  assert.equal(isNew, true);
  assert.deepEqual(
    t.store.settings().map((s) => s.id),
    [setting.id],
  );
  assert.match((await say(t, TEXT))[0] ?? '', /^Переведу 1/);
});

test('a word in «Фамилия»: «Пропустить»; each word has its own question', async () => {
  const { t } = wordCard();
  await t.say(TEXT);
  await t.press(last(t), 'Пропустить');
  assert.match(last(t)?.html ?? '', /Ответ: Пропустить$/);
  assert.equal(t.store.settings().length, 0);

  t.store.saveSetting('word', 'КОРЗИНА', 'use', 42);
  assert.equal((await say(t, TEXT))[1], QUESTION);
});

test('a word in «Фамилия»: not such a card', async () => {
  const cases: [string, string, string?][] = [
    // a real last name in capitals
    ['ПЕТРЕНКО', 'Олег', 'Игоревич'],
    // the last name twice
    ['ПЕТРЕНКО', PERSON],
    // not in capitals
    ['Отказ', PERSON],
    // a short word
    ['НЕТ', PERSON],
    // two words
    ['ОТКАЗ КЛИЕНТА', PERSON],
    // the rest is another person
    ['ОТКАЗ', 'Петренко Олег Юрьевич'],
  ];
  for (const [lastName, name, second] of cases) {
    const t = setup([rec(PERSON, 'list_reserve')]);
    t.portal.deal(t.portal.contact(lastName, name, second), '5', '1_МСК', '2026-02-03');
    const answer = await say(t, TEXT);
    assert.ok(!answer.some((h) => h.includes('это тот же человек')), lastName);
  }
  const t = setup([rec(PERSON, 'list_reserve')]);
  const deal = t.portal.deal(t.portal.contact('ПЕТРЕНКО', 'Олег', 'Игоревич'), '5', '1_МСК', '2026-02-03');
  assert.match((await say(t, TEXT))[0] ?? '', new RegExp(`^Переведу 1, вопросов: 0.*details/${deal}/`, 's'));
});

test('a word in «Фамилия»: no question when the person has an own card that fits or is already there', async () => {
  for (const stage of ['5', '14']) {
    const { t } = wordCard();
    t.portal.person(PERSON, stage, '1_МСК');
    const answer = await say(t, TEXT);
    assert.equal(answer.length, 1, stage);
    assert.match(answer[0] ?? '', stage === '5' ? /^Переведу 1, вопросов: 0/ : /уже НЕ ОФОРМЛЕН/);
  }
  // The own card has nothing to move: the bot asks about the other one.
  const { t } = wordCard();
  t.portal.person(PERSON, '16', '1_МСК');
  assert.equal((await say(t, TEXT))[1], QUESTION);
});

test('a word in «Фамилия»: every check of §6 still works for a person found through such a card', async () => {
  // The stage.
  const stage = wordCard('16');
  await stage.t.say(TEXT);
  await stage.t.press(last(stage.t), 'Да, только сейчас');
  assert.match(last(stage.t)?.html ?? '', /не нашёл сделку в ПРИГЛАШЕН или ЕДЕТ, есть: 1_МСК, ОТКАЗ/);

  // The office.
  const office = wordCard('5', '3_МСК');
  await office.t.say(TEXT);
  await office.t.press(last(office.t), 'Да, и всегда');
  assert.match(
    office.t.telegram.sent.find((s) => /какая сделка/.test(s.html))?.html ?? '',
    /Сделка есть, но не там, где я искал: офис 1_\./,
  );

  // Office and date must be filled.
  const empty = wordCard('5', '');
  await empty.t.say(TEXT);
  await empty.t.press(last(empty.t), 'Да, только сейчас');
  assert.match(last(empty.t)?.html ?? '', /не нашёл сделку/);

  // The applicants.
  const applicant = wordCard('5', '1_МСК', ['Сидорчук Анна']);
  await applicant.t.say(TEXT);
  await applicant.t.press(last(applicant.t), 'Да, только сейчас');
  assert.match(last(applicant.t)?.html ?? '', /переводить\?.*соискатель, которого не было.*Сидорчук Анна/s);

  // Several deals.
  const two = wordCard();
  two.t.portal.deal('1', '6', '1_МСК', '2026-02-05');
  await two.t.say(TEXT);
  await two.t.press(last(two.t), 'Да, только сейчас');
  assert.match(last(two.t)?.html ?? '', /какая сделка\?.*несколько подходящих сделок/s);

  // The same person with another patronymic in such a card is not this person.
  const other = setup([rec(PERSON, 'list_reserve')]);
  other.portal.deal(other.portal.contact('ОТКАЗ', 'Петренко Олег Юрьевич'), '5', '1_МСК', '2026-02-03');
  other.store.saveSetting('word', 'ОТКАЗ', 'use', 42);
  assert.ok(!(await say(other, TEXT))[0]?.startsWith('Переведу 1'));
});

test('a word in «Фамилия»: the search itself', async () => {
  const p = new FakePortal();
  const deal = p.deal(p.contact('КОРЗИНА', 'Зорин Глеб'), '5', 'АВТОБУС', '2026-02-03');
  const find = (more: Partial<Task> = {}) =>
    resolve({ fio: 'Зорин Глеб', phones: [], target: '7', offices: ['АВТОБУС'], ...more }, p.client(), []);
  assert.deepEqual(await find(), { is: 'askCard', word: 'КОРЗИНА', person: 'КОРЗИНА Зорин Глеб' });
  const used = await find({ cards: { use: ['КОРЗИНА'], skip: [] } });
  assert.equal(used.is === 'move' && used.deal.id, deal);
  assert.deepEqual(await find({ cards: { use: [], skip: ['КОРЗИНА'] } }), { is: 'missing' });
  // «skip» is stronger: the user said never to touch such cards.
  assert.deepEqual(await find({ cards: { use: ['КОРЗИНА'], skip: ['КОРЗИНА'] } }), { is: 'missing' });
  // The same phone: the card is the person without a question, as before; «skip» still wins.
  const phone = new FakePortal();
  const byPhone = phone.deal(
    phone.contact('ОТКАЗ', 'Зорин Глеб', '', '+79990000001'),
    '5',
    'АВТОБУС',
    '2026-02-03',
  );
  const call = (more: Partial<Task> = {}) =>
    resolve(
      { fio: 'Зорин Глеб', phones: ['79990000001'], target: '7', offices: [], ...more },
      phone.client(),
      [],
    );
  const known = await call();
  assert.equal(known.is === 'move' && known.deal.id, byPhone);
  assert.deepEqual(known.is === 'move' && known.notes, ['в CRM: ОТКАЗ Зорин Глеб']);
  assert.deepEqual(await call({ cards: { use: [], skip: ['ОТКАЗ'] } }), { is: 'missing' });
  // An applicant of the deal is still checked against the people the user wrote about.
  const shared = new FakePortal();
  shared.deal(shared.contact('ОТКАЗ', 'Зорин Глеб'), '5', 'АВТОБУС', '2026-02-03', ['Белов Иван']);
  const task: Task = {
    fio: 'Зорин Глеб',
    phones: [],
    target: '7',
    offices: [],
    cards: { use: ['ОТКАЗ'], skip: [] },
  };
  assert.equal((await resolve(task, shared.client(), [])).is, 'askApplicant');
  assert.equal((await resolve(task, shared.client(), [nameWords('Белов Иван')])).is, 'move');
});
