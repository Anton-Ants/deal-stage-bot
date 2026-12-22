// The last writes to Bitrix24, for the owner (SPEC §8): node src/moves.ts [how many]
// Ids and stages only, no names: the table keeps none.
import { DatabaseSync } from 'node:sqlite';

const dbPath = process.env.DB_PATH;
if (!dbPath) throw new Error('Usage: DB_PATH=<db> node src/moves.ts [how many]');
const limit = Number(process.argv[2]) > 0 ? Math.floor(Number(process.argv[2])) : 30;
// Read-only: the bot goes on working with the same file.
const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db
  .prepare(
    `SELECT datetime(at / 1000, 'unixepoch', '+3 hours') AS moscow_time, plan_id AS plan, deal_id AS deal,
            old_stage AS "from", new_stage AS "to", how, result, coalesce(undo, '') AS undo, user_id AS user
     FROM moves ORDER BY id DESC LIMIT ?`,
  )
  .all(limit);
console.table(rows);
db.close();
