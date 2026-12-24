import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Real gateway processes on a spare port, with scratch data and stand-in services.
const home = await mkdtemp(join(tmpdir(), 'scaledown-swap-'));
const data = join(home, 'data');
const cwd = fileURLToPath(new URL('.', import.meta.url));
const children = [];
const upstream = [];
let finishStream;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { try { const value = await check(); if (value) return value; } catch { /* not yet */ } } throw new Error(`timed out: ${check}`); };

const service = http.createServer(async (req, res) => {
  if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'm', context_length: 90000 }] }));
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  if (req.url === '/compress/raw/') return res.end(JSON.stringify({ results: { success: true, compressed_prompt: 'CONDENSED' } }));
  upstream.push(body);
  if (!body.stream) return res.end(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 1 } }));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: first\n\n');
  finishStream = () => res.end('data: {"usage":{"input_tokens":777,"output_tokens":3}}\n\n');
  return undefined;
});
await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${service.address().port}`;
const spare = http.createServer();
await new Promise(resolve => spare.listen(0, '127.0.0.1', resolve));
const port = spare.address().port;
await new Promise(resolve => spare.close(resolve));
const base = `http://127.0.0.1:${port}`;

const key = randomBytes(32).toString('base64');
const health = async () => (await fetch(`${base}/healthz`, { headers: { connection: 'close' } })).json();
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-scaledown-app': '1' }, body: JSON.stringify(body) });
async function start(chatKey = key) {
  const child = spawn(process.execPath, ['server.mjs'], { cwd, stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, USERPROFILE: home, GATEWAY_PORT: String(port), GATEWAY_DATA_DIR: data, GATEWAY_ROUTES_PATH: join(home, 'routes.json'), GATEWAY_KEY_STDIN: '1', OPENAI_UPSTREAM_BASE_URL: `${origin}/v1`, SCALEDOWN_API_BASE_URL: origin, SCALEDOWN_API_KEY: 'k-for-tests', SCALEDOWN_TRIGGER_TOKENS: '3000', SCALEDOWN_PRESERVE_TOKENS: '600', SCALEDOWN_MIN_ARCHIVE_TOKENS: '500' } });
  children.push(child);
  child.stdin.end(`${chatKey}\n`);
  child.gone = new Promise(resolve => child.once('exit', resolve));
  await until(async () => (await health()).pid === child.pid);
  return child;
}
const chat = () => {
  const input = [{ role: 'user', content: 'Start' }];
  for (let i = 0; i < 12; i += 1) input.push({ type: 'function_call', call_id: `c${i}`, name: 'Read', arguments: '{}' }, { type: 'function_call_output', call_id: `c${i}`, output: `PLAINTEXT_MARKER ${'detail '.repeat(200)}` });
  return { model: 'm', input: [...input, { role: 'user', content: 'QUOTE_MARKER?' }, { role: 'assistant', content: 'ok' }, ...input.slice(1).map(item => ({ ...item, call_id: `d${item.call_id}` }))] };
};

after(async () => {
  children.forEach(child => child.kill());
  service.closeAllConnections();
  service.close();
  await sleep(200);
  await rm(home, { recursive: true, force: true });
});

test('a handover finishes the reply in progress, loses no usage and remembers shrunk chats', async () => {
  const old = await start();
  await post('/v1/responses', chat());
  await until(async () => (await readdir(join(data, 'chats'))).some(name => name.endsWith('.chat')));

  const response = await post('/v1/responses', { model: 'm', input: 'hi', stream: true });
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: first\n\n');
  assert.equal((await health()).active, 1);

  assert.equal((await fetch(`${base}/api/handover`, { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await (await post('/api/handover', {})).json()).pid, old.pid);
  const next = await start();
  assert.equal(old.exitCode, null, 'the old gateway is still finishing its reply');

  await post('/v1/responses', chat());
  assert.ok(JSON.stringify(upstream.at(-1)).includes('CONDENSED'), 'the new gateway already knows the shrunk chat');

  finishStream();
  assert.match(Buffer.from((await reader.read()).value).toString(), /777/);
  assert.ok((await reader.read()).done);
  await Promise.race([old.gone, sleep(9000).then(() => assert.fail('the old gateway did not leave'))]);

  const { events, gateway } = await (await fetch(`${base}/api/activity`)).json();
  assert.equal(gateway.pid, next.pid);
  assert.ok(events.some(event => event.usage?.input === 777), 'the late result reached the new history');
  assert.equal(events.filter(event => event.kind === 'request').length, 3);
});

test('saved chats are unreadable on disk, ignored with a wrong key, and expire', async () => {
  const folder = join(data, 'chats');
  const [name] = (await readdir(folder)).filter(file => file.endsWith('.chat'));
  const stored = (await readFile(join(folder, name))).toString('latin1');
  for (const text of ['CONDENSED', 'QUOTE_MARKER', 'hash']) assert.ok(!stored.includes(text));

  await post('/api/handover', {});
  await start(randomBytes(32).toString('base64'));
  await post('/v1/responses', chat());
  assert.deepEqual(upstream.at(-1), chat(), 'an unreadable copy means the full chat is sent');

  const old = new Date(Date.now() - 8 * 86400000);
  await writeFile(join(folder, 'expired.chat'), 'x');
  await utimes(join(folder, 'expired.chat'), old, old);
  await post('/api/handover', {});
  await start();
  assert.ok(!(await readdir(folder)).includes('expired.chat'));
  await fetch(`${base}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-scaledown-app': '1' }, body: '{"rememberChats":false}' });
  assert.deepEqual(await readdir(folder), [], 'turning it off removes the copies');
});
