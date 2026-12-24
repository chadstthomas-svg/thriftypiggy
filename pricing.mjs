import { createPriceList } from './price-list.mjs';

// Turns token counts into an estimated cost.
const BUNDLED = createPriceList();
const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[::1\]|\[f[cd])|\.(local|lan|internal|ts\.net)$/;

/** 'own' for a private address, 'plan' for a flat subscription, otherwise 'list'. */
export function billing(baseUrl) {
  let url;
  try { url = new URL(baseUrl); } catch { return 'list'; }
  if (PRIVATE.test(url.hostname) || !/[.:]/.test(url.hostname)) return 'own';
  return /(^|\.)(chatgpt\.com$|token-plan|coding)|\/(coding|backend-api)(\/|$)/.test(url.hostname + url.pathname) ? 'plan' : 'list';
}

const at = (tiers, input) => tiers.findLast((tier, index) => index === 0 || input > tier[4]);
const sum = ([fresh, read, write, reply], { input, cached, written, output }) => ((input - cached - written) * fresh + cached * read + written * write + output * reply) / 1e6;

/** What a request cost, and what it would have cost with the saved tokens in it. Null when there is no price. */
export function priceRequest({ baseUrl, model, usage, before = 0, after = before, prices = BUNDLED }) {
  if (!baseUrl || !model || !usage?.input || billing(baseUrl) !== 'list') return null;
  const found = prices.find(baseUrl, model);
  if (!found) return null;
  const { tiers, source } = found;
  const input = usage.input;
  const cached = Math.min(usage.cached, input);
  const written = Math.min(usage.written ?? 0, input - cached);
  const rates = at(tiers, input);
  const paid = sum(rates, { input, cached, written, output: usage.output });
  // The longer request is assumed to have hit the provider's cache just as often.
  const total = input + Math.max(0, before - after);
  const full = sum(at(tiers, total), { input: total, cached: cached * total / input, written: written * total / input, output: usage.output });
  return { source, paid, full, reply: usage.output * rates[3] / 1e6, cacheCut: sum(rates, { input, cached: 0, written: 0, output: usage.output }) - paid };
}
