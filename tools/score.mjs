// Compares ways of shrinking on your saved chats (tools/record.mjs): of what a chat needed again after it was shrunk, how
// much was still there? It runs the gateway's own shrinking, so what the app keeps by itself is part of every score.
//
//   node tools/score.mjs                                      no model at all, and a pick by chance
//   node --env-file=.env tools/score.mjs --model scaledown    ScaleDown itself, which uses your credit
//   node tools/score.mjs --model luna --model mac             GPT-6 Luna, and Qwen on your own machine
//   node tools/score.mjs --model http://127.0.0.1:9000        any service that answers like ScaleDown
//
// "none" shows what is left without any model: quoted messages, the list of files, single lines. "random" picks lines by
// chance, about as many as ScaleDown would keep. A model worth running has to beat both. "+check" behind a name, as in
// scaledown+check, puts lost names and values back (tools/details.mjs).
//
//   --freeze      work on a new copy of the saved chats; without it the last such copy is used, so that scores stay comparable
//   --runs 3      ask every model so many times, because no two answers are the same
//   --set final   the chats held back for the last test, or "try", or "all"; from 8 long chats on, "try" is what you get
//   --chats       every chat by itself as well
//   --start, --keep, --json     other sizes, and the figures as data
//
// What a model answered is kept beside the chats, so that scoring again asks for nothing twice. A chat only goes to a
// provider it has already used, to ScaleDown, or to your own machine.
//
// "Needed again" is what the model wrote afterwards that only the shrunk part held. Those replies were made with the notes of
// the day, so a detail they had lost and the model never looked up again is not counted. The row "looked up again" has only
// those it had to read a second time, and does not lean that way. "Made up" are details in the notes that were never in the chat.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createCompactor, estimateTokens } from '../compactor.mjs';
import { loadConfig } from '../server.mjs';
import { ARCHIVE_HEADER, formatFor } from '../shim.mjs';
import { detailsIn, labelsIn, readable, sameNumber } from './details.mjs';
import { ANSWERS, FROZEN, readChats, RECORDINGS } from './record.mjs';
import { checked, createWriter, findWriter } from './standin.mjs';

export const KINDS = { numbers: 'numbers, with a word', files: 'file names', names: 'names in code', lines: 'lines an edit copied', again: 'looked up again' };
/** So many long chats it takes before half of them are held back. */
const ENOUGH_CHATS = 8;
/** A tool that reads a file numbers its lines. Those numbers are not facts of the chat. */
const LINE_NUMBERS = /^\s*\d+(?:\t|→)/gm;
const MIN_COPIED = 25;
const QUIET = { info() {}, warn() {}, error() {} };
const FORMAT = formatFor('/v1/chat/completions');
const sha = value => createHash('sha256').update(value).digest();

const parsed = text => { try { return JSON.parse(text); } catch { return text; } };
const strings = value => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []);
const argumentsOf = message => (message.tool_calls ?? []).map(call => parsed(call.function?.arguments ?? ''));
const contentOf = message => (typeof message.content === 'string' ? message.content : (message.content ?? []).map(part => part.text ?? '').join('\n'));
const textOf = message => [message.role === 'tool' ? contentOf(message).replace(LINE_NUMBERS, '') : contentOf(message), ...argumentsOf(message).flatMap(strings)].join('\n');
/** All of a message, also what does not count as a detail, to tell whether something was made up. */
const everythingIn = message => [contentOf(message), ...(message.tool_calls ?? []).flatMap(call => [call.function?.name ?? '', call.function?.arguments ?? '']), textOf(message)].join('\n');

/** The lines a reply's edits copied from a file. */
const copiedBy = message => argumentsOf(message)
  .flatMap(input => [input, ...(input?.edits ?? [])])
  .flatMap(input => (input?.old_string ?? input?.old_str ?? input?.oldString ?? '').split('\n'))
  .map(line => line.trim()).filter(line => line.length >= MIN_COPIED && /[A-Za-z]/.test(line));

/** A saved chat as the gateway can take it. */
export function prepare({ messages, system }) {
  const answered = new Set(messages.filter(message => message.role === 'tool').map(message => message.tool_call_id));
  // A call whose result was never saved would keep every later place from being cut.
  const list = messages.map((message, index) => {
    if (!message.tool_calls || index === messages.length - 1) return message;
    const { tool_calls: calls, ...rest } = message;
    const kept = calls.filter(call => answered.has(call.id));
    return kept.length === calls.length ? message : { ...rest, ...(kept.length ? { tool_calls: kept } : {}) };
  });
  // The gateway only cuts behind what opens a chat.
  if (['assistant', 'tool'].includes(list[0]?.role)) list.unshift({ role: 'user', content: '(the start of this chat was not saved)' });
  if (system && list[0]?.role !== 'system') list.unshift({ role: 'system', content: system });
  return list;
}

// The two ways without a model answer as ScaleDown would.
const answering = write => async (_url, { body }) => {
  const { context, messages } = JSON.parse(body);
  return Response.json(context !== undefined
    ? { results: { success: true, compressed_prompt: write(context, false) } }
    : { choices: [{ message: { content: JSON.stringify({ summary: write(messages.at(-1).content, true), finish_reason: 'stop' }) } }] });
};
/** A summary of ScaleDown's runs to 1,000 to 3,000 tokens a piece. */
const SUMMARY_CHARS = 8000;

/** Lines picked by chance up to `most` characters, in their order. The same text always gives the same pick. */
function drawn(text, most) {
  const lines = [...new Set(text.split('\n'))].map((line, at) => ({ line, at, draw: sha(`${at}|${line}`).readUInt32BE(0) }));
  let room = most;
  const picked = lines.sort((one, other) => one.draw - other.draw).filter(({ line }) => line.length < room && (room -= line.length + 1) >= 0);
  return picked.sort((one, other) => one.at - other.at).map(({ line }) => line).join('\n') || '(nothing)';
}

export const STANDINS = {
  none: answering(() => '(notes left out)'),
  // Compress removes half of a text.
  random: answering((text, summary) => drawn(text, summary ? SUMMARY_CHARS : text.length / 2))
};

/** Keeps every answer on disk, by who was asked for what, and adds up how long the answers took. */
export function remembering(fetchImpl, { folder, name, run = 1, meter = { ms: 0, asked: 0 } }) {
  return async (url, options) => {
    const path = join(folder, `${sha(JSON.stringify([name, run, new URL(url).pathname, options.body])).toString('hex')}.json`);
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      meter.ms += saved.ms;
      return Response.json(saved.answer);
    } catch { /* not asked yet */ }
    const from = Date.now();
    const response = await fetchImpl(url, options);
    if (!response.ok) return response;
    const answer = await response.json();
    const ms = Date.now() - from;
    meter.ms += ms;
    meter.asked += 1;
    mkdirSync(folder, { recursive: true });
    writeFileSync(path, JSON.stringify({ name, run, ms, answer }));
    return Response.json(answer);
  };
}

/**
 * How to reach a way of shrinking: { config, fetchImpl, meter, provider }. `provider` is the only one whose chats may go there.
 */
export async function candidate(name, { start = 100000, keep = 20000, env = process.env, folder = null, run = 1, writer = findWriter } = {}) {
  const config = loadConfig({ SCALEDOWN_API_KEY: 'local', SCALEDOWN_TRIGGER_TOKENS: String(start), SCALEDOWN_PRESERVE_TOKENS: String(keep) });
  const meter = { ms: 0, asked: 0 };
  const [, base, check] = /^(.*?)(\+check)?$/.exec(name);
  const made = (fetchImpl, more = {}) => {
    const kept = folder && !STANDINS[base] ? remembering(fetchImpl, { folder, name: base, run, meter }) : fetchImpl;
    return { config, meter, fetchImpl: check ? checked(kept) : kept, provider: null, ...more };
  };
  if (STANDINS[base]) return made(STANDINS[base]);
  if (['luna', 'mac'].includes(base)) {
    const { ask, provider } = await writer(base);
    // Without a backup, so that the figures are its own.
    return made(createWriter({ ask, atOnce: base === 'luna' ? 3 : 1, limitMs: 110000, busyMs: Infinity }), { provider: base === 'luna' ? provider : null });
  }
  if (base !== 'scaledown') config.scaledownOrigin = new URL(base).origin;
  if (/(^|\.)scaledown\.ai$/i.test(new URL(config.scaledownOrigin).hostname)) {
    // The key goes to ScaleDown only. It takes one call at a time while the app is running.
    config.scaledownApiKey = env.SCALEDOWN_API_KEY?.trim() || '';
    config.scaledownConcurrency = 1;
    if (!config.scaledownApiKey) throw new Error('No ScaleDown key. Run it as: node --env-file=.env tools/score.mjs --model scaledown');
  }
  return made(globalThis.fetch);
}

/**
 * Shrinks a chat as the gateway would. For each shrink: where it happened, what was then sent and how long the answers took.
 * With `at` it shrinks at those places and no others, so that every way is measured at the same ones.
 */
export async function replay(items, { config, fetchImpl, meter = { ms: 0 } }, at = null, tools = []) {
  const stats = { compactions: 0, failures: 0, record() {} };
  const compactor = createCompactor(config, fetchImpl, QUIET, stats);
  const plan = { start: config.triggerTokens, keep: config.preserveTokens, most: Infinity };
  const rest = { model: 'score', ...(tools.length ? { tools } : {}) };
  const send = end => compactor.apply({ ...rest, messages: items.slice(0, end) }, FORMAT, 'score', plan);
  const shrinks = [];
  let size = estimateTokens(rest); // of the request as it would go out
  let counted = 0; // messages that are in that size
  for (let end = 1; end <= items.length; end += 1) {
    // A request ends where the model answers.
    if (end < items.length && items[end].role !== 'assistant') continue;
    if (at) {
      if (!at.includes(end)) continue;
    } else {
      while (counted < end) size += estimateTokens(items[counted++]);
      if (size <= plan.start) continue;
    }
    const from = meter.ms;
    const before = await send(end);
    await compactor.idle();
    const after = await send(end);
    if (after.after < before.after) shrinks.push({ end, messages: after.body.messages, ms: meter.ms - from });
    size = after.after;
    counted = end;
  }
  return { shrinks, failures: stats.failures };
}

const isNotes = message => typeof message.content === 'string' && message.content.startsWith(ARCHIVE_HEADER);
const nothing = () => ({ ...Object.fromEntries(Object.keys(KINDS).map(kind => [kind, { needed: 0, kept: 0 }])), shrinks: 0, notes: 0, ms: 0, details: 0, madeUp: 0 });

// A long chat is looked at once for every shrink and every way, so what is in a message is only worked out once.
const known = new WeakMap(); // message -> { details, labels }
const lookAt = message => known.get(message) ?? known.set(message, { details: detailsIn(textOf(message)), labels: labelsIn(textOf(message)) }).get(message);
const detailsOf = messages => new Map(messages.flatMap(message => [...lookAt(message).details]));
function labelsOf(messages) {
  const labels = new Map();
  for (const message of messages) for (const [number, words] of lookAt(message).labels) {
    const all = labels.get(number) ?? labels.set(number, new Set()).get(number);
    for (const word of words) all.add(word);
  }
  return labels;
}

/** What was needed again after each shrink, and how much of it the request sent then still held. */
export function measure(items, shrinks, tools = []) {
  const listed = strings(tools).concat(tools.flatMap(tool => Object.keys(tool.parameters?.properties ?? tool.input_schema?.properties ?? tool.function?.parameters?.properties ?? {}))).join('\n');
  const inTools = detailsIn(listed);
  const totals = { ...nothing(), shrinks: shrinks.length };
  shrinks.forEach(({ end, messages, ms }, index) => {
    const sent = new Set(messages);
    const raw = messages.filter(isNotes).map(message => message.content.slice(ARCHIVE_HEADER.length)).join('\n');
    const notes = readable(raw);
    const beside = messages.filter(message => !isNotes(message));
    const whole = beside.map(textOf).join('\n');
    const lost = items.slice(0, end).filter(item => !sent.has(item));
    const gone = lost.map(textOf).join('\n');
    const [inNotes, inGone, inSight] = [detailsIn(notes), detailsOf(lost), new Map([...detailsOf(beside), ...inTools])];
    const [labels, original] = [labelsIn(notes), labelsOf(lost)];

    totals.details += inNotes.size;
    const strange = [...inNotes.keys()].filter(detail => !inGone.has(detail) && !inSight.has(detail));
    // Part of a longer name or number is not made up.
    const all = strange.length ? `${items.slice(0, end).map(everythingIn).join('\n')}\n${JSON.stringify(tools)}`.replace(/(\d),(?=\d{3})/g, '$1') : '';
    totals.madeUp += strange.filter(detail => !all.includes(detail)).length;

    let seen = whole; // what can be copied from without the notes
    const readAgain = new Set();
    const counted = new Set();
    for (const message of items.slice(end, shrinks[index + 1]?.end ?? items.length)) {
      if (message.role === 'tool') for (const detail of lookAt(message).details.keys()) readAgain.add(detail);
      if (message.role === 'user') {
        seen += `\n${textOf(message)}`;
        for (const [detail, kind] of lookAt(message).details) inSight.set(detail, kind);
      }
      if (message.role !== 'assistant') continue;
      const count = (kind, key, held) => {
        if (counted.has(key)) return;
        counted.add(key);
        for (const each of readAgain.has(key) ? [kind, 'again'] : [kind]) {
          totals[each].needed += 1;
          if (held) totals[each].kept += 1;
        }
      };
      for (const [detail, kind] of lookAt(message).details) {
        if (inGone.has(detail) && !inSight.has(detail)) count(kind, detail, kind === 'numbers' ? sameNumber(detail, labels, original) : inNotes.has(detail));
      }
      for (const line of copiedBy(message)) if (gone.includes(line) && !seen.includes(line)) count('lines', `line:${line}`, raw.includes(line));
    }
    totals.notes += estimateTokens(raw);
    totals.ms += ms;
  });
  return totals;
}

/** Half of the chats, always the same ones, are for the last test only. */
export const isFinal = name => sha(name.replace(/\.\d+$/, ''))[0] % 2 === 1;

/**
 * Every way of shrinking on every chat, at the same places: { places, chats: [{ name, shrinks, results }], skipped }. `ways` has
 * a list of runs for every name; `results` has a list of totals for each.
 */
export async function score(saved, ways, { onChat = () => {}, places = new Map() } = {}) {
  const chats = [];
  const skipped = [];
  const every = Object.values(ways).flat();
  for (const chat of saved) {
    const items = prepare(chat);
    // Where chats are shrunk is found once, without a model, and then used for all.
    const at = places.get(chat.name) ?? (await replay(items, { config: every[0].config, fetchImpl: STANDINS.none }, null, chat.tools)).shrinks.map(shrink => shrink.end);
    places.set(chat.name, at);
    if (!at.length) continue;
    const used = new Set((chat.steps ?? []).map(step => step.provider));
    if (every.some(({ provider }) => provider && !used.has(provider))) { skipped.push(chat.name); continue; }
    onChat(chat.name, at.length);
    const runs = {};
    for (const [name, list] of Object.entries(ways)) {
      runs[name] = [];
      for (const way of list) runs[name].push(await replay(items, way, at, chat.tools));
    }
    // A place where one of them failed, or was not due because its notes had just been merged, is left out for all.
    const common = at.filter(end => Object.values(runs).flat().every(run => run.shrinks.some(shrink => shrink.end === end)));
    chats.push({ name: chat.name, shrinks: common.length, tried: at.length, results: Object.fromEntries(Object.entries(runs).map(([name, list]) => [name, list.map(({ shrinks, failures }) => ({
      ...measure(items, shrinks.filter(shrink => common.includes(shrink.end)), chat.tools), failures
    }))])) });
  }
  return { places: chats.reduce((sum, chat) => sum + chat.shrinks, 0), chats, skipped };
}

const mean = list => (list.length ? list.reduce((sum, value) => sum + value, 0) / list.length : NaN);

/**
 * One figure for each run of a way: the share in every chat, and then the mean of the chats, so that a long chat counts no more
 * than a short one.
 */
export function shares(chats, name, of) {
  const runs = chats[0]?.results[name].length ?? 0;
  return Array.from({ length: runs }, (_, run) => mean(chats.map(chat => of(chat.results[name][run])).filter(Number.isFinite)));
}

/** The figures as a table. With several runs: the mean, and the lowest and highest. */
export function table(chats) {
  const measured = chats.filter(chat => chat.shrinks);
  if (!measured.length) return 'No shrink worked for all of them.';
  const names = Object.keys(measured[0].results);
  const width = Math.max(18, ...names.map(name => name.length + 2));
  const row = (label, cells) => `${label.padEnd(34)}${cells.map(cell => String(cell).padStart(width)).join('')}`;
  const cell = (values, show) => (values.some(Number.isNaN) || !values.length ? '-' : `${show(mean(values))}${values.length > 1 ? ` (${show(Math.min(...values))}-${show(Math.max(...values))})` : ''}`);
  const line = (label, of, show) => row(label, names.map(name => cell(shares(measured, name, of), show)));
  const percent = value => `${Math.round(value * 100)}%`;
  const total = kind => measured.reduce((sum, chat) => sum + chat.results[names[0]][0][kind].needed, 0);
  return [
    row('still there of what was needed', names),
    ...Object.entries(KINDS).map(([kind, label]) => line(`${label} (${total(kind)})`, result => result[kind].kept / result[kind].needed, percent)),
    line('made up, of all details in them', result => result.madeUp / result.details, value => `${(value * 100).toFixed(1)}%`),
    line('notes, tokens', result => result.notes / result.shrinks, value => String(Math.round(value))),
    line('model time per shrink, seconds', result => result.ms / result.shrinks / 1000, value => value.toFixed(0)),
    row('failed shrinks', names.map(name => chats.reduce((sum, chat) => sum + chat.results[name].reduce((all, run) => all + run.failures, 0), 0)))
  ].join('\n');
}

/** A copy of the saved chats that stays as it is. */
export function freeze(folder) {
  const place = join(folder, FROZEN);
  mkdirSync(place, { recursive: true });
  const chats = from => readdirSync(from).filter(name => /^sess_.*\.json$/.test(name));
  for (const name of chats(place)) rmSync(join(place, name));
  for (const name of chats(folder)) copyFileSync(join(folder, name), join(place, name));
  return place;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    model: { type: 'string', multiple: true, default: ['none', 'random'] }, dir: { type: 'string', default: RECORDINGS }, freeze: { type: 'boolean' },
    runs: { type: 'string', default: '1' }, set: { type: 'string' }, chats: { type: 'boolean' },
    start: { type: 'string', default: '100000' }, keep: { type: 'string', default: '20000' }, json: { type: 'boolean' }
  } });
  if (values.set && !['try', 'final', 'all'].includes(values.set)) throw new Error('--set is try, final or all.');
  const frozen = join(values.dir, FROZEN);
  const place = values.freeze || !statSync(frozen, { throwIfNoEntry: false }) ? freeze(values.dir) : frozen;
  let saved = readChats(place);
  if (!saved.length) {
    console.log(`No saved chats in ${values.dir}. Save some with: node tools/record.mjs --once`);
    process.exit(1);
  }
  const options = { start: Number(values.start), keep: Number(values.keep), folder: join(values.dir, ANSWERS) };
  const places = new Map();
  for (const chat of saved) places.set(chat.name, (await replay(prepare(chat), await candidate('none', options), null, chat.tools)).shrinks.map(shrink => shrink.end));
  const long = saved.filter(({ name }) => places.get(name).length);
  const set = values.set ?? (long.length >= ENOUGH_CHATS ? 'try' : 'all');
  if (set !== 'all') saved = saved.filter(({ name }) => isFinal(name) === (set === 'final'));

  const ways = {};
  for (const name of values.model) {
    // Without a model every run is the same.
    const runs = STANDINS[name.replace('+check', '')] ? 1 : Number(values.runs);
    ways[name] = await Promise.all(Array.from({ length: runs }, (_, run) => candidate(name, { ...options, run: run + 1 })));
  }
  const { places: shrinks, chats, skipped } = await score(saved, ways, { places, onChat: (name, count) => { if (!values.json) console.error(`${name.slice(0, 30)}: ${count} shrinks`); } });
  const asked = Object.values(ways).flat().reduce((sum, way) => sum + way.meter.asked, 0);
  if (values.json) console.log(JSON.stringify({ set, shrinks, asked, skipped, chats }, null, 2));
  else {
    console.log(`\n${shrinks} shrinks in ${chats.length} chats (set: ${set}; start ${values.start}, recent part ${values.keep} tokens; ${asked} new answers)`);
    if (skipped.length) console.log(`${skipped.length} chats left out: they never went to the provider of one of these models.`);
    if (long.length < ENOUGH_CHATS) console.log(`A trial only: ${long.length} chats are long enough so far, and it takes ${ENOUGH_CHATS} to judge.`);
    if (!shrinks) console.log('Nothing to show.');
    else {
      console.log(`\n${table(chats)}`);
      if (values.chats) for (const chat of chats) console.log(`\n${chat.name}: ${chat.shrinks} of ${chat.tried} shrinks\n${table([chat])}`);
    }
  }
}
