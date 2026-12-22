// The owner hears at once what a user could not do (`OWNER_USER_ID`, review 04b R04-2).
// All people here are invented.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readConfig } from '../src/config.ts';
import { TelegramError } from '../src/telegram.ts';
import { draftBody, setup, USER } from './fakes.ts';

const OWNER = 7;
const NOTICE = /^[^\n]+: (не умею|не понял урок|не понял сообщение|что-то не так)\n/;

function withOwner(ownerId: number | null = OWNER) {
  const t = setup([], {
    allowedUsers: new Set([USER, OWNER]),
    ...(ownerId !== null && { ownerId }),
  });
  const say = async (text: string, from = USER, first_name = 'Иван') => {
    t.bot.handle(t.message({ text, from: { id: from, first_name } }, from));
    await t.bot.idle();
  };
  const lesson = async (draft: Record<string, unknown>, text: string, from = USER) => {
    t.llm.drafts.length = 0;
    t.llm.drafts.push(() => draftBody(draft));
    await say(text, from);
  };
  const toOwner = () =>
    t.telegram.sent.filter((s) => s.chat === OWNER && NOTICE.test(s.html)).map((s) => s.html);
  const toUser = () => t.telegram.sent.filter((s) => s.chat === USER).map((s) => s.html);
  return { t, say, lesson, toOwner, toUser };
}

const CANNOT = { kind: 'cannot', reason: 'Бот не умеет писать свой текст вопроса' };
const UNCLEAR = { kind: 'unclear', reason: 'Не сказано, что делать.' };

test('the owner gets each of the four kinds', async () => {
  const o = withOwner();
  await o.lesson(CANNOT, 'Запомни: не пиши <общая>, пиши что ФИО дополнительный соискатель');
  await o.lesson(UNCLEAR, 'Запомни: будь внимательнее');
  await o.say('почему не перевёл вчерашних?');
  await o.say('/problem');
  await o.say('Хун уже работает');
  assert.deepEqual(o.toOwner(), [
    'Иван: не умею\n«Запомни: не пиши &lt;общая&gt;, пиши что ФИО дополнительный соискатель»\n' +
      'Ответ бота: Этого я пока не умею: Бот не умеет писать свой текст вопроса. Добавил в список доработок.',
    'Иван: не понял урок\n«Запомни: будь внимательнее»\n' +
      'Ответ бота: Не понял правило: Не сказано, что делать. Ничего не сохранил. Напишите его другими словами.',
    'Иван: не понял сообщение\n«почему не перевёл вчерашних?»',
    'Иван: что-то не так\n«Хун уже работает»',
  ]);
  assert.ok(
    o
      .toUser()
      .includes('Этого я пока не умею: Бот не умеет писать свой текст вопроса. Добавил в список доработок.'),
  );
  assert.ok(o.toUser().includes('Напишите одним сообщением, что не так. Я добавлю это в список доработок.'));
  assert.equal(o.toUser().at(-1), 'Записал в список доработок.');
});

test('without the owner the texts of a problem are the same', async () => {
  const o = withOwner(null);
  await o.say('/problem');
  await o.say('Хун уже работает');
  assert.deepEqual(o.toUser().slice(-2), [
    'Напишите одним сообщением, что не так. Я добавлю это в список доработок.',
    'Записал в список доработок.',
  ]);
});

test('the text for the owner is cut to 500 characters', async () => {
  const o = withOwner();
  await o.say('/problem');
  await o.say('я'.repeat(600));
  assert.equal(o.toOwner()[0], `Иван: что-то не так\n«${'я'.repeat(500)}»`);
});

test('the owner hears nothing about his own actions', async () => {
  const o = withOwner();
  await o.lesson(CANNOT, 'Запомни: пиши иначе', OWNER);
  await o.say('почему не перевёл вчерашних?', OWNER);
  await o.say('/problem', OWNER);
  await o.say('не то', OWNER);
  assert.deepEqual(o.toOwner(), []);
});

test('without OWNER_USER_ID nothing is sent and the texts are the same', async () => {
  const o = withOwner(null);
  await o.lesson(CANNOT, 'Запомни: пиши иначе');
  await o.say('почему не перевёл вчерашних?');
  assert.deepEqual(o.toOwner(), []);
  assert.ok(o.t.telegram.sent.every((s) => s.chat === USER));
  assert.ok(
    o
      .toUser()
      .includes('Этого я пока не умею: Бот не умеет писать свой текст вопроса. Добавил в список доработок.'),
  );
});

test('Telegram refuses the owner: the user still gets the answer, one log line', async () => {
  const o = withOwner();
  const send = o.t.telegram.send.bind(o.t.telegram);
  let tries = 0;
  o.t.telegram.send = async (chat, html, buttons) => {
    if (chat !== OWNER) return send(chat, html, buttons);
    tries++;
    throw new TelegramError(403);
  };
  await o.say('/problem');
  await o.say('Хун уже работает');
  // The journal still has it: the owner sees it in the report.
  assert.equal(o.toUser().at(-1), 'Записал в список доработок.');
  assert.equal(tries, 1);
  const lines = o.t.lines.filter((l) => l.includes('owner_error'));
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0] ?? '', /Хун|Иван/);
});

test('OWNER_USER_ID: empty or a number', () => {
  const env = {
    TELEGRAM_BOT_TOKEN: '1:a',
    TELEGRAM_PROXY_URL: 'socks5://p:1080',
    ALLOWED_USER_IDS: '42',
    BITRIX_WEBHOOK_URL: 'https://example.invalid/rest/1/x/',
    YC_API_KEY: 'k',
    YC_FOLDER_ID: 'f',
    DB_PATH: ':memory:',
  };
  assert.equal(readConfig(env).ownerId, undefined);
  assert.equal(readConfig({ ...env, OWNER_USER_ID: '' }).ownerId, undefined);
  assert.equal(readConfig({ ...env, OWNER_USER_ID: ' 7 ' }).ownerId, 7);
  assert.throws(() => readConfig({ ...env, OWNER_USER_ID: 'kostya' }), /OWNER_USER_ID/);
});

test('the texts of the bot name nobody (phase 05 §6)', () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  // Comments may explain who reads what; the texts may not.
  const code = read('src/messages.ts')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const files = readdirSync(new URL('../docs/llm/', import.meta.url)).map((f) => read(`docs/llm/${f}`));
  for (const text of [code, ...files])
    assert.doesNotMatch(
      text,
      /\u0410\u043d\u0442\u043e\u043d|\u041a\u043e\u0441\u0442|\u041b\u0438\u0434\u0438/i,
    );
});
