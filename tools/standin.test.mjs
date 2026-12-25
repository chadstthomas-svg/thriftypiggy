import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { compress, summarize, SUMMARY_INSTRUCTIONS } from '../scaledown.mjs';
import { loadConfig } from '../server.mjs';
import { chatModel, checked, createStandin, createWriter, openaiModel, scaledown, textIn, wanted } from './standin.mjs';

const LOG = `assistant: I set retryLimit to 4211.\n\ntool result: ${Array.from({ length: 200 }, (_, at) => `tool line ${at} says nothing new`).join('\n')}`;
const NOTES = 'Goal: look after the uploads. Files: store.mjs holds them.';
const config = { ...loadConfig({ SCALEDOWN_API_KEY: 'a-key' }), scaledownRetries: 0 };
const good = async () => ({ text: NOTES, whole: true });
const backup = answers => async (url, options) => { answers.push(new URL(url).pathname); return Response.json({ results: { success: true, compressed_prompt: 'from the backup' } }); };

test('the gateway gets notes in both of ScaleDown\'s forms', async () => {
  const asked = [];
  const writer = createWriter({ ask: async (instructions, text) => { asked.push([instructions, text]); return good(); } });
  assert.equal(await compress(LOG, config, writer), NOTES);
  assert.equal(await summarize(LOG, config, writer), NOTES);
  assert.deepEqual(asked, [[SUMMARY_INSTRUCTIONS, LOG], [SUMMARY_INSTRUCTIONS, LOG]]);
});

test('bad notes are asked for once more, and then the backup answers', async () => {
  const bad = [{ text: 'the same line again, and again, and again, and again\n'.repeat(30), whole: true }, { text: NOTES, whole: false }, { text: SUMMARY_INSTRUCTIONS, whole: true }, { text: '', whole: true }, { text: LOG + LOG, whole: true }];
  for (const answer of bad) {
    const again = [answer, { text: NOTES, whole: true }];
    assert.equal(await compress(LOG, config, createWriter({ ask: async () => again.shift() })), NOTES);
    const used = [];
    assert.equal(await compress(LOG, config, createWriter({ ask: async () => answer, backup: backup(used) })), 'from the backup');
    assert.deepEqual(used, ['/compress/raw/']);
  }
});

test('without a backup a failure is one the gateway knows how to handle', async () => {
  const broken = createWriter({ ask: async () => { throw new Error('asleep'); } });
  await assert.rejects(compress(LOG, config, broken), { status: 503 });
});

test('documents and tool calls never reach the writer', async () => {
  const used = [];
  let asked = 0;
  const ask = async () => { asked += 1; return good(); };
  assert.equal(await compress(LOG, config, createWriter({ ask, backup: backup(used) }), 'What does the contract say?'), 'from the backup');
  await assert.rejects(compress(LOG, config, createWriter({ ask }), 'What does the contract say?'), { status: 501 });
  assert.equal(wanted('http://x/v1/chat/completions', { model: 'toolcall-fast', messages: [] }), null);
  assert.equal(asked, 0);
});

test('pieces wait their turn, and the wait does not count as writing', async () => {
  let running = 0;
  let most = 0;
  const signals = [];
  const ask = async (_instructions, _text, signal) => {
    signals.push(signal);
    most = Math.max(most, running += 1);
    await new Promise(resolve => setTimeout(resolve, 60));
    running -= 1;
    return good();
  };
  const writer = createWriter({ ask, limitMs: 100 });
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => compress(LOG, config, writer))), [NOTES, NOTES, NOTES]);
  assert.equal(most, 1);
  assert.ok(signals.slice(1).every(signal => signal !== signals[0]));
});

test('after a long time without a pause the rest goes to the backup', async () => {
  let clock = 0;
  const used = [];
  const writer = createWriter({ ask: async () => { clock += 100; return good(); }, backup: backup(used), busyMs: 150, now: () => clock });
  const all = await Promise.all([1, 2, 3, 4].map(() => compress(LOG, config, writer)));
  assert.deepEqual(all, [NOTES, NOTES, 'from the backup', 'from the backup']);
  assert.equal(await compress(LOG, config, writer), NOTES, 'after a pause it writes again');
});

test('the check puts back what the notes lost, whoever wrote them', async () => {
  const way = checked(createWriter({ ask: good }));
  assert.match(await compress(LOG, config, way), /retryLimit to 4211/);
  assert.match(await summarize(LOG, config, way), /Names used there: retryLimit/);
  const plain = await checked(async () => Response.json({ results: { success: true, compressed_prompt: 'x' } }))('http://x/compress/raw/', { body: JSON.stringify({ context: LOG, prompt: 'A question' }) });
  assert.equal(await textIn(plain), 'x');
});

test('the service answers programs on this PC, and no website', async t => {
  const server = createStandin(createWriter({ ask: good })).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  assert.equal(await compress(LOG, { ...config, scaledownOrigin: `http://127.0.0.1:${port}` }, fetch), NOTES);
  const ask = headers => new Promise((resolve, reject) => http.request({ port, host: '127.0.0.1', path: '/compress/raw/', method: 'POST', headers }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject).end('{'));
  assert.equal(await ask({ origin: 'https://example.com' }), 403);
  assert.equal(await ask({ host: 'example.com' }), 403);
  assert.equal(await ask({}), 400);
});

test('the key that came with a call goes to ScaleDown, and nowhere else', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => { calls.push([String(url), options.headers['x-api-key'], options.headers.authorization]); return Response.json({ choices: [{ message: { content: NOTES }, finish_reason: 'stop' }], results: { success: true, compressed_prompt: 'x' } }); };
  await scaledown(fetchImpl)('http://127.0.0.1:9000/compress/raw/', { body: '{}', headers: { 'x-api-key': 'a-key' } });
  await chatModel({ baseUrl: 'http://mac/v1/', key: 'mac-key', model: 'q', fetchImpl })('i', 't');
  assert.deepEqual(calls, [['https://api.scaledown.ai/compress/raw/', 'a-key', undefined], ['http://mac/v1/chat/completions', undefined, 'Bearer mac-key']]);
});

test('thinking is taken off, and a reply that was cut off is not whole', async () => {
  const chat = (content, finish) => chatModel({ baseUrl: 'http://mac/v1', model: 'q', fetchImpl: async () => Response.json({ choices: [{ message: { content }, finish_reason: finish }] }) })('i', 't');
  assert.deepEqual(await chat('<think>hm</think>\nNotes', 'stop'), { text: 'Notes', whole: true, usage: undefined });
  assert.equal((await chat('Notes', 'length')).whole, false);
  let sent;
  const openai = openaiModel({ key: 'k', model: 'gpt-6-luna', fetchImpl: async (_url, { body }) => { sent = JSON.parse(body); return Response.json({ status: 'incomplete', output: [{ type: 'reasoning' }, { content: [{ type: 'output_text', text: 'Half' }] }] }); } });
  assert.deepEqual(await openai('i', 't'), { text: 'Half', whole: false, usage: undefined });
  assert.equal(sent.store, false);
  await assert.rejects(openaiModel({ key: 'k', model: 'x', fetchImpl: async () => Response.json({ error: { message: 'no such model' } }, { status: 404 }) })('i', 't'), /HTTP 404 no such model/);
});
