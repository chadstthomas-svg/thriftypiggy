import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { change, look, undo } from './edits.mjs';
import * as json from './jsonc.mjs';
import * as toml from './toml.mjs';

const dir = await mkdtemp(join(tmpdir(), 'scaledown-edits-'));
const backups = join(dir, 'backups');
after(() => rm(dir, { recursive: true, force: true }));
let next = 0;
const file = async (text, type) => { const path = join(dir, `f${next += 1}.${type}`); if (text !== null) await writeFile(path, text); return path; };
const read = path => readFile(path, 'utf8');

const JSONS = [
  '{}', '{}\n', '{ }', '{"a":1}', '{ "env": {} }\n', '{\n  "env": {\n    "A": "1"\n  }\n}\n', '{\r\n\t"env": {\r\n\t\t"A": "1"\r\n\t},\r\n\t"z": [1, 2]\r\n}\r\n',
  '\uFEFF{\n    // why\n    "env": { "A": "x}//", /* note */ "B": "\\"" },\n    "last": true, // trailing\n}\n', '// top\n{\n  "a": { "b": { "c": null } }\n  // end\n}', '{\n  "env": {\n    "A": "1", // keep\n  },\n}'
];
const TOMLS = [
  '', 'model = "x"\n', '# only a comment\n', 'model = "x" # note\n\n[a]\nb = 1\n', '[a]\nb = 1', '\r\nmodel = \'x\'\r\n\r\n[a."b.c"]\r\nd = [\r\n  "one", # ]\r\n  "two",\r\n]\r\n',
  'text = """\n[not.a.table]\nopenai_base_url = "no"\n"""\n[x]\ny = { z = "1", w = [1, 2] }\n[[list]]\nn = 1\n[[list]]\nn = 2\n', 'n = 1_000\nd = 2026-12-24T10:00:00Z\nb = true\n\n\n# about a\n[a]\n'
];

test('setting and then removing a value gives back the same text, whatever the layout', () => {
  for (const text of JSONS) for (const path of [['new'], ['env', 'URL'], ['p', 'q', 'r']]) {
    if (path[0] === 'env' && !json.get(text, ['env'])) continue;
    const changed = json.set(text, path, 'http://x');
    assert.equal(json.get(changed, path), 'http://x', text);
    for (const part of ['// why', '/* note */', '"last": true, // trailing', '// top', '// end', '"A": "1", // keep']) assert.equal(changed.includes(part), text.includes(part), `comment lost or moved in ${text}`);
    const { [path[0]]: _new, ...rest } = json.plain(json.parse(changed));
    const { [path[0]]: _old, ...before } = json.plain(json.parse(text));
    assert.deepEqual(rest, before);
    if (path.length < 3) assert.deepEqual(json.plain(json.parse(json.remove(changed, path))), json.plain(json.parse(text)), text);
  }
  for (const text of TOMLS) {
    const changed = toml.set(text, ['openai_base_url'], 'http://x');
    assert.equal(toml.get(changed, ['openai_base_url']), 'http://x', text);
    assert.equal(toml.remove(changed, ['openai_base_url']).trim(), text.trim(), text);
    const table = toml.set(text, ['mcp_servers', 'x.y'], { command: 'C:\\n.exe', args: ['a b', "it's"] });
    assert.deepEqual(toml.get(table, ['mcp_servers', 'x.y']), { command: 'C:\\n.exe', args: '["a b", "it\'s"]' });
    assert.equal(toml.remove(table, ['mcp_servers', 'x.y']).trimEnd(), text.trimEnd(), text);
  }
});

test('an existing value is replaced in place', () => {
  assert.equal(json.set('{\n  "a": { "u": "old" }, // c\n}', ['a', 'u'], 'new'), '{\n  "a": { "u": "new" }, // c\n}');
  assert.equal(json.get('{"a":1,"a":2}', ['a']), 2);
  assert.equal(toml.set('[model_providers.x]\nbase_url = "old" # c\nname = "X"\n', ['model_providers', 'x', 'base_url'], 'new'), '[model_providers.x]\nbase_url = "new" # c\nname = "X"\n');
  assert.equal(toml.set('model_providers.x.base_url = \'old\'\n', ['model_providers', 'x', 'base_url'], 'new'), 'model_providers.x.base_url = "new"\n');
  assert.equal(toml.get('a = "q\\"\\u00e9"', ['a']), 'q"é');
  for (const broken of ['{', '{"a" 1}', '[1', 'x']) assert.throws(() => json.set(broken, ['a'], 1), /not valid JSON/);
  assert.throws(() => json.set('[]', ['a'], 1), /not laid out/);
  assert.throws(() => json.set('{"env":"text"}', ['env', 'A'], 1), /not laid out/);
  assert.throws(() => toml.set('this is not toml\n', ['a'], 'b'), /not laid out/);
  assert.throws(() => toml.set('a = 1\n', ['x', 'y'], 'b'), /not laid out/);
});

test('undo gives back the very same bytes', async () => {
  for (const [texts, type, changes] of [[JSONS, 'json', [{ path: ['new', 'x'], value: { command: 'c', args: ['1'] } }, { path: ['other'], value: 'u' }]], [TOMLS, 'toml', [{ path: ['openai_base_url'], value: 'u' }, { path: ['mcp_servers', 'x'], value: { command: 'c', args: ['1'] } }]]])
    for (const text of texts) {
      const path = await file(text, type);
      const record = JSON.parse(JSON.stringify(await change(path, changes, backups)));
      assert.notEqual(await read(path), text);
      assert.deepEqual(await undo(record), []);
      assert.equal(await read(path), text);
    }
  const path = await file(null, 'json');
  const record = await change(path, [{ path: ['a', 'b'], value: 1 }], backups);
  assert.equal(await look(path, ['a', 'b']), 1);
  await undo(record);
  await assert.rejects(read(path), { code: 'ENOENT' });
});

test('undo after someone else saved only takes back what is still ours', async () => {
  const path = await file('{\n  "env": { "URL": "http://before", "K": "1" }\n}\n', 'json');
  const changes = [{ path: ['env', 'URL'], value: 'http://ours' }, { path: ['mcp', 'tool'], value: { command: 'c' } }];
  const record = await change(path, changes, backups);
  const theirs = JSON.parse(await read(path));
  theirs.theme = 'dark';
  await writeFile(path, JSON.stringify(theirs));
  assert.deepEqual(await undo(record), []);
  assert.deepEqual(JSON.parse(await read(path)), { env: { URL: 'http://before', K: '1' }, theme: 'dark' });

  const again = await change(path, changes, backups);
  await writeFile(path, (await read(path)).replace('http://ours', 'http://theirs'));
  assert.deepEqual(await undo(again), [['env', 'URL']]);
  assert.deepEqual(JSON.parse(await read(path)), { env: { URL: 'http://theirs', K: '1' }, theme: 'dark' });

  const other = await file('model = "x"\n\n[a]\nb = 1\n', 'toml');
  const third = await change(other, [{ path: ['openai_base_url'], value: 'http://ours' }, { path: ['mcp_servers', 't'], value: { command: 'c', args: ['x'] } }], backups);
  await writeFile(other, `${await read(other)}\n[c]\nd = 2\n`);
  assert.deepEqual(await undo(third), []);
  assert.equal(toml.get(await read(other), ['openai_base_url']), undefined);
  assert.equal(toml.get(await read(other), ['mcp_servers']), undefined);
  assert.deepEqual([toml.get(await read(other), ['a', 'b']), toml.get(await read(other), ['c', 'd'])], ['1', '2']);
});

test('only a few backups are kept, and a file that is being changed is left alone', async () => {
  const path = await file('{"a":0}', 'json');
  const own = join(dir, 'own-backups');
  for (let i = 1; i < 9; i += 1) { await change(path, [{ path: ['a'], value: i }], own); await new Promise(resolve => setTimeout(resolve, 3)); }
  assert.ok((await readdir(own)).length <= 6);
  assert.ok((await readdir(dir)).every(name => !name.includes('.tmp-')));
  const same = await change(path, [{ path: ['a'], value: 8 }], own);
  assert.equal(same.after, undefined, 'nothing to change');
});
