import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Store } from '../src/store.ts';
import { TelegramClient, TelegramError } from '../src/telegram.ts';
import { type FakeTelegram, llmBody, noSleep, rec, setup, USER } from './fakes.ts';

const texts = (t: FakeTelegram, id: number): string[] =>
  t.log.filter((l) => l.id === id).map((l) => l.html.split('\n')[0] ?? '');

/** An LLM that answers only when the test lets it. */
function gate() {
  const { promise, resolve: open } = Promise.withResolvers<void>();
  return { open, answer: (fio: string) => () => promise.then(() => llmBody([rec(fio, 'departure')])) };
}

test('one message: reading, searching, the plan', async () => {
  const llm = gate();
  const t = setup([llm.answer('Зорин Глеб')]);
  t.portal.person('Зорин Глеб', '5', 'АВТОБУС');
  t.bot.handle(t.message({ text: 'Зорин Глеб выезд' }));
  // At once, before the LLM has answered.
  assert.equal(t.telegram.sent[0]?.html, '⏳ Читаю сообщение…');
  llm.open();
  await t.bot.idle();
  assert.equal(t.telegram.sent.length, 1);
  assert.deepEqual(texts(t.telegram, 100), [
    '⏳ Читаю сообщение…',
    '⏳ Людей: 1. Ищу сделки: 0 из 1…',
    '⏳ Людей: 1. Ищу сделки: 1 из 1…',
    'Переведу 1, вопросов: 0',
  ]);
});

test('a table, and a message that waits behind another one', async () => {
  const llm = gate();
  const t = setup([llm.answer('Зорин Глеб')]);
  const file = { file_id: 'a.csv', file_name: 'a.csv', file_size: 9 };
  t.telegram.files.set('a.csv', new TextEncoder().encode('ФИО;Статус\nЗорин Глеб;Выезд'));
  t.bot.handle(t.message({ document: file }));
  t.bot.handle(t.message({ text: 'Зорин Глеб выезд' }));
  assert.deepEqual(
    t.telegram.sent.map((s) => s.html),
    ['⏳ Читаю таблицу…', '⏳ В очереди…'],
  );
  llm.open();
  await t.bot.idle();
  assert.equal(t.telegram.sent.length, 2);
  assert.deepEqual(texts(t.telegram, 101).slice(0, 2), ['⏳ В очереди…', '⏳ Читаю сообщение…']);
  assert.match(t.telegram.sent[1]?.html ?? '', /^Переводить нечего/);
});

test('at most one edit in the given time, only when the text changes', async () => {
  const people = Array.from({ length: 6 }, (_, i) => rec(`Зорин${'а'.repeat(i + 1)} Глеб`, 'departure'));
  const t = setup(people, { editGapMs: 60 });
  await t.say(people.map((p) => p.fio).join('\n'));
  const { log } = t.telegram;
  assert.ok(log.length >= 2);
  log.slice(1).forEach((l, i) => {
    const previous = log[i];
    assert.ok(previous && l.at - previous.at >= 55, `${l.at - (previous?.at ?? 0)} ms`);
    assert.notEqual(l.html, previous.html);
  });
});

test('a failed edit does not stop the work; the answer comes in a new message', async () => {
  const progress = setup([rec('Зорин Глеб', 'departure')]);
  progress.telegram.failEdit = (html) => html.startsWith('⏳');
  await progress.say('Зорин Глеб выезд');
  assert.equal(progress.telegram.sent.length, 1);
  assert.match(progress.telegram.sent[0]?.html ?? '', /^Переводить нечего/);

  const last = setup([rec('Зорин Глеб', 'departure')]);
  last.telegram.failEdit = (html) => !html.startsWith('⏳');
  await last.say('Зорин Глеб выезд');
  assert.equal(last.telegram.sent.length, 2);
  assert.match(last.telegram.sent[1]?.html ?? '', /^Переводить нечего/);
});

test('an error text replaces the status', async () => {
  const t = setup([() => new Response('', { status: 500 })]);
  await t.say('Зорин Глеб выезд');
  assert.deepEqual(
    t.telegram.sent.map((s) => s.html),
    ['Нейросеть сейчас не отвечает. Попробуйте позже.'],
  );
});

test('Bitrix24 is too slow', async () => {
  const t = setup([rec('Зорин Глеб', 'departure')]);
  const bitrix = t.portal.client(undefined, { jobMs: 10, sleep: () => wait(30) });
  const slow = setup([rec('Зорин Глеб', 'departure')], { bitrix });
  await slow.say('Зорин Глеб выезд');
  assert.equal(slow.telegram.sent[0]?.html, 'Битрикс24 отвечает слишком медленно. Попробуйте позже.');
});

test('a button: its own status, a second press during the search, a question instead of a plan', async () => {
  const t = setup([rec('Петренко Олег', 'unknown')]);
  t.portal.person('Петренко Олег', '5', 'АВТОБУС', '2026-02-03', ['Сидорчук Анна']);
  await t.say('Петренко Олег');
  const q = t.telegram.sent[1];
  const data = q?.buttons.find((b) => b.text === 'Оформлен')?.callback_data;
  const message = { message_id: q?.id ?? 0, date: 0, chat: { id: USER, type: 'private' } };
  const press = { update_id: 50, callback_query: { id: 'cb', from: { id: USER }, data, message } };
  t.bot.handle(press);
  t.bot.handle(press);
  assert.equal(t.telegram.sent[2]?.html, '⏳ Людей: 1. Ищу сделки: 0 из 1…');
  await t.bot.idle();
  assert.deepEqual(t.telegram.toasts, [undefined, 'Уже отвечено.']);
  // The last message offers to make the answer a rule.
  assert.equal(t.telegram.sent.length, 4);
  assert.match(t.telegram.sent[1]?.html ?? '', /Ответ: Оформлен$/);
  assert.match(t.telegram.sent[2]?.html ?? '', /переводить\?.*Сидорчук Анна/s);
  assert.equal(t.telegram.sent[2]?.buttons.length, 2);
  assert.equal(t.store.unfinishedPresses().length, 0);
});

test('a restart in the middle: the same message goes on', async () => {
  // The first bot never gets an answer, as if it was stopped.
  const first = setup([() => new Promise<Response>(() => {})]);
  first.bot.handle(first.message({ text: 'Зорин Глеб выезд' }));
  await wait(5);
  const second = setup([rec('Зорин Глеб', 'unknown')], { store: first.store, telegram: first.telegram });
  second.bot.resume();
  await second.bot.idle();
  assert.deepEqual(
    first.telegram.sent.map((s) => s.html.split('\n')[0]),
    ['Переведу 0, вопросов: 1', '<b>Зорин Глеб: что сделать?</b>'],
  );

  // The same for a button.
  const q = first.telegram.sent[1];
  const status = await first.telegram.send(USER, '⏳ Людей: 1. Ищу сделки: 0 из 1…');
  const press = { option: 0, messageId: q?.id ?? 0, statusId: status, attempts: 1 };
  first.store.savePress(1, press);
  second.bot.resume();
  await second.bot.idle();
  assert.equal(first.telegram.sent.length, 4);
  assert.match(first.telegram.sent[2]?.html ?? '', /^Переводить нечего/);
  assert.match(first.telegram.sent[1]?.html ?? '', /Ответ: Оформлен$/);

  // Two failed attempts are enough.
  first.store.savePress(1, { ...press, attempts: 2 });
  second.bot.resume();
  await second.bot.idle();
  assert.equal(first.telegram.sent[2]?.html, 'Что-то пошло не так. Нажмите кнопку ещё раз.');
  assert.equal(first.store.unfinishedPresses().length, 0);
});

test('the database of the first version gets the new columns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-'));
  const path = join(dir, 'bot.db');
  new Store(path).close();
  const db = new DatabaseSync(path);
  db.exec('ALTER TABLE messages DROP COLUMN status_id; ALTER TABLE questions DROP COLUMN press;');
  db.exec("INSERT INTO messages (user_id, telegram_id, sent_at, text, created_at) VALUES (1, 1, 1, 'x', 1)");
  db.close();
  const store = new Store(path);
  store.setStatus(1, 7);
  assert.equal(store.unfinished()[0]?.statusId, 7);
  store.close();
  new Store(path).close();
  rmSync(dir, { recursive: true });
});

test('the Telegram client: one try for the progress, an edit that is already there is not an error', async () => {
  let calls = 0;
  let answer = () => new Response('{}', { status: 502 });
  const client = new TelegramClient({
    token: '1:a',
    log: () => {},
    sleep: noSleep,
    fetch: async () => {
      calls++;
      return answer();
    },
  });
  await assert.rejects(client.edit(1, 2, 'x', { once: true }), TelegramError);
  assert.equal(calls, 1);
  const refuse = (description: string) => () => Response.json({ ok: false, description }, { status: 400 });
  answer = refuse('Bad Request: message is not modified: …');
  await client.edit(1, 2, 'x');
  answer = refuse('Bad Request: message to edit not found');
  await assert.rejects(client.edit(1, 2, 'x'), TelegramError);
  answer = () => Response.json({ ok: true, result: { message_id: 7 } });
  assert.equal(await client.send(1, 'x'), 7);
});

test('after a long work the plan is a new message, so that Telegram notifies about it', async () => {
  const t = setup([rec('Зорин Глеб', 'departure')], { notifyAfterMs: 0 });
  t.portal.person('Зорин Глеб', '5', 'АВТОБУС');
  t.bot.handle(t.message({ text: 'Зорин Глеб выезд' }));
  await t.bot.idle();
  assert.deepEqual(
    t.telegram.sent.map((s) => s.html.split('\n')[0]),
    ['Готово, ответ ниже.', 'Переведу 1, вопросов: 0'],
  );
});
