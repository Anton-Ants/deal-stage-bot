// pnpm eval private/cases.json [private/rules.json]: the cases against the real LLM, optionally with rules
// of the user. Prints case names and counts, no people.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { actionKey, type Event, type OfficeFilter, RULE_ACTIONS, type UserRule } from './actions.ts';
import { groupByPerson, type PersonActions, readPeople } from './bot.ts';
import { type AskLlm, createLlm, LlmDown, type PersonRecord } from './llm.ts';
import { fullMatch, nameWords } from './names.ts';
import { textSource } from './table.ts';
import { phoneDigits } from './text.ts';

export interface Case {
  name: string;
  text: string;
  /** phones as they are written in the text, not labels; `rule` is the number of the rule that must work */
  expected: {
    fio: string;
    event: Event;
    phones: string[];
    offices: OfficeFilter[];
    shifts: number | null;
    rule?: number;
  }[];
}

/** A rule in the second file. Without `action` it is a reading hint. */
export interface RuleCase {
  id: number;
  when: string;
  action?: keyof typeof RULE_ACTIONS;
  offices?: OfficeFilter[];
}

export const toRules = (cases: RuleCase[]): UserRule[] =>
  cases.map(({ id, when, action, offices = [] }) => ({
    id,
    kind: action ? 'rule' : 'hint',
    when,
    action: action ? RULE_ACTIONS[action] : null,
    offices,
  }));

export type Verdict = 'correct' | 'dangerous' | 'missed' | 'extra';

const samePerson = (a: string, b: string): boolean => {
  const [x, y] = [nameWords(a), nameWords(b)];
  return x.join(' ') === y.join(' ') || fullMatch(x, y);
};

/** The action and the rule that gave it. */
const key = (a: PersonActions['action']): string =>
  `${actionKey(a)}${a.rule === undefined ? '' : ` by rule ${a.rule}`}`;

/** Compares what the code would do, person by person. */
export function judge(
  expected: PersonActions[],
  got: PersonActions[],
): { verdict: Verdict; detail: string; phonesDiffer: boolean }[] {
  const rest = [...got];
  const results = expected.map((e) => {
    const i = rest.findIndex((g) => samePerson(e.fio, g.fio));
    const g = i >= 0 ? rest.splice(i, 1)[0] : undefined;
    const want = key(e.action);
    const have = g ? key(g.action) : 'no record';
    const verdict: Verdict =
      want === have ? 'correct' : g?.action.do === 'move' ? 'dangerous' : have === 'ask' ? 'extra' : 'missed';
    const phonesDiffer = g !== undefined && [...e.phones].sort().join() !== [...g.phones].sort().join();
    return { verdict, detail: `${want} → ${have}`, phonesDiffer };
  });
  for (const g of rest) {
    results.push({
      verdict: g.action.do === 'move' ? 'dangerous' : 'extra',
      detail: `nobody → ${key(g.action)}`,
      phonesDiffer: false,
    });
  }
  return results;
}

export async function runCase(
  c: Case,
  ask: AskLlm,
  rules: UserRule[] = [],
): Promise<ReturnType<typeof judge>> {
  const expected: PersonRecord[] = c.expected.map((e) => ({
    ...e,
    phones: e.phones.map(phoneDigits),
    rule: e.rule ?? null,
    block: '',
  }));
  const got = await readPeople(textSource(c.text), ask, () => {}, rules);
  return judge(groupByPerson(expected, rules), got);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { YC_API_KEY: apiKey, YC_FOLDER_ID: folder } = process.env;
  const [, , path, rulesPath] = process.argv;
  if (!path || !apiKey || !folder) {
    console.error('Usage: YC_API_KEY=… YC_FOLDER_ID=… pnpm eval private/cases.json [private/rules.json]');
    process.exit(1);
  }
  const rules = rulesPath ? toRules(JSON.parse(readFileSync(rulesPath, 'utf8')) as RuleCase[]) : [];
  const { read: ask } = createLlm({
    apiKey,
    folder,
    log: (event, f) =>
      event === 'llm_error' && console.log(`  LLM error: ${f?.model} ${f?.error} ${f?.code}`),
  });
  const total: Record<Verdict, number> = { correct: 0, dangerous: 0, missed: 0, extra: 0 };
  let failed = 0;
  for (const c of JSON.parse(readFileSync(path, 'utf8')) as Case[]) {
    try {
      const results = await runCase(c, ask, rules);
      const bad = results.filter((r) => r.verdict !== 'correct' || r.phonesDiffer);
      console.log(`${bad.length === 0 ? 'ok  ' : 'FAIL'} ${c.name}`);
      for (const r of bad)
        console.log(`  ${r.verdict}: ${r.detail}${r.phonesDiffer ? ' (phones differ)' : ''}`);
      for (const r of results) total[r.verdict]++;
    } catch (error) {
      if (!(error instanceof LlmDown)) throw error;
      failed++;
      console.log(`DOWN ${c.name}`);
    }
  }
  console.log(
    `correct ${total.correct}, dangerous ${total.dangerous}, missed ${total.missed}, extra questions ${total.extra}, not run ${failed}`,
  );
  process.exitCode = total.dangerous > 0 || failed > 0 ? 1 : 0;
}
