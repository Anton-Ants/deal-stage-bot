// Cleaning of a message before it goes to the LLM (SPEC §3).

const LATIN = 'ABCEHKMOPTXYaceopxykmt';
const CYRILLIC = 'АВСЕНКМОРТХУасеорхукмт';

/** NFKC, no invisible characters, Cyrillic instead of look-alike Latin letters inside Cyrillic words. */
export function fixLetters(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/\p{L}+/gu, (word) =>
      /[а-яё]/i.test(word) ? word.replace(/[A-Za-z]/g, (c) => CYRILLIC[LATIN.indexOf(c)] ?? c) : word,
    );
}

/** The form in which texts are compared: case and Ё/Е do not matter. */
export const norm = (text: string): string => fixLetters(text).toLowerCase().replaceAll('ё', 'е');

/** All words of a text in the compared form. Hyphenated words are included whole and in parts. */
export function wordSet(text: string): Set<string> {
  const words = norm(text).match(/\p{L}[\p{L}'’]*(?:-\p{L}[\p{L}'’]*)*/gu) ?? [];
  return new Set(words.flatMap((w) => [w, ...w.split('-')]));
}

/** Digits only; Russian numbers always start with 7. */
export function phoneDigits(phone: string): string {
  const d = phone.replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('8')) return `7${d.slice(1)}`;
  return d.length === 10 ? `7${d}` : d;
}

const SEP = '[ \\t().\\-–—]*';
const PHONE = new RegExp(
  `(?<!\\d)(?:\\+?7|8)?${SEP}[3489]\\d{2}${SEP}\\d{3}${SEP}\\d{2}${SEP}\\d{2}(?!\\d)` +
    '|\\+\\d[\\d ()\\-–—]{8,17}\\d',
  'g',
);
const FULL_DATE = /(?<!\d)\d{1,2}\.\d{1,2}\.\d{4}(?!\d)(?:\s*г\.?\s?р\.?(?![а-яё]))?/gi;
// Only brackets made of nothing but article numbers: «(33 смены)» and «(ст.158, не оформлен)» stay.
const ARTICLES =
  /\((?=[^()]*(?:ст[.\s]*\d{2,3}|\d{3}(?:\.\d)?\s*ч[.\s]*\d))(?:\d|[\s.,;/-]|статья|ст|ч|п|ук|рф|и)+\)/gi;
export const EMAIL = /[\p{L}\d._%+-]+@[\p{L}\d-]+(?:\.[\p{L}\d-]+)+/gu;

export interface Cleaned {
  text: string;
  /** «[ТЕЛ1]» → digits */
  phones: Map<string, string>;
}

export function clean(source: string): Cleaned {
  const phones = new Map<string, string>();
  const labels = new Map<string, string>();
  const label = (raw: string): string => {
    const digits = phoneDigits(raw);
    let name = labels.get(digits);
    if (!name) {
      name = `[ТЕЛ${phones.size + 1}]`;
      labels.set(digits, name);
      phones.set(name, digits);
    }
    // The match may start with a separator, keep the words apart.
    return /^[ \t]/.test(raw) ? ` ${name}` : name;
  };
  const lines: string[] = [];
  for (const line of splitLines(fixLetters(source))) {
    const cleaned = line
      .replace(/\[ТЕЛ\d+\]/gi, '')
      .replace(EMAIL, '[почта]')
      .replace(FULL_DATE, '')
      .replace(ARTICLES, '')
      .replace(PHONE, label)
      .replace(/[ \t]+/g, ' ')
      .trim();
    // A line that became empty must go: an empty line would split the block in two.
    if (cleaned || !line.trim()) lines.push(cleaned);
  }
  return { text: lines.join('\n').trim(), phones };
}

export const splitLines = (text: string): string[] => text.split(/\r\n|[\n\r\u2028\u2029]/);

/** Blocks are separated by empty lines. */
export const splitBlocks = (text: string): string[] =>
  splitLines(text)
    .join('\n')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
