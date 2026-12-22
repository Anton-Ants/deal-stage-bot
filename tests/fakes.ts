// Fakes of all services. All people here are invented.
import { strToU8, zipSync } from 'fflate';
import type { Event, OfficeFilter, UserRule } from '../src/actions.ts';
import type { BitrixOptions } from '../src/batch.ts';
import { Bitrix } from '../src/bitrix.ts';
import { Bot, type BotOptions } from '../src/bot.ts';
import { createLlm, type LlmRecord } from '../src/llm.ts';
import type { Fields, Log } from '../src/log.ts';
import { Store } from '../src/store.ts';
import type { Button, EditOptions, Telegram, TgUpdate } from '../src/telegram.ts';

export const noSleep = async (): Promise<void> => {};
export const WEBHOOK = 'https://portal.invalid/rest/1/webhook-secret/';

export function collectLog(): { log: Log; lines: string[] } {
  const lines: string[] = [];
  return { lines, log: (event: string, f?: Fields) => lines.push(JSON.stringify({ event, ...f })) };
}

export const rec = (fio: string, event: Event, more: Partial<LlmRecord> = {}): LlmRecord => ({
  fio,
  phones: [],
  event,
  offices: [],
  shifts: null,
  evidence: '',
  ...more,
});

// ---------- Bitrix ----------

const OFFICES: Record<string, string> = {
  '7062': 'АВТОБУС',
  '6984': '2_МСК_м.Тульская',
  '7064': '2_СПБ_м.Лиговский',
  '6982': '3_МСК_м.Таганская',
  '7144': '1_МСК_м. Пролетарская',
  '7999': '11_МСК_м.Выдуманная',
};
const APPLICANT_FIELDS = [
  'UF_CRM_1620649790',
  'UF_CRM_1620649802',
  'UF_CRM_1620649816',
  'UF_CRM_1680943089',
  'UF_CRM_1680943106',
];
type Row = Record<string, unknown>;

/** The search of Bitrix24 does not see the difference in case and between Е and Ё. */
const searchForm = (value: unknown): string =>
  String(value ?? '')
    .toLowerCase()
    .replaceAll('ё', 'е');

function fits(row: Row, filter: string, values: string[]): boolean {
  const [, sign = '', field = ''] = filter.match(/^(=%|>=|[%@]?)(.*)$/) ?? [];
  const value = searchForm(row[field]);
  const [first = ''] = values;
  if (sign === '=%') return first.endsWith('%') && value.startsWith(first.slice(0, -1));
  if (sign === '%') return value.includes(first);
  if (sign === '>=') return value.slice(0, 10) >= first;
  return values.includes(value);
}

/** Filters that take seconds on the real portal: a search inside a text over all contacts or all deals. */
function isSlow(filters: string[]): boolean {
  const inside = filters.filter((f) => f.startsWith('%'));
  if (inside.some((f) => f.startsWith('%UF_CRM_'))) return !filters.includes('>=DATE_CREATE');
  return inside.length > 0 && !filters.some((f) => /^(=%)?(LAST_|SECOND_)?NAME$/.test(f));
}

export class FakePortal {
  stages: Record<string, string> = {
    '5': 'Приглашен',
    '6': 'ЕДЕТ',
    '7': 'ОФОРМЛЕН',
    '9': 'УСЛОВИЯ',
    '14': 'НЕ ОФОРМЛЕН',
    '16': 'ОТКАЗ',
    WON: 'РАБОТАЕТ',
    LOSE: 'НЕ РАБОТАЕТ',
  };
  contacts: Row[] = [];
  deals: Row[] = [];
  methods: string[] = [];
  /** commands of every HTTP request */
  requests: string[][] = [];
  /** answers given before the real ones; `run` does the commands first, as when the answer is lost on the way */
  failures: ((run: () => void) => Response)[] = [];
  down = false;
  /** the same, only for a request with an update */
  failWrites: ((run: () => void) => Response)[] = [];
  /** every write that reached the portal */
  updates: { id: string; fields: Record<string, string> }[] = [];
  /** a robot of the portal: called after a deal has changed its stage */
  robot: (deal: Row) => void = () => {};

  contact(last: string, name = '', second = '', phone = ''): string {
    const ID = String(this.contacts.length + 1);
    const PHONE = phone ? [{ VALUE: phone }] : undefined;
    this.contacts.push({ ID, LAST_NAME: last, NAME: name, SECOND_NAME: second, PHONE });
    return ID;
  }

  deal(contact: string, stage: string, office: string, date: string, applicants: string[] = []): string {
    const ID = String(1000 + this.deals.length);
    const officeId = Object.keys(OFFICES).find((k) => OFFICES[k]?.startsWith(office));
    this.deals.push({
      ID,
      CATEGORY_ID: '0',
      DATE_CREATE: new Date().toISOString(),
      STAGE_ID: stage,
      CONTACT_ID: contact,
      UF_CRM_1605219022: office ? officeId : '',
      UF_CRM_1605219332: date ? `${date}T03:00:00+03:00` : '',
      ...Object.fromEntries(APPLICANT_FIELDS.map((f, i) => [f, applicants[i] ?? ''])),
    });
    return ID;
  }

  /** A person with one deal. */
  person(fio: string, stage: string, office: string, date = '2026-02-03', applicants: string[] = []): string {
    const [last = '', name = '', second = ''] = fio.split(' ');
    return this.deal(this.contact(last, name, second), stage, office, date, applicants);
  }

  fetch = (async (_url: string, init: { body: string }) => {
    const { cmd } = JSON.parse(init.body) as { cmd: string[] };
    this.requests.push(cmd);
    if (this.down) throw new TypeError(`fetch failed ${WEBHOOK}`);
    const isWrite = cmd.some((c) => c.startsWith('crm.deal.update'));
    const failure = (isWrite ? this.failWrites.shift() : undefined) ?? this.failures.shift();
    if (failure) return failure(() => cmd.forEach((c) => void this.#run(c)));
    const answers = cmd.map((c) => this.#run(c));
    return Response.json({
      result: {
        result: answers.map((a) => a.result),
        result_error: Object.fromEntries(answers.flatMap((a, i) => (a.error ? [[i, a.error]] : []))),
        result_total: answers.map((a) => a.total),
      },
    });
  }) as unknown as typeof fetch;

  #run(command: string): { result: unknown; total: number; error?: string } {
    const [method = '', query = ''] = command.split('?');
    this.methods.push(method);
    const params = [...new URLSearchParams(query)];
    const start = Number(params.find(([k]) => k === 'start')?.[1] ?? 0);
    if (method === 'crm.status.list') {
      const result = Object.entries(this.stages).map(([STATUS_ID, NAME]) => ({ STATUS_ID, NAME }));
      return { result, total: result.length };
    }
    if (method === 'crm.deal.fields') {
      const items = Object.entries(OFFICES).map(([ID, VALUE]) => ({ ID, VALUE }));
      const fields = Object.fromEntries(['UF_CRM_1605219332', ...APPLICANT_FIELDS].map((f) => [f, {}]));
      return { result: { UF_CRM_1605219022: { items }, ...fields }, total: 0 };
    }
    if (method === 'crm.deal.update') {
      const id = params.find(([k]) => k === 'id')?.[1] ?? '';
      const fields = Object.fromEntries(
        params.flatMap(([k, v]) => {
          const field = k.match(/^fields\[([^\]]+)\]$/)?.[1];
          return field ? [[field, v]] : [];
        }),
      );
      this.updates.push({ id, fields });
      const deal = this.deals.find((d) => d.ID === id);
      if (!deal) return { result: null, total: 0, error: 'Not found' };
      Object.assign(deal, fields);
      this.robot(deal);
      return { result: true, total: 0 };
    }
    if (method === 'crm.duplicate.findbycomm') {
      const values = params.filter(([k]) => k.startsWith('values')).map(([, v]) => v);
      const found = this.contacts.filter((c) =>
        (c.PHONE as { VALUE: string }[] | undefined)?.some((p) => values.includes(p.VALUE)),
      );
      return { result: found.length ? { CONTACT: found.map((c) => Number(c.ID)) } : [], total: 0 };
    }
    const table =
      method === 'crm.contact.list' ? this.contacts : method === 'crm.deal.list' ? this.deals : null;
    if (!table) throw new Error(`unexpected method ${method}`);
    const filters = new Map<string, string[]>();
    for (const [k, v] of params) {
      const field = k.match(/^filter\[([^\]]+)\]/)?.[1];
      if (field) filters.set(field, [...(filters.get(field) ?? []), searchForm(v)]);
    }
    if (isSlow([...filters.keys()])) return { result: [], total: 0, error: 'SLOW_FILTER' };
    const rows = table.filter((r) => [...filters].every(([f, values]) => fits(r, f, values)));
    return { result: rows.slice(start, start + 50), total: rows.length };
  }

  client(log: Log = () => {}, more: Partial<BitrixOptions> = {}): Bitrix {
    return new Bitrix({ webhook: WEBHOOK, log, fetch: this.fetch, sleep: noSleep, ...more });
  }
}

// ---------- LLM ----------

/** With a request, the records get the field `rule` only when its schema asks for it, as the real model does. */
export function llmBody(records: unknown, request?: LlmRequest): Response {
  const list = request
    ? (records as LlmRecord[]).map(({ rule, ...r }) => (request.hasRule ? { ...r, rule: rule ?? null } : r))
    : records;
  return Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ records: list }) } }],
  });
}

export interface LlmRequest {
  model: string;
  system: string;
  user: string;
  headers: Record<string, string>;
  /** the body as it was sent */
  body: string;
  /** the schema has the field `rule`: the request was sent with rules of the user */
  hasRule: boolean;
}

export type LlmAnswer = (request: LlmRequest) => Response | Promise<Response>;

/** What the rule writer answers; the names of the actions are those of docs/llm/rule-schema.json. */
export const draftBody = (draft: Record<string, unknown>): Response =>
  Response.json({
    choices: [
      {
        finish_reason: 'stop',
        message: {
          content: JSON.stringify({
            kind: 'rule',
            when: '',
            action: 'none',
            offices: [],
            reason: '',
            ...draft,
          }),
        },
      },
    ],
  });

/**
 * What the talk answers; the names of the stages are those of docs/llm/talk-schema.json. A change without
 * `name` gets '' as the model gives it.
 */
export const talkBody = (answer: Record<string, unknown>): Response => {
  const changes = ((answer.changes ?? []) as Record<string, unknown>[]).map((c) => ({ name: '', ...c }));
  const content = { kind: 'work', reply: '', phrase: '', text: '', ...answer, changes };
  return Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }],
  });
};

/**
 * Answers one by one; the last one repeats. An Error is thrown as a network failure.
 * `drafts` are the answers of the rule writer, `talks` those of the talk, the same way. The talk says
 * `work` by default: a typed text goes to reading as before phase 05. Its requests are kept apart.
 */
export function fakeLlm(answers: LlmAnswer[], log: Log = () => {}, drafts: LlmAnswer[] = []) {
  const requests: LlmRequest[] = [];
  const talkRequests: LlmRequest[] = [];
  const talks: LlmAnswer[] = [() => talkBody({})];
  const doFetch = (async (_url: string, init: { body: string; headers: Record<string, string> }) => {
    const body = JSON.parse(init.body);
    const name = body.response_format.json_schema.name;
    const list = name === 'rule' ? drafts : name === 'talk' ? talks : answers;
    const request: LlmRequest = {
      model: body.model,
      system: body.messages[0].content,
      user: body.messages[1].content,
      headers: init.headers,
      body: init.body,
      hasRule: init.body.includes('"evidence","rule"]'),
    };
    (name === 'talk' ? talkRequests : requests).push(request);
    const answer = list.length > 1 ? list.shift() : list[0];
    if (!answer) throw new Error('no answer');
    return answer(request);
  }) as unknown as typeof fetch;
  const llm = createLlm({ apiKey: 'yandex-secret', folder: 'folder', log, fetch: doFetch, sleep: noSleep });
  return { ask: llm.read, writeRule: llm.writeRule, talk: llm.talk, requests, drafts, talks, talkRequests };
}

// ---------- Telegram ----------

export interface Sent {
  id: number;
  chat: number;
  html: string;
  buttons: Button[];
}

export class FakeTelegram implements Telegram {
  /** messages as the user sees them now: an edit replaces the old one */
  sent: Sent[] = [];
  /** every text that was shown, in order */
  log: { id: number; html: string; at: number; edit: boolean }[] = [];
  toasts: (string | undefined)[] = [];
  files = new Map<string, Uint8Array>();
  /** edits of these texts fail */
  failEdit: (html: string) => boolean = () => false;

  async send(chat: number, html: string, buttons?: Button[][]): Promise<number> {
    const id = 100 + this.sent.length;
    this.log.push({ id, html, at: Date.now(), edit: false });
    this.sent.push({ id, chat, html, buttons: buttons?.flat() ?? [] });
    return id;
  }
  async edit(chat: number, id: number, html: string, { buttons }: EditOptions = {}): Promise<void> {
    this.log.push({ id, html, at: Date.now(), edit: true });
    if (this.failEdit(html)) throw new Error('edit failed');
    const i = this.sent.findIndex((s) => s.id === id);
    if (i < 0) throw new Error('no such message');
    this.sent[i] = { id, chat, html, buttons: buttons?.flat() ?? [] };
  }
  async answer(_id: string, text?: string): Promise<void> {
    this.toasts.push(text);
  }
  async download(fileId: string): Promise<Uint8Array> {
    const file = this.files.get(fileId);
    if (!file) throw new Error('no such file');
    return file;
  }
}

// ---------- Everything together ----------

export const USER = 42;

export function setup(records: LlmRecord[] | LlmAnswer[] = [], more: Partial<BotOptions> = {}) {
  const { log, lines } = collectLog();
  const portal = new FakePortal();
  const telegram = new FakeTelegram();
  const store = more.store ?? new Store(':memory:');
  const first = records[0];
  const answers =
    typeof first === 'function'
      ? (records as LlmAnswer[])
      : [(request: LlmRequest) => llmBody(records, request)];
  const llm = fakeLlm(answers, log);
  /** A saved rule of the user; returns its number. */
  const rule = (when: string, action: UserRule['action'], offices: OfficeFilter[] = []): number => {
    const id = store.addRule({ kind: action === null ? 'hint' : 'rule', when, action, offices }, USER);
    store.setRuleState(id, ['draft'], 'on');
    return id;
  };
  const bot = new Bot({
    allowedUsers: new Set([USER]),
    store,
    telegram,
    bitrix: portal.client(log, { writes: more.movesEnabled }),
    askLlm: llm.ask,
    writeRule: llm.writeRule,
    talk: llm.talk,
    log,
    joinMs: 20,
    editGapMs: 0,
    ...more,
  });
  let id = 0;
  const message = (more: object, from = USER): TgUpdate => ({
    update_id: ++id,
    message: {
      message_id: id,
      date: 1_770_000_000,
      from: { id: from },
      chat: { id: from, type: 'private' },
      ...more,
    },
  });
  return {
    bot,
    portal,
    telegram,
    store,
    lines,
    llm,
    rule,
    message,
    async say(text: string, from = USER): Promise<void> {
      bot.handle(message({ text }, from));
      await bot.idle();
    },
    async sendFile(name: string, bytes: Uint8Array, more: object = {}): Promise<void> {
      telegram.files.set(name, bytes);
      bot.handle(message({ document: { file_id: name, file_name: name, file_size: bytes.length }, ...more }));
      await bot.idle();
    },
    /** Presses a button of a sent message by its label. */
    async press(sent: Sent | undefined, label: string, from = USER): Promise<void> {
      const data = sent?.buttons.find((b) => b.text.includes(label))?.callback_data;
      if (!data) throw new Error(`no button ${label}`);
      const m = { message_id: sent?.id ?? 0, date: 0, chat: { id: from, type: 'private' } };
      bot.handle({ update_id: ++id, callback_query: { id: 'cb', from: { id: from }, data, message: m } });
      await bot.idle();
    },
  };
}

// ---------- xlsx ----------

export interface FakeSheet {
  name: string;
  rows: (string | number | null)[][];
  state?: 'hidden' | 'veryHidden';
  merges?: string[];
}

const xml = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** A minimal real .xlsx. In a merged range only the first cell has a value, as Excel writes it. */
export function xlsx(sheets: FakeSheet[]): Uint8Array {
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const files: Record<string, Uint8Array> = {
    'xl/workbook.xml': strToU8(
      `${head}<workbook xmlns="${main}" xmlns:r="${rel}"><sheets>${sheets
        .map(
          (s, i) =>
            `<sheet name="${xml(s.name)}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ''} r:id="rId${i + 1}"/>`,
        )
        .join('')}</sheets></workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
        .map(
          (_, i) =>
            `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
        )
        .join('')}</Relationships>`,
    ),
  };
  sheets.forEach((s, n) => {
    const rows = s.rows.map((row, r) => {
      const cells = row.map((v, c) => {
        const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
        if (v === null) return '';
        return typeof v === 'number'
          ? `<c r="${ref}"><v>${v}</v></c>`
          : `<c r="${ref}" t="inlineStr"><is><t>${xml(v)}</t></is></c>`;
      });
      return `<row r="${r + 1}">${cells.join('')}</row>`;
    });
    const merges = s.merges?.map((m) => `<mergeCell ref="${m}"/>`).join('');
    files[`xl/worksheets/sheet${n + 1}.xml`] = strToU8(
      `${head}<worksheet xmlns="${main}"><sheetData>${rows.join('')}</sheetData>${
        merges ? `<mergeCells>${merges}</mergeCells>` : ''
      }</worksheet>`,
    );
  });
  return zipSync(files);
}
