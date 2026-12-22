// The report for the owner, made from the journal (SPEC §7): node src/report.ts [days]
// The journal holds texts of the user: the report goes only to the chat and to the terminal, never to the logs.
import { pathToFileURL } from 'node:url';
import { TEXT } from './messages.ts';
import { type JournalEntry, Store } from './store.ts';

const DAY_MS = 24 * 3600 * 1000;
/** The days of the report are Moscow days, whatever the clock of the server says. */
const MOSCOW_MS = 3 * 3600 * 1000;
const DEFAULT_DAYS = 2;
const MAX_DAYS = 30;
const MAX_LIST = 15;
const LIMIT = 4096;

/** `/report 7` → 7; nothing or a wrong number → 2. */
export function reportDays(arg: string | undefined): number {
  const n = Number(arg);
  return Number.isInteger(n) && n >= 1 && n <= MAX_DAYS ? n : DEFAULT_DAYS;
}

const since = (days: number, now: number): number =>
  Math.floor((now + MOSCOW_MS) / DAY_MS) * DAY_MS - MOSCOW_MS - (days - 1) * DAY_MS;

function date(at: number): string {
  const d = new Date(at + MOSCOW_MS);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getUTCDate())}.${two(d.getUTCMonth() + 1)}`;
}

const plural = (n: number, one: string, few: string, many: string): string =>
  n % 10 === 1 && n % 100 !== 11
    ? one
    : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)
      ? few
      : many;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const oneLine = (text: string): string => text.replace(/\r\n|[\n\r\u2028\u2029]/g, '\\n');
/** «Сделка есть, но не там, где я искал: офис 1_.» → «Сделка есть, но не там, где я искал» */
const head = (reason: string): string => {
  const text = (reason.split(':')[0] ?? '').replace(/[.…]+$/, '').trim() || 'Без причины';
  return OLD_REASONS[text] ?? text;
};
/** Reasons of old journal entries, counted together with the text that replaced them. */
const OLD_REASONS: Record<string, string> = {
  'Это общая сделка, основного в сообщении нет': TEXT.shared.replace(/\.$/, ''),
};

/** The kinds of the talk (phase 05) in the order of the report. */
const TALK_KINDS: [string, string][] = [
  ['work', 'рабочее сообщение'],
  ['answer', 'ответ'],
  ['change', 'поправка плана'],
  ['rule', 'правило'],
  ['wording', 'текст бота'],
  ['ask', 'переспросил'],
  ['cannot', 'не умею'],
];

/** The newest lines of a list and how many are left out. */
function newest(lines: string[]): string[] {
  const rest = lines.length - MAX_LIST;
  return rest > 0 ? [...lines.slice(-MAX_LIST), `• ещё ${rest}`] : lines;
}

const RULE_VERBS: Record<string, [string, string]> = {
  saved: ['сохранено', 'сохранена'],
  deleted: ['удалено', 'удалена'],
  off: ['выключено', 'выключена'],
  on: ['включено', 'включена'],
  offices: ['изменено', 'изменена'],
};

const LESSON_OUTCOMES: Record<string, string> = {
  cannot: 'не умею',
  unclear: 'не понял',
  name: 'в правило попало имя человека',
  long: 'правило слишком длинное',
  limit: 'слишком много правил',
  failed: 'сбой',
  cancelled: 'отменено',
  unconfirmed: 'не подтверждено',
};

function changeLine({ at, kind, data }: JournalEntry): string {
  const line = str(data.line);
  if (kind === 'setting') {
    const name = `настройка ${num(data.setting)}`;
    return `• ${date(at)} ${data.change === 'deleted' ? `удалена ${name}` : name}: ${line}`;
  }
  const [rule = '', hint = ''] = RULE_VERBS[str(data.change)] ?? [];
  const name = data.hint === true ? `${hint} подсказка` : `${rule} правило`;
  return `• ${date(at)} ${name.trim()} ${num(data.rule)}: ${line}`;
}

function lessonLine({ at, data }: JournalEntry): string {
  const from = data.from === 'always' ? `«Всегда так», ${str(data.stage)}: ` : '';
  const reason = str(data.reason).trim();
  const outcome = LESSON_OUTCOMES[str(data.outcome)] ?? str(data.outcome);
  return `• ${date(at)} ${from}«${oneLine(str(data.text))}» → ${outcome}${reason ? `: ${reason}` : ''}`;
}

function problemLine({ at, data }: JournalEntry): string {
  const plan = data.plan as { people?: unknown } | undefined;
  const n = num(plan?.people);
  const about = plan ? `, план на ${n} ${plural(n, 'человека', 'человека', 'человек')}` : '';
  return `• ${date(at)}${about}: «${oneLine(str(data.text))}»`;
}

/** «Ждут ОС» (fix round 05b): added in these days, taken out (a result, or «не жди»), dropped after 14 days. */
function waited(entries: JournalEntry[]): string[] {
  if (entries.length === 0) return [];
  const n = (...changes: string[]) => entries.filter((e) => changes.includes(str(e.data.change))).length;
  return [`Ждут ОС: ${n('added')} (снято: ${n('left', 'out')}, истекло: ${n('expired')})`];
}

/** Plain text, in parts of at most 4096 characters. Joined with a line break they are the whole report. */
export function renderReport(entries: JournalEntry[], days: number, now: number): string[] {
  const from = date(since(days, now));
  const to = date(now);
  const title = `Отчёт за ${days} ${plural(days, 'день', 'дня', 'дней')} (${from === to ? to : `${from}–${to}`})`;
  if (entries.length === 0) return [`${title}\n\nЗа это время ничего не было.`];
  const of = (kind: string): JournalEntry[] => entries.filter((e) => e.kind === kind);
  const sum = (list: JournalEntry[], field: string): number =>
    list.reduce((total, e) => total + num(e.data[field]), 0);

  const messages = of('message');
  const failures = of('failure');
  const failed = (where: string): number => failures.filter((f) => f.data.where === where).length;
  const moves = of('move');
  const undos = of('undo');
  const auto = moves.filter((m) => m.data.how === 'auto');
  // Only when the bot has moved something: in the trial mode the report is as before.
  const moved =
    moves.length + undos.length > 0
      ? [
          `Переведено: ${sum(moves, 'moved')} (авто ${sum(auto, 'moved')}) · возвращено: ${sum(undos, 'returned')} · не удалось: ${sum(moves, 'notMoved')}`,
        ]
      : [];
  const sections: string[][] = [
    [
      title,
      '',
      `Сообщений: ${messages.length}, из них таблиц ${messages.filter((m) => m.data.table === true).length}. Людей: ${sum(messages, 'people')}`,
      `В план: ${sum(messages, 'items')} · без изменений: ${sum(messages, 'unchanged')} · не найдено в CRM: ${sum(messages, 'notFound')} · вопросов: ${sum(messages, 'questions')}`,
      ...moved,
      ...waited(of('wait')),
      `Сбои: нейросеть ${failed('llm')}, Битрикс24 ${failed('bitrix')}, другое ${failures.length - failed('llm') - failed('bitrix')}`,
    ],
  ];
  const section = (name: string, lines: string[]): void => {
    if (lines.length > 0) sections.push([name, ...lines]);
  };

  const answers = new Map(of('answer').map((a) => [num(a.data.question), str(a.data.label)]));
  const answerOf = (question: JournalEntry): string =>
    answers.get(num(question.data.question)) ?? 'без ответа';
  const questions = of('question');
  const reasons = new Map<string, Map<string, number>>();
  for (const q of questions) {
    const counts = reasons.get(head(str(q.data.reason))) ?? new Map<string, number>();
    counts.set(answerOf(q), (counts.get(answerOf(q)) ?? 0) + 1);
    reasons.set(head(str(q.data.reason)), counts);
  }
  const total = (counts: Map<string, number>): number => [...counts.values()].reduce((a, b) => a + b, 0);
  section(
    'Вопросы',
    [...reasons]
      .sort((a, b) => total(b[1]) - total(a[1]))
      .map(([reason, counts]) => {
        // «без ответа» goes last.
        const given = [...counts].sort(
          (a, b) => Number(a[0] === 'без ответа') - Number(b[0] === 'без ответа'),
        );
        return `• ${reason}: ${total(counts)}. Ответы: ${given.map(([label, n]) => `${label} ${n}`).join(', ')}`;
      }),
  );
  section(
    'Правила и настройки',
    newest([...of('rule'), ...of('setting')].sort((a, b) => a.at - b.at).map(changeLine)),
  );
  section(
    'Режим',
    newest(
      of('mode').map(
        (e) =>
          `• ${date(e.at)} ${e.data.mode === 'auto' ? 'включён авторежим' : 'возвращён режим по кнопке'}`,
      ),
    ),
  );
  section(
    'Уроки, которые не получились',
    newest(
      of('lesson')
        .filter((l) => l.data.outcome !== 'saved')
        .map(lessonLine),
    ),
  );
  section('Что-то не так', newest(of('problem').map(problemLine)));
  section(
    'Не понял сообщение',
    newest(of('not_understood').map((e) => `• ${date(e.at)} «${oneLine(str(e.data.text))}»`)),
  );
  const talks = of('talk');
  const byKind = TALK_KINDS.flatMap(([kind, name]) => {
    const list = talks.filter((e) => e.data.kind === kind);
    const confirmed = list.filter((e) => e.data.confirmed === true).length;
    const more = kind === 'change' || kind === 'wording' ? ` (подтверждено ${confirmed})` : '';
    return list.length > 0 ? [`${name} ${list.length}${more}`] : [];
  });
  section(
    'Разговор',
    talks.length > 0
      ? [
          [`Текстов: ${talks.length}`, ...byKind].join(' · '),
          ...newest(
            talks
              .filter((e) => e.data.kind === 'cannot' || e.data.kind === 'ask')
              .map((e) => {
                const name = e.data.kind === 'cannot' ? 'не умею' : 'переспросил';
                return `• ${date(e.at)} ${name}: «${oneLine(str(e.data.text))}»`;
              }),
          ),
        ]
      : [],
  );
  section(
    'О чём спрашивал «не понял, что с человеком»',
    newest(
      questions
        .filter((q) => q.data.unknown === true)
        .map((q) => `• «${oneLine(str(q.data.quote))}» → ${answerOf(q)}`),
    ),
  );

  const parts: string[] = [];
  let current = '';
  for (const line of sections
    .map((s) => s.join('\n'))
    .join('\n\n')
    .split('\n')) {
    if (current && current.length + 1 + line.length > LIMIT) {
      parts.push(current);
      current = line;
    } else current = current ? `${current}\n${line}` : line;
  }
  return [...parts, current];
}

export const report = (store: Store, days: number, now = Date.now()): string[] =>
  renderReport(store.journal(since(days, now)), days, now);

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dbPath = process.env.DB_PATH;
  if (!dbPath) throw new Error('Usage: DB_PATH=<db> node src/report.ts [days]');
  // Read-only: the bot goes on working with the same file.
  const store = new Store(dbPath, Date.now, true);
  console.log(report(store, reportDays(process.argv[2])).join('\n'));
  store.close();
}
