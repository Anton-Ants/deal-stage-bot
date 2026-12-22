// SQLite storage (SPEC §10). Holds personal data, lives only on the server volume.
import { DatabaseSync } from 'node:sqlite';
import type { OfficeFilter, RuleAction, UserRule } from './actions.ts';
import { nameWords } from './names.ts';
import type { Source } from './table.ts';

const KEEP_MS = 30 * 24 * 3600 * 1000;
/** An entry of «Ждут ОС» leaves the list after this time without a word about the person (fix round 05b). */
export const WAIT_MS = 14 * 24 * 3600 * 1000;
const KEEP_JOURNAL_MS = 90 * 24 * 3600 * 1000;

export interface StoredMessage {
  id: number;
  userId: number;
  /** Telegram time, seconds */
  sentAt: number;
  text: string | null;
  fileId: string | null;
  fileName: string | null;
  attempts: number;
  /** Telegram id of the status message */
  statusId: number | null;
  /** 1 for a lesson (SPEC §9), 0 for a work message */
  lesson: number;
  /** 1 when the user typed the text, 0 for a forwarded message or a file */
  typed: number;
}

export type RuleState = 'draft' | 'on' | 'off' | 'deleted';
export interface StoredRule extends UserRule {
  state: RuleState;
}

/** An answer of the user that the bot remembers (SPEC §6). Applied by code, never sent to the LLM. */
export interface Setting {
  id: number;
  /**
   * `office`: one more office filter for a built-in event; `word`: a word in the «Фамилия» field of a card;
   * `text`: the words of a phrase of the bot, key = the phrase (fix round 05b)
   */
  kind: 'office' | 'word' | 'text';
  key: string;
  value: string;
  state: 'on' | 'deleted';
}

/** One line of the journal for the owner. Personal data: never goes to the logs. */
export interface JournalEntry {
  /** milliseconds */
  at: number;
  userId: number;
  kind: string;
  data: Record<string, unknown>;
}

/** `moving`: «Перевести» was pressed, or the bot moves by itself, and the result is not written yet. */
export type PlanState = 'new' | 'moving' | 'done';

export interface PlanRow<T> {
  plan: T;
  userId: number;
  state: PlanState;
  /** «Вернуть как было»: null = not pressed, or may be pressed again */
  undo: 'running' | 'done' | null;
  /** Telegram id of the message with «Перевести» */
  messageId: number | null;
  ageMs: number;
}

/**
 * One write to Bitrix24 (SPEC §8). The row is made before the request is sent, with the result `sent`;
 * the result is written after the deal is read again. No names here: the table is kept without a limit.
 */
export interface Move {
  id: number;
  dealId: string;
  oldStage: string;
  newStage: string;
  how: 'button' | 'auto';
  /** `moved_on`: after the move the deal was found in a third stage */
  result: 'sent' | 'moved' | 'moved_on' | 'not_moved';
  /** «Вернуть как было»; `other_stage`: the deal was not in the stage the bot had set, so it was not touched */
  undo: 'sent' | 'returned' | 'not_returned' | 'other_stage' | null;
  ageMs: number;
}

/** A person of «Ждут ОС» (fix round 05b). Personal data like the plans: 30 days at most, never in the logs. */
export interface WaitRow<T> {
  id: number;
  /** the words of the name, joined: one entry per person */
  key: string;
  /** when the person was last seen without a result, milliseconds */
  at: number;
  data: T;
}

/** A pressed button whose search is not finished. */
export interface Press {
  option: number;
  /** Telegram id of the question */
  messageId: number;
  statusId: number | null;
  attempts: number;
}

export class Store {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  /** `readOnly`: for the report from the command line, next to the running bot. Nothing is created. */
  constructor(path: string, now: () => number = Date.now, readOnly = false) {
    this.#now = now;
    this.#db = new DatabaseSync(path, { readOnly });
    if (readOnly) {
      this.#db.exec('PRAGMA busy_timeout = 5000');
      return;
    }
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        telegram_id INTEGER NOT NULL,
        sent_at INTEGER NOT NULL,
        text TEXT,
        file_id TEXT,
        file_name TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        done INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        UNIQUE (user_id, telegram_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plans (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        items TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS questions (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        data TEXT NOT NULL,
        answered INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS people_seen (
        key TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      ) STRICT;
      -- AUTOINCREMENT: the number of a rule is never given to another one.
      CREATE TABLE IF NOT EXISTS rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        when_text TEXT NOT NULL,
        action TEXT,
        offices TEXT NOT NULL,
        state TEXT NOT NULL,
        created_by INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        changed_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        state TEXT NOT NULL,
        created_by INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        changed_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS journal (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS journal_at ON journal (at);
      CREATE TABLE IF NOT EXISTS moves (
        id INTEGER PRIMARY KEY,
        plan_id INTEGER NOT NULL,
        deal_id TEXT NOT NULL,
        old_stage TEXT NOT NULL,
        new_stage TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        at INTEGER NOT NULL,
        how TEXT NOT NULL,
        result TEXT NOT NULL,
        undo TEXT,
        undo_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS moves_plan ON moves (plan_id);
      -- The talk of a user with the bot (phase 05). Personal data, never in the logs.
      CREATE TABLE IF NOT EXISTS talk (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        at INTEGER NOT NULL,
        who TEXT NOT NULL,
        text TEXT NOT NULL,
        kind TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS talk_user ON talk (user_id, at);
      -- «Ждут ОС» (fix round 05b): the people of a user whose deal was not found or whose question waits.
      CREATE TABLE IF NOT EXISTS waiting (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        key TEXT NOT NULL,
        at INTEGER NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (user_id, key)
      ) STRICT;
      -- One value for all users, for example the mode.
      CREATE TABLE IF NOT EXISTS options (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
    `);
    // Added after the first start on the server.
    this.#addColumn('messages', 'status_id', 'INTEGER');
    this.#addColumn('questions', 'press', 'TEXT');
    this.#addColumn('messages', 'lesson', 'INTEGER NOT NULL DEFAULT 0');
    this.#addColumn('messages', 'sources', 'TEXT');
    this.#addColumn('messages', 'typed', 'INTEGER NOT NULL DEFAULT 0');
    this.#addColumn('plans', 'state', "TEXT NOT NULL DEFAULT 'new'");
    this.#addColumn('plans', 'message_id', 'INTEGER');
    this.#addColumn('plans', 'undo', 'TEXT');
    // Phase 05: a plan after an answer or a change belongs to the plan of the message (its root).
    this.#addColumn('plans', 'root_id', 'INTEGER');
    this.#addColumn('plans', 'messages', 'TEXT');
    this.#addColumn('questions', 'plan_id', 'INTEGER');
    this.#addColumn('questions', 'message_id', 'INTEGER');
    // Fix round 05b: a question without an answer for a day has gone to «Ждут ОС» once.
    this.#addColumn('questions', 'waited', 'INTEGER NOT NULL DEFAULT 0');
  }

  #addColumn(table: string, column: string, type: string): void {
    const columns = this.#db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some((c) => c.name === column)) {
      this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  close(): void {
    this.#db.close();
  }

  /** Returns null when Telegram repeats an update that is already stored. */
  addMessage(m: {
    userId: number;
    telegramId: number;
    sentAt: number;
    text?: string;
    fileId?: string;
    fileName?: string;
    lesson?: boolean;
    typed?: boolean;
  }): StoredMessage | null {
    const row = this.#db
      .prepare(
        `INSERT INTO messages (user_id, telegram_id, sent_at, text, file_id, file_name, lesson, typed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
      )
      .get(
        m.userId,
        m.telegramId,
        m.sentAt,
        m.text ?? null,
        m.fileId ?? null,
        m.fileName ?? null,
        m.lesson ? 1 : 0,
        m.typed ? 1 : 0,
        this.#now(),
      );
    return row ? this.#message(Number(row.id)) : null;
  }

  #message(id: number): StoredMessage | null {
    return (this.#db.prepare(`${SELECT_MESSAGE} WHERE id = ?`).get(id) as StoredMessage | undefined) ?? null;
  }

  /** Messages that were received but not finished before a restart. */
  unfinished(): StoredMessage[] {
    return this.#db
      .prepare(`${SELECT_MESSAGE} WHERE done = 0 ORDER BY id`)
      .all() as unknown as StoredMessage[];
  }

  startAttempt(ids: number[]): void {
    const q = this.#db.prepare('UPDATE messages SET attempts = attempts + 1 WHERE id = ?');
    for (const id of ids) q.run(id);
  }

  setStatus(id: number, statusId: number): void {
    this.#db.prepare('UPDATE messages SET status_id = ? WHERE id = ?').run(statusId, id);
  }

  finish(ids: number[]): void {
    const q = this.#db.prepare('UPDATE messages SET done = 1 WHERE id = ?');
    for (const id of ids) q.run(id);
  }

  /** What was sent to the LLM for this message; a new rule is tried on it later (SPEC §9). */
  setSources(id: number, sources: Source[]): void {
    this.#db.prepare('UPDATE messages SET sources = ? WHERE id = ?').run(JSON.stringify(sources), id);
  }

  /** The newest work messages and tables, as they went to the LLM. */
  lastSources(limit: number): Source[][] {
    return this.#db
      .prepare(
        `SELECT text, sources FROM messages
         WHERE lesson = 0 AND (sources IS NULL AND text IS NOT NULL OR sources != '[]')
         ORDER BY id DESC LIMIT ?`,
      )
      .all(limit)
      .map((r) =>
        // A message that came before the rules existed has only its text.
        r.sources === null
          ? [{ text: String(r.text), people: [] }]
          : (JSON.parse(String(r.sources)) as Source[]),
      );
  }

  /** A new rule is a draft until the user confirms it. Returns its number. */
  addRule(rule: Omit<UserRule, 'id'>, userId: number): number {
    const now = this.#now();
    return Number(
      this.#db
        .prepare(
          `INSERT INTO rules (kind, when_text, action, offices, state, created_by, created_at, changed_at)
           VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)`,
        )
        .run(rule.kind, rule.when, rule.action, JSON.stringify(rule.offices), userId, now, now)
        .lastInsertRowid,
    );
  }

  #rules(where: string, ...args: (string | number)[]): StoredRule[] {
    return this.#db
      .prepare(`SELECT id, kind, when_text, action, offices, state FROM rules WHERE ${where} ORDER BY id`)
      .all(...args)
      .map((r) => ({
        id: Number(r.id),
        kind: r.kind as UserRule['kind'],
        when: String(r.when_text),
        action: r.action as RuleAction | null,
        offices: JSON.parse(String(r.offices)) as OfficeFilter[],
        state: r.state as RuleState,
      }));
  }

  rule(id: number): StoredRule | null {
    return this.#rules('id = ?', id)[0] ?? null;
  }

  /** What goes to the LLM. */
  activeRules(): StoredRule[] {
    return this.#rules("state = 'on'");
  }

  /** What `/rules` shows. */
  userRules(): StoredRule[] {
    return this.#rules("state IN ('on', 'off')");
  }

  /** Returns false when the rule is not in one of the `from` states any more. A deleted rule stays in the table. */
  setRuleState(id: number, from: RuleState[], to: RuleState): boolean {
    const marks = from.map(() => '?').join(', ');
    const { changes } = this.#db
      .prepare(`UPDATE rules SET state = ?, changed_at = ? WHERE id = ? AND state IN (${marks})`)
      .run(to, this.#now(), id, ...from);
    return Number(changes) > 0;
  }

  /** A draft that was not confirmed has never been a rule: it leaves no trace. */
  dropDraft(id: number): boolean {
    return Number(this.#db.prepare("DELETE FROM rules WHERE id = ? AND state = 'draft'").run(id).changes) > 0;
  }

  /** The user added an office to a rule by an answer (SPEC §5). */
  setRuleOffices(id: number, offices: OfficeFilter[]): void {
    this.#db
      .prepare('UPDATE rules SET offices = ?, changed_at = ? WHERE id = ?')
      .run(JSON.stringify(offices), this.#now(), id);
  }

  #settings(where: string, ...args: (string | number)[]): Setting[] {
    return this.#db
      .prepare(`SELECT id, kind, key, value, state FROM settings WHERE ${where} ORDER BY id`)
      .all(...args)
      .map((r) => ({
        id: Number(r.id),
        kind: r.kind as Setting['kind'],
        key: String(r.key),
        value: String(r.value),
        state: r.state as Setting['state'],
      }));
  }

  /** The settings that are in force. */
  settings(): Setting[] {
    return this.#settings("state = 'on'");
  }

  setting(id: number): Setting | null {
    return this.#settings('id = ?', id)[0] ?? null;
  }

  /**
   * Returns the setting and whether it is new. The same answer twice is one setting; a word and a phrase
   * have one setting each, so another answer about it replaces the old one.
   */
  saveSetting(kind: Setting['kind'], key: string, value: string, userId: number): [Setting, boolean] {
    const same = this.settings().filter((s) => s.kind === kind && s.key === key);
    const old = same.find((s) => s.value === value);
    if (old) return [old, false];
    if (kind !== 'office') for (const s of same) this.deleteSetting(s.id);
    const now = this.#now();
    const id = Number(
      this.#db
        .prepare(
          `INSERT INTO settings (kind, key, value, state, created_by, created_at, changed_at)
           VALUES (?, ?, ?, 'on', ?, ?, ?)`,
        )
        .run(kind, key, value, userId, now, now).lastInsertRowid,
    );
    return [{ id, kind, key, value, state: 'on' }, true];
  }

  /** Returns false when it is deleted already. A deleted setting stays in the table. */
  deleteSetting(id: number): boolean {
    const { changes } = this.#db
      .prepare("UPDATE settings SET state = 'deleted', changed_at = ? WHERE id = ? AND state = 'on'")
      .run(this.#now(), id);
    return Number(changes) > 0;
  }

  addJournal(userId: number, kind: string, data: Record<string, unknown>): void {
    this.#db
      .prepare('INSERT INTO journal (at, user_id, kind, data) VALUES (?, ?, ?, ?)')
      .run(this.#now(), userId, kind, JSON.stringify(data));
  }

  /** The entries from this time on, the oldest first. */
  journal(since = 0): JournalEntry[] {
    return this.#db
      .prepare('SELECT at, user_id, kind, data FROM journal WHERE at >= ? ORDER BY id')
      .all(since)
      .map((r) => ({
        at: Number(r.at),
        userId: Number(r.user_id),
        kind: String(r.kind),
        data: JSON.parse(String(r.data)) as Record<string, unknown>,
      }));
  }

  /** A lesson that waits for «Запомнить» is «never confirmed» until the user answers. */
  endLesson(ruleId: number, outcome: string): void {
    this.#db
      .prepare(
        `UPDATE journal SET data = json_set(data, '$.outcome', ?)
         WHERE kind = 'lesson' AND json_extract(data, '$.rule') = ?
           AND json_extract(data, '$.outcome') = 'unconfirmed'`,
      )
      .run(outcome, ruleId);
  }

  /**
   * Returns the number of the plan. `rootId`: the plan of the message this one came from, after an answer
   * or a change; 0 when that plan is not known. A plan of a message has none.
   */
  addPlan(userId: number, items: unknown, rootId?: number): number {
    return Number(
      this.#db
        .prepare('INSERT INTO plans (user_id, items, root_id, created_at) VALUES (?, ?, ?, ?)')
        .run(userId, JSON.stringify(items), rootId ?? null, this.#now()).lastInsertRowid,
    );
  }

  /** The Telegram ids of the messages of a plan, the one with the buttons last. */
  setPlanMessages(id: number, ids: number[]): void {
    this.#db.prepare('UPDATE plans SET messages = ? WHERE id = ?').run(JSON.stringify(ids), id);
  }

  planMessages(id: number): number[] {
    const row = this.#db.prepare('SELECT messages FROM plans WHERE id = ?').get(id);
    return row?.messages ? (JSON.parse(String(row.messages)) as number[]) : [];
  }

  /** The plan of a message is its own root. */
  planRoot(id: number): number | null {
    const row = this.#db.prepare('SELECT root_id FROM plans WHERE id = ?').get(id);
    if (!row) return null;
    return row.root_id === null ? id : Number(row.root_id);
  }

  /** The newest plan of a message of this user, younger than `maxAgeMs`, and the plans that came from it. */
  lastPlans<T>(userId: number, maxAgeMs: number): { id: number; plan: T; root: boolean }[] {
    const root = this.#db
      .prepare(
        'SELECT id FROM plans WHERE user_id = ? AND root_id IS NULL AND created_at >= ? ORDER BY id DESC LIMIT 1',
      )
      .get(userId, this.#now() - maxAgeMs);
    if (!root) return [];
    const rootId = Number(root.id);
    return this.#db
      .prepare('SELECT id, items FROM plans WHERE id = ? OR root_id = ? ORDER BY id')
      .all(rootId, rootId)
      .map((r) => ({
        id: Number(r.id),
        plan: JSON.parse(String(r.items)) as T,
        root: Number(r.id) === rootId,
      }));
  }

  plan<T>(id: number, userId: number): T | null {
    const row = this.#db.prepare('SELECT items FROM plans WHERE id = ? AND user_id = ?').get(id, userId);
    return row ? (JSON.parse(String(row.items)) as T) : null;
  }

  planRow<T>(id: number, userId: number): PlanRow<T> | null {
    const row = this.#db
      .prepare('SELECT items, state, undo, message_id, created_at FROM plans WHERE id = ? AND user_id = ?')
      .get(id, userId);
    if (!row) return null;
    return {
      plan: JSON.parse(String(row.items)) as T,
      userId,
      state: row.state as PlanState,
      undo: row.undo as PlanRow<T>['undo'],
      messageId: row.message_id === null ? null : Number(row.message_id),
      ageMs: this.#now() - Number(row.created_at),
    };
  }

  /** The results of a round of moves, and whether «Перевести» may be pressed again. */
  savePlan(id: number, plan: unknown, state: PlanState): void {
    this.#db
      .prepare('UPDATE plans SET items = ?, state = ? WHERE id = ?')
      .run(JSON.stringify(plan), state, id);
  }

  /** One press only: false when the plan is being moved or is done. */
  startMoving(id: number, messageId: number | null): boolean {
    const { changes } = this.#db
      .prepare("UPDATE plans SET state = 'moving', message_id = ? WHERE id = ? AND state = 'new'")
      .run(messageId, id);
    return Number(changes) > 0;
  }

  /** One press only: false when the moves are being returned or are returned. */
  startUndo(id: number): boolean {
    const { changes } = this.#db
      .prepare("UPDATE plans SET undo = 'running' WHERE id = ? AND undo IS NULL AND state != 'moving'")
      .run(id);
    return Number(changes) > 0;
  }

  /** `again`: something was not returned for sure, the button works once more. */
  endUndo(id: number, again: boolean): void {
    this.#db.prepare('UPDATE plans SET undo = ? WHERE id = ?').run(again ? null : 'done', id);
  }

  /** Plans that were being moved or returned when the bot stopped. */
  interrupted(): { id: number; userId: number; moving: boolean }[] {
    return this.#db
      .prepare("SELECT id, user_id, state FROM plans WHERE state = 'moving' OR undo = 'running' ORDER BY id")
      .all()
      .map((r) => ({ id: Number(r.id), userId: Number(r.user_id), moving: r.state === 'moving' }));
  }

  /** Written before the update is sent. */
  addMove(m: {
    planId: number;
    dealId: string;
    oldStage: string;
    newStage: string;
    userId: number;
    how: Move['how'];
  }): void {
    this.#db
      .prepare(
        `INSERT INTO moves (plan_id, deal_id, old_stage, new_stage, user_id, at, how, result)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'sent')`,
      )
      .run(m.planId, m.dealId, m.oldStage, m.newStage, m.userId, this.#now(), m.how);
  }

  /** The moves of a plan, the oldest first. */
  moves(planId: number): Move[] {
    const now = this.#now();
    return this.#db
      .prepare(
        'SELECT id, deal_id, old_stage, new_stage, how, result, undo, at FROM moves WHERE plan_id = ? ORDER BY id',
      )
      .all(planId)
      .map((r) => ({
        id: Number(r.id),
        dealId: String(r.deal_id),
        oldStage: String(r.old_stage),
        newStage: String(r.new_stage),
        how: r.how as Move['how'],
        result: r.result as Move['result'],
        undo: r.undo as Move['undo'],
        ageMs: now - Number(r.at),
      }));
  }

  setMoveResult(id: number, result: Move['result']): void {
    this.#db.prepare('UPDATE moves SET result = ? WHERE id = ?').run(result, id);
  }

  setMoveUndo(id: number, undo: NonNullable<Move['undo']>): void {
    this.#db.prepare('UPDATE moves SET undo = ?, undo_at = ? WHERE id = ?').run(undo, this.#now(), id);
  }

  option(key: string): string | null {
    const row = this.#db.prepare('SELECT value FROM options WHERE key = ?').get(key);
    return row ? String(row.value) : null;
  }

  setOption(key: string, value: string): void {
    this.#db
      .prepare(
        'INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  /** `planId`: the plan that was shown together with the question. A confirmation of a change has none. */
  addQuestion(userId: number, data: unknown, planId?: number): number {
    return Number(
      this.#db
        .prepare('INSERT INTO questions (user_id, data, plan_id, created_at) VALUES (?, ?, ?, ?)')
        .run(userId, JSON.stringify(data), planId ?? null, this.#now()).lastInsertRowid,
    );
  }

  setQuestionMessage(id: number, messageId: number): void {
    this.#db.prepare('UPDATE questions SET message_id = ? WHERE id = ?').run(messageId, id);
  }

  question<T>(
    id: number,
    userId: number,
  ): {
    data: T;
    answered: boolean;
    pressed: boolean;
    planId: number | null;
    messageId: number | null;
  } | null {
    const row = this.#db
      .prepare(
        'SELECT data, answered, press, plan_id, message_id FROM questions WHERE id = ? AND user_id = ?',
      )
      .get(id, userId);
    if (!row) return null;
    const data = JSON.parse(String(row.data)) as T;
    return {
      data,
      answered: row.answered === 1,
      pressed: row.press !== null,
      planId: row.plan_id === null ? null : Number(row.plan_id),
      messageId: row.message_id === null ? null : Number(row.message_id),
    };
  }

  /** The questions shown with these plans, the oldest first. */
  questionsOf<T>(planIds: number[]): { id: number; data: T; answered: boolean; messageId: number | null }[] {
    if (planIds.length === 0) return [];
    const marks = planIds.map(() => '?').join(', ');
    return this.#db
      .prepare(`SELECT id, data, answered, message_id FROM questions WHERE plan_id IN (${marks}) ORDER BY id`)
      .all(...planIds)
      .map((r) => ({
        id: Number(r.id),
        data: JSON.parse(String(r.data)) as T,
        answered: r.answered === 1,
        messageId: r.message_id === null ? null : Number(r.message_id),
      }));
  }

  /** A text of the talk (phase 05): `who` is the user or the bot. */
  addTalk(userId: number, who: 'user' | 'bot', text: string, kind: string | null): void {
    this.#db
      .prepare('INSERT INTO talk (user_id, at, who, text, kind) VALUES (?, ?, ?, ?, ?)')
      .run(userId, this.#now(), who, text, kind);
  }

  /** The last `limit` texts of the talk of this user younger than `maxAgeMs`, the oldest first. */
  talkTurns(userId: number, maxAgeMs: number, limit: number): { who: 'user' | 'bot'; text: string }[] {
    return this.#db
      .prepare('SELECT who, text FROM talk WHERE user_id = ? AND at >= ? ORDER BY id DESC LIMIT ?')
      .all(userId, this.#now() - maxAgeMs, limit)
      .map((r) => ({ who: r.who as 'user' | 'bot', text: String(r.text) }))
      .reverse();
  }

  /** A change of the talk waits for «Да, так» or «Нет»; `questionId` is its confirmation. */
  endChange(questionId: number, confirmed: boolean): void {
    this.#db
      .prepare(
        `UPDATE journal SET data = json_set(data, '$.confirmed', json(?))
         WHERE kind = 'talk' AND json_extract(data, '$.change') = ?`,
      )
      .run(confirmed ? 'true' : 'false', questionId);
  }

  savePress(questionId: number, press: Press | null): void {
    this.#db
      .prepare('UPDATE questions SET press = ? WHERE id = ?')
      .run(press && JSON.stringify(press), questionId);
  }

  /** Buttons that were pressed but not finished before a restart. */
  unfinishedPresses(): { questionId: number; userId: number; press: Press }[] {
    return this.#db
      .prepare('SELECT id, user_id, press FROM questions WHERE press IS NOT NULL ORDER BY id')
      .all()
      .map((r) => ({
        questionId: Number(r.id),
        userId: Number(r.user_id),
        press: JSON.parse(String(r.press)) as Press,
      }));
  }

  /** Questions shown with a plan, without an answer and older than `minAgeMs`, that are not in «Ждут ОС» yet. */
  staleQuestions<T>(userId: number, minAgeMs: number): { id: number; data: T; at: number }[] {
    return this.#db
      .prepare(
        `SELECT id, data, created_at FROM questions
         WHERE user_id = ? AND plan_id IS NOT NULL AND answered = 0 AND press IS NULL AND waited = 0
           AND created_at < ? ORDER BY id`,
      )
      .all(userId, this.#now() - minAgeMs)
      .map((r) => ({ id: Number(r.id), data: JSON.parse(String(r.data)) as T, at: Number(r.created_at) }));
  }

  markWaited(id: number): void {
    this.#db.prepare('UPDATE questions SET waited = 1 WHERE id = ?').run(id);
  }

  /** Puts a person into «Ждут ОС», or renews the entry. Returns true for a new entry. */
  wait(userId: number, key: string, data: unknown, at = this.#now()): boolean {
    const old = this.#db.prepare('SELECT id FROM waiting WHERE user_id = ? AND key = ?').get(userId, key);
    if (old) {
      this.#db
        .prepare('UPDATE waiting SET at = ?, data = ? WHERE id = ?')
        .run(at, JSON.stringify(data), Number(old.id));
      return false;
    }
    this.#db
      .prepare('INSERT INTO waiting (user_id, key, at, data, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, key, at, JSON.stringify(data), this.#now());
    return true;
  }

  /** «Ждут ОС» of a user, the oldest first. */
  waiting<T>(userId: number): WaitRow<T>[] {
    return this.#db
      .prepare('SELECT id, key, at, data FROM waiting WHERE user_id = ? ORDER BY at, id')
      .all(userId)
      .map((r) => ({
        id: Number(r.id),
        key: String(r.key),
        at: Number(r.at),
        data: JSON.parse(String(r.data)) as T,
      }));
  }

  /** Returns false when the entry has left the list already. */
  stopWaiting(userId: number, id: number): boolean {
    const { changes } = this.#db.prepare('DELETE FROM waiting WHERE id = ? AND user_id = ?').run(id, userId);
    return Number(changes) > 0;
  }

  /** Drops the entries of 14 days without a word, and those older than 30 days. Returns how many. */
  expireWaiting(userId: number): number {
    const now = this.#now();
    const { changes } = this.#db
      .prepare('DELETE FROM waiting WHERE user_id = ? AND (at < ? OR created_at < ?)')
      .run(userId, now - WAIT_MS, now - KEEP_MS);
    return Number(changes);
  }

  answerQuestion(id: number): void {
    this.#db.prepare('UPDATE questions SET answered = 1 WHERE id = ?').run(id);
  }

  /** Returns how many names are new. */
  addPeople(names: string[]): number {
    const q = this.#db.prepare(
      'INSERT INTO people_seen (key, created_at) VALUES (?, ?) ON CONFLICT DO NOTHING',
    );
    let added = 0;
    for (const name of names) {
      const key = nameWords(name).join(' ');
      if (key) added += Number(q.run(key, this.#now()).changes);
    }
    return added;
  }

  peopleSeen(): string[][] {
    return this.#db
      .prepare('SELECT key FROM people_seen')
      .all()
      .map((r) => nameWords(String(r.key)));
  }

  cleanup(): void {
    const before = this.#now() - KEEP_MS;
    this.#db.prepare('DELETE FROM talk WHERE at < ?').run(before);
    this.#db.prepare('DELETE FROM waiting WHERE created_at < ?').run(before);
    for (const table of ['messages', 'plans', 'questions']) {
      this.#db.prepare(`DELETE FROM ${table} WHERE created_at < ?`).run(before);
    }
    this.#db.prepare("DELETE FROM rules WHERE state = 'draft' AND created_at < ?").run(before);
    this.#db.prepare('DELETE FROM journal WHERE at < ?').run(this.#now() - KEEP_JOURNAL_MS);
    this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
}

const SELECT_MESSAGE = `SELECT id, user_id AS userId, sent_at AS sentAt, text,
  file_id AS fileId, file_name AS fileName, attempts, status_id AS statusId, lesson, typed FROM messages`;
