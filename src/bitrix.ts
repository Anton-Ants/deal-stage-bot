// Bitrix24 client. Read methods and one write: the stage of a deal (`setStage`). Nothing else can be sent.
import { STAGES } from './actions.ts';
import { type Answer, BatchQueue, BitrixError, type BitrixOptions, type Job } from './batch.ts';
import { lastNameOf, maybeDouble, nameWords, patronymicOf } from './names.ts';
import { fixLetters, norm, phoneDigits } from './text.ts';

const READ_METHODS = [
  'crm.status.list',
  'crm.deal.fields',
  'crm.deal.list',
  'crm.contact.list',
  'crm.duplicate.findbycomm',
] as const;
type ReadMethod = (typeof READ_METHODS)[number];

const OFFICE = 'UF_CRM_1605219022';
const DATE = 'UF_CRM_1605219332';
const APPLICANTS = [
  'UF_CRM_1620649790',
  'UF_CRM_1620649802',
  'UF_CRM_1620649816',
  'UF_CRM_1680943089',
  'UF_CRM_1680943106',
];
const DEAL_SELECT = ['ID', 'STAGE_ID', 'CONTACT_ID', OFFICE, DATE, ...APPLICANTS];

const PAGE = 50;
const MAX_ROWS = 2500;
const MAX_TYPO_ROWS = 500;
/** Shared deals are searched among the deals created in these days. */
const APPLICANT_DAYS = 180;
const DAY_MS = 24 * 3600 * 1000;

export interface Contact {
  id: string;
  name: string;
  words: string[];
  /** last name; when the whole name is in the NAME field, its first word */
  lastName: string;
  /** digits */
  phones: string[];
  /**
   * The «Фамилия» field is one word in capitals and the name is in the other fields:
   * «ОТКАЗ | Петренко Олег Игоревич» (SPEC §6). `words` are the words of the name without it.
   */
  card?: { word: string; words: string[] };
}

export interface Found {
  contacts: Contact[];
  /** there are too many, only a part is here */
  truncated: boolean;
}

export interface Deal {
  id: string;
  stage: string;
  contactId: string;
  /** office name; '' when the field is empty */
  office: string;
  /** YYYY-MM-DD; '' when the field is empty */
  date: string;
  applicants: string[];
}

export interface Portal {
  offices: Map<string, string>;
  stages: Map<string, string>;
  /** names of stages or fields that differ from the specification; the bot must not work then */
  differs: string[];
}

type Params = Record<string, unknown>;
type Row = Record<string, unknown>;

export class Bitrix {
  readonly #queue: BatchQueue;
  /** for the copy that works for one message */
  readonly #of: { main: Bitrix; job: Job } | undefined;
  #portal: Promise<Portal> | undefined;

  constructor(options: BitrixOptions | BatchQueue, of?: { main: Bitrix; job: Job }) {
    this.#queue = options instanceof BatchQueue ? options : new BatchQueue(options);
    this.#of = of;
  }

  /** The work for one message: limited in time; when it fails, its waiting commands are not sent. */
  job<T>(work: (crm: Bitrix) => Promise<T>): Promise<T> {
    return this.#queue.job((job) => work(new Bitrix(this.#queue, { main: this, job })));
  }

  /** Offices and stages of the portal. Read once; a failure is not remembered. */
  portal(): Promise<Portal> {
    if (this.#of) return this.#of.main.portal();
    this.#portal ??= this.#readPortal().catch((e) => {
      this.#portal = undefined;
      throw e;
    });
    return this.#portal;
  }

  async #readPortal(): Promise<Portal> {
    const [statuses, fields] = await Promise.all([
      this.#call('crm.status.list', { filter: { ENTITY_ID: 'DEAL_STAGE' } }),
      this.#call('crm.deal.fields', {}),
    ]);
    const stages = new Map(rowsOf(statuses.result).map((r) => [str(r.STATUS_ID), str(r.NAME)]));
    const differs: string[] = Object.entries(STAGES)
      .filter(([id, name]) => nameWords(stages.get(id) ?? '').join(' ') !== nameWords(name).join(' '))
      .map(([, name]) => name);
    const deal = (fields.result ?? {}) as Record<string, { items?: Row[] }>;
    // Bitrix silently ignores a filter by a field that the webhook cannot see.
    for (const f of [OFFICE, DATE, ...APPLICANTS]) if (!deal[f]) differs.push(f);
    const offices = new Map((deal[OFFICE]?.items ?? []).map((i) => [str(i.ID), str(i.VALUE)]));
    return { offices, stages, differs };
  }

  /**
   * The first, fast search: contacts that may be this person. The caller compares the names.
   * Never search inside a name over all contacts (`%` alone): on the real portal it takes seconds.
   */
  async findContacts(fio: string, phones: string[]): Promise<Found> {
    const words = nameWords(fio);
    const last = lastNameOf(words);
    const first = firstPart(words.find((w) => w !== last));
    const patronymic = patronymicOf(words);
    const filters: Params[] = [];
    const broad: { filter: Params; narrow: Params }[] = [];
    const add = (l: string, f: string): void => {
      if (!l || !f) return;
      filters.push({ '=%LAST_NAME': `${l}%`, '%NAME': f }, { '=%LAST_NAME': `${f}%`, '=%NAME': `${l}%` });
      // The full name is in the NAME field, in any order.
      filters.push({ '=%NAME': `${f} ${l}%` });
      if (patronymic && patronymic !== f && patronymic !== l) {
        filters.push({ '=%NAME': `${f} ${patronymic} ${l}%` });
      }
      const narrow = { '=%NAME': `${l} ${f}%` };
      if (l.length > 3) broad.push({ filter: { '=%NAME': `${l}%` }, narrow });
      else filters.push(narrow);
    };
    const parts = last.split('-').filter(Boolean);
    for (const part of parts) add(part, first);
    let double = parts;
    if (parts.length === 1 && maybeDouble(words)) {
      // «Аль Варис Камелия»: the second word may belong to the last name.
      const [a = '', b = '', f = ''] = words.map(firstPart);
      double = [a, b];
      add(b, f);
      filters.push({ '=%LAST_NAME': `${a}%`, '%NAME': f }, { '=%NAME': `${f} ${a}%` });
    }
    if (double.length === 2) {
      for (const sign of ['-', ' ', '']) filters.push({ '=%NAME': `${double.join(sign)}%` });
    }
    const [lists, broadLists, byPhone] = await Promise.all([
      Promise.all(filters.map((filter) => this.#contacts(filter))),
      Promise.all(
        broad.map(async ({ filter, narrow }) => {
          const list = await this.#contacts(filter);
          // The last name is also the beginning of a common first name («Роман»).
          return list.truncated ? { ...(await this.#contacts(narrow)), truncated: true } : list;
        }),
      ),
      this.#contactsByPhone(phones),
    ]);
    return joinLists([...lists, ...broadLists, { contacts: byPhone, truncated: false }]);
  }

  /** Everybody with this last name, or a part of it. */
  async findNamesakes(fio: string): Promise<Found> {
    const parts = lastNameOf(nameWords(fio)).split('-').filter(Boolean);
    const filters = parts.map((p) => (p.length > 3 ? { '=%LAST_NAME': `${p}%` } : { LAST_NAME: p }));
    return joinLists(await Promise.all(filters.map((filter) => this.#contacts(filter))));
  }

  /**
   * Contacts with the same first name and patronymic: the last name may have a typo, or spaces and
   * invisible characters before it. The caller compares it.
   * Empty when there is no patronymic or too many people have these names.
   */
  async findByFirstNames(fio: string): Promise<Contact[]> {
    const words = nameWords(fio);
    const patronymic = patronymicOf(words);
    const first = words.filter((w) => w !== lastNameOf(words) && w !== patronymic).at(-1);
    if (!first || !patronymic) return [];
    const filters: Params[] = [
      { NAME: first, SECOND_NAME: patronymic },
      { '=%NAME': `${first} ${patronymic}%` },
    ];
    const lists = await Promise.all(filters.map((filter) => this.#contacts(filter, MAX_TYPO_ROWS)));
    const { contacts, truncated } = joinLists(lists);
    return truncated ? [] : contacts;
  }

  async #contactsByPhone(phones: string[]): Promise<Contact[]> {
    const ids = new Set<string>();
    await Promise.all(
      phones.map(async (digits) => {
        const tail = digits.slice(1);
        const values = digits.startsWith('7')
          ? [`+${digits}`, digits, `8${tail}`, tail]
          : [`+${digits}`, digits];
        const { result } = await this.#call('crm.duplicate.findbycomm', {
          type: 'PHONE',
          entity_type: 'CONTACT',
          values,
        });
        for (const id of (result as { CONTACT?: unknown[] } | null)?.CONTACT ?? []) ids.add(str(id));
      }),
    );
    return ids.size > 0 ? (await this.#contacts({ '@ID': [...ids] })).contacts : [];
  }

  async #contacts(filter: Params, max?: number): Promise<Found> {
    const select = ['ID', 'NAME', 'LAST_NAME', 'SECOND_NAME', 'PHONE'];
    const { rows, truncated } = await this.#list('crm.contact.list', { filter, select }, max);
    return { contacts: rows.map(toContact), truncated };
  }

  async contact(id: string): Promise<Contact | null> {
    return (await this.#contacts({ '@ID': [id] })).contacts.find((c) => c.id === id) ?? null;
  }

  dealsOf(contactId: string): Promise<Deal[]> {
    return this.#deals({ CONTACT_ID: contactId });
  }

  async deal(id: string): Promise<Deal | null> {
    return (await this.#deals({ ID: id })).find((d) => d.id === id) ?? null;
  }

  /**
   * Recent deals with this last name (or a part of it) in an applicant field, in these stages or in any.
   * The caller compares the names.
   */
  async dealsByApplicant(fio: string, stages?: string[]): Promise<Deal[]> {
    const words = nameWords(fio);
    // Of a double last name the longest part is enough: the names are compared later.
    const parts = [...lastNameOf(words).split('-'), ...(maybeDouble(words) ? [firstPart(words[1])] : [])];
    const last = parts.reduce((best, p) => (p.length > best.length ? p : best));
    if (!last) return [];
    // «Ли» is a part of thousands of other names, so a short last name is searched with the first name.
    const first = firstPart(words.find((w) => w !== lastNameOf(words)));
    const texts = last.length > 3 || !first ? [last] : [`${last} ${first}`, `${first} ${last}`];
    const since = new Date(Date.now() - APPLICANT_DAYS * DAY_MS).toISOString().slice(0, 10);
    const limits: Params = { '>=DATE_CREATE': since, ...(stages && { '@STAGE_ID': stages }) };
    const lists = await Promise.all(
      APPLICANTS.flatMap((f) => texts.map((text) => this.#deals({ [`%${f}`]: text, ...limits }))),
    );
    return [...new Map(lists.flat().map((d) => [d.id, d])).values()];
  }

  /**
   * The only write to Bitrix24 (SPEC §8): the stage of one deal, to a stage of pipeline 0.
   * Sent once: after any failure the caller reads the deal to see what is true.
   */
  async setStage(dealId: string, stage: string): Promise<void> {
    const { stages } = await this.portal();
    if (!/^\d+$/.test(dealId) || !stages.has(stage)) throw new BitrixError('WRITE_NOT_ALLOWED');
    const query = toQuery({ id: dealId, fields: { STAGE_ID: stage } });
    await this.#queue.call(`crm.deal.update?${query}`, this.#of?.job);
  }

  async #deals(filter: Params): Promise<Deal[]> {
    const { offices } = await this.portal();
    const { rows, truncated } = await this.#list('crm.deal.list', {
      filter: { CATEGORY_ID: 0, ...filter },
      select: DEAL_SELECT,
    });
    // No person has thousands of deals: the filter was ignored, the rows mean nothing.
    if (truncated) throw new BitrixError('TOO_MANY_DEALS');
    return rows.map((r) => toDeal(r, offices));
  }

  async #list(
    method: ReadMethod,
    params: Params,
    max = MAX_ROWS,
  ): Promise<{ rows: Row[]; truncated: boolean }> {
    const page = (start: number) => this.#call(method, { ...params, order: { ID: 'ASC' }, start });
    const first = await page(0);
    const truncated = first.total > max;
    const starts: number[] = [];
    // Too many rows are never used in full, so do not read them.
    for (let s = PAGE; !truncated && s < first.total; s += PAGE) starts.push(s);
    const rest = await Promise.all(starts.map(page));
    return { rows: [first, ...rest].flatMap((a) => rowsOf(a.result)), truncated };
  }

  #call(method: ReadMethod, params: Params): Promise<Answer> {
    if (!READ_METHODS.includes(method)) throw new BitrixError('METHOD_NOT_ALLOWED');
    return this.#queue.call(`${method}?${toQuery(params)}`, this.#of?.job);
  }
}

const str = (value: unknown): string => (value === null || value === undefined ? '' : String(value));
const rowsOf = (result: unknown): Row[] => (Array.isArray(result) ? (result as Row[]) : []);

const firstPart = (word = ''): string => word.split('-')[0] ?? '';

const joinLists = (lists: Found[]): Found => ({
  contacts: [...new Map(lists.flatMap((l) => l.contacts).map((c) => [c.id, c])).values()],
  truncated: lists.some((l) => l.truncated),
});

function toQuery(params: Params): string {
  const pairs: string[] = [];
  const add = (key: string, value: unknown): void => {
    if (typeof value === 'object' && value !== null) {
      for (const [k, v] of Object.entries(value)) add(key ? `${key}[${k}]` : k, v);
    } else pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  };
  add('', params);
  return pairs.join('&');
}

function toContact(r: Row): Contact {
  const name = [r.LAST_NAME, r.NAME, r.SECOND_NAME].map(str).filter(Boolean).join(' ').replace(/\s+/g, ' ');
  const words = nameWords(name);
  const phones = Array.isArray(r.PHONE) ? (r.PHONE as Row[]).map((p) => phoneDigits(str(p.VALUE))) : [];
  const last = fixLetters(str(r.LAST_NAME)).trim();
  const rest = nameWords([r.NAME, r.SECOND_NAME].map(str).join(' '));
  const card =
    /^\p{Lu}{4,}$/u.test(last) && rest.length >= 2
      ? { word: norm(last).toUpperCase(), words: rest }
      : undefined;
  return {
    id: str(r.ID),
    name,
    words,
    lastName: norm(last) || lastNameOf(words),
    phones,
    ...(card && { card }),
  };
}

function toDeal(r: Row, offices: Map<string, string>): Deal {
  const officeId = str(Array.isArray(r[OFFICE]) ? r[OFFICE][0] : r[OFFICE]);
  const hasOffice = officeId !== '' && officeId !== '0';
  return {
    id: str(r.ID),
    stage: str(r.STAGE_ID),
    contactId: str(r.CONTACT_ID),
    office: hasOffice ? (offices.get(officeId) ?? `офис ${officeId}`) : '',
    date: str(r[DATE]).slice(0, 10),
    applicants: APPLICANTS.flatMap((f) => (Array.isArray(r[f]) ? r[f] : [r[f]]))
      .flatMap((v) => str(v).split(/[,;\n]/))
      .map((v) => v.trim())
      .filter((v) => /\p{L}/u.test(v)),
  };
}
