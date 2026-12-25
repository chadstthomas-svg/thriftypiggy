import assert from 'node:assert/strict';
import test from 'node:test';
import { createCompactor } from './compactor.mjs';
import { loadConfig } from './server.mjs';
import { ARCHIVE_HEADER, formatFor } from './shim.mjs';

// What is quoted word for word when a chat is shrunk. The rest of shrinking is tested in server.test.mjs.
const quiet = { info() {}, warn() {} };
const plan = { start: 20000, keep: 600, most: Infinity };
const notice = (words, size) => `<system-reminder>\n${words} ${'n'.repeat(size)}\n</system-reminder>`;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

// The way ZCode writes to MiniMax: tool results, its own notices and what the user typed all share one message.
function chat(turns) {
  const text = words => ({ type: 'text', text: words });
  const messages = [{ role: 'user', content: [text('First request')] }];
  for (const turn of range(0, turns - 1)) {
    const wish = turn % 10 !== 1 ? [] : [text(turn === 1 ? `${notice('LONG', 3000)}\nWISH_1` : `WISH_${turn}`)];
    messages.push({ role: 'assistant', content: [text(`REPLY_${turn} ${'r'.repeat(900)}`), { type: 'tool_use', id: `t${turn}`, name: 'Read', input: {} }] });
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${turn}`, content: `RESULT_${turn} ${'detail '.repeat(200)}` }, text(notice(`NEWS_${turn}`, 900)), ...wish, text(notice(`The TodoWrite tool hasn't been used recently. ROUTINE_${turn}`, 1000))] });
  }
  return messages;
}

function setup({ store, summary = () => 'MERGED' } = {}) {
  const asked = [];
  const fetchImpl = async (_url, { body }) => {
    const { context, messages } = JSON.parse(body);
    asked.push(context ?? messages.at(-1).content);
    return Response.json(context ? { results: { success: true, compressed_prompt: 'DIGEST' } } : { choices: [{ message: { content: JSON.stringify({ summary: summary() }) } }] });
  };
  const compactor = createCompactor(loadConfig({ SCALEDOWN_API_KEY: 'k', SCALEDOWN_MIN_ARCHIVE_TOKENS: '500' }), fetchImpl, quiet, { compactions: 0, failures: 0, record() {} }, store);
  const send = async messages => (await compactor.apply({ model: 'm', messages }, formatFor('/v1/messages'), 'minimax', plan)).body.messages;
  /** Shrinks a chat and gives what then stands for its older part: what is quoted, and the text from ScaleDown. */
  const shrink = async messages => {
    await send(messages);
    await compactor.idle();
    const parts = (await send(messages)).flatMap(message => message.content).map(part => part.text ?? '').filter(part => part.startsWith(ARCHIVE_HEADER));
    assert.equal(parts.length, 1);
    const [, quotes, digest] = /verbatim and in order:\n([\s\S]*?)\n\nTool activity, condensed:\n([\s\S]*)$/.exec(parts[0]);
    return { quotes, digest, turns: kind => [...quotes.matchAll(new RegExp(`\\b${kind}_(\\d+)`, 'g'))].map(match => Number(match[1])) };
  };
  return { asked, compactor, send, shrink };
}

const memory = () => { const saved = new Map(); return { saved, fresh: () => [...saved], save: (key, checkpoint) => saved.set(key, structuredClone(checkpoint)), touch() {} }; };

test('what the user wrote is quoted first, then the replies, then what the app added, and of its routine reminders only the newest counts', async () => {
  const { asked, compactor, shrink } = setup();
  const { quotes, turns } = await shrink(chat(30));
  assert.deepEqual(turns('WISH'), [1, 11, 21], 'also when a long notice stood in the same text');
  assert.deepEqual(turns('REPLY'), range(0, 28), 'the last turn is still in the chat itself');
  const news = turns('NEWS');
  assert.ok(news.length > 5 && news.length < 29);
  assert.deepEqual(news, range(29 - news.length, 28), 'the newest ones, as far as there is room');
  assert.deepEqual(turns('ROUTINE'), []);
  assert.ok(quotes.length <= 41000);

  const order = [...quotes.matchAll(/\b(REPLY|NEWS|WISH)_(\d+)/g)].map(([, kind, turn]) => Number(turn) * 3 + ['REPLY', 'NEWS', 'WISH'].indexOf(kind));
  assert.deepEqual(order, order.toSorted((one, other) => one - other), 'and all of it stands in the order of the chat');

  const condensed = asked.join('\n');
  for (const word of ['NEWS_0', 'ROUTINE_28', 'LONG', 'RESULT_0']) assert.ok(condensed.includes(`${word} `), `${word} went to ScaleDown`);
  assert.equal(condensed.match(/ROUTINE_/g).length, 1);
  assert.ok(!/WISH_|REPLY_/.test(condensed));
  assert.equal(compactor.chats()[0].first, 'user: WISH_1', 'the app names a chat by what its user wrote');
});

test('merging shrunk parts keeps what the user wrote, also where an older version quoted it in one piece with a notice', async () => {
  const store = memory();
  await setup({ store }).shrink(chat(30));
  for (const checkpoint of store.saved.values()) checkpoint.segments[0].quotes.unshift(`user: ${notice('OLD_NEWS', 1500)}\nOLD_WISH`);
  const { quotes, digest, turns } = await setup({ store }).shrink(chat(60));
  assert.match(digest, /^MERGED/);
  assert.match(quotes, /^user: OLD_WISH$/m);
  assert.ok(!quotes.includes('OLD_NEWS'));
  assert.deepEqual(turns('WISH'), [1, 11, 21, 31, 41, 51]);
  const replies = turns('REPLY');
  assert.ok(replies.length > 30);
  assert.deepEqual(replies, range(59 - replies.length, 58), 'the newest replies take the room that is left');
  assert.deepEqual(turns('NEWS'), []);
});

// Reads and changes files, and runs a command now and then. `paths` is asked for the file of each turn.
const work = (turns, paths) => [{ role: 'user', content: 'Go' }, ...range(0, turns - 1).flatMap(turn => {
  const [name, input] = turn % 5 === 4 ? ['Bash', { command: `npm run step-${turn}` }] : turn % 5 === 3 ? ['Edit', { old_string: 'a "file_path":"C:\\\\not\\\\this.mjs" b', new_string: 'c', file_path: paths(turn) }] : ['Read', { file_path: paths(turn), limit: 40 }];
  return [
    { role: 'assistant', content: [{ type: 'tool_use', id: `w${turn}`, name, input }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `w${turn}`, content: `RESULT_${turn} ${'detail '.repeat(400)}` }] }
  ];
})];

test('every file a chat worked with is listed once by its folder, and a call that only names one is not kept as well', async () => {
  const store = memory();
  const shrinkWith = async messages => {
    const { compactor, send } = setup({ store });
    await send(messages);
    await compactor.idle();
    return { parts: (await send(messages)).flatMap(message => message.content).map(part => part.text ?? '').filter(part => part.startsWith(ARCHIVE_HEADER)), shown: compactor.chat(compactor.chats()[0].id) };
  };
  const listOf = part => /\n\nFiles in that part:\n([\s\S]*?)\n\nTool activity, condensed:\n/.exec(part)?.[1].split('\n');
  // Turns 3 and 8 change a file: that of turn 3 was read before, in the other way to write its folder.
  const paths = turn => (turn === 0 ? 'C:/code/app/one.mjs' : turn === 3 ? 'C:\\code\\app\\one.mjs' : turn < 30 ? `C:\\code\\app\\file-${turn % 9}.mjs` : turn < 33 ? 'C:\\code\\app\\one.mjs' : `C:\\code\\site\\page-${turn % 4}.html`);
  const first = await shrinkWith(work(30, paths));
  assert.equal(first.parts.length, 1);
  const list = listOf(first.parts[0]);
  assert.equal(list.length, 2, 'one line for what was changed and one for what was only read');
  assert.match(list[0], /^changed in C:\\code\\app: .*\bone\.mjs\b/);
  assert.match(list[1], /^only read in C:\\code\\app: file-/);
  const names = list.join(', ').match(/[\w-]+\.mjs/g);
  assert.equal(names.length, new Set(names).size);
  assert.deepEqual(names.toSorted(), [...new Set(names)].toSorted());
  assert.ok(!first.parts[0].includes('this.mjs'), 'a name inside of a text is not a file of the chat');
  assert.ok(!/tool call (?:Read|Edit)/.test(first.parts[0]));
  assert.match(first.parts[0], /tool call Bash: \{"command":"npm run step-4"\}/);
  assert.deepEqual(first.shown[0].touched, list, 'the app shows the same');

  // The next part lists only what is new; when parts are merged, so are their lists.
  const second = await shrinkWith(work(60, paths));
  const lists = second.parts.map(listOf);
  if (second.parts.length > 1) {
    assert.deepEqual(lists[0], list);
    assert.ok(!lists[1].join().includes('one.mjs'));
  }
  const all = lists.flat().join(', ');
  for (const name of [...names, 'page-0.html', 'page-1.html']) assert.ok(all.includes(name), name);
});

test('the list of files has a limit, and files used lately and changed ones go first', async () => {
  const { compactor, send } = setup();
  const long = turn => `/srv/${'deep/'.repeat(12)}folder-${turn}/${'x'.repeat(60)}-${turn}.py`;
  const messages = work(60, long);
  await send(messages);
  await compactor.idle();
  const [{ touched }] = compactor.chat(compactor.chats()[0].id);
  assert.ok(touched.join('\n').length <= 4000);
  const turns = kind => touched.filter(line => line.startsWith(kind)).map(line => Number(/-(\d+)\.py$/.exec(line)[1]));
  assert.ok(turns('changed').length > 5);
  assert.deepEqual(turns('changed'), turns('changed').toSorted((one, other) => other - one));
  assert.ok(turns('changed').includes(3), 'the first change is still there');
  assert.ok(!turns('only read').includes(0), 'the first file that was only read is not');
});

test('a summarizer that is stuck is passed over when shrunk parts are merged', async () => {
  const store = memory();
  await setup({ store }).shrink(chat(30));
  const { asked, shrink } = setup({ store, summary: () => Array(30).fill('- The same decision about the same port in the same file.').join('\n') });
  const { digest } = await shrink(chat(60));
  assert.match(digest, /^DIGEST/);
  assert.ok(!digest.includes('The same decision'));
  for (const piece of new Set(asked)) assert.equal(asked.filter(text => text === piece).length, 3, 'it was asked twice, then the other method once');
});
