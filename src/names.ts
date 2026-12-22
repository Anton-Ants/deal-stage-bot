// Comparing names (SPEC §6).
import { norm } from './text.ts';

const OGLY = /^(?:оглы|оглу|кызы|угли|кизи)$/;
const PATRONYMIC = /(?:вич|ьич|мич|вна|чна|шна|оглы|оглу|кызы|угли|кизи)$/;

/** Words of a name in the compared form, in their order, without repeats. Notes in brackets are dropped. */
export function nameWords(name: string): string[] {
  const words =
    norm(name)
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/(\p{L})\s*[-–—]\s*(?=\p{L})/gu, '$1-')
      .match(/\p{L}[\p{L}'’-]*/gu) ?? [];
  const out: string[] = [];
  for (const word of words) {
    if (OGLY.test(word) && out.length > 0) out[out.length - 1] += ` ${word}`;
    else if (!out.includes(word)) out.push(word);
  }
  return out;
}

export const isPatronymic = (word: string): boolean => PATRONYMIC.test(word);

/** Place of the patronymic, or null when there is none or it cannot be told from a last name. */
function patronymicIndex(words: string[]): number | null {
  if (words.length < 3) return null;
  const found = words.flatMap((w, i) => (i > 0 && isPatronymic(w) ? [i] : []));
  if (found.length > 1) return null; // «Олег Игоревич Мацкевич»
  return found[0] ?? words.length - 1;
}

const noHyphens = (word: string): string => word.replace(/[\s-]/g, '');

/** «Аль-Варис», «Аль Варис» and «Альварис» are the same last name. */
export const sameWord = (a: string, b: string): boolean => noHyphens(a) === noHyphens(b);

/** All ways to write neighbouring words together: «аль варис камелия» → also «альварис камелия». */
function joinings(words: string[]): string[][] {
  const [first = '', ...rest] = words;
  // A text of more than 6 words is not a name but a comment.
  if (rest.length === 0 || words.length > 6) return [words];
  return joinings(rest).flatMap(([next = '', ...more]) => [
    [first, next, ...more],
    [first + next, ...more],
  ]);
}

const sameWords = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((w) => b.includes(w));

/** The same words, also when a double name is written with a hyphen, a space or together. */
function sameName(a: string[], b: string[]): boolean {
  const [x, y] = [a.map(noHyphens), b.map(noHyphens)];
  if (x.length < 2 || y.length < 2 || x.join('').length !== y.join('').length) return false;
  const ys = joinings(y);
  return joinings(x).some((j) => ys.some((k) => sameWords(j, k)));
}

const withoutPatronymic = (words: string[]): string[] => {
  const skip = patronymicIndex(words);
  return skip === null ? [] : words.filter((_, i) => i !== skip);
};

/** The same person by name: any word order, the patronymic may be missing on one side. */
export function fullMatch(a: string[], b: string[]): boolean {
  const short = a.length <= b.length ? a : b;
  if (short.length < 2) return false;
  // «Анна Львовна»: there is no last name, it could be anyone.
  if (short.length === 2 && short.some((w) => /(?:вна|чна|шна)$/.test(w))) return false;
  return sameName(a, b) || sameName(withoutPatronymic(a), b) || sameName(a, withoutPatronymic(b));
}

/** A last name of two words without a hyphen is possible: «Аль Варис Камелия», «Аль Варис Камелия Яхья». */
export const maybeDouble = (words: string[]): boolean =>
  words.length > 3 || (words.length === 3 && !words.slice(1).some(isPatronymic));

/** The name with only one half of a double last or first name. Short halves («аль») say nothing. */
function halves(words: string[]): string[][] {
  const out = words.flatMap((word, i) =>
    word.includes('-')
      ? word
          .split('-')
          .filter((p) => p.length > 3)
          .map((p) => words.with(i, p))
      : [],
  );
  const [first = '', second = '', ...rest] = words;
  if (maybeDouble(words)) out.push(...[first, second].filter((p) => p.length > 3).map((p) => [p, ...rest]));
  return out;
}

/** One side has only a half of a double name: «Аль-Варис Камелия» and «Варис Камелия». */
export const halfMatch = (a: string[], b: string[]): boolean =>
  halves(a).some((h) => fullMatch(h, b)) || halves(b).some((h) => fullMatch(a, h));

/** The patronymic of a name, or '' if there is none. */
export function patronymicOf(words: string[]): string {
  const i = patronymicIndex(words);
  return i === null ? '' : (words[i] ?? '');
}

/** The last name. The usual order is last name first; «Имя Отчество Фамилия» is recognised too. */
export function lastNameOf(words: string[]): string {
  const [first = '', second = '', third = ''] = words;
  return third && isPatronymic(second) && !isPatronymic(third) ? third : first;
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(
        Math.min(
          (row[j] ?? 0) + 1,
          (next[j - 1] ?? 0) + 1,
          (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

/** A typo or a variant of the name (Наталья/Наталия). Without the same phone it is only a reason to ask. */
export function similar(a: string[], b: string[]): boolean {
  const [short, long] = (a.length <= b.length ? [a, b] : [b, a]).map((n) => n.map(noHyphens)) as [
    string[],
    string[],
  ];
  if (closeWords(short, long)) return true;
  // «Аль Вариз Камелия» and «Аль-Варис Камелия»: one side has the double name in two words.
  return long.some(
    (w, i) =>
      i > 0 && closeWords(short, [...long.slice(0, i - 1), `${long[i - 1]}${w}`, ...long.slice(i + 1)]),
  );
}

function closeWords(a: string[], b: string[]): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 2 || long.length - short.length > 1) return false;
  const rest = [...long];
  let exact = 0;
  // Exact words first, so that a close word does not take their place.
  for (const word of [...short].sort((x, y) => Number(long.includes(y)) - Number(long.includes(x)))) {
    const limit = word.length >= 5 ? 2 : 1;
    const i = rest.includes(word) ? rest.indexOf(word) : rest.findIndex((w) => distance(w, word) <= limit);
    if (i < 0) return false;
    if (rest[i] === word) exact++;
    rest.splice(i, 1);
  }
  return exact > 0;
}
