import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

// A throwaway profile, so these tests can never touch the real ZCode settings.
const home = await mkdtemp(join(tmpdir(), 'thriftypiggy-app-'));
process.env.USERPROFILE = home;
process.env.GATEWAY_ROUTES_PATH = join(home, 'routes.json');
const { createGatewayServer, loadConfig } = await import('./server.mjs');
const { createMetrics, extractUsage } = await import('./metrics.mjs');

const SECRETS = ['provider-secret-key', 'scale-secret-key', 'fresh-provider-key', 'replacement-key-123'];
const configPath = join(home, '.zcode', 'v2', 'provider_config.json');
const quiet = { info() {}, warn() {}, error() {} };
const servers = [];
let base;
let upstreamBase;
let gateway;
let failNext = false;
let lastHeaders;

const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
};
const provider = (providerId, baseUrl, type = 'openai-chat-completions') => ({ providerId, providerName: providerId.toUpperCase(), config: { group: 'standard-personal', access: { type: 'api-key', apiKey: SECRETS[0] }, api: { type, baseUrl }, personalModelIds: ['m1'], modelOrder: ['m1'] } });
const get = async path => { const response = await fetch(base + path); return { status: response.status, text: await response.clone().text(), body: await response.json().catch(() => null) }; };
const send = async (path, method, body, headers = { 'x-scaledown-app': '1' }) => {
  const response = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await response.text();
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${path} leaked a key`);
  return { status: response.status, body: JSON.parse(text) };
};
const zcode = async () => JSON.parse(await readFile(configPath, 'utf8'));
const rule = async id => (await zcode()).config.providerConfigRules.providerRules.find(item => item.providerId === id);

before(async () => {
  upstreamBase = await listen(http.createServer((req, res) => {
    lastHeaders = req.headers;
    req.resume().on('end', () => {
      res.writeHead(failNext ? 429 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(failNext ? { error: { message: 'quota used up' } } : { choices: [{ message: { content: 'ready' } }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } } }));
      failNext = false;
    });
  }));
  await mkdir(join(home, '.zcode', 'v2'), { recursive: true });
  const rules = [provider('alpha', `${upstreamBase}/v1`), provider('glm-sub', 'https://api.z.ai/api/coding')];
  await writeFile(configPath, JSON.stringify({ config: { providerConfigRules: { providerRules: rules }, modelConfigRules: { providerModelRules: [] }, providerOrder: rules.map(item => item.providerId) } }));
  await writeFile(join(home, '.env'), '# note\nSCALEDOWN_API_KEY=scale-secret-key\nOTHER=1\n');
  await mkdir(join(home, 'ui', 'assets'), { recursive: true });
  await writeFile(join(home, 'ui', 'index.html'), '<title>ThriftyPiggy</title>');
  await writeFile(join(home, 'secret.txt'), 'outside');
  const config = loadConfig({ SCALEDOWN_API_KEY: SECRETS[1], SCALEDOWN_API_BASE_URL: upstreamBase });
  gateway = createGatewayServer(config, globalThis.fetch, quiet, undefined, { metricsPath: join(home, 'data', 'metrics.json'), settingsPath: join(home, 'data', 'settings.json'), envPath: join(home, '.env'), uiRoot: join(home, 'ui') });
  base = await listen(gateway);
});
after(async () => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  await rm(home, { recursive: true, force: true });
});

test('changes are refused from other websites and without the app header', async () => {
  assert.equal((await send('/api/settings', 'PUT', { compactionEnabled: false }, {})).status, 403);
  assert.equal((await send('/api/settings', 'PUT', { compactionEnabled: false }, { 'x-scaledown-app': '1', origin: 'https://evil.example' })).status, 403);
  assert.equal((await get('/api/settings')).body.settings.compactionEnabled, true);
  const preflight = await fetch(`${base}/api/settings`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'PUT' } });
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
});

test('routing can be switched per provider, and GLM stays out', async () => {
  assert.equal((await send('/api/providers/alpha/route', 'PUT', { on: true })).status, 200);
  assert.match((await rule('alpha')).config.api.baseUrl, /127\.0\.0\.1:8788\/r\/alpha$/);
  assert.equal((await send('/api/providers/glm-sub/route', 'PUT', { on: true })).status, 409);
  assert.equal((await rule('glm-sub')).config.api.baseUrl, 'https://api.z.ai/api/coding');
  const { body, text } = await get('/api/providers');
  const alpha = body.providers.find(item => item.id === 'alpha');
  assert.deepEqual([alpha.viaGateway, alpha.baseUrl, alpha.hasKey], [true, `${upstreamBase}/v1`, true]);
  for (const secret of SECRETS) assert.ok(!text.includes(secret));
});

test('a test message goes through the gateway and is counted with real usage', async () => {
  const result = await send('/api/providers/alpha/test', 'POST', { model: 'm1' });
  assert.deepEqual([result.body.ok, result.body.status], [true, 200]);
  assert.equal(lastHeaders['accept-encoding'], 'identity');
  failNext = true;
  const failed = await send('/api/providers/alpha/test', 'POST', { model: 'm1' });
  assert.deepEqual([failed.body.ok, failed.body.status, failed.body.message], [false, 429, 'quota used up']);
  assert.equal((await send('/api/providers/alpha/test', 'POST', { model: 'nope' })).status, 400);
  assert.equal((await send('/api/providers/glm-sub/test', 'POST', { model: 'm1' })).status, 409);
  const { totals, providers } = (await get('/api/overview?range=24h')).body;
  assert.deepEqual([totals.requests, totals.errors, totals.input, totals.cached, totals.cacheRate], [2, 1, 100, 80, 0.8]);
  assert.equal(providers.alpha.requests, 2);
  assert.equal((await get('/api/activity')).body.events.length, 2);
});

test('settings are checked, applied live and survive a restart', async () => {
  assert.equal((await send('/api/settings', 'PUT', { triggerTokens: 5 })).status, 400);
  assert.equal((await send('/api/settings', 'PUT', { scaledownOrigin: 'https://evil.example' })).status, 400);
  assert.equal((await send('/api/settings', 'PUT', { triggerTokens: 60000, preserveTokens: 50000 })).status, 400);
  assert.equal((await send('/api/settings', 'PUT', { triggerTokens: 120000, bypassProviders: ['alpha'] })).status, 200);
  for (const bad of [{ alpha: 5 }, ['alpha'], null, { alpha: '90000' }]) assert.equal((await send('/api/settings', 'PUT', { providerStarts: bad })).status, 400);
  const shrink = async () => (await get('/api/providers')).body.providers.find(item => item.id === 'alpha').shrink;
  assert.deepEqual([(await shrink()).start, (await shrink()).why], [120000, 'default']);
  assert.equal((await send('/api/settings', 'PUT', { providerStarts: { alpha: 60000 } })).status, 200);
  assert.deepEqual([(await shrink()).start, (await shrink()).automatic, (await shrink()).why], [60000, 120000, 'chosen']);
  assert.equal((await send('/api/settings', 'PUT', { modelStarts: { 'alpha|m1': 5 } })).status, 400);
  assert.equal((await send('/api/settings', 'PUT', { modelStarts: { 'alpha|m1': 70000 } })).status, 200);
  const { starts, models } = (await get('/api/providers')).body.providers.find(item => item.id === 'alpha');
  assert.deepEqual(starts.map(({ model, start }) => [model, start]), models.map(model => [model, model === 'm1' ? 70000 : 60000]));
  const config = loadConfig({});
  createGatewayServer(config, globalThis.fetch, quiet, undefined, { settingsPath: join(home, 'data', 'settings.json') });
  assert.deepEqual([config.triggerTokens, config.bypassProviders, config.providerStarts], [120000, ['alpha'], { alpha: 60000 }]);
});

test('providers can be added and edited, keeping the key unless a new one is given', async () => {
  const added = await send('/api/providers', 'POST', { providerName: 'Beta', apiType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: SECRETS[2], modelIds: ['b1'] });
  assert.equal(added.body.id, 'beta');
  assert.match((await rule('beta')).config.api.baseUrl, /\/r\/beta$/);
  await send('/api/providers/beta', 'PUT', { modelIds: ['b1', 'b2'], baseUrl: 'http://127.0.0.1:10/v1' });
  const beta = await rule('beta');
  assert.deepEqual([beta.config.access.apiKey, beta.config.personalModelIds], [SECRETS[2], ['b1', 'b2']]);
  assert.equal(JSON.parse(await readFile(process.env.GATEWAY_ROUTES_PATH, 'utf8')).beta, 'http://127.0.0.1:10/v1');
  // A provider that was switched off stays off when edited.
  await send('/api/providers/beta/route', 'PUT', { on: false });
  await send('/api/providers/beta', 'PUT', { modelIds: ['b1'] });
  assert.equal((await rule('beta')).config.api.baseUrl, 'http://127.0.0.1:10/v1');
  assert.equal((await send('/api/providers', 'POST', { providerName: 'Bad', apiType: 'x' })).status, 400);
});

test('built-in models are listed, and changing only the key leaves the model list alone', async () => {
  const data = await zcode();
  const builtIn = provider('builtin', `${upstreamBase}/v1`);
  builtIn.config.personalModelIds = [];
  builtIn.config.modelOrder = ['big', 'old'];
  data.config.providerConfigRules.providerRules.push(builtIn);
  data.config.modelConfigRules.providerModelRules.push({ providerId: 'builtin', modelId: 'old', config: { enabled: false } }, { providerId: 'builtin', modelId: 'fast', config: { enabled: true } });
  await writeFile(configPath, JSON.stringify(data));
  const listed = (await get('/api/providers')).body.providers.find(item => item.id === 'builtin');
  assert.deepEqual(listed.models, ['fast', 'big']);
  await send('/api/providers/builtin', 'PUT', { apiKey: SECRETS[2] });
  const saved = await rule('builtin');
  assert.deepEqual([saved.config.access.apiKey, saved.config.personalModelIds, saved.config.modelOrder], [SECRETS[2], [], ['big', 'old']]);
});

test('replacing the ScaleDown key edits only that line', async () => {
  assert.equal((await send('/api/key', 'PUT', { key: 'bad\nOTHER=2' })).status, 400);
  assert.equal((await send('/api/key', 'PUT', { key: SECRETS[3] })).status, 200);
  assert.equal(await readFile(join(home, '.env'), 'utf8'), `# note\nSCALEDOWN_API_KEY=${SECRETS[3]}\nOTHER=1\n`);
});

test('the dashboard is served without exposing other files', async () => {
  const page = await fetch(`${base}/app/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  for (const path of ['/app/..%2fsecret.txt', '/app/..%5csecret.txt', '/app/%2e%2e/secret.txt', '/app/C:%5cWindows%5cwin.ini']) assert.equal((await get(path)).status, 404, path);
});

test('saved history is read back, and refused requests never count as savings', async () => {
  const path = join(home, 'history', 'metrics.json');
  const first = createMetrics({ path, logger: quiet });
  first.request({ provider: 'a', model: 'm', status: 200, ms: 5, before: 1000, after: 400, compacted: true });
  first.request({ provider: 'a', model: 'm', status: 500, ms: 5, before: 1000, after: 400, compacted: true });
  first.compaction({ provider: 'a', method: 'compress', archived: 600, ms: 9 });
  first.flush();
  for (const range of ['24h', '7d', '30d']) {
    const view = createMetrics({ path, logger: quiet }).overview(range);
    assert.deepEqual([view.totals.saved, view.totals.requests, view.totals.errors, view.totals.compactions], [600, 2, 1, 1]);
    assert.equal(view.series.at(-1).saved, 600);
  }
  await writeFile(path, '{broken');
  assert.equal(createMetrics({ path, logger: quiet }).overview('7d').totals.requests, 0);
});

test('token counts are read from every provider format, even when cut off', () => {
  assert.deepEqual(extractUsage('x"response":{"usage": {"input_tokens":50,"input_tokens_details":{"cached_tokens":40},"output_tokens":7}}'), { input: 50, cached: 40, output: 7 });
  assert.deepEqual(extractUsage('data: {"message":{"usage":{"input_tokens":10,"cache_read_input_tokens":90,"cache_creation_input_tokens":5,"output_tokens":1}}}\n\ndata: {"usage":{"output_tokens":33}}'), { input: 105, cached: 90, output: 33, written: 5 });
  assert.equal(extractUsage('{"text":"the \\"usage\\":{\\"input_tokens\\":9}"}'), null);
  assert.equal(extractUsage('"usage":{"input_tokens":9'), null);
});
