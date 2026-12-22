// Finding the deal of a person and checking the applicants (SPEC §6).
import { type OfficeFilter, type OfficesOf, officeMatches, type Target } from './actions.ts';
import type { Bitrix, Contact, Deal } from './bitrix.ts';
import { officesText } from './messages.ts';
import { fullMatch, halfMatch, lastNameOf, nameWords, patronymicOf, sameWord, similar } from './names.ts';

export interface Task {
  fio: string;
  /** digits */
  phones: string[];
  target: Target;
  offices: OfficeFilter[];
  /** the deal the user has chosen */
  dealId?: string;
  /** names of all people of the same message */
  message?: string[];
  /** the user said to move in spite of unknown applicants */
  ignoreApplicants?: boolean;
  /** the user said to move a shared deal though its main person is not in the message */
  ignoreMain?: boolean;
  /** the user's rule that gave the stage; shown in the plan, changes nothing in the search */
  rule?: number;
  /** the offices are those of the built-in table or of a rule, not of the message */
  officesOf?: OfficesOf;
  /**
   * Words in the «Фамилия» field of a card, by the answers of the user: a card with a word of `use`
   * is the person, a card with a word of `skip` is never used.
   */
  cards?: { use: string[]; skip: string[] };
}

export interface FoundDeal {
  deal: Deal;
  /** name in CRM */
  person: string;
}

export type Outcome =
  /** `main`: the person is only an applicant in the deal of another contact, the name of that contact in CRM */
  | { is: 'move'; deal: Deal; notes: string[]; main?: string }
  /** `person`: the card is only similar to the person (a typo in the last name), its name in CRM */
  | { is: 'already'; deal: Deal; person?: string }
  /** `elsewhere`: the deals are in an office outside the filter */
  | { is: 'askDeal'; why: string; deals: FoundDeal[]; elsewhere?: boolean }
  /** a card with an unknown word in the «Фамилия» field, the rest is the name of the person */
  | { is: 'askCard'; word: string; person: string }
  | { is: 'askShared'; deal: Deal; main: string }
  | { is: 'askApplicant'; deal: Deal; notes: string[]; applicants: { name: string; deal?: Deal }[] }
  /** there is no card of this person */
  | { is: 'missing' }
  /** there is a card; its deals with office and date, all in other stages, the newest first */
  | { is: 'noDeal'; deals: Deal[]; person?: string }
  | { is: 'changed' }
  | { is: 'tooMany' };

/** Deals that belong to one person, as far as the names tell. */
interface Group {
  deals: (FoundDeal & { notes: string[] })[];
  /** the phone and the full name are the same */
  certain: boolean;
}

type CrmReader = Pick<
  Bitrix,
  'findContacts' | 'findNamesakes' | 'findByFirstNames' | 'contact' | 'dealsOf' | 'deal' | 'dealsByApplicant'
>;

const MAX_NAMESAKES = 500;
const DAY_MS = 24 * 3600 * 1000;

const filled = (d: Deal): boolean => d.office !== '' && d.date !== '';
const closes = (target: Target): boolean => target === 'WON' || target === 'LOSE';
/** To ОФОРМЛЕН and НЕ ОФОРМЛЕН only from ПРИГЛАШЕН and ЕДЕТ, to the other two from any stage. */
const canLeave = (d: Deal, target: Target): boolean =>
  closes(target) ? d.stage !== target : d.stage === '5' || d.stage === '6';

export async function resolve(task: Task, crm: CrmReader, seen: string[][]): Promise<Outcome> {
  const unknownCards: Contact[] = [];
  const outcome = await search(task, crm, seen, unknownCards);
  const [card] = unknownCards;
  // The user is asked about the word only when the search without such cards gave nothing.
  return card?.card && (outcome.is === 'missing' || outcome.is === 'noDeal')
    ? { is: 'askCard', word: card.card.word, person: card.name }
    : outcome;
}

/** `unknownCards` gets the cards with a word in «Фамилия» the user has not answered about; they are not used. */
async function search(
  task: Task,
  crm: CrmReader,
  seen: string[][],
  unknownCards: Contact[],
): Promise<Outcome> {
  if (task.dealId) {
    const deal = await crm.deal(task.dealId);
    if (!deal || !filled(deal)) return { is: 'changed' };
    if (deal.stage === task.target) return { is: 'already', deal };
    if (!canLeave(deal, task.target)) return { is: 'changed' };
    return checkDeal(deal, [], task, crm, seen);
  }

  const words = nameWords(task.fio);
  const samePhone = (c: Contact) => c.phones.some((p) => task.phones.includes(p));
  const usable = (contacts: Contact[]): Contact[] =>
    contacts.flatMap((c) => {
      const card = c.card;
      const isWordCard = card && !words.includes(card.word.toLowerCase()) && fullMatch(words, card.words);
      if (!isWordCard) return [c];
      if (task.cards?.skip.includes(card.word)) return [];
      // The word is not counted: the card is compared by the rest of its name.
      if (task.cards?.use.includes(card.word)) {
        return [{ ...c, words: card.words, lastName: lastNameOf(card.words) }];
      }
      // With the same phone the card was the person before there were settings, and still is.
      if (samePhone(c)) return [c];
      unknownCards.push(c);
      return [];
    });
  const first = await crm.findContacts(task.fio, task.phones);
  const found = { ...first, contacts: usable(first.contacts) };
  const isSure = (c: Contact) => fullMatch(words, c.words) || (samePhone(c) && similar(words, c.words));

  let sure = found.contacts.filter(isSure);
  let ownGroups = await groupContacts(sure, task, crm);
  const own = choose(ownGroups, task);
  if (own) return finish(own, task, crm, seen);

  // No suitable deal yet: look wider.
  const [allByLastName, allByFirstNames] = await Promise.all([
    crm.findNamesakes(task.fio),
    crm.findByFirstNames(task.fio),
  ]);
  const byLastName = { ...allByLastName, contacts: usable(allByLastName.contacts) };
  const byFirstNames = usable(allByFirstNames);
  const known = new Set(sure.map((c) => c.id));
  const late = uniqueContacts([...byLastName.contacts, ...byFirstNames]).filter(
    (c) => isSure(c) && !known.has(c.id),
  );
  if (late.length > 0) {
    sure = [...sure, ...late];
    ownGroups = await groupContacts(sure, task, crm);
    const second = choose(ownGroups, task);
    if (second) return finish(second, task, crm, seen);
  }

  const shared = choose(await sharedDeals(task, crm), task);
  if (shared) return finish(shared, task, crm, seen);

  // Nobody fits exactly: the same last name with another first name, a half of a double last name,
  // or the same phone with another name.
  const last = lastNameOf(words);
  const close = (c: Contact) => samePhone(c) || similar(words, c.words) || halfMatch(words, c.words);
  const namesakes = uniqueContacts([...found.contacts, ...byLastName.contacts]).filter(
    (c) => !isSure(c) && (sameWord(c.lastName, last) || samePhone(c) || halfMatch(words, c.words)),
  );
  // Nothing in these deals fits, so those with office and date are in other stages.
  const otherDeals = unique(ownGroups.flatMap((g) => g.deals)).map((d) => d.deal);
  const none: Outcome =
    sure.length === 0
      ? { is: 'missing' }
      : { is: 'noDeal', deals: otherDeals.filter(filled).sort((a, b) => b.date.localeCompare(a.date)) };
  const truncated = found.truncated || byLastName.truncated;
  if (truncated || namesakes.length > MAX_NAMESAKES) return sure.length === 0 ? { is: 'tooMany' } : none;
  const openDeals = async (cards: Contact[], anyOffice: (c: Contact) => boolean) => {
    const lists = cards.map(async (c) =>
      (await crm.dealsOf(c.id))
        .filter((d) => filled(d) && canLeave(d, task.target))
        .filter((d) => anyOffice(c) || officeMatches(d.office, task.offices))
        .map((deal) => ({ deal, person: c.name, close: close(c) })),
    );
    return (await Promise.all(lists)).flat();
  };
  let doubtful = await openDeals(namesakes, samePhone);
  if (doubtful.length === 0 && sure.length === 0) {
    // The last resort: a typo in the last name. The question shows the office of every deal.
    const typos = byFirstNames.filter((c) => similar(words, c.words));
    const cards = await Promise.all(
      typos.map(async (c) => ({ person: c.name, deals: (await crm.dealsOf(c.id)).filter(filled) })),
    );
    doubtful = cards.flatMap(({ person, deals }) =>
      deals.filter((d) => canLeave(d, task.target)).map((deal) => ({ deal, person, close: true })),
    );
    // Such a card without a deal to ask about is still not «не найден».
    if (doubtful.length === 0 && cards.length > 0) return closestCard(cards, task);
  }
  if (doubtful.length === 0) return none;
  doubtful.sort((a, b) => Number(b.close) - Number(a.close));
  return {
    is: 'askDeal',
    why:
      sure.length === 0
        ? 'Точно такого человека в CRM нет, есть похожие.'
        : 'У этого человека нет подходящей сделки, но есть похожие люди.',
    deals: unique(doubtful.map(({ deal, person }) => ({ deal, person }))),
  };
}

/**
 * What is true about the similar card with the newest deal. None of the deals can leave its stage,
 * so nothing is moved and nothing is asked.
 */
function closestCard(cards: { person: string; deals: Deal[] }[], task: Task): Outcome {
  const newestFirst = (a: Deal, b: Deal) => b.date.localeCompare(a.date);
  const [card] = cards
    .map(({ person, deals }) => ({ person, deals: deals.toSorted(newestFirst) }))
    .sort((a, b) => (b.deals[0]?.date ?? '').localeCompare(a.deals[0]?.date ?? ''));
  if (!card) return { is: 'missing' };
  const { person, deals } = card;
  const inStage = deals.filter((d) => d.stage === task.target);
  // As for a sure person: the right office first, else the deal that is there in another office.
  const already = inStage.find((d) => officeMatches(d.office, task.offices)) ?? inStage[0];
  return already ? { is: 'already', deal: already, person } : { is: 'noDeal', deals, person };
}

async function groupContacts(contacts: Contact[], task: Task, crm: CrmReader): Promise<Group[]> {
  const words = nameWords(task.fio);
  const groups = new Map<string, Group>();
  const exact = contacts.filter((c) => fullMatch(words, c.words));
  const patronymics = new Set(exact.map((c) => patronymicOf(c.words)).filter(Boolean));
  await Promise.all(
    contacts.map(async (c) => {
      const isExact = exact.includes(c);
      const phone = c.phones.some((p) => task.phones.includes(p));
      const notes: string[] = [];
      if (!isExact) notes.push(`в CRM: ${c.name}`);
      else if (task.phones.length > 0 && c.phones.length > 0 && !phone) notes.push('в CRM другой телефон');
      const deals = (await crm.dealsOf(c.id)).map((deal) => ({ deal, person: c.name, notes }));
      // Cards with the same name are one person. Different patronymics are different people.
      const key = !isExact ? c.words.join(' ') : patronymics.size > 1 ? `=${patronymicOf(c.words)}` : '=';
      const group = groups.get(key) ?? { deals: [], certain: false };
      group.deals.push(...deals);
      group.certain ||= isExact && phone;
      groups.set(key, group);
    }),
  );
  return [...groups.values()];
}

/** Deals of other people where this person is an applicant. */
async function sharedDeals(task: Task, crm: CrmReader): Promise<Group[]> {
  const words = nameWords(task.fio);
  const groups = new Map<string, Group>();
  const stages = closes(task.target) ? undefined : ['5', '6', task.target];
  for (const deal of await crm.dealsByApplicant(task.fio, stages)) {
    const name = deal.applicants.find((a) => fullMatch(words, nameWords(a)));
    if (!name) continue;
    const key = patronymicOf(nameWords(name));
    const group = groups.get(key) ?? { deals: [], certain: false };
    group.deals.push({ deal, person: name, notes: [] });
    groups.set(key, group);
  }
  const unnamed = groups.get('');
  if (unnamed && groups.size === 2) {
    // «Петренко Олег» and «Петренко Олег Игоревич» are one person while there is no other patronymic.
    groups.delete('');
    for (const g of groups.values()) g.deals.push(...unnamed.deals);
  }
  return [...groups.values()];
}

type Choice =
  { is: 'one'; deal: Deal; notes: string[] } | Extract<Outcome, { is: 'already' } | { is: 'askDeal' }>;

/** Null = these people have no deal that fits in any way. */
function choose(groups: Group[], task: Task): Choice | null {
  const { target, offices } = task;
  let sorted = groups.map((g) => {
    const deals = unique(g.deals).filter((d) => filled(d.deal));
    const inOffice = deals.filter((d) => officeMatches(d.deal.office, offices));
    const elsewhere = deals.filter((d) => !officeMatches(d.deal.office, offices));
    return {
      certain: g.certain,
      fits: inOffice.filter((d) => canLeave(d.deal, target)),
      already: inOffice.filter((d) => d.deal.stage === target),
      other: elsewhere.filter((d) => canLeave(d.deal, target)),
      otherAlready: elsewhere.filter((d) => d.deal.stage === target),
    };
  });
  const otherAlready = sorted.flatMap((g) => g.otherAlready);
  sorted = sorted.filter((g) => g.fits.length + g.already.length + g.other.length > 0);
  const certain = sorted.filter((g) => g.certain);
  if (sorted.length > 1 && certain.length === 1) sorted = certain;

  const fits = sorted.flatMap((g) => g.fits);
  const already = sorted.flatMap((g) => g.already)[0] ?? otherAlready[0];
  const other = sorted.flatMap((g) => g.other);
  const ask = (why: string, deals: FoundDeal[], elsewhere = false): Choice => ({
    is: 'askDeal',
    why,
    deals: unique(deals.map(({ deal, person }) => ({ deal, person }))),
    ...(elsewhere && { elsewhere }),
  });

  if (sorted.length > 1 && fits.length + other.length > 0) {
    return ask('В CRM несколько разных людей с таким именем.', fits.length > 0 ? fits : other);
  }
  const [first] = fits;
  if (first && closes(target) && sorted[0]?.already.length) {
    return ask('У человека уже есть сделка в этой стадии, но есть и другая.', fits);
  }
  if (first && fits.length === 1) return { is: 'one', deal: first.deal, notes: first.notes };
  if (first) return ask('У человека несколько подходящих сделок.', fits);
  if (sorted.some((g) => g.already.length > 0) && already) return { is: 'already', deal: already.deal };
  // A deal in another office exists only when there is a filter, so the filter is named.
  if (other.length > 0) {
    return ask(`Сделка есть, но не там, где я искал: ${officesText(offices)}.`, other, true);
  }
  return already ? { is: 'already', deal: already.deal } : null;
}

function finish(choice: Choice, task: Task, crm: CrmReader, seen: string[][]): Promise<Outcome> | Outcome {
  return choice.is === 'one' ? checkDeal(choice.deal, choice.notes, task, crm, seen) : choice;
}

/** The last checks before a deal goes to the plan: whose deal it is and who else is in it. */
async function checkDeal(
  deal: Deal,
  notes: string[],
  task: Task,
  crm: CrmReader,
  seen: string[][],
): Promise<Outcome> {
  const self = nameWords(task.fio);
  if (!deal.applicants.some((a) => fullMatch(self, nameWords(a)))) {
    return checkApplicants(deal, notes, task, crm, seen);
  }
  const main = deal.contactId ? await crm.contact(deal.contactId) : null;
  if (main && fullMatch(self, main.words)) return checkApplicants(deal, notes, task, crm, seen);
  const name = main?.name || 'не указан';
  const isInMessage = main && task.message?.some((m) => fullMatch(nameWords(m), main.words));
  // Moving it would change the stage of somebody nobody wrote about.
  if (!isInMessage && !task.ignoreMain) return { is: 'askShared', deal, main: name };
  const move = await checkApplicants(deal, [...notes, `соискатель в сделке: ${name}`], task, crm, seen);
  return move.is === 'move' ? { ...move, main: name } : move;
}

async function checkApplicants(
  deal: Deal,
  notes: string[],
  task: Task,
  crm: CrmReader,
  seen: string[][],
): Promise<Outcome> {
  const self = nameWords(task.fio);
  const unknown: { name: string; deal?: Deal }[] = [];
  const ownDeals: string[] = [];
  for (const name of task.ignoreApplicants ? [] : deal.applicants) {
    const words = nameWords(name);
    if (fullMatch(words, self) || seen.some((s) => fullMatch(words, s))) continue;
    const { contacts } = await crm.findContacts(name, []);
    const deals = (
      await Promise.all(contacts.filter((c) => fullMatch(words, c.words)).map((c) => crm.dealsOf(c.id)))
    )
      .flat()
      .filter((d) => d.id !== deal.id && filled(d));
    const near = deals.some(
      (d) => d.office === deal.office && Math.abs(Date.parse(d.date) - Date.parse(deal.date)) <= 3 * DAY_MS,
    );
    if (near) ownDeals.push(`соискатель ${name}: есть своя сделка`);
    else unknown.push({ name, deal: deals.at(-1) });
  }
  const allNotes = [...notes, ...ownDeals];
  return unknown.length > 0
    ? { is: 'askApplicant', deal, notes: allNotes, applicants: unknown }
    : { is: 'move', deal, notes: allNotes };
}

const uniqueContacts = (contacts: Contact[]): Contact[] => [
  ...new Map(contacts.map((c) => [c.id, c])).values(),
];

const unique = <T extends FoundDeal>(deals: T[]): T[] => [
  ...new Map(deals.map((d) => [d.deal.id, d])).values(),
];
