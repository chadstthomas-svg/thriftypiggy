import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { replaceFileSync } from './files.mjs';
import { PRICES, PRICES_FROM } from './prices.mjs';

// Model prices from two public lists. For requests that go straight to a model's maker, models.dev comes first, because it
// has the makers' own prices; for everything else OpenRouter does, which sells the same models, sometimes for less. Each
// stands in for the other, and offline the models.dev copy in prices.mjs does. Neither needs a key, and the requests say
// nothing about this PC or what it uses.
const DAY = 86400000;
const OPENROUTER = 'https://openrouter.ai/api/v1/models';
const MODELS_DEV = 'https://models.dev/api.json';
/** Our name for each maker: where it is reached, and what the two lists call it. */
const MAKERS = {
  openai: { hosts: ['openai.com'] }, anthropic: { hosts: ['anthropic.com'] }, google: { hosts: ['googleapis.com'] },
  xai: { hosts: ['x.ai'], openrouter: 'x-ai' }, deepseek: { hosts: ['deepseek.com'] }, alibaba: { hosts: ['aliyuncs.com', 'qwencloudapi.com'], openrouter: 'qwen' },
  minimax: { hosts: ['minimax.io', 'minimaxi.com'] }, moonshotai: { hosts: ['moonshot.ai', 'moonshot.cn'] }, mistral: { hosts: ['mistral.ai'], openrouter: 'mistralai' },
  xiaomi: { hosts: ['xiaomimimo.com'] }, zai: { hosts: ['z.ai', 'bigmodel.cn'], openrouter: 'z-ai' }
};
const MAKER_OF = Object.fromEntries(Object.entries(MAKERS).map(([name, { openrouter }]) => [openrouter ?? name, name]));
// The lists disagree on dots and dashes: claude-haiku-5.5 and claude-haiku-5-5.
const plain = id => id.toLowerCase().replace(/[._]/g, '-');
/** The same for every way to spell a model at home: Qwen4-35-A3B, or unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL. */
const loose = id => id.split(':')[0].replace(/-(?:gguf|awq|gptq|mlx|exl\d|m?x?fp\d+|bf16|int\d|i?q\d|ud|\d+bit)(?:-.*)?$/, '').replace(/-(?:instruct|it|chat)(?=-|$)/g, '').replace(/(?<=-\d+)b(?=-|$)/g, '');
const million = value => (value === undefined ? undefined : Math.round(Number(value) * 1e12) / 1e6);

// Every list becomes { "maker/model": [[fresh, cached, written, reply], [..., above this input size]] },
// in dollars per million tokens. `partial` holds models whose cache price is not given.
export function readOpenRouter({ data }) {
  const models = {};
  const partial = {};
  const windows = {};
  const blind = {}; // models that cannot look at a picture: 'files' if they take files all the same
  const names = {};
  for (const { id, name: called, pricing, context_length: window, architecture } of data) {
    const [maker, model, more] = id.split('/');
    if (!model || more || model.includes(':')) continue;
    const name = `${MAKER_OF[maker] ?? maker}/${plain(model)}`;
    if (called) names[name] = called;
    if (window > 0) windows[name] = window;
    // Every model gets an entry, so that one with eyes is not mistaken for a namesake without.
    const takes = architecture?.input_modalities;
    if (Array.isArray(takes)) blind[name] = takes.includes('image') ? 'no' : takes.includes('file') ? 'files' : 'yes';
    if (!(Number(pricing?.prompt) > 0) || !(Number(pricing.completion) >= 0)) continue;
    const rates = price => [million(price.prompt), million(price.input_cache_read ?? price.prompt), million(price.input_cache_write ?? price.prompt), million(price.completion)];
    const long = (pricing.overrides ?? []).filter(item => item.min_prompt_tokens).sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens);
    (pricing.input_cache_read === undefined ? partial : models)[name] = [rates(pricing), ...long.map(item => [...rates({ ...pricing, ...item }), item.min_prompt_tokens])];
  }
  if (!Object.keys(models).length) throw new Error('the list is empty');
  return { models, partial, windows, blind, names };
}

export function readModelsDev(list) {
  const models = {};
  const rates = cost => [cost.input, cost.cache_read ?? cost.input, cost.cache_write ?? cost.input, cost.output];
  for (const maker of Object.keys(MAKERS)) for (const [id, { cost }] of Object.entries(list[maker]?.models ?? {})) {
    if (!(cost?.input > 0) || !(cost.output >= 0)) continue;
    const long = (cost.tiers ?? []).filter(({ tier }) => tier?.type === 'context').sort((a, b) => a.tier.size - b.tier.size);
    models[`${maker}/${plain(id)}`] = [rates(cost), ...long.map(tier => [...rates(tier), tier.tier.size])];
  }
  if (!Object.keys(models).length) throw new Error('the list is empty');
  return { models };
}

/** A model with and without the date some makers add to its name. */
const spellings = id => [id, id.replace(/-\d{8}$/, '')];
/** Under which name a list has a model, or null. */
function place(models, maker, id, loosely = false) {
  if (!models) return null;
  for (const name of spellings(id)) {
    if (maker && models[`${maker}/${name}`]) return `${maker}/${name}`;
    // A reseller, or a maker that also serves other makers' models.
    const other = Object.keys(models).find(key => key.endsWith(`/${name}`));
    if (other) return other;
  }
  return (loosely && Object.keys(models).find(key => loose(key.slice(key.lastIndexOf('/') + 1)) === loose(id))) || null;
}
const look = (models, maker, id) => models?.[place(models, maker, id)] ?? null;

export function createPriceList({ path = null, fetchImpl = globalThis.fetch, now = Date.now, logger = console } = {}) {
  let saved = {};
  const missing = new Set();
  const found = new Map(); // answers already worked out from the lists at hand
  const failed = {};
  let timer = null;
  if (path) try { saved = JSON.parse(readFileSync(path, 'utf8')) ?? {}; } catch { /* fetched again below */ }

  async function refresh(name, url, read) {
    // A list saved by an older version has fewer makers and no names.
    const stale = name === 'openrouter' && !saved[name]?.names;
    if (!stale && now() - (saved[name]?.at ?? 0) < DAY) return true;
    if (now() - (failed[name] ?? -Infinity) < DAY / 24) return false;
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      saved[name] = { at: now(), ...read(await response.json()) };
      found.clear();
      delete failed[name];
      if (path) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(`${path}.tmp`, JSON.stringify(saved));
        replaceFileSync(`${path}.tmp`, path);
      }
      return true;
    } catch (error) {
      failed[name] = now();
      logger.warn(`[gateway] could not load prices from ${new URL(url).host}: ${error.message}`);
      return false;
    }
  }

  async function check() {
    const main = await refresh('openrouter', OPENROUTER, readOpenRouter);
    // models.dev is a large file, so only when it is needed.
    if (!main || missing.size) await refresh('modelsdev', MODELS_DEV, readModelsDev);
  }

  const makerAt = baseUrl => {
    const { hostname } = new URL(baseUrl);
    return Object.keys(MAKERS).find(name => MAKERS[name].hosts.some(host => hostname === host || hostname.endsWith(`.${host}`)));
  };
  const nameOf = model => plain(model.slice(model.lastIndexOf('/') + 1));
  const lists = () => [
    { models: saved.openrouter?.models, source: 'OpenRouter' }, { models: saved.modelsdev?.models, source: 'models.dev' }, { models: PRICES, source: 'models.dev' },
    { models: saved.openrouter?.partial, source: 'OpenRouter' }
  ];

  const called = id => saved.openrouter?.names?.[id] ?? id;

  function search(maker, id, picked, loosely) {
    const all = lists();
    // Straight at the maker, its own price is the one that is paid.
    const own = !picked && maker && all.slice(1, 3).flatMap(list => spellings(id).map(name => ({ ...list, id: `${maker}/${name}` }))).find(list => list.models?.[list.id]);
    if ((maker && !picked) || !place(all[0].models, maker, id)) missing.add(id);
    const best = own || [false, ...(loosely ? [true] : [])].flatMap(way => all.map(list => ({ ...list, id: place(list.models, maker, id, way) }))).find(list => list.id);
    return best ? { tiers: best.models[best.id], source: best.source, id: best.id, name: called(best.id) } : null;
  }

  return {
    check,
    start() { timer ??= setInterval(check, 600000); timer.unref(); return check(); },
    stop() { clearInterval(timer); },
    /** The day the prices in use are from. */
    from: () => saved.openrouter?.at ?? saved.modelsdev?.at ?? new Date(`${PRICES_FROM}T12:00`).getTime(),
    /** How many tokens a model takes in one request, or null. */
    window: (baseUrl, model) => look(saved.openrouter?.windows, makerAt(baseUrl), nameOf(model)),
    /** Whether a model takes pictures and files, as far as the list knows: { pictures, files }, each true, false or null. */
    takes(baseUrl, model) {
      const blind = look(saved.openrouter?.blind, makerAt(baseUrl), nameOf(model));
      return { pictures: blind ? blind === 'no' : null, files: blind === 'yes' ? false : null };
    },
    /** Every model with a price, for the user to pick one from: { id, name, input, reply }, in dollars per million tokens. */
    all() {
      const models = {};
      for (const list of lists().toReversed()) Object.assign(models, list.models);
      return Object.keys(models).sort().map(id => ({ id, name: called(id), input: models[id][0][0], reply: models[id][0][3] }));
    },
    /**
     * The price of a model: { tiers, source, id, name }, or null. `as` is the id of another model to take the price of, and
     * `loosely` also finds names as they are used at home.
     */
    find(baseUrl, model, { as = null, loosely = false } = {}) {
      const key = JSON.stringify([baseUrl, model, as, loosely]);
      if (!found.has(key)) found.set(key, search(as ? as.slice(0, as.indexOf('/')) : makerAt(baseUrl), as ? as.slice(as.indexOf('/') + 1) : nameOf(model), Boolean(as), loosely));
      return found.get(key);
    }
  };
}
