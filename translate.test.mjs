import assert from 'node:assert/strict';
import test from 'node:test';
import { asStream, createAnswer, createReader, effortFor, forOpenai, fromChat, toChat } from './translate.mjs';
import { isToolMedia } from './shim.mjs';

const text = words => [{ type: 'input_text', text: words }];
const call = (id, name = 'Read', args = '{}') => ({ type: 'function_call', call_id: id, name, arguments: args });
const result = (id, output = 'ok') => ({ type: 'function_call_output', call_id: id, output });
const says = words => ({ role: 'assistant', content: [{ type: 'output_text', text: words }] });
const PICTURE = 'data:image/png;base64,AAAA';

/** Answers of a model, as a stream of chat completions, and what comes of them. */
function answerTo(chunks, options = { model: 'auto', from: 'mac|qwen' }) {
  const answer = createAnswer(options);
  const events = [...chunks.flatMap(chunk => answer.push(chunk)), ...answer.end()];
  return { answer, events, response: events.at(-1).response, types: events.map(event => event.type) };
}
const piece = (delta, finish = null) => ({ choices: [{ delta, finish_reason: finish }] });

test('a chat with calls, results and pictures in the words of the other API', () => {
  const { messages, ...rest } = toChat({
    instructions: 'Rules', stream: true, max_output_tokens: 128000, reasoning: { effort: 'max' }, store: false, include: ['reasoning.encrypted_content'], tool_choice: 'auto',
    tools: [{ type: 'function', name: 'Read', description: 'reads', parameters: { type: 'object' } }, { type: 'web_search' }],
    input: [
      { role: 'developer', content: 'More rules' }, { role: 'user', content: [...text('Look'), { type: 'input_image', image_url: PICTURE }] },
      { type: 'reasoning', encrypted_content: 'gAAAA-from-openai', summary: [] }, says('Reading both.'), call('a'), call('b', 'Shot'),
      result('a'), result('b', [{ type: 'input_text', text: 'shot' }, { type: 'input_image', image_url: PICTURE }]), says('Now one more.'), call('c'), result('c', ''), { role: 'user', content: text('Thanks') }
    ]
  }, { model: 'q', levels: ['low', 'high', 'xhigh'], most: 32000 });
  assert.deepEqual(rest, {
    model: 'q', stream: true, stream_options: { include_usage: true }, tool_choice: 'auto', max_completion_tokens: 32000, reasoning_effort: 'xhigh',
    tools: [{ type: 'function', function: { name: 'Read', description: 'reads', parameters: { type: 'object' } } }]
  });
  assert.deepEqual(messages.map(message => message.role), ['system', 'system', 'user', 'assistant', 'tool', 'tool', 'user', 'assistant', 'tool', 'user']);
  assert.deepEqual(messages[2].content, [{ type: 'text', text: 'Look' }, { type: 'image_url', image_url: { url: PICTURE } }]);
  assert.deepEqual([messages[3].content, messages[3].tool_calls.map(({ id }) => id), messages[3].reasoning_content], ['Reading both.', ['a', 'b'], undefined]);
  assert.equal(messages[5].content, 'shot');
  assert.ok(isToolMedia(messages[6]), 'the gateway knows it as a picture from a tool');
  assert.equal(messages[8].content, '(nothing)');
  assert.equal(messages[9].content, 'Thanks');
});

test('thoughts go back to the model that had them, and to no other', () => {
  const { response } = answerTo([piece({ reasoning_content: 'Hm, ' }), piece({ reasoning_content: 'yes.' }), piece({ tool_calls: [{ index: 0, id: 'a', function: { name: 'Read', arguments: '{}' } }] }, 'tool_calls')]);
  const input = [{ role: 'user', content: text('Go') }, ...response.output, result('a')];
  const thoughtsFor = from => toChat({ input }, { model: 'q', from }).messages.find(message => message.tool_calls).reasoning_content;
  assert.equal(thoughtsFor('mac|qwen'), 'Hm, yes.');
  assert.equal(thoughtsFor('minimax|m4'), undefined);
  assert.equal(toChat({ input: [...input, says('Done'), { role: 'user', content: text('Next') }] }, { model: 'q', from: 'mac|qwen' }).messages.find(message => message.tool_calls).reasoning_content, undefined, 'not after the next message');
  assert.deepEqual(forOpenai({ input: [...input, { type: 'reasoning', encrypted_content: 'gAAAA' }] }, 'gpt-6-luna').input.map(item => item.type ?? item.role), ['user', 'function_call', 'function_call_output', 'reasoning']);
  assert.equal(forOpenai({ input: [{ type: 'reasoning', encrypted_content: 'gAAAA' }] }, 'gpt-6-luna', { all: true }).input.length, 0);
});

test('thinking, words and two calls become the events of the Responses API, in order', () => {
  const { events, response, types, answer } = answerTo([
    piece({ role: 'assistant', content: '' }), piece({ reasoning_content: 'Hm' }), piece({ content: 'Read' }), piece({ content: 'ing.' }),
    piece({ tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'Read' } }] }), piece({ tool_calls: [{ index: 0, function: { arguments: '{"f":' } }] }), piece({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }),
    piece({ tool_calls: [{ index: 1, id: 'b', function: { name: 'List', arguments: '' } }] }), piece({}, 'tool_calls'),
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens_details: { reasoning_tokens: 2 } } }
  ]);
  assert.deepEqual(types, [
    'response.created', 'response.in_progress',
    'response.output_item.added', 'response.reasoning_summary_part.added', 'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.done', 'response.reasoning_summary_part.done', 'response.output_item.done',
    'response.output_item.added', 'response.content_part.added', 'response.output_text.delta', 'response.output_text.delta', 'response.output_text.done', 'response.content_part.done', 'response.output_item.done',
    'response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.delta', 'response.output_item.added',
    'response.function_call_arguments.done', 'response.output_item.done', 'response.function_call_arguments.done', 'response.output_item.done', 'response.completed'
  ]);
  assert.deepEqual(events.map(event => event.sequence_number), events.map((_, at) => at));
  assert.deepEqual(response.output.map(item => item.type), ['reasoning', 'message', 'function_call', 'function_call']);
  assert.equal(response.output[1].content[0].text, 'Reading.');
  assert.deepEqual(response.output.slice(2).map(({ call_id: id, name, arguments: args, place }) => [id, name, args, place]), [['a', 'Read', '{"f":1}', undefined], ['b', 'List', '{}', undefined]]);
  assert.deepEqual(response.usage, { input_tokens: 100, input_tokens_details: { cached_tokens: 80 }, output_tokens: 9, output_tokens_details: { reasoning_tokens: 2 }, total_tokens: 109 });
  assert.equal(response.model, 'auto');
  assert.ok(answer.finished);
});

test('calls that all have the same number are still kept apart', () => {
  const { response } = answerTo([piece({ tool_calls: [{ index: 0, id: 'a', function: { name: 'Read', arguments: '{"a":1}' } }] }), piece({ tool_calls: [{ index: 0, id: 'b', function: { name: 'Read', arguments: '{"b":1}' } }] }, 'tool_calls')]);
  assert.deepEqual(response.output.map(item => [item.call_id, item.arguments]), [['a', '{"a":1}'], ['b', '{"b":1}']]);
});

test('nothing counts as shown while a model only thinks, and a failure is told as one', () => {
  const answer = createAnswer({ model: 'auto' });
  answer.push(piece({ reasoning_content: 'Hm' }));
  assert.equal(answer.shown, false);
  answer.push(piece({ content: 'So' }));
  assert.equal(answer.shown, true);
  assert.equal(answer.finished, false);
  const [failed] = answer.fail('The connection broke.');
  assert.deepEqual([failed.type, failed.response.status, failed.response.error.message], ['response.failed', 'failed', 'The connection broke.']);
  assert.deepEqual(createAnswer({ model: 'auto' }).fail('x').map(event => event.type), ['response.created', 'response.in_progress', 'response.failed']);
});

test('an answer that was cut off says so, and a whole one works without a stream', () => {
  assert.deepEqual(answerTo([piece({ content: 'Half' }, 'length')]).response.incomplete_details, { reason: 'max_output_tokens' });
  const whole = fromChat({ choices: [{ message: { role: 'assistant', content: 'Hi', tool_calls: [{ id: 'a', type: 'function', function: { name: 'Read', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 2 } }, { model: 'auto' });
  assert.deepEqual([whole.status, whole.output.map(item => item.type), whole.usage.total_tokens], ['completed', ['message', 'function_call'], 7]);
});

test('events are read whole, however the bytes were cut, and signs of life are skipped', () => {
  const sent = Buffer.from(`: still reading\n\n${asStream([{ type: 'a', word: 'grün' }])}data: {"b":1}\r\n\r\ndata: [DONE]\n\n`);
  const reader = createReader();
  const got = [];
  for (const byte of sent) got.push(...reader.push(Buffer.from([byte])));
  assert.deepEqual([...got, ...reader.end()], [{ type: 'a', word: 'grün' }, { b: 1 }, null]);
});

test('the level of thinking is one the model knows', () => {
  assert.equal(effortFor('max', ['low', 'high', 'xhigh']), 'xhigh');
  assert.equal(effortFor('medium', ['low', 'high']), 'low');
  assert.equal(effortFor('low', ['medium', 'high']), 'medium');
  assert.equal(effortFor('max', null), 'max');
  assert.equal(effortFor(undefined, ['low']), undefined);
});

test('a fixed tool and a wanted form of answer are passed on', () => {
  const chat = toChat({ input: 'Hi', tools: [{ type: 'function', name: 'A', parameters: {} }], tool_choice: { type: 'function', name: 'A' }, parallel_tool_calls: false, text: { format: { type: 'json_schema', name: 'x', schema: {}, strict: true } } }, { model: 'q' });
  assert.deepEqual([chat.messages, chat.tool_choice, chat.parallel_tool_calls, chat.response_format, chat.stream], [[{ role: 'user', content: 'Hi' }], { type: 'function', function: { name: 'A' } }, false, { type: 'json_schema', json_schema: { name: 'x', schema: {}, strict: true } }, false]);
});
