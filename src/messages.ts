// Texts the user sees (SPEC §7). Change them only together with the specification.
import {
  type Action,
  BUILT_IN,
  EVENTS,
  type Event,
  MAX_RULE_TEXT,
  MAX_RULES,
  type OfficeFilter,
  type OfficesOf,
  type RuleAction,
  STAGES,
  TARGETS,
  type Target,
  type UserRule,
} from './actions.ts';
import type { Deal } from './bitrix.ts';
import { isPatronymic, lastNameOf, nameWords } from './names.ts';
import type { Setting } from './store.ts';
import { clean, norm, splitLines, wordSet } from './text.ts';

/**
 * Phrases the user may word himself (fix round 05b, SPEC §7): the facts (who, which deal, which stage)
 * stay with code, only the words change. A `{name}` is filled in by code and must stay in the text.
 */
export const PHRASES = {
  not_found: 'не нашёл сделку: такого человека в CRM нет',
  no_deal: 'не нашёл сделку',
  other_stages: 'не нашёл сделку в ПРИГЛАШЕН или ЕДЕТ, есть:',
  shared: '{fio} — дополнительный соискатель в сделке: {main}, своей сделки нет.',
  already: 'уже {stage}',
  unchanged: 'Без изменений',
  waiting: 'Ждут ОС (с прошлых сообщений)',
  unknown: 'Не понял, что с человеком: об этом не сказано или сказано противоречиво.',
  elsewhere: 'Сделка есть, но не там, где я искал: {offices}.',
  want: 'Хочу перевести в {stage}.',
  nothing_to_move: 'Переводить нечего.',
  will_move: 'Переведу {n}, вопросов: {q}',
} as const;
export type PhraseKey = keyof typeof PHRASES;
export const PHRASE_KEYS = Object.keys(PHRASES) as PhraseKey[];
/** The phrases the user has worded himself (settings of kind `text`). */
export type Wording = Partial<Record<PhraseKey, string>>;
export const MAX_PHRASE = 150;

export const isPhraseKey = (key: string): key is PhraseKey => Object.hasOwn(PHRASES, key);
const SLOT = /\{([^{}]*)\}/g;
const slotsOf = (text: string): string[] => [...text.matchAll(SLOT)].map((m) => m[1] ?? '');
/** The text of a phrase now: the user's, else the default. */
export const phraseText = (w: Wording, key: PhraseKey): string => w[key] ?? PHRASES[key];

/** The phrase with the values. Not escaped. */
export const phrase = (w: Wording, key: PhraseKey, values: Record<string, string> = {}): string =>
  phraseText(w, key).replace(SLOT, (all, name: string) => values[name] ?? all);

/** The same for HTML: the words of the phrase are escaped, the values are HTML already. */
export const phraseHtml = (w: Wording, key: PhraseKey, html: Record<string, string> = {}): string =>
  phraseText(w, key)
    .split(/(\{[^{}]*\})/)
    .map((part) => {
      const name = part.match(/^\{([^{}]*)\}$/)?.[1];
      return name !== undefined && name in html ? (html[name] ?? '') : esc(part);
    })
    .join('');

/** Why a new text of a phrase cannot be saved, or undefined when it can. Not escaped. */
export function wordingProblem(key: PhraseKey, text: string): string | undefined {
  const slots = slotsOf(PHRASES[key]);
  const list = slots.map((s) => `{${s}}`).join(' и ');
  if (!text.trim()) return 'Не получилось: текст пустой.';
  if (/[<>]/.test(text)) return 'Не получилось: в тексте не должно быть знаков < и >.';
  if (text.length > MAX_PHRASE) return `Не получилось: текст длиннее ${MAX_PHRASE} знаков.`;
  const missing = slots.filter((s) => !text.includes(`{${s}}`));
  if (missing.length > 0) return `Не получилось: в тексте должно остаться ${list}.`;
  const braces = text.replace(SLOT, (all, name: string) => (slots.includes(name) ? '' : all));
  if (/[{}]/.test(braces)) {
    return slots.length > 0
      ? `Не получилось: в фигурных скобках можно писать только ${list}.`
      : 'Не получилось: в этом тексте не должно быть фигурных скобок.';
  }
  return undefined;
}

/** «Понял так:» of a new wording; `example` is a line about a person of the last plan. Not escaped. */
export const wordingLine = (key: PhraseKey, text: string): string =>
  `вместо «${PHRASES[key]}» писать «${text}»`;

export const TEXT = {
  help: `Я читаю рабочие сообщения и таблицы, нахожу людей в Битрикс24 и показываю, какие сделки перевёл бы.

Что прислать
• сообщение из рабочей группы: перешлите или скопируйте
• таблицу Excel или CSV
• короткую команду: «Петренко Олег мск2 не оформлен»

Что я отвечу
• план: кого и в какую стадию
• вопросы, если что-то непонятно: нажмите кнопку под вопросом

Можно писать мне обычными словами: спросить про последний план, поправить его или объяснить, как делать.

Как научить новому
• напишите «Запомни: …» или нажмите /rule
• после ответа на вопрос нажмите «Всегда так»
• свои правила: /rules

Если что-то не так
• нажмите «Что-то не так» под планом и напишите, что именно
• или напишите /problem

Сейчас пробный режим: сделки я не двигаю.
Картинки, PDF и Word пока не читаю.`,
  queued: '⏳ В очереди…',
  readingText: '⏳ Читаю сообщение…',
  readingTable: '⏳ Читаю таблицу…',
  badFile: 'Не могу прочитать такой файл. Пришлите текст или таблицу Excel.',
  captionIgnored: 'Подпись к файлу не читаю. Если она важна, пришлите её отдельным сообщением.',
  llmDown: 'Нейросеть сейчас не отвечает. Попробуйте позже.',
  llmRejected: 'Нейросеть не принимает запрос. Проверьте ключ и баланс в Yandex Cloud.',
  llmBusy: 'Слишком много запросов к нейросети. Попробуйте через несколько минут.',
  bitrixDown: 'Битрикс24 сейчас не отвечает. Попробуйте позже.',
  bitrixSlow: 'Битрикс24 отвечает слишком медленно. Попробуйте позже.',
  bitrixDenied: 'Битрикс24 не принимает вебхук бота. Его могли удалить или изменить.',
  failed: 'Что-то пошло не так, сообщение не обработано. Пришлите его ещё раз.',
  answerFailed: 'Что-то пошло не так. Нажмите кнопку ещё раз.',
  nobody: 'Не нашёл в сообщении людей.',
  nobodyTyped: `Не понял это сообщение: людей в нём не нашёл.
• рабочее сообщение или таблицу просто перешлите мне
• научить новому: /rule
• сообщить об ошибке: /problem`,
  wrong: 'Что-то не так',
  problemHowTo: 'Напишите одним сообщением, что не так. Я добавлю это в список доработок.',
  problemSaved: 'Записал в список доработок.',
  cardAlways: 'Да, и всегда считать так',
  cardOnce: 'Да, только сейчас',
  cardNever: 'Нет, такие карточки не трогать',
  nothingToMove: PHRASES.nothing_to_move,
  trial: 'Пробный режим: сделки не двигаю.',
  modeButton: 'Режим: по кнопке.',
  modeAuto: 'Режим: авто.',
  modeIsButton: 'Сейчас: по кнопке. Я показываю план и жду «Перевести».',
  modeIsAuto: 'Сейчас: авторежим. Перевожу сам, если полностью уверен.',
  modeAsk:
    'В авторежиме я сам перевожу сделки, в которых полностью уверен, без кнопки. Вопросы задаю как раньше. Включить?',
  modeTurnOn: 'Включить авторежим',
  modeYes: 'Да, включить',
  modeNo: 'Нет',
  modeBack: 'Вернуть кнопку',
  planExpired: 'План устарел, пришлите сообщение ещё раз.',
  movingNow: 'Уже перевожу.',
  movedAlready: 'Уже переведено.',
  undo: 'Вернуть как было',
  undoYes: 'Да, вернуть',
  undoNo: 'Нет',
  undoCancelled: 'Хорошо, не возвращаю.',
  undoingNow: 'Уже возвращаю.',
  undoneAlready: 'Уже возвращено.',
  undoLate: 'Прошло больше суток, вернуть уже нельзя.',
  answered: 'Уже отвечено.',
  expired: 'Вопрос устарел, пришлите сообщение ещё раз.',
  invented: 'Не понял, о ком здесь речь. Проверьте это сообщение сами.',
  notFound: PHRASES.not_found,
  noDeal: PHRASES.no_deal,
  otherStages: PHRASES.other_stages,
  changed: 'сделка с тех пор изменилась, не двигаю',
  tooMany: 'слишком много однофамильцев в CRM, проверьте сами',
  applicant: 'В сделке есть соискатель, которого не было в ваших сообщениях:',
  shared: 'Дополнительный соискатель в чужой сделке, своей сделки нет.',
  unknown: PHRASES.unknown,
  lostRow: 'Не смог прочитать эту строку таблицы.',
  conflict: 'В сообщении о человеке сказано разное.',
  sameDeal: 'На одну сделку приходится несколько людей с разными стадиями.',
  skip: 'Пропустить',
  force: 'Перевести всё равно',
  readingRule: '⏳ Разбираю правило…',
  ruleHowTo: `Напишите одним сообщением, чему научить. Например:
• в таблице статус «вышел на линию» значит работает
• выезд на Спортмастер это мск2, оформлен
• в таблицах подрядчика статус стоит в колонке «Итог»`,
  tooManyRules: `Уже ${MAX_RULES} правил и подсказок, больше нельзя. Выключите или удалите лишние: /rules`,
  ruleWithName: 'Не получилось записать правило без имени человека. Напишите его сами: «Запомни: …»',
  ruleTooLong: `Правило получилось длиннее ${MAX_RULE_TEXT} знаков. Напишите короче.`,
  lessonFailed: 'Что-то пошло не так, правило не сохранено. Пришлите его ещё раз.',
  notSaved: 'Правило не сохранено.',
  previewTitle: 'На ваших прошлых сообщениях изменилось бы:',
  previewNone: 'На прошлых сообщениях ничего бы не изменилось.',
  remember: 'Запомнить',
  cancel: 'Отмена',
  cancelled: 'Отменено, ничего не сохранил.',
  teachOffer: 'Делать так всегда, когда написано так же?',
  onlyNow: 'Только сейчас',
  always: 'Всегда так',
  onlyNowDone: 'Хорошо, только в этот раз.',
  noRules: 'Своих правил пока нет. Чтобы научить, нажмите /rule.',
  switchOff: 'Выключить',
  switchOn: 'Включить',
  remove: 'Удалить',
  removeAsk: 'Удалить насовсем?',
  removeYes: 'Да, удалить',
  removeNo: 'Нет',
  talkUnclear: 'Не понял, что сделать. Напишите иначе или нажмите /help.',
  talkNotInPlan: 'Не нашёл этого человека в последнем плане. Перешлите сообщение про этого человека.',
  nameHowTo: 'Напишите фамилию и имя, как в CRM.',
  cannotTalk: 'Пока так не умею, записал на доработку.',
  waitQuestion: 'вопрос без ответа',
  waitNone: 'Сейчас никого не жду.',
  stopWaiting: 'не ждать ОС',
  wordingSaved: 'Изменить или вернуть как было: /rules',
  changeTitle: 'Понял так:',
  changeYes: 'Да, так',
  changeNo: 'Нет',
  leaveOut: 'не трогать',
  /** a plan message that is left over after a person was taken out of a long plan */
  planAbove: 'План выше.',
};

/**
 * A line of «Понял так:» (phase 05). `was`: the stage the plan wanted for the person; `name`: how to search
 * the person in CRM (fix round 05b); `stage` null: no stage yet, the bot asks it. Not escaped.
 */
export function changeLine(fio: string, stage: Target | 'out' | null, was?: Target, name?: string): string {
  const to =
    stage === null || stage === 'out'
      ? ''
      : `${STAGES[stage]}${was && was !== stage ? ` вместо ${STAGES[was]}` : ''}`;
  const what =
    stage === 'out'
      ? TEXT.leaveOut
      : name
        ? [`искать в CRM как «${name}»`, ...(to ? [to] : [])].join(', ')
        : to;
  return `• ${fio}: ${what}`;
}
/** After «Да, так» for a new stage: the same offer as after a question, with the person. Not escaped. */
export const teachOfferFor = (fio: string, target: Target): string =>
  `${fio} → ${STAGES[target]}. ${TEXT.teachOffer}`;
/** After «Да, так» for a person whose deal is moved already. Not escaped. */
export const movedAlready = (fio: string): string =>
  `${fio}: уже переведено, вернуть можно кнопкой «Вернуть как было» под результатом.`;

/** `off`: the owner has not switched the moves on (`MOVES_ENABLED`). The other two the user switches himself. */
export type Mode = 'off' | 'button' | 'auto';

/** The line under every plan and the first line of the help. */
export const modeLine = (mode: Mode): string =>
  mode === 'off' ? TEXT.trial : mode === 'auto' ? TEXT.modeAuto : TEXT.modeButton;

export const helpText = (mode: Mode): string =>
  mode === 'off'
    ? TEXT.help
    : `${modeLine(mode)}\n\n${TEXT.help
        .replace('показываю, какие сделки перевёл бы', 'перевожу их сделки в нужную стадию')
        .replace('Сейчас пробный режим: сделки я не двигаю.', 'Сменить режим: /mode')}`;

/** The menu of the bot. `/mode` is there only when the moves are switched on. */
export const commands = (movesEnabled: boolean) => [
  { command: 'help', description: 'Как пользоваться' },
  { command: 'rule', description: 'Научить новому' },
  { command: 'rules', description: 'Мои правила' },
  ...(movesEnabled ? [{ command: 'mode', description: 'Режим' }] : []),
  { command: 'wait', description: 'Ждут ОС' },
  { command: 'problem', description: 'Сообщить о проблеме' },
  { command: 'report', description: 'Отчёт' },
];

const sentence = (s: string): string => `${s.trim().replace(/[.!…]+$/, '')}.`;
/** No name of a person: the owner sees it in the report, and at once with `OWNER_USER_ID`. */
export const cannotLearn = (reason: string): string =>
  `Этого я пока не умею${reason.trim() ? `: ${sentence(reason)}` : '.'} Добавил в список доработок.`;
// «Бот не умеет …», «Я пока не могу …»: only says again what the user asked.
const ONLY_CANNOT = /^(?:бот|я)?\s*(?:пока\s+)?(?:так\s+)?не\s+(?:умеет|умею|может|могу)(?![\p{L}])/iu;
/**
 * The talk cannot do it (fix round 05b): the reply of the LLM stays in front only when it adds something,
 * not when it repeats the request. Not escaped.
 */
export function cannotTalk(reply: string, request: string): string {
  const text = reply.trim();
  const repeats = !text || ONLY_CANNOT.test(text) || norm(text).includes(norm(request.trim()));
  return repeats ? TEXT.cannotTalk : `${sentence(text)} ${TEXT.cannotTalk}`;
}

export type OwnerKind = 'cannot' | 'unclear' | 'not_understood' | 'problem';
const OWNER_KINDS: Record<OwnerKind, string> = {
  cannot: 'не умею',
  unclear: 'не понял урок',
  not_understood: 'не понял сообщение',
  problem: 'что-то не так',
};
/** The message to the owner about what a user could not do. Plain text, escaped. */
export const ownerNotice = (name: string, kind: OwnerKind, text: string, answer?: string): string =>
  [`${name}: ${OWNER_KINDS[kind]}`, `«${text.slice(0, 500)}»`, ...(answer ? [`Ответ бота: ${answer}`] : [])]
    .map(esc)
    .join('\n');
export const unclearLesson = (reason: string): string =>
  `Не понял правило${reason.trim() ? `: ${sentence(reason)}` : '.'} Ничего не сохранил. Напишите его другими словами.`;
export const previewing = (done: number, total: number): string =>
  `⏳ Проверяю на прошлых сообщениях: ${done} из ${total}…`;

export const officesText = (offices: OfficeFilter[]): string =>
  offices.length > 0 ? `офис ${offices.join(' или ')}` : 'любой офис';
const doesText = (action: RuleAction, offices: OfficeFilter[]): string =>
  action === 'ask'
    ? 'всегда спрашивать'
    : action === 'nothing'
      ? 'ничего не делать'
      : `${STAGES[action]}, ${officesText(offices)}`;

/** A rule in plain words. Not escaped. */
export const ruleLine = (rule: Omit<UserRule, 'id'>): string =>
  rule.action === null
    ? `подсказка: ${rule.when}`
    : `если ${rule.when} → ${doesText(rule.action, rule.offices)}`;

const ruleName = (rule: UserRule): string => `${rule.kind === 'hint' ? 'Подсказка' : 'Правило'} ${rule.id}`;
const people = (n: number): string =>
  n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'человека' : 'человек';
const MAX_PREVIEW = 5;

/** What the user confirms. `changes` are the people whose action would differ, already as texts. */
export function renderDraft(rule: Omit<UserRule, 'id'>, changes: string[]): string {
  const shown = changes.slice(0, MAX_PREVIEW).map((c) => `• ${esc(c)}`);
  const rest = changes.length - shown.length;
  if (rest > 0) shown.push(`• ещё ${rest} ${people(rest)}`);
  const preview = shown.length > 0 ? [TEXT.previewTitle, ...shown].join('\n') : TEXT.previewNone;
  return `Понял так:\n${esc(ruleLine(rule))}\n\n${preview}`;
}

const actionText = (a: Action | undefined): string =>
  !a
    ? 'не прочитан'
    : a.do === 'ask'
      ? 'вопрос'
      : a.do === 'nothing'
        ? 'ничего не делать'
        : [STAGES[a.target], ...(a.offices.length > 0 ? [a.offices.join(' или ')] : [])].join(', ');

/** One person whose action a new rule would change. Not escaped. */
export function previewLine(fio: string, before: Action | undefined, after: Action | undefined): string {
  const was = !before ? 'не было' : before.do === 'ask' ? 'был вопрос' : `было: ${actionText(before)}`;
  return `${fio || 'Кто-то'}: ${was} → ${actionText(after)}`;
}

export const renderSaved = (rule: UserRule): string =>
  `Запомнил, это ${ruleName(rule).toLowerCase()}:\n${esc(ruleLine(rule))}\n\nВсе правила: /rules`;

/** One message of `/rules`. */
export const renderRule = (rule: UserRule, state: 'on' | 'off' | 'deleted'): string =>
  state === 'deleted'
    ? `${ruleName(rule)}: удалено.`
    : `<b>${ruleName(rule)}</b>${state === 'off' ? ' (выключено)' : ''}\n${esc(ruleLine(rule))}`;

const SAID: Record<Event, string> = {
  departure: 'в блоке есть слово «выезд»',
  sp_assigned: '«направлен … на N смен»',
  list_sent: 'статус «Направлен на работу», «Стажировка» или «Ожидание выхода на работу»',
  list_reserve: 'статус «Резерв»',
  no_show: '«анкета есть, в офисе нет» или «никто не отозвался»',
  left: '«Покинул вахту» или «Увольнение»',
  adaptation: '«зарегистрирована адаптация»',
  set_registered: 'прямо написано «оформлен»',
  set_not_registered: 'прямо написано «не оформлен»',
  set_working: 'прямо написано «работает»',
  set_not_working: 'прямо написано «не работает»',
  transfer: 'перевод с одного объекта на другой',
  refused: 'человек отказался',
  unknown: 'непонятно, что с человеком',
};

const caseName = (of: OfficesOf): string => ('event' in of ? SAID[of.event] : `правило ${of.rule}`);

/** Under the result of the question «Сделка есть, но не там, где я искал» (SPEC §5). Not escaped. */
export const officeOffer = (of: OfficesOf, office: OfficeFilter): string =>
  'event' in of
    ? `Для случая «${SAID[of.event]}» всегда искать и в офисе ${office}?`
    : `Для правила ${of.rule} всегда искать и в офисе ${office}?`;
export const officeSaved = (of: OfficesOf, office: OfficeFilter): string =>
  `Запомнил: ${caseName(of)} → ищу также в офисе ${office}. Изменить: /rules`;

/** The answer about a word in the «Фамилия» field of a card (SPEC §6). Not escaped. */
export const cardLine = (person: string, word: string): string =>
  `В CRM есть карточка «${person}»: в поле «Фамилия» стоит слово «${word}».`;
export const cardReason = (word: string): string => `В поле «Фамилия» карточки стоит слово «${word}».`;
export const wordSaved = (word: string, value: string): string =>
  value === 'use'
    ? `Запомнил: слово «${word}» в фамилии карточки не учитываю. Изменить: /rules`
    : `Запомнил: карточки со словом «${word}» в фамилии не трогаю. Изменить: /rules`;

/** A setting in plain words. Not escaped. */
export function settingLine({ kind, key, value }: Pick<Setting, 'kind' | 'key' | 'value'>): string {
  if (kind === 'office') return `${SAID[key as Event] ?? key} → искать также в офисе ${value}`;
  if (kind === 'text') return isPhraseKey(key) ? wordingLine(key, value) : `текст «${value}»`;
  return value === 'use'
    ? `слово «${key}» в фамилии карточки не учитывать`
    : `карточки со словом «${key}» в фамилии не трогать`;
}

/** One message of `/rules`. */
export const renderSetting = (setting: Setting): string =>
  setting.state === 'deleted'
    ? `Настройка ${setting.id}: удалено.`
    : `<b>Настройка ${setting.id}</b>: ${esc(settingLine(setting))}`;

/** The table of SPEC §5 in plain words, for `/rules` and for the talk. Not escaped. */
export function builtInLines(): string[] {
  const lines = EVENTS.map((event) => {
    const rule = BUILT_IN[event];
    if (rule.do === 'ask') return `• ${SAID[event]} → спрошу`;
    if (rule.do === 'nothing') return `• ${SAID[event]} → ничего не делаю`;
    const limit = rule.onlyIfShiftsBelow;
    const when = limit === undefined ? '' : `, отработано меньше ${limit} смен`;
    const otherwise = limit === undefined ? '' : '; иначе спрошу';
    return `• ${SAID[event]}${when} → ${STAGES[rule.target]}, ${officesText(rule.offices)}${otherwise}`;
  });
  return [
    ...lines,
    '',
    'Офис, названный в сообщении, важнее офиса из правила. Ваше правило сильнее встроенного.',
  ];
}

export const renderBuiltIn = (): string =>
  ['<b>Встроенные правила</b>', ...builtInLines().map(esc)].join('\n');

export const searching = (people: number, done: number, total: number): string =>
  `⏳ Людей: ${people}. Ищу сделки: ${done} из ${total}…`;

export const portalDiffers = (names: string[]): string =>
  `В Битрикс24 изменились стадии или поля: ${names.join(', ')}. Сделки не ищу и не двигаю.`;

const STAGE_BUTTONS: Record<Target, string> = {
  '7': 'Оформлен',
  '14': 'Не оформлен',
  WON: 'Работает',
  LOSE: 'Не работает',
};
export const stageButtons = TARGETS.map((target) => ({ target, label: STAGE_BUTTONS[target] }));

const LIMIT = 4096;
const MAX_BLOCK = 700;
/** The address of the portal, taken from the webhook at the start (`setPortal`): the repository names no portal. */
let portal = 'https://portal.bitrix24.ru';
export const setPortal = (webhook: string): void => {
  portal = new URL(webhook).origin;
};

export const esc = (s: string): string =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** «2_МСК_м.Тульская [15+ Склады]» → «2_МСК» */
export const shortOffice = (office: string): string =>
  office
    .replace(/\s*\[.*$/, '')
    .replace(/_м\..*$/, '')
    .trim();

const link = (deal: Deal): string =>
  `<a href="${portal}/crm/deal/details/${encodeURIComponent(deal.id)}/">сделка</a>`;

export type StageName = (id: string) => string;

/** What happened to an item after «Перевести» or in the auto mode (SPEC §8). */
export type MoveResult =
  | { is: 'moved' }
  /** moved, but then found in a third stage: a robot of Bitrix24 may have moved it on */
  | { is: 'movedOn'; stage: string }
  /** the deal is not as the plan keeps it, so it was not touched; `stage` is '' when the deal is gone */
  | { is: 'changed'; stage: string }
  /** the update was sent or was to be sent, the deal is still in the old stage */
  | { is: 'failed' }
  /** the update was sent and Bitrix24 does not answer what became of the deal */
  | { is: 'unknown' };

export interface PlanItem {
  fio: string;
  target: Target;
  /** the deal as it was read for the plan: «Перевести» compares it with the deal of that moment */
  deal: Deal;
  /** anything the user should look at before the move; the auto mode moves only items without notes */
  notes: string[];
  /** the rule of the user that gave the stage */
  rule?: number;
  result?: MoveResult;
  said?: Said;
}

/** What the message says about a person: enough to search again with another stage (phase 05). */
export interface Said {
  /** digits */
  phones: string[];
  /** the offices named in the message, not those of a case or a rule */
  offices: OfficeFilter[];
  /** the quote of the person */
  block: string;
}

/** «не нашёл сделку» (fix round 05b): no card, no deal at all, deals only in other stages. */
export type NoDeal = 'missing' | 'noDeal' | 'otherStages';
/** The texts of plans made before fix round 05b. */
const OLD_NO_DEAL: Record<string, NoDeal> = {
  'не найден в CRM': 'missing',
  'нет подходящей сделки': 'noDeal',
  'нет сделки в ПРИГЛАШЕН или ЕДЕТ, есть: ': 'otherStages',
};

export interface Unchanged {
  fio: string;
  /** why, as the user saw it */
  note: string;
  /** what kind of «не нашёл сделку» it is; the note may be worded by the user */
  is?: NoDeal;
  deals?: Deal[];
  crmName?: string;
  said?: Said;
  /** the stage the case of §5 wanted (phase 05b: «искать как …» keeps it) */
  target?: Target;
}

/** The kind of «не нашёл сделку» of an entry, also of an old plan that kept only the text. */
export const noDealOf = (u: Pick<Unchanged, 'is' | 'note'>): NoDeal | undefined =>
  u.is ?? OLD_NO_DEAL[u.note];

/** The note and the deals after it, as one line. Not escaped. */
export const noteWithDeals = (note: string, deals: string[]): string =>
  deals.length > 0 ? `${note.trimEnd()} ${deals.join('; ')}` : note;

/** One line of «Ждут ОС» (fix round 05b). */
export interface WaitLine {
  fio: string;
  /** milliseconds */
  at: number;
  reason: 'noDeal' | 'question';
}

export interface Plan {
  items: PlanItem[];
  /** «Без изменений»: name and why */
  unchanged: Unchanged[];
  /** «Ждут ОС» under the plan of a message, without its people: at most 10 lines and how many in all */
  waiting?: { lines: WaitLine[]; total: number };
  questions: number;
  /** the names of all people of the message */
  message?: string[];
  /** the last round of moves was made without the button */
  auto?: boolean;
}

export const isMoved = (item: PlanItem): boolean =>
  item.result?.is === 'moved' || item.result?.is === 'movedOn';
/** Waits for «Перевести»: not tried yet, or tried without success. */
export const isToDo = (item: PlanItem): boolean =>
  !item.result || item.result.is === 'failed' || item.result.is === 'unknown';

const notesOf = (item: PlanItem): string[] => [
  ...item.notes,
  ...(item.rule === undefined ? [] : [`по правилу ${item.rule}`]),
];

interface Part {
  heading: string;
  text: string;
}

function unchangedParts(plan: Plan, stageName: StageName, w: Wording): Part[] {
  return plan.unchanged.map(({ fio, note, deals = [], crmName }) => {
    const list = deals.map((d) => `${esc(shortOffice(d.office))}, ${esc(stageName(d.stage))} · ${link(d)}`);
    // The card is only similar to the person: the user must see whose deals these are.
    const card = crmName ? esc(` (в CRM: ${crmName})`) : '';
    const text = list.length > 0 ? `${esc(note.trimEnd())} ${list.join('; ')}` : esc(note);
    return { heading: phrase(w, 'unchanged'), text: `${esc(fio)}: ${text}${card}` };
  });
}

const MOSCOW_MS = 3 * 3600 * 1000;
/** «19.12», a Moscow day. */
export function dayMonth(at: number): string {
  const d = new Date(at + MOSCOW_MS);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getUTCDate())}.${two(d.getUTCMonth() + 1)}`;
}

/** «Петренко Олег Игоревич, 19.12: не нашёл сделку». Not escaped. */
export const waitLine = ({ fio, at, reason }: WaitLine, w: Wording = {}): string =>
  `• ${fio}, ${dayMonth(at)}: ${reason === 'noDeal' ? phrase(w, 'no_deal') : TEXT.waitQuestion}`;
export const MAX_WAIT_LINES = 10;

function waitingParts(plan: Plan, w: Wording): Part[] {
  const { lines = [], total = 0 } = plan.waiting ?? {};
  if (total === 0) return [];
  const heading = `${phrase(w, 'waiting')}: ${total}`;
  const shown = lines.slice(0, MAX_WAIT_LINES).map((l) => ({ heading, text: esc(waitLine(l, w)) }));
  const rest = total - shown.length;
  return rest > 0 ? [...shown, { heading, text: `• ещё ${rest}` }] : shown;
}

/** `/wait`: the whole list, in messages of at most 4096 characters. */
export function renderWaiting(lines: WaitLine[], w: Wording = {}): string[] {
  if (lines.length === 0) return [TEXT.waitNone];
  const parts = lines.map((l) => ({ heading: `Ждут ОС: ${lines.length}`, text: esc(waitLine(l, w)) }));
  const [first = '', ...rest] = pack('', parts, '').map((m) => m.trim());
  return [first, ...rest].filter(Boolean);
}

/** Messages of at most 4096 characters, split between people. `footer` is the last line. */
function pack(first: string, parts: Part[], footer: string): string[] {
  const messages: string[] = [];
  let current = first;
  let heading = '';
  for (const part of parts) {
    const withHeading = `<b>${esc(part.heading)}</b>\n${part.text}`;
    const added = part.heading === heading ? `\n${part.text}` : `\n\n${withHeading}`;
    if (current.length + added.length > LIMIT) {
      messages.push(current);
      current = withHeading; // the heading is repeated in the new message
    } else current += added;
    heading = part.heading;
  }
  if (current.length + footer.length + 2 > LIMIT) {
    messages.push(current);
    current = footer;
  } else current += `\n\n${footer}`;
  return [...messages, current];
}

/** Messages of a plan. `footer` says the mode; `head` is a line above the plan. */
export function renderPlan(
  plan: Plan,
  stageName: StageName,
  footer = TEXT.trial,
  head = '',
  w: Wording = {},
): string[] {
  const parts: Part[] = [];
  let n = 0;
  for (const target of TARGETS) {
    for (const item of plan.items.filter((i) => i.target === target)) {
      const lines = [
        `${++n}. ${esc(item.fio)}`,
        `   ${esc(shortOffice(item.deal.office))}, сейчас ${esc(stageName(item.deal.stage))} · ${link(item.deal)}`,
        ...notesOf(item).map((note) => `   ${esc(note)}`),
      ];
      parts.push({ heading: STAGES[target], text: lines.join('\n') });
    }
  }
  const first =
    plan.items.length + plan.questions > 0
      ? phrase(w, 'will_move', { n: String(plan.items.length), q: String(plan.questions) })
      : phrase(w, 'nothing_to_move');
  return pack(
    `${head ? `${esc(head)}\n\n` : ''}${esc(first)}`,
    [...parts, ...unchangedParts(plan, stageName, w), ...waitingParts(plan, w)],
    footer,
  );
}

export function notMovedText(result: MoveResult, item: PlanItem, stageName: StageName): string {
  if (result.is === 'changed') {
    const now = result.stage ? `сейчас ${stageName(result.stage)}` : 'сделки больше нет';
    return `сделка изменилась после плана (${now})`;
  }
  return result.is === 'unknown'
    ? 'не знаю, перевелась ли сделка: Битрикс24 не отвечает'
    : `не получилось, сделка осталась в стадии ${stageName(item.deal.stage)}`;
}

/** The plan after a move (SPEC §8): what is moved, what is not and what still waits for the button. */
export function renderResult(plan: Plan, stageName: StageName, footer: string, w: Wording = {}): string[] {
  const parts: Part[] = [];
  const moved = plan.items.filter(isMoved);
  const tried = plan.items.filter((i) => i.result);
  let n = 0;
  for (const target of TARGETS) {
    for (const item of moved.filter((i) => i.target === target)) {
      const lines = [`${++n}. ${esc(item.fio)} · ${link(item.deal)}`];
      if (item.result?.is === 'movedOn') {
        lines.push(`   ${esc(`после перевода сделка в стадии ${stageName(item.result.stage)}`)}`);
      }
      parts.push({ heading: STAGES[target], text: lines.join('\n') });
    }
  }
  for (const item of tried) {
    if (!item.result || isMoved(item)) continue;
    const why = esc(notMovedText(item.result, item, stageName));
    parts.push({ heading: 'Не перевёл', text: `• ${esc(item.fio)}: ${why} · ${link(item.deal)}` });
  }
  const waiting = plan.items.filter((i) => !i.result);
  waiting.forEach((item, i) => {
    const line = [`${item.fio} → ${STAGES[item.target]}`, ...notesOf(item)].join(' · ');
    parts.push({
      heading: `Проверьте и подтвердите: ${waiting.length}`,
      text: `${i + 1}. ${esc(line)} · ${link(item.deal)}`,
    });
  });
  const all = plan.auto && moved.length === tried.length;
  const first = `Перевёл ${moved.length}${all ? '' : ` из ${tried.length}`}`;
  return pack(first, [...parts, ...unchangedParts(plan, stageName, w), ...waitingParts(plan, w)], footer);
}

const deals = (n: number, one: string): string =>
  n % 10 === 1 && n % 100 !== 11
    ? one
    : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)
      ? 'сделки'
      : 'сделок';

export const moving = (n: number): string => `⏳ Перевожу сделки: ${n}…`;
export const returning = (n: number): string => `⏳ Возвращаю сделки: ${n}…`;
export const moveButton = (n: number, again: boolean): string =>
  again ? `Перевести ещё раз: ${n}` : `Перевести ${n}`;
export const tooManyForAuto = (n: number): string =>
  `Сразу много: ${n} ${deals(n, 'сделка')}. Проверьте и нажмите «Перевести».`;
export const undoQuestion = (n: number): string =>
  `Вернуть ${n} ${deals(n, 'сделку')} в прежние стадии? Роботы Битрикс24 на этих стадиях могут сработать ещё раз.`;

/** What «Вернуть как было» did. `not` are the deals that were not returned, with the reason. */
export function renderUndo(
  returned: number,
  not: { fio: string; deal: Deal; why: 'other' | 'failed' | 'unknown'; stage: string }[],
  stageName: StageName,
): string {
  const lines = not.map(({ fio, deal, why, stage }) => {
    const text =
      why === 'other'
        ? `уже в другой стадии (${stage ? stageName(stage) : 'сделки больше нет'})`
        : why === 'failed'
          ? `не получилось, сделка осталась в стадии ${stageName(stage)}`
          : 'не знаю, вернулась ли сделка: Битрикс24 не отвечает';
    return `• ${esc(fio)}: ${esc(text)} · ${link(deal)}`;
  });
  return [`Вернул ${returned} из ${returned + not.length}.`, ...lines].join('\n');
}

/** The part of a block around the person, when the whole block is too long for a question. */
export function excerpt(block: string, fio: string): string {
  if (block.length <= MAX_BLOCK) return block;
  const lastName = fio.split(/\s/)[0] ?? '';
  const at = Math.max(0, block.indexOf(lastName));
  const from = block.lastIndexOf('\n', at) + 1;
  return `${from > 0 ? '…\n' : ''}${block.slice(from, from + MAX_BLOCK)}${block.length > from + MAX_BLOCK ? '…' : ''}`;
}

const LABELS = /\[(?:ТЕЛ\d+|почта)\]/g;
// Words around a phone or a date say nothing about the person.
const NOT_A_STATUS =
  /^(?:тел|т|моб|г|р|года?|ма[йяе]|(?:январ|феврал|март|апрел|июн|июл|август|сентябр|октябр|ноябр|декабр)\p{L}{0,2})$/u;
const isStatusWord = (word: string): boolean => !isPatronymic(word) && !NOT_A_STATUS.test(word);
// «Petrenko, [Dec 18, 2026 at 12:36:40 PM]:» above a text copied from Telegram.
const PASTED_HEADER = /^[^\n]{1,60},\s*\[[^\]\n]+\]:?$/;

/**
 * What to quote about one person. In a list where everybody has an own status on the line, only the
 * lines of this person; else the whole block: names with one common line, one person in a block.
 * `others` are the other people of the message.
 */
export function ownLines(block: string, fio: string, others: string[]): string {
  const lines = splitLines(block).map((text) => ({ text, words: wordSet(text) }));
  const name = wordSet(fio);
  const lastName = (person: string): string => lastNameOf(nameWords(person));
  // Two people with one last name: the line with the whole name is the line of the person.
  const exact = lines.filter((l) => [...name].every((w) => l.words.has(w)));
  const mine = exact.length > 0 ? exact : lines.filter((l) => l.words.has(lastName(fio)));
  const foreign = others.map(lastName);
  const hasOthers = lines.some((l) => !mine.includes(l) && foreign.some((w) => l.words.has(w)));
  const hasStatus = (line: string): boolean =>
    [...wordSet(clean(line).text.replace(LABELS, ' '))].some((w) => !name.has(w) && isStatusWord(w));
  // A line of nobody («… выезд», a city) is common to the people above it: then the block stays whole,
  // whatever notes stand on the lines of the names.
  const everybody = [lastName(fio), ...foreign];
  const isList = lines.every(
    (l) => !l.text.trim() || PASTED_HEADER.test(l.text.trim()) || everybody.some((w) => l.words.has(w)),
  );
  if (mine.length === 0 || !hasOthers || !isList || !mine.every((l) => hasStatus(l.text))) return block;
  return mine.map((l) => l.text).join('\n');
}

const MAX_JOURNAL_TEXT = 500;
/** A text typed by the user, as the journal keeps it. */
export const cut = (text: string): string => text.slice(0, MAX_JOURNAL_TEXT);

/**
 * A quote as the journal keeps it: without phones, e-mails and dates, and with «…» instead of the words
 * of the name of the person.
 */
export function safeQuote(text: string, fio: string): string {
  const name = new Set(nameWords(fio).flatMap((w) => [w, ...w.split(/[\s-]+/)]));
  const hidden = clean(text)
    .text.replace(/\p{L}[\p{L}'’]*(?:-\p{L}[\p{L}'’]*)*/gu, (word) => {
      const w = norm(word);
      return name.has(w) || w.split('-').some((part) => name.has(part)) ? '…' : word;
    })
    .replace(/…(?:[ \t]*…)+/g, '…');
  return cut(hidden);
}

export function renderQuestion(title: string, block: string, why: string[]): string {
  const quote = block ? `<blockquote>${esc(block)}</blockquote>\n` : '\n';
  return `<b>${esc(title)}</b>\n${quote}${why.join('\n')}`;
}

/** The first line of a question about a deal: what the bot is going to do, and by which rule. */
export const wantLine = (target: Target, rule?: number, w: Wording = {}): string =>
  phraseHtml(w, 'want', {
    stage: `<b>${STAGES[target]}</b>${rule === undefined ? '' : `, по правилу ${rule}`}`,
  });

const ruDate = (date: string): string => date.split('-').reverse().slice(0, 2).join('.');

export const dealLabel = (d: Deal, stageName: StageName): string =>
  `${shortOffice(d.office)}, ${ruDate(d.date)}, ${stageName(d.stage)}`;

export const dealLine = (d: Deal, person: string, stageName: StageName): string =>
  `${esc(person)}: ${esc(dealLabel(d, stageName))} · ${link(d)}`;
