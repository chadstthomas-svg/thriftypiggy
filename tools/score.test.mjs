import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addBack, detailsIn, labelsIn, sameNumber } from './details.mjs';
import { readChats } from './record.mjs';
import { candidate, freeze, isFinal, prepare, remembering, score, shares, STANDINS, table } from './score.mjs';

// A made-up chat whose early tool output holds four facts that the model uses much later.
const COPIED = 'const retryLimit = computeRetryLimit(settings, 4211);';
const FACTS = ['FACT the upload limit is 73519 bytes', 'FACT it lives in storage-layer.mjs', 'FACT call flushPendingWrites first', `${COPIED} // FACT`];
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const turn = (id, output, text = '') => [
  { role: 'assistant', content: text, tool_calls: [call(id, 'Bash', { command: 'run' })] },
  { role: 'tool', tool_call_id: id, content: output }
];
const noise = seed => Array.from({ length: 60 }, (_, line) => `step ${seed} item ${line} finished without anything to report here`).join('\n');

function chat({ readAgain = false } = {}) {
  const messages = [{ role: 'user', content: 'Please look after the uploads.' }];
  // In the middle of long output. It has many odd lines, or the app would single the facts out and keep them by itself.
  const odd = Array.from({ length: 30 }, (_, words) => `odd${' x'.repeat(words + 12)}`).join('\n');
  messages.push(...turn('facts', `${noise('a')}\n${FACTS.join('\n')}\n${odd}`));
  for (let index = 0; index < 24; index += 1) messages.push(...turn(`t${index}`, noise(index)));
  if (readAgain) messages.push(...turn('again', 'the upload limit is 73519 bytes'));
  messages.push({ role: 'assistant', content: 'The limit is 73519, so flushPendingWrites goes into storage-layer.mjs.', tool_calls: [call('edit', 'Edit', { file_path: 'x', old_string: COPIED, new_string: 'y' })] });
  messages.push({ role: 'tool', tool_call_id: 'edit', content: 'done' });
  return { name: 'sess_made-up', messages, system: 'You help with code.' };
}

/** A way of shrinking that writes what `notes` makes of the lines with facts. */
const writing = notes => async (_url, options) => {
  const { context, messages } = JSON.parse(options.body);
  const found = notes((context ?? messages.at(-1).content).split('\n').filter(line => line.includes('FACT'))) || '(nothing)';
  return Response.json(context !== undefined ? { results: { success: true, compressed_prompt: found } } : { choices: [{ message: { content: JSON.stringify({ summary: found, finish_reason: 'stop' }) } }] });
};
const FINDS = writing(lines => lines.join('\n'));

const { config: small } = await candidate('none', { start: 20000, keep: 2000 });
small.minArchiveTokens = 2000;
const way = (fetchImpl, more = {}) => [{ config: small, fetchImpl, meter: { ms: 0, asked: 0 }, provider: null, ...more }];

test('what is counted as a detail', () => {
  const found = detailsIn('Set maxRetryCount to 250 in retry-policy.mjs, see .card-title and SHARED_LIMIT; 100 times, 1,500 ms, v2.');
  assert.deepEqual([...found], [['retry-policy.mjs', 'files'], ['250', 'numbers'], ['1500', 'numbers'], ['maxRetryCount', 'names'], ['.card-title', 'names'], ['SHARED_LIMIT', 'names']]);
});

test('a number only counts beside a word it had', () => {
  const original = labelsIn('the upload limit is 73519 bytes\n8123');
  assert.ok(sameNumber('73519', labelsIn('Values: upload limit 73519'), original));
  assert.ok(!sameNumber('73519', labelsIn('4211, 73519, 990'), original));
  assert.ok(sameNumber('8123', labelsIn('4211, 8123'), original), 'it never had a word');
});

test('a way that keeps what is needed again scores above no model at all', async () => {
  const { places, chats } = await score([chat()], { none: way(STANDINS.none), finds: way(FINDS) });
  assert.equal(places, 1);
  const { none: [none], finds: [finds] } = chats[0].results;
  for (const kind of ['numbers', 'files', 'names', 'lines']) {
    assert.ok(none[kind].needed > 0, `${kind} needed`);
    assert.equal(finds[kind].needed, none[kind].needed, `${kind}: both are asked for the same`);
    assert.equal(finds[kind].kept, finds[kind].needed, `${kind} found`);
    assert.equal(none[kind].kept, 0, `${kind} lost`);
  }
  assert.equal(finds.madeUp + none.madeUp, 0);
  assert.match(table(chats), /numbers, with a word \(\d+\)\s+0%\s+100%/);
});

test('a bare list of numbers does not count, and what was never in the chat is made up', async () => {
  const { chats } = await score([chat()], { bare: way(writing(() => '73519, 4211')), wrong: way(writing(lines => `${lines.join('\n')}\nit calls inventedHelper with 98765`)) });
  const { bare: [bare], wrong: [wrong] } = chats[0].results;
  assert.equal(bare.numbers.kept, 0);
  assert.equal(bare.madeUp, 0);
  assert.equal(wrong.madeUp, 2);
});

test('what the chat had to read a second time is shown by itself', async () => {
  const [once, twice] = await Promise.all([{}, { readAgain: true }].map(async options => (await score([chat(options)], { finds: way(FINDS) })).chats[0].results.finds[0].again));
  assert.deepEqual([once, twice], [{ needed: 0, kept: 0 }, { needed: 1, kept: 1 }]);
});

test('every chat counts the same, and several runs show their range', () => {
  const result = (kept, needed) => ({ numbers: { kept, needed } });
  const chats = [{ results: { a: [result(1, 1), result(0, 1)] } }, { results: { a: [result(0, 100), result(50, 100)] } }];
  assert.deepEqual(shares(chats, 'a', ({ numbers }) => numbers.kept / numbers.needed), [0.5, 0.25]);
});

test('a chat only goes to a provider it has used', async () => {
  let asked = 0;
  const luna = way(async (...call) => { asked += 1; return FINDS(...call); }, { provider: 'openai' });
  const other = { ...chat(), steps: [{ provider: 'minimax' }] };
  assert.deepEqual(await score([other, chat()], { luna }), { places: 0, chats: [], skipped: ['sess_made-up', 'sess_made-up'] });
  assert.equal(asked, 0);
  assert.equal((await score([{ ...chat(), steps: [{ provider: 'openai' }] }], { luna })).places, 1);
});

test('what the tool list names is not counted as forgotten', async () => {
  const tools = [{ type: 'function', name: 'Bash', parameters: { type: 'object', properties: { run_in_background: { type: 'boolean' } } } }];
  const made = chat();
  made.messages[2] = { ...made.messages[2], content: `${made.messages[2].content}\nrun_in_background` };
  made.messages.push({ role: 'assistant', content: 'Use run_in_background.' });
  const needed = async one => (await score([one], { none: way(STANDINS.none) })).chats[0].results.none[0].names.needed;
  assert.equal(await needed({ ...made, tools }), await needed(made) - 1);
});

test('a pick by chance is about as long as a model would write, and always the same', async () => {
  const text = Array.from({ length: 4000 }, (_, at) => `line ${at} of a long log`).join('\n');
  const ask = async body => (await (await STANDINS.random('', { body: JSON.stringify(body) })).json());
  const half = (await ask({ context: text })).results.compressed_prompt;
  const summary = JSON.parse((await ask({ messages: [{ content: text }] })).choices[0].message.content).summary;
  assert.ok(half.length > text.length * 0.45 && half.length <= text.length / 2);
  assert.ok(summary.length > 7000 && summary.length <= 8000);
  assert.equal((await ask({ context: text })).results.compressed_prompt, half);
});

test('a way that fails is reported and its places are left out for all', async () => {
  const { places, chats } = await score([chat()], { none: way(STANDINS.none), broken: way(async () => Response.json({}, { status: 402 })) });
  assert.equal(places, 0);
  assert.equal(chats[0].results.broken[0].failures, 1);
  assert.match(table(chats), /No shrink worked/);
});

test('answers are kept, so that nothing is asked twice, but every run asks for itself', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'answers-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  let asked = 0;
  const fetchImpl = async () => { asked += 1; return asked === 1 ? Response.json({}, { status: 500 }) : Response.json({ asked }); };
  const get = async run => (await remembering(fetchImpl, { folder, name: 'a', run })('http://x/y', { body: '{}' }));
  assert.equal((await get(1)).status, 500);
  assert.deepEqual([await (await get(1)).json(), await (await get(1)).json(), await (await get(2)).json()], [{ asked: 2 }, { asked: 2 }, { asked: 3 }]);
  assert.equal(readdirSync(folder).length, 2);
});

test('a frozen copy stays as it is', t => {
  const folder = mkdtempSync(join(tmpdir(), 'frozen-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const save = content => writeFileSync(join(folder, 'sess_a.json'), JSON.stringify({ messages: [{ role: 'user', content }] }));
  save('then');
  const place = freeze(folder);
  save('now');
  assert.equal(readChats(place)[0].messages[0].content, 'then');
  assert.equal(readChats(folder).length, 1);
});

test('both halves of the chats are used, and a later part stays with its chat', () => {
  const names = Array.from({ length: 40 }, (_, at) => `sess_${at}`);
  assert.ok(names.filter(isFinal).length > 10 && names.filter(isFinal).length < 30);
  assert.ok(names.every(name => isFinal(name) === isFinal(`${name}.2`)));
});

test('a chat that starts in its middle, or has a call without a result, can still be shrunk', () => {
  const [first] = turn('a', 'x');
  const items = prepare({ messages: [first, { role: 'user', content: 'go on' }, { role: 'assistant', content: 'ok' }], system: 'Rules' });
  assert.deepEqual(items.map(message => message.role), ['system', 'user', 'assistant', 'user', 'assistant']);
  assert.equal(items[2].tool_calls, undefined);
});

test('the ScaleDown key goes to ScaleDown only', async () => {
  const env = { SCALEDOWN_API_KEY: 'made-up-key' };
  const keyFor = async name => (await candidate(name, { env })).config.scaledownApiKey;
  assert.equal(await keyFor('http://127.0.0.1:9000'), 'local');
  assert.equal((await candidate('http://127.0.0.1:9000+check', { env })).config.scaledownOrigin, 'http://127.0.0.1:9000');
  assert.equal(await keyFor('https://evilscaledown.ai'), 'local');
  assert.equal(await keyFor('scaledown+check'), 'made-up-key');
  await assert.rejects(candidate('scaledown', { env: {} }), /No ScaleDown key/);
});

test('names and values the model used itself are put back, the newest first and only so many', () => {
  const source = [
    'user: use strangerName please', 'assistant: The upload limit is 73519, so I call flushPendingWrites.',
    'tool call Edit: {"file_path":"C:\\\\work\\\\new_store.mjs","old_string":"a\\nconst retryLimit = 4211;"}', 'tool result: someOtherName 5550'
  ].join('\n\n');
  const notes = addBack(source, 'It calls flushPendingWrites.');
  assert.equal(notes, 'It calls flushPendingWrites.\nNames used there: new_store.mjs, retryLimit\nValues used there: The upload limit is 73519; const retryLimit = 4211');
  assert.equal(addBack(source, notes), notes, 'nothing is missing any more');
  const many = `assistant: ${Array.from({ length: 500 }, (_, at) => `someLongName${at}`).join(' ')}`;
  const back = addBack(many, 'x');
  assert.ok(back.length < 1600 && back.includes('someLongName499') && !back.includes('someLongName0,'));
});
