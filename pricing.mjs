import { createPriceList } from './price-list.mjs';

// Turns token counts into an estimated cost.
const BUNDLED = createPriceList();
const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[::1\]|\[f[cd])|\.(local|lan|internal|ts\.net)$/;

/** 'own' for a private address, 'plan' for a flat subscription, otherwise 'list'. `plan` is for those whose address does not say so. */
export function billing(baseUrl, plan = false) {
  let url;
  try { url = new URL(baseUrl); } catch { return 'list'; }
  if (PRIVATE.test(url.hostname) || !/[.:]/.test(url.hostname)) return 'own';
  return plan || /(^|\.)(chatgpt\.com$|token-plan|coding)|\/(coding|backend-api)(\/|$)/.test(url.hostname + url.pathname) ? 'plan' : 'list';
}

/**
 * MiniMax has its plan and pay by use at the same address, and only the beginning of the key tells them apart: true for the
 * plan, false for pay by use, null for any other key.
 */
export function planKey(headers) {
  const [, kind] = /^(?:Bearer\s+)?sk-(cp|api)-/i.exec(headers['x-api-key'] ?? headers.authorization ?? '') ?? [];
  return kind ? kind.toLowerCase() === 'cp' : null;
}

const at = (tiers, input) => tiers.findLast((tier, index) => index === 0 || input > tier[4]);
const sum = ([fresh, read, write, reply], { input, cached, written, output }) => ((input - cached - written) * fresh + cached * read + written * write + output * reply) / 1e6;

/**
 * A request with its sizes in the provider's own count. Until the reply the gateway can only estimate them, and for the same
 * text providers count up to half as many tokens again. So all of them are converted at the rate this request shows.
 */
export function asCounted(request) {
  const { usage, before, after, parts, start } = request;
  if (!usage?.input || !after) return request;
  const rate = usage.input / after;
  const count = size => Math.round(size * rate);
  return {
    ...request, rate, before: count(before), after: usage.input, ...(start ? { start: count(start) } : {}),
    ...(parts ? { parts: { ...Object.fromEntries(Object.entries(parts).map(([part, size]) => [part, count(size)])), toolCount: parts.toolCount } } : {})
  };
}

/**
 * The tokens of a request as it went out, and as it would have with the left-out text in it. A provider that still has a chat
 * in its cache reads only what is new in it. The left-out text stood where the shrunk part is now, so it would have come from
 * the cache as far as the request itself did up to there. `hadCache` is the share of the chat in full that was in the cache
 * just before a shrink, for the request with which that cache starts over.
 */
export function tokensOf(request) {
  const { usage, before = 0, after = before, parts, hadCache = 0 } = asCounted(request);
  const { input, output } = usage;
  const cached = Math.min(usage.cached, input);
  const written = Math.min(usage.written ?? 0, input - cached);
  const left = Math.max(0, before - after);
  const { system = 0, tools = 0, shrunk = 0 } = parts ?? {};
  const upToThere = shrunk ? system + tools + shrunk : input / 2;
  const fromCache = Math.max(cached + left * Math.min(1, cached / upToThere), (input + left) * hadCache);
  const fresh = input + left - fromCache;
  return { sent: { input, cached, written, output }, full: { input: input + left, cached: fromCache, written: written && fresh * written / (input - cached), output } };
}

/**
 * What a request cost, and what it would have cost with the saved tokens in it. Null when there is no price. Plans and own
 * hardware charge nothing per token, so what is given there is not a cost but a worth: the public price of the same model, or
 * of the one named in `as`.
 */
export function priceRequest({ baseUrl, model, plan = false, as = null, prices = BUNDLED, ...request }) {
  if (!baseUrl || !model || !request.usage?.input) return null;
  const paidFor = billing(baseUrl, plan) === 'list';
  const found = prices.find(baseUrl, model, paidFor ? {} : { as, loosely: true });
  if (!found) return null;
  const { tiers, source, id } = found;
  const { sent, full } = tokensOf(request);
  const rates = at(tiers, sent.input);
  const [now, inFull] = [sum(rates, sent), sum(at(tiers, full.input), full)];
  if (!paidFor) return { source, as: id, worth: now, worthFull: inFull };
  return { source, paid: now, full: inFull, reply: sent.output * rates[3] / 1e6, cacheCut: sum(rates, { ...sent, cached: 0, written: 0 }) - now };
}

/** What many requests to one model cost together, in dollars, or null where nothing is paid per token or no price is known. */
export function costOf({ baseUrl, model, plan = false, prices = BUNDLED, requests, sent }) {
  const found = baseUrl && billing(baseUrl, plan) === 'list' ? prices.find(baseUrl, model) : null;
  return found ? sum(at(found.tiers, sent.input / requests), sent) : null;
}

/** The same worth for many requests to one model together. Null where every token is paid for, or without a price. */
export function worthOf({ baseUrl, model, plan = false, as = null, prices = BUNDLED, requests, sent, full }) {
  const found = baseUrl && billing(baseUrl, plan) !== 'list' ? prices.find(baseUrl, model, { as, loosely: true }) : null;
  if (!found) return null;
  // Long requests can have a price of their own. Which one counts here goes by the average length.
  const [worth, worthFull] = [sent, full].map(tokens => sum(at(found.tiers, tokens.input / requests), tokens));
  return { worth, worthFull };
}
