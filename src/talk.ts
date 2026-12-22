// The talk of the user with the bot (phase 05): what the LLM reads, and the checks of its reply.
// The LLM only says what the user wants. Code decides, and every change waits for a button.
import { type OfficeFilter, STAGES, TARGETS, type Target, type UserRule } from './actions.ts';
import type { TalkKind } from './llm.ts';
import {
  builtInLines,
  dayMonth,
  isMoved,
  type NoDeal,
  noDealOf,
  noteWithDeals,
  notMovedText,
  PHRASE_KEYS,
  PHRASES,
  type Plan,
  type PlanItem,
  ruleLine,
  type Said,
  settingLine,
  shortOffice,
  type Wording,
} from './messages.ts';
import { fullMatch, nameWords } from './names.ts';
import type { Task } from './resolve.ts';
import type { Setting, WaitRow } from './store.ts';
import { splitLines } from './text.ts';

/** The last plan is younger than this, the turns of the talk younger than that. */
export const TALK_PLAN_MS = 24 * 3600 * 1000;
export const TALK_TURNS_MS = 2 * 3600 * 1000;
export const TALK_TURNS = 6;
export const MAX_REPLY = 600;

/** Where a person of the last plan is: an item (by its deal), «Без изменений», a question or «Ждут ОС». */
export type TalkAt =
  | { plan: number; deal: string }
  | { plan: number; unchanged: number }
  | { question: number }
  | { waiting: number };

/** What «Ждут ОС» keeps about a person (fix round 05b): enough to answer «почему?» and to search again. */
export interface WaitData {
  fio: string;
  reason: 'noDeal' | 'question';
  block: string;
  task: Omit<Task, 'target'>;
  /** the stage of the case or of the question */
  target?: Target;
  /** a question: its reason */
  why?: string;
  teach?: boolean;
}

/** The same person by the name: the same words, or a full match of §6. */
export const samePerson = (a: string, b: string): boolean => {
  const x = nameWords(a);
  const y = nameWords(b);
  return (x.length > 0 && x.join(' ') === y.join(' ')) || fullMatch(x, y);
};

/** One person of the last plan as the talk sees it. The number is the place in the list, from 1. */
export interface TalkPerson {
  fio: string;
  /** what the bot wants or did, in plain words */
  line: string;
  /** only for a question: the text about the person */
  quote?: string;
  at: TalkAt;
  /** the search with another stage: the phones, the offices named in the message, the people of the message */
  task: Omit<Task, 'target'>;
  /** the quote for «Всегда так» */
  block: string;
  /** the stage the plan wants for the person and whether the deal is moved (or may be) already */
  target?: Target;
  moved?: boolean;
  /** the stage of «same» (fix round 05b): of the item, of the case of «Без изменений», of the question */
  same?: Target;
  /** no stage yet: the stage question is asked again, with this reason */
  ask?: { why: string; teach?: boolean };
  /** «не нашёл сделку» of «Без изменений»: the example of a new wording is shown on such a person */
  noDeal?: NoDeal;
}

/** A question as the talk needs it; the rest of it stays in the bot. */
export interface TalkQuestion {
  fio?: string;
  why?: string;
  block: string;
  target?: Target;
  teach?: boolean;
  options: { next: Task | null }[];
}

const stageName = (id: string): string => STAGES[id as keyof typeof STAGES] ?? id;

/** The offices named in the message, not those of the built-in table or of a rule. */
export const namedOffices = (task: Pick<Task, 'offices' | 'officesOf'>): OfficeFilter[] =>
  task.officesOf ? [] : task.offices;

const NO_SAID: Said = { phones: [], offices: [], block: '' };

function itemLine(item: PlanItem): string {
  const r = item.result;
  const notes = [...item.notes, ...(item.rule === undefined ? [] : [`по правилу ${item.rule}`])];
  const rest = notes.length > 0 ? `; ${notes.join('; ')}` : '';
  if (!r) {
    const now = `сейчас ${stageName(item.deal.stage)}, офис ${shortOffice(item.deal.office)}`;
    return `хочу перевести в ${STAGES[item.target]}, ${now}${rest}`;
  }
  if (r.is === 'moved') return `переведено в ${STAGES[item.target]}${rest}`;
  if (r.is === 'movedOn') {
    return `переведено в ${STAGES[item.target]}, после перевода сделка в стадии ${stageName(r.stage)}${rest}`;
  }
  return `не переведено: ${notMovedText(r, item, stageName)}${rest}`;
}

/**
 * The people of the plan of the last message and of the plans that came from it (answers, changes),
 * then the questions. An answered question is left out when its person is in a later plan.
 */
export function talkPeople(
  plans: { id: number; plan: Plan }[],
  questions: { id: number; data: TalkQuestion; answered: boolean }[],
): TalkPerson[] {
  const people: TalkPerson[] = [];
  const message = plans.find((p) => p.plan.message)?.plan.message ?? [];
  for (const { id, plan } of plans) {
    const names = plan.message ?? message;
    const task = (fio: string, said: Said) => ({
      fio,
      phones: said.phones,
      offices: said.offices,
      message: names,
    });
    for (const target of TARGETS) {
      for (const item of plan.items.filter((i) => i.target === target)) {
        const said = item.said ?? NO_SAID;
        people.push({
          fio: item.fio,
          line: itemLine(item),
          at: { plan: id, deal: item.deal.id },
          task: task(item.fio, said),
          block: said.block,
          target: item.target,
          // «не знаю, перевелась ли сделка»: it may be moved, so it is not taken out of the plan.
          moved: isMoved(item) || item.result?.is === 'unknown',
          same: item.target,
        });
      }
    }
    plan.unchanged.forEach((u, i) => {
      const said = u.said ?? NO_SAID;
      const deals = (u.deals ?? []).map((d) => `${shortOffice(d.office)}, ${stageName(d.stage)}`);
      const card = u.crmName ? ` (в CRM: ${u.crmName})` : '';
      people.push({
        fio: u.fio,
        line: `без изменений: ${noteWithDeals(u.note, deals)}${card}`,
        at: { plan: id, unchanged: i },
        task: task(u.fio, said),
        block: said.block,
        ...(u.target ? { same: u.target } : { ask: { why: u.note } }),
        ...(noDealOf(u) && { noDeal: noDealOf(u) }),
      });
    });
  }
  for (const { id, data, answered } of questions) {
    const fio = data.fio ?? '';
    const next = data.options.find((o) => o.next)?.next;
    if (!fio || !next) continue; // «Кто это?»: nobody to change
    if (answered && people.some((p) => p.fio === fio)) continue;
    const want = data.target ? ` Хочу перевести в ${STAGES[data.target]}.` : '';
    people.push({
      fio,
      line: answered
        ? `был вопрос: ${data.why ?? ''} На него уже ответили.`
        : `вопрос: ${data.why ?? ''}${want}`,
      ...(!answered && data.block && { quote: data.block }),
      at: { question: id },
      task: { fio, phones: next.phones, offices: namedOffices(next), message: next.message ?? message },
      block: data.block,
      ...(data.target
        ? { same: data.target }
        : { ask: { why: data.why ?? '', ...(data.teach && { teach: true }) } }),
    });
  }
  return people;
}

/** At most this many «Ждут ОС» go to the talk, the newest: every entry carries its quote. */
const MAX_TALK_WAITING = 30;

/** «Ждут ОС» as the talk reads it, without the people of the last plan. The rows come oldest first. */
export function waitingPeople(rows: WaitRow<WaitData>[], plan: { fio: string }[]): TalkPerson[] {
  return rows
    .filter((r) => !plan.some((p) => samePerson(p.fio, r.data.fio)))
    .slice(-MAX_TALK_WAITING)
    .map(({ id, at, data }) => ({
      fio: data.fio,
      line: `ждёт ОС с ${dayMonth(at)}: ${data.reason === 'noDeal' ? 'не нашёл сделку' : `вопрос без ответа: ${data.why ?? ''}`}`,
      ...(data.block && { quote: data.block }),
      at: { waiting: id },
      task: data.task,
      block: data.block,
      ...(data.target
        ? { same: data.target }
        : { ask: { why: data.why ?? '', ...(data.teach && { teach: true }) } }),
    }));
}

type Shown = { fio: string; line: string; quote?: string };
const numbered = (people: Shown[], from: number): string[] =>
  people.flatMap((p, i) => [
    `${from + i + 1}. ${p.fio}: ${p.line}`,
    ...(p.quote ? ['Текст о человеке:', ...splitLines(p.quote).map((l) => `> ${l}`)] : []),
  ]);

/**
 * The plan as the talk reads it. `null`: no plan younger than a day. «Ждут ОС» follows, numbered after
 * the people of the plan (fix round 05b).
 */
export function planSection(people: Shown[] | null, mode: string, waiting: Shown[] = []): string {
  const plan =
    people === null
      ? 'Последний план\nЗа последние сутки плана нет.'
      : ['Последний план', ...numbered(people, 0), mode].join('\n');
  if (waiting.length === 0) return plan;
  const list = ['Ждут ОС (с прошлых сообщений)', ...numbered(waiting, people?.length ?? 0)].join('\n');
  return `${plan}\n\n${list}`;
}

/** The rules and hints with numbers, the settings and the built-in rules, as `/rules` shows them. */
export function rulesSection(rules: UserRule[], settings: Setting[]): string {
  const own = rules.map((r) =>
    r.kind === 'hint' ? `Подсказка ${r.id}: ${r.when}` : `Правило ${r.id}: ${ruleLine(r)}`,
  );
  return [
    'Правила пользователя',
    ...(own.length > 0 ? own : ['Своих правил пока нет.']),
    ...(settings.length > 0
      ? ['', 'Настройки', ...settings.map((s) => `Настройка ${s.id}: ${settingLine(s)}`)]
      : []),
    '',
    'Встроенные правила',
    ...builtInLines(),
  ].join('\n');
}

/** The phrases the user may word himself (fix round 05b): the key, the default and the text now. */
export function phrasesSection(w: Wording): string {
  return [
    'Тексты бота, которые можно изменить',
    ...PHRASE_KEYS.map((key) => {
      const now = w[key];
      return `- ${key}: «${PHRASES[key]}»${now !== undefined && now !== PHRASES[key] ? `, сейчас «${now}»` : ''}`;
    }),
  ].join('\n');
}

/** The user message of the talk. The texts of the talk are the oldest first. */
export function talkRequest(o: {
  can: string;
  rules: string;
  phrases: string;
  plan: string;
  turns: { who: 'user' | 'bot'; text: string }[];
  text: string;
}): string {
  const turns = o.turns.map((t) => `${t.who === 'user' ? 'Пользователь' : 'Бот'}: ${t.text}`);
  return [
    o.can,
    o.rules,
    o.phrases,
    o.plan,
    ...(turns.length > 0 ? [['Разговор', ...turns].join('\n')] : []),
    `Новый текст пользователя:\n${o.text}`,
  ].join('\n\n');
}

// «не перевёл» says that nothing was done: that is allowed.
const CLAIM = /(?<!не\s)(?:перев[её]л|переведено|сохранил|запомнил|удалил)/iu;

/** The word of a reply that says something was done, if there is one. Only code says what was done. */
export function claimIn(kind: TalkKind, reply: string): string | undefined {
  if (kind !== 'answer' && kind !== 'ask' && kind !== 'cannot') return undefined;
  return reply.match(CLAIM)?.[0];
}

/** At most 600 characters, cut at the end of a sentence. */
export function cutReply(reply: string): string {
  const text = reply.trim();
  if (text.length <= MAX_REPLY) return text;
  const part = text.slice(0, MAX_REPLY);
  const end = Math.max(...['.', '!', '?', '…'].map((c) => part.lastIndexOf(c)));
  return end > 0 ? part.slice(0, end + 1) : `${part.slice(0, MAX_REPLY - 1)}…`;
}
