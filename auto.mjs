import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { classify } from './alerts.mjs';
import { replaceFileSync } from './files.mjs';
import { ownWords } from './recognise.mjs';

// Who answers a request to Auto. There are two staircases: one for quick things, which starts with the user's own machines, and
// one for real work, which starts with the plans that are paid for anyway. A model that is out, resting, busy or at its daily
// limit is passed over. Nothing here talks to a model; auto-route.mjs does.

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
/** A machine of one's own should have read what is new within this time, for a quick thing and as a last resort. */
const QUICK_SECONDS = 20;
const LAST_RESORT_SECONDS = 60;
/** Without a known speed a machine gets no more than this to read. */
const UNKNOWN_SPEED = 300;
/** Chats longer than this are shrunk to about this before they go out. */
const SHRUNK = 100000;
/** A model still has a chat in its cache for about this long. */
const CACHE_LIFE = 30 * MINUTE;
const MOST_CHATS = 200;
/** Waiting this long for a provider that is only busy is better than moving a chat to another model. */
export const SHORT_WAIT = 20000;
const CHANGES_FILES = /write|edit|patch/i;
const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

const idOf = (provider, model) => `${provider}|${model}`;
export const partsOfId = id => ({ provider: id.slice(0, id.indexOf('|')), model: id.slice(id.indexOf('|') + 1) });

/** When a provider says it will be back, or null: "reset at 01-12 16:00:00 UTC", an ISO date, or "try again in 2h30m". */
export function resetFrom(text, now = Date.now()) {
  const said = String(text ?? '');
  const iso = /\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?\s*(Z|UTC|[+-]\d{2}:?\d{2})?/.exec(said);
  if (iso) { const at = Date.parse(`${iso[1].replace(' ', 'T')}${!iso[2] || iso[2] === 'UTC' ? 'Z' : iso[2]}`); if (at > now) return at; }
  const day = /\b(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?\s*UTC/.exec(said);
  const named = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* (\d{1,2}),? (?:at )?(\d{1,2}):(\d{2})\s*(?:UTC|GMT)/i.exec(said);
  const [month, date, hours, minutes] = day ? [day[1] - 1, day[2], day[3], day[4]] : named ? [MONTHS.indexOf(named[1].toLowerCase()), named[2], named[3], named[4]] : [];
  if (month !== undefined) {
    // No year is given, so it is the next time that day comes.
    const year = new Date(now).getUTCFullYear();
    return [year, year + 1].map(value => Date.UTC(value, month, Number(date), Number(hours), Number(minutes))).find(at => at > now) ?? null;
  }
  const after = /(?:try again|retry|resets?|available)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:ms|h(?:ours?|rs?)?|m(?:in(?:utes?)?)?|s(?:ec(?:onds?)?)?)\s*)+)/i.exec(said);
  if (!after) return null;
  let ms = 0;
  for (const [, value, unit] of after[1].matchAll(/(\d+(?:\.\d+)?)\s*(ms|h|m|s)/gi)) ms += value * { ms: 1, h: HOUR, m: MINUTE, s: 1000 }[unit.toLowerCase()];
  return ms ? now + ms : null;
}

/**
 * What a failure means: { kind, until }. 'quota' is used up, 'key' is refused, 'busy' passes by itself, 'down' is out of order,
 * 'missing' is a model that is not there, and 'request' is about the request itself, so the provider is fine.
 */
export function readFailure({ status = 0, reason = '', headers = {}, now = Date.now() }) {
  const wait = Number(headers['retry-after-ms']) || (Number(headers['retry-after']) * 1000 || Date.parse(headers['retry-after'] ?? '') - now) || 0;
  const problem = classify(status, reason);
  if (problem === 'key') return { kind: 'key', until: null };
  if (problem === 'quota' || /credit_balance_exhausted|spend_limit_exceeded|usage_limit_exceeded|billing_not_active|insufficient (?:credit|balance)/i.test(reason)) return { kind: 'quota', until: resetFrom(reason, now) ?? (wait > SHORT_WAIT ? now + wait : null) };
  if (status === 429) return { kind: 'busy', until: wait > 0 ? now + wait : resetFrom(reason, now) };
  if (status === 404 || (status === 400 && /model.{0,60}(?:not (?:exist|found|available)|does not exist|unknown)/i.test(reason))) return { kind: 'missing', until: null };
  if (status === 0 || status === 408 || status >= 500) return { kind: 'down', until: wait > 0 ? now + wait : null };
  return { kind: 'request', until: null };
}

/**
 * What a request to Auto is for: 'quick', 'work' or 'memory'. `purpose` is what ZCode says it is, and `items` are its messages.
 * A chat counts as work from its first changed file on.
 */
export function kindOf({ purpose, items, tools = [] }) {
  if (purpose === 'memory') return 'memory';
  if (['title', 'page'].includes(purpose)) return 'quick';
  if (purpose === 'helper') return tools.some(tool => CHANGES_FILES.test(tool.name ?? '')) ? 'work' : 'quick';
  return items.some(item => item.type === 'function_call' && CHANGES_FILES.test(item.name)) ? 'work' : 'quick';
}

/** Which message of the user a request belongs to. What the app adds by itself does not count. */
export const turnOf = items => items.filter(item => item.role === 'user' && ownWords(item)).length;

const clock = (at, now) => {
  const date = new Date(at);
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return new Date(now).toDateString() === date.toDateString() ? time : `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
};

/**
 * `list()` gives the models that can be used: id -> { name, billing, sees }. `planOf` is what limits.mjs knows of a model, `spent()`
 * what was used today: id -> { dollars, tokens }, and `busy(provider)` whether one of the user's machines is at work.
 */
export function createAuto({ config, path = null, list, planOf, spent, busy = () => false, now = Date.now, logger = console }) {
  // provider, or "provider|model" -> { until, kind, tries, reason }. Times and reasons only.
  let resting = {};
  if (path) try { resting = JSON.parse(readFileSync(path, 'utf8')) ?? {}; } catch { /* nobody rests */ }
  const chats = new Map(); // session -> { id, turn, size, at }

  function save() {
    if (!path) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify(resting));
      replaceFileSync(`${path}.tmp`, path);
    } catch (error) { logger.warn(`[gateway] could not save who is out: ${error.message}`); }
  }

  const rest = id => [partsOfId(id).provider, id].map(key => resting[key]).filter(entry => entry && entry.until > now()).sort((one, other) => other.until - one.until)[0] ?? null;

  /** Why a model has reached its limit for today, or ''. */
  function overLimit(id, billing) {
    const used = spent();
    const { total = null, models = {} } = config.autoLimits ?? {};
    const most = models[id] ?? null;
    if (billing !== 'list') return most !== null && (used[id]?.tokens ?? 0) >= most ? 'reached its tokens for today' : '';
    if (most !== null && (used[id]?.dollars ?? 0) >= most) return `reached its $${most} for today`;
    return total !== null && Object.values(used).reduce((sum, one) => sum + (one.dollars ?? 0), 0) >= total ? `all paid models together reached $${total} for today` : '';
  }

  /** Why a model cannot answer now, or ''. */
  function against(id, found, { size, pictures, chat, seconds }) {
    if (!found) return 'is not in ZCode, or switched off there';
    const out = rest(id);
    if (out) return { quota: `is used up until ${clock(out.until, now())}`, key: 'refuses its key', missing: 'is not offered' }[out.kind] ?? `does not answer; next try ${clock(out.until, now())}`;
    const limit = overLimit(id, found.billing);
    if (limit) return limit;
    if (pictures && found.sees === false) return 'cannot see pictures';
    const { most = Infinity, speed, window, room } = planOf(id);
    const sent = Math.min(size, SHRUNK);
    if (sent > most) return 'cannot take a chat this long';
    if (found.billing !== 'own') return '';
    if (busy(partsOfId(id).provider)) return 'is working for something else';
    // What it has read a moment ago is still in its cache.
    const fresh = chat?.id === id && now() - chat.at < CACHE_LIFE ? Math.max(0, sent - chat.size) : sent;
    return fresh * (room ? window / room : 1.2) / (speed ?? UNKNOWN_SPEED) > seconds ? 'would take too long to read this' : '';
  }

  /** The order for a kind of request: the steps the user has set, and for a memory first who answered last. */
  function order(kind, chat) {
    const { quick = [], work = [] } = config.autoSteps ?? {};
    const steps = kind === 'work' ? work : quick;
    return kind === 'memory' && chat ? [chat.id, ...quick.filter(id => id !== chat.id)] : steps;
  }

  return {
    /**
     * The model for a request: { id, why }, or { id: null, out } with what is against each. `skip` has those that just failed: id -> why,
     * or '' when that was noted down with failed().
     * While an answer to one message is being worked out, the chat stays with its model.
     */
    pick({ kind, session, turn = 0, size, pictures = false, skip = new Map() }) {
      const known = list();
      const chat = chats.get(session);
      const out = [];
      const wish = { size, pictures, chat };
      // Unless the user has taken that model out meanwhile. A chat may become work while it is being answered, so either list counts.
      const { quick = [], work = [] } = config.autoSteps ?? {};
      if (chat && chat.turn === turn && !skip.has(chat.id) && kind !== 'memory' && [...quick, ...work].includes(chat.id) && !against(chat.id, known[chat.id], { ...wish, seconds: LAST_RESORT_SECONDS })) return { id: chat.id, why: '' };
      const steps = order(kind, chat);
      // A machine that is too slow for a quick thing may still be the last one left.
      for (const seconds of [QUICK_SECONDS, LAST_RESORT_SECONDS]) for (const id of steps) {
        const reason = skip.get(id) || against(id, known[id], { ...wish, seconds }) || (skip.has(id) ? 'did not answer' : '');
        if (!reason) return { id, why: out.map(one => `${one.name} ${one.reason}`).slice(0, 2).join('; ') };
        if (!out.some(one => one.id === id)) out.push({ id, name: known[id]?.name ?? partsOfId(id).model, reason });
      }
      return { id: null, out };
    },

    answered({ session, turn, id, size }) {
      const { provider } = partsOfId(id);
      if (session) {
        chats.delete(session);
        chats.set(session, { id, turn, size: Math.min(size, SHRUNK), at: now() });
        if (chats.size > MOST_CHATS) chats.delete(chats.keys().next().value);
      }
      if (resting[provider] || resting[id]) { delete resting[provider]; delete resting[id]; save(); }
    },

    /** Notes down a failure from readFailure(). `until` may come from asking the provider itself. */
    failed(id, { kind, until = null }) {
      if (kind === 'request') return;
      const { provider } = partsOfId(id);
      // Being busy and not being there is about one model, the rest about the whole provider.
      const key = ['busy', 'missing'].includes(kind) ? id : provider;
      const tries = (resting[key]?.kind === kind ? resting[key].tries : 0) + 1;
      const usual = { quota: HOUR, key: HOUR, missing: HOUR, busy: 3 * MINUTE, down: Math.min(15, 2 ** (tries - 1)) * MINUTE }[kind];
      resting[key] = { kind, tries, until: until ?? now() + usual };
      save();
      logger.info(`[gateway] auto: ${key} rests until ${new Date(resting[key].until).toISOString()} (${kind})`);
    },

    /** A new key, or the user wants to try again. */
    wake(provider) {
      for (const key of Object.keys(resting)) if (!provider || key === provider || partsOfId(key).provider === provider) delete resting[key];
      save();
    },

    /** For the app: every step of both staircases with what is against it now, and what was used today. */
    status() {
      const known = list();
      const used = spent();
      const show = steps => steps.map(id => {
        const out = rest(id);
        return { id, name: known[id]?.name ?? partsOfId(id).model, billing: known[id]?.billing ?? null, against: against(id, known[id], { size: 0, seconds: QUICK_SECONDS }), until: out?.until ?? null };
      });
      const { quick = [], work = [] } = config.autoSteps ?? {};
      return { quick: show(quick), work: show(work), used, models: Object.entries(known).map(([id, one]) => ({ id, ...one })) };
    }
  };
}

/**
 * The staircases a user starts with. Quick things: own machines, plans, the cheapest paid model. Work: plans, the cheapest paid
 * model, an own machine when nothing else is left, and only then a dearer one. `allowed` says which plans may be used without
 * asking, because their terms were read.
 */
export function firstSteps(known, { price, allowed }) {
  const ids = Object.keys(known);
  const own = ids.filter(id => known[id].billing === 'own' && known[id].main);
  const plans = ids.filter(id => known[id].billing === 'plan' && known[id].main && allowed(id));
  const cheap = ids.filter(id => known[id].billing === 'list' && price(id) !== null).sort((one, other) => price(one) - price(other));
  const used = cheap.filter(id => known[id].main);
  const paid = used.length ? used : cheap;
  const [cheapest, next] = paid;
  const steps = { quick: [...own, ...plans, cheapest].filter(Boolean), work: [...plans, cheapest, ...own, next].filter(Boolean) };
  // With nothing but slow machines, a slow one is better than nobody.
  const slow = ids.filter(id => known[id].billing === 'own').slice(0, 1);
  return steps.work.length ? steps : { quick: slow, work: slow };
}

export { idOf };
