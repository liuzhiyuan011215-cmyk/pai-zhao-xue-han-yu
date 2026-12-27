// Offline only. Prepare a separate Drizzle directory, never edit the source journal or database.
import { DatabaseSync } from 'node:sqlite';
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';

const [, , snapshot, out] = process.argv;
if (!snapshot || !out || basename(realpathSync(snapshot)) === 'app.db') {
  throw new Error('Use an exported, standalone SQLite snapshot and a new output directory');
}
const db = new DatabaseSync(snapshot, { readOnly: true });
const src = new URL('../drizzle/', import.meta.url);
const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', src), 'utf8'));
const last = db.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1').get();
const columns = table => db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(r => r.name);
const words = columns('words');
const photos = columns('photos');
db.close();

function source(entry) {
  const sql = readFileSync(new URL(entry.tag + '.sql', src), 'utf8');
  if (createHash('sha256').update(sql).digest('hex') !== last.hash) throw new Error('Unexpected migration hash');
  return sql;
}

const [first, second] = journal.entries;
const origin = journal.entries[7];
let createTables;
if (last?.created_at === 1798379000000 && words.includes('origin_photo_id') && !photos.includes('upload_id')) {
  source(origin);
  origin.when = last.created_at;
} else if (last?.created_at === first.when && !words.length && !photos.length) {
  source(first);
  // Only create the two missing tables. Never drop an old template's user records.
  const sql = readFileSync(new URL(second.tag + '.sql', src), 'utf8');
  createTables = sql.slice(sql.indexOf('CREATE TABLE photos'));
  if (!createTables.startsWith('CREATE TABLE photos') || /\bDROP\b/i.test(createTables)) throw new Error('Unexpected 0002');
  second.when = first.when + 1;
} else {
  throw new Error('Not an isolated 0001 or the known early 0008. No output written.');
}

mkdirSync(out);
cpSync(src, out, { recursive: true });
if (createTables) writeFileSync(join(out, second.tag + '.sql'), createTables);
writeFileSync(join(out, 'meta/_journal.json'), JSON.stringify(journal, null, 2) + '\n');
