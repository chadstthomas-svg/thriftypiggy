import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { replaceFileSync } from './files.mjs';

// Learns how much each model can take and how fast your own machines read, and turns that into the
// point where a provider's chats start to shrink. It keeps numbers only, never any chat content.
const DAY = 86400000;
const SAMPLES = 12;
/** ZCode gives up on a silent request after five minutes, so a chat should be read well before that. */
const READ_SECONDS = 150;
const TOO_SLOW_SECONDS = 270;
const GAVE_UP_MS = 240000;
/** Providers count more tokens than the gateway's estimate. Used until a provider has shown its own factor. */
const USUAL_RATIO = 1.2;
const MIN_START = 20000;
/** A machine of your own may get a model that can see under the same name, so a refusal is tried again after a while. */
const ASK_AGAIN = 7 * DAY;

const middle = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const plausible = value => Number.isInteger(value) && value >= 1000 && value <= 20000000;

/** The size limit a provider names when it refuses a chat, or null. */
export function limitFrom(message) {
  const text = String(message ?? '');
  const found = /tokens?\s*>\s*(\d[\d,]*)/i.exec(text)
    ?? /input length should be \[\d+,\s*(\d+)\]/i.exec(text)
    ?? /(?:context (?:length|window|size)|maximum input tokens?)\D{0,40}?(\d[\d,]{3,})/i.exec(text);
  const value = Number(found?.[1].replaceAll(',', ''));
  return plausible(value) ? value : null;
}

/** The size limit in a provider's own model list, whatever it calls it. */
export function limitInList(list, model) {
  const models = list?.data ?? list?.models;
  if (!Array.isArray(models)) return null;
  const found = models.find(item => item?.id === model) ?? models.find(item => String(item?.id).toLowerCase() === model.toLowerCase());
  const value = found && (found.context_length ?? found.max_model_len ?? found.max_context_length ?? found.context_window ?? found.meta?.n_ctx);
  return plausible(value) ? value : null;
}

export function createLimits({ config, path = null, fetchImpl = globalThis.fetch, now = Date.now, logger = console, isOwn = () => false, listed = () => null, takes = () => null, history = [] }) {
  // "provider|model" -> { refusedAt, window, checked, speeds, ratios, noPictures, noFiles, noMarks }, and "provider" -> { subscribed }
  let known = {};
  let seeded = false;
  if (path) try { known = JSON.parse(readFileSync(path, 'utf8')) ?? {}; seeded = true; } catch { /* learned again */ }
  const looking = new Set();
  const entry = (provider, model) => known[`${provider}|${model}`] ??= {};

  function save() {
    if (!path) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify(known));
      replaceFileSync(`${path}.tmp`, path);
    } catch (error) {
      logger.warn(`[gateway] could not save what was learned about limits: ${error.message}`);
    }
  }

  const add = (list = [], value) => [...list, value].slice(-SAMPLES);

  function take({ provider, model, status = 0, ms = 0, after = 0, usage = null, error = '', reason = '' }) {
    if (!model) return false;
    const refused = [400, 413, 500].includes(status) ? limitFrom(reason) : null;
    if (refused) { entry(provider, model).refusedAt = refused; return true; }
    if (usage?.input && status < 300) {
      let news = false;
      const ratio = usage.input / after;
      // Far off means the provider left something out or added to it, which says nothing about counting.
      if (after >= 5000 && ratio > 0.8 && ratio < 2) { const item = entry(provider, model); item.ratios = add(item.ratios, Number(ratio.toFixed(3))); news = true; }
      const fresh = usage.input - usage.cached;
      if (isOwn(provider) && fresh >= 8000 && usage.output < 1500 && ms > 0) { const item = entry(provider, model); item.speeds = add(item.speeds, Math.round(fresh / ms * 1000)); news = true; }
      return news;
    }
    // Given up on before the first word: it reads no faster than this.
    if (isOwn(provider) && error === 'cancelled' && !status && ms >= GAVE_UP_MS && after >= 8000) {
      const item = entry(provider, model);
      const fastest = Math.round(after * ratioOf(item) / ms * 1000);
      item.speeds = add(item.speeds, item.speeds?.length ? Math.min(fastest, middle(item.speeds)) : fastest);
      return true;
    }
    return false;
  }

  const ratioOf = item => (item.ratios?.length ? Math.max(1, middle(item.ratios)) : USUAL_RATIO);

  /** A provider refused a request because its plan is used up, so there is a plan. */
  const namesPlan = reason => /usage limit/i.test(reason ?? '') && /\b(?:token|coding) plan\b/i.test(reason);

  function subscribe(provider, subscribed) {
    if (subscribed === null || Boolean(known[provider]?.subscribed) === subscribed) return;
    known[provider] = { subscribed };
    save();
  }

  for (const event of history) if (namesPlan(event.reason)) subscribe(event.provider, true);
  if (!seeded) {
    let any = false;
    for (const event of history) if (event.kind === 'request') any = take(event) || any;
    if (any) save();
  }

  return {
    learn(event) { if (take(event)) save(); if (namesPlan(event.reason)) subscribe(event.provider, true); },

    /** Whether requests to a provider count against a plan although its address does not say so. */
    subscribed: provider => Boolean(known[provider]?.subscribed),
    /** What the key says about it: true, false or null when it does not say. */
    subscribe,

    /** The models of a provider that were ever used. */
    modelsOf: provider => Object.keys(known).filter(key => key.startsWith(`${provider}|`)).map(key => key.slice(provider.length + 1)),

    /** Whether a model takes pictures and files: true, false or null for not known yet. */
    sight(provider, model) {
      const item = known[`${provider}|${model}`] ?? {};
      const list = (isOwn(provider) ? null : takes(provider, model)) ?? { pictures: null, files: null };
      const recent = at => now() - (at ?? 0) < ASK_AGAIN;
      return { pictures: recent(item.noPictures) ? false : list.pictures, files: recent(item.noFiles) ? false : list.files };
    },

    /** Whether the provider's cache may be told where to look. Only a model that refused such a mark says no, for a while. */
    takesMarks: (provider, model) => now() - (known[`${provider}|${model}`]?.noMarks ?? 0) >= ASK_AGAIN,

    /** The model refused a request because of what was in it. */
    refused(provider, model, { pictures, files, marks }) {
      const item = entry(provider, model);
      if (pictures) item.noPictures = now();
      if (files) item.noFiles = now();
      if (marks) item.noMarks = now();
      save();
    },

    /** Asks a machine of your own for its limits, once a day, with the sign-in of the request at hand. */
    async look(provider, model, url, headers) {
      if (!path || !model || !isOwn(provider) || looking.has(provider)) return;
      const item = entry(provider, model);
      if (now() - (item.checked ?? 0) < DAY) return;
      looking.add(provider);
      try {
        const signIn = Object.fromEntries(['authorization', 'x-api-key', 'anthropic-version'].filter(name => headers[name]).map(name => [name, headers[name]]));
        const response = await fetchImpl(url, { headers: signIn, signal: AbortSignal.timeout(10000) });
        const window = response.ok ? limitInList(await response.json(), model) : null;
        if (window) item.window = window;
      } catch { /* it may be busy or not have a list; asked again tomorrow */ }
      item.checked = now();
      looking.delete(provider);
      save();
    },

    /** Where chats start to shrink and how much stays as it is, in the gateway's own estimated tokens. */
    plan(provider, model) {
      const item = known[`${provider}|${model}`] ?? {};
      const ratio = ratioOf(item);
      const window = item.refusedAt ?? item.window ?? (isOwn(provider) ? null : listed(provider, model)) ?? null;
      const speed = item.speeds?.length ? middle(item.speeds) : null;
      const options = [['default', config.triggerTokens]];
      if (window) options.push(['window', window * 0.7 / ratio]);
      if (speed) options.push(['speed', speed * READ_SECONDS / ratio]);
      const [why, wanted] = options.reduce((low, option) => (option[1] < low[1] ? option : low));
      const automatic = why === 'default' ? wanted : Math.max(MIN_START, Math.round(wanted / 1000) * 1000);
      const chosen = config.modelStarts?.[`${provider}|${model}`] ?? config.providerStarts?.[provider];
      const start = chosen ?? automatic;
      // A machine that reads slowly, or a small model, needs most of the room back.
      const share = !chosen && ['window', 'speed'].includes(why) ? 1 / 4 : 3 / 8;
      return {
        start, automatic, why: chosen ? 'chosen' : why, window, speed,
        keep: start >= config.triggerTokens ? config.preserveTokens : Math.min(config.preserveTokens, Math.round(start * share)),
        // Above this the provider would refuse the chat, or ZCode would give up on it.
        most: Math.min(window ? window * 0.9 / ratio : Infinity, speed ? speed * TOO_SLOW_SECONDS / ratio : Infinity),
        // The window as the gateway counts, to compare with its own estimates.
        room: window ? Math.round(window / ratio) : null
      };
    }
  };
}
