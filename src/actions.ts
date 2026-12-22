// What the LLM read → what to do (SPEC §5). The table is the only place where a stage is decided.

export const EVENTS = [
  'departure',
  'no_show',
  'refused',
  'transfer',
  'sp_assigned',
  'left',
  'adaptation',
  'list_sent',
  'list_reserve',
  'set_registered',
  'set_not_registered',
  'set_working',
  'set_not_working',
  'unknown',
] as const;
export type Event = (typeof EVENTS)[number];

export const OFFICE_FILTERS = ['АВТОБУС', '2_МСК', '3_МСК', '2_СПБ', '1_'] as const;
export type OfficeFilter = (typeof OFFICE_FILTERS)[number];

/** Stages of pipeline 0 the bot relies on. Compared with the portal at the start. */
export const STAGES = {
  '5': 'ПРИГЛАШЕН',
  '6': 'ЕДЕТ',
  '7': 'ОФОРМЛЕН',
  '9': 'УСЛОВИЯ',
  '14': 'НЕ ОФОРМЛЕН',
  '16': 'ОТКАЗ',
  WON: 'РАБОТАЕТ',
  LOSE: 'НЕ РАБОТАЕТ',
} as const;
/** Stages a deal can be moved to, in the order of the plan. */
export const TARGETS = ['7', '14', 'WON', 'LOSE'] as const;
export type Target = (typeof TARGETS)[number];

/** What a rule of the user can do (SPEC §9). */
export type RuleAction = Target | 'nothing' | 'ask';
/** The names of these actions for the rule writer and for the rules file of `pnpm eval`. */
export const RULE_ACTIONS = {
  registered: '7',
  not_registered: '14',
  working: 'WON',
  not_working: 'LOSE',
  nothing: 'nothing',
  ask: 'ask',
} as const satisfies Record<string, RuleAction>;

/** A rule or a reading hint that the user taught. `when` is read only by the LLM; a hint has no action. */
export interface UserRule {
  id: number;
  kind: 'rule' | 'hint';
  when: string;
  action: RuleAction | null;
  offices: OfficeFilter[];
}
export const MAX_RULES = 40;
export const MAX_RULE_TEXT = 300;

type BuiltIn =
  | { do: 'move'; target: Target; offices: OfficeFilter[]; onlyIfShiftsBelow?: number; elseAsk?: string }
  | { do: 'ask'; why: string; teach?: boolean }
  | { do: 'nothing'; note: string };

export const BUILT_IN: Record<Event, BuiltIn> = {
  departure: { do: 'move', target: '7', offices: ['АВТОБУС'] },
  sp_assigned: { do: 'move', target: '7', offices: ['3_МСК'] },
  list_sent: { do: 'move', target: '7', offices: ['1_'] },
  list_reserve: { do: 'move', target: '14', offices: ['1_'] },
  no_show: { do: 'move', target: '14', offices: [] },
  left: {
    do: 'move',
    target: 'LOSE',
    offices: ['3_МСК'],
    onlyIfShiftsBelow: 5,
    elseAsk: 'Покинул вахту, но отработано 5 смен или больше, либо число смен не указано.',
  },
  adaptation: { do: 'move', target: 'WON', offices: [] },
  set_registered: { do: 'move', target: '7', offices: [] },
  set_not_registered: { do: 'move', target: '14', offices: [] },
  set_working: { do: 'move', target: 'WON', offices: [] },
  set_not_working: { do: 'move', target: 'LOSE', offices: [] },
  transfer: { do: 'nothing', note: 'перевод на другой объект' },
  refused: { do: 'ask', why: 'В сообщении сказано, что человек отказался.' },
  unknown: {
    do: 'ask',
    why: 'Не понял, что с человеком: об этом не сказано или сказано противоречиво.',
    teach: true,
  },
};

/** Where the office filter of a move came from, when not from the message: the built-in table or a rule. */
export type OfficesOf = { event: Event } | { rule: number };
/** Offices the user added to built-in cases by an answer (SPEC §5). */
export type ExtraOffices = Partial<Record<Event, OfficeFilter[]>>;

/** `rule` is the user's rule that gave the action. `teach`: after the answer the user may make it a rule. */
export type Action =
  | { do: 'move'; target: Target; offices: OfficeFilter[]; rule?: number; officesOf?: OfficesOf }
  | { do: 'ask'; why: string; offices: OfficeFilter[]; rule?: number; teach?: boolean }
  | { do: 'nothing'; note: string; rule?: number };

export interface Said {
  event: Event;
  offices: OfficeFilter[];
  shifts: number | null;
  /** the number of the user's rule that the LLM recognised */
  rule?: number | null;
}

/** A rule of the user is stronger than the built-in table. `rules` are the active ones. */
export function toAction(record: Said, rules: UserRule[] = [], extra: ExtraOffices = {}): Action {
  const { offices } = record;
  if (record.rule !== undefined && record.rule !== null) {
    const id = record.rule;
    const rule = rules.find((r) => r.id === id && r.kind === 'rule');
    if (!rule || rule.action === null) {
      return { do: 'ask', why: 'Нейросеть назвала правило, которого нет.', offices };
    }
    if (rule.action === 'ask') {
      return { do: 'ask', why: `По правилу ${id} о таком нужно спросить.`, offices, rule: id };
    }
    if (rule.action === 'nothing')
      return { do: 'nothing', note: `ничего не делаю по правилу ${id}`, rule: id };
    const own = offices.length === 0 && rule.offices.length > 0;
    return {
      do: 'move',
      target: rule.action,
      offices: own ? rule.offices : offices,
      rule: id,
      ...(own && { officesOf: { rule: id } }),
    };
  }
  const builtIn = BUILT_IN[record.event];
  if (builtIn.do === 'nothing') return builtIn;
  if (builtIn.do === 'ask') return { ...builtIn, offices };
  const limit = builtIn.onlyIfShiftsBelow;
  if (limit !== undefined && (record.shifts === null || record.shifts < 0 || record.shifts >= limit)) {
    return { do: 'ask', why: builtIn.elseAsk ?? '', offices };
  }
  // A case with «any office» has nothing to add to.
  const own = offices.length === 0 && builtIn.offices.length > 0;
  if (!own) return { do: 'move', target: builtIn.target, offices };
  const added = (extra[record.event] ?? []).filter((f) => !builtIn.offices.includes(f));
  return {
    do: 'move',
    target: builtIn.target,
    offices: [...builtIn.offices, ...added],
    officesOf: { event: record.event },
  };
}

export const actionKey = (a: Action): string =>
  a.do === 'move' ? `${a.target}|${[...new Set(a.offices)].sort().join(',')}` : a.do;

/** «1_» must not match «11_…», «2_МСК» must not match «12_МСК». An empty list = any office. */
export const officeMatches = (office: string, filters: OfficeFilter[]): boolean =>
  filters.length === 0 || filters.some((f) => new RegExp(`(?<!\\d)${f}`, 'i').test(office));
