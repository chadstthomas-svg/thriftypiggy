import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCompactor } from './compactor.mjs';
import { noteDown } from './recognise.mjs';
import { formatFor } from './shim.mjs';

// One chat, written down the way ZCode sends it to each kind of provider. Its Anthropic form joins neighbouring
// messages of one side into one, and puts the app's notices at the end of the tool result before them; the others keep them
// apart. Chat completions get the pictures of tool results in a message of the user. Reasoning only ever goes back to its own model.
const words = label => `${label} ${'detail '.repeat(200)}`;
const PICTURE = 'iVBORw0KGgo'.repeat(40);
const NEWS = '<system-reminder>\nThe build in the background is done.\n</system-reminder>';

/** steps: { say, by }, { notice } or { calls: [[id, input, result]] }. A result without text is a picture. */
function chatOf(turns, { ids = index => `call_${'0'.repeat(20)}${index}`, extra = {} } = {}) {
  const steps = [{ by: 'user', say: 'First request' }];
  for (let i = 0; i < turns; i += 1) {
    steps.push({ calls: [[ids(2 * i), { path: `src/${i}.mjs`, limit: 5 }, words(`read ${i}`)], [ids(2 * i + 1), { command: 'ls' }, i === 2 ? null : words(`list ${i}`)]] });
    if (i === 3) steps.push({ notice: NEWS });
    if (i === 1) steps.push({ by: 'assistant', say: 'The port is still open.' }, { by: 'user', say: 'Use port 4821 please' });
    if (extra[i]) steps.push(...extra[i]);
  }
  return steps;
}

const forms = {
  responses: {
    path: '/responses',
    body: (steps, reminder) => ({ model: 'gpt-6.2-sol', input: [{ role: 'system', content: 'SYSTEM_SENTINEL' }, { role: 'user', content: [{ type: 'input_text', text: reminder }] }, ...steps.flatMap(({ by = 'user', notice, say = notice, calls }, index) => (calls ? [
      { type: 'reasoning', id: `rs_${index}`, encrypted_content: 'opaque', summary: [] },
      ...calls.map(([call_id, input]) => ({ type: 'function_call', call_id, name: 'Tool', arguments: JSON.stringify(input) })),
      ...calls.map(([call_id, , result]) => ({ type: 'function_call_output', call_id, output: result ?? [{ type: 'input_image', image_url: `data:image/png;base64,${PICTURE}` }] }))
    ] : [{ role: by, content: [{ type: by === 'user' ? 'input_text' : 'output_text', text: say }] }]))] }),
    ids: body => [body.input.filter(item => item.type === 'function_call').map(item => item.call_id), body.input.filter(item => item.type === 'function_call_output').map(item => item.call_id)]
  },
  chat: {
    path: '/chat/completions',
    body: (steps, reminder) => ({ model: 'qwen4-max', messages: [{ role: 'system', content: 'SYSTEM_SENTINEL' }, { role: 'user', content: reminder }, ...steps.flatMap(({ by = 'user', notice, say = notice, calls }) => (calls ? [
      { role: 'assistant', content: null, reasoning_content: 'hm', tool_calls: calls.map(([id, input]) => ({ id, type: 'function', function: { name: 'Tool', arguments: JSON.stringify(input) } })) },
      ...calls.map(([tool_call_id, , result]) => ({ role: 'tool', tool_call_id, content: result ?? '' })),
      ...[calls.filter(([, , result]) => result === null).flatMap(() => [{ type: 'text', text: 'Tool result media from Tool:' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PICTURE}` } }])].filter(parts => parts.length).map(content => ({ role: 'user', content }))
    ] : [{ role: by, content: say }]))] }),
    ids: body => [body.messages.flatMap(item => item.tool_calls ?? []).map(call => call.id), body.messages.filter(item => item.role === 'tool').map(item => item.tool_call_id)]
  },
  anthropic: {
    path: '/v1/messages',
    body(steps, reminder) {
      const messages = [];
      const add = (role, ...content) => { if (messages.at(-1)?.role === role) messages.at(-1).content.push(...content); else messages.push({ role, content }); };
      add('user', { type: 'text', text: reminder });
      for (const { by, say, notice, calls } of steps) {
        if (notice) { const block = messages.at(-1).content.at(-1); block.content = `${block.content}\n\n${notice}`; continue; }
        if (!calls) { add(by, { type: 'text', text: say }); continue; }
        add('assistant', { type: 'thinking', thinking: 'hm', signature: 's' }, ...calls.map(([id, input]) => ({ type: 'tool_use', id, name: 'Tool', input })));
        add('user', ...calls.map(([tool_use_id, , result]) => ({ type: 'tool_result', tool_use_id, content: result ?? [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PICTURE } }] })));
      }
      return { model: 'MiniMax-M3.1-Flash', system: 'SYSTEM_SENTINEL', messages, max_tokens: 32000 };
    },
    ids: body => ['tool_use', 'tool_result'].map(type => body.messages.flatMap(item => item.content).filter(block => block.type === type).map(block => block.id ?? block.tool_use_id))
  }
};

function setup({ store = null, hold = null } = {}) {
  const seen = { calls: 0, logs: [] };
  const fetchImpl = async (url, { body }) => {
    seen.calls += 1;
    await hold;
    return Response.json(String(url).includes('/compress/') ? { results: { success: true, compressed_prompt: `SHRUNK_${seen.calls}` } } : { choices: [{ message: { content: JSON.stringify({ summary: `SUMMED_${seen.calls} ${JSON.parse(body).messages.at(-1).content.match(/SHRUNK_\d+/g) ?? ''}`, finish_reason: 'stop' }) } }] });
  };
  const config = { scaledownApiKey: 'key', scaledownOrigin: 'http://127.0.0.1', scaledownTimeoutMs: 5000, scaledownRetries: 0, retryDelayMs: 1, compressRate: 0.5, summaryMaxTokens: 4000, chunkChars: 80000, scaledownConcurrency: 3, minArchiveTokens: 500, waitMs: 1000 };
  const logger = { info: line => seen.logs.push(line), warn: line => seen.logs.push(line) };
  const compactor = createCompactor(config, fetchImpl, logger, { compactions: 0, failures: 0, record() {} }, store);
  const send = async (form, steps, { reminder = `You are powered by ${form}`, start = 3000, keep = 600 } = {}) => {
    const { path, body, ids } = forms[form];
    const whole = body(steps, reminder);
    const result = await compactor.apply(whole, formatFor(path), 'p', { start, keep, most: Infinity });
    const [calls, results] = ids(result.body);
    assert.deepEqual([...calls].sort(), [...results].sort(), 'every tool call still has its result');
    return { ...result, whole, text: JSON.stringify(result.body) };
  };
  return { compactor, send, seen };
}
const count = (text, part) => text.split(part).length - 1;
/** Everything but the shrunk parts. */
const beside = body => JSON.stringify((body.input ?? body.messages).filter(item => !JSON.stringify(item).includes('compacted by ScaleDown')));

for (const from of Object.keys(forms)) for (const to of Object.keys(forms).filter(form => form !== from)) {
  test(`a chat that moves from ${from} to ${to} stays shrunk from its first request there`, async () => {
    const { compactor, send, seen } = setup();
    assert.equal((await send(from, chatOf(12))).compacted, false);
    await compactor.idle();
    const { calls } = seen;
    const first = await send(to, chatOf(12));
    assert.ok(first.compacted && first.after < first.before / 2, `${first.before} -> ${first.after}`);
    assert.ok(first.text.includes('SHRUNK_1'));
    assert.equal(count(first.text, `You are powered by ${to}`), 1, 'what is only said to this model is there');
    assert.equal(count(first.text, 'user: Use port 4821 please'), 1, 'what was said is there once');
    assert.equal(count(first.text, 'SYSTEM_SENTINEL'), 1);
    assert.equal(count(first.text, PICTURE), 0, 'a picture that has been shrunk does not come back');
    assert.equal(count(beside(first.body), 'The build in the background'), 0, 'nor does a notice');
    assert.deepEqual((await send(to, chatOf(12))).body, first.body, 'the same request again, so the provider keeps its cache');
    assert.ok((await send(from, chatOf(13))).compacted, 'and it can move back');
    assert.ok((await send(to, chatOf(13))).compacted);
    await compactor.idle();
    assert.equal(seen.calls, calls, 'nothing was shrunk again');

    // It grows on the other side, and moves once more.
    await send(to, chatOf(26));
    await compactor.idle();
    assert.ok(seen.calls > calls);
    const back = await send(from, chatOf(26));
    assert.ok(back.after < back.before / 3, `${back.before} -> ${back.after}`);
    assert.equal(compactor.chats().length, 1, 'the app lists it as one chat');
  });
}

test('words joined to the last shrunk message by another API come right after the shrunk part', async () => {
  // Long enough to be all that stays as it is, so the shrunk part ends right before it, at the results of the last tool
  // calls. Anthropic's form has those results and these words in one message.
  const chat = turns => chatOf(turns, { extra: { 9: [{ by: 'user', say: `NOW_DO_THIS ${'please '.repeat(250)}` }] } });
  const next = (list, role) => list[list.findIndex(item => JSON.stringify(item).includes('compacted by ScaleDown')) + 1]?.[role];
  const { compactor, send: sendIt } = setup();
  const send = (form, steps) => sendIt(form, steps, { keep: 400 });
  await send('responses', chat(10));
  await compactor.idle();
  assert.match(next((await send('responses', chat(10))).body.input, 'content')[0].text, /^NOW_DO_THIS/, 'the shrunk part ends where this test needs it');
  const joined = await send('anthropic', chat(10));
  assert.deepEqual(next(joined.body.messages, 'content').map(block => block.text.slice(0, 11)), ['NOW_DO_THIS']);
  assert.equal(count(joined.text, 'NOW_DO_THIS'), 1);
  for (const turns of [11, 24, 25]) {
    assert.equal(count((await send('anthropic', chat(turns))).text, 'NOW_DO_THIS'), 1, `${turns} turns`);
    await compactor.idle();
  }
});

test('words that are new in the shrunk part survive every later move and shrink', async () => {
  const said = [{ by: 'user', say: 'NEVER_SEEN_BEFORE' }];
  const { compactor, send } = setup();
  await send('responses', chatOf(12));
  await compactor.idle();
  // The app adds a message in the middle of what has been shrunk already.
  const chat = turns => chatOf(turns, { extra: { 4: said } });
  for (const [form, turns] of [['anthropic', 12], ['responses', 12], ['chat', 13], ['anthropic', 24], ['anthropic', 25], ['responses', 25], ['chat', 40], ['chat', 41], ['anthropic', 41]]) {
    const sent = await send(form, chat(turns));
    assert.equal(count(sent.text, 'NEVER_SEEN_BEFORE'), 1, `${form}, ${turns} turns`);
    await compactor.idle();
  }
});

test('another chat is not taken for this one, even when its tool calls have the same ids', async () => {
  const simple = { ids: index => `call_${index}` };
  const { compactor, send } = setup();
  await send('chat', chatOf(12, simple));
  await compactor.idle();
  const other = chatOf(12, simple).map(step => (step.calls ? { calls: step.calls.map(([id, input, result]) => [id, input, result && `other ${result.replaceAll('detail', 'matter')}`]) } : step));
  assert.equal((await send('anthropic', other)).compacted, false);
  // One unknown result is enough: it is nowhere in the shrunk part.
  const branch = chatOf(12).map((step, index) => (index === 6 ? { calls: step.calls.map(([id, ...rest]) => [`${id}_new`, ...rest]) } : step));
  await send('responses', chatOf(12));
  await compactor.idle();
  assert.equal((await send('anthropic', branch)).compacted, false);
  await compactor.idle();
});

test('a chat that moves while it is being shrunk is not shrunk a second time', async () => {
  let go;
  const { compactor, send, seen } = setup({ hold: new Promise(resolve => { go = resolve; }) });
  await send('responses', chatOf(12));
  const { calls } = seen;
  assert.equal((await send('anthropic', chatOf(12))).compacted, false);
  assert.equal(compactor.active(), 1);
  go();
  await compactor.idle();
  assert.equal(seen.calls, calls);
  assert.ok((await send('anthropic', chatOf(12))).compacted);
});

test('pictures of the last shrunk tool results stay out, also when another result came after them', async () => {
  // Every first result is a picture, so wherever the shrunk part ends, one is right there.
  const pictures = chatOf(12).map(step => (step.calls ? { calls: [[...step.calls[0].slice(0, 2), null], [...step.calls[1].slice(0, 2), words('text')]] } : step));
  const { compactor, send } = setup();
  await send('responses', pictures, { start: 2000 });
  await compactor.idle();
  const there = await send('responses', pictures, { start: 2000 });
  assert.ok(there.compacted);
  assert.equal(count((await send('chat', pictures, { start: 2000 })).text, PICTURE), count(there.text, PICTURE));
});

test('news that only reaches a shrunk tool result later is not lost', async () => {
  const { compactor, send } = setup();
  const quiet = chatOf(12).filter(step => !step.notice);
  await send('anthropic', quiet);
  await compactor.idle();
  for (const form of ['anthropic', 'chat', 'responses']) assert.equal(count((await send(form, chatOf(12))).text, 'The build in the background'), 1, form);
});

/** Keeps the shrunk chat that was saved last, the way it goes through a file. */
function storeOf() {
  const store = { saved: null, fresh: () => (store.saved ? [store.saved] : []), save(hash, checkpoint) { store.saved = JSON.parse(JSON.stringify([hash, checkpoint])); }, touch() {} };
  return store;
}

test('chats shrunk by an older version can move too, once they were used again', async () => {
  for (const older of [checkpoint => { delete checkpoint.known; checkpoint.marks = [['old', '']]; }, () => {}]) {
    const store = storeOf();
    const before = setup({ store });
    await before.send('responses', chatOf(12));
    await before.compactor.idle();
    delete store.saved[1].notes;
    older(store.saved[1]);
    const { compactor, send, seen } = setup({ store });
    assert.ok((await send('responses', chatOf(12))).compacted);
    assert.ok(store.saved[1].known.length && !store.saved[1].marks);
    assert.ok((await send('anthropic', chatOf(12))).compacted);
    await compactor.idle();
    assert.equal(seen.calls, 0);
  }
});

test('what an older version took for words of the user after a move goes away, and what the user really wrote stays', async () => {
  const own = { role: 'user', content: 'NEVER_SEEN_BEFORE' };
  const [[, news]] = noteDown([{ role: 'user', content: NEWS }]);
  const [[, picture]] = noteDown([{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${PICTURE}` } }] }]);
  const chat = chatOf(12, { extra: { 4: [{ by: 'user', say: own.content }] } });
  const store = storeOf();
  const before = setup({ store });
  await before.send('anthropic', chat);
  await before.compactor.idle();
  // It noted down neither the notices in tool results nor their pictures …
  delete store.saved[1].notes;
  store.saved[1].known = store.saved[1].known.filter(([, same]) => ![news, picture].includes(same));
  const unused = structuredClone(store.saved);
  // … so after the move they were kept word for word.
  await setup({ store }).send('chat', chat);
  const kept = forms.chat.body(chat, '').messages.slice(2).filter(({ role, content }) => role === 'user' && (Array.isArray(content) || content === NEWS || content === own.content));
  assert.equal(kept.length, 3);
  delete store.saved[1].notes;
  Object.assign(store.saved[1], { kept, known: store.saved[1].known.filter(([, same]) => ![news, picture, noteDown([own])[0][1]].includes(same)) });

  const used = await setup({ store }).send('chat', chat);
  assert.ok(used.compacted);
  assert.deepEqual([PICTURE, 'The build in the background', own.content].map(part => count(beside(used.body), part)), [0, 0, 1]);

  // One that moves only now does not get them back in the first place.
  const moved = await setup({ store: { ...storeOf(), fresh: () => [unused] } }).send('chat', chat);
  assert.ok(moved.compacted);
  assert.deepEqual([PICTURE, 'The build in the background'].map(part => count(beside(moved.body), part)), [0, 0]);
});
