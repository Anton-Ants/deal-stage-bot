// The bot moves deals (phase 04, SPEC §8). All people here are invented.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LlmRecord } from '../src/llm.ts';
import { commands, TEXT } from '../src/messages.ts';
import { Store } from '../src/store.ts';
import type { TgUpdate } from '../src/telegram.ts';
import { draftBody, type LlmAnswer, rec, type Sent, setup, USER, xlsx } from './fakes.ts';

type T = ReturnType<typeof setup>;
const on = (records: LlmRecord[] | LlmAnswer[], more: Parameters<typeof setup>[1] = {}): T =>
  setup(records, { movesEnabled: true, ...more });
const last = (t: T): Sent | undefined => t.telegram.sent.at(-1);
const labels = (sent: Sent | undefined): string[] => sent?.buttons.map((b) => b.text) ?? [];
const link = (id: string): string =>
  `<a href="https://portal.bitrix24.ru/crm/deal/details/${id}/">сделка</a>`;
/** Requests that carried an update. */
const writes = (t: T): string[][] =>
  t.portal.requests.filter((r) => r.some((c) => c.startsWith('crm.deal.update')));
const stageOf = (t: T, id: string): unknown => t.portal.deals.find((d) => d.ID === id)?.STAGE_ID;
const deal = (t: T, id: string): Record<string, unknown> => t.portal.deals.find((d) => d.ID === id) ?? {};
const gatewayTimeout = (): Response => new Response('<html>', { status: 504 });
const callback = (sent: Sent | undefined, label: string, updateId: number): TgUpdate => ({
  update_id: updateId,
  callback_query: {
    id: 'cb',
    from: { id: USER },
    data: sent?.buttons.find((b) => b.text.includes(label))?.callback_data,
    message: { message_id: sent?.id ?? 0, date: 0, chat: { id: USER, type: 'private' } },
  },
});

const TWO = [rec('Петренко Олег Игоревич', 'departure'), rec('Крылов Семён', 'no_show')];
const TWO_TEXT = 'Петренко Олег Игоревич выезд\n\nКрылов Семён анкета есть, в офисе нет';
/** Two people, each with one deal that can be moved; the plan is shown. */
async function twoPlanned(more: Parameters<typeof setup>[1] = {}) {
  const t = on(TWO, more);
  const a = t.portal.person('Петренко Олег Игоревич', '5', 'АВТОБУС');
  const b = t.portal.person('Крылов Семён', '6', '2_МСК');
  await t.say(TWO_TEXT);
  return { t, a, b, plan: t.telegram.sent[0] };
}

test('MOVES_ENABLED=false: no button, no /mode, and no update whatever is pressed', async () => {
  const t = setup(TWO);
  const a = t.portal.person('Петренко Олег Игоревич', '5', 'АВТОБУС');
  t.portal.person('Крылов Семён', '6', '2_МСК');
  await t.say(TWO_TEXT);
  const plan = t.telegram.sent[0];
  assert.match(plan?.html ?? '', /^Переведу 2, вопросов: 0.*\n\nПробный режим: сделки не двигаю\.$/s);
  assert.deepEqual(labels(plan), ['Что-то не так']);
  await t.say('/mode');
  assert.equal(last(t)?.html, TEXT.help);
  assert.ok(!commands(false).some((c) => c.command === 'mode'));
  assert.deepEqual(
    commands(true).find((c) => c.command === 'mode'),
    { command: 'mode', description: 'Режим' },
  );

  // Buttons made by hand: the plan exists, the switch is off.
  for (const data of ['m:1', 'u:1', 'U:1:1', 'M:auto']) {
    const m = { message_id: plan?.id ?? 0, date: 0, chat: { id: USER, type: 'private' } };
    t.bot.handle({ update_id: 900, callback_query: { id: 'cb', from: { id: USER }, data, message: m } });
    await t.bot.idle();
    assert.equal(t.telegram.toasts.at(-1), 'Пробный режим: сделки не двигаю.', data);
  }
  assert.equal(t.store.option('mode'), null);
  // And below the bot: the queue of Bitrix24 refuses a write.
  await assert.rejects(t.portal.client().setStage(a, '7'), { code: 'WRITES_DISABLED' });
  assert.deepEqual(t.portal.updates, []);
  assert.ok(!t.portal.methods.includes('crm.deal.update'));
});

test('«Перевести»: every deal is moved, checked and written to `moves`; the second press does nothing', async () => {
  const { t, a, b, plan } = await twoPlanned();
  assert.match(plan?.html ?? '', /^Переведу 2, вопросов: 0.*\n\nРежим: по кнопке\.$/s);
  assert.deepEqual(labels(plan), ['Перевести 2', 'Что-то не так']);
  assert.deepEqual(t.portal.updates, []);

  await t.press(plan, 'Перевести');
  assert.deepEqual(t.portal.updates, [
    { id: a, fields: { STAGE_ID: '7' } },
    { id: b, fields: { STAGE_ID: '14' } },
  ]);
  const result = t.telegram.sent[0];
  assert.equal(
    result?.html,
    `Перевёл 2 из 2

<b>ОФОРМЛЕН</b>
1. Петренко Олег Игоревич · ${link(a)}

<b>НЕ ОФОРМЛЕН</b>
2. Крылов Семён · ${link(b)}

Режим: по кнопке.`,
  );
  assert.deepEqual(labels(result), ['Вернуть как было', 'Что-то не так']);
  assert.equal(t.telegram.sent.length, 1);
  assert.deepEqual(
    t.store.moves(1).map(({ id, ageMs, ...m }) => m),
    [
      { dealId: a, oldStage: '5', newStage: '7', how: 'button', result: 'moved', undo: null },
      { dealId: b, oldStage: '6', newStage: '14', how: 'button', result: 'moved', undo: null },
    ],
  );
  assert.equal(t.store.planRow(1, USER)?.state, 'done');
  // read, update, read: three requests, the update is one of them
  assert.equal(writes(t).length, 1);

  await t.press(plan, 'Перевести');
  assert.equal(t.telegram.toasts.at(-1), 'Уже переведено.');
  assert.equal(t.portal.updates.length, 2);
});

test('a deal that changed after the plan is not moved: stage, office, date, applicants', async () => {
  const people = ['Петренко Олег', 'Крылов Семён', 'Зорин Глеб', 'Белов Иван', 'Лужин Пётр'];
  const t = on(people.map((fio) => rec(fio, 'set_registered')));
  const ids = people.map((fio) => t.portal.person(fio, '5', '2_МСК'));
  await t.say(people.map((fio) => `${fio} оформлен`).join('\n'));
  const [stage = '', office = '', date = '', applicants = '', same = ''] = ids;
  deal(t, stage).STAGE_ID = '6';
  deal(t, office).UF_CRM_1605219022 = '6982';
  deal(t, date).UF_CRM_1605219332 = '2026-03-01T03:00:00+03:00';
  deal(t, applicants).UF_CRM_1620649790 = 'Сидорчук Анна';
  await t.press(t.telegram.sent[0], 'Перевести 5');
  assert.deepEqual(t.portal.updates, [{ id: same, fields: { STAGE_ID: '7' } }]);
  assert.equal(
    t.telegram.sent[0]?.html,
    `Перевёл 1 из 5

<b>ОФОРМЛЕН</b>
1. Лужин Пётр · ${link(same)}

<b>Не перевёл</b>
• Петренко Олег: сделка изменилась после плана (сейчас ЕДЕТ) · ${link(stage)}
• Крылов Семён: сделка изменилась после плана (сейчас Приглашен) · ${link(office)}
• Зорин Глеб: сделка изменилась после плана (сейчас Приглашен) · ${link(date)}
• Белов Иван: сделка изменилась после плана (сейчас Приглашен) · ${link(applicants)}

Режим: по кнопке.`,
  );
  // Nothing to press again: a changed deal needs a new plan.
  assert.deepEqual(labels(t.telegram.sent[0]), ['Вернуть как было', 'Что-то не так']);
  assert.equal(t.store.moves(1).length, 1);
});

test('a plan older than 24 hours is not executed', async () => {
  let now = Date.UTC(2026, 11, 19, 12);
  const { t, plan } = await twoPlanned({ store: new Store(':memory:', () => now) });
  now += 24 * 3600 * 1000 + 1;
  await t.press(plan, 'Перевести');
  assert.equal(t.telegram.toasts.at(-1), 'План устарел, пришлите сообщение ещё раз.');
  assert.deepEqual(t.portal.updates, []);
  assert.equal(t.store.planRow(1, USER)?.state, 'new');
});

test('a double press and a repeated update of Telegram: one update per deal', async () => {
  const { t, plan } = await twoPlanned();
  const press = callback(plan, 'Перевести', 500);
  t.bot.handle(press);
  t.bot.handle(press);
  t.bot.handle(callback(plan, 'Перевести', 501));
  await t.bot.idle();
  assert.equal(t.portal.updates.length, 2);
  assert.equal(writes(t).length, 1);
  assert.deepEqual(t.telegram.toasts, [undefined, 'Уже перевожу.', 'Уже перевожу.']);
  assert.match(t.telegram.sent[0]?.html ?? '', /^Перевёл 2 из 2/);
});

test('a timeout of the update: no second update, the true state, «Перевести ещё раз»', async () => {
  const { t, a, b, plan } = await twoPlanned();
  // Bitrix24 has done nothing.
  t.portal.failWrites = [gatewayTimeout];
  await t.press(plan, 'Перевести');
  assert.equal(writes(t).length, 1);
  assert.equal(
    t.telegram.sent[0]?.html,
    `Перевёл 0 из 2

<b>Не перевёл</b>
• Петренко Олег Игоревич: не получилось, сделка осталась в стадии Приглашен · ${link(a)}
• Крылов Семён: не получилось, сделка осталась в стадии ЕДЕТ · ${link(b)}

Режим: по кнопке.

Битрикс24 сейчас не отвечает. Попробуйте позже.`,
  );
  assert.deepEqual(labels(t.telegram.sent[0]), ['Перевести ещё раз: 2', 'Что-то не так']);
  assert.deepEqual(
    t.store.moves(1).map((m) => m.result),
    ['not_moved', 'not_moved'],
  );

  // A new press is a new update, once. This time Bitrix24 does it, but the answer is lost.
  t.portal.failWrites = [
    (run) => {
      run();
      return gatewayTimeout();
    },
  ];
  await t.press(t.telegram.sent[0], 'Перевести ещё раз');
  assert.equal(writes(t).length, 2);
  assert.match(t.telegram.sent[0]?.html ?? '', /^Перевёл 2 из 2\n\n<b>ОФОРМЛЕН<\/b>/);
  assert.deepEqual(labels(t.telegram.sent[0]), ['Вернуть как было', 'Что-то не так']);
  assert.deepEqual(
    t.store.moves(1).map((m) => m.result),
    ['not_moved', 'not_moved', 'moved', 'moved'],
  );
});

test('Bitrix24 is silent after the update: the bot says that it does not know, and reads before it sends again', async () => {
  const { t, a, plan } = await twoPlanned();
  t.portal.failWrites = [
    (run) => {
      run();
      t.portal.down = true;
      return gatewayTimeout();
    },
  ];
  await t.press(plan, 'Перевести');
  assert.match(
    t.telegram.sent[0]?.html ?? '',
    /^Перевёл 0 из 2\n\n<b>Не перевёл<\/b>\n• Петренко Олег Игоревич: не знаю, перевелась ли сделка: Битрикс24 не отвечает · /,
  );
  assert.deepEqual(labels(t.telegram.sent[0]), ['Перевести ещё раз: 2', 'Что-то не так']);
  assert.equal(stageOf(t, a), '7');

  t.portal.down = false;
  await t.press(t.telegram.sent[0], 'Перевести ещё раз');
  assert.match(t.telegram.sent[0]?.html ?? '', /^Перевёл 2 из 2/);
  assert.equal(writes(t).length, 1);
});

test('Bitrix24 is down before the update: nothing is sent, the plan and the button stay', async () => {
  const { t, plan } = await twoPlanned();
  t.portal.down = true;
  await t.press(plan, 'Перевести');
  assert.match(
    t.telegram.sent[0]?.html ?? '',
    /^Переведу 2, вопросов: 0.*Режим: по кнопке\.\n\nБитрикс24 сейчас не отвечает\. Попробуйте позже\.$/s,
  );
  assert.deepEqual(labels(t.telegram.sent[0]), ['Перевести 2', 'Что-то не так']);
  assert.equal(t.store.moves(1).length, 0);
  t.portal.down = false;
  await t.press(t.telegram.sent[0], 'Перевести');
  assert.equal(t.portal.updates.length, 2);
});

test('a third stage after the move: moved, with a note', async () => {
  const { t, a, plan } = await twoPlanned();
  t.portal.robot = (d) => {
    if (d.ID === a) d.STAGE_ID = 'WON';
  };
  await t.press(plan, 'Перевести');
  assert.match(
    t.telegram.sent[0]?.html ?? '',
    /^Перевёл 2 из 2\n\n<b>ОФОРМЛЕН<\/b>\n1\. Петренко Олег Игоревич · <a [^\n]*\n {3}после перевода сделка в стадии РАБОТАЕТ\n\n<b>НЕ ОФОРМЛЕН/,
  );
  assert.deepEqual(
    t.store.moves(1).map((m) => m.result),
    ['moved_on', 'moved'],
  );
});

test('a restart in the state «moving»: the result is read from Bitrix24, no update is sent', async () => {
  const { t, a, b, plan } = await twoPlanned();
  // The bot stopped after the request: one deal is moved, the other is not.
  assert.ok(t.store.startMoving(1, plan?.id ?? 0));
  for (const [dealId, oldStage, newStage] of [
    [a, '5', '7'],
    [b, '6', '14'],
  ] as const) {
    t.store.addMove({ planId: 1, dealId, oldStage, newStage, userId: USER, how: 'button' });
  }
  deal(t, a).STAGE_ID = '7';
  t.bot.resume();
  await t.bot.idle();
  assert.deepEqual(t.portal.updates, []);
  assert.equal(
    t.telegram.sent[0]?.html,
    `Перевёл 1 из 2

<b>ОФОРМЛЕН</b>
1. Петренко Олег Игоревич · ${link(a)}

<b>Не перевёл</b>
• Крылов Семён: не получилось, сделка осталась в стадии ЕДЕТ · ${link(b)}

Режим: по кнопке.`,
  );
  assert.deepEqual(labels(t.telegram.sent[0]), ['Перевести ещё раз: 1', 'Вернуть как было', 'Что-то не так']);
  assert.equal(t.telegram.sent.length, 1);
  assert.equal(t.store.planRow(1, USER)?.state, 'new');
  assert.deepEqual(t.store.interrupted(), []);

  // The bot stopped before any request: the plan and its button come back.
  const early = await twoPlanned();
  assert.ok(early.t.store.startMoving(1, early.plan?.id ?? 0));
  early.t.bot.resume();
  await early.t.bot.idle();
  assert.deepEqual(early.t.portal.updates, []);
  assert.match(early.t.telegram.sent[0]?.html ?? '', /^Переведу 2, вопросов: 0/);
  assert.deepEqual(labels(early.t.telegram.sent[0]), ['Перевести 2', 'Что-то не так']);
});

test('«Вернуть как было»: a question first, then every deal goes back; one press only', async () => {
  const { t, a, b, plan } = await twoPlanned();
  await t.press(plan, 'Перевести');
  await t.press(t.telegram.sent[0], 'Вернуть как было');
  const question = t.telegram.sent[1];
  assert.equal(
    question?.html,
    'Вернуть 2 сделки в прежние стадии? Роботы Битрикс24 на этих стадиях могут сработать ещё раз.',
  );
  assert.deepEqual(labels(question), ['Да, вернуть', 'Нет']);
  assert.equal(t.portal.updates.length, 2);

  await t.press(question, 'Да, вернуть');
  assert.deepEqual(t.portal.updates.slice(2), [
    { id: a, fields: { STAGE_ID: '5' } },
    { id: b, fields: { STAGE_ID: '6' } },
  ]);
  assert.equal(t.telegram.sent[1]?.html, 'Вернул 2 из 2.');
  assert.deepEqual(
    t.store.moves(1).map((m) => m.undo),
    ['returned', 'returned'],
  );

  await t.press(question, 'Да, вернуть');
  assert.equal(t.telegram.toasts.at(-1), 'Уже возвращено.');
  await t.press(t.telegram.sent[0], 'Вернуть как было');
  assert.equal(t.telegram.toasts.at(-1), 'Уже возвращено.');
  assert.equal(t.portal.updates.length, 4);
  assert.equal(t.telegram.sent.length, 2);
});

test('«Вернуть как было»: a deal moved on by somebody is not touched; «Нет» returns nothing', async () => {
  const { t, a, b, plan } = await twoPlanned();
  await t.press(plan, 'Перевести');
  await t.press(t.telegram.sent[0], 'Вернуть как было');
  await t.press(t.telegram.sent[1], 'Нет');
  assert.equal(t.telegram.sent[1]?.html, 'Хорошо, не возвращаю.');
  assert.equal(t.portal.updates.length, 2);

  deal(t, b).STAGE_ID = 'WON';
  await t.press(t.telegram.sent[0], 'Вернуть как было');
  await t.press(t.telegram.sent[2], 'Да, вернуть');
  assert.deepEqual(t.portal.updates.slice(2), [{ id: a, fields: { STAGE_ID: '5' } }]);
  assert.equal(
    t.telegram.sent[2]?.html,
    `Вернул 1 из 2.\n• Крылов Семён: уже в другой стадии (РАБОТАЕТ) · ${link(b)}`,
  );
  assert.equal(stageOf(t, b), 'WON');
  assert.deepEqual(
    t.store.moves(1).map((m) => m.undo),
    ['returned', 'other_stage'],
  );
});

test('«Вернуть как было»: only for 24 hours; a failed return may be pressed again', async () => {
  let now = Date.UTC(2026, 11, 19, 12);
  const { t, a, plan } = await twoPlanned({ store: new Store(':memory:', () => now) });
  await t.press(plan, 'Перевести');
  await t.press(t.telegram.sent[0], 'Вернуть как было');
  t.portal.failWrites = [gatewayTimeout];
  await t.press(t.telegram.sent[1], 'Да, вернуть');
  assert.match(
    t.telegram.sent[1]?.html ?? '',
    /^Вернул 0 из 2\.\n• Петренко Олег Игоревич: не получилось, сделка осталась в стадии ОФОРМЛЕН · .*\n\nБитрикс24 сейчас не отвечает\. Попробуйте позже\.$/s,
  );
  assert.equal(stageOf(t, a), '7');
  await t.press(t.telegram.sent[0], 'Вернуть как было');
  await t.press(t.telegram.sent[2], 'Да, вернуть');
  assert.equal(t.telegram.sent[2]?.html, 'Вернул 2 из 2.');
  assert.equal(stageOf(t, a), '5');

  const late = await twoPlanned({ store: new Store(':memory:', () => now) });
  await late.t.press(late.plan, 'Перевести');
  now += 24 * 3600 * 1000 + 1;
  await late.t.press(late.t.telegram.sent[0], 'Вернуть как было');
  assert.equal(late.t.telegram.toasts.at(-1), 'Прошло больше суток, вернуть уже нельзя.');
  assert.equal(late.t.telegram.sent.length, 1);
});

test('a restart in the middle of «Вернуть как было»: the result is read, no update is sent', async () => {
  const { t, a, b, plan } = await twoPlanned();
  await t.press(plan, 'Перевести');
  assert.ok(t.store.startUndo(1));
  for (const m of t.store.moves(1)) t.store.setMoveUndo(m.id, 'sent');
  deal(t, a).STAGE_ID = '5';
  t.bot.resume();
  await t.bot.idle();
  assert.equal(t.portal.updates.length, 2);
  assert.equal(
    last(t)?.html,
    `Вернул 1 из 2.\n• Крылов Семён: не получилось, сделка осталась в стадии НЕ ОФОРМЛЕН · ${link(b)}`,
  );
  assert.deepEqual(
    t.store.moves(1).map((m) => m.undo),
    ['returned', 'not_returned'],
  );
  // What was not returned may be tried again.
  assert.equal(t.store.planRow(1, USER)?.undo, null);
  assert.deepEqual(t.store.interrupted(), []);
});

test('auto: what the bot is sure about is moved at once, an item with a note waits for the button', async () => {
  const t = on([
    rec('Петренко Олег Игоревич', 'departure'),
    rec('Зорин Глеб', 'set_registered', { phones: ['[ТЕЛ1]'] }),
    rec('Белов Иван', 'unknown', { rule: 1 }),
  ]);
  t.store.setOption('mode', 'auto');
  t.rule('ждёт', '7');
  const a = t.portal.person('Петренко Олег Игоревич', '5', 'АВТОБУС');
  const b = t.portal.deal(t.portal.contact('Зорин', 'Глеб', '', '+79990000002'), '5', '2_МСК', '2026-02-03');
  const c = t.portal.person('Белов Иван', '6', '2_МСК');
  await t.say('Петренко Олег Игоревич выезд\n\nЗорин Глеб +79990000001 оформлен\n\nБелов Иван ждёт');
  assert.deepEqual(t.portal.updates, [
    { id: a, fields: { STAGE_ID: '7' } },
    { id: c, fields: { STAGE_ID: '7' } },
  ]);
  assert.equal(
    t.telegram.sent[0]?.html,
    `Перевёл 2

<b>ОФОРМЛЕН</b>
1. Петренко Олег Игоревич · ${link(a)}
2. Белов Иван · ${link(c)}

<b>Проверьте и подтвердите: 1</b>
1. Зорин Глеб → ОФОРМЛЕН · в CRM другой телефон · ${link(b)}

Режим: авто.`,
  );
  assert.deepEqual(labels(t.telegram.sent[0]), ['Перевести 1', 'Вернуть как было', 'Что-то не так']);
  assert.deepEqual(
    t.store.moves(1).map((m) => [m.how, m.result]),
    [
      ['auto', 'moved'],
      ['auto', 'moved'],
    ],
  );

  await t.press(t.telegram.sent[0], 'Перевести 1');
  assert.equal(stageOf(t, b), '7');
  assert.match(t.telegram.sent[0]?.html ?? '', /^Перевёл 3 из 3\n/);
  assert.deepEqual(labels(t.telegram.sent[0]), ['Вернуть как было', 'Что-то не так']);
  assert.equal(t.store.moves(1)[2]?.how, 'button');
});

test('auto: more than 30 deals of one message, nothing is moved without the button', async () => {
  const people = Array.from({ length: 31 }, (_, i) => `Петренко Олег Номер${String.fromCharCode(1072 + i)}`);
  const t = on(people.map((fio) => rec(fio, 'set_registered')));
  t.store.setOption('mode', 'auto');
  for (const fio of people) t.portal.person(fio, '5', '2_МСК');
  await t.say(people.map((fio) => `${fio} оформлен`).join('\n'));
  assert.deepEqual(t.portal.updates, []);
  // A long plan takes two messages: the button is under the last one.
  assert.match(
    t.telegram.sent[0]?.html ?? '',
    /^Сразу много: 31 сделка\. Проверьте и нажмите «Перевести»\.\n\nПереведу 31, вопросов: 0\n/,
  );
  assert.match(last(t)?.html ?? '', /Режим: авто\.$/);
  assert.deepEqual(labels(last(t)), ['Перевести 31', 'Что-то не так']);
  await t.press(last(t), 'Перевести 31');
  assert.equal(t.portal.updates.length, 31);
  assert.deepEqual(
    writes(t).map((r) => r.length),
    [20, 11],
  );
});

test('auto: the result of an answer is moved at once; an answer that becomes a setting waits', async () => {
  const t = on([rec('Лужин Пётр', 'unknown')]);
  t.store.setOption('mode', 'auto');
  const id = t.portal.person('Лужин Пётр', '5', '2_МСК');
  await t.say('Лужин Пётр\nКюне');
  assert.deepEqual(t.portal.updates, []);
  await t.press(t.telegram.sent[1], 'Не оформлен');
  assert.deepEqual(t.portal.updates, [{ id, fields: { STAGE_ID: '14' } }]);
  assert.equal(
    t.telegram.sent[2]?.html,
    `Перевёл 1\n\n<b>НЕ ОФОРМЛЕН</b>\n1. Лужин Пётр · ${link(id)}\n\nРежим: авто.`,
  );
  assert.deepEqual(labels(t.telegram.sent[2]), ['Вернуть как было', 'Что-то не так']);

  const card = on([rec('Петренко Олег Игоревич', 'list_reserve')]);
  card.store.setOption('mode', 'auto');
  card.portal.deal(card.portal.contact('ОТКАЗ', 'Петренко Олег', 'Игоревич'), '5', '1_МСК', '2026-02-03');
  await card.say('Петренко Олег Игоревич Резерв');
  await card.press(last(card), 'Да, и всегда считать так');
  assert.deepEqual(card.portal.updates, []);
  const small = card.telegram.sent.find((s) => s.html.startsWith('Переведу 1'));
  assert.deepEqual(labels(small), ['Перевести 1', 'Что-то не так']);
  await card.press(small, 'Перевести 1');
  assert.equal(card.portal.updates.length, 1);
});

test('auto: a lesson and the preview of a rule move nothing and do not call Bitrix24', async () => {
  const t = on([rec('Лужин Пётр', 'unknown')]);
  t.portal.person('Лужин Пётр', '5', '2_МСК');
  await t.say('Лужин Пётр ждёт');
  t.store.setOption('mode', 'auto');
  const before = t.portal.requests.length;
  t.llm.drafts.push(() => draftBody({ kind: 'rule', when: 'написано «ждёт»', action: 'registered' }));
  await t.say('Запомни: ждёт значит оформлен');
  assert.match(last(t)?.html ?? '', /^Понял так:/);
  await t.press(last(t), 'Запомнить');
  await t.say('/rules');
  assert.equal(t.portal.requests.length, before);
  assert.deepEqual(t.portal.updates, []);
});

test('/mode: the confirmation, both directions, one mode for all users', async () => {
  const OTHER = 43;
  const t = on([rec('Петренко Олег', 'departure')], { allowedUsers: new Set([USER, OTHER]) });
  t.portal.person('Петренко Олег', '5', 'АВТОБУС');
  await t.say('/mode');
  assert.equal(last(t)?.html, 'Сейчас: по кнопке. Я показываю план и жду «Перевести».');
  assert.deepEqual(labels(last(t)), ['Включить авторежим']);
  await t.press(last(t), 'Включить авторежим');
  assert.equal(
    last(t)?.html,
    'В авторежиме я сам перевожу сделки, в которых полностью уверен, без кнопки. Вопросы задаю как раньше. Включить?',
  );
  assert.deepEqual(labels(last(t)), ['Да, включить', 'Нет']);
  await t.press(last(t), 'Нет');
  assert.equal(last(t)?.html, 'Сейчас: по кнопке. Я показываю план и жду «Перевести».');
  assert.equal(t.store.option('mode'), null);

  await t.press(last(t), 'Включить авторежим');
  await t.press(last(t), 'Да, включить');
  assert.equal(last(t)?.html, 'Сейчас: авторежим. Перевожу сам, если полностью уверен.');
  assert.deepEqual(labels(last(t)), ['Вернуть кнопку']);
  assert.equal(t.telegram.sent.length, 1);

  // The other user sees the same mode in the help, in `/mode` and under a plan, and switches it back.
  await t.say('/help', OTHER);
  assert.match(last(t)?.html ?? '', /^Режим: авто\.\n\nЯ читаю .* и перевожу их сделки в нужную стадию\.\n/);
  assert.ok(!last(t)?.html.includes('пробный'));
  await t.say('/mode', OTHER);
  assert.equal(last(t)?.html, 'Сейчас: авторежим. Перевожу сам, если полностью уверен.');
  await t.press(last(t), 'Вернуть кнопку', OTHER);
  assert.equal(last(t)?.html, 'Сейчас: по кнопке. Я показываю план и жду «Перевести».');
  await t.say('Петренко Олег выезд');
  assert.match(last(t)?.html ?? '', /^Переведу 1.*Режим: по кнопке\.$/s);
  assert.deepEqual(t.portal.updates, []);
  await t.say('/start');
  assert.match(last(t)?.html ?? '', /^Режим: по кнопке\.\n\n/);

  assert.deepEqual(
    t.store
      .journal()
      .filter((e) => e.kind === 'mode')
      .map((e) => [e.userId, e.data]),
    [
      [USER, { mode: 'auto' }],
      [OTHER, { mode: 'button' }],
    ],
  );
});

test('the journal and the report: moved, by itself, returned, failed, the mode', async () => {
  const t = on([
    rec('Петренко Олег Игоревич', 'departure'),
    rec('Крылов Семён', 'no_show'),
    rec('Зорин Глеб', 'set_registered', { phones: ['[ТЕЛ1]'] }),
  ]);
  const a = t.portal.person('Петренко Олег Игоревич', '5', 'АВТОБУС');
  t.portal.person('Крылов Семён', '6', '2_МСК');
  const c = t.portal.deal(t.portal.contact('Зорин', 'Глеб', '', '+79990000002'), '5', '2_МСК', '2026-02-03');
  await t.say('/mode');
  await t.press(last(t), 'Включить авторежим');
  await t.press(last(t), 'Да, включить');
  await t.say(`${TWO_TEXT}\n\nЗорин Глеб +79990000001 оформлен`);
  deal(t, c).STAGE_ID = '6';
  await t.press(last(t), 'Перевести 1');
  await t.press(last(t), 'Вернуть как было');
  deal(t, a).STAGE_ID = 'WON';
  await t.press(last(t), 'Да, вернуть');
  const entries = t.store
    .journal()
    .filter((e) => ['move', 'undo', 'mode'].includes(e.kind))
    .map((e) => [e.kind, e.data]);
  assert.deepEqual(entries, [
    ['mode', { mode: 'auto' }],
    ['move', { plan: 1, how: 'auto', moved: 2, notMoved: 0 }],
    ['move', { plan: 1, how: 'button', moved: 0, notMoved: 1 }],
    ['undo', { plan: 1, returned: 1, notReturned: 1 }],
  ]);
  await t.say('/report');
  const report = last(t)?.html ?? '';
  assert.match(
    report,
    /\nВ план: 3 [^\n]*\nПереведено: 2 \(авто 2\) · возвращено: 1 · не удалось: 1\nСбои: /,
  );
  assert.match(
    report,
    /\n\nРежим\n• \d\d\.\d\d включён авторежим\n\nРазговор\nТекстов: 1 · рабочее сообщение 1$/,
  );
  // Nothing personal and nothing of Bitrix24 in the logs of the moves.
  const logs = t.lines.join('\n');
  for (const secret of ['Петренко', 'Крылов', 'Зорин', '79990000001', 'webhook-secret']) {
    assert.ok(!logs.includes(secret), secret);
  }
  assert.match(logs, /"event":"moved","plan":1,"how":"auto","moved":2,"notMoved":0/);
});

test('a table row in a question and in the lesson after «Всегда так» has the headers of its columns', async () => {
  const t = on([rec('Петренко Олег Игоревич', 'unknown')]);
  t.portal.person('Петренко Олег Игоревич', '5', '1_МСК');
  const file = xlsx([
    {
      name: 'А',
      rows: [
        ['Кандидат', 'Статус', 'Вакансия.Позиция.Объект', 'Причина отправки в резерв'],
        ['КА Ромашка', 'agency@example.com', null, null],
        ['Петренко Олег Игоревич', 'Направлен на работу', 'БКК Подольск', 'Уровень зарплаты'],
      ],
    },
  ]);
  await t.sendFile('Отчет.xlsx', file);
  // The LLM gets the row as before.
  assert.match(
    t.llm.requests[0]?.user ?? '',
    /\nПетренко Олег Игоревич \| Направлен на работу \| БКК Подольск \| Уровень зарплаты$/,
  );
  const quote =
    'Кандидат: Петренко Олег Игоревич\nСтатус: Направлен на работу\nВакансия.Позиция.Объект: БКК Подольск\nПричина отправки в резерв: Уровень зарплаты';
  assert.equal(
    t.telegram.sent[1]?.html,
    `<b>Петренко Олег Игоревич: что сделать?</b>\n<blockquote>${quote}</blockquote>\nНе понял, что с человеком: об этом не сказано или сказано противоречиво.`,
  );
  await t.press(t.telegram.sent[1], 'Не оформлен');
  t.llm.drafts.push(() => draftBody({ kind: 'rule', when: 'направлен на работу и есть причина резерва' }));
  await t.press(last(t), 'Всегда так');
  assert.equal(
    t.llm.requests.find((r) => r.user.startsWith('Урок:'))?.user,
    `Урок:\nПользователь выбрал стадию НЕ ОФОРМЛЕН для человека, о котором написано так:\n${quote}`,
  );
});
