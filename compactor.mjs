import { lift } from './attachments.mjs';
import { ARCHIVE_HEADER, NON_TEXT } from './shim.mjs';
import { createHash } from 'node:crypto';
import { compress, summarize } from './scaledown.mjs';

// Compaction is a one-off checkpoint, not a per-turn rewrite. Provider prompt caches
// match on an identical prefix, so once a span has been replaced the same replacement
// is sent on every later turn until the conversation outgrows the trigger again.

const MAX_CHECKPOINTS = 200;
const FAILURE_COOLDOWN_MS = 60000;
const MAX_QUOTE_CHARS = 2000;
const MAX_QUOTED_CHARS = 40000;
// A chat that would still fill this much of the trigger is condensed further before use, so
// it does not have to be shrunk (and lose the provider's cache) again almost at once.
const FULL_SHARE = 0.8;
export const SECRET = /\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\w-]{10,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})|(?<=\bBearer\s+)[\w.~+/-]{16,}=*/g;

// Clients move cache_control markers between turns; they do not change the content.
const stable = value => JSON.stringify(value, (key, inner) => (key === 'cache_control' ? undefined : inner));
// What a message is recognised by when the chat around it has changed: its content, and the ids of its tool calls.
const shortHash = text => createHash('sha256').update(text).digest('base64url').slice(0, 12);
const markOf = (item, { calls, results }) => [shortHash(stable(item)), calls.length + results.length ? shortHash(JSON.stringify([calls, results])) : ''];
/** So much of a shrunk part has to be unchanged, by size, to recognise it in a chat that was edited. */
const SAME_SHARE = 0.7;

export function estimateTokens(value) {
  if (value === undefined) return 0;
  const json = JSON.stringify(value, (key, inner) =>
    // Measured on GPT-6 Luna: a ~3,500 character encrypted reasoning item costs about 26 tokens.
    (key === 'encrypted_content' && typeof inner === 'string' ? 'x'.repeat(Math.min(inner.length, 60)) :
    // Base64 images and files are not billed by their text length.
    (typeof inner === 'string' && inner.length > 4000 && /^(?:data:[^,]{1,100},)?[\w+/=-]+$/.test(inner) ? 'x'.repeat(6000) : inner)));
  return Math.ceil(json.length / 4);
}

/** What a request consists of, in estimated tokens. `recent` is the part that is never changed. */
export function whatFills(body, format, keep) {
  const { [format.itemsKey]: items, tools, functions, ...rest } = body;
  const parts = { system: estimateTokens(rest), tools: 0, shrunk: 0, earlier: 0, recent: 0, toolCount: (tools?.length ?? 0) + (functions?.length ?? 0) };
  if (parts.toolCount) parts.tools = estimateTokens([tools, functions].filter(Boolean));
  let recent = 0;
  for (const item of (Array.isArray(items) ? items : [items].filter(Boolean)).toReversed()) {
    const size = estimateTokens(item);
    const { kind, text, tools: within } = format.describe(item);
    if (within) { parts.tools += size; parts.toolCount += within; } else if (kind === 'system') parts.system += size;
    else if (text?.startsWith(ARCHIVE_HEADER)) parts.shrunk += size;
    else if (recent < keep && !parts.shrunk) { recent += size; parts.recent += size; }
    else parts.earlier += size;
  }
  return parts;
}

const segmentText = ({ digest, quotes, files }) => [
  ARCHIVE_HEADER,
  quotes.length && `What was said, verbatim and in order:\n${quotes.join('\n')}`,
  files?.length && `Pictures and files from that part, as text. Recognised text may contain mistakes:\n${files.join('\n')}`,
  `Tool activity, condensed:\n${digest}`
].filter(Boolean).join('\n\n');

// ScaleDown keeps or drops whole blocks, so the one error line in a long log can vanish with
// its block, and so can a one-line result. Lines that look unlike the repetitive output around them,
// short results, and the list of tool calls are therefore kept word for word when the digest no longer
// has them.
const MAX_KEPT_CHARS = 12000;
const MAX_SHORT_RESULT = 400;
const MAX_SHORT_RESULTS = 4000;
const shapeOf = line => line.trim().replace(/[\p{L}\p{N}_]+/gu, 'w').replace(/\s+/g, ' ');

export function standoutLines(text) {
  const lines = text.replace(/^tool result: /, '').split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length < 12) return [];
  const shapes = new Map();
  for (const line of lines) shapes.set(shapeOf(line), (shapes.get(shapeOf(line)) ?? 0) + 1);
  const repeated = lines.filter(line => shapes.get(shapeOf(line)) > 2).length;
  if (repeated < lines.length * 0.6) return [];
  const rare = lines.filter(line => shapes.get(shapeOf(line)) <= 2 && line.length <= 300 && /\p{L}/u.test(line));
  return rare.length <= 20 ? rare : [];
}

function keptLines(texts, digest) {
  const kept = [];
  let room = MAX_KEPT_CHARS;
  let roomForResults = MAX_SHORT_RESULTS;
  for (const text of texts.toReversed()) {
    const calls = text.split('\n').filter(line => /^(?:assistant: )?tool call /.test(line)).map(line => line.replace('assistant: ', '').slice(0, 200));
    const results = text.split(/^(?=tool result: )/m).filter(part => part.startsWith('tool result: ')).map(part => part.trim().replace(/\s*\n\s*/g, ' / ')).filter(part => part.length <= MAX_SHORT_RESULT);
    const has = line => digest.includes(line.replace(/^tool result: /, '')) || kept.includes(line);
    for (const line of [...calls, ...standoutLines(text), ...results].reverse()) {
      const result = line.startsWith('tool result: ');
      if (line.length > room || (result && line.length > roomForResults) || has(line)) continue;
      kept.push(line);
      room -= line.length + 1;
      if (result) roomForResults -= line.length;
    }
  }
  return kept.reverse();
}

// Text from pictures and files stays on this PC unless the user has allowed otherwise, so here it is
// kept word for word up to a limit, newest first.
const MAX_PICTURE_CHARS = 2000;
const MAX_FILE_CHARS = 8000;
const MAX_FILES_CHARS = 24000;

function keepFiles(entries) {
  const kept = [];
  let room = MAX_FILES_CHARS;
  let roomForShort = MAX_SHORT_RESULTS; // so that a few long files never push out a short note
  for (const { label, text, picture, name } of entries.toReversed()) {
    const short = text.length <= MAX_SHORT_RESULT && text.length <= roomForShort;
    const most = short ? text.length : Math.min(room, picture ? MAX_PICTURE_CHARS : MAX_FILE_CHARS);
    if (short) roomForShort -= text.length;
    else if (most < 200) continue;
    const left = text.length - most;
    const entry = `${label}${picture ? '' : ` ${name}`}: ${text ? text.slice(0, most) : '(no readable text)'}${left > 0 ? `… (${left} more characters left out)` : ''}`;
    kept.push(entry);
    if (!short) room -= entry.length;
  }
  return kept.reverse();
}

function splitText(text, size) {
  const chunks = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) {
      const newline = text.lastIndexOf('\n', end);
      if (newline > start + size / 2) end = newline + 1;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/** The newest entries that fit, when several shrunk parts become one. */
function capFiles(entries) {
  let room = MAX_FILES_CHARS;
  return entries.toReversed().filter(entry => (room -= entry.length) >= 0).reverse();
}

async function mapLimited(values, limit, worker) {
  const results = new Array(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await worker(values[index]);
    }
  }));
  return results;
}

export function createCompactor(config, fetchImpl, logger, stats, store = null, attachments = null) {
  const checkpoints = new Map(); // prefix hash -> { lead, cut, kept, marks, segments: [{ digest, quotes, files }] }
  const running = new Map(); // conversation hash -> promise
  const cooldown = new Map();

  function remember(key, checkpoint) {
    checkpoints.delete(key);
    checkpoints.set(key, checkpoint);
    if (checkpoints.size > MAX_CHECKPOINTS) checkpoints.delete(checkpoints.keys().next().value);
  }

  const restore = () => { const found = store?.fresh() ?? []; for (const [key, checkpoint] of found) remember(key, checkpoint); return found.length; };
  const restored = restore();
  if (restored) logger.info(`[gateway] ${restored} saved chats restored`);

  function latest(hashes) {
    for (let index = hashes.length - 1; index > 0; index -= 1) if (checkpoints.has(hashes[index])) return checkpoints.get(hashes[index]);
    return undefined;
  }

  /**
   * Finds a shrunk chat again after its app changed a few messages in it. ZCode does that when it switches its tool
   * search off or on: the notes about available tools leave or join the history, and without this the whole
   * chat would go out in full. Every tool call and result in the replaced part has to be a known one, and
   * messages that are new there are kept word for word, so nothing gets lost.
   */
  function findChanged(items, format, sizes, hashes, after) {
    const views = items.map(item => format.describe(item));
    const lead = leadEnd(views);
    if (lead < 0) return undefined;
    const marks = items.map((item, index) => markOf(item, views[index]));
    const places = new Map(marks.flatMap(([content, ids], index) => [[content, index], ...(ids ? [[ids, index]] : [])]));
    let best;
    for (const checkpoint of checkpoints.values()) {
      const known = checkpoint.marks;
      if (!known?.length) continue;
      const cut = 1 + (places.get(known.at(-1)[0]) ?? places.get(known.at(-1)[1]) ?? -1);
      if (cut <= Math.max(lead, after, best?.cut ?? 0)) continue;
      const [contents, ids] = [0, 1].map(part => new Set(known.map(mark => mark[part]).filter(Boolean)));
      const open = new Set();
      const added = new Set();
      let same = 0;
      let all = 0;
      const fits = views.slice(lead, cut).every((view, offset) => {
        const index = lead + offset;
        all += sizes[index];
        view.calls.forEach(id => open.add(id));
        view.results.forEach(id => open.delete(id));
        if (contents.has(marks[index][0])) same += sizes[index];
        else if (!ids.has(marks[index][1])) {
          if (view.barrier || view.calls.length || view.results.length || !['user', 'system'].includes(view.kind)) return false;
          added.add(index);
        }
        return true;
      });
      if (!fits || open.size || same < all * SAME_SHARE) continue;
      const kept = items.slice(lead, cut).filter((_, offset) => views[lead + offset].kind === 'system' || added.has(lead + offset));
      best = { ...checkpoint, lead, cut, kept, marks: marks.slice(lead, cut) };
    }
    if (!best) return undefined;
    remember(hashes[best.cut], best);
    store?.save(hashes[best.cut], best);
    logger.info('[gateway] a shrunk chat was recognised although its app changed messages in it');
    return best;
  }

  function render(items, format, checkpoint) {
    if (!checkpoint) return items;
    return [
      ...items.slice(0, checkpoint.lead),
      ...checkpoint.kept,
      ...checkpoint.segments.map(segment => format.archiveItem(segmentText(segment))),
      ...items.slice(checkpoint.cut)
    ];
  }

  // First index that may be archived: after the opening system and user messages, and
  // after the last item that has to be forwarded untouched.
  function leadEnd(views) {
    let lead = views.findIndex(view => view.kind === 'assistant' || view.kind === 'tool');
    if (lead < 0) return -1;
    views.forEach((view, index) => { if (view.barrier) lead = Math.max(lead, index + 1); });
    return lead;
  }

  // Latest index that leaves about `keep` tokens verbatim without separating a tool
  // call from its result, or reasoning from the turn it belongs to.
  function findCut(views, sizes, from, keep) {
    const safe = [];
    const open = new Set();
    views.forEach((view, index) => {
      const startsTurn = view.kind === 'user' || (view.kind === 'assistant' && views[index - 1]?.kind !== 'assistant');
      if (index > from && startsTurn && open.size === 0) safe.push(index);
      view.calls.forEach(id => open.add(id));
      view.results.forEach(id => open.delete(id));
    });
    let tail = 0;
    let limit = views.length;
    while (limit > 0 && tail < keep) tail += sizes[--limit];
    return safe.filter(index => index <= limit).at(-1) ?? -1;
  }

  async function shrink(text, method) {
    const primary = method === 'summarize' ? summarize : compress;
    const backup = method === 'summarize' ? compress : summarize;
    const parts = await mapLimited(splitText(text, config.chunkChars), config.scaledownConcurrency, async chunk => {
      try {
        const result = await primary(chunk, config, fetchImpl);
        if (method === 'summarize' || result.length < chunk.length * 0.7) return result;
        // Some output, plain logs for example, comes back from compress much as it was. A small gain is not
        // worth it, because every shrink costs the provider's cache once.
        return await summarize(chunk, config, fetchImpl).catch(error => { logger.warn(`[gateway] compress made the text hardly smaller and summarize failed: ${error.message}`); return result; });
      } catch (error) {
        if (error.status === 401 || error.status === 402) throw error;
        logger.warn(`[gateway] ScaleDown ${method} failed (${error.status || 'network'}); trying the other method.`);
        return backup(chunk, config, fetchImpl);
      }
    });
    return parts.join('\n\n');
  }

  /**
   * The messages of a span as text, in which every picture and file is only a short name, and separately
   * what those say. Long ones are condensed by ScaleDown, but only if the user allowed it.
   */
  async function readSpan(items, format, prior) {
    const read = await attachments?.read(items);
    const numbers = prior.flatMap(segment => segment.files ?? []).map(entry => Number(/^\[\w+ (\d+)\]/.exec(entry)?.[1] ?? 0));
    const first = 1 + Math.max(0, ...numbers);
    const found = new Map();
    const name = entry => {
      const same = `${entry.picture}|${entry.name}|${entry.text}`;
      if (!found.has(same)) found.set(same, { ...entry, label: `[${entry.picture ? 'picture' : 'file'} ${first + found.size}]` });
      return found.get(same).label;
    };
    const span = items.map(item => {
      const view = format.describe(item, part => (read?.get(part) ? name(read.get(part)) : NON_TEXT));
      return { ...view, prose: lift(view.prose, name), text: lift(view.text, name) };
    });
    const entries = [...found.values()];
    const long = entries.filter(entry => entry.text.length > (entry.picture ? MAX_PICTURE_CHARS : MAX_FILE_CHARS));
    if (config.shrinkDocuments !== 'yes') long.forEach(() => stats.onLongDocument?.());
    else await mapLimited(long, config.scaledownConcurrency, async entry => { entry.text = await shrink(entry.text.slice(0, 400000).replace(SECRET, '[redacted]'), 'compress').catch(() => entry.text); });
    return { span, files: keepFiles(entries) };
  }

  async function build(items, format, hashes, current, lead, cut, untouched, start, about) {
    const from = current?.cut ?? lead;
    const prior = current?.segments ?? [];
    const merge = estimateTokens(prior) > start * 0.35;
    let { span, files } = await readSpan(items.slice(from, cut), format, prior);
    if (merge) files = capFiles([...prior.flatMap(segment => segment.files ?? []), ...files]);
    const kept = [...(current?.kept ?? []), ...items.slice(from, cut).filter((_, index) => span[index].kind === 'system')];

    // Decisions live in what was said, so short messages are quoted word for word, newest
    // first until the allowance runs out. Tool traffic and the overflow go to ScaleDown.
    const entries = merge ? prior.flatMap(segment => segment.quotes.map(quote => ({ quote, text: quote }))) : [];
    for (const view of span) {
      if (view.kind === 'system') continue;
      const speaker = view.kind === 'assistant' ? 'assistant' : 'user';
      const prose = view.prose?.trim();
      entries.push({
        quote: prose && prose.length <= MAX_QUOTE_CHARS ? `${speaker}: ${prose}` : '',
        text: view.kind === 'tool' ? view.text : `${speaker}: ${view.text}`,
        toolText: prose ? view.text.replace(prose, '').trim() : ''
      });
    }
    const quotes = new Set();
    let allowance = MAX_QUOTED_CHARS;
    for (const entry of entries.toReversed()) {
      if (!entry.quote || (!quotes.has(entry.quote) && entry.quote.length > allowance)) continue;
      if (!quotes.has(entry.quote)) allowance -= entry.quote.length;
      quotes.add(entry.quote);
      entry.text = entry.toolText;
    }
    const texts = [...(merge ? prior.map(segment => segment.digest) : []), ...entries.map(entry => entry.text)]
      .filter(Boolean).map(text => text.replace(SECRET, '[redacted]'));
    const source = texts.join('\n\n');

    // Compress keeps exact values; summarize is far smaller but lossier, so it is only
    // used to fold together segments that were already compressed once.
    let method = merge ? 'summarize' : 'compress';
    let digest = await shrink(source, method);
    const size = untouched + estimateTokens([kept, merge ? [] : prior, [...quotes], files, digest]);
    if (!merge && size > start * FULL_SHARE && estimateTokens(digest) > config.summaryMaxTokens) {
      const tighter = await shrink(digest, 'summarize').catch(() => digest);
      if (tighter.length < digest.length) [digest, method] = [tighter, 'compress+summarize'];
    }
    // With pictures in it, a part gets smaller even when its text does not.
    const small = files.length ? estimateTokens([digest, [...quotes], files]) < estimateTokens([items.slice(from, cut), merge ? prior : []]) * 0.85 : digest.length <= source.length * 0.85;
    if (!small) throw new Error('no useful reduction');
    const extra = keptLines(texts, digest);
    if (extra.length) digest += `\n\nActions and single lines from that activity, word for word:\n${extra.join('\n')}`;
    const segments = [...(merge ? [] : prior), { digest, quotes: [...quotes].reverse(), ...(files.length ? { files } : {}) }];
    const marks = items.slice(lead, cut).map(item => markOf(item, format.describe(item)));
    const checkpoint = { lead, cut, kept, marks, segments, info: { ...about, at: Date.now(), was: estimateTokens(items.slice(lead, cut)), now: estimateTokens(segments) } };
    remember(hashes[cut], checkpoint);
    store?.save(hashes[cut], checkpoint);
    return method;
  }

  // One look at a chat: what to send now, and a shrink started in the background if it is due.
  function look(body, format, provider, plan) {
    const items = body[format.itemsKey];
    if (!config.scaledownApiKey || !Array.isArray(items) || body.previous_response_id) return { body, compacted: false };

    const hashes = [''];
    for (const item of items) hashes.push(createHash('sha256').update(hashes.at(-1)).update(stable(item)).digest('hex'));
    const { [format.itemsKey]: _items, ...rest } = body;
    const overhead = estimateTokens(rest);
    const sizes = items.map(estimateTokens);
    const total = list => list.reduce((sum, size) => sum + size, 0);
    const before = overhead + total(sizes);
    let archive = Math.min(config.minArchiveTokens, plan.keep);
    // Tools and instructions cannot shrink. A chat full of them must not be shrunk again every few turns.
    const fixed = overhead + total(sizes.filter((_, index) => format.describe(items[index]).kind === 'system'));
    const start = Math.min(Math.max(plan.start, fixed + plan.keep + archive * 1.5), Math.max(plan.start, plan.most * 0.85));
    let current = latest(hashes);
    if (!current && before > start && restore()) current = latest(hashes);
    if (current && !current.marks) {
      // Shrunk by an older version, which did not note down what it replaced.
      current = { ...current, marks: items.slice(current.lead, current.cut).map(item => markOf(item, format.describe(item))) };
      store?.save(hashes[current.cut], current);
    }
    let output = render(items, format, current);
    let after = current ? overhead + estimateTokens(output) : before;
    const changed = after > start ? findChanged(items, format, sizes, hashes, current?.cut ?? 0) : undefined;
    if (changed) {
      current = changed;
      output = render(items, format, current);
      after = overhead + estimateTokens(output);
    }
    if (current) {
      remember(hashes[current.cut], current);
      store?.touch(hashes[current.cut]);
    }
    const tooBig = after > plan.most;
    let building;

    if (after > start || tooBig) {
      const views = items.map(item => format.describe(item));
      const lead = current?.lead ?? leadEnd(views);
      const conversation = lead > 0 ? hashes[lead] : '';
      const from = current?.cut ?? lead;
      let cut = -1;
      let gain = 0;
      const tryKeeping = keep => {
        cut = conversation ? findCut(views, sizes, from, keep) : -1;
        gain = cut > from ? total(sizes.slice(from, cut)) : 0;
        return gain >= archive;
      };
      if (tooBig) {
        // It cannot be handled as it is, so give up as much of the recent part as it takes. The
        // last message always stays whole.
        archive = Math.min(archive, 5000);
        [1, 2, 4, 8].some(part => tryKeeping(plan.keep / part));
      } else {
        tryKeeping(plan.keep);
      }
      const blocked = views.slice(from, cut).some(view => view.barrier);
      if (gain >= archive && !blocked && !running.has(conversation) && !(cooldown.get(conversation) > Date.now())) {
        const started = Date.now();
        running.set(conversation, build(items, format, hashes, current, lead, cut, overhead + total(sizes.slice(0, lead)) + total(sizes.slice(cut)), start, { provider, model: typeof body.model === 'string' ? body.model : '', chat: conversation })
          .then(method => {
            stats.compactions += 1;
            stats.onCompaction?.({ provider, method, archived: gain, ms: Date.now() - started });
            logger.info(`[gateway] compaction ready method=${method} archived_tokens=${gain} elapsed_ms=${Date.now() - started}`);
          })
          .catch(error => {
            stats.failures += 1;
            stats.onCompactionFailed?.({ provider, error: error.message, status: error.status });
            cooldown.set(conversation, Date.now() + FAILURE_COOLDOWN_MS);
            logger.warn(`[gateway] compaction skipped, sending full history: ${error.message}`);
          })
          .finally(() => running.delete(conversation)));
      }
      building = running.get(conversation);
    }
    const short = current ? { ...body, [format.itemsKey]: output } : body;
    // Tools that were loaded on demand in the shrunk part would vanish with it, so they are now always there.
    const loaded = new Set(current && Array.isArray(body.tools) ? format.loadedTools?.(items.slice(current.lead, current.cut)) : []);
    if (loaded.size) short.tools = body.tools.map(({ defer_loading: later, ...tool }) => (later && !loaded.has(tool.name) ? { ...tool, defer_loading: later } : tool));
    return { body: short, compacted: Boolean(current), before, after, start: Math.round(start), wait: tooBig ? building : undefined };
  }

  /** The newest version of every shrunk chat, by a short id. Those saved by older versions know less about themselves. */
  function shrunkChats() {
    const found = new Map();
    for (const { segments, info = {} } of checkpoints.values()) {
      const chat = info.chat ?? stable(segments[0]);
      found.delete(chat);
      found.set(chat, { id: createHash('sha256').update(chat).digest('hex').slice(0, 16), segments, info });
    }
    return [...found.values()].reverse();
  }

  return {
    active: () => running.size,

    /** What replaced the older part of each chat, without the text itself; the chat used last comes first. */
    chats: () => shrunkChats().map(({ id, segments, info: { chat: _chat, ...info } }) => ({
      id, ...info, now: info.now ?? estimateTokens(segments), first: (segments[0].quotes[0] ?? segments[0].digest).slice(0, 160),
      messages: segments.reduce((sum, segment) => sum + segment.quotes.length, 0), files: segments.reduce((sum, segment) => sum + (segment.files?.length ?? 0), 0)
    })),
    chat: id => shrunkChats().find(chat => chat.id === id)?.segments.map(({ digest, quotes, files = [] }) => ({ digest, quotes, files })) ?? null,

    async idle() {
      await Promise.all(running.values());
    },

    // Shrinking normally runs in the background. Only a chat the provider could not handle anyway
    // waits for it, and never longer than waitMs: then it goes out as it is.
    async apply(body, format, provider, plan, closed = new Promise(() => {})) {
      const from = Date.now();
      let left = true;
      let timer;
      const enough = Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, config.waitMs); })]).then(() => { left = false; });
      try {
        for (let round = 0; ; round += 1) {
          const { wait, ...result } = look(body, format, provider, plan);
          if (!wait || !left || round > 3) {
            if (result.compacted) stats.record(result.before, result.after);
            return { ...result, waited: round ? Date.now() - from : 0 };
          }
          if (!round) logger.info(`[gateway] ${provider} chat of ~${result.after} tokens is too big to send; shrinking it first`);
          await Promise.race([wait, enough]);
        }
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
