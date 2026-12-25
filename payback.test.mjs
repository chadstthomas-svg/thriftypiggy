import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createCompactor } from './compactor.mjs';
import { paysOff } from './payback.mjs';
import { createGatewayServer, loadConfig } from './server.mjs';
import { ARCHIVE_HEADER, formatFor } from './shim.mjs';

const ASTRA = { read: 0.4, write: 10, long: 272000 };
const quiet = { info() {}, warn() {}, error() {} };
const notes = async () => Response.json({ results: { success: true, compressed_prompt: 'DIGEST' } });

test('the chat that made a loss: too early after 11 requests, worth it once it has gone on', () => {
  const then = { price: ASTRA, known: 20000, gone: 65000, tail: 28000 };
  assert.equal(paysOff({ ...then, asked: 11 }), false);
  assert.equal(paysOff({ ...then, asked: 60 }), true);
  // The more there is to leave out, the sooner.
  assert.equal(paysOff({ ...then, gone: 200000, asked: 40 }), true);
});

test('it never waits where nothing is paid per token, where the cache saves nothing, or close to the higher price', () => {
  const early = { asked: 1, known: 20000, gone: 65000, tail: 28000 };
  assert.equal(paysOff({ ...early, price: null }), true);
  assert.equal(paysOff({ ...early, price: { read: 1, write: 1, long: null } }), true);
  assert.equal(paysOff({ ...early, price: ASTRA }), false);
  assert.equal(paysOff({ ...early, price: ASTRA, gone: 200000 }), true);
});

/** A chat of so many requests, of which every result has about so many tokens. */
const chat = (requests, tokens) => [{ role: 'user', content: 'Look at everything' }, ...Array.from({ length: requests }, (_, at) => [
  { role: 'assistant', content: null, tool_calls: [{ id: `c${at}`, type: 'function', function: { name: 'Read', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: `c${at}`, content: `RESULT_${at} ${'word '.repeat(Math.round(tokens * 0.8))}` }
]).flat()];

async function shrinks(messages, plan) {
  const compactor = createCompactor(loadConfig({ SCALEDOWN_API_KEY: 'k', SCALEDOWN_MIN_ARCHIVE_TOKENS: '2000' }), notes, quiet, { compactions: 0, failures: 0, record() {} });
  const send = () => compactor.apply({ model: 'm', messages }, formatFor('/chat/completions'), 'openai', { start: 20000, keep: 4000, most: Infinity, ...plan });
  const { early } = await send();
  await compactor.idle();
  return { early, compacted: (await send()).compacted };
}

test('a chat that filled up quickly waits, one of the same length with many requests does not', async () => {
  assert.deepEqual(await shrinks(chat(8, 4000), { price: ASTRA }), { early: true, compacted: false });
  assert.deepEqual(await shrinks(chat(120, 260), { price: ASTRA }), { early: false, compacted: true });
  assert.deepEqual(await shrinks(chat(8, 4000), {}), { early: false, compacted: true }, 'without a price');
  assert.deepEqual(await shrinks(chat(8, 4000), { price: ASTRA, most: 25000 }), { early: false, compacted: true }, 'too long for its model');
});

test('the gateway knows the price of a model that is paid for, and takes a start point set by hand at its word', async t => {
  const bodies = [];
  const provider = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 30000, completion_tokens: 5 } }));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => provider.close());
  // This PC under an address that does not look like one of the user's own machines, so its requests count as paid for.
  const base = `http://[::ffff:127.0.0.1]:${provider.address().port}/v1`;
  const config = { ...loadConfig({ SCALEDOWN_API_KEY: 'k', SCALEDOWN_TRIGGER_TOKENS: '20000', SCALEDOWN_PRESERVE_TOKENS: '4000', SCALEDOWN_MIN_ARCHIVE_TOKENS: '2000' }) };
  const gateway = createGatewayServer(config, notes, quiet, () => base);
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => gateway.close());
  const send = async model => {
    const response = await fetch(`http://127.0.0.1:${gateway.address().port}/r/openai/chat/completions`, { method: 'POST', body: JSON.stringify({ model, messages: chat(8, 4000) }) });
    assert.equal(response.status, 200);
    await response.text();
    await gateway.compactor.idle();
  };
  const last = () => gateway.metrics.events().filter(event => event.kind === 'request').at(-1);

  await send('gpt-6.3-astra');
  assert.equal(last().early, true);
  await send('gpt-6.3-astra');
  assert.ok(!bodies.at(-1).includes(ARCHIVE_HEADER.slice(0, 40)), 'still in full');

  config.modelStarts = { 'openai|gpt-6.3-astra': 20000 };
  await send('gpt-6.3-astra');
  assert.equal(last().early, undefined);
  await send('gpt-6.3-astra');
  assert.ok(bodies.at(-1).includes(ARCHIVE_HEADER.slice(0, 40)), 'shrunk');
});
