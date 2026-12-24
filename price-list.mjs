import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { replaceFileSync } from './files.mjs';
import { PRICES, PRICES_FROM } from './prices.mjs';

// Model prices from OpenRouter's public list. A model it does not have, or an OpenRouter that cannot be
// reached, falls back to models.dev, and offline to the models.dev copy in prices.mjs. Neither needs a
// key, and the requests say nothing about this PC or what it uses.
const DAY = 86400000;
const OPENROUTER = 'https://openrouter.ai/api/v1/models';
const MODELS_DEV = 'https://models.dev/api.json';
/** Our name for each maker: where it is reached, and what the two lists call it. */
const MAKERS = {
  openai: { hosts: ['openai.com'] }, anthropic: { hosts: ['anthropic.com'] }, google: { hosts: ['googleapis.com'] },
  xai: { hosts: ['x.ai'], openrouter: 'x-ai' }, deepseek: { hosts: ['deepseek.com'] }, alibaba: { hosts: ['aliyuncs.com', 'qwencloudapi.com'], openrouter: 'qwen' },
  minimax: { hosts: ['minimax.io', 'minimaxi.com'] }, moonshotai: { hosts: ['moonshot.ai', 'moonshot.cn'] }, mistral: { hosts: ['mistral.ai'], openrouter: 'mistralai' }
};
const MAKER_OF = Object.fromEntries(Object.entries(MAKERS).map(([name, { openrouter }]) => [openrouter ?? name, name]));
// The lists disagree on dots and dashes: claude-haiku-5.5 and claude-haiku-5-5.
const plain = id => id.toLowerCase().replace(/[._]/g, '-');
const million = value => (value === undefined ? undefined : Math.round(Number(value) * 1e12) / 1e6);

// Every list becomes { "maker/model": [[fresh, cached, written, reply], [..., above this input size]] },
// in dollars per million tokens. `partial` holds models whose cache price is not given.
export function readOpenRouter({ data }) {
  const models = {};
  const partial = {};
  const windows = {};
  const blind = {}; // models that cannot look at a picture: 'files' if they take files all the same
  for (const { id, pricing, context_length: window, architecture } of data) {
    const [maker, model, more] = id.split('/');
    if (!MAKER_OF[maker] || more || model.includes(':')) continue;
    const name = `${MAKER_OF[maker]}/${plain(model)}`;
    if (window > 0) windows[name] = window;
    // Every model gets an entry, so that one with eyes is not mistaken for a namesake without.
    const takes = architecture?.input_modalities;
    if (Array.isArray(takes)) blind[name] = takes.includes('image') ? 'no' : takes.includes('file') ? 'files' : 'yes';
    if (!(Number(pricing?.prompt) > 0) || !(Number(pricing.completion) >= 0)) continue;
    const rates = price => [million(price.prompt), million(price.input_cache_read ?? price.prompt), million(price.input_cache_write ?? price.prompt), million(price.completion)];
    const long = (pricing.overrides ?? []).filter(item => item.min_prompt_tokens).sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens);
    (pricing.input_cache_read === undefined ? partial : models)[`${MAKER_OF[maker]}/${plain(model)}`] = [rates(pricing), ...long.map(item => [...rates({ ...pricing, ...item }), item.min_prompt_tokens])];
  }
  if (!Object.keys(models).length) throw new Error('the list is empty');
  return { models, partial, windows, blind };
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

function look(models, maker, id) {
  if (!models) return null;
  for (const name of [id, id.replace(/-\d{8}$/, '')]) {
    if (maker && models[`${maker}/${name}`]) return models[`${maker}/${name}`];
    // A reseller, or a maker that also serves other makers' models.
    const other = Object.keys(models).find(key => key.endsWith(`/${name}`));
    if (other) return models[other];
  }
  return null;
}

export function createPriceList({ path = null, fetchImpl = globalThis.fetch, now = Date.now, logger = console } = {}) {
  let saved = {};
  const missing = new Set();
  const failed = {};
  let timer = null;
  if (path) try { saved = JSON.parse(readFileSync(path, 'utf8')) ?? {}; } catch { /* fetched again below */ }

  async function refresh(name, url, read) {
    // A list saved by an older version does not say yet which models can see.
    const stale = name === 'openrouter' && !saved[name]?.blind;
    if (!stale && now() - (saved[name]?.at ?? 0) < DAY) return true;
    if (now() - (failed[name] ?? -Infinity) < DAY / 24) return false;
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      saved[name] = { at: now(), ...read(await response.json()) };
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
  const second = (maker, id) => look(saved.modelsdev?.models, maker, id) ?? look(PRICES, maker, id);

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
    /** Dollars per million fresh input tokens, or null. Unlike find, this never makes the second list load. */
    input(baseUrl, model) {
      const [maker, id] = [makerAt(baseUrl), nameOf(model)];
      return (look(saved.openrouter?.models, maker, id) ?? second(maker, id) ?? look(saved.openrouter?.partial, maker, id))?.[0][0] ?? null;
    },
    find(baseUrl, model) {
      const maker = makerAt(baseUrl);
      const id = nameOf(model);
      const main = look(saved.openrouter?.models, maker, id);
      if (main) return { tiers: main, source: 'OpenRouter' };
      missing.add(id);
      const other = second(maker, id);
      if (other) return { tiers: other, source: 'models.dev' };
      const rough = look(saved.openrouter?.partial, maker, id);
      return rough && { tiers: rough, source: 'OpenRouter' };
    }
  };
}
