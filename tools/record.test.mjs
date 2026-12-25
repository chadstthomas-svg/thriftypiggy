import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { absorb, createRecorder, fromResponses, fromZcode, readChats } from './record.mjs';

// Everything here is made up, in the shape of ZCode's recordings.
const user = content => ({ role: 'user', content });
const call = (id, name, input) => ({ id, name, input, blockIndex: 0 });
const asked = (id, input = {}, content = '') => ({ role: 'assistant', content, toolCalls: [call(id, 'Read', input)] });
const answer = (id, content) => ({ role: 'tool', toolCallId: id, toolName: 'Read', content });
const quiet = { warn() {} };

let clock = 0;
/** One recorded step: the last messages of a chat and where they stand in it. */
function step(history, { keep = 64, source = 'main_turn', session = 'sess_made-up', reply = {}, body = {}, model = 'gpt-6-luna' } = {}) {
  clock += 1;
  const messages = history.slice(-keep);
  return {
    type: 'model_io', sessionId: session, querySource: source, completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString(), requestId: `r${clock}`,
    request: { body, messages, messageCount: history.length, messageOffset: history.length - messages.length },
    model: { providerId: 'openai', modelId: model }, durationMs: 1500,
    response: { toolCalls: [], usage: { inputTokens: 900, cacheReadTokens: 800, outputTokens: 20 }, ...reply }
  };
}
const lines = rows => rows.map(row => `${JSON.stringify(row)}\n`).join('');

function folders(t) {
  const root = mkdtempSync(join(tmpdir(), 'recordings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [from, to] = [join(root, 'rollout'), join(root, 'saved')];
  mkdirSync(from);
  return { from, to, file: join(from, 'model-io-sess_made-up.jsonl') };
}

test('a chat is put together from the last messages of many steps, and only new steps count', async t => {
  const { from, to, file } = folders(t);
  const history = [user('Start')];
  const rows = [];
  for (let turn = 0; turn < 6; turn += 1) {
    history.push(asked(`c${turn}`, { file_path: `f${turn}.js` }), answer(`c${turn}`, `result ${turn}`));
    rows.push(step(history, { keep: 3 }));
  }
  writeFileSync(file, lines(rows.slice(0, 3)));
  const recorder = createRecorder({ from, to, logger: quiet });
  assert.equal(await recorder.pass(), 3);
  assert.equal(await recorder.pass(), 0);
  appendFileSync(file, lines(rows.slice(3)));
  assert.equal(await recorder.pass(), 3);
  const [chat] = readChats(to);
  assert.equal(chat.partial, false);
  assert.deepEqual(chat.messages.map(message => message.tool_call_id ?? message.tool_calls?.[0].id ?? message.content), ['Start', ...Array.from({ length: 6 }, (_, i) => [`c${i}`, `c${i}`]).flat()]);
  assert.equal(chat.messages[1].tool_calls[0].function.arguments, '{"file_path":"f0.js"}');
  // A second copy, as after a restart, changes nothing.
  assert.equal(await createRecorder({ from, to, logger: quiet }).pass(), 0);
});

test('a line that is still being written waits, and a file started over is read from its beginning', async t => {
  const { from, to, file } = folders(t);
  const history = [user('Start'), asked('a')];
  const first = lines([step(history)]);
  writeFileSync(file, first.slice(0, 40));
  const recorder = createRecorder({ from, to, logger: quiet });
  assert.equal(await recorder.pass(), 0);
  writeFileSync(file, first);
  assert.equal(await recorder.pass(), 1);
  history.push(answer('a', 'x'.repeat(2000)));
  writeFileSync(file, lines([step(history)])); // started over, and longer than before
  assert.equal(await recorder.pass(), 1);
  assert.equal(readChats(to)[0].messages.length, 3);
});

test('the reply of the last step is kept, keys are blanked, pictures are left out and other requests are ignored', async t => {
  const { from, to, file } = folders(t);
  const key = `sk-${'a1B2'.repeat(8)}`;
  writeFileSync(file, lines([
    step([user(`my key is ${key}`), asked('p'), { role: 'tool', toolCallId: 'p', content: [{ type: 'text', text: 'see' }, { type: 'image', dataUrl: 'data:image/png;base64,AAAA' }] }], { reply: { text: 'Done', toolCalls: [call('q', 'Bash', { command: `export K=${key}` })] } }),
    step([user('What should this chat be called?')], { source: 'session_title', session: 'sess_title' })
  ]));
  await createRecorder({ from, to, logger: quiet }).pass();
  const chats = readChats(to);
  assert.equal(chats.length, 1);
  const text = JSON.stringify(chats[0].messages);
  assert.ok(!text.includes(key) && !text.includes('AAAA'));
  assert.equal(chats[0].messages[0].content, 'my key is [redacted]');
  assert.equal(chats[0].messages[2].content, 'see\n[picture]');
  assert.equal(chats[0].messages[3].content, 'Done');
  assert.equal(chats[0].messages[3].tool_calls[0].function.arguments, '{"command":"export K=[redacted]"}');
});

test('the start of a long chat is taken from a request that holds all of it', () => {
  const history = [user('First'), asked('a'), answer('a', 'A'), asked('b'), answer('b', 'B'), user('Next'), asked('c'), answer('c', 'C')];
  const wire = [
    { role: 'system', content: 'Rules' }, { role: 'user', content: [{ type: 'input_text', text: 'First' }] },
    { type: 'reasoning' }, { type: 'function_call', call_id: 'a', name: 'Read', arguments: '{}' }, { type: 'function_call_output', call_id: 'a', output: 'A' },
    { type: 'reasoning' }, { type: 'function_call', call_id: 'b', name: 'Read', arguments: '{}' }, { type: 'function_call_output', call_id: 'b', output: 'B' },
    { role: 'user', content: [{ type: 'input_text', text: 'Next' }] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'Looking.' }] }, { type: 'function_call', call_id: 'c', name: 'Read', arguments: '{}' }, { type: 'function_call_output', call_id: 'c', output: 'C' }
  ];
  const chat = absorb({ id: 'sess_made-up', part: 1, messages: [] }, step(history, { keep: 3, body: { input: wire } }));
  const all = [...chat.head, ...chat.messages.slice(chat.from)];
  assert.deepEqual(all.map(message => message.content), ['Rules', 'First', '', 'A', '', 'B', 'Next', '', 'C']);
  assert.equal(chat.system, 'Rules');
  assert.equal(fromResponses(wire).at(-2).content, 'Looking.');
});

test('who answered each step is noted, also for steps an older version had saved without', async t => {
  const { from, to, file } = folders(t);
  const history = [user('First'), asked('a'), answer('a', 'A')];
  const wire = [{ role: 'user', content: 'First' }, { type: 'function_call', call_id: 'a', name: 'Read', arguments: '{}' }, { type: 'function_call_output', call_id: 'a', output: 'A' }];
  const rows = [step(history, { keep: 2, model: 'gpt-6.2-sol', reply: { text: 'Hm', toolCalls: [call('b', 'Read', {})] }, body: { input: wire, reasoning: { effort: 'max' } } })];
  history.push(asked('b', {}, 'Hm'), answer('b', 'B'));
  rows.push(step(history, { keep: 2, reply: { text: 'Done' } }));
  writeFileSync(file, lines(rows));
  await createRecorder({ from, to, logger: quiet }).pass();
  const [chat] = readChats(to);
  assert.deepEqual(chat.steps.map(({ model, effort, input, cached, reply }) => [model, effort, input, cached, chat.messages[reply].content]), [['gpt-6.2-sol', 'max', 900, 800, 'Hm'], ['gpt-6-luna', '', 900, 800, 'Done']]);

  const path = join(to, 'sess_made-up.json');
  const { steps: _steps, ...older } = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify(older));
  assert.equal(await createRecorder({ from, to, logger: quiet }).pass(), 2);
  assert.deepEqual(readChats(to)[0].steps, chat.steps);
});

test('a helper has a chat of its own', async t => {
  const { from, to, file } = folders(t);
  writeFileSync(file, lines([step([user('Main')], { reply: { text: 'ok' } }), step([user('Mixed in')], { source: 'subagent' })]));
  writeFileSync(join(from, 'model-io-sess_subagent_agent_1.jsonl'), lines([step([user('Look this up')], { source: 'subagent', session: 'sess_subagent_agent_1', reply: { text: 'Found' } })]));
  await createRecorder({ from, to, logger: quiet }).pass();
  assert.deepEqual(readChats(to).map(({ kind, messages }) => [kind, messages[0].content]).sort(), [['chat', 'Main'], ['helper', 'Look this up']]);
});

test('a history that ZCode has rewritten is saved beside the old one', async t => {
  const { from, to, file } = folders(t);
  const long = [user('Start'), ...Array.from({ length: 30 }, (_, i) => user(`message ${i}`))];
  writeFileSync(file, lines([step(long), step([user('Summary of it all'), user('Go on')])]));
  await createRecorder({ from, to, logger: quiet }).pass();
  assert.deepEqual(readdirSync(to).sort(), ['sess_made-up.2.json', 'sess_made-up.json']);
  assert.deepEqual(readChats(to).map(chat => chat.messages.length).sort((a, b) => a - b), [2, 31]);
});

test('a chat not added to for long enough is deleted', async t => {
  const { from, to, file } = folders(t);
  writeFileSync(file, lines([step([user('Old')])]));
  const recorder = createRecorder({ from, to, days: 30, logger: quiet });
  await recorder.pass();
  mkdirSync(join(to, 'answers'));
  const kept = ['sess_made-up.json', join('answers', 'one.json')].map(name => join(to, name));
  writeFileSync(kept[1], '{}');
  assert.equal(recorder.prune(), 0);
  assert.ok(kept.every(path => existsSync(path)));
  const long = new Date(Date.now() - 31 * 86400000);
  for (const path of kept) utimesSync(path, long, long);
  assert.equal(recorder.prune(), 1);
  assert.ok(!kept.some(path => existsSync(path)));
});

test('a message of each kind in the form of the chat completions API', () => {
  assert.deepEqual(fromZcode({ role: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'Shown' }] }), { role: 'assistant', content: 'Shown' });
  assert.deepEqual(fromZcode({ role: 'tool', toolCallId: 'x', content: 'out' }), { role: 'tool', tool_call_id: 'x', content: 'out' });
});
