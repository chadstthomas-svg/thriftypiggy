// Keeps a copy of your ZCode chats and of which model answered each step, so that ways of shrinking them (tools/score.mjs) and
// cheaper models (tools/reroute.mjs) can be tried on what really happened. ZCode starts a chat's recording over when it
// reaches 64 MB and removes old ones, so this copies each step as it is written.
//
// The copies are your chats in plain text. They stay on this PC, outside this folder; text shaped like a key is blanked,
// pictures are left out, and a chat not added to for 30 days is deleted.
//
//   node tools/record.mjs            copy as ZCode writes, until Ctrl+C
//   node tools/record.mjs --once     copy what is there now
//   node tools/record.mjs --list     what has been saved, without any chat text
//   node tools/record.mjs --delete   delete every saved chat, and what the other tools keep of them (stop a running copy first)
//
// --from and --to name other folders, --days another number of days.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { SECRET } from '../compactor.mjs';
import { replaceFileSync } from '../files.mjs';

export const ROLLOUT = join(homedir(), '.zcode', 'cli', 'rollout');
export const RECORDINGS = process.env.THRIFTYPIGGY_RECORDINGS || join(homedir(), 'ThriftyPiggy-recordings');
const EVERY_MS = 10000;
const DAY = 86400000;
/** A history that is suddenly less than this share of what it was has been rewritten by ZCode, and is saved beside the old one. */
const REWRITTEN = 0.5;
const SAVED = /^(sess_[\w-]+?)(?:\.(\d+))?\.json$/;
/** Folders beside the saved chats: copies that stay as they are, and what models answered about them. */
export const FROZEN = 'frozen';
export const ANSWERS = 'answers';
/** A helper's chat has a session of its own. Titles, ZCode's memory and the like are not chats. */
const KIND = { main_turn: 'chat', subagent: 'helper' };

// Messages are saved in the form of the chat completions API, which the gateway shrinks like any other.
const blank = text => text.replace(SECRET, '[redacted]');
const partText = part => {
  if (typeof part?.text === 'string') return part.type === 'reasoning' ? '' : part.text;
  return /image/.test(part?.type) ? '[picture]' : '';
};
const textOf = content => blank(typeof content === 'string' ? content : Array.isArray(content) ? content.map(partText).filter(Boolean).join('\n') : '');
const callOf = (id, name, input) => ({ id, type: 'function', function: { name, arguments: blank(typeof input === 'string' ? input : JSON.stringify(input ?? {})) } });
const replyOf = (content, calls) => ({ role: 'assistant', content: textOf(content), ...(calls.length ? { tool_calls: calls.map(call => callOf(call.id, call.name, call.input)) } : {}) });

/** A message as ZCode writes it in its recordings. */
export function fromZcode({ role, content, toolCalls = [], toolCallId }) {
  if (role === 'assistant') return replyOf(content, toolCalls);
  if (role === 'tool') return { role, tool_call_id: toolCallId, content: textOf(content) };
  return { role: role === 'system' ? 'system' : 'user', content: textOf(content) };
}

/** The items of a request to OpenAI's Responses API, where every tool call is an item of its own. */
export function fromResponses(items) {
  const messages = [];
  let turn = null; // the reply that the next call belongs to
  const reply = () => {
    if (!turn) messages.push(turn = { role: 'assistant', content: '' });
    return turn;
  };
  for (const item of items) {
    if (item.type === 'reasoning') continue;
    if (/_call$/.test(item.type)) {
      (reply().tool_calls ??= []).push(callOf(item.call_id, item.name, item.arguments ?? item.input));
    } else if (item.role === 'assistant') {
      const at = reply();
      at.content = [at.content, textOf(item.content)].filter(Boolean).join('\n');
    } else {
      turn = null;
      if (/_call_output$/.test(item.type)) messages.push({ role: 'tool', tool_call_id: item.call_id, content: textOf(item.output) });
      else if (item.role) messages.push({ role: item.role === 'user' ? 'user' : 'system', content: textOf(item.content) });
    }
  }
  return messages;
}

/** The start of a chat that is longer than what ZCode records of it, from a request that holds all of it. */
function headOf(input, tail, offset) {
  const at = tail.findIndex(message => message.toolCalls?.length);
  if (at < 0) return null;
  const id = tail[at].toolCalls[0].id;
  let cut = input.findIndex(item => item.call_id === id && /_call$/.test(item.type));
  if (cut < 0) return null;
  while (cut > 0 && (input[cut - 1].type === 'reasoning' || input[cut - 1].role === 'assistant')) cut -= 1;
  return { head: fromResponses(input.slice(0, cut)), from: offset + at };
}

/** Who answered a step, and what it took. `end` is where the reply stands in ZCode's own count of the messages. */
function stepOf(row, end) {
  const { usage = {}, finishReason: finish } = row.response ?? {};
  const { reasoning, output_config: output } = row.request.body ?? {};
  return {
    at: row.completedAt, end, provider: row.model?.providerId ?? '', model: row.model?.modelId ?? '', effort: reasoning?.effort ?? output?.effort ?? '', ms: row.durationMs ?? 0, finish,
    input: usage.inputTokens ?? 0, cached: usage.cacheReadTokens ?? 0, written: usage.cacheWriteTokens ?? 0, output: usage.outputTokens ?? 0
  };
}

/**
 * Adds one recorded step to what is known of its chat, and gives that back. A step holds the last 64 messages and where
 * they stand in the chat, so the chat is put together from many. A rewritten history starts a new part.
 */
export function absorb(chat, row) {
  const { messages: tail = [], messageOffset: offset = 0, messageCount, body = {} } = row.request ?? {};
  if (!tail.length || !row.completedAt) return chat;
  const length = messageCount ?? offset + tail.length;
  const { text = '', toolCalls = [] } = row.response ?? {};
  const answered = Boolean(text || toolCalls.length);
  chat.steps ??= [];
  if (row.completedAt <= (chat.at ?? '')) {
    // Read a second time, after a restart. Older versions did not note down who answered.
    if (answered && row.completedAt >= (chat.since ?? '') && length < chat.messages.length && !chat.steps.some(step => step.at === row.completedAt)) {
      chat.steps = [...chat.steps, stepOf(row, length)].sort((one, other) => one.end - other.end);
    }
    return chat;
  }
  if (length < chat.messages.length * REWRITTEN) chat = { id: chat.id, part: chat.part + 1, kind: chat.kind, since: row.completedAt, messages: [], steps: [] };
  chat.messages.length = length;
  chat.steps = chat.steps.filter(step => step.end < length); // a reply that ZCode took back
  tail.forEach((message, index) => { chat.messages[offset + index] = fromZcode(message); });
  // The reply is not among them until the next step, and the last one of a chat never is.
  if (answered) {
    chat.messages.push(replyOf(text, toolCalls));
    chat.steps.push(stepOf(row, length));
  }
  if (!chat.head && !chat.messages[0] && Array.isArray(body.input)) Object.assign(chat, headOf(body.input, tail, offset));
  const system = textOf(body.system) || textOf(body.input?.find(item => ['system', 'developer'].includes(item.role))?.content);
  if (system) chat.system = system;
  // The tools go out with every request, so what they are called is never forgotten.
  if (body.tools?.length) chat.tools = JSON.parse(blank(JSON.stringify(body.tools)));
  chat.at = row.completedAt;
  return chat;
}

/**
 * The messages of a saved chat in order, and its steps with `reply`, the place of each reply among them. `partial` when its
 * start, or a piece in between, was never recorded.
 */
export function transcript(chat) {
  const [head, from] = chat.head ? [chat.head, chat.from] : [[], 0];
  const list = [...head, ...chat.messages.slice(from)];
  const places = []; // place in the list -> place among the messages; a gap is null once saved, and empty before
  const messages = [];
  for (let at = 0; at < list.length; at += 1) if (list[at]) { places[at] = messages.length; messages.push(list[at]); }
  const steps = (chat.steps ?? []).map(({ end, ...step }) => ({ ...step, reply: places[head.length + end - from] })).filter(step => messages[step.reply]?.role === 'assistant');
  return { messages, steps, partial: messages.length < list.length };
}

const savedIn = folder => {
  try { return readdirSync(folder).filter(name => SAVED.test(name)); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

export function readChats(folder = RECORDINGS) {
  return savedIn(folder).map(name => {
    const chat = JSON.parse(readFileSync(join(folder, name), 'utf8'));
    return { name: name.replace(/\.json$/, ''), kind: chat.kind ?? 'chat', system: chat.system ?? '', tools: chat.tools ?? [], at: chat.at, ...transcript(chat) };
  });
}

/** The lines added to a file since it was last looked at, or all of them when ZCode has started it over. */
async function added(path, seen) {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const read = async (from, length) => {
      const buffer = Buffer.alloc(length);
      let done = 0;
      while (done < length) {
        const { bytesRead } = await file.read(buffer, done, length - done, from + done);
        if (!bytesRead) break;
        done += bytesRead;
      }
      return buffer.subarray(0, done);
    };
    // A file that was started over begins with another step.
    const first = (await read(0, Math.min(200, size))).toString('latin1');
    const from = seen && size >= seen.offset && first.startsWith(seen.first) ? seen.offset : 0;
    const bytes = await read(from, size - from);
    const end = bytes.lastIndexOf(10) + 1; // a line still being written waits for the next look
    return { lines: bytes.toString('utf8', 0, end).split('\n').filter(Boolean), seen: { first, offset: from + end } };
  } finally {
    await file.close();
  }
}

/** Deletes what is older than `before` among the saved chats and what the other tools keep of them; gives how many chats. */
function clear(folder, before = Infinity) {
  const remove = (place, names) => names.filter(name => statSync(join(place, name)).mtimeMs < before).map(name => rmSync(join(place, name), { force: true })).length;
  for (const beside of [FROZEN, ANSWERS]) {
    const place = join(folder, beside);
    if (statSync(place, { throwIfNoEntry: false })) remove(place, readdirSync(place).filter(name => name.endsWith('.json')));
  }
  return remove(folder, savedIn(folder));
}

export function createRecorder({ from = ROLLOUT, to = RECORDINGS, days = 30, now = Date.now, logger = console } = {}) {
  const files = new Map(); // file name -> how far it has been read
  const chats = new Map(); // session -> the newest part of its chat
  const pathOf = ({ id, part }) => join(to, `${id}${part > 1 ? `.${part}` : ''}.json`);

  function known(id) {
    let chat = chats.get(id);
    // Deleted meanwhile, so it starts again.
    if (chat?.saved && !statSync(pathOf(chat), { throwIfNoEntry: false })) chat = undefined;
    if (chat) return chat;
    const part = Math.max(0, ...savedIn(to).map(name => SAVED.exec(name)).filter(found => found[1] === id).map(found => Number(found[2] ?? 1)));
    return part ? { ...JSON.parse(readFileSync(pathOf({ id, part }), 'utf8')), saved: true } : { id, part: 1, messages: [] };
  }

  function save(chat) {
    mkdirSync(to, { recursive: true });
    const { saved: _saved, ...kept } = chat;
    writeFileSync(`${pathOf(chat)}.tmp`, JSON.stringify(kept));
    replaceFileSync(`${pathOf(chat)}.tmp`, pathOf(chat));
    chat.saved = true;
  }

  return {
    /** Copies what ZCode has written since the last time; gives the number of steps. */
    async pass() {
      let names;
      try { names = readdirSync(from).filter(name => /^model-io-.*\.jsonl$/.test(name)); } catch { return 0; }
      let steps = 0;
      for (const name of names) {
        let news;
        try { news = await added(join(from, name), files.get(name)); } catch (error) {
          logger.warn(`Could not read ${name} just now (${error.code ?? error.message}).`);
          continue;
        }
        const changed = new Set();
        for (const line of news.lines) {
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          const kind = KIND[row.querySource];
          if (!kind || !/^sess_[\w-]+$/.test(row.sessionId ?? '')) continue;
          const before = known(row.sessionId);
          // Should a helper ever share the session of its chat, the two are not mixed.
          if (before.at && (before.kind ?? 'chat') !== kind) continue;
          before.kind = kind;
          const [at, noted] = [before.at, before.steps?.length ?? 0];
          const chat = absorb(before, row);
          chats.set(row.sessionId, chat);
          if (chat !== before || chat.at !== at || chat.steps?.length !== noted) {
            changed.add(chat);
            steps += 1;
          }
        }
        for (const chat of changed) save(chat);
        files.set(name, news.seen);
      }
      return steps;
    },

    /** Deletes the chats that have not been added to for too long; gives how many. */
    prune: () => clear(to, now() - days * DAY)
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    once: { type: 'boolean' }, list: { type: 'boolean' }, delete: { type: 'boolean' },
    from: { type: 'string', default: ROLLOUT }, to: { type: 'string', default: RECORDINGS }, days: { type: 'string', default: '30' }
  } });
  const { from, to } = values;
  const days = Number(values.days);
  if (!(days > 0)) throw new Error('--days takes a number of days.');
  if (values.delete) {
    console.log(`Deleted ${clear(to)} saved chats in ${to}.`);
  } else if (values.list) {
    for (const { name, kind, messages, steps, partial, at } of readChats(to)) {
      const models = Object.entries(Object.groupBy(steps, step => step.model)).map(([model, list]) => `${model} ${list.length}`);
      console.log(`${name.replace(/^sess_(?:subagent_agent_)?/, '').slice(0, 8)}  ${kind.padEnd(6)}  ${String(messages.length).padStart(5)} messages${partial ? ', not from the start' : ''}  last ${at}  ${models.join(', ') || 'models not noted'}`);
    }
    console.log(`${savedIn(to).length} saved chats in ${to}`);
  } else {
    const recorder = createRecorder({ from, to, days });
    console.log(`Saving your ZCode chats, in plain text, to ${to}. They are deleted after ${days} days without use.`);
    recorder.prune();
    let pruned = Date.now();
    for (;;) {
      const steps = await recorder.pass();
      if (steps) console.log(`${new Date().toLocaleTimeString()}  ${steps} new steps saved`);
      if (values.once) break;
      if (Date.now() - pruned > DAY / 24) { recorder.prune(); pruned = Date.now(); }
      await new Promise(resolve => setTimeout(resolve, EVERY_MS));
    }
  }
}
