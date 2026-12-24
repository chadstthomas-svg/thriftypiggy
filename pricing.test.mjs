import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMetrics } from './metrics.mjs';
import { PRICES } from './prices.mjs';
import { createPriceList } from './price-list.mjs';
import { billing, priceRequest } from './pricing.mjs';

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

test('own hardware, plans and unknown models have no price', () => {
  const usage = { input: 1000, cached: 0, output: 10 };
  for (const url of ['http://100.64.1.2:8088/v1', 'http://192.168.1.5/v1', 'http://127.0.0.1:1234/v1', 'http://[::1]:80', 'http://workstation:8080/v1', 'http://studio.tail1.ts.net/v1']) assert.equal(billing(url), 'own', url);
  for (const url of ['https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', 'https://api.z.ai/api/coding/paas/v4', 'https://chatgpt.com/backend-api/codex']) assert.equal(billing(url), 'plan', url);
  for (const url of [OPENAI, 'https://api.minimax.io/anthropic', 'https://100.128.0.1/v1', 'https://dashscope-intl.aliyuncs.com/v1']) assert.equal(billing(url), 'list', url);
  assert.equal(priceRequest({ baseUrl: 'http://192.168.1.5/v1', model: 'gpt-6-luna', usage }), null);
  assert.equal(priceRequest({ baseUrl: OPENAI, model: 'made-up', usage }), null);
  assert.equal(priceRequest({ baseUrl: null, model: 'gpt-6-luna', usage }), null);
  assert.ok(priceRequest({ baseUrl: 'https://reseller.example/v1', model: 'openai/GPT-6-Luna', usage }).paid > 0);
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

const openRouter = { data: [
  { id: 'openai/gpt-6-luna', pricing: { prompt: '0.0000003', completion: '0.000002', input_cache_read: '0.00000003', overrides: [{ min_prompt_tokens: 272000, prompt: '0.0000006', completion: '0.000003' }] } },
  { id: 'openai/gpt-6-luna:batch', pricing: { prompt: '0.0000001', completion: '0.000001', input_cache_read: '0.00000001' } },
  { id: 'anthropic/claude-haiku-5.5', pricing: { prompt: '0.0000001', completion: '0.0000005', input_cache_read: '0.00000001', input_cache_write: '0.000000125' } },
  { id: 'minimax/minimax-m3', pricing: { prompt: '0.0000009', completion: '0.0000009' } }
] };
const modelsDev = { openai: { models: { 'gpt-only-here': { cost: { input: 7, output: 9, cache_read: 1 } } } } };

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

test('prices come from OpenRouter first, then models.dev, then the bundled copy', async t => {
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
  assert.deepEqual(first.find(OPENAI, 'gpt-6-luna'), { source: 'OpenRouter', tiers: [[0.3, 0.03, 0.3, 2], [0.6, 0.03, 0.6, 3, 272000]] });
  assert.equal(first.find('https://api.anthropic.com', 'claude-haiku-5-5-20261007').source, 'OpenRouter');
  assert.equal(first.find('https://api.minimax.io/v1', 'MiniMax-M3').source, 'models.dev', 'a price without a cache rate is not good enough');
  assert.equal(first.find(OPENAI, 'gpt-only-here'), null);
  await first.check();
  assert.deepEqual(asked, ['openrouter.ai', 'models.dev']);
  assert.equal(first.find(OPENAI, 'gpt-only-here').tiers[0][0], 7);

  await list().check();
  assert.equal(asked.length, 2, 'a list from today is kept across restarts');
  time += 2 * 86400000;
  down = ['openrouter.ai', 'models.dev'];
  const offline = list();
  await offline.check();
  await offline.check();
  assert.equal(asked.length, 4, 'a list that cannot be reached is not asked again at once');
  assert.equal(offline.find(OPENAI, 'gpt-6-luna').source, 'OpenRouter', 'the last list still counts');

  const fresh = list(join(dir, 'none.json'));
  await fresh.check();
  assert.deepEqual(fresh.find(OPENAI, 'gpt-6-luna'), { source: 'models.dev', tiers: [short, long] });
});
