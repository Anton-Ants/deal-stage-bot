# deal-stage-bot

Telegram bot for one recruiting company. The user forwards work messages and table files to it, or writes to it in plain words. The bot reads them with an LLM, finds the people's deals in Bitrix24, shows a plan and moves the deals to the right stage after the user confirms.

**`docs/SPEC.md` is the source of truth.** Read it first. Every change of behaviour changes SPEC in the same commit; every text the user sees is listed in SPEC §7.

## How a change reaches the user
- Push to `main` → GitHub runs `pnpm verify` and `pnpm smoke` → when both are green, the new version is built and started on the server by itself (`.github/workflows/deploy.yml`). Nothing else is needed.
- A red check stops the deploy. Run `pnpm verify` before every push; run `pnpm smoke` when you touched the start, the config, the database or the Dockerfile.
- If the new version does not start within 40 seconds, the server puts the old one back. A copy of the database is made before every deploy.
- **Until 2027-01-01 a push does not deploy.** The GitHub Actions minutes of the account are used up until then, so the checks on GitHub stay red and nothing is built. The owner deploys by hand. After you push to `main`, tell the user: «Запушил, коммит <first 7 characters of the commit>. Попроси владельца выкатить.» Run `pnpm verify` (and `pnpm smoke` when needed) on this computer before the push, since GitHub does not run them. From 2027-01-01 the push deploys by itself as described above.
- Write one line per change into `docs/CHANGES.md`: date, what changed for the user, what you could not check. The owner reads it when he checks the bot.

## Setup on a new computer
- Node 24 and pnpm 12, then `pnpm install`. Tests and checks need no keys.
- For the real-model checks only, `private/bot.env` holds two lines from the user's Yandex Cloud: `YC_API_KEY=` and `YC_FOLDER_ID=`. If the file is missing when you need it, give the user one command for his shell that asks for the two values without showing them and writes the file. Never ask him to paste the key into the chat.
- **Never put `TELEGRAM_BOT_TOKEN` or `BITRIX_WEBHOOK_URL` on this computer and never start the bot here** (`pnpm start`). The bot already runs on the server: a second copy with the same token takes its messages, and with the webhook it moves real deals. Everything runs through the tests and their fakes.

## Rules that protect the user's CRM and the server
- **The LLM only says what is written and what the user wants. Code decides and acts.** The model never chooses a deal; a stage, an office or a change comes from code and waits for a button.
- When in doubt, ask the user. A wrong silent move is the worst outcome, an extra question is cheap.
- **Do not change the speed of Bitrix24 requests** (`src/batch.ts`: one request per 2 seconds, at most 20 commands in a batch, the timeouts and pauses). The server shares this limit with other apps: more requests block them. Ask the owner first.
- The only write to Bitrix24 is the stage of a deal, behind `MOVES_ENABLED` (`src/batch.ts`, `src/bitrix.ts`). Widen it only when the user asks for exactly that, with tests.
- **LLM: Yandex AI Studio only**, with `x-data-logging-enabled: false`. The messages hold personal data: no other provider.
- **Database changes only add** (a new table, a new column with a default). Never drop or rename: after a failed start the old version runs on the new database.
- **Environment variables are set by the owner** on the server. If a change needs a new one, the bot must start without it, and say so in `docs/CHANGES.md`.

## Rules for the repository
- **No personal data in the repo, tests or logs.** Real names, phones, messages and tables live only in `private/` (ignored by git) and in the database on the server. Tests use invented people. No names of real people in texts of the bot or in prompts.
- **Never open files in `private/`** unless the user asks: they hold real people.
- **No secrets in the repo, logs or chat.** The webhook URL is a secret as a whole. Env examples have empty values.
- Tests never call the real Bitrix24, Telegram or Yandex. Use the fakes in `tests/fakes.ts`.
- Texts for the user are Russian, short and plain.
- After a change of a prompt in `docs/llm/`, check it on the real model: `pnpm eval-talk docs/llm/talk-cases.example.json` (the talk) or `pnpm eval private/cases.json` (reading). The keys go into `private/bot.env`. The two fixtures in `tests/fixtures/` are the reading request that was checked on the real model: when a test against them fails, the reading prompt changed.
- TypeScript (strict), Node 24, pnpm. Few dependencies. Commit in small steps.
