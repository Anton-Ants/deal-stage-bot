// One-time import of old names into people_seen: node src/import-people.ts <file.md | ->
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Store } from './store.ts';
import { splitLines } from './text.ts';

const SECTION = '## Все ФИО из списков';

/** Lines `- <label>: ФИО; ФИО (note); …` of the section. `skipped` = non-empty lines of another form. */
export function parsePeople(markdown: string): { names: string[]; skipped: number } {
  const lines = splitLines(markdown);
  const start = lines.findIndex((l) => l.trim() === SECTION);
  if (start < 0) throw new Error(`No section «${SECTION}»`);
  const names: string[] = [];
  let skipped = 0;
  for (const line of lines.slice(start + 1)) {
    if (/^##?\s/.test(line)) break;
    // The label may have a time in it («03.02 12:30: …»), so the colon must be followed by a space.
    const list = line.match(/^\s*-\s.*?:\s+(.*)$/)?.[1];
    if (list === undefined) {
      if (line.trim()) skipped++;
      continue;
    }
    for (const part of list.replace(/\([^)]*\)/g, ' ').split(';')) {
      const name = part
        .replace(/\s+/g, ' ')
        .replace(/[\s.,]+$/, '')
        .trim();
      if (name) names.push(name);
    }
  }
  return { names, skipped };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const path = process.argv[2];
  const dbPath = process.env.DB_PATH;
  if (!path || !dbPath) throw new Error('Usage: DB_PATH=<db> node src/import-people.ts <file.md | ->');
  const { names, skipped } = parsePeople(readFileSync(path === '-' ? 0 : path, 'utf8'));
  const store = new Store(dbPath);
  const added = store.addPeople(names);
  store.close();
  console.log(`Имён в файле: ${names.length}, новых: ${added}, непонятных строк: ${skipped}`);
}
