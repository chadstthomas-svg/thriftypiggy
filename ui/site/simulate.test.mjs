import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCompactor } from '../../compactor.mjs';
import { createLimits } from '../../limits.mjs';
import { PRICES } from '../../prices.mjs';
import { priceRequest } from '../../pricing.mjs';
import { loadConfig } from '../../server.mjs';
import { formatFor } from '../../shim.mjs';
import { MODELS } from './models.mjs';
import { chat, planFor, simulate } from './simulate.mjs';

let seed = 7;
const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
const words = Array.from({ length: 400 }, () => Array.from({ length: 3 + random() * 8 | 0 }, () => 'abcdefghijklmnopqrstuvwxyz'[random() * 26 | 0]).join(''));
const text = tokens => { let out = ''; while (out.length < tokens * 4) out += words[random() * 400 | 0] + (random() < 0.1 ? '\n' : ' '); return out.slice(0, tokens * 4); };
const answer = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
/** Stands in for ScaleDown: removes half, or writes a summary of the usual length. */
const scaledown = async (url, { body }) => {
  const { context, messages } = JSON.parse(body);
  if (context) return answer({ results: { success: true, compressed_prompt: context.split('\n').filter((_, i) => i % 2).join('\n') } });
  return answer({ choices: [{ message: { content: JSON.stringify({ summary: messages[1].content.slice(0, Math.min(16000, messages[1].content.length / 3)), finish_reason: 'stop' }) } }] });
};

/** The share of tokens the gateway's own code saves on a made-up coding chat. */
async function real({ requests, added, fixed, start, keep }) {
  const config = loadConfig({ SCALEDOWN_API_KEY: 'x', SCALEDOWN_TRIGGER_TOKENS: String(start), SCALEDOWN_PRESERVE_TOKENS: String(keep) });
  const compactor = createCompactor(config, scaledown, { info() {}, warn() {}, error() {} }, { compactions: 0, failures: 0, record() {} });
  const messages = [{ role: 'system', content: text(fixed) }, { role: 'user', content: 'Fix the failing test please.' }];
  let [full, sent, waited] = [0, 0, 0];
  for (let i = 1; i <= requests; i += 1) {
    if (i > 1) messages.push({ role: 'assistant', content: text(added * 0.1), tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'read', arguments: `{"path":"src/file${i}.ts"}` } }] }, { role: 'tool', tool_call_id: `c${i}`, content: text(added * 0.9 - 30) });
    const result = await compactor.apply({ model: 'm', messages: [...messages] }, formatFor('/chat/completions'), 'p', { start, keep, most: Infinity });
    full += result.before;
    sent += result.after;
    // A shrink takes about as long as two more requests.
    if (compactor.active() && ++waited > 2) { await compactor.idle(); waited = 0; }
  }
  return 1 - sent / full;
}

for (const shape of [
  { start: 100000, keep: 20000, added: 2000, fixed: 20000, requests: 120 },
  { start: 100000, keep: 20000, added: 4000, fixed: 15000, requests: 200 },
  { start: 60000, keep: 20000, added: 2000, fixed: 15000, requests: 100 },
  { start: 150000, keep: 40000, added: 2000, fixed: 20000, requests: 200 }
]) {
  test(`the page saves what the app saves: from ${shape.start / 1000}K, ${shape.requests} requests of ${shape.added}`, async () => {
    const { steps } = chat(shape);
    const page = 1 - steps.reduce((sum, step) => sum + step.sent, 0) / steps.reduce((sum, step) => sum + step.full, 0);
    const app = await real(shape);
    assert.ok(Math.abs(page - app) < 0.025, `page ${(page * 100).toFixed(1)}%, app ${(app * 100).toFixed(1)}%`);
  });
}

test('it starts where the app starts, also where the user moves the start', () => {
  const config = loadConfig({});
  const limits = createLimits({ config });
  for (const chosen of [undefined, 40000, 80000, 100000, 200000]) {
    config.modelStarts = chosen ? { 'p|m': chosen } : {};
    const { start, keep } = limits.plan('p', 'm');
    assert.deepEqual([planFor(chosen).start, planFor(chosen).keep], [start, keep], `${chosen}`);
  }
});

test('every model on the page has a price, and prices are worked out like in the app', () => {
  const tiers = PRICES['openai/gpt-6-2-sol'];
  for (const { id } of MODELS) assert.ok(PRICES[id]?.[0].every(Number.isFinite), id);
  const chat = { tiers, start: 1e9, requests: 180, added: 2000, fixed: 20000, reply: 500, hit: 0.9 };
  const { steps } = simulate(chat);
  for (const i of [50, 179]) { // below and above the size from which it costs more
    const input = steps[i].full;
    const cached = steps[i - 1].full * chat.hit;
    const { paid } = priceRequest({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol', usage: { input, cached, written: input - cached, output: chat.reply } });
    assert.ok(Math.abs(paid - steps[i].costFull) < 1e-9, `${paid} and ${steps[i].costFull}`);
  }
});

test('a short chat is left alone, so nothing is saved and nothing is promised', () => {
  for (const { id } of MODELS) {
    const result = simulate({ tiers: PRICES[id], requests: 20, added: 2000, fixed: 15000, reply: 500, hit: 0.95 });
    assert.equal(result.shrinks, 0, id);
    assert.equal(result.paid, result.paidFull, id);
  }
});
