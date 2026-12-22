// Table files → text for the LLM (SPEC §2, §3).
import { strFromU8, unzipSync } from 'fflate';
import readXlsx from 'read-excel-file/node';
import { isPatronymic } from './names.ts';
import { EMAIL, norm, splitLines } from './text.ts';

export const TABLE_TITLE = 'Таблица из файла:';
export const EMPTY = '(пусто)';
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** The answer of the LLM is limited, so a larger sheet is sent in parts. */
const MAX_PEOPLE = 40;
const MAX_UNPACKED_BYTES = 40 * 1024 * 1024;

export class UnreadableFile extends Error {}

type Grid = string[][];

/** What goes to the LLM, and the rows that have a person. */
export interface Source {
  text: string;
  people: PersonRow[];
}

/** One source per visible sheet, several for a large one. Throws UnreadableFile when the file is not a readable table. */
export async function readTable(name: string, bytes: Uint8Array): Promise<Source[]> {
  const ext = name.toLowerCase().split('.').pop();
  if (bytes.length > MAX_FILE_BYTES || (ext !== 'xlsx' && ext !== 'csv')) throw new UnreadableFile();
  let grids: Grid[];
  try {
    grids = ext === 'csv' ? [parseCsv(decode(bytes))] : await readSheets(bytes);
  } catch {
    throw new UnreadableFile();
  }
  return grids.flatMap(gridToSources);
}

async function readSheets(bytes: Uint8Array): Promise<Grid[]> {
  let unpacked = 0;
  const files = unzipSync(bytes, {
    filter: (f) => {
      unpacked += f.originalSize;
      if (unpacked > MAX_UNPACKED_BYTES) throw new UnreadableFile();
      return f.name === 'xl/workbook.xml';
    },
  });
  const workbook = files['xl/workbook.xml'];
  if (!workbook) throw new UnreadableFile();
  // The library returns all sheets in the workbook order but does not tell which ones are hidden.
  const tags = strFromU8(workbook).match(/<(?:\w+:)?sheet\s[^>]*>/g) ?? [];
  const sheets = await readXlsx(Buffer.from(bytes));
  if (tags.length !== sheets.length) throw new UnreadableFile();
  return sheets
    .filter((_, i) => !/\sstate=["'](?:hidden|veryHidden)["']/.test(tags[i] ?? ''))
    .map((s) => s.data.map((row) => row.map(cellText)));
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10).split('-').reverse().join('.');
  return String(value);
}

function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1251').decode(bytes); // Russian Excel
  }
}

export function parseCsv(text: string): Grid {
  const firstLine = splitLines(text)[0] ?? '';
  const count = (d: string) => firstLine.split(d).length;
  const delimiter = [';', ',', '\t'].reduce((best, d) => (count(d) > count(best) ? d : best));
  const rows: Grid = [[]];
  let cell = '';
  let quoted = false;
  const endCell = () => {
    rows.at(-1)?.push(cell);
    cell = '';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delimiter) endCell();
    else if (c === '\n') {
      endCell();
      rows.push([]);
    } else if (c !== '\r') cell += c;
  }
  endCell();
  return rows;
}

const PERSON_HEADER =
  /(?:^|[^а-я])ф\.?\s*и\.?\s*о(?:[^а-я]|$)|фамилия.*имя|кандидат|соискател|сотрудник|работник/;
const OTHER_PERSON = /оператор|рекрутер|менеджер|куратор|специалист/;
const MAIL_HEADER = /почт|e-?mail|контакт/;
const DROPPED_COLUMN = /возраст|гражданство|дата\s+рождения/;

const isFullNameHeader = (cell: string) => PERSON_HEADER.test(cell) && !OTHER_PERSON.test(cell);

/** The header is the first row that names a person column, else the first row with two filled cells. */
function headerIndex(rows: Grid): number {
  const named = rows
    .slice(0, 15)
    .findIndex((r) => r.length > 1 && r.map(norm).some((c) => isFullNameHeader(c) || /^фамилия/.test(c)));
  return named >= 0 ? named : rows.findIndex((r) => r.filter(Boolean).length > 1);
}

function gridToSources(grid: Grid): Source[] {
  const rows = grid
    .map((r) => r.map((c) => c.replace(/\s+/g, ' ').replaceAll('|', '/').trim()))
    .filter((r) => r.some(Boolean));
  if (rows.length === 0) return [];
  const width = Math.max(...rows.map((r) => r.length));
  const header = rows.slice(0, headerIndex(rows) + 1);
  const columns = Array.from({ length: width }, (_, i) => i).filter(
    (i) => rows.some((r) => r[i]) && !header.some((r) => DROPPED_COLUMN.test(norm(r[i] ?? ''))),
  );
  const kept = rows.map((r) => columns.map((i) => r[i] ?? '')).filter((r) => r.some(Boolean));
  const lines = kept.map((r) => {
    const filled = r.filter(Boolean);
    return filled.length === 1 ? (filled[0] ?? '') : r.map((c) => c || EMPTY).join(' | ');
  });
  const people = personRows(kept, lines);
  // Without a header the first rows may be people already: they must not be repeated.
  const firstPerson = people.findIndex((p) => p !== null);
  const head = lines.slice(0, Math.min(headerIndex(kept) + 1, Math.max(0, firstPerson)));
  const parts: { lines: string[]; people: PersonRow[] }[] = [{ lines: [], people: [] }];
  for (let i = head.length; i < lines.length; i++) {
    const person = people[i];
    if (person && parts.at(-1)?.people.length === MAX_PEOPLE) parts.push({ lines: [], people: [] });
    parts.at(-1)?.lines.push(lines[i] ?? '');
    if (person) parts.at(-1)?.people.push(person);
  }
  return parts.map((p) => ({ text: [TABLE_TITLE, ...head, ...p.lines].join('\n'), people: p.people }));
}

export interface PersonRow {
  line: string;
  fio: string;
}

/**
 * A table row as a question quotes it (SPEC §7): one cell per line with the header of its column, empty
 * cells left out. The header is the nearest row above with the same number of cells that is not a person
 * and has no empty cell (the source row of a report has as many cells as the rows of its people).
 * `lines` are the rows of the table text, `people` its rows with a person. No such row → the row as it is.
 */
export function rowWithHeaders(lines: string[], line: string, people: PersonRow[]): string {
  const cells = line.split(' | ');
  const isHeader = (l: string): boolean => {
    const names = l.split(' | ');
    return names.length === cells.length && !names.includes(EMPTY) && !people.some((p) => p.line === l);
  };
  const header =
    cells.length > 1 ? lines.slice(0, Math.max(0, lines.indexOf(line))).findLast(isHeader) : undefined;
  if (!header) return line;
  const names = header.split(' | ');
  return cells.flatMap((cell, i) => (cell === EMPTY ? [] : [`${names[i]}: ${cell}`])).join('\n');
}

/** A typed text or a table that is already written as a text (the cases of `pnpm eval`). */
export function textSource(text: string): Source {
  if (!text.startsWith(TABLE_TITLE)) return { text, people: [] };
  const lines = splitLines(text).slice(1).filter(Boolean);
  const rows = lines.map((l) => l.split(' | ').map((c) => (c === EMPTY ? '' : c)));
  return { text, people: personRows(rows, lines).filter((p) => p !== null) };
}

/** For every row its person or null. Used to check that the LLM has not lost any. */
function personRows(rows: Grid, lines: string[]): (PersonRow | null)[] {
  const at = headerIndex(rows);
  const header = (rows[at] ?? []).map(norm);
  const full = header.findIndex(isFullNameHeader);
  const parts = [/^фамилия/, /^имя/, /^отчество/].map((re) => header.findIndex((c) => re.test(c)));
  const columns = full >= 0 ? [full] : (parts[0] ?? -1) >= 0 ? parts.filter((i) => i >= 0) : [];
  return lines.map((line, i) => {
    const row = rows[i] ?? [];
    if (columns.length > 0 && i <= at) return null;
    const fio =
      columns.length > 0 && row.length > 1
        ? lettersOnly(columns.map((c) => row[c] ?? '').join(' '))
        : (row.map(lettersOnly).find(looksLikeFullName) ?? '');
    // The report puts the source («КА Ромашка | agency@example.com») above its people.
    const isGroup = row.some((c, j) => c.search(EMAIL) >= 0 && !MAIL_HEADER.test(header[j] ?? ''));
    if (isGroup || isCompany(fio)) return null;
    return fio && !/итого|всего/i.test(fio) && !isFullNameHeader(norm(fio)) ? { line, fio } : null;
  });
}

const lettersOnly = (cell: string): string =>
  (cell.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').match(/\p{L}[\p{L}'’-]*/gu) ?? []).join(' ');

/** «КА Ромашка», «ООО Ромашка». In a table typed in capitals «ОЛЕГ» is not such a word. */
function isCompany(name: string): boolean {
  const words = name.split(' ');
  if (words.some((w) => /^(?:КА|ООО|ИП)$/.test(w))) return true;
  return name !== name.toUpperCase() && words.some((w) => /^[А-ЯЁA-Z]{2,4}$/.test(w));
}

function looksLikeFullName(text: string): boolean {
  const words = text.split(' ');
  return (
    (words.length === 3 || words.length === 4) &&
    words.slice(0, 3).every((w) => /^[А-ЯЁ]/.test(w)) &&
    words.some((w) => isPatronymic(norm(w)))
  );
}
