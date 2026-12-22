// The flow: message → LLM → actions → deals → plan and questions (SPEC §1, §2, §7).
import {
  type Action,
  actionKey,
  type Event,
  type ExtraOffices,
  MAX_RULE_TEXT,
  MAX_RULES,
  OFFICE_FILTERS,
  type OfficeFilter,
  type OfficesOf,
  officeMatches,
  STAGES,
  type Target,
  toAction,
  type UserRule,
} from './actions.ts';
import { BitrixError } from './batch.ts';
import type { Bitrix, Deal } from './bitrix.ts';
import {
  type AskLlm,
  extract,
  LlmDown,
  type PersonRecord,
  type RuleDraft,
  TALK_CAN,
  type Talk,
  type TalkAnswer,
  type WriteRule,
} from './llm.ts';
import { errorFields, type Log } from './log.ts';
import {
  cannotLearn,
  cannotTalk,
  cardLine,
  cardReason,
  changeLine,
  cut,
  dealLabel,
  dealLine,
  esc,
  excerpt,
  helpText,
  isMoved,
  isPhraseKey,
  isToDo,
  MAX_WAIT_LINES,
  type Mode,
  modeLine,
  moveButton,
  movedAlready,
  moving,
  type NoDeal,
  noDealOf,
  type OwnerKind,
  officeOffer,
  officeSaved,
  officesText,
  ownerNotice,
  ownLines,
  type PhraseKey,
  type Plan,
  type PlanItem,
  phrase,
  phraseHtml,
  portalDiffers,
  previewing,
  previewLine,
  renderBuiltIn,
  renderDraft,
  renderPlan,
  renderQuestion,
  renderResult,
  renderRule,
  renderSaved,
  renderSetting,
  renderUndo,
  renderWaiting,
  returning,
  ruleLine,
  type StageName,
  safeQuote,
  searching,
  settingLine,
  shortOffice,
  stageButtons,
  TEXT,
  teachOfferFor,
  tooManyForAuto,
  unclearLesson,
  undoQuestion,
  type Wording,
  wantLine,
  wordingLine,
  wordingProblem,
  wordSaved,
} from './messages.ts';
import { fullMatch, nameWords } from './names.ts';
import { report, reportDays } from './report.ts';
import { type Outcome, resolve, type Task } from './resolve.ts';
import { Status } from './status.ts';
import type { Move, Press, Setting, Store, StoredMessage, StoredRule, WaitRow } from './store.ts';
import { MAX_FILE_BYTES, readTable, type Source, TABLE_TITLE, textSource, UnreadableFile } from './table.ts';
import {
  claimIn,
  cutReply,
  namedOffices,
  phrasesSection,
  planSection,
  rulesSection,
  samePerson,
  TALK_PLAN_MS,
  TALK_TURNS,
  TALK_TURNS_MS,
  type TalkPerson,
  talkPeople,
  talkRequest,
  type WaitData,
  waitingPeople,
} from './talk.ts';
import { type Button, type Telegram, TelegramError, type TgMessage, type TgUpdate } from './telegram.ts';
import { wordSet } from './text.ts';

const LONG_TEXT = 4000;
const JOIN_SECONDS = 5;
const MAX_ATTEMPTS = 2;
const EDIT_GAP_MS = 2000;
const MAX_DEAL_BUTTONS = 10;
const MAX_OTHER_DEALS = 3;
/** A new rule is tried on this many last messages (SPEC §9). */
const PREVIEW_MESSAGES = 15;
const DAY_MS = 24 * 3600 * 1000;
/** A plan is executed and a move is returned within this time (SPEC §8). */
const PLAN_MS = DAY_MS;
/** The auto mode moves at most this many deals of one message at once. */
const MAX_AUTO = 30;
/** A text that starts so is a lesson, not a work message. «Правилов Иван» is a person. */
const LESSON = /^\s*(запомни|правило|подсказка)(?![a-zа-яё])\s*:?\s*/i;

export interface BotOptions {
  allowedUsers: Set<number>;
  store: Store;
  telegram: Telegram;
  bitrix: Bitrix;
  askLlm: AskLlm;
  writeRule: WriteRule;
  talk: Talk;
  log: Log;
  /** the owner's switch `MOVES_ENABLED`; without it the bot only shows the plan */
  movesEnabled?: boolean;
  /** `OWNER_USER_ID`: the owner gets a message at once when another user hits a limit of the bot */
  ownerId?: number;
  /** how long to wait for the second half of a long text */
  joinMs?: number;
  /** at most one edit of a status message in this time */
  editGapMs?: number;
  /** after a work longer than this the answer comes as a new message, with a notification */
  notifyAfterMs?: number;
}

/** What a button does: continue with this task, or nothing for «Пропустить». */
interface Option {
  label: string;
  next: Task | null;
  /** for the journal; a deal is counted without its label, «Пропустить» has no kind */
  kind?: 'stage' | 'deal' | 'force' | 'card';
  /** the deal is in this office, outside the offices of the case: the bot offers to remember it (SPEC §5) */
  office?: OfficeFilter;
  /** the answer about a word in the «Фамилия» field of a card becomes a setting (SPEC §6) */
  word?: { word: string; value: 'use' | 'skip' };
}
interface Question {
  html: string;
  block: string;
  options: Option[];
  /** after a stage is chosen here, the bot offers to make it a rule */
  teach?: boolean;
  /** for the journal: whom the question is about, why it is asked, where the deal would go */
  fio?: string;
  why?: string;
  target?: Target;
  rule?: number;
}

interface Message {
  html: string;
  buttons?: Button[][];
}

/** One change of the last plan, checked by code. */
interface Change {
  person: TalkPerson;
  /** the new stage; null: the person has no stage yet, so the stage question is asked again with the name */
  stage: Target | 'out' | null;
  /** how the person is written in CRM, by the user (fix round 05b); the search goes by it */
  name?: string;
  /** the user named the stage himself: then «Всегда так» is offered */
  named?: boolean;
}

/** «Понял так:» waits for «Да, так» (phase 05). Kept as a question, so that it is answered once. */
interface ChangeData {
  change: Change[];
  /** the text of the message, escaped */
  html: string;
  /** the plan of the message the people come from */
  root: number;
  /** a new text of a phrase (fix round 05b); then `change` is empty */
  wording?: { key: PhraseKey; text: string };
}

/** What «Перевести» compares: the deal must be as the plan keeps it (SPEC §8). */
const sameDeal = (a: Deal, b: Deal): boolean =>
  a.stage === b.stage &&
  a.office === b.office &&
  a.date === b.date &&
  a.applicants.join('\n') === b.applicants.join('\n');

/** The counts of a plan, for the journal. */
interface PlanCounts {
  people: number;
  items: number;
  questions: number;
}

/** The offices the user added to built-in cases. */
const extraOffices = (settings: Setting[]): ExtraOffices => {
  const extra: ExtraOffices = {};
  for (const s of settings.filter((s) => s.kind === 'office')) {
    const event = s.key as Event;
    extra[event] = [...(extra[event] ?? []), s.value as OfficeFilter];
  }
  return extra;
};

const planCounts = (plan: Plan): PlanCounts => ({
  people: plan.items.length + plan.unchanged.length + plan.questions,
  items: plan.items.length,
  questions: plan.questions,
});

/** One person of a message with everything that was said about them. */
export interface PersonActions {
  fio: string;
  phones: string[];
  /** the offices named in the message about this person */
  offices?: OfficeFilter[];
  blocks: string[];
  action: Action;
}

/** Joins the records of one person. Different results for one person turn into a question. */
export function groupByPerson(
  records: PersonRecord[],
  rules: UserRule[] = [],
  extra: ExtraOffices = {},
): PersonActions[] {
  const groups: { words: string[][]; records: { record: PersonRecord; index: number }[] }[] = [];
  records
    .map((record, index) => ({ record, index, words: nameWords(record.fio) }))
    // Full names first, so that «Петренко Олег» joins «Петренко Олег Игоревич» and not the other way.
    .sort((a, b) => b.words.length - a.words.length)
    .forEach(({ record, index, words }) => {
      const key = words.join(' ');
      const same = groups.filter((g) => g.words.every((w) => w.join(' ') === key || fullMatch(w, words)));
      // Fits two different people: leave it alone, the search in CRM will ask.
      const group = same.length === 1 ? same[0] : undefined;
      if (group) {
        group.words.push(words);
        group.records.push({ record, index });
      } else groups.push({ words: [words], records: [{ record, index }] });
    });
  return groups
    .map((g) => ({ first: Math.min(...g.records.map((r) => r.index)), list: g.records.map((r) => r.record) }))
    .sort((a, b) => a.first - b.first)
    .map(({ list }) => {
      const actions = list.map((r) => toAction(r, rules, extra));
      const [action = { do: 'ask', why: '', offices: [] } as Action] = actions;
      const differ = new Set(actions.map(actionKey)).size > 1;
      return {
        fio: list[0]?.fio ?? '',
        phones: [...new Set(list.flatMap((r) => r.phones))],
        offices: [...new Set(list.flatMap((r) => r.offices))],
        blocks: [...new Set(list.map((r) => r.block))],
        action: differ
          ? { do: 'ask', why: TEXT.conflict, offices: [...new Set(list.flatMap((r) => r.offices))] }
          : action,
      };
    });
}

/** What the code would do with one text, before Bitrix24: for `pnpm eval` and for trying a new rule. */
export async function readPeople(
  source: Source,
  ask: AskLlm,
  log: Log,
  rules: UserRule[] = [],
  extra: ExtraOffices = {},
): Promise<PersonActions[]> {
  const { records, lostRows, invented } = await extract(source, ask, log, rules);
  const question = (fio: string): PersonActions => ({
    fio,
    phones: [],
    blocks: [],
    action: { do: 'ask', why: '', offices: [] },
  });
  const people = [...groupByPerson(records, rules, extra), ...lostRows.map((r) => question(r.fio))];
  if (invented > 0 && lostRows.length === 0) people.push(question(''));
  return people;
}

/** The people whose action differs between two readings of one text. */
function changes(before: PersonActions[], after: PersonActions[]): string[] {
  const key = (p: PersonActions) => nameWords(p.fio).join(' ');
  const rest = [...before];
  const lines: string[] = [];
  for (const a of after) {
    const i = rest.findIndex((b) => key(b) === key(a));
    const b = i >= 0 ? rest.splice(i, 1)[0] : undefined;
    if (!b || actionKey(b.action) !== actionKey(a.action))
      lines.push(previewLine(a.fio, b?.action, a.action));
  }
  for (const b of rest) lines.push(previewLine(b.fio, b.action, undefined));
  return lines;
}

/** What may be saved from the answer of the rule writer; null when it is not a clear rule. */
function checkDraft(draft: RuleDraft, chosen: Target | undefined): Omit<UserRule, 'id'> | null {
  // One line: the text of a rule must not look like several rules in the request.
  const when = draft.when.replace(/\s+/g, ' ').trim();
  if (!when) return null;
  if (draft.kind === 'hint' && chosen === undefined) return { kind: 'hint', when, action: null, offices: [] };
  if (draft.kind !== 'rule') return null;
  // After an answer the stage is the one the user pressed, whatever the model says.
  const action = chosen ?? draft.action;
  if (action === null) return null;
  const moves = action !== 'ask' && action !== 'nothing';
  return { kind: 'rule', when, action, offices: moves && chosen === undefined ? draft.offices : [] };
}

/**
 * A rule made by «Всегда так» is written from the block of a real person, kept without a time limit
 * and sent in every request: it must not carry a word of the name of that person.
 */
function namesPerson(when: string, fio: string): boolean {
  const words = wordSet(when);
  return nameWords(fio).some((name) => [name, ...name.split(/[\s-]+/)].some((part) => words.has(part)));
}

function ruleMessage(rule: StoredRule, asking = false): { html: string; buttons?: Button[][] } {
  if (rule.state !== 'on' && rule.state !== 'off') return { html: renderRule(rule, 'deleted') };
  const html = renderRule(rule, rule.state);
  const button = (text: string, verb: string): Button => ({ text, callback_data: `r:${verb}:${rule.id}` });
  if (asking) {
    return {
      html: `${html}\n\n${TEXT.removeAsk}`,
      buttons: [[button(TEXT.removeYes, 'kill'), button(TEXT.removeNo, 'keep')]],
    };
  }
  const toggle = rule.state === 'on' ? button(TEXT.switchOff, 'off') : button(TEXT.switchOn, 'on');
  return { html, buttons: [[toggle, button(TEXT.remove, 'del')]] };
}

function settingMessage(setting: Setting, asking = false): { html: string; buttons?: Button[][] } {
  const html = renderSetting(setting);
  if (setting.state !== 'on') return { html };
  const button = (text: string, verb: string): Button => ({ text, callback_data: `s:${verb}:${setting.id}` });
  return asking
    ? {
        html: `${html}\n\n${TEXT.removeAsk}`,
        buttons: [[button(TEXT.removeYes, 'kill'), button(TEXT.removeNo, 'keep')]],
      }
    : { html, buttons: [[button(TEXT.remove, 'del')]] };
}

interface UserState {
  chain: Promise<void>;
  /** messages and buttons that are not finished */
  busy: number;
  /** a long text that may be continued by the next message */
  waiting?: { messages: StoredMessage[]; status: Status };
  timer?: NodeJS.Timeout;
  /** `/rule` was sent: the next text is a lesson */
  lessonNext?: boolean;
  /** `/problem` or «Что-то не так» under a plan: the next typed text is a problem for the owner */
  problemNext?: { plan?: PlanCounts };
}

export class Bot {
  readonly #o: BotOptions;
  readonly #users = new Map<number, UserState>();
  /** `first_name` of the users as Telegram gave it last, for the messages to the owner */
  readonly #names = new Map<number, string>();
  /** the messages to the owner: apart from the queues, so the user never waits for them */
  #notices: Promise<void> = Promise.resolve();

  constructor(options: BotOptions) {
    this.#o = options;
  }

  /** Stores the update and returns at once; the work goes on in the queue of the user. */
  handle(update: TgUpdate): void {
    const { allowedUsers, store, log } = this.#o;
    const callback = update.callback_query;
    if (callback) {
      const message = callback.message;
      if (!allowedUsers.has(callback.from.id) || message?.chat.type !== 'private') return;
      if (callback.from.first_name) this.#names.set(callback.from.id, callback.from.first_name);
      this.#flush(callback.from.id);
      this.#press(callback.from.id, callback.id, message.message_id, callback.data ?? '');
      return;
    }
    const m = update.message;
    if (!m?.from || m.chat.type !== 'private' || !allowedUsers.has(m.from.id)) return;
    const userId = m.from.id;
    if (m.from.first_name) this.#names.set(userId, m.from.first_name);
    const user = this.#user(userId);
    if (m.text?.startsWith('/')) {
      const [, command, arg] = m.text.match(/^\/(\w+)(?:\s+(\S+))?/) ?? [];
      user.lessonNext = command === 'rule';
      user.problemNext = command === 'problem' ? {} : undefined;
      if (command === 'rule') this.#say(userId, TEXT.ruleHowTo);
      else if (command === 'rules') this.#showRules(userId);
      else if (command === 'problem') this.#say(userId, TEXT.problemHowTo);
      else if (command === 'report') this.#report(userId, reportDays(arg));
      else if (command === 'wait') this.#showWaiting(userId);
      else if (command === 'mode' && this.#o.movesEnabled) this.#showMode(userId);
      else this.#say(userId, helpText(this.#mode()));
      return;
    }
    // The user writes lessons himself and forwards work messages: a forwarded one is never a lesson.
    const own = m.text !== undefined && m.forward_origin === undefined && m.forward_date === undefined;
    const problem = user.problemNext;
    user.problemNext = undefined;
    if (own && problem) {
      user.lessonNext = false;
      // Stored with the mark of a lesson: it is not a work message, the LLM never reads it.
      const stored = store.addMessage({
        userId,
        telegramId: m.message_id,
        sentAt: m.date,
        text: m.text,
        lesson: true,
      });
      if (!stored) return;
      store.finish([stored.id]);
      log('problem', { user: userId, message: stored.id, plan: problem.plan !== undefined });
      store.addJournal(userId, 'problem', {
        text: cut(m.text ?? ''),
        ...(problem.plan && { plan: problem.plan }),
      });
      this.#say(userId, TEXT.problemSaved);
      this.#tellOwner(userId, 'problem', m.text ?? '');
      return;
    }
    const keyword = own && LESSON.test(m.text ?? '');
    const lesson = own && (keyword || user.lessonNext === true);
    user.lessonNext = false;
    if (keyword && !m.text?.replace(LESSON, '').trim()) {
      user.lessonNext = true;
      this.#say(userId, TEXT.ruleHowTo);
      return;
    }
    const stored = this.#store(userId, m, store, lesson, own);
    if (stored === 'unreadable') {
      log('unreadable', { user: userId });
      this.#say(userId, TEXT.badFile);
    } else if (stored) {
      const { id, fileId, text } = stored;
      log('received', { message: id, file: fileId !== null, length: text?.length, lesson });
      if (stored.lesson) {
        this.#flush(userId);
        this.#lesson(stored);
        return;
      }
      if (stored.fileId && m.caption?.trim()) {
        this.#flush(userId);
        this.#say(userId, TEXT.captionIgnored);
      }
      this.#accept(stored);
    }
  }

  #store(
    userId: number,
    m: TgMessage,
    store: Store,
    lesson: boolean,
    typed: boolean,
  ): StoredMessage | null | 'unreadable' {
    const base = { userId, telegramId: m.message_id, sentAt: m.date };
    if (m.text) return store.addMessage({ ...base, text: m.text, lesson, typed });
    const d = m.document;
    const name = d?.file_name ?? '';
    if (!d || !/\.(xlsx|csv)$/i.test(name) || (d.file_size ?? 0) > MAX_FILE_BYTES) return 'unreadable';
    return store.addMessage({ ...base, fileId: d.file_id, fileName: name });
  }

  /** Goes on with the messages that were not finished before a restart. */
  resume(): void {
    const { store } = this.#o;
    // First of all: what is true about the deals of a plan that was being moved. No update is sent.
    for (const { id, userId, moving } of store.interrupted()) {
      const status = this.#status(
        userId,
        moving ? (store.planRow(id, userId)?.messageId ?? null) : null,
        () => {},
      );
      this.#enqueueWork(userId, () =>
        moving ? this.#move(userId, id, status, false) : this.#undo(userId, id, status, false),
      );
    }
    for (const m of store.unfinished()) {
      if (m.attempts < MAX_ATTEMPTS) {
        if (m.lesson) this.#lesson(m);
        else this.#accept(m);
      } else {
        const status = this.#messageStatus(m);
        this.#enqueue(m.userId, async () => {
          await status.finish(TEXT.failed);
          store.finish([m.id]);
        });
      }
    }
    for (const { questionId, userId, press } of store.unfinishedPresses()) {
      const status = this.#pressStatus(userId, questionId, press);
      if (press.attempts < MAX_ATTEMPTS) this.#search(userId, questionId, press, status);
      else
        this.#enqueue(userId, async () => {
          await status.finish(TEXT.answerFailed);
          store.savePress(questionId, null);
        });
    }
  }

  /** Resolves when all queues are empty. */
  async idle(): Promise<void> {
    for (const id of this.#users.keys()) this.#flush(id);
    await Promise.all([...this.#users.values()].map((u) => u.chain));
    await this.#notices;
  }

  #user(id: number): UserState {
    let user = this.#users.get(id);
    if (!user) {
      user = { chain: Promise.resolve(), busy: 0 };
      this.#users.set(id, user);
    }
    return user;
  }

  #enqueue(userId: number, job: () => Promise<void>): void {
    const user = this.#user(userId);
    user.chain = user.chain.then(job).catch((e) => {
      this.#o.log('job_error', { user: userId, ...errorFields(e) });
      try {
        this.#failure(userId, e, 'other');
      } catch {
        // The journal is in the same database that may have failed: the queue must go on.
      }
    });
  }

  /** The journal of the owner: who failed and during what. */
  #failure(userId: number, error: unknown, during: 'message' | 'answer' | 'lesson' | 'move' | 'other'): void {
    if (error instanceof UnreadableFile) return; // the file of the user, not a failure
    const where =
      error instanceof LlmDown
        ? 'llm'
        : error instanceof BitrixError
          ? 'bitrix'
          : error instanceof TelegramError
            ? 'telegram'
            : 'bot';
    this.#o.store.addJournal(userId, 'failure', { where, during });
  }

  /** Tells the owner at once what another user could not do. A refusal of Telegram is logged, not retried. */
  #tellOwner(userId: number, kind: OwnerKind, text: string, answer?: string): void {
    const { ownerId, telegram, log } = this.#o;
    if (ownerId === undefined || ownerId === userId) return;
    const name = this.#names.get(userId) ?? `Пользователь ${userId}`;
    const html = ownerNotice(name, kind, text, answer);
    this.#notices = this.#notices.then(async () => {
      try {
        await telegram.send(ownerId, html);
      } catch (error) {
        log('owner_error', { kind, ...errorFields(error) });
      }
    });
  }

  #say(userId: number, html: string): void {
    this.#enqueue(userId, async () => {
      await this.#o.telegram.send(userId, html);
    });
  }

  /** A job with a status message: the next ones see that they are in the queue. */
  #enqueueWork(userId: number, job: () => Promise<void>): void {
    const user = this.#user(userId);
    user.busy++;
    this.#enqueue(userId, () =>
      job().finally(() => {
        user.busy--;
      }),
    );
  }

  #status(userId: number, id: number | null, onSent: (id: number) => void): Status {
    const { telegram, log, editGapMs: gapMs = EDIT_GAP_MS, notifyAfterMs } = this.#o;
    return new Status({ telegram, chat: userId, log, gapMs, notifyAfterMs, id, onSent });
  }

  #messageStatus(m: StoredMessage): Status {
    return this.#status(m.userId, m.statusId, (id) => this.#o.store.setStatus(m.id, id));
  }

  #pressStatus(userId: number, questionId: number, press: Press): Status {
    return this.#status(userId, press.statusId, (id) => {
      press.statusId = id;
      this.#o.store.savePress(questionId, press);
    });
  }

  /** Telegram splits a long text: hold it for a moment and join it with the next one. */
  #accept(m: StoredMessage): void {
    const user = this.#user(m.userId);
    const last = user.waiting?.messages.at(-1);
    if (user.waiting && last && m.text !== null && m.sentAt - last.sentAt <= JOIN_SECONDS) {
      user.waiting.messages.push(m);
    } else {
      this.#flush(m.userId);
      const status = this.#messageStatus(m);
      status.show(user.busy > 0 ? TEXT.queued : reading(m));
      user.waiting = { messages: [m], status };
    }
    clearTimeout(user.timer);
    if ((m.text?.length ?? 0) < LONG_TEXT) this.#flush(m.userId);
    else user.timer = setTimeout(() => this.#flush(m.userId), this.#o.joinMs ?? (JOIN_SECONDS + 1) * 1000);
  }

  #flush(userId: number): void {
    const user = this.#user(userId);
    clearTimeout(user.timer);
    if (!user.waiting) return;
    const { messages, status } = user.waiting;
    user.waiting = undefined;
    this.#enqueueWork(userId, () => this.#process(userId, messages, status));
  }

  async #process(userId: number, messages: StoredMessage[], status: Status): Promise<void> {
    const { store, telegram, log } = this.#o;
    const ids = messages.map((m) => m.id);
    const started = Date.now();
    store.startAttempt(ids);
    const [file] = messages;
    if (file) status.show(reading(file));
    try {
      // A typed text goes to the talk first (phase 05); a work message goes on to reading as before.
      const typedText = !file?.fileId && messages.every((m) => m.typed === 1) ? joined(messages) : null;
      if (typedText !== null && (await this.#talk(userId, typedText, ids, status))) {
        log('processed', { message: ids[0], parts: ids.length, ms: Date.now() - started, talk: true });
        store.finish(ids);
        return;
      }
      const sources = file?.fileId
        ? await readTable(file.fileName ?? '', await telegram.download(file.fileId))
        : // Telegram cuts the spaces at the split, so an empty line there cannot be seen. Suppose there was one:
          // a wrongly divided block gives an extra question, a wrongly joined one gives a wrong move.
          [textSource(joined(messages))];
      // Kept to try a new rule on it later. A joined text is kept once.
      ids.forEach((id, i) => {
        store.setSources(id, i === 0 ? sources : []);
      });
      // A forwarded message or a table without people keeps the short answer.
      const typed = file?.typed ? joined(messages) : null;
      const counts = await this.#plan(userId, sources, status, typed);
      const ms = Date.now() - started;
      if (counts) store.addJournal(userId, 'message', { ...counts, table: Boolean(file?.fileId), ms });
      log('processed', { message: ids[0], parts: ids.length, ms });
    } catch (error) {
      log('process_error', { message: ids[0], ...errorFields(error) });
      this.#failure(userId, error, 'message');
      await status.finish(failureText(error, TEXT.failed));
    }
    store.finish(ids);
  }

  /** Returns what goes to the journal about the message; null when there was nothing to plan. */
  async #plan(
    userId: number,
    sources: Source[],
    status: Status,
    typed: string | null,
  ): Promise<Record<string, number> | null> {
    const { store, bitrix, askLlm, log } = this.#o;
    const portal = await bitrix.portal();
    if (portal.differs.length > 0) {
      store.addJournal(userId, 'failure', { where: 'bitrix', during: 'message' });
      await status.finish(esc(portalDiffers(portal.differs)));
      return null;
    }
    const stageName: StageName = (id) => portal.stages.get(id) ?? id;

    const rules = store.activeRules();
    const extra = extraOffices(store.settings());
    const people: PersonActions[] = [];
    const questions: Question[] = [];
    const records: PersonRecord[] = [];
    for (const source of sources) {
      const part = await extract(source, askLlm, log, rules);
      records.push(...part.records);
      for (const row of part.lostRows) {
        people.push({
          fio: row.fio,
          phones: [],
          blocks: [row.line],
          action: { do: 'ask', why: TEXT.lostRow, offices: [] },
        });
      }
      // In a table the row itself becomes a question. In a text nobody knows which block it was.
      if (part.invented > 0 && part.lostRows.length === 0) {
        questions.push({
          html: renderQuestion('Кто это?', excerpt(source.text, ''), [TEXT.invented]),
          block: '',
          why: TEXT.invented,
          options: [{ label: TEXT.skip, next: null }],
        });
      }
    }
    people.unshift(...groupByPerson(records, rules, extra));
    if (people.length === 0 && questions.length === 0) {
      // The user wrote something that is not about people: say what the bot can do and tell the owner.
      if (typed !== null) {
        store.addJournal(userId, 'not_understood', { text: cut(typed) });
        this.#tellOwner(userId, 'not_understood', typed);
      }
      await status.finish(typed === null ? TEXT.nobody : TEXT.nobodyTyped);
      return null;
    }
    const message = people.map((p) => p.fio);
    store.addPeople(message);
    const isTable = sources.some((s) => s.text.startsWith(TABLE_TITLE));

    const plan: Plan = { items: [], unchanged: [], questions: 0, message };
    const tasks: { task: Task; block: string }[] = [];
    for (const p of people) {
      // What the user sees in a question and what the rule writer gets after «Всегда так».
      const others = message.filter((fio) => fio !== p.fio);
      const block = p.blocks
        .slice(0, 3)
        // A table row is already the row of one person, a cell per line.
        .map((b) => excerpt(isTable ? b : ownLines(b, p.fio, others), p.fio))
        .join('\n\n');
      const said = { phones: p.phones, offices: p.offices ?? [], block };
      if (p.action.do === 'nothing') plan.unchanged.push({ fio: p.fio, note: p.action.note, said });
      else if (p.action.do === 'ask') {
        const person = { fio: p.fio, phones: p.phones, offices: p.action.offices, message };
        const question = stageQuestion(person, block, p.action.why, p.action.teach, this.#wording());
        if (p.action.rule !== undefined) question.rule = p.action.rule;
        questions.push(question);
      } else {
        const { target, offices, rule, officesOf } = p.action;
        const task: Task = { fio: p.fio, phones: p.phones, target, offices, message };
        if (rule !== undefined) task.rule = rule;
        if (officesOf) task.officesOf = officesOf;
        tasks.push({ task, block });
      }
    }
    const progress = (done: number) => status.show(searching(people.length, done, tasks.length));
    await this.#resolveAll(tasks, plan, questions, stageName, progress);
    await this.#show(userId, plan, questions, stageName, status);
    const notFound = plan.unchanged.filter((u) => u.is === 'missing').length;
    return {
      people: people.length,
      items: plan.items.length,
      unchanged: plan.unchanged.length - notFound,
      questions: questions.length,
      notFound,
    };
  }

  /** Finds the deals and sorts the people into the plan, «Без изменений» and questions. */
  async #resolveAll(
    tasks: { task: Task; block: string }[],
    plan: Plan,
    questions: Question[],
    stageName: StageName,
    progress: (done: number) => void,
  ): Promise<void> {
    const { bitrix, store } = this.#o;
    const seen = store.peopleSeen();
    const w = this.#wording();
    // The answers the user asked to remember, and the one given for this task only.
    const settings = store.settings();
    const words = (value: string, own: string[] = []): string[] => [
      ...settings.filter((s) => s.kind === 'word' && s.value === value).map((s) => s.key),
      ...own,
    ];
    const withCards = (task: Task): Task => ({
      ...task,
      cards: { use: words('use', task.cards?.use), skip: words('skip', task.cards?.skip) },
    });
    let done = 0;
    if (tasks.length > 0) progress(done);
    const outcomes = await bitrix.job((crm) =>
      Promise.all(
        tasks.map(async ({ task, block }) => {
          const outcome = await resolve(withCards(task), crm, seen);
          progress(++done);
          return { task, block, outcome };
        }),
      ),
    );
    const targetsOf = new Map<string, Set<Target>>();
    for (const { task, outcome } of outcomes) {
      if (outcome.is !== 'move') continue;
      const targets = targetsOf.get(outcome.deal.id) ?? new Set();
      targetsOf.set(outcome.deal.id, targets.add(task.target));
    }
    // Deals in the plan whose person is only an applicant: the name of the main contact in CRM.
    const mainOf = new Map<string, string>();
    const inPlan = (main: string): string => `соискатель в сделке: ${main}, она уже в плане`;
    for (const { task, block, outcome } of outcomes) {
      const { fio, target, offices } = task;
      // What the talk needs to search again with another stage (phase 05).
      const said = { phones: task.phones, offices: namedOffices(task), block };
      const unchanged = (entry: Plan['unchanged'][number]): void => {
        plan.unchanged.push({ ...entry, said, target });
      };
      if (outcome.is === 'move') {
        const { deal, notes, main } = outcome;
        const first = plan.items.findIndex((i) => i.deal.id === deal.id);
        const item: PlanItem = {
          fio,
          target,
          deal,
          notes,
          ...(task.rule !== undefined && { rule: task.rule }),
          said,
        };
        const firstMain = mainOf.get(deal.id);
        if ((targetsOf.get(deal.id)?.size ?? 0) > 1) {
          questions.push(stageQuestion(task, block, TEXT.sameDeal, false, w));
        } else if (first < 0) {
          plan.items.push(item);
          if (main !== undefined) mainOf.set(deal.id, main);
        } else if (main !== undefined) unchanged({ fio, note: inPlan(main) });
        else if (firstMain !== undefined) {
          // The main person came after an applicant: the deal is moved in the name of the main person.
          const applicant = plan.items[first];
          plan.items[first] = item;
          mainOf.delete(deal.id);
          if (applicant) {
            plan.unchanged.push({
              fio: applicant.fio,
              note: inPlan(firstMain),
              ...(applicant.said && { said: applicant.said }),
            });
          }
        } else
          unchanged({ fio, note: `та же сделка, что у ${plan.items[first]?.fio ?? ''}, она уже в плане` });
      } else if (outcome.is === 'already') {
        const { deal } = outcome;
        const already = phrase(w, 'already', { stage: stageName(target) });
        unchanged({
          fio,
          note: officeMatches(deal.office, offices) ? already : `${shortOffice(deal.office)}, ${already}`,
          ...(outcome.person && { crmName: outcome.person }),
        });
      } else if (outcome.is === 'missing') unchanged({ fio, note: phrase(w, 'not_found'), is: 'missing' });
      else if (outcome.is === 'noDeal') {
        const deals = outcome.deals.slice(0, MAX_OTHER_DEALS);
        unchanged({
          fio,
          note: phrase(w, deals.length > 0 ? 'other_stages' : 'no_deal'),
          is: deals.length > 0 ? 'otherStages' : 'noDeal',
          deals,
          ...(outcome.person && { crmName: outcome.person }),
        });
      } else if (outcome.is === 'changed') unchanged({ fio, note: TEXT.changed });
      else if (outcome.is === 'tooMany') {
        unchanged({ fio, note: TEXT.tooMany });
      } else if (outcome.is === 'askDeal') {
        questions.push(dealQuestion(task, block, outcome, stageName, w));
      } else if (outcome.is === 'askCard') {
        questions.push(cardQuestion(task, block, outcome.word, outcome.person, w));
      } else if (outcome.is === 'askShared') {
        questions.push(sharedQuestion(task, block, outcome.deal, outcome.main, stageName, w));
      } else questions.push(applicantQuestion(task, block, outcome.deal, outcome.applicants, stageName, w));
    }
  }

  /** The phrases the user has worded himself (fix round 05b). */
  #wording(): Wording {
    const w: Wording = {};
    for (const s of this.#o.store.settings()) if (s.kind === 'text' && isPhraseKey(s.key)) w[s.key] = s.value;
    return w;
  }

  /** The mode of the moves: the owner's switch, then the choice of the users (one for all of them). */
  #mode(): Mode {
    if (!this.#o.movesEnabled) return 'off';
    return this.#o.store.option('mode') === 'auto' ? 'auto' : 'button';
  }

  /** The plan as it is now: a plan or, after a move, its result. The buttons are under the last message. */
  #planMessages(planId: number, plan: Plan, stageName: StageName, note?: string, head?: string): Message[] {
    const mode = this.#mode();
    const footer = modeLine(mode);
    const w = this.#wording();
    const htmls = plan.items.some((i) => i.result)
      ? renderResult(plan, stageName, footer, w)
      : renderPlan(plan, stageName, footer, head, w);
    const messages: Message[] = htmls.map((html) => ({ html }));
    const last = messages.at(-1);
    if (!last) return messages;
    if (note) last.html += `\n\n${esc(note)}`;
    const todo = plan.items.filter(isToDo);
    const again = todo.some((i) => i.result);
    const move: Button[] =
      mode !== 'off' && todo.length > 0
        ? [{ text: moveButton(todo.length, again), callback_data: `m:${planId}` }]
        : [];
    const rest: Button[] = [
      ...(mode !== 'off' && plan.items.some(isMoved)
        ? [{ text: TEXT.undo, callback_data: `u:${planId}` }]
        : []),
      { text: TEXT.wrong, callback_data: `p:${planId}` },
    ];
    // Three buttons do not fit in one row of a phone.
    last.buttons = move.length > 0 && rest.length > 1 ? [move, rest] : [[...move, ...rest]];
    return messages;
  }

  /** The status message becomes the first one. Returns the Telegram ids of the messages. */
  async #deliver(userId: number, status: Status, messages: Message[]): Promise<number[]> {
    const [first, ...rest] = messages;
    const ids = first ? [await status.finish(first.html, first.buttons)] : [];
    for (const { html, buttons } of rest) ids.push(await this.#o.telegram.send(userId, html, buttons));
    return ids;
  }

  async #show(
    userId: number,
    plan: Plan,
    questions: Question[],
    stageName: StageName,
    status: Status,
    afterAnswer = false,
    /** what the bot has just remembered, a line under the result */
    note?: string,
    /** nothing is moved without the button, whatever the mode */
    hold = false,
    /** the plan of the message this one came from (phase 05); 0 when it is not known */
    root?: number,
  ): Promise<void> {
    const { store, log } = this.#o;
    plan.questions = questions.length;
    this.#updateWaiting(userId, plan);
    // «Ждут ОС» under the plan of a message, without the people of this message (fix round 05b).
    if (root === undefined) {
      const others = this.#waitingRows(userId).filter(
        (r) => !(plan.message ?? []).some((fio) => samePerson(fio, r.data.fio)),
      );
      if (others.length > 0) {
        const lines = others
          .slice(0, MAX_WAIT_LINES)
          .map((r) => ({ fio: r.data.fio, at: r.at, reason: r.data.reason }));
        plan.waiting = { lines, total: others.length };
      }
    }
    const planId = store.addPlan(userId, plan, root);
    log('plan', { items: plan.items.length, unchanged: plan.unchanged.length, questions: questions.length });
    const messages: Message[] = [];
    // An answer may lead only to another question: then there is nothing to plan yet.
    if (!afterAnswer || plan.items.length + plan.unchanged.length > 0) {
      let head: string | undefined;
      let trouble: string | undefined;
      if (this.#mode() === 'auto' && !hold) {
        // Fully sure: nothing the user should look at first (SPEC §8).
        const sure = plan.items.filter((i) => i.notes.length === 0);
        if (sure.length > MAX_AUTO) head = tooManyForAuto(sure.length);
        else if (sure.length > 0 && store.startMoving(planId, null)) {
          status.show(moving(sure.length));
          trouble = await this.#round(userId, planId, plan, sure, 'auto');
        }
      }
      const notes = [note, trouble].filter(Boolean).join('\n');
      messages.push(...this.#planMessages(planId, plan, stageName, notes, head));
    }
    // The talk edits the plan messages when a person is left out (phase 05).
    const planParts = messages.length;
    if (planParts === 0 && note) messages.push({ html: esc(note) });
    const questionIds: number[] = [];
    for (const q of questions) {
      const id = store.addQuestion(userId, q, planId);
      questionIds.push(id);
      store.addJournal(userId, 'question', {
        question: id,
        reason: (q.why ?? '').replace(/правилу \d+/, 'правилу N'),
        ...(q.target && { target: STAGES[q.target] }),
        ...(q.rule !== undefined && { rule: q.rule }),
        quote: safeQuote(q.block, q.fio ?? ''),
        unknown: q.teach === true,
      });
      const buttons = q.options.map((o, i) => [{ text: o.label, callback_data: `q:${id}:${i}` }]);
      messages.push({ html: q.html, buttons });
    }
    const ids = await this.#deliver(userId, status, messages);
    if (planParts > 0) store.setPlanMessages(planId, ids.slice(0, planParts));
    const shift = messages.length - questionIds.length;
    questionIds.forEach((id, i) => {
      const messageId = ids[shift + i];
      if (messageId !== undefined) store.setQuestionMessage(id, messageId);
    });
  }

  // ---------- Moving (SPEC §8) ----------

  /**
   * What is true about the deals whose update was sent and not checked yet. Sends no update.
   * Throws when Bitrix24 does not answer: then nobody knows, and the items say so.
   */
  async #verify(planId: number, plan: Plan): Promise<void> {
    const { store, bitrix } = this.#o;
    const sent = store.moves(planId).filter((m) => m.result === 'sent');
    if (sent.length === 0) return;
    const itemOf = (m: Move): PlanItem | undefined => plan.items.find((i) => i.deal.id === m.dealId);
    let deals: (Deal | null)[];
    try {
      deals = await bitrix.job((crm) => Promise.all(sent.map((m) => crm.deal(m.dealId))));
    } catch (error) {
      for (const m of sent) Object.assign(itemOf(m) ?? {}, { result: { is: 'unknown' } });
      throw error;
    }
    sent.forEach((m, i) => {
      const stage = deals[i]?.stage ?? '';
      const [result, is]: [Move['result'], PlanItem['result']] =
        stage === m.newStage
          ? ['moved', { is: 'moved' }]
          : stage === m.oldStage
            ? ['not_moved', { is: 'failed' }]
            : stage === ''
              ? ['not_moved', { is: 'changed', stage }]
              : ['moved_on', { is: 'movedOn', stage }];
      store.setMoveResult(m.id, result);
      Object.assign(itemOf(m) ?? {}, { result: is });
    });
  }

  /**
   * One round of moves for these items of a plan in the state «moving»: reads every deal again, sends
   * the updates once, reads the deals once more and writes what is true. `send: false` after a restart:
   * only the reading. Returns a text for the user when Bitrix24 failed.
   */
  async #round(
    userId: number,
    planId: number,
    plan: Plan,
    items: PlanItem[],
    how: Move['how'],
    send = true,
  ): Promise<string | undefined> {
    const { store, bitrix, log } = this.#o;
    let trouble: string | undefined;
    const failed = (error: unknown): void => {
      log('move_error', { plan: planId, ...errorFields(error) });
      this.#failure(userId, error, 'move');
      trouble = failureText(error, TEXT.answerFailed);
    };
    plan.auto = how === 'auto';
    try {
      // An earlier round may have ended without an answer of Bitrix24.
      await this.#verify(planId, plan);
      const todo = send ? items.filter((i) => !i.result || i.result.is === 'failed') : [];
      if (todo.length > 0) {
        try {
          await bitrix.job(async (crm) => {
            const now = await Promise.all(todo.map((i) => crm.deal(i.deal.id)));
            const go = todo.filter((item, i) => {
              const deal = now[i];
              if (deal && sameDeal(deal, item.deal)) return true;
              item.result = { is: 'changed', stage: deal?.stage ?? '' };
              return false;
            });
            // Written before the request: after a failure or a restart the bot knows what to read.
            for (const { deal, target } of go) {
              store.addMove({ planId, dealId: deal.id, oldStage: deal.stage, newStage: target, userId, how });
            }
            await Promise.all(go.map((item) => crm.setStage(item.deal.id, item.target)));
          });
        } catch (error) {
          failed(error);
        }
        await this.#verify(planId, plan);
      }
    } catch (error) {
      failed(error);
    } finally {
      const tried = items.filter((i) => i.result);
      const moved = tried.filter(isMoved).length;
      store.savePlan(planId, plan, plan.items.some(isToDo) ? 'new' : 'done');
      if (tried.length > 0) {
        store.addJournal(userId, 'move', { plan: planId, how, moved, notMoved: tried.length - moved });
      }
      log('moved', { plan: planId, how, moved, notMoved: tried.length - moved });
    }
    return trouble;
  }

  /** «Перевести N» under a plan. One press only (SPEC §8). */
  #movePress(userId: number, messageId: number, planId: number, toast: (text?: string) => void): void {
    const { store } = this.#o;
    const row = store.planRow<Plan>(planId, userId);
    const refusal = !row
      ? TEXT.planExpired
      : !this.#o.movesEnabled
        ? TEXT.trial
        : row.state === 'moving'
          ? TEXT.movingNow
          : row.state === 'done'
            ? TEXT.movedAlready
            : row.undo === 'running'
              ? TEXT.undoingNow
              : row.ageMs > PLAN_MS
                ? TEXT.planExpired
                : // A repeated update of Telegram comes here a second time.
                  store.startMoving(planId, messageId)
                  ? undefined
                  : TEXT.movingNow;
    toast(refusal);
    if (refusal || !row) return;
    this.#o.log('move_press', { plan: planId, user: userId });
    const status = this.#status(userId, messageId, () => {});
    status.show(this.#user(userId).busy > 0 ? TEXT.queued : moving(row.plan.items.filter(isToDo).length));
    this.#enqueueWork(userId, () => this.#move(userId, planId, status, true));
  }

  /** The work after «Перевести», and with `send: false` after a restart in the middle of it. */
  async #move(userId: number, planId: number, status: Status, send: boolean): Promise<void> {
    const { store, bitrix, log } = this.#o;
    const row = store.planRow<Plan>(planId, userId);
    if (!row) return;
    const { plan } = row;
    const sent = store.moves(planId).filter((m) => m.result === 'sent');
    const items = send
      ? plan.items.filter(isToDo)
      : plan.items.filter((i) => sent.some((m) => m.dealId === i.deal.id));
    if (send) status.show(moving(items.length));
    let stageName: StageName;
    try {
      const portal = await bitrix.portal();
      if (portal.differs.length > 0) {
        store.savePlan(planId, plan, 'new');
        await status.finish(esc(portalDiffers(portal.differs)));
        return;
      }
      stageName = (id) => portal.stages.get(id) ?? id;
    } catch (error) {
      log('move_error', { plan: planId, ...errorFields(error) });
      this.#failure(userId, error, 'move');
      // Nothing was sent in this round. The plan is shown again with the next message of the user.
      store.savePlan(planId, plan, 'new');
      await status.finish(failureText(error, TEXT.answerFailed), [
        [{ text: moveButton(plan.items.filter(isToDo).length, true), callback_data: `m:${planId}` }],
      ]);
      return;
    }
    // A press is always «by button», whatever an earlier round of this plan was.
    const how = send ? 'button' : (sent[0]?.how ?? 'button');
    const trouble = await this.#round(userId, planId, plan, items, how, send);
    await this.#deliver(userId, status, this.#planMessages(planId, plan, stageName, trouble));
  }

  // ---------- «Вернуть как было» (SPEC §8) ----------

  /** Moves of a plan that may still be returned. */
  #undoable(planId: number): Move[] {
    return this.#o.store
      .moves(planId)
      .filter((m) => m.result === 'moved' || m.result === 'moved_on')
      .filter((m) => m.undo !== 'returned' && m.undo !== 'other_stage' && m.ageMs <= PLAN_MS);
  }

  /** `yes` undefined: the button under a result, the bot asks first. Then «Да, вернуть» / «Нет». */
  #undoPress(
    userId: number,
    messageId: number,
    planId: number,
    yes: boolean | undefined,
    toast: (text?: string) => void,
  ): void {
    const { store, telegram } = this.#o;
    if (yes === false) {
      toast();
      this.#enqueue(userId, () => telegram.edit(userId, messageId, TEXT.undoCancelled));
      return;
    }
    const row = store.planRow<Plan>(planId, userId);
    const moves = row ? this.#undoable(planId) : [];
    const late = row && store.moves(planId).some((m) => m.result === 'moved' && m.undo === null);
    const refusal = !row
      ? TEXT.planExpired
      : !this.#o.movesEnabled
        ? TEXT.trial
        : row.state === 'moving'
          ? TEXT.movingNow
          : row.undo === 'running'
            ? TEXT.undoingNow
            : moves.length === 0
              ? late
                ? TEXT.undoLate
                : TEXT.undoneAlready
              : yes && !store.startUndo(planId)
                ? TEXT.undoingNow
                : undefined;
    toast(refusal);
    if (refusal) return;
    if (!yes) {
      this.#enqueue(userId, async () => {
        await telegram.send(userId, esc(undoQuestion(moves.length)), [
          [
            { text: TEXT.undoYes, callback_data: `U:${planId}:1` },
            { text: TEXT.undoNo, callback_data: `U:${planId}:0` },
          ],
        ]);
      });
      return;
    }
    this.#o.log('undo_press', { plan: planId, user: userId });
    const status = this.#status(userId, messageId, () => {});
    status.show(this.#user(userId).busy > 0 ? TEXT.queued : returning(moves.length));
    this.#enqueueWork(userId, () => this.#undo(userId, planId, status, true));
  }

  /**
   * Returns the deals of a plan to their old stages: only those that are still in the stage the bot set.
   * The same order as a move: read, one update, read again. `send: false` after a restart: only the reading.
   */
  async #undo(userId: number, planId: number, status: Status, send: boolean): Promise<void> {
    const { store, bitrix, log } = this.#o;
    const row = store.planRow<Plan>(planId, userId);
    if (!row) return;
    const round = send ? this.#undoable(planId) : store.moves(planId).filter((m) => m.undo === 'sent');
    /** the stage in which a deal was found, when it was not the one the bot had set */
    const found = new Map<number, string>();
    let trouble: string | undefined;
    let stageName: StageName = (id) => id;
    const verify = async (): Promise<void> => {
      const sent = store.moves(planId).filter((m) => m.undo === 'sent');
      if (sent.length === 0) return;
      const deals = await bitrix.job((crm) => Promise.all(sent.map((m) => crm.deal(m.dealId))));
      sent.forEach((m, i) => {
        const stage = deals[i]?.stage ?? '';
        found.set(m.id, stage);
        store.setMoveUndo(m.id, stage === m.newStage ? 'not_returned' : stage ? 'returned' : 'other_stage');
      });
    };
    try {
      const portal = await bitrix.portal();
      if (portal.differs.length > 0) {
        store.endUndo(planId, true);
        await status.finish(esc(portalDiffers(portal.differs)));
        return;
      }
      stageName = (id) => portal.stages.get(id) ?? id;
      await verify();
      const todo = send ? this.#undoable(planId).filter((m) => round.some((r) => r.id === m.id)) : [];
      if (todo.length > 0) {
        try {
          await bitrix.job(async (crm) => {
            const now = await Promise.all(todo.map((m) => crm.deal(m.dealId)));
            const go = todo.filter((m, i) => {
              const stage = now[i]?.stage ?? '';
              if (stage === m.newStage) return true;
              // Somebody has moved it since: it is not the bot's to return.
              found.set(m.id, stage);
              store.setMoveUndo(m.id, 'other_stage');
              return false;
            });
            for (const m of go) store.setMoveUndo(m.id, 'sent');
            await Promise.all(go.map((m) => crm.setStage(m.dealId, m.oldStage)));
          });
        } finally {
          await verify();
        }
      }
    } catch (error) {
      log('undo_error', { plan: planId, ...errorFields(error) });
      this.#failure(userId, error, 'move');
      trouble = failureText(error, TEXT.answerFailed);
    }
    const after = store.moves(planId).filter((m) => round.some((r) => r.id === m.id));
    const returned = after.filter((m) => m.undo === 'returned').length;
    const not = after.flatMap((m) => {
      const item = row.plan.items.find((i) => i.deal.id === m.dealId);
      if (!item || m.undo === 'returned') return [];
      const why = m.undo === 'other_stage' ? 'other' : m.undo === 'sent' ? 'unknown' : 'failed';
      const stage = why === 'other' ? (found.get(m.id) ?? '') : m.newStage;
      return [{ fio: item.fio, deal: item.deal, why, stage } as const];
    });
    // What was not returned for sure may be tried again.
    store.endUndo(
      planId,
      after.some((m) => m.undo !== 'returned' && m.undo !== 'other_stage'),
    );
    store.addJournal(userId, 'undo', { plan: planId, returned, notReturned: after.length - returned });
    log('undone', { plan: planId, returned, notReturned: after.length - returned });
    const html = renderUndo(returned, not, stageName);
    await status.finish(trouble ? `${html}\n\n${esc(trouble)}` : html);
  }

  // ---------- The mode (SPEC §8) ----------

  #modeMessage(asking = false): Message {
    const button = (text: string, verb: string): Button[][] => [[{ text, callback_data: `M:${verb}` }]];
    if (this.#mode() === 'auto') return { html: TEXT.modeIsAuto, buttons: button(TEXT.modeBack, 'button') };
    if (!asking) return { html: TEXT.modeIsButton, buttons: button(TEXT.modeTurnOn, 'ask') };
    return {
      html: TEXT.modeAsk,
      buttons: [[...(button(TEXT.modeYes, 'auto')[0] ?? []), ...(button(TEXT.modeNo, 'show')[0] ?? [])]],
    };
  }

  /** `/mode`: what the mode is now, with a button to change it. */
  #showMode(userId: number): void {
    this.#enqueue(userId, async () => {
      const { html, buttons } = this.#modeMessage();
      await this.#o.telegram.send(userId, html, buttons);
    });
  }

  /** The mode is one for all users, so the message shows what is true now. */
  #modePress(userId: number, messageId: number, verb: string, toast: (text?: string) => void): void {
    const { store, telegram, log } = this.#o;
    if (!this.#o.movesEnabled) {
      toast(TEXT.trial);
      return;
    }
    if ((verb === 'auto' || verb === 'button') && this.#mode() !== verb) {
      store.setOption('mode', verb);
      log('mode', { user: userId, mode: verb });
      store.addJournal(userId, 'mode', { mode: verb });
    }
    toast();
    const { html, buttons } = this.#modeMessage(verb === 'ask');
    this.#enqueue(userId, () => telegram.edit(userId, messageId, html, { buttons }));
  }

  #press(userId: number, callbackId: string, messageId: number, data: string): void {
    const { store, telegram, log } = this.#o;
    // An old callback cannot be answered any more; this must not stop the work.
    const toast = (text?: string): void => {
      telegram.answer(callbackId, text).catch((e) => log('toast_error', errorFields(e)));
    };
    const [, verb = '', ruleId] = data.match(/^[rds]:(on|off|del|kill|keep|save|drop):(\d+)$/) ?? [];
    if (ruleId) {
      if (data.startsWith('d')) this.#draftPress(userId, messageId, verb, Number(ruleId), toast);
      else if (data.startsWith('s')) this.#settingPress(userId, messageId, verb, Number(ruleId), toast);
      else this.#rulePress(userId, messageId, verb, Number(ruleId), toast);
      return;
    }
    const [, act, planId, yes] = data.match(/^([muU]):(\d+)(?::([01]))?$/) ?? [];
    if (act === 'm') {
      this.#movePress(userId, messageId, Number(planId), toast);
      return;
    }
    if (act) {
      this.#undoPress(userId, messageId, Number(planId), act === 'U' ? yes === '1' : undefined, toast);
      return;
    }
    const mode = data.match(/^M:(ask|auto|button|show)$/);
    if (mode) {
      this.#modePress(userId, messageId, mode[1] ?? '', toast);
      return;
    }
    const change = data.match(/^c:(\d+):([01])$/);
    if (change) {
      this.#changePress(userId, messageId, Number(change[1]), change[2] === '1', toast);
      return;
    }
    const wrong = data.match(/^p:(\d+)$/);
    if (wrong) {
      // The button stays under the plan: the user may report again.
      const plan = store.plan<Plan>(Number(wrong[1]), userId);
      const user = this.#user(userId);
      user.lessonNext = false;
      user.problemNext = plan ? { plan: planCounts(plan) } : {};
      toast();
      this.#say(userId, TEXT.problemHowTo);
      return;
    }
    const offer = data.match(/^([to]):(\d+):(\d+):([01])$/);
    if (offer) {
      const questionId = Number(offer[2]);
      const always = offer[4] === '1';
      const asked = store.question<Question>(questionId, userId)?.data;
      const option = asked?.options[Number(offer[3])];
      const next = option?.next;
      const office = offer[1] === 'o';
      const ok = asked && next && (!office || (option.office && next.officesOf));
      toast(ok ? undefined : TEXT.expired);
      if (!ok) return;
      store.addJournal(userId, 'offer', { offer: office ? 'office' : 'rule', always, question: questionId });
      if (!always) this.#enqueue(userId, () => telegram.edit(userId, messageId, TEXT.onlyNowDone));
      else if (office && option.office && next.officesOf) {
        this.#rememberOffice(userId, messageId, next.officesOf, option.office);
      } else this.#offerPress(userId, messageId, next, asked.block);
      return;
    }
    const [, id, index] = data.match(/^q:(\d+):(\d+)$/) ?? [];
    const questionId = Number(id);
    const question = id ? store.question<Question>(questionId, userId) : null;
    const option = question?.data.options[Number(index)];
    if (!question || !option) {
      toast(TEXT.expired);
      return;
    }
    if (question.answered || question.pressed) {
      toast(TEXT.answered);
      return;
    }
    toast();
    log('answer', { question: questionId, option: Number(index) });
    store.addJournal(userId, 'answer', {
      question: questionId,
      kind: option.kind ?? (option.next ? 'stage' : 'skip'),
      label: option.kind === 'deal' ? 'выбрана сделка' : option.label,
    });
    if (option.next) {
      const press: Press = { option: Number(index), messageId, statusId: null, attempts: 0 };
      store.savePress(questionId, press);
      this.#search(userId, questionId, press, this.#pressStatus(userId, questionId, press));
    } else {
      store.answerQuestion(questionId);
      this.#leaveWaiting(userId, question.data.fio, 'left');
      this.#enqueue(userId, () => this.#showAnswer(userId, messageId, question.data, option));
    }
  }

  #showAnswer(userId: number, messageId: number, question: Question, option: Option): Promise<void> {
    return this.#o.telegram.edit(userId, messageId, `${question.html}\n\nОтвет: ${esc(option.label)}`);
  }

  /** A button that needs a search in Bitrix24. */
  #search(userId: number, questionId: number, press: Press, status: Status): void {
    const { store, bitrix, log } = this.#o;
    const asked = store.question<Question>(questionId, userId);
    const question = asked?.data;
    const option = question?.options[press.option];
    const task = option?.next;
    if (!question || !option || !task) {
      store.savePress(questionId, null);
      return;
    }
    const progress = (done: number) => status.show(searching(1, done, 1));
    if (this.#user(userId).busy > 0) status.show(TEXT.queued);
    else progress(0);
    this.#enqueueWork(userId, async () => {
      press.attempts++;
      store.savePress(questionId, press);
      progress(0);
      try {
        const portal = await bitrix.portal();
        if (portal.differs.length > 0) {
          await status.finish(esc(portalDiffers(portal.differs)));
          return;
        }
        const stageName: StageName = (s) => portal.stages.get(s) ?? s;
        const plan: Plan = {
          items: [],
          unchanged: [],
          questions: 0,
          ...(task.message && { message: task.message }),
        };
        const questions: Question[] = [];
        let note: string | undefined;
        if (option.word) {
          // Saved before the search, so the search already goes by it. A repeated try changes nothing.
          const { word, value } = option.word;
          const [setting, isNew] = store.saveSetting('word', word, value, userId);
          if (isNew) this.#settingSaved(userId, setting);
          note = wordSaved(word, value);
        }
        await this.#resolveAll([{ task, block: question.block }], plan, questions, stageName, progress);
        store.answerQuestion(questionId);
        // An answered question: the person leaves «Ждут ОС»; the result below may put them back.
        this.#leaveWaiting(userId, question.fio, 'left');
        // An answer that becomes a setting is not moved without the button (not in this phase).
        const root = asked && asked.planId !== null ? (store.planRoot(asked.planId) ?? 0) : 0;
        await this.#show(
          userId,
          plan,
          questions,
          stageName,
          status,
          true,
          note,
          option.word !== undefined,
          root,
        );
      } catch (error) {
        log('answer_error', { question: questionId, ...errorFields(error) });
        this.#failure(userId, error, 'answer');
        await status.finish(failureText(error, TEXT.answerFailed));
        return;
      } finally {
        store.savePress(questionId, null);
      }
      await this.#showAnswer(userId, press.messageId, question, option);
      if (question.teach) {
        const button = (text: string, always: number): Button => ({
          text,
          callback_data: `t:${questionId}:${press.option}:${always}`,
        });
        await this.#o.telegram.send(userId, TEXT.teachOffer, [
          [button(TEXT.onlyNow, 0), button(TEXT.always, 1)],
        ]);
      }
      if (option.office && task.officesOf) {
        const button = (text: string, always: number): Button => ({
          text,
          callback_data: `o:${questionId}:${press.option}:${always}`,
        });
        await this.#o.telegram.send(userId, esc(officeOffer(task.officesOf, option.office)), [
          [button(TEXT.onlyNow, 0), button(TEXT.always, 1)],
        ]);
      }
    });
  }

  // ---------- Answers the bot remembers (SPEC §5, §6) ----------

  #settingSaved(userId: number, setting: Setting): void {
    const { store, log } = this.#o;
    log('setting', { setting: setting.id, user: userId, change: 'saved', kind: setting.kind });
    store.addJournal(userId, 'setting', { change: 'saved', setting: setting.id, line: settingLine(setting) });
  }

  #ruleChanged(userId: number, rule: UserRule, change: string): void {
    const { store, log } = this.#o;
    log('rule', { rule: rule.id, user: userId, change, kind: rule.kind });
    store.addJournal(userId, 'rule', {
      change,
      rule: rule.id,
      hint: rule.kind === 'hint',
      line: ruleLine(rule),
    });
  }

  /** «Всегда так» under «Для случая … всегда искать и в офисе …?». The offer becomes the answer. */
  #rememberOffice(userId: number, messageId: number, of: OfficesOf, office: OfficeFilter): void {
    const { store, telegram } = this.#o;
    let html = esc(officeSaved(of, office));
    if ('event' in of) {
      const [setting, isNew] = store.saveSetting('office', of.event, office, userId);
      if (isNew) this.#settingSaved(userId, setting);
    } else {
      const rule = store.rule(of.rule);
      if (rule?.state !== 'on' && rule?.state !== 'off')
        html = rule ? renderRule(rule, 'deleted') : TEXT.expired;
      else if (!rule.offices.includes(office)) {
        const offices = [...rule.offices, office];
        store.setRuleOffices(rule.id, offices);
        this.#ruleChanged(userId, { ...rule, offices }, 'offices');
      }
    }
    this.#enqueue(userId, () => telegram.edit(userId, messageId, html));
  }

  /** The buttons of a setting in `/rules`. */
  #settingPress(
    userId: number,
    messageId: number,
    verb: string,
    id: number,
    toast: (text?: string) => void,
  ): void {
    const { store, telegram, log } = this.#o;
    const before = store.setting(id);
    if (!before) {
      toast(TEXT.expired);
      return;
    }
    if (verb === 'kill' && store.deleteSetting(id)) {
      log('setting', { setting: id, user: userId, change: 'deleted', kind: before.kind });
      store.addJournal(userId, 'setting', { change: 'deleted', setting: id, line: settingLine(before) });
    }
    toast();
    const { html, buttons } = settingMessage(store.setting(id) ?? before, verb === 'del');
    this.#enqueue(userId, () => telegram.edit(userId, messageId, html, { buttons }));
  }

  /** `/report`: the journal of the last days, for the owner. */
  #report(userId: number, days: number): void {
    const { store, telegram } = this.#o;
    this.#enqueue(userId, async () => {
      for (const part of report(store, days)) await telegram.send(userId, esc(part));
    });
  }

  // ---------- The talk (phase 05) ----------

  /** The people of the last plan of the user, and that plan. `people` is null without a plan of the last day. */
  #lastPlan(userId: number): { root: number; people: TalkPerson[] | null; waiting: TalkPerson[] } {
    const { store } = this.#o;
    const plans = store.lastPlans<Plan>(userId, TALK_PLAN_MS);
    const [first] = plans;
    const questions = store.questionsOf<Question>(plans.map((p) => p.id));
    const people = first ? talkPeople(plans, questions) : null;
    // «Ждут ОС» goes after the plan, numbered after its people (fix round 05b).
    const waiting = waitingPeople(this.#waitingRows(userId), people ?? []);
    return { root: first?.id ?? 0, people, waiting };
  }

  // ---------- «Ждут ОС» (fix round 05b) ----------

  /** The list of the user, after the entries of 14 days are dropped and the questions of a day are added. */
  #waitingRows(userId: number): WaitRow<WaitData>[] {
    const { store } = this.#o;
    const expired = store.expireWaiting(userId);
    for (let i = 0; i < expired; i++) store.addJournal(userId, 'wait', { change: 'expired' });
    for (const q of store.staleQuestions<Question>(userId, DAY_MS)) {
      store.markWaited(q.id);
      const { fio = '', block, why, target, teach } = q.data;
      const next = q.data.options?.find((o) => o.next)?.next;
      const key = nameWords(fio).join(' ');
      if (!key || !next) continue; // «Кто это?»: nobody to wait for
      const task = {
        fio,
        phones: next.phones,
        offices: namedOffices(next),
        ...(next.message && { message: next.message }),
      };
      const data: WaitData = {
        fio,
        reason: 'question',
        block,
        task,
        ...(target && { target }),
        ...(why && { why }),
        ...(teach && { teach }),
      };
      if (store.wait(userId, key, data, q.at))
        store.addJournal(userId, 'wait', { change: 'added', reason: 'question' });
    }
    return store.waiting<WaitData>(userId);
  }

  /** A person of a new plan: «не нашёл сделку» goes into the list, any other result takes them out of it. */
  #updateWaiting(userId: number, plan: Plan): void {
    const { store } = this.#o;
    for (const u of plan.unchanged) {
      const key = nameWords(u.fio).join(' ');
      if (!noDealOf(u) || !key) continue;
      const said = u.said ?? { phones: [], offices: [], block: '' };
      const task = {
        fio: u.fio,
        phones: said.phones,
        offices: said.offices,
        ...(plan.message && { message: plan.message }),
      };
      const data: WaitData = {
        fio: u.fio,
        reason: 'noDeal',
        block: said.block,
        task,
        ...(u.target && { target: u.target }),
      };
      if (store.wait(userId, key, data))
        store.addJournal(userId, 'wait', { change: 'added', reason: 'noDeal' });
    }
    const results = [...plan.items, ...plan.unchanged.filter((u) => !noDealOf(u))];
    for (const { fio } of results) this.#leaveWaiting(userId, fio, 'left');
  }

  /**
   * The person has a result or the user said not to wait: out of the list. An open question about the
   * person no longer goes there either.
   */
  #leaveWaiting(userId: number, fio: string | undefined, change: 'left' | 'out'): void {
    const { store } = this.#o;
    if (!fio) return;
    for (const row of store.waiting<WaitData>(userId)) {
      if (samePerson(row.data.fio, fio) && store.stopWaiting(userId, row.id)) {
        store.addJournal(userId, 'wait', { change, reason: row.data.reason });
      }
    }
    if (change !== 'left') return;
    for (const q of store.staleQuestions<Question>(userId, 0)) {
      if (q.data.fio && samePerson(q.data.fio, fio)) store.markWaited(q.id);
    }
  }

  /** `/wait`: the whole list. */
  #showWaiting(userId: number): void {
    this.#enqueue(userId, async () => {
      const rows = this.#waitingRows(userId);
      const lines = rows.map((r) => ({ fio: r.data.fio, at: r.at, reason: r.data.reason }));
      for (const html of renderWaiting(lines, this.#wording())) await this.#o.telegram.send(userId, html);
    });
  }

  /**
   * A typed text: the LLM says what the user wants, code does it. Returns false for a work message, which
   * goes on to reading as before; then the talk has shown nothing. The LLM down: reading too.
   */
  async #talk(userId: number, text: string, ids: number[], status: Status): Promise<boolean> {
    const { store, talk, log } = this.#o;
    const last = this.#lastPlan(userId);
    const request = talkRequest({
      can: TALK_CAN,
      rules: rulesSection(store.activeRules(), store.settings()),
      phrases: phrasesSection(this.#wording()),
      plan: planSection(last.people, modeLine(this.#mode()), last.waiting),
      turns: store.talkTurns(userId, TALK_TURNS_MS, TALK_TURNS),
      text,
    });
    let answer: TalkAnswer;
    try {
      answer = await talk(request);
    } catch (error) {
      if (!(error instanceof LlmDown)) throw error;
      // Reading asks the LLM again; if it is still down, the user gets the usual text about it.
      log('talk_error', { user: userId, ...errorFields(error) });
      return false;
    }
    const kind = answer.kind;
    log('talk', { user: userId, kind, changes: answer.changes.length });
    const ended = (k: string, bot?: string, more: object = {}): void => {
      store.addTalk(userId, 'user', text, k);
      if (bot) store.addTalk(userId, 'bot', bot, k);
      const typed = k === 'ask' || k === 'cannot' ? { text: cut(text) } : {};
      store.addJournal(userId, 'talk', { kind: k, ...typed, ...more });
    };
    if (kind === 'work') {
      ended(kind);
      return false;
    }
    // Not a work message: a new rule is never tried on it.
    for (const id of ids) store.setSources(id, []);
    if (kind === 'rule') {
      ended(kind);
      await this.#teach(userId, text, undefined, status, { from: 'talk', text: cut(text) });
      return true;
    }
    if (kind === 'wording') {
      const wording = this.#readWording(answer, last.people);
      if (typeof wording === 'string') {
        ended('ask', wording, { from: 'wording' });
        await status.finish(esc(wording));
        return true;
      }
      const { key, text: words, example } = wording;
      const plain = [`${TEXT.changeTitle} ${wordingLine(key, words)}`, ...(example ? [example] : [])].join(
        '\n',
      );
      const html = esc(plain);
      const data: ChangeData = { change: [], html, root: last.root, wording: { key, text: words } };
      const id = store.addQuestion(userId, data);
      ended(kind, plain, { phrase: key, change: id, confirmed: null });
      await status.finish(html, [
        [
          { text: TEXT.changeYes, callback_data: `c:${id}:1` },
          { text: TEXT.changeNo, callback_data: `c:${id}:0` },
        ],
      ]);
      return true;
    }
    if (kind === 'change') {
      const everybody =
        last.people === null && last.waiting.length === 0 ? null : [...(last.people ?? []), ...last.waiting];
      const change = this.#readChange(answer, everybody);
      if (typeof change === 'string') {
        // What the user wants is not clear after all: the next text goes on with the talk.
        ended('ask', change, { from: 'change' });
        await status.finish(esc(change));
        return true;
      }
      const lines = change.map(({ person, stage, name }) =>
        'waiting' in person.at && stage === 'out'
          ? `• ${person.fio}: ${TEXT.stopWaiting}`
          : changeLine(person.fio, stage, person.target, name),
      );
      const plain = [TEXT.changeTitle, ...lines].join('\n');
      const html = esc(plain);
      const id = store.addQuestion(userId, { change, html, root: last.root } satisfies ChangeData);
      ended(kind, plain, { changes: change.length, change: id, confirmed: null });
      await status.finish(html, [
        [
          { text: TEXT.changeYes, callback_data: `c:${id}:1` },
          { text: TEXT.changeNo, callback_data: `c:${id}:0` },
        ],
      ]);
      return true;
    }
    // «answer», «ask», «cannot»: only a text. What was done is said by code, never by the LLM.
    const reply = cutReply(answer.reply);
    const claim = claimIn(kind, reply);
    if (claim) log('talk_claim', { user: userId, kind });
    // «cannot» may have nothing to add to «Пока так не умею…» (fix round 05b).
    const shown =
      claim || (!reply && kind !== 'cannot')
        ? TEXT.talkUnclear
        : kind === 'cannot'
          ? cannotTalk(reply, text)
          : reply;
    ended(kind, shown, claim ? { replaced: true } : {});
    if (kind === 'cannot') this.#tellOwner(userId, 'cannot', text, shown);
    await status.finish(esc(shown));
    return true;
  }

  /** The changes the LLM gave, checked: a person number of the last plan only. A string: what to ask. */
  #readChange(answer: TalkAnswer, people: TalkPerson[] | null): Change[] | string {
    if (people === null) return TEXT.planExpired;
    if (answer.changes.length === 0) return TEXT.talkUnclear;
    const change: Change[] = [];
    for (const { person: n, stage, name: written } of answer.changes) {
      const person = people[n - 1];
      if (!Number.isInteger(n) || n < 1 || !person) return TEXT.talkNotInPlan;
      // A name is for a new search; leaving the person out needs none.
      const name = stage === 'out' ? '' : written.replace(/\s+/g, ' ').trim();
      if (name && (name.match(/\p{L}+(?:[-'’]\p{L}+)*/gu) ?? []).length < 2) return TEXT.nameHowTo;
      if (stage === 'same' && !name) return TEXT.talkUnclear;
      const next: Change = {
        person,
        stage: stage === 'same' ? (person.same ?? null) : stage,
        ...(name && { name }),
        ...(stage !== 'same' && stage !== 'out' && { named: true }),
      };
      const same = change.find((c) => c.person === person);
      if (same && (same.stage !== next.stage || same.name !== next.name)) return TEXT.talkUnclear;
      if (!same) change.push(next);
    }
    return change;
  }

  /** A new text of a phrase, checked by code. A string: what to answer instead. */
  #readWording(
    answer: TalkAnswer,
    people: TalkPerson[] | null,
  ): { key: PhraseKey; text: string; example?: string } | string {
    const key = answer.phrase.trim();
    if (!isPhraseKey(key)) return TEXT.talkUnclear;
    const text = answer.text.replace(/\s+/g, ' ').trim();
    const problem = wordingProblem(key, text);
    if (problem) return problem;
    // An example on a person of the last plan whose line has this phrase.
    const kinds: Partial<Record<PhraseKey, NoDeal>> = {
      not_found: 'missing',
      no_deal: 'noDeal',
      other_stages: 'otherStages',
    };
    const person = people?.find((p) => p.noDeal !== undefined && p.noDeal === kinds[key]);
    const more = key === 'other_stages' ? ' …' : '';
    return { key, text, ...(person && { example: `Например: ${person.fio}: ${text}${more}` }) };
  }

  /** «Да, так» / «Нет» under «Понял так:». One press only. */
  #changePress(
    userId: number,
    messageId: number,
    id: number,
    yes: boolean,
    toast: (text?: string) => void,
  ): void {
    const { store, telegram, log } = this.#o;
    const row = store.question<ChangeData>(id, userId);
    if (!row?.data.change) {
      toast(TEXT.expired);
      return;
    }
    if (row.answered) {
      toast(TEXT.answered);
      return;
    }
    store.answerQuestion(id);
    store.endChange(id, yes);
    log('change', { user: userId, change: id, yes, changes: row.data.change.length });
    toast();
    const answered = `${row.data.html}\n\nОтвет: ${esc(yes ? TEXT.changeYes : TEXT.changeNo)}`;
    const { wording } = row.data;
    if (yes && wording) {
      // A setting like the others: `/rules` shows it, «Удалить» brings the default back.
      const [setting, isNew] = store.saveSetting('text', wording.key, wording.text, userId);
      if (isNew) this.#settingSaved(userId, setting);
    }
    if (!yes || wording) {
      const html = yes ? `${answered}\n${esc(TEXT.wordingSaved)}` : answered;
      this.#enqueue(userId, () => telegram.edit(userId, messageId, html));
      return;
    }
    this.#enqueueWork(userId, () => this.#applyChange(userId, messageId, answered, row.data));
  }

  /**
   * The confirmed change: people left out of their plan, the plan messages edited, then §6 for every new
   * stage. The result is a small plan that waits for the button, whatever the mode.
   */
  async #applyChange(userId: number, messageId: number, answered: string, data: ChangeData): Promise<void> {
    const { store, telegram, bitrix, log } = this.#o;
    const notes: string[] = [];
    const edited = new Set<number>();
    const tasks: { task: Task; block: string; offer?: string }[] = [];
    const asks: Question[] = [];
    const w = this.#wording();
    for (const { person, stage, name, named } of data.change) {
      const { at } = person;
      if (stage === 'out') this.#leaveWaiting(userId, person.fio, 'out');
      if ('question' in at) this.#closeQuestion(userId, at.question, stage, name);
      else if ('deal' in at) {
        const row = store.planRow<Plan>(at.plan, userId);
        const i = row ? row.plan.items.findIndex((item) => item.deal.id === at.deal) : -1;
        const item = row?.plan.items[i];
        if (row && item) {
          if (isMoved(item) || item.result?.is === 'unknown') {
            if (stage === 'out') notes.push(movedAlready(person.fio));
          } else {
            // Not moved yet: it leaves the plan, «Перевести» counts again. A new stage is a new search.
            row.plan.items.splice(i, 1);
            store.savePlan(at.plan, row.plan, row.state);
            edited.add(at.plan);
          }
        }
      }
      if (stage === 'out') continue;
      // «искать как …»: the name of the user, the phones and the offices of the message (fix round 05b).
      const message = name ? [...(person.task.message ?? []), name] : person.task.message;
      const task = { ...person.task, fio: name ?? person.task.fio, ...(message && { message }) };
      if (stage === null) {
        // No stage yet («что сделать?»): the same question again, with the name to search with.
        const { why = '', teach } = person.ask ?? {};
        asks.push(stageQuestion(task, person.block, why, teach, w));
      } else {
        // «Всегда так» only for a stage the user named; the quote has the name of the plan.
        tasks.push({
          task: { ...task, target: stage },
          block: person.block,
          ...(named && { offer: person.fio }),
        });
      }
    }
    await telegram
      .edit(userId, messageId, [answered, ...notes.map(esc)].join('\n'))
      .catch((e) => log('edit_error', errorFields(e)));

    let stageName: StageName = (id) => STAGES[id as keyof typeof STAGES] ?? id;
    const status = tasks.length + asks.length > 0 ? this.#status(userId, null, () => {}) : undefined;
    status?.show(searching(tasks.length, 0, tasks.length));
    try {
      const portal = await bitrix.portal();
      stageName = (id) => portal.stages.get(id) ?? id;
      for (const planId of edited) await this.#editPlan(userId, planId, stageName);
      if (!status) return;
      if (portal.differs.length > 0) {
        await status.finish(esc(portalDiffers(portal.differs)));
        return;
      }
      const message = data.change[0]?.person.task.message;
      const plan: Plan = { items: [], unchanged: [], questions: 0, ...(message && { message }) };
      const questions: Question[] = [...asks];
      const progress = (done: number) => status.show(searching(tasks.length, done, tasks.length));
      await this.#resolveAll(tasks, plan, questions, stageName, progress);
      // The search went by another name: the person of the plan has a result now (or a new entry below).
      for (const { person, stage } of data.change)
        if (stage !== 'out') this.#leaveWaiting(userId, person.fio, 'left');
      await this.#show(userId, plan, questions, stageName, status, true, undefined, true, data.root);
    } catch (error) {
      log('change_error', { user: userId, ...errorFields(error) });
      this.#failure(userId, error, 'answer');
      // Bitrix24 is down: the plan messages are edited with the names of the stages the bot knows.
      for (const planId of edited) await this.#editPlan(userId, planId, stageName);
      if (status) await status.finish(failureText(error, TEXT.answerFailed));
      return;
    }
    // As after a question: the user may make it a rule, with the quote of this person.
    for (const { task, block, offer: fio } of tasks) {
      if (!block || fio === undefined) continue;
      // The rule is checked against the name of the quote, not against the name of the search.
      const option: Option = { label: STAGES[task.target], kind: 'stage', next: { ...task, fio } };
      const offer: Question = { html: '', block, fio, options: [option] };
      const id = store.addQuestion(userId, offer);
      store.answerQuestion(id);
      const button = (text: string, always: number): Button => ({
        text,
        callback_data: `t:${id}:0:${always}`,
      });
      await telegram.send(userId, esc(teachOfferFor(fio, task.target)), [
        [button(TEXT.onlyNow, 0), button(TEXT.always, 1)],
      ]);
    }
  }

  /** The talk has given a person of an open question a stage, or left them out: the question is closed. */
  #closeQuestion(userId: number, questionId: number, stage: Target | 'out' | null, name?: string): void {
    const { store, telegram, log } = this.#o;
    const row = store.question<Question>(questionId, userId);
    if (!row || row.answered || row.pressed) return;
    store.answerQuestion(questionId);
    if (stage !== 'out') this.#leaveWaiting(userId, row.data.fio, 'left');
    const label = changeLine('', stage, undefined, name).replace(/^• : /, '');
    store.addJournal(userId, 'answer', { question: questionId, kind: 'talk', label: `разговор: ${label}` });
    const { messageId } = row;
    if (messageId === null) return;
    telegram
      .edit(userId, messageId, `${row.data.html}\n\nОтвет: ${esc(label)}`)
      .catch((e) => log('edit_error', errorFields(e)));
  }

  /** The plan messages after a person left the plan. A message left over says that the plan is above. */
  async #editPlan(userId: number, planId: number, stageName: StageName): Promise<void> {
    const { store, telegram, log } = this.#o;
    const row = store.planRow<Plan>(planId, userId);
    const ids = store.planMessages(planId);
    if (!row || ids.length === 0) return;
    const messages = this.#planMessages(planId, row.plan, stageName);
    for (const [i, id] of ids.entries()) {
      const m = messages[i] ?? { html: TEXT.planAbove };
      try {
        await telegram.edit(userId, id, m.html, m.buttons ? { buttons: m.buttons } : {});
      } catch (error) {
        log('edit_error', errorFields(error));
      }
    }
  }

  // ---------- Teaching (SPEC §9) ----------

  /** A lesson that came as a message. */
  #lesson(m: StoredMessage): void {
    const { store } = this.#o;
    const status = this.#messageStatus(m);
    status.show(this.#user(m.userId).busy > 0 ? TEXT.queued : TEXT.readingRule);
    this.#enqueueWork(m.userId, async () => {
      store.startAttempt([m.id]);
      const text = m.text ?? '';
      await this.#teach(m.userId, text, undefined, status, { from: 'message', text: cut(text) });
      store.finish([m.id]);
    });
  }

  /** «Только сейчас» / «Всегда так» under the result of a stage question. The offer becomes the status. */
  #offerPress(userId: number, messageId: number, { target, fio }: Task, block: string): void {
    const status = this.#status(userId, messageId, () => {});
    status.show(this.#user(userId).busy > 0 ? TEXT.queued : TEXT.readingRule);
    const lesson = `Пользователь выбрал стадию ${STAGES[target]} для человека, о котором написано так:\n${block}`;
    // The journal gets the quote without the name, as for a question.
    const entry = { from: 'always', stage: STAGES[target], text: safeQuote(block, fio) };
    this.#enqueueWork(userId, () => this.#teach(userId, lesson, { target, fio }, status, entry));
  }

  /** Lesson → the rule writer → a try on the past messages → a draft that waits for «Запомнить». */
  async #teach(
    userId: number,
    lesson: string,
    answer: { target: Target; fio: string } | undefined,
    status: Status,
    /** what the journal keeps about the lesson */
    entry: Record<string, string>,
  ): Promise<void> {
    const chosen = answer?.target;
    const { store, writeRule, log } = this.#o;
    const ended = (outcome: string, more: object = {}): void =>
      store.addJournal(userId, 'lesson', { ...entry, outcome, ...more });
    status.show(TEXT.readingRule);
    try {
      if (store.activeRules().length >= MAX_RULES) {
        ended('limit');
        await status.finish(TEXT.tooManyRules);
        return;
      }
      const written = await writeRule(lesson);
      const rule = checkDraft(written, chosen);
      const afterAnswer = chosen !== undefined;
      log('lesson', { user: userId, kind: written.kind, clear: rule !== null, afterAnswer });
      if (written.kind === 'cannot') {
        ended('cannot', { reason: cut(written.reason) });
        const answer = cannotLearn(written.reason);
        this.#tellOwner(userId, 'cannot', entry.text ?? '', answer);
        await status.finish(esc(answer));
      } else if (!rule) {
        const reason = written.kind === 'unclear' ? written.reason : '';
        ended('unclear', { reason: cut(reason) });
        this.#tellOwner(userId, 'unclear', entry.text ?? '', unclearLesson(reason));
        await status.finish(esc(unclearLesson(reason)));
      } else if (answer && namesPerson(rule.when, answer.fio)) {
        ended('name');
        await status.finish(TEXT.ruleWithName);
      } else if (rule.when.length > MAX_RULE_TEXT) {
        ended('long');
        await status.finish(TEXT.ruleTooLong);
      } else {
        const id = store.addRule(rule, userId);
        let changed: string[];
        try {
          changed = await this.#preview({ ...rule, id }, status);
        } catch (error) {
          store.dropDraft(id);
          throw error;
        }
        // «Never confirmed» until the user presses «Запомнить» or «Отмена».
        ended('unconfirmed', { rule: id });
        await status.finish(renderDraft(rule, changed), [
          [
            { text: TEXT.remember, callback_data: `d:save:${id}` },
            { text: TEXT.cancel, callback_data: `d:drop:${id}` },
          ],
        ]);
      }
    } catch (error) {
      log('lesson_error', { user: userId, ...errorFields(error) });
      ended('failed');
      this.#failure(userId, error, 'lesson');
      const text =
        error instanceof LlmDown ? `${failureText(error, '')} ${TEXT.notSaved}` : TEXT.lessonFailed;
      await status.finish(text);
    }
  }

  /** Reads the last messages again with and without the new rule. Bitrix24 is not called. */
  async #preview(draft: UserRule, status: Status): Promise<string[]> {
    const { store, askLlm, log } = this.#o;
    const rules: UserRule[] = store.activeRules();
    const extra = extraOffices(store.settings());
    const messages = store.lastSources(PREVIEW_MESSAGES);
    const lines = new Set<string>();
    let done = 0;
    for (const sources of messages) {
      status.show(previewing(done++, messages.length));
      for (const source of sources) {
        const [before, after] = await Promise.all([
          readPeople(source, askLlm, log, rules, extra),
          readPeople(source, askLlm, log, [...rules, draft], extra),
        ]);
        for (const line of changes(before, after)) lines.add(line);
      }
    }
    log('preview', { rule: draft.id, messages: messages.length, changed: lines.size });
    return [...lines];
  }

  /** «Запомнить» / «Отмена» under a draft. */
  #draftPress(
    userId: number,
    messageId: number,
    verb: string,
    id: number,
    toast: (text?: string) => void,
  ): void {
    const { store, telegram } = this.#o;
    const rule = store.rule(id);
    if (rule?.state !== 'draft') {
      toast(rule ? TEXT.answered : TEXT.expired);
      return;
    }
    if (verb === 'save') {
      if (store.activeRules().length >= MAX_RULES) {
        toast(TEXT.tooManyRules);
        return;
      }
      store.setRuleState(id, ['draft'], 'on');
      this.#ruleChanged(userId, rule, 'saved');
    } else store.dropDraft(id);
    store.endLesson(id, verb === 'save' ? 'saved' : 'cancelled');
    toast();
    const html = verb === 'save' ? renderSaved(rule) : TEXT.cancelled;
    this.#enqueue(userId, () => telegram.edit(userId, messageId, html));
  }

  /** `/rules`: one message per rule, so that each one has its own buttons. */
  #showRules(userId: number): void {
    const { store, telegram } = this.#o;
    this.#enqueue(userId, async () => {
      const rules = store.userRules();
      if (rules.length === 0) await telegram.send(userId, TEXT.noRules);
      for (const rule of rules) {
        const { html, buttons } = ruleMessage(rule);
        await telegram.send(userId, html, buttons);
      }
      for (const setting of store.settings()) {
        const { html, buttons } = settingMessage(setting);
        await telegram.send(userId, html, buttons);
      }
      await telegram.send(userId, renderBuiltIn());
    });
  }

  /** The buttons of `/rules`. The rules are shared, so the message shows what is true now. */
  #rulePress(
    userId: number,
    messageId: number,
    verb: string,
    id: number,
    toast: (text?: string) => void,
  ): void {
    const { store, telegram } = this.#o;
    if (verb === 'on' && store.rule(id)?.state === 'off' && store.activeRules().length >= MAX_RULES) {
      toast(TEXT.tooManyRules);
      return;
    }
    const changed =
      (verb === 'on' && store.setRuleState(id, ['off'], 'on')) ||
      (verb === 'off' && store.setRuleState(id, ['on'], 'off')) ||
      (verb === 'kill' && store.setRuleState(id, ['on', 'off'], 'deleted'));
    const rule = store.rule(id);
    if (changed && rule) this.#ruleChanged(userId, rule, verb === 'kill' ? 'deleted' : verb);
    if (!rule || rule.state === 'draft') {
      toast(TEXT.expired);
      return;
    }
    toast();
    const { html, buttons } = ruleMessage(rule, verb === 'del');
    this.#enqueue(userId, () => telegram.edit(userId, messageId, html, { buttons }));
  }
}

const reading = (m: StoredMessage): string => (m.fileId ? TEXT.readingTable : TEXT.readingText);
/** The parts of a long text that Telegram has split. */
const joined = (messages: StoredMessage[]): string => messages.map((m) => m.text).join('\n\n');

function failureText(error: unknown, fallback: string): string {
  if (error instanceof UnreadableFile) return TEXT.badFile;
  if (error instanceof LlmDown) {
    return { rejected: TEXT.llmRejected, busy: TEXT.llmBusy, down: TEXT.llmDown }[error.code];
  }
  if (error instanceof BitrixError) {
    if (error.tooSlow) return TEXT.bitrixSlow;
    return error.denied ? TEXT.bitrixDenied : TEXT.bitrixDown;
  }
  return fallback;
}

function stageQuestion(
  { fio, phones, offices, message }: Omit<Task, 'target'>,
  block: string,
  why: string,
  teach = false,
  w: Wording = {},
): Question {
  // The journal and the report keep the reason as it is; the user sees it in his words.
  const shown = why === TEXT.unknown ? phrase(w, 'unknown') : why;
  return {
    ...(teach && { teach }),
    html: renderQuestion(`${fio}: что сделать?`, block, [esc(shown)]),
    block,
    fio,
    why,
    options: [
      ...stageButtons.map(({ target, label }) => ({
        label,
        kind: 'stage' as const,
        next: { fio, phones, target, offices, message },
      })),
      { label: TEXT.skip, next: null },
    ],
  };
}

/** For the journal: whom a question about a deal is about and where the deal would go. */
const about = ({ fio, target, rule }: Task) => ({ fio, target, ...(rule !== undefined && { rule }) });

function dealQuestion(
  task: Task,
  block: string,
  { why, deals, elsewhere }: Extract<Outcome, { is: 'askDeal' }>,
  stageName: StageName,
  w: Wording = {},
): Question {
  const shown = deals.slice(0, MAX_DEAL_BUTTONS);
  // The bot offers to remember the office only when it was not named in the message and has a filter.
  const officeOf = (deal: Deal): OfficeFilter | undefined =>
    elsewhere && task.officesOf ? OFFICE_FILTERS.find((f) => officeMatches(deal.office, [f])) : undefined;
  const lines = [
    wantLine(task.target, task.rule, w),
    esc(elsewhere ? phrase(w, 'elsewhere', { offices: officesText(task.offices) }) : why),
    ...shown.map((d, i) => `${i + 1}. ${dealLine(d.deal, d.person, stageName)}`),
  ];
  if (deals.length > shown.length) lines.push(`Показаны первые ${shown.length} из ${deals.length}.`);
  return {
    html: renderQuestion(`${task.fio}: какая сделка?`, block, lines),
    block,
    ...about(task),
    why,
    options: [
      ...shown.map((d, i): Option => {
        const office = officeOf(d.deal);
        return {
          label: `${i + 1}. ${dealLabel(d.deal, stageName)}`,
          kind: 'deal',
          next: { ...task, dealId: d.deal.id },
          ...(office && { office }),
        };
      }),
      { label: TEXT.skip, next: null },
    ],
  };
}

/** A card with a word in the «Фамилия» field: is it the person? (SPEC §6) */
function cardQuestion(task: Task, block: string, word: string, person: string, w: Wording): Question {
  const { use = [], skip = [] } = task.cards ?? {};
  const yes: Task = { ...task, cards: { use: [...use, word], skip } };
  const no: Task = { ...task, cards: { use, skip: [...skip, word] } };
  return {
    html: renderQuestion(`${task.fio}: это тот же человек?`, block, [
      wantLine(task.target, task.rule, w),
      esc(cardLine(person, word)),
    ]),
    block,
    ...about(task),
    why: cardReason(word),
    options: [
      { label: TEXT.cardAlways, kind: 'card', next: yes, word: { word, value: 'use' } },
      { label: TEXT.cardOnce, kind: 'card', next: yes },
      { label: TEXT.cardNever, kind: 'card', next: no, word: { word, value: 'skip' } },
      { label: TEXT.skip, next: null },
    ],
  };
}

function sharedQuestion(
  task: Task,
  block: string,
  deal: Deal,
  main: string,
  stageName: StageName,
  w: Wording,
): Question {
  const lines = [
    wantLine(task.target, task.rule, w),
    phraseHtml(w, 'shared', { fio: esc(task.fio), main: esc(main) }),
    `Сделка: ${dealLine(deal, main, stageName)}`,
  ];
  return {
    html: renderQuestion(`${task.fio}: переводить?`, block, lines),
    block,
    ...about(task),
    // Without names: the report counts the questions by this text.
    why: TEXT.shared,
    options: [
      { label: TEXT.force, kind: 'force', next: { ...task, dealId: deal.id, ignoreMain: true } },
      { label: TEXT.skip, next: null },
    ],
  };
}

function applicantQuestion(
  task: Task,
  block: string,
  deal: Deal,
  applicants: { name: string; deal?: Deal }[],
  stageName: StageName,
  w: Wording,
): Question {
  const lines = [
    wantLine(task.target, task.rule, w),
    TEXT.applicant,
    ...applicants.map((a) =>
      a.deal ? dealLine(a.deal, a.name, stageName) : `${esc(a.name)}: своей сделки нет`,
    ),
    `Сделка: ${dealLine(deal, task.fio, stageName)}`,
  ];
  return {
    html: renderQuestion(`${task.fio}: переводить?`, block, lines),
    block,
    ...about(task),
    why: TEXT.applicant,
    options: [
      { label: TEXT.force, kind: 'force', next: { ...task, dealId: deal.id, ignoreApplicants: true } },
      { label: TEXT.skip, next: null },
    ],
  };
}
