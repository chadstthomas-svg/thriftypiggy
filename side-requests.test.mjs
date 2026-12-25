import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { ARCHIVE_HEADER, formatFor } from './shim.mjs';
import { createGatewayServer, loadConfig } from './server.mjs';
import { createSideRequests } from './side-requests.mjs';

// ZCode's memory sends a finished chat once more. These requests are written the way ZCode 4.2.1 writes them.
const servers = [];
after(() => servers.forEach(server => { server.closeAllConnections(); server.close(); }));
const listen = async server => { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); servers.push(server); return `http://127.0.0.1:${server.address().port}`; };
const readAll = async req => { let text = ''; for await (const chunk of req) text += chunk; return text; };

/** A gateway between a made-up provider and a made-up ScaleDown. `answer(body, count)` may give the provider's status. */
async function setup({ answer = () => 200, start = 3000 } = {}) {
  const got = [];
  const provider = await listen(http.createServer(async (req, res) => {
    const raw = await readAll(req);
    got.push({ raw, body: JSON.parse(raw), headers: req.headers });
    const status = answer(got.at(-1).body, got.length);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status < 300 ? { usage: { input_tokens: 900, output_tokens: 20 } } : { error: { message: 'no such parameter' } }));
  }));
  const scaledown = await listen(http.createServer(async (req, res) => {
    const { context } = JSON.parse(await readAll(req));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(context ? { results: { success: true, compressed_prompt: 'CONDENSED' } } : { choices: [{ message: { content: JSON.stringify({ summary: 'SUMMARY' }) } }] }));
  }));
  const config = loadConfig({ OPENAI_UPSTREAM_BASE_URL: `${provider}/v1`, SCALEDOWN_API_BASE_URL: scaledown, SCALEDOWN_API_KEY: 'k', SCALEDOWN_TRIGGER_TOKENS: String(start), SCALEDOWN_PRESERVE_TOKENS: '600', SCALEDOWN_MIN_ARCHIVE_TOKENS: '500' });
  const lines = [];
  const logger = { info: line => lines.push(line), warn: line => lines.push(line), error: line => lines.push(line) };
  const gateway = createGatewayServer(config, globalThis.fetch, logger, id => ({ minimax: `${provider}/anthropic`, qwen: `${provider}/v1` })[id] ?? null);
  const base = await listen(gateway);
  const send = async (path, body, source, session = 'chat-1') => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer key', 'x-session-id': session, 'x-zcode-query-source': source }, body: JSON.stringify(body) });
    await response.text();
    return { status: response.status, ...got.at(-1) };
  };
  return { got, gateway, base, lines, send };
}

const tool = name => ({ name, description: `The tool ${name}`, schema: { type: 'object', properties: {} } });
const CHAT_TOOLS = ['Read', 'Write', 'Edit', 'Bash'].map(tool);
const MEMORY_TOOLS = [...CHAT_TOOLS, ...Array.from({ length: 60 }, (_, index) => tool(`mcp__shop__${index}`))];
const long = label => `${label} ${'detail '.repeat(220)}`;
const NEWS = '<system-reminder>\nThe following deferred tools are available via LocalToolSearch.\n</system-reminder>';
const ASK = 'You are now acting as the memory extraction subagent.';

// What happened, step by step; each API writes the same down in its own way. The memory's requests know no tool search.
const search = memory => (memory ? [['call', 's0', 'ToolSearch'], ['result', 's0', '[Tool references removed - tool search not enabled]']] : [['call', 's0', 'LocalToolSearch'], ['result', 's0', '<functions>a tool</functions>']]);
const story = (turns, memory = false) => [['user', 'Fix the cart'], ...(memory ? [] : [['notice', NEWS]]), ...search(memory), ...Array.from({ length: turns }, (_, index) => [['call', `c${index}`, 'Read'], ['result', `c${index}`, long(`RESULT_${index}`)]]).flat()];
const remembering = [['reply', 'All tests pass now'], ['user', ASK]];
const round = index => [['call', `m${index}`, 'Read'], ['result', `m${index}`, `MEMORY_FILE_${index}`]];

const apis = {
  responses: {
    path: '/v1/responses', key: 'input',
    write: (steps, memory) => ({
      model: 'gpt-6-luna',
      input: [{ role: 'system', content: 'RULES' }, ...steps.flatMap(([kind, a, b]) => ({
        user: () => [{ role: 'user', content: [{ type: 'input_text', text: a }] }], notice: () => [{ role: 'user', content: [{ type: 'input_text', text: a }] }],
        reply: () => [{ type: 'reasoning', id: 'rs', encrypted_content: 'opaque', summary: [] }, { role: 'assistant', content: [{ type: 'output_text', text: a }] }],
        call: () => [{ type: 'reasoning', id: `rs_${a}`, encrypted_content: 'opaque', summary: [] }, { type: 'function_call', call_id: a, name: b, arguments: '{}' }], result: () => [{ type: 'function_call_output', call_id: a, output: b }]
      })[kind]())],
      tools: (memory ? MEMORY_TOOLS : CHAT_TOOLS).map(({ name, description, schema }) => ({ type: 'function', name, description, parameters: schema })),
      store: false, reasoning: { effort: memory ? 'none' : 'high' }, max_output_tokens: memory ? 5000 : 128000, ...(memory ? {} : { stream: true })
    }),
    level: body => body.reasoning.effort, limit: body => body.max_output_tokens
  },
  chat: {
    path: '/r/qwen/chat/completions', key: 'messages',
    write: (steps, memory) => ({
      model: 'qwen4-max',
      messages: [{ role: 'system', content: 'RULES' }, ...steps.map(([kind, a, b]) => ({
        user: { role: 'user', content: a }, notice: { role: 'user', content: a }, reply: { role: 'assistant', content: a },
        call: { role: 'assistant', content: null, tool_calls: [{ id: a, type: 'function', function: { name: b, arguments: '{}' } }] }, result: { role: 'tool', tool_call_id: a, content: b }
      })[kind])],
      tools: (memory ? MEMORY_TOOLS : CHAT_TOOLS).map(({ name, description, schema }) => ({ type: 'function', function: { name, description, parameters: schema } })),
      enable_thinking: !memory, max_tokens: memory ? 5000 : 32000, ...(memory ? {} : { stream: true, stream_options: { include_usage: true } })
    }),
    level: body => body.enable_thinking, limit: body => body.max_tokens
  },
  anthropic: {
    path: '/r/minimax/v1/messages', key: 'messages',
    // Everything the user's side says until the next reply shares one message, and the newest message carries a mark.
    write: (steps, memory) => {
      const messages = [];
      for (const [kind, a, b] of steps) {
        const role = ['reply', 'call'].includes(kind) ? 'assistant' : 'user';
        const part = { user: { type: 'text', text: a }, notice: { type: 'text', text: a }, reply: { type: 'text', text: a }, call: { type: 'tool_use', id: a, name: b, input: {} }, result: { type: 'tool_result', tool_use_id: a, content: b } }[kind];
        if (messages.at(-1)?.role === role) messages.at(-1).content.push(part); else messages.push({ role, content: [part] });
      }
      messages.at(-1).content.at(-1).cache_control = { type: 'ephemeral' };
      return {
        model: 'MiniMax-M3', messages, system: [{ type: 'text', text: 'You are ZCode.' }, { type: 'text', text: 'RULES', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'MORE', cache_control: { type: 'ephemeral' } }],
        tools: (memory ? MEMORY_TOOLS : CHAT_TOOLS).map(({ name, description, schema }) => ({ name, description, input_schema: schema })),
        thinking: { type: memory ? 'disabled' : 'adaptive' }, max_tokens: memory ? 5000 : 64000, ...(memory ? {} : { stream: true })
      };
    },
    level: body => body.thinking.type, limit: body => body.max_tokens
  }
};
const marksIn = body => JSON.stringify(body).split('"cache_control":').length - 1;

for (const [name, { path, key, write, level, limit }] of Object.entries(apis)) {
  test(`${name}: a memory request goes out as the chat's last request plus what is new`, async () => {
    const { send, gateway, lines } = await setup();
    const steps = story(2);
    const chat = await send(path, write(steps, false), 'main_turn');
    assert.equal(chat.body[key].length, write(steps, false)[key].length, 'the chat itself goes out as before');
    for (const extra of [[], round(0), [...round(0), ...round(1)]]) {
      const memory = await send(path, write([...story(2, true), ...remembering, ...extra], true), 'project_memory_extract');
      assert.deepEqual(memory.body.tools, chat.body.tools);
      assert.deepEqual(memory.body.system, chat.body.system);
      assert.equal(level(memory.body), level(chat.body), 'another thinking level would lose the cache');
      assert.deepEqual(memory.body[key].slice(0, chat.body[key].length), chat.body[key]);
      const added = write([...remembering, ...extra], true)[key].filter(item => item.role !== 'system');
      assert.deepEqual(memory.body[key].slice(chat.body[key].length), added);
      assert.equal(memory.body.stream, undefined, 'answered in the way ZCode asked for');
      assert.equal(memory.body.stream_options, undefined);
      assert.equal(limit(memory.body), 20000, 'with room to think');
      assert.ok(marksIn(memory.body) <= 4);
    }
    assert.ok(!lines.some(line => line.includes('as it came')), lines.join('\n'));
    const [event] = gateway.metrics.events().slice(-1);
    assert.equal(event.purpose, 'memory');
    assert.ok(event.after < event.before, 'fewer tools went out');
    assert.equal(gateway.metrics.events()[0].purpose, 'chat');
  });

  test(`${name}: the memory of a shrunk chat gets the shrunk part, just as the chat had it`, async () => {
    const { send, gateway } = await setup();
    const steps = story(24);
    await send(path, write(steps, false), 'main_turn');
    await gateway.compactor.idle();
    const chat = await send(path, write(steps, false), 'main_turn');
    assert.ok(chat.raw.includes(ARCHIVE_HEADER));
    const memory = await send(path, write([...story(24, true), ...remembering], true), 'project_memory_extract');
    assert.deepEqual(memory.body[key].slice(0, chat.body[key].length), chat.body[key]);
    assert.ok(!memory.raw.includes('RESULT_0 '));
    const [event] = gateway.metrics.events().slice(-1);
    assert.equal(event.compacted, true);
    assert.ok(event.after < event.before / 2);
    assert.ok(event.parts.shrunk > 0);
  });
}

test('a memory request that does not fit its chat goes out as it came', async () => {
  const { path, write } = apis.responses;
  const { send, lines } = await setup();
  const steps = story(2);
  await send(path, write(steps, false), 'main_turn');
  const memory = write([...steps, ...remembering], true);
  const other = change => { const copy = structuredClone(memory); change(copy); return copy; };
  const cases = [
    ['the chat is not known', memory, 'chat-2'],
    ['the chat moved to another model', { ...memory, model: 'gpt-6.2-sol' }],
    ['its messages differ from the chat', other(({ input }) => { input[1].content[0].text = 'Fix the shop'; })],
    ['its messages differ from the chat', write(steps, true)],
    ['its instructions differ from the chat', other(({ input }) => { input[0].content = 'OTHER RULES'; })]
  ];
  for (const [reason, body, session] of cases) {
    const { raw } = await send(path, body, 'project_memory_extract', session);
    assert.equal(raw, JSON.stringify(body), reason);
    assert.ok(lines.at(-2).endsWith(`goes out as it came: ${reason}`), `${reason}: ${lines.at(-2)}`);
  }
  // Only the memory's requests are changed.
  const helper = await send(path, memory, 'subagent');
  assert.equal(helper.raw, JSON.stringify(memory));
});

test('the memory keeps its form when the chat goes on meanwhile', async () => {
  const { path, write } = apis.chat;
  const { send } = await setup();
  const first = await send(path, write(story(2), false), 'main_turn');
  const memory = extra => write([...story(2, true), ...remembering, ...extra], true);
  await send(path, memory([]), 'project_memory_extract');
  await send(path, write([...story(2), ['reply', 'All tests pass now'], ['user', 'Now the shop']], false), 'main_turn');
  const second = await send(path, memory(round(0)), 'project_memory_extract');
  assert.deepEqual(second.body.messages.slice(0, first.body.messages.length), first.body.messages);
  assert.deepEqual(second.body.tools, first.body.tools);
});

test('a provider that refuses the changed request gets the one from ZCode', async () => {
  const { path, write } = apis.anthropic;
  const { send, got, gateway } = await setup({ answer: (body, count) => (count === 2 ? 400 : 200) });
  await send(path, write(story(2), false), 'main_turn');
  const memory = write([...story(2, true), ...remembering], true);
  const { status, raw } = await send(path, memory, 'project_memory_extract');
  assert.equal(status, 200);
  assert.equal(got.length, 3);
  assert.equal(raw, JSON.stringify(memory));
  assert.equal(gateway.metrics.events().length, 2, 'it counts once');
});

test('a chat whose last request failed is not used', async () => {
  const { path, write } = apis.responses;
  const { send } = await setup({ answer: (_body, count) => (count === 1 ? 500 : 200) });
  await send(path, write(story(2), false), 'main_turn');
  const memory = write([...story(2, true), ...remembering], true);
  assert.equal((await send(path, memory, 'project_memory_extract')).raw, JSON.stringify(memory));
});

test('three chats are kept, for a quarter of an hour', () => {
  let time = 0;
  const sides = createSideRequests({ now: () => time });
  const format = formatFor('/v1/responses');
  const { write } = apis.responses;
  const keep = session => { const sent = write(story(1), false); sides.keep({ session, provider: 'openai', model: sent.model, items: sent.input, sent }); };
  const reuse = session => sides.reuse({ session, provider: 'openai', model: 'gpt-6-luna', body: write([...story(1), ...remembering], true), format });
  for (const session of ['a', 'b', 'c', 'd']) keep(session);
  assert.equal(reuse('a').reason, 'the chat is not known');
  assert.ok(reuse('b').body);
  time = 14 * 60000;
  keep('b');
  time = 16 * 60000;
  assert.ok(reuse('b').body);
  assert.equal(reuse('c').reason, 'the chat is not known');
});
