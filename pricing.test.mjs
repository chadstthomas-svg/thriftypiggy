import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMetrics } from './metrics.mjs';
import { PRICES } from './prices.mjs';
import { createPriceList } from './price-list.mjs';
import { billing, planKey, priceRequest, tokensOf, worthOf } from './pricing.mjs';

const OPENAI = 'https://api.openai.com/v1';
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
const [short, long] = PRICES['openai/gpt-6-luna'];

test('a request is priced by fresh, cached, written and reply tokens', () => {
  const cost = priceRequest({ baseUrl: OPENAI, model: 'gpt-6-luna', usage: { input: 100000, cached: 60000, written: 10000, output: 2000 } });
  near(cost.paid, (30000 * short[0] + 60000 * short[1] + 10000 * short[2] + 2000 * short[3]) / 1e6);
  near(cost.full, cost.paid);
  near(cost.reply, 2000 * short[3] / 1e6);
});

test('the cost without shrinking uses the higher price for very long requests', () => {
  const cost = priceRequest({ baseUrl: OPENAI, model: 'gpt-6-luna', usage: { input: 100000, cached: 50000, output: 0 }, before: 500000, after: 100000 });
  near(cost.paid, (50000 * short[0] + 50000 * short[1]) / 1e6);
  near(cost.full, (250000 * long[0] + 250000 * long[1]) / 1e6);
});

test('right after a shrink, the chat in full would still have come from the cache', () => {
  const request = { baseUrl: OPENAI, model: 'gpt-6-luna', usage: { input: 60000, cached: 0, written: 60000, output: 1000 }, before: 160000, after: 60000 };
  const cost = priceRequest({ ...request, hadCache: 0.9 });
  near(cost.paid, priceRequest(request).paid);
  near(cost.full, (144000 * short[1] + 16000 * short[2] + 1000 * short[3]) / 1e6);
  assert.ok(cost.full < cost.paid, 'so that one request cost more than it would have');
});

test('a request to own hardware or a plan costs nothing, and unknown models have no price', () => {
  const usage = { input: 1000, cached: 0, output: 10 };
  for (const url of ['http://100.64.1.2:8088/v1', 'http://192.168.1.5/v1', 'http://127.0.0.1:1234/v1', 'http://[::1]:80', 'http://workstation:8080/v1', 'http://studio.tail1.ts.net/v1']) assert.equal(billing(url), 'own', url);
  for (const url of ['https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', 'https://api.z.ai/api/coding/paas/v4', 'https://chatgpt.com/backend-api/codex']) assert.equal(billing(url), 'plan', url);
  for (const url of [OPENAI, 'https://api.minimax.io/anthropic', 'https://100.128.0.1/v1', 'https://dashscope-intl.aliyuncs.com/v1']) assert.equal(billing(url), 'list', url);
  for (const url of ['http://192.168.1.5/v1', 'https://api.z.ai/api/coding/paas/v4']) assert.equal('paid' in priceRequest({ baseUrl: url, model: 'gpt-6-luna', usage }), false, url);
  assert.equal(priceRequest({ baseUrl: OPENAI, model: 'made-up', usage }), null);
  assert.equal(priceRequest({ baseUrl: null, model: 'gpt-6-luna', usage }), null);
  assert.ok(priceRequest({ baseUrl: 'https://reseller.example/v1', model: 'openai/GPT-6-Luna', usage }).paid > 0);
});

test('what own hardware and plans save is worth the public price of the same model, or of one the user picks', () => {
  const [[fresh, read, , reply]] = PRICES['alibaba/qwen4-35b-a3b'];
  const request = { baseUrl: 'http://192.168.1.5/v1', usage: { input: 1000, cached: 800, output: 50 }, before: 3000, after: 1000 };
  // However the model is spelled at home.
  for (const model of ['Qwen4-35-A3B', 'qwen4-35b-a3b', 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL', 'Qwen4-35B-A3B-Instruct-FP8']) {
    const found = priceRequest({ ...request, model });
    assert.equal(found?.as, 'alibaba/qwen4-35b-a3b', model);
    near(found.worth, (200 * fresh + 800 * read + 50 * reply) / 1e6);
    near(found.worthFull, (600 * fresh + 2400 * read + 50 * reply) / 1e6);
  }
  assert.equal(priceRequest({ ...request, model: 'my-own-model' }), null, 'no guessing');
  assert.equal(priceRequest({ ...request, model: 'Qwen4-35-A3B', baseUrl: 'https://reseller.example/v1' }), null, 'a price that is paid needs the exact name');
  const picked = priceRequest({ ...request, model: 'my-own-model', as: 'openai/gpt-6-luna' });
  assert.equal(picked.as, 'openai/gpt-6-luna');
  near(picked.worth, (200 * short[0] + 800 * short[1] + 50 * short[3]) / 1e6);
  // Many requests at once come to the same.
  const { sent, full } = tokensOf(request);
  const many = worthOf({ baseUrl: request.baseUrl, model: 'Qwen4-35-A3B', requests: 1, sent, full });
  near(many.worth, priceRequest({ ...request, model: 'Qwen4-35-A3B' }).worth);
  near(many.worthFull, priceRequest({ ...request, model: 'Qwen4-35-A3B' }).worthFull);
  assert.equal(worthOf({ baseUrl: OPENAI, model: 'gpt-6-luna', requests: 1, sent, full }), null, 'there it is a real cost');
});

test('the worth of plans and own hardware is kept apart from money paid, for older usage too, and follows the price picked', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sd-worth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'metrics.json');
  const addresses = { openai: OPENAI, mac: 'http://192.168.1.5/v1', two: 'http://192.168.1.6/v1' };
  const picked = {};
  let time = Date.UTC(2026, 11, 24, 12, 1);
  const open = () => createMetrics({ path, logger: { warn() {} }, now: () => time,
    price: (provider, event) => priceRequest({ ...event, baseUrl: addresses[provider], as: picked[event.model] }),
    worth: (provider, model, tokens) => worthOf({ ...tokens, baseUrl: addresses[provider], model, as: picked[model] }) });
  const ask = (metrics, provider, model) => metrics.request({ provider, model, status: 200, ms: 5, before: 3000, after: 1000, compacted: true, usage: { input: 1000, cached: 800, output: 50 } });
  const metrics = open();
  ask(metrics, 'openai', 'gpt-6-luna');
  ask(metrics, 'mac', 'Qwen4-35-A3B');
  ask(metrics, 'mac', 'Qwen4-35-A3B');
  ask(metrics, 'two', 'secret');
  const one = priceRequest({ baseUrl: addresses.mac, model: 'Qwen4-35-A3B', usage: { input: 1000, cached: 800, output: 50 }, before: 3000, after: 1000 });
  const check = (from, times) => {
    const { totals, providers } = from.overview('24h');
    assert.deepEqual([totals.priced, providers.mac.priced, providers.mac.paid, providers.mac.valued, providers.openai.valued], [1, 0, 0, times, 0]);
    near(providers.mac.worthSaved, times * (one.worthFull - one.worth));
    near(totals.worth, providers.mac.worth + providers.two.worth);
    near(totals.paid, providers.openai.paid);
  };
  check(metrics, 2);
  assert.equal(metrics.overview('24h').providers.two.valued, 0, 'no public price, so tokens only');
  assert.equal(metrics.activity().find(event => event.provider === 'mac').cost.worth, one.worth);
  metrics.flush();

  // An older version kept no tokens by model. The log has the last request; the rest of the hour is clear from the only model.
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  delete saved.counting;
  for (const bucket of Object.values(saved.buckets)) delete bucket.models;
  saved.events.splice(1, 1);
  writeFileSync(path, JSON.stringify(saved));
  const later = open();
  ask(later, 'mac', 'Qwen4-35-A3B'); // before the price list is in
  later.priceHistory(provider => ({ mac: ['Qwen4-35-A3B'], two: ['secret', 'other'] })[provider] ?? []);
  check(later, 3);
  picked.secret = 'openai/gpt-6-luna';
  const { two } = later.overview('24h').providers;
  assert.equal(two.valued, 1, 'a price picked later counts for what was used before');
  assert.ok(two.worthSaved > 0);
});

test('MiniMax serves a plan and pay by use at one address, so the beginning of the key decides', () => {
  const [plan, use] = ['sk-cp-test', 'sk-api-test'];
  assert.deepEqual([{ 'x-api-key': plan }, { authorization: `Bearer ${plan}` }, { 'x-api-key': use }, { authorization: 'Bearer sk-proj-test' }, {}].map(planKey), [true, true, false, null, null]);
  const url = 'https://api.minimax.io/anthropic';
  assert.deepEqual([billing(url), billing(url, true), billing('http://192.168.1.5/v1', true)], ['list', 'plan', 'own']);
  const request = { baseUrl: url, model: 'MiniMax-M3.1-Flash', usage: { input: 1000, cached: 0, output: 10 }, before: 3000, after: 1000 };
  const [paid, covered] = [priceRequest(request), priceRequest({ ...request, plan: true })];
  assert.deepEqual([covered.worth, covered.worthFull, covered.paid], [paid.paid, paid.full, undefined]);
});

test('what was counted as money before a plan was known is shown as worth', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sd-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'metrics.json');
  let plan = false;
  const open = () => createMetrics({ path, logger: { warn() {} }, free: () => plan, price: () => (plan ? { source: 'x', worth: 2, worthFull: 6 } : { source: 'x', paid: 1, full: 3, reply: 0, cacheCut: 0 }), worth: () => (plan ? { worth: 2, worthFull: 6 } : null) });
  const figures = metrics => { const { totals: { priced, moneySaved, valued, worthSaved } } = metrics.overview('24h'); return [priced, moneySaved, valued, worthSaved]; };
  const metrics = open();
  metrics.request({ provider: 'minimax', model: 'MiniMax-M4', status: 200, ms: 5, before: 300, after: 100, compacted: true, usage: { input: 100, cached: 0, output: 5 } });
  assert.deepEqual(figures(metrics), [1, 2, 0, 0]);
  plan = true;
  assert.deepEqual(figures(metrics), [0, 0, 1, 4], 'at the price of today');
  metrics.flush();
  // An hour of an older version, which did not keep its tokens by model.
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  for (const bucket of Object.values(saved.buckets)) delete bucket.models;
  writeFileSync(path, JSON.stringify(saved));
  assert.deepEqual(figures(open()), [0, 0, 1, 2], 'at the price of back then');
});

test('history from before costs were kept is priced once, and later requests are added', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sd-price-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'metrics.json');
  const quiet = { warn() {} };
  const request = { provider: 'openai', model: 'gpt-6-luna', status: 200, ms: 5, before: 300, after: 100, compacted: true, usage: { input: 100, cached: 0, output: 5 } };
  const old = createMetrics({ path, logger: quiet });
  old.request(request);
  old.flush();
  // Version 1.1 did not have these fields at all.
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  for (const counts of [saved.totals, ...Object.values(saved.buckets)]) for (const field of ['priced', 'paid', 'full', 'reply', 'cacheCut']) delete counts[field];
  writeFileSync(path, JSON.stringify(saved));
  const price = () => ({ source: 'OpenRouter', paid: 1, full: 3, reply: 0.25, cacheCut: 0.5 });
  for (const expected of [1, 2, 3]) {
    const metrics = createMetrics({ path, logger: quiet, price });
    metrics.priceHistory();
    metrics.priceHistory();
    const view = metrics.overview('7d');
    assert.deepEqual([view.totals.priced, view.totals.paid, view.totals.moneySaved, view.lifetime.paid], [expected, expected, 2 * expected, expected]);
    assert.equal(view.series.at(-1).moneySaved, 2 * expected);
    assert.deepEqual([view.providers.openai.trend.length, view.providers.openai.trend.at(-1).saved], [7, 200 * expected]);
    assert.equal(metrics.activity()[0].cost.paid, 1);
    metrics.request(request);
    metrics.flush();
  }
});

test('the first request after a shrink is held against the cache from before it, also in the history of older versions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sd-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'metrics.json');
  let time = Date.UTC(2026, 11, 24, 12, 1);
  const open = () => createMetrics({ path, logger: { warn() {} }, now: () => time, price: (_provider, { hadCache = 0 }) => ({ source: 'OpenRouter', paid: 1, full: 3 - hadCache, reply: 0, cacheCut: 0 }) });
  const metrics = open();
  const ask = (minutes, before, after, cached, shrunk) => {
    time += minutes * 60000;
    metrics.request({ provider: 'openai', model: 'gpt-6-luna', status: 200, ms: 5, before, after, compacted: after < before, usage: { input: 1000, cached, output: 5 }, parts: { shrunk } });
  };
  ask(1, 1000, 1000, 900, 0);
  ask(1, 1020, 400, 0, 80); // just shrunk
  ask(1, 1040, 420, 950, 80); // the same shrunk part again
  ask(1, 3000, 500, 0, 90); // another chat
  ask(20, 1060, 300, 0, 95); // shrunk again, but by now the provider had forgotten the chat anyway
  const check = (view, events) => {
    assert.deepEqual(events.toReversed().map(event => event.hadCache), [undefined, 0.9, undefined, undefined, undefined]);
    near(view.totals.full, 5 * 3 - 0.9);
    near(view.lifetime.full, 5 * 3 - 0.9);
  };
  check(metrics.overview('24h'), metrics.activity());
  metrics.flush();

  const saved = JSON.parse(readFileSync(path, 'utf8'));
  delete saved.recounted;
  saved.costed = true;
  assert.equal(saved.counting, undefined);
  for (const event of saved.events) delete event.hadCache;
  for (const counts of [saved.totals, ...Object.values(saved.buckets)]) counts.full = 3 * counts.priced;
  writeFileSync(path, JSON.stringify(saved));
  for (let start = 0; start < 2; start += 1) {
    const later = open();
    later.priceHistory();
    check(later.overview('24h'), later.activity());
    assert.equal(later.overview('24h').recounted, saved.since, 'all of it was still in the event log');
  }
});

const openRouter = { data: [
  { id: 'openai/gpt-6-luna', pricing: { prompt: '0.0000003', completion: '0.000002', input_cache_read: '0.00000003', overrides: [{ min_prompt_tokens: 272000, prompt: '0.0000006', completion: '0.000003' }] } },
  { id: 'openai/gpt-6-luna:batch', pricing: { prompt: '0.0000001', completion: '0.000001', input_cache_read: '0.00000001' } },
  { id: 'anthropic/claude-haiku-5.5', pricing: { prompt: '0.0000001', completion: '0.0000005', input_cache_read: '0.00000001', input_cache_write: '0.000000125' } },
  { id: 'minimax/minimax-m3', pricing: { prompt: '0.0000009', completion: '0.0000009' } },
  { id: 'nvidia/nemotron-9', name: 'NVIDIA: Nemotron 9', pricing: { prompt: '0.0000001', completion: '0.0000004', input_cache_read: '0.00000002' } }
] };
const modelsDev = { openai: { models: { 'gpt-only-here': { cost: { input: 7, output: 9, cache_read: 1 } }, 'gpt-6-luna': { cost: { input: 0.4, output: 3, cache_read: 0.04 } } } } };

test('OpenRouter also says which models cannot see', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sd-list-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = (id, ...input_modalities) => ({ id, pricing: { prompt: '0.000001', completion: '0.000002', input_cache_read: '0.0000001' }, context_length: 1000, architecture: { input_modalities } });
  const prices = createPriceList({ path: join(dir, 'prices.json'), logger: { warn() {} }, fetchImpl: async () => Response.json({ data: [entry('openai/gpt-7', 'text', 'image'), entry('openai/gpt-7-text', 'text'), entry('openai/gpt-7-pages', 'text', 'file')] }) });
  await prices.check();
  assert.deepEqual(prices.takes(OPENAI, 'gpt-7'), { pictures: true, files: null });
  assert.deepEqual(prices.takes(OPENAI, 'gpt-7-text'), { pictures: false, files: false });
  assert.deepEqual(prices.takes(OPENAI, 'gpt-7-pages'), { pictures: false, files: null });
  assert.deepEqual(prices.takes(OPENAI, 'unheard-of'), { pictures: null, files: null });
});

test('a price that changed is put right as far back as whole hours are in the log, and once', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sd-recount-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'metrics.json');
  let time = Date.UTC(2026, 11, 24, 10, 30);
  let paid = 1;
  const open = () => createMetrics({ path, logger: { warn() {} }, now: () => time, price: () => ({ source: 'OpenRouter', paid, full: 2 * paid, reply: 0, cacheCut: 0 }) });
  const metrics = open();
  // 600 requests over three hours: the log starts in the middle of the first one.
  for (let hour = 0; hour < 3; hour += 1, time += 3600000) for (let count = 0; count < 200; count += 1) metrics.request({ provider: 'openai', model: 'gpt-6-luna', status: 200, ms: 5, before: 10, after: 10, usage: { input: 10, cached: 0, output: 1 } });
  time -= 3600000;
  metrics.flush();
  paid = 2;
  for (let start = 0; start < 2; start += 1) {
    const later = open();
    later.priceHistory();
    const view = later.overview('24h');
    assert.deepEqual([view.totals.priced, view.totals.paid, view.lifetime.paid], [600, 200 + 2 * 400, 1000], 'the first hour stays as it was');
  }
});

test('prices come from the maker itself, then from OpenRouter, then from models.dev or its bundled copy', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sd-list-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked = [];
  let down = [];
  let time = Date.UTC(2026, 11, 24);
  const fetchImpl = async url => {
    asked.push(new URL(url).host);
    if (down.includes(asked.at(-1))) throw new Error('offline');
    return Response.json(url.includes('openrouter') ? openRouter : modelsDev);
  };
  const list = (path = join(dir, 'prices.json')) => createPriceList({ path, fetchImpl, now: () => time, logger: { warn() {} } });

  const first = list();
  await first.check();
  assert.deepEqual(asked, ['openrouter.ai'], 'models.dev is left alone until it is needed');
  const RESELLER = 'https://reseller.example/v1';
  assert.deepEqual(first.find(RESELLER, 'openai/gpt-6-luna'), { source: 'OpenRouter', tiers: [[0.3, 0.03, 0.3, 2], [0.6, 0.03, 0.6, 3, 272000]], id: 'openai/gpt-6-luna', name: 'openai/gpt-6-luna' });
  assert.equal(first.find(RESELLER, 'claude-haiku-5-5-20261007').source, 'OpenRouter');
  assert.equal(first.find(RESELLER, 'MiniMax-M3').source, 'models.dev', 'a price without a cache rate is not good enough');
  assert.deepEqual(first.find(RESELLER, 'nemotron-9'), { source: 'OpenRouter', tiers: [[0.1, 0.02, 0.1, 0.4]], id: 'nvidia/nemotron-9', name: 'NVIDIA: Nemotron 9' }, 'every maker counts');
  assert.deepEqual(first.find(OPENAI, 'gpt-6-luna').tiers, [short, long], 'straight at the maker, its own price is the one that is paid');
  assert.equal(first.find(OPENAI, 'gpt-only-here'), null);
  await first.check();
  assert.deepEqual(asked, ['openrouter.ai', 'models.dev']);
  assert.equal(first.find(OPENAI, 'gpt-only-here').tiers[0][0], 7);
  assert.equal(first.find(OPENAI, 'gpt-6-luna').tiers[0][0], 0.4, 'a newer list counts at once');
  const all = first.all();
  assert.deepEqual(all.find(({ id }) => id === 'nvidia/nemotron-9'), { id: 'nvidia/nemotron-9', name: 'NVIDIA: Nemotron 9', input: 0.1, reply: 0.4 });
  assert.equal(new Set(all.map(({ id }) => id)).size, all.length, 'each model once');

  await list().check();
  assert.equal(asked.length, 2, 'a list from today is kept across restarts');
  time += 2 * 86400000;
  down = ['openrouter.ai', 'models.dev'];
  const offline = list();
  await offline.check();
  await offline.check();
  assert.equal(asked.length, 4, 'a list that cannot be reached is not asked again at once');
  assert.equal(offline.find(RESELLER, 'gpt-6-luna').source, 'OpenRouter', 'the last list still counts');

  const fresh = list(join(dir, 'none.json'));
  await fresh.check();
  assert.deepEqual(fresh.find(OPENAI, 'gpt-6-luna'), { source: 'models.dev', tiers: [short, long], id: 'openai/gpt-6-luna', name: 'openai/gpt-6-luna' });
});
