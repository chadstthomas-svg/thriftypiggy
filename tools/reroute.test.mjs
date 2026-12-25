import assert from 'node:assert/strict';
import test from 'node:test';
import { actionsOf, compare, nextStep, overlap, report, run, situationOf, spent, spread, stepsOf, toResponses } from './reroute.mjs';
import { candidate } from './score.mjs';

const call = (name, input, id = 'c') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(input) } });
const does = (...calls) => ({ role: 'assistant', content: '', tool_calls: calls });

test('what a step does, in short', () => {
  assert.deepEqual(actionsOf(does(call('Read', { file_path: 'C:\\Work\\a.js', offset: 3 }), call('Bash', { command: 'cd /x && git status --short' }), call('DeferredToolCall', { name: 'search', input: {} }), call('TodoWrite', { todos: [] }))),
    ['Read c:/work/a.js', 'Bash git status', 'DeferredToolCall search', 'TodoWrite']);
  assert.deepEqual(actionsOf({ content: 'Done' }), ['answer']);
});

test('the same action, one that came soon after, or something else', () => {
  const real = does(call('Read', { file_path: '/a.js' }));
  assert.equal(compare(real, does(call('Bash', { command: 'ls' }), call('Read', { file_path: '/A.js' }))), 'same');
  assert.equal(compare(real, does(call('Read', { file_path: '/b.js' })), [does(call('Read', { file_path: '/b.js' }))]), 'soon');
  assert.equal(compare(real, does(call('Read', { file_path: '/b.js' }))), 'other');
  assert.equal(compare(real, { content: 'Done' }, [{ content: 'Done' }]), 'other', 'stopping early is not the same');
  assert.equal(compare(real, { content: 'Done' }), 'other');
  assert.equal(compare({ content: 'All good' }, { content: 'Finished' }), 'same');
});

const messages = [
  { role: 'user', content: 'Fix it' }, does(call('Read', { file_path: '/a.js' }, 'one'), call('Bash', { command: 'ls' }, 'two')),
  { role: 'tool', tool_call_id: 'one', content: 'A' }, { role: 'tool', tool_call_id: 'two', content: '' }, does(call('Edit', { file_path: '/a.js' }, 'three')), { role: 'tool', tool_call_id: 'three', content: 'ok' }, { role: 'assistant', content: 'Done' }
];
const chat = (provider = 'openai') => ({ name: 'sess_x', system: 'Rules', tools: [{ name: 'Edit', description: 'd', input_schema: { type: 'object' } }], messages, steps: [1, 4, 6].map(reply => ({ reply, model: 'gpt-6.2-sol', provider, effort: 'high' })) });

test('steps of one model, with what came before, from chats that went to OpenAI only', () => {
  assert.equal(situationOf(messages, 4), 'after Bash');
  assert.deepEqual(stepsOf([chat(), chat('minimax')], 'gpt-6.2-sol').map(({ reply, situation }) => [reply, situation]), [[4, 'after Bash'], [6, 'after Edit']]);
  const steps = ['a', 'b'].flatMap(name => { const one = {}; return Array.from({ length: 10 }, (_, at) => ({ chat: one, id: `${name}${at}` })); });
  const ids = runs => runs.map(run => run.map(step => step.id).join(' '));
  assert.deepEqual(ids(spread(steps, 100, 4)), ['a0 a1 a2 a3', 'a4 a5 a6 a7', 'a8 a9', 'b0 b1 b2 b3', 'b4 b5 b6 b7', 'b8 b9']);
  assert.deepEqual(ids(spread(steps, 8, 4)), ['a4 a5 a6 a7', 'b4 b5 b6 b7']);
});

test('both models get the same chat, up to the step and no further', async () => {
  const asked = [];
  const ask = async ({ model }, request) => { asked.push([model, request]); return { reply: model === 'cheap' ? { content: 'Done' } : does(call('Edit', { file_path: '/a.js' })), usage: {} }; };
  const { results } = await run([stepsOf([chat()], 'gpt-6.2-sol')], { tried: { model: 'cheap' }, control: { model: 'big' }, way: await candidate('none'), ask, atOnce: 1 });
  const [yes, no] = [{ verdict: 'same', overlap: 1 }, { verdict: 'other', overlap: 0 }];
  assert.deepEqual(results, [{ situation: 'after Bash', tried: no, control: yes }, { situation: 'after Edit', tried: yes, control: no }]);
  assert.deepEqual(asked[0][1], asked[1][1]);
  assert.deepEqual(asked[0][1].messages, [{ role: 'system', content: 'Rules' }, ...messages.slice(0, 4)]);
  assert.match(report(results, { tried: 'cheap', control: 'big' }), /done soon\s+50% \(1 of 2\)\s+50% \(1 of 2\)/);
});

test('a step that one of them failed at does not count for it', async () => {
  const lines = [];
  const ask = async ({ model }) => { if (model === 'cheap') throw new Error('HTTP 500'); return { reply: {}, usage: {} }; };
  const { results } = await run([stepsOf([chat()], 'gpt-6.2-sol').slice(0, 1)], { tried: { model: 'cheap' }, control: { model: 'big' }, way: await candidate('none'), ask, onStep: line => lines.push(line) });
  assert.deepEqual(lines, ['cheap: HTTP 500']);
  assert.match(report(results, { tried: 'cheap', control: 'big' }), /done soon\s+-\s+0% \(0 of 1\)/);
});

test('of several things at once, the share that was really done', () => {
  const read = (...files) => does(...files.map(file => call('Read', { file_path: file })));
  assert.equal(overlap(read('a', 'b'), read('b', 'c', 'x', 'y'), [read('c')]), 0.5);
  assert.equal(overlap(read('a'), { content: 'Done' }, [{ content: 'Done' }]), 0);
});

test('what a cheaper model could save leaves out new text', () => {
  const { steps, text, again, replies } = spent([{ input: 100000, cached: 90000, output: 500 }, { input: 110000, cached: 100000, output: 500 }], [8, 0.4, 10, 40]);
  assert.deepEqual([steps, text, again, replies].map(value => Number(value.toFixed(4))), [2, 0.2, 0.076, 0.04]);
});

test('at the limit only the cheaper model goes on', async () => {
  const steps = stepsOf([chat()], 'gpt-6.2-sol');
  const ask = async () => ({ reply: {}, usage: {} });
  const { results, stopped, cost } = await run([steps, steps], { tried: { model: 'cheap' }, control: { model: 'big' }, way: await candidate('none'), ask, atOnce: 1, costOf: ({ model }) => (model === 'big' ? 1 : 0), most: 3 });
  assert.deepEqual([results.map(result => Boolean(result.control)), results.every(result => result.tried), stopped, cost], [[true, true, true, false], true, true, 3]);
});

test('a request in the form of each API', async () => {
  const sent = [];
  const request = { messages: [{ role: 'system', content: 'Rules' }, ...messages.slice(0, 4)], tools: chat().tools, effort: 'high' };
  const openai = async (url, { body, headers }) => { sent.push([url, headers.authorization, JSON.parse(body)]); return Response.json({ output: [{ type: 'reasoning' }, { type: 'function_call', call_id: 'x', name: 'Edit', arguments: '{"file_path":"/a.js"}' }], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens: 2 } }); };
  const answer = await nextStep({ model: 'gpt-6-luna', key: 'k' }, request, openai);
  assert.deepEqual([actionsOf(answer.reply), answer.usage], [['Edit /a.js'], { input: 10, cached: 4, written: 0, output: 2 }]);
  const [[url, key, body]] = sent;
  assert.deepEqual([url, key, body.store, body.reasoning, body.tools[0].name, body.tools[0].parameters], ['https://api.openai.com/v1/responses', 'Bearer k', false, { effort: 'high' }, 'Edit', { type: 'object' }]);
  assert.deepEqual(toResponses(request.messages).map(item => item.type ?? item.role), ['developer', 'user', 'function_call', 'function_call', 'function_call_output', 'function_call_output']);
  const mac = await nextStep({ own: true, model: 'q', baseUrl: 'http://mac/v1', headers: { 'x-ledger': 'off' } }, request, async (to, { body: text, headers }) => { sent.push([to, headers['x-ledger'], JSON.parse(text)]); return Response.json({ choices: [{ message: { content: 'Done' } }] }); });
  assert.deepEqual(actionsOf(mac.reply), ['answer']);
  assert.deepEqual([sent[1][0], sent[1][1], sent[1][2].tools[0].function.name], ['http://mac/v1/chat/completions', 'off', 'Edit']);
});
