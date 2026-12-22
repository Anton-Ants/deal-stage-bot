import { Bitrix } from './bitrix.ts';
import { Bot } from './bot.ts';
import { readConfig } from './config.ts';
import { createLlm } from './llm.ts';
import { errorFields, stdoutLog as log } from './log.ts';
import { commands, setPortal } from './messages.ts';
import { Store } from './store.ts';
import { proxyFetch, TelegramClient } from './telegram.ts';

// Node prints the message of an uncaught error, and it may hold a secret or a name.
process.on('uncaughtException', (error) => {
  log('crash', errorFields(error));
  process.exit(1);
});

const config = (() => {
  try {
    return readConfig(process.env);
  } catch (error) {
    console.error((error as Error).message); // names of the variables only
    process.exit(1);
  }
})();

const store = new Store(config.dbPath);
store.cleanup();
setInterval(() => store.cleanup(), 24 * 3600 * 1000).unref();

const telegram = new TelegramClient({
  token: config.telegramToken,
  log,
  fetch: proxyFetch(config.telegramProxy),
});
setPortal(config.bitrixWebhook);
const bitrix = new Bitrix({ webhook: config.bitrixWebhook, log, writes: config.movesEnabled });
const llm = createLlm({ apiKey: config.yandexKey, folder: config.yandexFolder, log });
const bot = new Bot({
  allowedUsers: config.allowedUsers,
  store,
  telegram,
  bitrix,
  askLlm: llm.read,
  writeRule: llm.writeRule,
  talk: llm.talk,
  log,
  movesEnabled: config.movesEnabled,
  ...(config.ownerId !== undefined && { ownerId: config.ownerId }),
});

// Bitrix may be down at the start: then the portal is read again with the first message.
bitrix.portal().then(
  (p) => log('portal', { offices: p.offices.size, stages: p.stages.size, differs: p.differs.length }),
  (e) => log('portal_error', errorFields(e)),
);

telegram.setCommands(commands(config.movesEnabled)).catch((e) => log('commands_error', errorFields(e)));

const stop = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stop.abort());

log('started', {
  users: config.allowedUsers.size,
  moves: config.movesEnabled,
  owner: config.ownerId !== undefined,
});
bot.resume();
await telegram.poll((update) => bot.handle(update), stop.signal);
log('stopped');
// Unfinished messages stay in the database and go on after the next start.
process.exit(0);
