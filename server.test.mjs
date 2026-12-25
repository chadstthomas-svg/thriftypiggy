import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { wrap } from './attachments.mjs';
import { estimateTokens, standoutLines } from './compactor.mjs';
import { fakeReader, picture } from './reader/fake.mjs';
import { createGatewayServer, loadConfig } from './server.mjs';
import { ARCHIVE_HEADER } from './shim.mjs';

const SOURCE = readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');
const servers = [];
const logs = [];
const logger = { info: line => logs.push(line), warn: line => logs.push(line), error: line => logs.push(line) };

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const until = async done => { const end = Date.now() + 5000; while (!await done()) { assert.ok(Date.now() < end, `waited too long; last log lines:\n${logs.slice(-5).join('\n')}`); await new Promise(resolve => setTimeout(resolve, 20)); } };

const reply = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};

async function fixture({ upstreamHandler, scaledown, env = {}, options } = {}) {
  const upstream = [];
  const scale = [];
  const upstreamBase = await listen(http.createServer(async (req, res) => {
    const raw = await readBody(req);
    upstream.push({ url: req.url, headers: req.headers, raw, body: raw ? JSON.parse(raw) : null });
    if (upstreamHandler) return upstreamHandler(req, res, upstream.at(-1)?.body);
    reply(res, 200, { ok: true });
  }));
  const scaleBase = await listen(http.createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    scale.push({ url: req.url, headers: req.headers, body });
    if (scaledown) return scaledown(req, res, body, scale.length);
    if (req.url === '/compress/raw/') return reply(res, 200, { results: { success: true, compressed_prompt: `COMPRESSED_${scale.length}` } });
    if (body.model === 'summarize') return reply(res, 200, { choices: [{ message: { content: JSON.stringify({ summary: 'SUMMARY', finish_reason: 'stop' }) } }] });
    reply(res, 200, { choices: [{ message: { tool_calls: [{ id: 'call-sd', type: 'function', function: { name: 'echo', arguments: '{"text":"hi"}' } }] } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
  }));
  const config = loadConfig({
    OPENAI_UPSTREAM_BASE_URL: `${upstreamBase}/v1`,
    SCALEDOWN_API_BASE_URL: `${scaleBase}/v1`,
    SCALEDOWN_API_KEY: 'scale-secret',
    SCALEDOWN_TRIGGER_TOKENS: '3000',
    SCALEDOWN_PRESERVE_TOKENS: '600',
    SCALEDOWN_MIN_ARCHIVE_TOKENS: '500',
    SCALEDOWN_RETRY_DELAY_MS: '1',
    ...env
  });
  const routes = { minimax: `${upstreamBase}/anthropic`, qwen: `${upstreamBase}/compatible/v1` };
  const gateway = createGatewayServer(config, globalThis.fetch, logger, id => routes[id] ?? null, options);
  const base = await listen(gateway);
  const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer provider-secret', ...headers }, body: JSON.stringify(body) });
  return { base, post, upstream, scale, gateway, config };
}

const filler = label => `${label} ${'detail '.repeat(200)}`;

// The shapes below mirror what ZCode 4.2.1 really sends to each kind of provider.
const zcodeResponses = turns => {
  const input = [
    { role: 'system', content: 'SYSTEM_SENTINEL' },
    { role: 'user', content: [{ type: 'input_text', text: 'First request' }] }
  ];
  for (let i = 0; i < turns; i += 1) {
    input.push({ type: 'reasoning', id: `rs_${i}`, encrypted_content: 'opaque', summary: [] });
    input.push({ type: 'function_call', call_id: `a${i}`, name: 'Read', arguments: '{}' });
    input.push({ type: 'function_call', call_id: `b${i}`, name: 'Grep', arguments: '{}' });
    input.push({ type: 'function_call_output', call_id: `a${i}`, output: filler(`a${i}`) });
    input.push({ type: 'function_call_output', call_id: `b${i}`, output: filler(`b${i}`) });
    if (i === 1) input.push({ role: 'user', content: [{ type: 'input_text', text: 'Use port 4821 please' }] });
  }
  return { model: 'gpt-6-luna', input, store: false, tools: [], tool_choice: 'auto', reasoning: { effort: 'max' }, max_output_tokens: 128000 };
};

const zcodeChat = turns => {
  const messages = [{ role: 'system', content: 'SYSTEM_SENTINEL' }, { role: 'user', content: 'First request' }];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ role: 'assistant', content: null, reasoning_content: 'hm', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'Read', arguments: '{}' } }] });
    messages.push({ role: 'tool', tool_call_id: `c${i}`, content: filler(`c${i}`) });
  }
  return { model: 'qwen4-max', messages, max_completion_tokens: 128000 };
};

const zcodeAnthropic = turns => {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'First request' }] }];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 's' }, { type: 'tool_use', id: `t${i}`, name: 'Read', input: {} }] });
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: filler(`t${i}`), ...(i === turns - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }] });
  }
  return { model: 'MiniMax-M3', system: 'SYSTEM_SENTINEL', messages, max_tokens: 32000 };
};

function assertPaired(ids, results) {
  assert.deepEqual([...ids].sort(), [...results].sort());
}

after(() => Promise.all(servers.map(server => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); })));

test('regression: a new ZCode chat with a 128k output allowance is forwarded, not rejected', async () => {
  const f = await fixture();
  const body = zcodeResponses(0);
  const response = await f.post('/v1/responses', body);
  assert.equal(response.status, 200);
  assert.deepEqual(f.upstream[0].body, body);
  assert.equal(f.scale.length, 0);
});

const formats = [
  ['Responses', '/v1/responses', zcodeResponses, 'input', body => [body.input.filter(i => i.type === 'function_call').map(i => i.call_id), body.input.filter(i => i.type === 'function_call_output').map(i => i.call_id)]],
  ['Chat Completions', '/r/qwen/chat/completions', zcodeChat, 'messages', body => [body.messages.flatMap(m => m.tool_calls ?? []).map(c => c.id), body.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id)]],
  ['Anthropic Messages', '/r/minimax/v1/messages', zcodeAnthropic, 'messages', body => [body.messages.flatMap(m => m.content).filter(b => b.type === 'tool_use').map(b => b.id), body.messages.flatMap(m => m.content).filter(b => b.type === 'tool_result').map(b => b.tool_use_id)]]
];

for (const [name, path, build, key, ids] of formats) {
  test(`${name}: compacts tool-heavy history in the background and reuses the result`, async () => {
    const f = await fixture();
    const turns = 12;
    assert.equal((await f.post(path, build(turns))).status, 200);
    assert.deepEqual(f.upstream[0].body, build(turns), 'the triggering request is sent whole, without waiting');
    await f.gateway.compactor.idle();
    const calls = f.scale.length;
    assert.ok(calls > 0);
    assert.equal(f.scale[0].body.scaledown.rate, 0.5);
    assert.ok(!JSON.stringify(f.scale).includes('SYSTEM_SENTINEL'));
    assert.ok(!JSON.stringify(f.scale.map(s => s.headers)).includes('provider-secret'));

    await f.post(path, build(turns));
    await f.post(path, build(turns + 1));
    const [, second, third] = f.upstream.map(request => request.body);
    assert.equal(f.scale.length, calls, 'the checkpoint is reused, not rebuilt');
    assert.ok(second[key].length < build(turns)[key].length);
    assert.ok(JSON.stringify(second).includes('COMPRESSED_1'));
    // Identical prefix on the next turn is what keeps the provider's prompt cache warm.
    const plain = value => JSON.stringify(value, (k, v) => (k === 'cache_control' ? undefined : v));
    assert.equal(plain(third[key].slice(0, second[key].length)), plain(second[key]));
    assertPaired(...ids(second));
    const summaryAt = second[key].findIndex(item => JSON.stringify(item).includes('COMPRESSED_1'));
    if (key === 'input') assert.equal(second.input[summaryAt + 1].type, 'reasoning', 'reasoning stays with its turn');
  });
}

test('what was said in the archived span is kept verbatim and not sent to ScaleDown', async () => {
  const f = await fixture();
  await f.post('/v1/responses', zcodeResponses(12));
  await f.gateway.compactor.idle();
  await f.post('/v1/responses', zcodeResponses(12));
  assert.ok(JSON.stringify(f.upstream[1].body).includes('user: Use port 4821 please'));
  assert.ok(!JSON.stringify(f.scale).includes('Use port 4821 please'));
});

test('a growing conversation keeps compacting, then merges old segments with summarize', async () => {
  const f = await fixture({ scaledown: (_req, res, body) => (body.model === 'summarize'
    ? reply(res, 200, { choices: [{ message: { content: JSON.stringify({ summary: 'MERGED', finish_reason: 'stop' }) } }] })
    : reply(res, 200, { results: { success: true, compressed_prompt: body.context.slice(0, body.context.length / 2) } })) });
  for (let turns = 8; turns <= 40; turns += 1) {
    await f.post('/v1/responses', zcodeResponses(turns));
    await f.gateway.compactor.idle();
  }
  const last = f.upstream.at(-1).body;
  assert.ok(JSON.stringify(last).includes('MERGED'));
  assert.ok(JSON.stringify(last).includes('user: Use port 4821 please'), 'quotes survive merging');
  assert.ok(JSON.stringify(last).length < JSON.stringify(zcodeResponses(40)).length / 3);
  assertPaired(...formats[0][4](last));
});

// ZCode keeps notes about its tools in the history, and drops them when it switches its tool search off.
const note = (key, text) => (key === 'input' ? { role: 'user', content: [{ type: 'input_text', text }] } : { role: 'user', content: [{ type: 'text', text }] });
for (const [name, path, build, key, ids] of formats) {
  test(`${name}: a shrunk chat stays shrunk when its app removes or adds notes in the history`, async () => {
    const f = await fixture();
    const chat = (turns, notes) => {
      const body = build(turns);
      if (!notes) return body;
      const items = [...body[key]];
      const first = items.findIndex(item => item.role === 'user');
      // The second one goes right before a turn in the middle of what gets shrunk.
      const turn = items.findIndex((item, index) => index > items.length / 4 && (item.type === 'reasoning' || item.role === 'assistant'));
      items.splice(turn, 0, note(key, 'NOTE_MIDDLE two more tools'));
      items.splice(first, 0, note(key, 'NOTE_START these tools are available'));
      return { ...body, [key]: items };
    };
    await f.post(path, chat(12, true));
    await f.gateway.compactor.idle();
    const shrinks = f.scale.length;
    for (const [turns, notes] of [[12, true], [12, false], [13, false], [13, true], [13, false]]) {
      await f.post(path, chat(turns, notes));
      await f.gateway.compactor.idle();
      const sent = f.upstream.at(-1).body;
      assert.ok(JSON.stringify(sent).includes('compacted by ScaleDown'), `${turns} turns, notes ${notes}`);
      assert.equal(JSON.stringify(sent).includes('NOTE_START'), notes);
      assertPaired(...ids(sent));
    }
    assert.equal(f.scale.length, shrinks, 'and it did not have to be shrunk again');
    assert.deepEqual(f.upstream.at(-1).body, f.upstream.at(-3).body, 'the same chat gives the same request, so the provider keeps its cache');
  });

  test(`${name}: notes that are new in the shrunk part are kept, and an unknown tool result there means the chat is sent whole`, async () => {
    const f = await fixture();
    await f.post(path, build(12));
    await f.gateway.compactor.idle();
    const added = build(12);
    const turn = added[key].findIndex((item, index) => index > added[key].length / 4 && (item.type === 'reasoning' || item.role === 'assistant'));
    added[key].splice(turn, 0, note(key, 'NOTE_NEW'));
    await f.post(path, added);
    const kept = JSON.stringify(f.upstream.at(-1).body);
    assert.ok(kept.includes('compacted by ScaleDown') && kept.includes('NOTE_NEW'));
    await f.gateway.compactor.idle();
    const other = JSON.parse(JSON.stringify(build(12)).replaceAll(/"(a|c|t)3"/g, '"$1_other"').replaceAll(/"([act])3 detail/g, '"$1_other detail'));
    await f.post(path, other);
    assert.ok(!JSON.stringify(f.upstream.at(-1).body).includes('compacted by ScaleDown'));
    assert.deepEqual(f.upstream.at(-1).body, other);
    await f.gateway.compactor.idle();
  });
}

test('a very long chat is shrunk once, not twice in a row', async () => {
  const f = await fixture({ env: { SCALEDOWN_SUMMARY_MAX_TOKENS: '300' }, scaledown: (_req, res, body) => (body.model === 'summarize'
    ? reply(res, 200, { choices: [{ message: { content: JSON.stringify({ summary: 'TIGHT', finish_reason: 'stop' }) } }] })
    : reply(res, 200, { results: { success: true, compressed_prompt: body.context.slice(0, body.context.length / 2) } })) });
  await f.post('/v1/responses', zcodeResponses(40));
  await f.gateway.compactor.idle();
  const calls = f.scale.length;
  for (const turns of [40, 41, 42]) { await f.post('/v1/responses', zcodeResponses(turns)); await f.gateway.compactor.idle(); }
  assert.equal(f.scale.length, calls, 'no second shrink');
  assert.ok(JSON.stringify(f.upstream[1].body).includes('TIGHT'));
});

// Refuses anything longer than its limit, the way the Mac's server words it.
const picky = (limit, seen) => async (_req, res) => {
  const tokens = estimateTokens(seen().at(-1).body);
  if (tokens > limit) return reply(res, 400, { error: { message: `prompt exceeds the context window: ${tokens} tokens > ${limit} maximum input tokens` } });
  return reply(res, 200, { ok: true });
};
const calm = { SCALEDOWN_TRIGGER_TOKENS: '150000' };

test('after a refusal, a chat too big for the model is shrunk before it is sent', async () => {
  let f;
  f = await fixture({ env: calm, upstreamHandler: (req, res) => picky(4000, () => f.upstream)(req, res) });
  assert.equal((await f.post('/r/qwen/chat/completions', zcodeChat(12))).status, 400, 'the limit is not known yet');
  assert.equal(f.scale.length, 0);
  assert.equal((await f.post('/r/qwen/chat/completions', zcodeChat(12))).status, 200);
  assert.ok(f.scale.length > 0);
  const sent = f.upstream[1].body;
  assert.ok(JSON.stringify(sent).includes('compacted by ScaleDown'));
  assertPaired(...formats[1][4](sent));
  const event = f.gateway.metrics.events().at(-2);
  assert.ok(event.kind === 'request' || f.gateway.metrics.events().at(-1).waited > 0);
  assert.equal(f.gateway.metrics.events().at(-1).window, 4000, 'the limit in the model\'s own count');
  assert.equal((await f.post('/r/minimax/v1/messages', { ...zcodeAnthropic(12) })).status, 400, 'another provider is not affected');
});

test('a chat that is still too big after a shrink gives up more of its recent part, but never the last message', async () => {
  let f;
  let limit = 4000;
  f = await fixture({ env: calm, upstreamHandler: (req, res) => picky(limit, () => f.upstream)(req, res) });
  f.config.preserveTokens = 1600;
  await f.post('/r/qwen/chat/completions', zcodeChat(12));
  assert.equal((await f.post('/r/qwen/chat/completions', zcodeChat(12))).status, 200);
  const first = estimateTokens(f.upstream.at(-1).body);
  limit = 1700;
  f.config.minArchiveTokens = 300;
  assert.equal((await f.post('/r/qwen/chat/completions', zcodeChat(12))).status, 400, 'the smaller limit is news');
  assert.equal((await f.post('/r/qwen/chat/completions', zcodeChat(12))).status, 200);
  const sent = f.upstream.at(-1).body;
  assert.ok(estimateTokens(sent) < first);
  assert.deepEqual(sent.messages.at(-1), zcodeChat(12).messages.at(-1));
});

test('a chat too big for the model is sent as it is when shrinking takes too long or fails', async () => {
  let f;
  let slow = true;
  f = await fixture({ env: { ...calm, SCALEDOWN_WAIT_MS: '150', SCALEDOWN_RETRIES: '0' }, upstreamHandler: (req, res) => picky(4000, () => f.upstream)(req, res),
    scaledown: async (_req, res) => { if (slow) await new Promise(resolve => setTimeout(resolve, 600)); return reply(res, 500, {}); } });
  await f.post('/r/qwen/chat/completions', zcodeChat(12));
  const started = Date.now();
  assert.equal((await f.post('/r/qwen/chat/completions', zcodeChat(12))).status, 400);
  assert.ok(Date.now() - started < 550, 'it did not wait for ScaleDown');
  await f.gateway.compactor.idle();
  slow = false;
  assert.equal((await f.post('/r/qwen/chat/completions', zcodeChat(12))).status, 400);
  assert.deepEqual(f.upstream.at(-1).body, zcodeChat(12), 'nothing is lost');
});

test('a chat given up on while it is being shrunk is not sent', async () => {
  let f;
  f = await fixture({ env: calm, upstreamHandler: (req, res) => picky(4000, () => f.upstream)(req, res),
    scaledown: async (_req, res) => { await new Promise(resolve => setTimeout(resolve, 400)); return reply(res, 200, { results: { success: true, compressed_prompt: 'LATE' } }); } });
  await f.post('/r/qwen/chat/completions', zcodeChat(12));
  await assert.rejects(fetch(`${f.base}/r/qwen/chat/completions`, { method: 'POST', body: JSON.stringify(zcodeChat(12)), signal: AbortSignal.timeout(100) }));
  await f.gateway.compactor.idle();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.upstream.length, 1);
  assert.equal(f.gateway.metrics.events().filter(event => event.kind === 'request').at(-1).error, 'cancelled');
  // Trying again finds the shrunk chat ready.
  assert.equal((await f.post('/r/qwen/chat/completions', zcodeChat(12))).status, 200);
});

test('each provider starts shrinking at its own point', async () => {
  const f = await fixture({ env: calm });
  f.config.providerStarts = { qwen: 3000 };
  await f.post('/r/minimax/v1/messages', zcodeAnthropic(12));
  await f.gateway.compactor.idle();
  assert.equal(f.scale.length, 0);
  await f.post('/r/qwen/chat/completions', zcodeChat(12));
  await f.gateway.compactor.idle();
  assert.ok(f.scale.length > 0);
});

test('a chat full of tools is not shrunk again every turn', async () => {
  const f = await fixture();
  const tools = Array.from({ length: 30 }, (_, i) => ({ type: 'function', function: { name: `tool${i}`, description: 'does things '.repeat(40), parameters: {} } }));
  let shrinks = 0;
  for (let turns = 4; turns <= 24; turns += 1) {
    const before = f.scale.length;
    assert.equal((await f.post('/r/qwen/chat/completions', { ...zcodeChat(turns), tools })).status, 200);
    await f.gateway.compactor.idle();
    if (f.scale.length > before) shrinks += 1;
  }
  assert.ok(shrinks > 0 && shrinks <= 11, `${shrinks} shrinks in 21 turns`);
});

test('each request records what filled it, in numbers only', async () => {
  const f = await fixture();
  const body = { ...zcodeChat(12), tools: [{ type: 'function', function: { name: 'SECRET_TOOL', parameters: {} } }] };
  for (let i = 0; i < 2; i += 1) { await f.post('/r/qwen/chat/completions', body); await f.gateway.compactor.idle(); }
  const [first, second] = f.gateway.metrics.events().filter(event => event.kind === 'request');
  assert.equal(first.parts.toolCount, 1);
  assert.ok(first.parts.tools > 0 && first.parts.system > 0 && first.parts.earlier > 0 && first.parts.recent >= 600 && first.parts.shrunk === 0);
  assert.ok(second.parts.shrunk > 0 && second.parts.earlier < first.parts.earlier);
  assert.deepEqual([first.shrinking, second.shrinking], [true, undefined], 'the first went out in full because the chat was still being shrunk');
  for (const event of [first, second]) {
    const { toolCount, ...sizes } = event.parts;
    const sum = Object.values(sizes).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - event.after) < 60, `${sum} against ${event.after}`);
  }
  assert.ok(!JSON.stringify([first, second]).includes('SECRET_TOOL'));
  for (const path of ['/v1/responses', '/r/minimax/v1/messages']) {
    await f.post(path, path.includes('responses') ? zcodeResponses(3) : zcodeAnthropic(3));
    const { parts } = f.gateway.metrics.events().filter(event => event.kind === 'request').at(-1);
    assert.ok(parts.system > 0 && parts.recent > 0, path);
  }
});

test('the one line that differs in a long log is found; ordinary text and code are left alone', () => {
  const log = Array.from({ length: 60 }, (_, index) => `10:${index} INFO worker-${index % 5} processed batch ${index * 31}`);
  log.splice(20, 0, 'ERROR worker-3 connection refused at 10.4.7.19:5439 (attempt 6)');
  assert.deepEqual(standoutLines(log.join('\n')), ['ERROR worker-3 connection refused at 10.4.7.19:5439 (attempt 6)']);
  assert.deepEqual(standoutLines(SOURCE), []);
});

test('lines and actions that ScaleDown drops are kept, and output it cannot compress is summarized', async () => {
  const log = step => [...Array.from({ length: 80 }, (_, index) => `${step}:${index} INFO worker-${index % 5} processed batch ${index * 31}`), `fatal: port ${48213 + step} is taken by another process`].join('\n');
  const messages = [{ role: 'user', content: 'go' }, ...Array.from({ length: 6 }, (_, step) => [
    { role: 'assistant', content: null, tool_calls: [{ id: `c${step}`, type: 'function', function: { name: 'read_log', arguments: `{"file":"log-${step}"}` } }] },
    { role: 'tool', tool_call_id: `c${step}`, content: log(step) }
  ]).flat()];
  for (const [answer, expected] of [[() => 'SHORT', 'SHORT'], [text => text, 'SUMMARY']]) {
    const f = await fixture({ scaledown: (req, res, body) => (req.url === '/compress/raw/'
      ? reply(res, 200, { results: { success: true, compressed_prompt: answer(body.context) } })
      : reply(res, 200, { choices: [{ message: { content: JSON.stringify({ summary: 'SUMMARY', finish_reason: 'stop' }) } }] })) });
    await f.post('/r/qwen/chat/completions', { model: 'q', messages });
    await f.gateway.compactor.idle();
    await f.post('/r/qwen/chat/completions', { model: 'q', messages });
    const archive = f.upstream[1].body.messages[1].content;
    assert.match(archive, new RegExp(`condensed:\\n${expected}\\n`));
    assert.match(archive, /tool call read_log: \{"file":"log-0"\}/);
    assert.match(archive, /fatal: port 48213 is taken/);
  }
});

test('encrypted reasoning hardly counts towards the size of a chat', () => {
  const plain = [{ type: 'reasoning', id: 'r', summary: [] }];
  const sealed = [{ ...plain[0], encrypted_content: 'gAAAA'.repeat(700) }];
  assert.ok(estimateTokens(sealed) - estimateTokens(plain) < 40);
});

test('credentials in tool output are redacted before reaching ScaleDown', async () => {
  const f = await fixture();
  const body = zcodeChat(12);
  body.messages[3].content += ' key sk-abcdefghijklmnop1234567890 and Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345';
  await f.post('/r/qwen/chat/completions', body);
  await f.gateway.compactor.idle();
  const sent = JSON.stringify(f.scale);
  assert.ok(!sent.includes('sk-abcdefghijklmnop') && !sent.includes('abcdefghijklmnopqrstuvwxyz012345'));
  assert.ok(sent.includes('[redacted]'));
});

test('a ScaleDown outage never blocks a request', async () => {
  const f = await fixture({ scaledown: (_req, res) => reply(res, 503, {}) });
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await f.post('/v1/responses', zcodeResponses(12))).status, 200);
    await f.gateway.compactor.idle();
  }
  assert.deepEqual(f.upstream[1].body, zcodeResponses(12));
  assert.equal(f.scale.length % 6, 0, 'three tries per method, then a cooldown');
});

test('rate limits are retried; invalid credentials are not', async () => {
  const limited = await fixture({ scaledown: (_req, res, _body, n) => (n === 1 ? reply(res, 429, {}) : reply(res, 200, { results: { success: true, compressed_prompt: 'OK' } })), env: { SCALEDOWN_CONCURRENCY: '1' } });
  await limited.post('/v1/responses', zcodeResponses(12));
  await limited.gateway.compactor.idle();
  await limited.post('/v1/responses', zcodeResponses(12));
  assert.ok(JSON.stringify(limited.upstream[1].body).includes('OK'));

  const denied = await fixture({ scaledown: (_req, res) => reply(res, 401, {}), env: { SCALEDOWN_CONCURRENCY: '1' } });
  await denied.post('/v1/responses', zcodeResponses(12));
  await denied.gateway.compactor.idle();
  assert.equal(denied.scale.length, 1);
});

test('GLM models pass through byte for byte', async () => {
  const f = await fixture();
  const body = { ...zcodeChat(12), model: 'glm-5.4' };
  await f.post('/r/qwen/chat/completions', body);
  await f.gateway.compactor.idle();
  assert.equal(f.upstream[0].raw, JSON.stringify(body));
  assert.equal(f.scale.length, 0);
});

test('routes by provider and keeps provider headers', async () => {
  const f = await fixture();
  await f.post('/r/minimax/v1/messages?beta=true', zcodeAnthropic(0), { 'x-api-key': 'mm-key', 'anthropic-version': '2023-06-01' });
  assert.equal(f.upstream[0].url, '/anthropic/v1/messages?beta=true');
  assert.equal(f.upstream[0].headers['x-api-key'], 'mm-key');
  assert.equal(f.upstream[0].headers['anthropic-version'], '2023-06-01');
  assert.equal((await f.post('/r/nope/chat/completions', {})).status, 404);
});

test('a key that belongs to a plan is noticed on its way through, and never kept', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sd-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const limitsPath = join(dir, 'limits.json');
  const { post, upstream } = await fixture({ options: { limitsPath } });
  await post('/r/minimax/v1/messages', { model: 'MiniMax-M4', messages: [{ role: 'user', content: 'Hi' }] }, { 'x-api-key': 'sk-cp-test-secret' });
  assert.equal(upstream[0].headers['x-api-key'], 'sk-cp-test-secret');
  const saved = readFileSync(limitsPath, 'utf8');
  assert.deepEqual(JSON.parse(saved).minimax, { subscribed: true });
  assert.ok(!saved.includes('secret'));
});

test('streams upstream chunks as they arrive', async () => {
  let release;
  const f = await fixture({ upstreamHandler: (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: one\n\n'); release = () => res.end('data: [DONE]\n\n'); } });
  const response = await f.post('/v1/responses', { ...zcodeResponses(0), stream: true });
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: one\n\n');
  release();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: [DONE]\n\n');
});

const echoSchema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };

test('a slow machine of your own is waited for: ZCode hears something before it gives up', async () => {
  let status = 200;
  const f = await fixture({ env: { GATEWAY_QUIET_MS: '80' }, upstreamHandler: async (req, res) => {
    await new Promise(resolve => setTimeout(resolve, 250));
    if (status !== 200) return reply(res, status, { error: { message: 'out of memory' } });
    return reply(res, 200, { choices: [{ message: { content: 'done' } }], usage: { prompt_tokens: 12, completion_tokens: 3 } });
  } });
  const ask = async (path, extra = {}) => {
    const started = Date.now();
    const response = await f.post(path, { model: 'm', messages: [{ role: 'user', content: 'hi' }], ...extra });
    return { heard: Date.now() - started, status: response.status, text: await response.text() };
  };
  const plain = await ask('/r/qwen/chat/completions');
  assert.ok(plain.heard < 200, `heard after ${plain.heard} ms`);
  assert.equal(JSON.parse(plain.text).choices[0].message.content, 'done');
  assert.deepEqual(f.gateway.metrics.events().at(-1).usage, { input: 12, cached: 0, output: 3 });
  status = 500;
  assert.equal(JSON.parse((await ask('/r/qwen/chat/completions')).text).error.message, 'out of memory');
  assert.equal(f.gateway.metrics.events().at(-1).status, 500, 'the real outcome is recorded');
  const streamed = await ask('/r/qwen/chat/completions', { stream: true });
  assert.match(streamed.text, /^: still reading\n\ndata: \{"error".*\}\n\n$/);
  f.config.quietMs = 5000;
  assert.equal((await ask('/r/qwen/chat/completions')).status, 500, 'a quick answer keeps its status');
});

test('only forced single tool calls use ScaleDown toolcall', async () => {
  const f = await fixture();
  const body = { model: 'gpt-6-luna', messages: [{ role: 'system', content: 'SYSTEM_SENTINEL' }, { role: 'user', content: 'echo hi' }], tools: [{ type: 'function', function: { name: 'echo', parameters: echoSchema } }] };
  await f.post('/v1/chat/completions', { ...body, tool_choice: 'auto' });
  await f.post('/v1/chat/completions', { ...body, tool_choice: 'required', parallel_tool_calls: true });
  assert.equal(f.scale.length, 0);
  assert.equal(f.upstream.length, 2);

  const forced = await (await f.post('/v1/chat/completions', { ...body, tool_choice: 'required' })).json();
  assert.equal(forced.choices[0].message.tool_calls[0].function.name, 'echo');
  assert.equal(f.scale[0].body.model, 'toolcall-fast');
  assert.ok(!('stream' in f.scale[0].body), 'stream is rejected by toolcall');
  assert.ok(!JSON.stringify(f.scale[0].body).includes('SYSTEM_SENTINEL'));
  const streamed = await (await f.post('/v1/chat/completions', { ...body, tool_choice: 'required', stream: true })).text();
  assert.ok(streamed.includes('"finish_reason":"tool_calls"') && streamed.endsWith('data: [DONE]\n\n'));

  const viaResponses = await (await f.post('/v1/responses', { model: 'gpt-6-luna', input: [{ role: 'user', content: 'echo hi' }], tools: [{ type: 'function', name: 'echo', parameters: echoSchema }], tool_choice: { type: 'function', name: 'echo' } })).json();
  assert.equal(viaResponses.output[0].name, 'echo');
  assert.deepEqual(viaResponses.usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 });
  assert.deepEqual(f.scale.at(-1).body.tool_choice, { type: 'function', function: { name: 'echo' } });
  assert.equal(f.upstream.length, 2);
});

test('compression rate is sent as "auto" or a number, never a numeric string', () => {
  assert.equal(loadConfig({}).compressRate, 0.5);
  assert.equal(loadConfig({ SCALEDOWN_COMPRESS_RATE: '0.4' }).compressRate, 0.4);
  assert.equal(loadConfig({ SCALEDOWN_COMPRESS_RATE: 'auto' }).compressRate, 'auto');
  assert.equal(loadConfig({ SCALEDOWN_COMPRESS_RATE: '7' }).compressRate, 0.5);
});

test('health and stats expose no credentials', async () => {
  const f = await fixture();
  const health = await (await fetch(`${f.base}/healthz`)).json();
  assert.equal(health.scaledownKeyConfigured, true);
  assert.equal(health.pid, process.pid);
  assert.equal((await fetch(`${f.base}/stats`)).status, 200);
  assert.ok(!(JSON.stringify(health) + logs.join('\n')).match(/scale-secret|provider-secret/));
});

// ── pictures and files ──
const shot = text => ({ type: 'image_url', image_url: { url: picture(text) } });
/** A chat with a picture and a file near its start, long enough to be shrunk. */
const chatWithPicture = (turns, long = '') => {
  const chat = zcodeChat(turns);
  chat.messages.splice(4, 0, { role: 'user', content: [{ type: 'text', text: 'Look at this' }, shot('Error 0x80070005 in line 41')] },
    { role: 'user', content: [{ type: 'file', file: { filename: 'lease.pdf', file_data: `data:application/pdf;base64,${Buffer.from(`Rent is 1,450 euro. ${long}`).toString('base64')}` } }] });
  return chat;
};
const sentTo = scale => JSON.stringify(scale.map(call => call.body));

test('pictures and files in the shrunk part of a chat keep what they say, and that stays on this PC', async () => {
  const { post, upstream, scale, base } = await fixture({ options: { reader: fakeReader() } });
  await post('/v1/chat/completions', chatWithPicture(12));
  await until(async () => (await (await fetch(`${base}/stats`)).json()).savings.compactions === 1);
  await post('/v1/chat/completions', chatWithPicture(12));
  await post('/v1/chat/completions', chatWithPicture(12));
  const archive = upstream[1].body.messages.find(message => String(message.content).startsWith('[Earlier conversation')).content;
  assert.match(archive, /user: Look at this\n\[picture 1\]/);
  assert.match(archive, /\[picture 1\]: Error 0x80070005 in line 41/);
  assert.match(archive, /\[file 2\] lease\.pdf: Rent is 1,450 euro/);
  assert.equal(upstream[2].raw, upstream[1].raw, 'the same every time, so the provider can reuse it');
  assert.doesNotMatch(sentTo(scale), /0x80070005|1,450/);
});

test('long documents are only shortened by ScaleDown after a yes, and the question comes once', async () => {
  const long = 'Clause about the harbour. '.repeat(600);
  const run = async answer => {
    const { post, upstream, scale, base, config } = await fixture({ options: { reader: fakeReader() } });
    config.shrinkDocuments = answer;
    await post('/v1/chat/completions', chatWithPicture(12, long));
    await until(async () => (await (await fetch(`${base}/stats`)).json()).savings.compactions === 1);
    await post('/v1/chat/completions', chatWithPicture(12, long));
    const { notices } = await (await fetch(`${base}/api/notices`)).json();
    return { sent: sentTo(scale).includes('Clause about'), asked: notices.filter(notice => notice.kind === 'question').length, archive: JSON.stringify(upstream[1].body.messages) };
  };
  const [ask, yes, no] = await Promise.all([run('ask'), run('yes'), run('no')]);
  assert.deepEqual([ask.sent, ask.asked, yes.sent, yes.asked, no.sent, no.asked], [false, 1, true, 0, false, 0]);
  assert.match(ask.archive, /Rent is 1,450 euro.*more characters left out/);
});

test('text from the document tool is not sent to ScaleDown with the rest of a chat either', async () => {
  const { post, upstream, scale, base } = await fixture({ options: { reader: fakeReader() } });
  const chat = zcodeChat(12);
  chat.messages[3].content = `${wrap('File "salary.pdf", page 1 of 1', 'Salary 5,200')}`;
  await post('/v1/chat/completions', chat);
  await until(async () => (await (await fetch(`${base}/stats`)).json()).savings.compactions === 1);
  await post('/v1/chat/completions', chat);
  assert.doesNotMatch(sentTo(scale), /5,200/);
  assert.match(JSON.stringify(upstream[1].body.messages), /\[file 1\] salary\.pdf: Salary 5,200/);
});

test('a model that refuses pictures gets their text at once, and from then on straight away', async () => {
  const hasPicture = body => JSON.stringify(body).includes('image_url');
  const upstreamHandler = (_req, res, body) => (hasPicture(body) ? reply(res, 400, { error: { message: 'This model does not support images' } }) : reply(res, 200, { ok: true }));
  const { post, upstream, base } = await fixture({ upstreamHandler, options: { reader: fakeReader() } });
  const chat = { model: 'blind-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'Read it' }, shot('Total 41')] }] };
  assert.equal((await post('/r/qwen/chat/completions', chat)).status, 200);
  assert.deepEqual(upstream.map(call => hasPicture(call.body)), [true, false]);
  assert.match(upstream[1].body.messages[0].content[1].text, /Total 41/);
  assert.equal((await post('/r/qwen/chat/completions', chat)).status, 200);
  assert.equal(upstream.length, 3);
  assert.equal(upstream[2].raw, upstream[1].raw);
  const { events } = await (await fetch(`${base}/api/activity`)).json();
  assert.equal(events[0].read, 1);
});

test('pictures are left alone for models that see, for GLM and when it is switched off', async () => {
  const refuse = (_req, res) => reply(res, 400, { error: { message: 'This model does not support images' } });
  const chat = model => ({ model, messages: [{ role: 'user', content: [shot('Total 41')] }] });
  const seeing = await fixture({ options: { reader: fakeReader() } });
  await seeing.post('/v1/chat/completions', chat('sees'));
  assert.deepEqual(seeing.upstream[0].body, chat('sees'));

  const blind = await fixture({ upstreamHandler: refuse, options: { reader: fakeReader() } });
  assert.equal((await blind.post('/r/qwen/chat/completions', chat('glm-5'))).status, 400);
  assert.equal(blind.upstream.length, 1);
  blind.config.readPictures = false;
  const off = await blind.post('/r/qwen/chat/completions', chat('other'));
  assert.equal(off.status, 400);
  assert.match(await off.text(), /does not support images/, 'the error arrives as it was');
  assert.equal(blind.upstream.length, 2);
  // If text does not help either, the picture was not the problem and is sent again next time.
  blind.config.readPictures = true;
  assert.equal((await blind.post('/r/qwen/chat/completions', chat('other'))).status, 400);
  assert.equal((await blind.post('/r/qwen/chat/completions', chat('other'))).status, 400);
  assert.deepEqual(blind.upstream.slice(2).map(call => JSON.stringify(call.body).includes('image_url')), [true, false, true, false]);
});

// Where the marks for OpenAI's cache stand in a request: what each marked message begins with.
const marksOf = ({ input }) => input.flatMap(item => (Array.isArray(item.content) ? item.content : [])).filter(part => part.prompt_cache_breakpoint).map(({ text }) => (text.startsWith(ARCHIVE_HEADER) ? 'SHRUNK' : text));

test('OpenAI is told where the shrunk part of a chat ends, so that it stays in the cache through the next shrink', async () => {
  const { post, upstream, gateway } = await fixture({ env: { SCALEDOWN_TRIGGER_TOKENS: '6000' } });
  const seen = [];
  for (const turns of [2, 14, 14, 22, 22, 30, 30]) {
    await post('/v1/responses', zcodeResponses(turns));
    seen.push(marksOf(upstream.at(-1).body));
    await gateway.compactor.idle();
  }
  assert.deepEqual(seen.filter((_, index) => index % 2 === 0), [[], ['First request', 'SHRUNK'], ['First request', 'SHRUNK', 'SHRUNK'], ['First request', 'SHRUNK', 'SHRUNK']]);
  const parts = upstream.at(-1).body.input.filter(item => item.content?.[0]?.text?.startsWith(ARCHIVE_HEADER));
  assert.equal(parts.length, 3);
  assert.deepEqual(parts.map(item => Boolean(item.content[0].prompt_cache_breakpoint)), [false, true, true], 'the newest two; the end of the chat is the fourth point');
  // Everything up to the first part and the part itself is still there, word for word.
  const early = upstream[2].body.input.slice(0, 3);
  assert.deepEqual(marksOf({ input: early }), ['First request', 'SHRUNK']);
  assert.deepEqual(upstream[4].body.input.slice(0, 3), early);

  // Other providers never see a mark.
  for (const [path, chat] of [['/r/qwen/chat/completions', zcodeChat(24)], ['/r/minimax/v1/messages', zcodeAnthropic(24)]]) {
    await post(path, chat);
    await gateway.compactor.idle();
    await post(path, chat);
    assert.ok(upstream.at(-1).raw.includes(ARCHIVE_HEADER));
    assert.ok(!upstream.at(-1).raw.includes('prompt_cache_breakpoint'));
  }
});

test('a model that refuses the marks for the cache gets none for a week', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-marks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const upstreamHandler = (_req, res, body) => (JSON.stringify(body).includes('prompt_cache_breakpoint') ? reply(res, 400, { error: { message: 'Unsupported parameter.' } }) : reply(res, 200, { ok: true }));
  const { post, upstream, gateway } = await fixture({ upstreamHandler, options: { limitsPath: join(dir, 'limits.json') } });
  const chat = zcodeResponses(14);
  await post('/v1/responses', chat);
  await gateway.compactor.idle();
  assert.equal((await post('/v1/responses', chat)).status, 200);
  const chats = () => upstream.filter(({ body }) => body); // it is also asked for its list of models
  assert.deepEqual(chats().map(({ body }) => marksOf(body).length), [0, 2, 0]);
  assert.ok(chats()[2].raw.includes(ARCHIVE_HEADER), 'it is still the shrunk chat');
  assert.equal((await post('/v1/responses', chat)).status, 200);
  assert.equal(chats().length, 4, 'from then on it goes without at once');
  assert.ok(JSON.parse(readFileSync(join(dir, 'limits.json'), 'utf8'))['openai|gpt-6-luna'].noMarks > 0);
  // Any other model is asked on its own.
  await post('/v1/responses', { ...chat, model: 'gpt-6.2-sol' });
  assert.deepEqual(chats().slice(-2).map(({ body }) => marksOf(body).length), [2, 0]);

  // An error that has nothing to do with the marks arrives as it was, and nothing is remembered.
  const broken = await fixture({ upstreamHandler: (_req, res, body) => (body.input.length > 40 ? reply(res, 400, { error: { message: 'Too many items' } }) : reply(res, 200, { ok: true })) });
  await broken.post('/v1/responses', chat);
  await broken.gateway.compactor.idle();
  const longer = zcodeResponses(14);
  longer.input.push(...Array.from({ length: 40 }, () => ({ role: 'user', content: [{ type: 'input_text', text: 'more' }] })));
  const refused = await broken.post('/v1/responses', longer);
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /Too many items/);
  await broken.post('/v1/responses', chat);
  assert.equal(marksOf(broken.upstream.at(-1).body).length, 2, 'the next one has its marks again');
});

test('tools Claude Code loaded on demand stay usable after the part that loaded them is shrunk', async () => {
  const seen = [];
  const provider = await listen(http.createServer(async (req, res) => { seen.push(JSON.parse(await readBody(req))); reply(res, 200, { usage: { input_tokens: 1, output_tokens: 1 } }); }));
  const sent = [];
  const scaledown = await listen(http.createServer(async (req, res) => { sent.push(await readBody(req)); reply(res, 200, { results: { success: true, compressed_prompt: 'short' } }); }));
  const config = loadConfig({ SCALEDOWN_API_KEY: 'k', SCALEDOWN_API_BASE_URL: scaledown, SCALEDOWN_TRIGGER_TOKENS: '3000', SCALEDOWN_PRESERVE_TOKENS: '200', SCALEDOWN_MIN_ARCHIVE_TOKENS: '100' });
  const gateway = createGatewayServer(config, fetch, logger, () => provider);
  const base = await listen(gateway);
  const tool = (name, later) => ({ name, input_schema: { type: 'object' }, ...(later ? { defer_loading: true } : {}) });
  const messages = [
    { role: 'user', content: 'Start.' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'ToolSearch', input: { query: 'mail' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'tool_reference', tool_name: 'mail' }] }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'mail', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'mail line\n'.repeat(2000) }] },
    { role: 'assistant', content: 'Read it.' }, { role: 'user', content: `Go on. ${'x '.repeat(600)}` }
  ];
  const tools = [tool('ToolSearch'), tool('mail', true), tool('other', true)];
  const ask = () => fetch(`${base}/r/claude-code/v1/messages`, { method: 'POST', body: JSON.stringify({ model: 'claude-x', messages, tools }) });
  await ask();
  await gateway.compactor.idle();
  await ask();
  assert.deepEqual(seen[0].tools, tools, 'nothing is touched before a shrink');
  assert.ok(seen[1].messages.length < messages.length);
  assert.deepEqual(seen[1].tools, [tool('ToolSearch'), tool('mail'), tool('other', true)]);
  assert.match(sent.join(), /loaded the tool mail/);
});

test('GLM models are shrunk only when the user pays for GLM by use', async () => {
  const provider = await listen(http.createServer(async (req, res) => { await readBody(req); reply(res, 200, { usage: { prompt_tokens: 1, completion_tokens: 1 } }); }));
  const config = loadConfig({ SCALEDOWN_API_KEY: 'k' });
  const gateway = createGatewayServer(config, fetch, logger, () => provider);
  const base = await listen(gateway);
  const ask = async () => { await fetch(`${base}/r/z/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'glm-5.4', messages: [{ role: 'user', content: 'hi' }] }) }); return gateway.metrics.events().at(-1); };
  await ask();
  await until(() => gateway.metrics.events().length === 1);
  assert.equal(gateway.metrics.events()[0].before, 0, 'passed through uncounted');
  config.routeGlm = true;
  await ask();
  await until(() => gateway.metrics.events().length === 2);
  assert.ok(gateway.metrics.events()[1].before > 0);
});

test('the tools Codex sends inside the chat survive a shrink, also when they changed halfway', async () => {
  const seen = [];
  const provider = await listen(http.createServer(async (req, res) => { seen.push(JSON.parse(await readBody(req))); reply(res, 200, { usage: { input_tokens: 1, output_tokens: 1 } }); }));
  const scaledown = await listen(http.createServer(async (req, res) => { await readBody(req); reply(res, 200, { results: { success: true, compressed_prompt: 'short' } }); }));
  const config = loadConfig({ SCALEDOWN_API_KEY: 'k', SCALEDOWN_API_BASE_URL: scaledown, SCALEDOWN_TRIGGER_TOKENS: '3000', SCALEDOWN_PRESERVE_TOKENS: '200', SCALEDOWN_MIN_ARCHIVE_TOKENS: '100' });
  const gateway = createGatewayServer(config, fetch, logger, () => provider);
  const base = await listen(gateway);
  const tools = (...names) => ({ type: 'additional_tools', id: `at_${names[0]}`, role: 'developer', tools: [{ type: 'namespace', name: 'functions', tools: names.map(name => ({ type: 'custom', name })) }] });
  const say = (role, text) => ({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] });
  const ran = id => [{ type: 'custom_tool_call', id: `ctc_${id}`, call_id: id, name: 'exec', namespace: 'functions', input: 'x' }, { type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text: 'log line\n'.repeat(1500) }] }];
  const input = [tools('exec', 'wait'), say('developer', 'You are Codex.'), say('user', 'Start.'), ...ran('c1'), say('assistant', 'One.'), tools('exec', 'mail'), say('user', 'Next.'), ...ran('c2'), say('assistant', 'Two.'), say('user', `Go on. ${'x '.repeat(600)}`)];
  const ask = () => fetch(`${base}/r/codex/responses`, { method: 'POST', body: JSON.stringify({ model: 'gpt-x', input }) });
  await ask();
  await gateway.compactor.idle();
  await ask();
  assert.deepEqual(seen[0].input, input);
  assert.ok(seen[1].input.length < input.length);
  assert.deepEqual(seen[1].input.filter(item => item.type === 'additional_tools'), [input[0], input[6]]);
  assert.equal(seen[1].input.filter(item => item.type?.startsWith('custom_tool_call')).length, 0, 'both long outputs were shrunk');
  await until(() => gateway.metrics.events().filter(event => event.kind !== 'compaction').length === 2);
  assert.equal(gateway.metrics.events().find(event => event.kind !== 'compaction').parts.toolCount, 4);
});

test('a short result survives a shrink that drops it, and a small gain is handed to summarize', async () => {
  const seen = [];
  const provider = await listen(http.createServer(async (req, res) => { seen.push(JSON.parse(await readBody(req))); reply(res, 200, { usage: { prompt_tokens: 1, completion_tokens: 1 } }); }));
  const asked = [];
  const scaledown = await listen(http.createServer(async (req, res) => {
    const text = await readBody(req);
    asked.push(req.url);
    if (req.url.includes('compress')) return reply(res, 200, { results: { success: true, compressed_prompt: 'y'.repeat(Math.round(JSON.parse(text).context.length * 0.8)) } });
    return reply(res, 200, { choices: [{ message: { content: JSON.stringify({ summary: 'a summary' }) } }] });
  }));
  const config = loadConfig({ SCALEDOWN_API_KEY: 'k', SCALEDOWN_API_BASE_URL: scaledown, SCALEDOWN_TRIGGER_TOKENS: '3000', SCALEDOWN_PRESERVE_TOKENS: '200', SCALEDOWN_MIN_ARCHIVE_TOKENS: '100' });
  const gateway = createGatewayServer(config, fetch, logger, () => provider);
  const base = await listen(gateway);
  const step = (id, content) => [{ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{}' } }] }, { role: 'tool', tool_call_id: id, content }];
  const messages = [{ role: 'user', content: 'Start.' }, ...step('a', 'Script completed\nOutput:\n\nThe code word is marigold-47.'), ...step('b', 'log line\n'.repeat(2500)), { role: 'assistant', content: 'Read.' }, { role: 'user', content: `Go on. ${'x '.repeat(600)}` }];
  const ask = () => fetch(`${base}/r/z/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'm', messages }) });
  await ask();
  await gateway.compactor.idle();
  await ask();
  const shrunk = JSON.stringify(seen[1].messages);
  assert.ok(asked.length >= 2 && shrunk.includes('a summary') && !shrunk.includes('yyy'), asked.join());
  assert.match(shrunk, /tool result: Script completed \/ Output: \/ The code word is marigold-47\./);
});

test('shrunk chats can be read, but only by the app that holds their key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scaledown-view-'));
  const key = randomBytes(32);
  const { base, post, gateway } = await fixture({ options: { chatsPath: dir, chatKey: key } });
  const read = (path = '', token = '') => fetch(`${base}/api/chats${path}`, { headers: { 'x-scaledown-chats': token } });
  for (const turns of [6, 9]) { await post('/r/qwen/chat/completions', zcodeChat(turns)); await gateway.compactor.idle(); }
  await post('/v1/responses', zcodeResponses(6));
  await gateway.compactor.idle();

  // The app works this out from the key it unlocks (app/Gateway.cs, ViewToken).
  const token = createHmac('sha256', key).update('view shrunk chats').digest('hex');
  for (const wrong of ['', 'x', token.slice(1), key.toString('hex')]) assert.equal((await read('', wrong)).status, 403);
  const { chats } = await (await read('', token)).json();
  assert.deepEqual(chats.map(chat => [chat.provider, chat.model]), [['openai', 'gpt-6-luna'], ['qwen', 'qwen4-max']]);
  assert.ok(chats.every(chat => chat.was > chat.now && chat.now > 0 && !('chat' in chat)));
  const { parts } = await (await read(`/${chats[0].id}`, token)).json();
  assert.match(parts[0].digest, /COMPRESSED_/);
  assert.ok(parts[0].quotes.includes('user: Use port 4821 please'));
  assert.equal((await read('/nope', token)).status, 404);
  // Without a key nobody can prove anything.
  const open = await fixture({ options: { chatsPath: dir } });
  assert.equal((await fetch(`${open.base}/api/chats`, { headers: { 'x-scaledown-chats': token } })).status, 403);
  rmSync(dir, { recursive: true, force: true });
});
