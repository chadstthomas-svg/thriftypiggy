import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { replaceFileSync } from './files.mjs';
import { tokensOf } from './pricing.mjs';

// Local usage history for the dashboard: hourly counters per provider plus a short event
// log. It holds counts, model names, timings
// and the providers' own error messages (shortened), never prompts, replies or keys.

const HOUR = 3600000;
const DAY = 24 * HOUR;
const KEEP_DAYS = 90;
const MAX_EVENTS = 500;
// How long a provider keeps a chat in its cache, roughly.
const CACHE_LIFE = 10 * 60000;
const FIELDS = ['requests', 'errors', 'compacted', 'before', 'after', 'input', 'cached', 'output', 'metered', 'compactions', 'failures', 'toolcalls', 'ms', 'priced', 'paid', 'full', 'reply', 'cacheCut', 'valued', 'worth', 'worthFull'];
const COSTS = ['priced', 'paid', 'full', 'reply', 'cacheCut'];
// Raised whenever costs are worked out differently than before.
const COUNTING = 3;
export const RANGES = { '24h': { count: 24, unit: 'hour' }, '7d': { count: 7, unit: 'day' }, '30d': { count: 30, unit: 'day' } };

const empty = () => Object.fromEntries(FIELDS.map(field => [field, 0]));
const addInto = (target, source) => { for (const field of FIELDS) target[field] = (target[field] ?? 0) + (source[field] ?? 0); return target; };
const startOfDay = time => new Date(time).setHours(0, 0, 0, 0);
// Calendar days, so a daylight-saving change does not shift the buckets.
const shiftDays = (time, days) => { const date = new Date(time); date.setDate(date.getDate() + days); return date.getTime(); };

function describe(totals) {
  const saved = totals.before - totals.after;
  return { ...totals, saved, moneySaved: totals.full - totals.paid, worthSaved: totals.worthFull - totals.worth, percentSaved: totals.before ? saved / totals.before : 0, cacheRate: totals.input ? totals.cached / totals.input : null };
}

/**
 * A shrunk part that is new to a chat makes the provider's cache start over. In full the chat would still have been in there,
 * as much as the request before was, and that is the share given here. The log knows no chats, but the same model with about
 * the same length a moment ago will be the same one.
 */
function cacheBefore({ at, provider, model, usage, compacted, before, parts }, earlier) {
  if (!usage || !compacted) return 0;
  const last = earlier.findLast(old => old.usage && old.provider === provider && old.model === model && at - old.at < CACHE_LIFE && Math.abs(old.before - before) < before * 0.1);
  return last && last.parts?.shrunk !== parts?.shrunk ? last.usage.cached / last.usage.input : 0;
}

const TOKENS = ['input', 'cached', 'written', 'output'];
/** Keeps an hour's tokens by model as well, so that they can be valued at any price later on. */
function addTokens(bucket, model, requests, tokens) {
  const kept = (bucket.models ??= {})[model] ??= { requests: 0, sent: {}, full: {} };
  kept.requests += requests;
  for (const way of ['sent', 'full']) for (const field of TOKENS) kept[way][field] = (kept[way][field] ?? 0) + tokens[way][field];
}

// Finds every "usage":{...} object in a (possibly truncated) JSON or event-stream reply.
export function extractUsage(text) {
  const found = { input: 0, cached: 0, output: 0 };
  let written = 0;
  let any = false;
  for (let at = text.indexOf('"usage":'); at >= 0; at = text.indexOf('"usage":', at + 8)) {
    let start = at + 8;
    while (text[start] === ' ') start += 1;
    if (text[start] !== '{') continue;
    let depth = 0;
    let end = start;
    for (; end < text.length; end += 1) {
      if (text[end] === '{') depth += 1;
      else if (text[end] === '}' && --depth === 0) break;
    }
    let usage;
    try {
      usage = JSON.parse(text.slice(start, end + 1));
    } catch {
      continue;
    }
    // Anthropic reports cached tokens beside input_tokens; OpenAI reports them inside it.
    const beside = (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    const cached = usage.cache_read_input_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
    found.input = Math.max(found.input, (usage.input_tokens ?? usage.prompt_tokens ?? 0) + beside);
    found.cached = Math.max(found.cached, cached);
    written = Math.max(written, usage.cache_creation_input_tokens ?? usage.input_tokens_details?.cache_write_tokens ?? usage.prompt_tokens_details?.cache_write_tokens ?? 0);
    found.output = Math.max(found.output, usage.output_tokens ?? usage.completion_tokens ?? 0);
    any = true;
  }
  return any && found.input ? { ...found, ...(written ? { written } : {}) } : null;
}

// price(provider, event) gives { paid, full, reply, cacheCut } in dollars and the source, or { worth, worthFull } where nothing
// is paid per token, or null when there is no price. worth(provider, model, tokens) gives the latter for many requests at once.
// free(provider) says that nothing is paid per token there.
export function createMetrics({ path = null, now = Date.now, saveDelayMs = 2000, logger = console, price = null, worth = null, free = () => false } = {}) {
  let state = { version: 1, since: now(), totals: empty(), buckets: {}, events: [] };
  let timer = null;
  let sequence = 0;
  let handedOver = false;
  const lateDir = path && join(dirname(path), 'late');

  if (path) {
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (saved?.version === 1) state = { ...state, ...saved, totals: { ...empty(), ...saved.totals } };
    } catch (error) {
      if (error.code !== 'ENOENT') {
        try { renameSync(path, `${path}.damaged`); } catch { /* nothing to keep */ }
        logger.warn(`[gateway] usage history was unreadable and has been set aside: ${error.message}`);
      }
    }
  }

  // Hours from before tokens were kept by model as well.
  const unsplit = new Set(Object.keys(state.buckets).filter(key => !state.buckets[key].models));

  const cost = (provider, event) => {
    const found = event?.usage && price?.(provider, event);
    if (!found) return {};
    const { paid, full, reply, cacheCut } = found;
    // What tokens are worth is worked out when it is shown, so that another price counts for all of them at once.
    return paid === undefined ? {} : { priced: 1, paid, full, reply, cacheCut };
  };

  /**
   * Puts the history of older versions right, as far as the event log goes back: they had no costs at first, then counted too
   * much as saved because the chat in full would have stayed in the provider's cache, and had other prices for some models.
   * Hours that are no longer in the log as a whole stay as they are. modelsOf(provider) names the models it ever served.
   */
  function priceHistory(modelsOf = () => []) {
    if (!price || handedOver || state.counting === COUNTING) return;
    const hourOf = at => Math.floor(at / HOUR);
    const first = state.events.length < MAX_EVENTS ? 0 : hourOf(state.events[0].at) + 1;
    for (const [key, bucket] of Object.entries(state.buckets)) {
      if (unsplit.has(key)) bucket.models = {};
      if (Number(key.slice(0, key.indexOf('|'))) < first) continue;
      for (const field of COSTS) { state.totals[field] -= bucket[field] ?? 0; bucket[field] = 0; }
    }
    state.events.forEach((event, index) => {
      const key = `${hourOf(event.at)}|${event.provider}`;
      const bucket = state.buckets[key];
      if (!bucket) return;
      const hadCache = cacheBefore(event, state.events.slice(0, index));
      if (hadCache) event.hadCache = hadCache;
      if (unsplit.has(key) && event.usage?.input && event.model) addTokens(bucket, event.model, 1, tokensOf(event));
      if (hourOf(event.at) < first) return;
      const counts = cost(event.provider, event);
      addInto(bucket, counts);
      addInto(state.totals, counts);
    });
    // Before the log, only the sums of an hour are left. They are clear where a provider has just one model.
    for (const key of unsplit) {
      const bucket = state.buckets[key];
      const models = modelsOf(key.slice(key.indexOf('|') + 1));
      const logged = Object.values(bucket.models);
      const rest = field => bucket[field] - logged.reduce((total, { sent }) => total + sent[field], 0);
      const requests = bucket.metered - logged.reduce((total, one) => total + one.requests, 0);
      if (models.length !== 1 || requests <= 0 || rest('input') <= 0) continue;
      const usage = { input: rest('input'), cached: Math.max(0, rest('cached')), output: Math.max(0, rest('output')) };
      const saved = bucket.before - bucket.after - logged.reduce((total, { sent, full }) => total + full.input - sent.input, 0);
      addTokens(bucket, models[0], requests, tokensOf({ usage, before: Math.max(0, saved), after: 0 }));
    }
    // Money saved was counted too high before this time.
    state.recounted ??= state.events.length < MAX_EVENTS ? state.since : first * HOUR;
    state.counting = COUNTING;
    flush();
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!path || handedOver) return;
    const oldest = Math.floor((now() - KEEP_DAYS * DAY) / HOUR);
    for (const key of Object.keys(state.buckets)) if (Number(key.slice(0, key.indexOf('|'))) < oldest) delete state.buckets[key];
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify(state));
      replaceFileSync(`${path}.tmp`, path);
    } catch (error) {
      logger.warn(`[gateway] could not save usage history: ${error.message}`);
    }
  }

  function add(provider, counts, event) {
    if (handedOver) return leave({ at: now(), provider, counts, event });
    return record({ at: now(), provider, counts, event });
  }

  // After a handover another process owns the history file, so late results are left for it.
  function leave(entry) {
    if (!lateDir) return;
    try {
      const name = join(lateDir, `${process.pid}-${sequence++}`);
      mkdirSync(lateDir, { recursive: true });
      writeFileSync(`${name}.tmp`, JSON.stringify(entry));
      renameSync(`${name}.tmp`, `${name}.json`);
    } catch (error) {
      logger.warn(`[gateway] could not pass on a usage record: ${error.message}`);
    }
  }

  function absorb() {
    if (!lateDir || handedOver) return;
    let names = [];
    try { names = readdirSync(lateDir).filter(name => name.endsWith('.json')); } catch { return; }
    for (const name of names) {
      try {
        const entry = JSON.parse(readFileSync(join(lateDir, name), 'utf8'));
        unlinkSync(join(lateDir, name));
        record(entry);
      } catch { /* the writer may still hold it; the next look picks it up */ }
    }
    if (names.length) state.events.sort((a, b) => a.at - b.at);
  }

  function record({ at, provider, counts, event }) {
    const key = `${Math.floor(at / HOUR)}|${provider}`;
    const hadCache = event && cacheBefore({ ...event, at, provider }, state.events);
    if (hadCache) event = { ...event, hadCache };
    counts = { ...counts, ...cost(provider, event) };
    const bucket = state.buckets[key] ??= empty();
    addInto(bucket, counts);
    addInto(state.totals, counts);
    if (event?.usage?.input && event.model) addTokens(bucket, event.model, 1, tokensOf(event));
    if (event) {
      state.events.push({ id: `${at}-${sequence++}`, at, provider, ...event });
      if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
    }
    if (path && !timer) {
      timer = setTimeout(flush, saveDelayMs);
      timer.unref();
    }
  }

  /** What the tokens of an hour are worth at today's public prices, where nothing is paid for them. */
  function valued(provider, bucket) {
    const total = { valued: 0, worth: 0, worthFull: 0 };
    for (const [model, tokens] of Object.entries(bucket.models ?? {})) {
      const found = worth?.(provider, model, tokens);
      if (!found) continue;
      total.valued += tokens.requests;
      total.worth += found.worth;
      total.worthFull += found.worthFull;
    }
    if (!free(provider)) return total;
    // Costs from before it was known that nothing is paid there are worked out the same way, so they are a worth as well.
    const { priced = 0, paid = 0, full = 0 } = bucket;
    return { ...Object.fromEntries(COSTS.map(field => [field, 0])), ...(priced > total.valued ? { valued: priced, worth: paid, worthFull: full } : total) };
  }

  function sum(from, to, visit) {
    const total = empty();
    for (const [key, bucket] of Object.entries(state.buckets)) {
      const split = key.indexOf('|');
      const at = Number(key.slice(0, split)) * HOUR;
      if (at < from || at >= to) continue;
      const provider = key.slice(split + 1);
      const hour = { ...bucket, ...valued(provider, bucket) };
      addInto(total, hour);
      visit?.(at, provider, hour);
    }
    return total;
  }

  return {
    flush,
    priceHistory,
    handOver() { absorb(); flush(); handedOver = true; },

    /** `purpose` is what the app needed the request for, if it says so. */
    request({ provider, model, purpose = null, status, ms, before = 0, after = before, compacted = false, usage = null, toolcall = false, error = '', reason = '', parts = null, start = 0, room = 0, waited = 0, read = 0 }) {
      const failed = Boolean(error) || status >= 400;
      // A refused request spent nothing, so it cannot have saved anything either.
      const sent = failed ? { before: 0, after: 0, compacted: 0 } : { before, after, compacted: compacted ? 1 : 0 };
      add(provider, {
        requests: 1, errors: failed ? 1 : 0, ...sent, ms, toolcalls: toolcall ? 1 : 0,
        ...(usage ? { input: usage.input, cached: usage.cached, output: usage.output, metered: 1 } : {})
      }, { kind: toolcall ? 'toolcall' : 'request', model, ...(purpose ? { purpose } : {}), status, ms, before, after, compacted, ...(usage ? { usage } : {}), ...(error ? { error } : {}), ...(failed && reason ? { reason } : {}),
        ...(parts ? { parts } : {}), ...(start ? { start } : {}), ...(room ? { room } : {}), ...(waited ? { waited } : {}), ...(read ? { read } : {}) });
    },
    compaction({ provider, method, archived, ms }) {
      add(provider, { compactions: 1 }, { kind: 'compaction', method, archived, ms });
    },
    compactionFailed({ provider, error }) {
      add(provider, { failures: 1 }, { kind: 'compaction_failed', error });
    },

    /** Oldest first, without prices. */
    events: () => { absorb(); return state.events; },

    activity(limit = 200) { absorb(); return state.events.slice(-limit).reverse().map(event => ({ ...event, cost: (event.usage && price?.(event.provider, event)) || null })); },

    overview(range = '7d') {
      absorb();
      const { count, unit } = RANGES[range] ?? RANGES['7d'];
      const step = (time, by) => (unit === 'hour' ? time + by * HOUR : shiftDays(time, by));
      const current = unit === 'hour' ? Math.floor(now() / HOUR) * HOUR : startOfDay(now());
      const from = step(current, 1 - count);
      const until = step(current, 1);
      const series = Array.from({ length: count }, (_, index) => ({ at: step(from, index), ...empty() }));
      const providers = {};
      const trends = {};
      const totals = sum(from, until, (at, provider, bucket) => {
        const index = series.findLastIndex(entry => entry.at <= at);
        addInto(series[index], bucket);
        addInto(providers[provider] ??= empty(), bucket);
        const slot = (trends[provider] ??= series.map(entry => ({ at: entry.at, sent: 0, saved: 0 })))[index];
        slot.sent += bucket.after;
        slot.saved += bucket.before - bucket.after;
      });
      const heat = Array.from({ length: 6 }, () => Array(7).fill(0));
      sum(shiftDays(startOfDay(now()), -27), until, (at, _provider, bucket) => {
        const date = new Date(at);
        heat[Math.floor(date.getHours() / 4)][(date.getDay() + 6) % 7] += bucket.requests;
      });
      return {
        range, unit, heat,
        series: series.map(({ at, ...slot }) => ({ at, sent: slot.after, ...describe(slot) })),
        since: state.since,
        recounted: state.recounted ?? state.since,
        totals: describe(totals),
        previous: describe(sum(step(from, -count), from)),
        lifetime: describe(state.totals),
        providers: Object.fromEntries(Object.entries(providers).map(([id, value]) => [id, { ...describe(value), trend: trends[id] }]))
      };
    }
  };
}
