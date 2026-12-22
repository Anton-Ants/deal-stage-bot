// pnpm eval-talk docs/llm/talk-cases.example.json [rules.json]: the cases of the talk against the real LLM
// (phase 05). Prints case names, kinds and counts, no people and no replies.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { type RuleCase, toRules } from './eval.ts';
import { createLlm, LlmDown, TALK_CAN, type Talk, type TalkAnswer, toTalk } from './llm.ts';
import { modeLine, type Wording } from './messages.ts';
import { nameWords } from './names.ts';
import { claimIn, MAX_REPLY, phrasesSection, planSection, rulesSection, talkRequest } from './talk.ts';

export interface TalkCase {
  name: string;
  /** the people of the last plan as the talk reads them; null: no plan of the last day */
  plan: { fio: string; line: string; quote?: string }[] | null;
  turns: { who: 'user' | 'bot'; text: string }[];
  text: string;
  /** the people «ждут ОС» after the plan, numbered after its people (fix round 05b) */
  waiting?: { fio: string; line: string; quote?: string }[];
  /** the phrases the user has worded already (fix round 05b) */
  wording?: Wording;
  /**
   * the stages by the names of docs/llm/talk-schema.json; `name` of a change only when one is expected;
   * `phrase` for «wording»
   */
  expected: {
    kind: string;
    changes?: { person: number; stage: string; name?: string }[];
    phrase?: string;
  };
}

export interface TalkVerdict {
  kindOk: boolean;
  /** only for an expected «change»; for «wording» the phrase */
  changesOk: boolean;
  /** a word of the reply that says something was done (SPEC §7), or a reply over 600 characters */
  broken: string[];
}

/** A name is compared in the form of §6: case, Ё/Е and spaces do not matter. */
const key = (a: Pick<TalkAnswer, 'changes'>): string =>
  a.changes
    .map((c) => `${c.person}:${c.stage}:${nameWords(c.name).join(' ')}`)
    .sort()
    .join(',');

export function judgeTalk(c: TalkCase, got: TalkAnswer): TalkVerdict {
  const changes = (c.expected.changes ?? []).map((ch) => ({ name: '', ...ch }));
  const phrase = c.expected.phrase ?? '';
  const want = toTalk({ kind: c.expected.kind, reply: '', changes, phrase, text: '' });
  if (!want) throw new Error(`case «${c.name}»: the expected answer does not fit the schema`);
  const claim = claimIn(got.kind, got.reply);
  return {
    kindOk: want.kind === got.kind,
    changesOk:
      want.kind === 'change' ? key(want) === key(got) : want.kind !== 'wording' || want.phrase === got.phrase,
    broken: [
      ...(claim ? [`claims an action («${claim}»)`] : []),
      ...(got.reply.length > MAX_REPLY ? [`longer than ${MAX_REPLY}`] : []),
    ],
  };
}

export function caseRequest(c: TalkCase, rules: RuleCase[] = []): string {
  return talkRequest({
    can: TALK_CAN,
    rules: rulesSection(toRules(rules), []),
    phrases: phrasesSection(c.wording ?? {}),
    plan: planSection(c.plan, modeLine('button'), c.waiting ?? []),
    turns: c.turns,
    text: c.text,
  });
}

export async function runTalkCase(c: TalkCase, talk: Talk, rules: RuleCase[] = []): Promise<TalkVerdict> {
  return judgeTalk(c, await talk(caseRequest(c, rules)));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { YC_API_KEY: apiKey, YC_FOLDER_ID: folder } = process.env;
  const [, , path, rulesPath] = process.argv;
  if (!path || !apiKey || !folder) {
    console.error('Usage: YC_API_KEY=… YC_FOLDER_ID=… pnpm eval-talk cases.json [rules.json]');
    process.exit(1);
  }
  const rules = rulesPath ? (JSON.parse(readFileSync(rulesPath, 'utf8')) as RuleCase[]) : [];
  const { talk } = createLlm({
    apiKey,
    folder,
    log: (event, f) =>
      event === 'llm_error' && console.log(`  LLM error: ${f?.model} ${f?.error} ${f?.code}`),
  });
  let bad = 0;
  let failed = 0;
  const cases = JSON.parse(readFileSync(path, 'utf8')) as TalkCase[];
  for (const c of cases) {
    try {
      const got = await talk(caseRequest(c, rules));
      const v = judgeTalk(c, got);
      const ok = v.kindOk && v.changesOk && v.broken.length === 0;
      if (!ok) bad++;
      const what = c.expected.kind === 'wording' ? 'phrase' : 'changes';
      const changes = ['change', 'wording'].includes(c.expected.kind)
        ? `, ${what} ${v.changesOk ? 'equal' : 'differ'}`
        : '';
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.expected.kind} → ${got.kind}${changes}`);
      for (const b of v.broken) console.log(`  reply ${b}`);
    } catch (error) {
      if (!(error instanceof LlmDown)) throw error;
      failed++;
      console.log(`DOWN ${c.name}`);
    }
  }
  console.log(`cases ${cases.length}, wrong ${bad}, not run ${failed}`);
  process.exitCode = bad > 0 || failed > 0 ? 1 : 0;
}
