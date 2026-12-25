// Installs, updates, breaks, rolls back and removes the app in scratch folders, on ports of its own
// and with scratch profiles. The installed app and the settings of AI apps are not touched.
//   node tools/build.mjs, then: npm run test:setup
// An ARM PC can also run the other one: node tools/build.mjs x64, then: node setup/check.mjs x64
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const chip = process.argv[2] ?? process.arch;
const name = `ThriftyPiggy-Setup-${chip}.exe`;
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'thriftypiggy-setup-'))); // GitHub's machines have a shortened temp folder
const good = join(root, 'dist-setup', name);
const broken = join(base, 'broken', name);
execFileSync('dotnet', ['publish', 'setup/Setup.csproj', '-c', 'Release', '-o', join(base, 'broken'), '--nologo', '-v', 'quiet', `-p:Chip=${chip}`, '-p:BrokenForTest=true'], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] });
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
// Nothing here may point at the settings of the AI apps on this PC.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|CLAUDE|OPENAI|CODEX|OPENCODE|XDG|GATEWAY|THRIFTYPIGGY)_|_API_KEY$/i.test(name)));
// Two scratch PCs are tested at the same time, so nothing may hold up this process: the other one could miss a brief moment.
const output = async (command, args, options) => (await promisify(execFile)(command, args, { encoding: 'utf8', ...options })).stdout.trim();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pass = name => console.log('PASS', name);
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const CLAUDE = '{\n  "model": "opus"\n}\n';

/** A scratch PC: its own profile, install folder and port, and a provider whose replies take a while. */
async function pc(label, port) {
  const home = join(base, label);
  const target = join(home, 'installed');
  const url = `http://127.0.0.1:${port}`;
  const env = { ...inherited, USERPROFILE: home, THRIFTYPIGGY_INSTALL_DIR: target, THRIFTYPIGGY_UNSEEN: '1', GATEWAY_PORT: String(port) };
  const config = join(home, '.zcode', 'v2', 'provider_config.json');
  const claude = join(home, '.claude', 'settings.json');
  let finish;
  const slow = http.createServer((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: start\n\n'); finish = () => res.end('data: end\n\n'); });
  await new Promise(resolve => slow.listen(0, '127.0.0.1', resolve));
  const upstream = `http://127.0.0.1:${slow.address().port}/v1`;
  mkdirSync(join(home, '.zcode', 'v2'), { recursive: true });
  writeFileSync(config, JSON.stringify({ config: { providerConfigRules: { providerRules: [{ providerId: 'p', providerName: 'P', config: { access: { apiKey: 'x' }, api: { type: 'openai-responses', baseUrl: `${url}/r/p` }, personalModelIds: ['m'] } }] }, modelConfigRules: { providerModelRules: [] }, providerOrder: ['p'] } }));
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(claude, CLAUDE);

  // The app that setup starts reads this file and deletes it, so it is caught as soon as it appears.
  let outcome = null;
  const look = () => { try { outcome = json(join(target, 'data', 'update-result.json')); } catch { /* not there (any more) */ } };
  const run = (exe, args = [], other = env) => new Promise(resolve => {
    outcome = null;
    const watch = setInterval(look, 10);
    spawn(exe, ['--quiet', ...args], { env: other, stdio: ['ignore', 'ignore', 'inherit'] }).once('exit', code => { look(); clearInterval(watch); resolve(code); });
  });
  const health = async () => (await fetch(`${url}/healthz`, { headers: { connection: 'close' } })).json();
  const back = async () => { for (let tries = 0; tries < 240 && !(await health().catch(() => null)); tries += 1) await sleep(250); return health(); };
  /** Starts a reply that is still going on; the function it returns lets it end and gives the last piece. */
  const longReply = async () => {
    const reply = await fetch(`${url}/r/p/responses`, { method: 'POST', body: '{"model":"m","input":"hi","stream":true}' });
    const reader = reply.body.getReader();
    await reader.read();
    return async () => { finish(); return Buffer.from((await reader.read()).value).toString(); };
  };
  return { home, target, url, env, config, claude, upstream, run, health, back, longReply, outcome: () => outcome, close: () => { slow.closeAllConnections(); slow.close(); } };
}
/** The short form Windows keeps for a long name (C:\\Users\\LONGNA~1), or the same path where that is turned off. */
const shortened = folder => output('powershell', ['-NoProfile', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${folder}').ShortPath`]);
/** The program a process runs, to see that the bundled Node.js is the one in use. */
const programOf = pid => output('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).Path`]);
// Also ends what a broken-off run left on the same ports. After a failure a test's own app is still there, and it would start its gateway again.
const stopAll = () => execFileSync('powershell', ['-NoProfile', '-Command', 'foreach ($round in 1, 2) { Get-Process ThriftyPiggy, ScaleDown, DocumentReader, node -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($env:TEST_HOME) } | Stop-Process -Force; Start-Sleep -Milliseconds 300 }; exit 0'], { env: { ...process.env, TEST_HOME: join(base, '..', 'thriftypiggy-setup-') } });

async function everyday() {
  const { target, url, env, config, claude, upstream, run, health, back, longReply, outcome, close, home } = await pc('everyday', 8797);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, '.env'), 'SCALEDOWN_API_KEY=test-only-key\n');
  writeFileSync(join(target, 'routes.json'), JSON.stringify({ p: upstream }));

  assert.equal(await run(good), 0);
  const first = await health();
  assert.equal(first.version, version);
  assert.equal(outcome()?.ok, true);
  assert.doesNotMatch(readFileSync(join(target, '.env'), 'utf8'), /GATEWAY_PORT/, 'an existing install keeps its port');
  assert.equal(await programOf(first.pid), join(target, 'node', 'node.exe'));
  assert.ok(readFileSync(join(target, 'THIRD-PARTY.txt'), 'utf8').includes('PdfPig') && existsSync(join(target, 'LICENSE')) && existsSync(join(target, 'node', 'LICENSE.txt')));
  pass('installs and starts, with its own Node.js');

  const connected = await fetch(`${url}/api/apps/claude-code/connect`, { method: 'POST', headers: { 'x-scaledown-app': '1', connection: 'close' }, body: '{"ownKey":true}' }); // a kept connection would go on talking to this gateway after the update
  assert.equal(connected.status, 200, await connected.text());
  assert.match(readFileSync(claude, 'utf8'), /r\/claude-code/);

  // Another version of Node.js on disk, in use by the running gateway: it has to make room without being ended.
  writeFileSync(join(target, 'node', 'node.exe.txt'), 'v0.0.0 older');
  const end = await longReply();
  assert.equal(await run(good), 0);
  const second = await health();
  assert.notEqual(second.pid, first.pid);
  assert.match(await end(), /end/);
  assert.match(readFileSync(join(target, 'node', 'node.exe.txt'), 'utf8'), /^v\d+/);
  assert.ok(!existsSync(join(target, 'previous')));
  pass('updates, also Node.js, without cutting off a reply');

  assert.notEqual(await run(broken), 0);
  assert.equal(outcome()?.ok, false);
  assert.equal((await back()).version, first.version);
  assert.match(readFileSync(join(target, '.env'), 'utf8'), /test-only-key/);
  pass('puts the previous version back when a new one cannot start');

  assert.equal(await run(join(target, 'Uninstall.exe'), ['--uninstall']), 0);
  assert.equal(json(config).config.providerConfigRules.providerRules[0].config.api.baseUrl, upstream);
  assert.deepEqual(readdirSync(target).sort(), ['.env', 'Uninstall.exe', 'data', 'routes.json']);
  assert.equal(readFileSync(claude, 'utf8'), CLAUDE);
  assert.equal(json(join(target, 'data', 'settings.json')).welcomed, false, 'the next install starts with the guide');
  await assert.rejects(health());
  pass('uninstall gives ZCode and Claude Code their own settings back, removes the program and keeps the key');

  // Without a port in its environment, a test install only puts its files in place and starts nothing.
  const { GATEWAY_PORT: _port, ...plain } = env;
  const other = join(home, 'fresh');
  mkdirSync(other);
  assert.equal(await run(good, [], { ...plain, THRIFTYPIGGY_INSTALL_DIR: await shortened(other) }), 0);
  assert.match(readFileSync(join(other, '.env'), 'utf8'), /^GATEWAY_PORT=478\d\d$/m);
  assert.ok(existsSync(join(other, 'connections', 'index.mjs')) && !existsSync(join(other, 'connections', 'index.test.mjs')));
  const chosen = await output(join(other, 'node', 'node.exe'), ['--input-type=module', '-e', "import { PORT } from './port.mjs'; console.log(PORT)"], { cwd: other, env: plain });
  assert.match(readFileSync(join(other, '.env'), 'utf8'), new RegExp(`^GATEWAY_PORT=${chosen}$`, 'm'));
  pass('a new install picks a free port of its own, and the gateway uses it');
  close();
}

/** From the app's first name: another folder, another program name, the same data. */
async function renamed() {
  const { target, url, env, upstream, run, health, back, longReply, outcome, close, home } = await pc('renamed', 8796);
  const old = join(home, 'ScaleDown');
  // This version dressed up as the old one: its gateway, its app under the old name, and no Node.js of its own.
  for (const file of readdirSync(root).filter(file => /\.mjs$/.test(file) && !/test\.mjs$|^verify-/.test(file))) cpSync(join(root, file), join(old, file));
  writeFileSync(join(old, 'package.json'), JSON.stringify({ ...json(join(root, 'package.json')), version: '1.6.0' }));
  await cp(join(root, 'connections'), join(old, 'connections'), { recursive: true });
  await cp(join(root, 'dist', chip), join(old, 'app'), { recursive: true });
  renameSync(join(old, 'app', 'ThriftyPiggy.exe'), join(old, 'app', 'ScaleDown.exe'));
  const state = {
    '.env': 'SCALEDOWN_API_KEY=test-only-key\n', 'routes.json': JSON.stringify({ p: upstream }),
    'data/metrics.json': JSON.stringify({ version: 1, since: Date.now() - 1000, totals: { requests: 7 }, buckets: {}, events: [], costed: true }),
    'data/settings.json': '{"compressRate":0.7}', 'data/chats/one': 'x',
    'data/connections.json': JSON.stringify({ apps: { x: { tool: { record: { backup: join(old, 'data', 'app-backups', 'a.bak') } } } }, names: {}, links: {} }),
    'data/webview/EBWebView/Default/Local Storage/leveldb/000003.log': 'theme'
  };
  for (const [file, text] of Object.entries(state)) { mkdirSync(join(old, file, '..'), { recursive: true }); writeFileSync(join(old, file), text); }
  const with_ = { ...env, THRIFTYPIGGY_OLD_DIR: old };
  spawn(join(old, 'app', 'ScaleDown.exe'), ['--tray'], { env, stdio: 'ignore', detached: true }).unref();
  const first = await back();
  assert.equal(first.version, '1.6.0');

  assert.notEqual(await run(broken, [], with_), 0);
  assert.equal((await back()).version, '1.6.0');
  assert.ok(!existsSync(join(target, 'server.mjs')) && !existsSync(join(target, '.env')) && readFileSync(join(old, '.env'), 'utf8') === state['.env']);
  pass('a move that fails leaves the old app as it was, and running');

  const end = await longReply();
  assert.equal(await run(good, [], with_), 0);
  assert.match(outcome()?.message ?? '', /now called ThriftyPiggy/);
  assert.equal((await health()).version, version);
  assert.equal(readFileSync(join(target, '.env'), 'utf8'), state['.env']);
  assert.equal(json(join(target, 'data', 'settings.json')).compressRate, 0.7);
  assert.equal(json(join(target, 'data', 'connections.json')).apps.x.tool.record.backup, join(target, 'data', 'app-backups', 'a.bak'));
  assert.ok(existsSync(join(target, 'data', 'chats.key')) && existsSync(join(target, 'data/webview/EBWebView/Default/Local Storage/leveldb')));
  assert.ok(existsSync(join(old, '.env')), 'the old folder waits until its last reply is finished');
  assert.match(await end(), /end/);
  for (let tries = 0; tries < 240 && existsSync(old); tries += 1) await sleep(250);
  assert.ok(!existsSync(old), `left over: ${existsSync(old) && readdirSync(old)}`);
  // The reply that ended after the move is in the new history.
  let counted = 0;
  for (let tries = 0; tries < 120 && counted < 8; tries += 1) {
    await sleep(500);
    await fetch(`${url}/api/overview`, { headers: { connection: 'close' } }).then(reply => reply.text());
    counted = json(join(target, 'data', 'metrics.json')).totals.requests;
  }
  assert.ok(counted >= 8, `requests: ${counted}`);
  pass('moves everything over, lets the last reply finish, and clears the old folder');
  close();
}

stopAll();
const results = await Promise.allSettled([everyday(), renamed()]);
stopAll();
for (const { reason } of results) if (reason) console.error('FAIL', reason);
console.log(`Installer: ${(statSync(good).size / 1048576).toFixed(0)} MB`);
const failed = results.some(result => result.reason);
// Half a gigabyte. After a failure it stays, for a look at what happened.
if (!failed) try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { console.log(`Could not be cleared: ${base}`); }
process.exit(failed ? 1 : 0);
