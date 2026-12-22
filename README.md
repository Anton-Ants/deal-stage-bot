# deal-stage-bot

Telegram bot that reads work messages, finds the deals in Bitrix24 and, with `MOVES_ENABLED=true`, moves them to the right stage. See `docs/SPEC.md`.

- `pnpm verify`: typecheck, lint, tests
- `pnpm smoke`: the image against fake services, needs Docker
- `pnpm eval private/cases.json [private/rules.json]`: the real LLM on private cases, optionally with rules of the user
- `docs/runbook-ru.md`: start, update, switching the moves on, logs, stop
- a push to `main` is checked and deployed by itself: `.github/workflows/deploy.yml`, `deploy/server-deploy.sh`
- `docs/CHANGES.md`: what changed, one line per change
