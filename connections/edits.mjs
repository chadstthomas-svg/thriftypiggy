import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { replaceFile } from '../files.mjs';
import * as json from './jsonc.mjs';
import * as toml from './toml.mjs';

// Changes other apps' settings files so that every change can be taken back. If nobody touched the
// file since, undo gives back the very same bytes. If someone did, only our own values are taken
// back, and a value that was changed since is left alone.

const KEPT_BACKUPS = 5;
const kind = file => (file.endsWith('.toml') ? toml : json);
const hash = text => createHash('sha256').update(text).digest('hex');
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const load = async file => { try { return await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

export async function look(file, path) {
  const text = await load(file);
  return text === null || !text.trim() ? undefined : kind(file).get(text, path);
}

async function save(file, text, expected) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  const mode = await stat(file).then(info => info.mode, () => 0o600);
  await writeFile(temporary, text, { mode });
  // The app may have saved its settings in the meantime; then those count, and we do not.
  if ((await load(file)) !== expected) { await rm(temporary, { force: true }); throw new Error('That app is changing its settings right now. Try again in a moment.'); }
  await replaceFile(temporary, file);
}

async function backUp(file, folder) {
  await mkdir(folder, { recursive: true });
  const name = basename(file);
  const backup = join(folder, `${name}.${new Date().toISOString().replace(/[:.]/g, '-')}.${hash(file).slice(0, 6)}.bak`);
  await copyFile(file, backup);
  const older = (await readdir(folder)).filter(other => other.startsWith(`${name}.`) && other.endsWith(`.${hash(file).slice(0, 6)}.bak`)).sort().slice(0, -KEPT_BACKUPS);
  return { backup, older: older.map(other => join(folder, other)) };
}

/** Sets values ({ path, value }) in one file. The result is what `undo` needs. */
export async function change(file, changes, backups) {
  const before = await load(file);
  let text = before ?? '';
  const record = { file, backup: null, created: before === null, changes: [] };
  for (const { path, value } of changes) {
    const old = text.trim() ? kind(file).get(text, path) : undefined;
    // How much of the path is there already; groups that only exist for our value go with it again.
    let had = 0;
    if (text.trim()) while (had < path.length && kind(file).get(text, path.slice(0, had + 1)) !== undefined) had += 1;
    record.changes.push({ path, value, had, ...(old === undefined ? {} : { old }) });
    text = kind(file).set(text, path, value);
    if (!equal(normal(kind(file).get(text, path)), normal(value))) throw new Error('This settings file is not laid out as expected, so it was left alone.');
  }
  if (text === before) return record;
  let older = [];
  if (before !== null) ({ backup: record.backup, older } = await backUp(file, backups));
  await save(file, text, before);
  record.after = hash(text);
  for (const path of older) await rm(path, { force: true });
  return record;
}

// TOML hands back lists as they are written.
const normal = value => (value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normal(item)])) : Array.isArray(value) ? value.join('|') : typeof value === 'string' && /^\[.*\]$/.test(value) ? [...value.matchAll(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g)].map(match => match[1] ?? JSON.parse(`"${match[2]}"`)).join('|') : value);

/** Removes one value, whoever put it there. */
export async function drop(file, path, backups) {
  const text = await load(file);
  if (text === null || !text.trim()) return;
  const next = kind(file).remove(text, path);
  if (next === text) return;
  await backUp(file, backups);
  await save(file, next, text);
}

/** Takes a change back. Returns the paths that someone else changed since, which stay as they are. */
export async function undo(record) {
  const text = await load(record.file);
  if (text === null || record.after === undefined) return [];
  if (hash(text) === record.after) {
    if (record.created) { await rm(record.file); return []; }
    const before = await load(record.backup);
    // The backup has done its work, and it may hold keys.
    if (before !== null) { await save(record.file, before, text); await rm(record.backup, { force: true }); return []; }
  }
  const { get, set, remove } = kind(record.file);
  const left = [];
  let next = text;
  for (const { path, value, old, had } of record.changes.toReversed()) {
    const now = get(next, path);
    if (now === undefined) continue;
    if (!equal(normal(now), normal(value))) { left.push(path); continue; }
    next = old === undefined ? remove(next, path) : set(next, path, old);
    if (old === undefined) for (let depth = path.length - 1; depth > had && equal(get(next, path.slice(0, depth)), {}); depth -= 1) next = remove(next, path.slice(0, depth));
  }
  if (next !== text) await save(record.file, next, text);
  return left;
}
