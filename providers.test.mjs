import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { classify, createAlerts, reasonFrom } from './alerts.mjs';
import { createLogos, logoKey } from './logos.mjs';
import { replaceFile } from './files.mjs';
import { codexProviders, createProviderSync } from './provider-sync.mjs';
import { gatewayUrl } from './routing.mjs';
import { createGatewayServer, loadConfig } from './server.mjs';

const home = mkdtempSync(join(tmpdir(), 'scaledown-providers-'));
const servers = [];
after(() => { for (const server of servers) { server.close(); server.closeAllConnections(); } rmSync(home, { recursive: true, force: true }); });
const quiet = { info() {}, warn() {}, error() {} };
const rule = (id, baseUrl, extra = {}) => ({ providerId: id, providerName: id.toUpperCase(), config: { access: { type: 'api-key', apiKey: 'k-123' }, api: { type: 'openai-chat-completions', baseUrl }, personalModelIds: ['m1'], ...extra } });

function setup(rules, { settings = {}, codex = null, env = {}, fetchImpl } = {}) {
  const root = mkdtempSync(join(home, 'case-'));
  const at = name => join(root, name);
  mkdirSync(at('v2'));
  let clock = Date.now() + 60000;
  const write = list => writeFileSync(at('v2/provider_config.json'), JSON.stringify({ config: { providerOrder: [], providerConfigRules: { providerRules: list }, modelConfigRules: { providerModelRules: [] } } }));
  write(rules);
  if (codex) writeFileSync(at('config.toml'), codex);
  const config = { autoRoute: true, skippedProviders: [], importedProviders: [], ...settings };
  const news = [];
  const sync = createProviderSync({ config, serial: task => task(), save: changes => Object.assign(config, changes), onRouted: item => news.push(item.id), logger: quiet, fetchImpl, configPath: at('v2/provider_config.json'), routesPath: at('routes.json'), holdPath: at('hold'), codexPath: at('config.toml'), env, now: () => clock });
  const read = () => JSON.parse(readFileSync(at('v2/provider_config.json'), 'utf8')).config.providerConfigRules.providerRules;
  const urls = () => Object.fromEntries(read().map(item => [item.providerId, item.config.api?.baseUrl]));
  // Every write gets its own time stamp, as it would in real life.
  const touch = () => { clock += 5000; utimesSync(at('v2/provider_config.json'), new Date(clock - 3000), new Date(clock - 3000)); };
  return { at, sync, news, write, read, urls, touch, config, routes: () => JSON.parse(readFileSync(at('routes.json'), 'utf8')) };
}

test('a provider added in ZCode is routed by itself; GLM, unfinished and switched-off ones are not', async () => {
  const f = setup([
    rule('fresh', 'https://api.example.com/v1/'), rule('glm', 'https://api.z.ai/api/anthropic'), rule('off', 'https://off.example.com/v1'),
    rule('nokey', 'https://nokey.example.com/v1', { access: {} }), rule('nomodel', 'https://nomodel.example.com/v1', { personalModelIds: [] }), rule('typing', 'htt'),
    rule('local', 'http://127.0.0.1:11434/v1', { access: {} }), rule('other', 'http://127.0.0.1:9999/r/other')
  ], { settings: { skippedProviders: ['off'] } });
  await f.sync.check();
  assert.deepEqual(f.urls(), {
    fresh: gatewayUrl('fresh'), glm: 'https://api.z.ai/api/anthropic', off: 'https://off.example.com/v1', nokey: 'https://nokey.example.com/v1',
    nomodel: 'https://nomodel.example.com/v1', typing: 'htt', local: gatewayUrl('local'), other: 'http://127.0.0.1:9999/r/other'
  });
  assert.deepEqual(f.routes(), { fresh: 'https://api.example.com/v1', local: 'http://127.0.0.1:11434/v1' });
  assert.deepEqual(f.news, ['fresh', 'local']);
  assert.ok(existsSync(f.at('backup')));
});

test('extra settings such as headers survive, and an undone route is restored without another notice', async () => {
  const f = setup([rule('mac', 'http://100.64.0.1:8088/v1', { api: { type: 'openai-chat-completions', baseUrl: 'http://100.64.0.1:8088/v1', headers: { 'x-gateway-pipeline': 'off' } } })]);
  await f.sync.check();
  assert.deepEqual(f.read()[0].config.api.headers, { 'x-gateway-pipeline': 'off' });
  for (let round = 0; round < 5; round += 1) {
    f.write([rule('mac', 'http://100.64.0.1:8088/v1')]);
    f.touch();
    await f.sync.check();
  }
  assert.deepEqual(f.news, ['mac']);
  assert.equal(f.urls().mac, 'http://100.64.0.1:8088/v1', 'after a few rounds it stops fighting');
});

test('a file that is being read at that moment is still replaced', async () => {
  const path = join(home, 'busy.json');
  writeFileSync(path, 'old');
  writeFileSync(`${path}.tmp`, 'new');
  const reader = await open(path, 'r');
  setTimeout(() => reader.close(), 200);
  await replaceFile(`${path}.tmp`, path);
  assert.equal(readFileSync(path, 'utf8'), 'new');
});

test('nothing is routed while the hold file exists or the setting is off', async () => {
  const f = setup([rule('fresh', 'https://api.example.com/v1')]);
  writeFileSync(f.at('hold'), '');
  await f.sync.check();
  assert.equal(f.urls().fresh, 'https://api.example.com/v1');
  rmSync(f.at('hold'));
  f.config.autoRoute = false;
  await f.sync.check();
  assert.equal(f.urls().fresh, 'https://api.example.com/v1');
});

test('Codex providers with their own key are added once; the rest are left in Codex', async () => {
  const toml = `model = "big-1"\nmodel_provider = "acme"\n[model_providers.acme]\nname = "Acme"\nbase_url = "https://acme.example.com/v1"\nenv_key = "ACME_KEY"\nwire_api = "chat"\n[model_providers.listed]\nbase_url = 'https://listed.example.com/v1'\nenv_key = "LISTED_KEY"\n[model_providers.nokey]\nbase_url = "https://nokey.example.com/v1"\nenv_key = "MISSING"\n[projects.'C:\\x']\ntrust_level = "trusted"\n`;
  assert.deepEqual(codexProviders(toml).map(item => [item.id, item.apiType, item.models]), [['acme', 'openai-chat-completions', ['big-1']], ['listed', 'openai-responses', []], ['nokey', 'openai-responses', []]]);
  const asked = [];
  const f = setup([], { codex: toml, env: { ACME_KEY: 'a-key', LISTED_KEY: 'l-key' }, fetchImpl: async url => { asked.push(url); return { json: async () => ({ data: [{ id: 'one' }, { id: 'two' }] }) }; } });
  await f.sync.check();
  assert.deepEqual(asked, ['https://listed.example.com/v1/models']);
  assert.deepEqual(f.read().map(item => [item.providerName, item.config.access.apiKey, item.config.personalModelIds]), [['Acme', 'a-key', ['big-1']], ['listed', 'l-key', ['one', 'two']]]);
  f.write([]);
  writeFileSync(f.at('config.toml'), `${toml}\n# changed`);
  f.touch();
  await f.sync.check();
  assert.deepEqual(f.read(), [], 'one that was deleted in ZCode does not come back');
});

test('only lasting problems count: quota and rejected keys, not short rate limits', () => {
  const cases = [
    [429, 'Your token-plan 1-month quota has been exhausted. The quota will reset at 01-12 16:00:00 UTC.', 'quota'],
    [429, 'You exceeded your current quota, please check your plan and billing details.', 'quota'],
    [429, 'Rate limit reached for gpt-6-luna on tokens per min (TPM): Limit 200000. Please try again in 1.2s.', null],
    [429, 'Quota exceeded for requests per minute', null], [429, '', null], [402, '', 'quota'], [401, '', 'key'],
    [403, 'Invalid API key', 'key'], [403, 'This region is not supported', null], [400, 'messages must include a user message', null], [500, 'quota service down', null]
  ];
  for (const [status, text, expected] of cases) assert.equal(classify(status, text), expected, `${status} ${text}`);
  assert.equal(reasonFrom('{"error":{"message":"Incorrect API key provided: sk-abcdefghijklmnop1234"}}'), 'Incorrect API key provided: [key]');
  assert.equal(reasonFrom('<html>Bad gateway</html>'), '');
  assert.equal(reasonFrom(`{"message":"${'x'.repeat(500)}"}`).length, 200);
});

test('a problem is announced once, clears on success, and is not announced again that day', () => {
  let clock = 1e12;
  const path = join(home, 'alerts.json');
  const open = () => createAlerts({ path, now: () => clock });
  let alerts = open();
  alerts.raise('qwen', 'quota', 'used up');
  assert.deepEqual(alerts.list().map(item => [item.id, item.shown]), [['quota|qwen', false]]);
  alerts.shown(['quota|qwen']);
  alerts = open();
  alerts.raise('qwen', 'quota', 'used up');
  assert.equal(alerts.list()[0].shown, true, 'a restart does not announce it again');
  alerts.clear('qwen');
  assert.deepEqual(alerts.list(), []);
  clock += 3600000;
  alerts.raise('qwen', 'quota', 'used up');
  assert.equal(alerts.list()[0].shown, true);
  alerts.clear('qwen');
  clock += 25 * 3600000;
  alerts.raise('qwen', 'quota', 'used up');
  assert.equal(alerts.list()[0].shown, false);
});

test('a provider error reaches the dashboard with its reason, and a rejected ScaleDown key is reported', async () => {
  let status = 429;
  const upstream = http.createServer((req, res) => { req.resume(); res.writeHead(req.url.includes('/compress') ? 401 : status, { 'content-type': 'application/json' }).end(status === 200 ? '{"ok":true}' : '{"error":{"message":"Your monthly quota is exhausted"}}'); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${upstream.address().port}`;
  const gateway = createGatewayServer(loadConfig({ SCALEDOWN_API_BASE_URL: url, SCALEDOWN_API_KEY: 'sd', SCALEDOWN_TRIGGER_TOKENS: '3000', SCALEDOWN_PRESERVE_TOKENS: '600', SCALEDOWN_MIN_ARCHIVE_TOKENS: '500' }), fetch, quiet, () => url);
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  servers.push(upstream, gateway);
  const base = `http://127.0.0.1:${gateway.address().port}`;
  const long = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i} ${'word '.repeat(400)}` }));
  const send = messages => fetch(`${base}/r/qwen/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages }) }).then(res => res.text());
  const notices = async () => (await (await fetch(`${base}/api/notices`)).json()).notices.map(item => [item.id, item.text]);
  await send([{ role: 'user', content: 'hi' }]);
  assert.deepEqual(await notices(), [['quota|qwen', 'Your monthly quota is exhausted']]);
  assert.equal((await (await fetch(`${base}/api/activity`)).json()).events[0].reason, 'Your monthly quota is exhausted');
  status = 200;
  await send(long);
  await gateway.compactor.idle();
  assert.deepEqual(await notices(), [['key|scaledown', 'Long chats are sent in full until this is fixed.']]);
});

test('logos are read from ZCode\'s own package and matched to providers', async () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const code = `var A=\`data:image/png;base64,${png.toString('base64')}\`,B$=\`\`+new URL(\`kimi-x1.png\`,import.meta.url).href,C=\`data:image/svg+xml,%3csvg%20xmlns='http://www.w3.org/2000/svg'/%3e\`,T={openai:{light:A},"moonshot-kimi":{light:B$},openrouter:{light:C,dark:A},stepfun:{light:\`data:image/png;base64,${png.toString('base64')}\`}},z=1`;
  const parts = { 'app.js': Buffer.from(code), 'kimi-x1.png': png };
  let offset = 0;
  const assets = Object.fromEntries(Object.entries(parts).map(([name, body]) => { const entry = { size: body.length, offset: String(offset) }; offset += body.length; return [name, entry]; }));
  const index = Buffer.from(JSON.stringify({ files: { out: { files: { renderer: { files: { assets: { files: assets } } } } } } }));
  const padded = Buffer.concat([index, Buffer.alloc((4 - (index.length % 4)) % 4)]);
  const head = Buffer.alloc(16);
  [4, padded.length + 8, padded.length + 4, index.length].forEach((value, at) => head.writeUInt32LE(value, at * 4));
  const asarPath = join(home, 'app.asar');
  writeFileSync(asarPath, Buffer.concat([head, padded, ...Object.values(parts)]));
  const logos = createLogos({ dir: join(home, 'logos'), asarPath, logger: quiet });
  const openai = { id: 'openai', models: [] };
  for (let tries = 0; tries < 100 && !logos.keyFor(openai); tries += 1) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(logos.keyFor(openai), { key: 'openai', dark: false });
  assert.deepEqual(logos.keyFor({ id: 'x', baseUrl: 'https://openrouter.ai/api/v1', models: ['gpt-6'] }), { key: 'openrouter', dark: true });
  assert.deepEqual(logos.read('moonshot-kimi'), { type: 'image/png', body: png });
  assert.equal(logos.read('openrouter').type, 'image/svg+xml');
  assert.equal(logos.read('../index'), null);
  assert.equal(logoKey({ id: 'new-provider-3', name: 'Homelab', models: ['big-model'] }, new Set(['openai'])), null);
});
