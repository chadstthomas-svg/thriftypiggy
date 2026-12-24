import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, beforeEach, test } from 'node:test';

const home = await mkdtemp(join(tmpdir(), 'scaledown-apps-'));
process.env.USERPROFILE = home;
process.env.GATEWAY_ROUTES_PATH = join(home, 'routes.json');
for (const name of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE|OPENAI|CODEX|OPENCODE|XDG|OPENROUTER|DEEPSEEK)_/i.test(name)) delete process.env[name];
const { createConnections } = await import('./index.mjs');
const { createGatewayServer, loadConfig } = await import('../server.mjs');
const servers = [];
after(async () => { for (const server of servers) server.close(); await rm(home, { recursive: true, force: true }); });

const quiet = { info() {}, warn() {}, error() {} };
const G = 'http://127.0.0.1:8788/r';
const at = (...path) => join(home, ...path);
const put = async (path, text) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, typeof text === 'string' ? text : JSON.stringify(text, null, 2)); return path; };
const read = path => readFile(path, 'utf8');
const json = async path => JSON.parse(await read(path));
const make = (env = {}, options = {}) => createConnections({ path: at('data', 'connections.json'), home, env, logger: quiet, command: () => ({ command: 'C:\\Program Files\\node.exe', args: ['C:\\app dir\\mcp.mjs'] }), ...options });
const statusOf = async (connections, id) => (await connections.status()).apps.find(app => app.id === id);
const listen = async server => { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); servers.push(server); return `http://127.0.0.1:${server.address().port}`; };
const until = async (done, ms = 5000) => { const end = Date.now() + ms; while (!await done()) { assert.ok(Date.now() < end, 'waited too long'); await new Promise(resolve => setTimeout(resolve, 20)); } };
beforeEach(async () => { for (const name of await readdir(home)) await rm(join(home, name), { recursive: true, force: true }); });

const CODEX = '# mine\nmodel = "gpt-6-luna"\n\n[model_providers.mine] # work\nname = "My Host"\nbase_url = "https://llm.example.com/v1"\nenv_key = "MINE"\n\n[model_providers.login]\nbase_url = "https://login.example.com/v1"\nrequires_openai_auth = true\n';

test('nothing is found, and nothing is made, on a PC without AI apps', async () => {
  const { apps, links } = await make().status();
  assert.deepEqual(apps.map(app => [app.id, app.found]), [['zcode', false], ['claude-code', false], ['codex', false], ['opencode', false], ['cursor', false], ['claude-desktop', false]]);
  assert.deepEqual(links, []);
  assert.deepEqual(await readdir(home), []);
});

test('Claude Code: asks about the key, connects, and goes back to the very same file', async () => {
  const before = '{\n  // my settings\n  "model": "opus",\n  "env": { "FOO": "1" }\n}\n';
  const file = await put(at('.claude', 'settings.json'), before);
  const connections = make();
  assert.equal((await statusOf(connections, 'claude-code')).route.ask, true);
  await assert.rejects(connections.connect('claude-code'), /Claude plan only works directly/);
  assert.equal(await read(file), before);

  await connections.connect('claude-code', { ownKey: true });
  assert.match(await read(file), /\/\/ my settings[\s\S]*"FOO": "1", "ANTHROPIC_BASE_URL": "http:\/\/127\.0\.0\.1:8788\/r\/claude-code"/);
  assert.deepEqual(await json(at('routes.json')), { 'claude-code': 'https://api.anthropic.com' });
  // A new start of the gateway knows it from its notes.
  const later = make();
  const { route } = await statusOf(later, 'claude-code');
  assert.deepEqual([route.on, route.routes[0].upstream], [true, 'https://api.anthropic.com']);
  assert.deepEqual(later.owner('claude-code'), { id: 'claude-code', name: 'Claude Code', plan: 'Claude plan' });
  assert.deepEqual(await later.disconnect('claude-code'), { left: 0 });
  assert.equal(await read(file), before);
  assert.deepEqual(await readdir(at('data', 'app-backups')), [], 'the backup is gone once it has been used');
  assert.deepEqual(later.names(), [{ id: 'claude-code', name: 'Claude Code', app: 'Claude Code' }], 'old activity keeps its name');
});

test('Claude Code: a key in its settings needs no question, and an earlier address is kept', async () => {
  const file = await put(at('.claude', 'settings.json'), { env: { ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_BASE_URL: 'https://proxy.example.com/' } });
  const connections = make();
  assert.equal((await statusOf(connections, 'claude-code')).route.ask, false);
  await connections.connect('claude-code');
  assert.equal((await json(at('routes.json')))['claude-code'], 'https://proxy.example.com');
  // Lost notes: the original address is still known from routes.json.
  await rm(at('data'), { recursive: true });
  await make().disconnect('claude-code');
  assert.equal((await json(file)).env.ANTHROPIC_BASE_URL, 'https://proxy.example.com');
  assert.equal((await statusOf(make({ ANTHROPIC_API_KEY: 'x' }), 'claude-code')).route.ask, false);
});

test('Claude Code: another local tool or a cloud provider is left alone', async () => {
  const file = await put(at('.claude', 'settings.json'), { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8788' } });
  await assert.rejects(make().connect('claude-code', { ownKey: true }), /DietCode/);
  await writeFile(file, '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}');
  await assert.rejects(make().connect('claude-code', { ownKey: true }), /cloud provider/);
  await writeFile(file, '{ broken');
  assert.match((await statusOf(make(), 'claude-code')).route.problem, /not valid JSON/);
  await assert.rejects(make().connect('claude-code', { ownKey: true }), /not valid JSON/);
  assert.equal(await read(file), '{ broken');
});

test('Codex: own providers are connected, a ChatGPT sign-in is not', async () => {
  const file = await put(at('.codex', 'config.toml'), CODEX);
  const connections = make();
  assert.deepEqual((await connections.connect('codex')).routes, ['codex-mine']);
  assert.match(await read(file), /# mine\nmodel = "gpt-6-luna"\n\n\[model_providers\.mine\] # work\nname = "My Host"\nbase_url = "http:\/\/127\.0\.0\.1:8788\/r\/codex-mine"/);
  assert.equal((await statusOf(connections, 'codex')).route.partly, false, 'the rest needs a key, so nothing is missing');
  // Connecting again with a key adds the others without losing what was there first.
  assert.deepEqual((await connections.connect('codex', { ownKey: true })).routes, ['codex', 'codex-mine', 'codex-login']);
  assert.match(await read(file), /^# mine\nmodel = "gpt-6-luna"\nopenai_base_url = "http:\/\/127\.0\.0\.1:8788\/r\/codex"\n/);
  assert.deepEqual(await json(at('routes.json')), { 'codex-mine': 'https://llm.example.com/v1', codex: 'https://api.openai.com/v1', 'codex-login': 'https://login.example.com/v1' });
  // The user changes one of them; that one is theirs now.
  await writeFile(file, (await read(file)).replace(`${G}/codex-mine`, 'https://new.example.com/v1'));
  assert.deepEqual(await connections.disconnect('codex'), { left: 1 });
  assert.equal(await read(file), CODEX.replace('llm.example', 'new.example'));
});

test('OpenCode: providers with a key are connected, in either layout', async () => {
  const file = await put(at('.config', 'opencode', 'opencode.jsonc'), '{\n  // mine\n  "provider": {\n    "corp": { "name": "Corp", "options": { "baseURL": "https://corp.example.com/v1" } },\n    "zhipu": { "options": { "baseURL": "https://api.z.ai/api/paas/v4" } },\n    "env": { "options": { "baseURL": "{env:HOST}" } }\n  }\n}\n');
  await put(at('.local', 'share', 'opencode', 'auth.json'), { openrouter: { type: 'api', key: 'k' }, anthropic: { type: 'oauth', access: 'a' }, unknown: { type: 'api', key: 'k' } });
  const before = await read(file);
  const connections = make({ DEEPSEEK_API_KEY: 'k', ANTHROPIC_API_KEY: 'k' });
  assert.deepEqual((await connections.connect('opencode')).routes, ['opencode-corp', 'opencode-openrouter', 'opencode-deepseek']);
  assert.match(await read(file), /\/\/ mine/);
  assert.deepEqual((await json(at('routes.json')))['opencode-openrouter'], 'https://openrouter.ai/api/v1');
  assert.equal(connections.names().find(route => route.id === 'opencode-corp').name, 'OpenCode, Corp');
  await connections.setTool('opencode', true);
  assert.match(await read(file), /"mcp": \{\s+"thriftypiggy": \{\s+"type": "local",\s+"command": \[\s+"C:\\\\Program Files\\\\node\.exe",\s+"C:\\\\app dir\\\\mcp\.mjs"/);
  assert.deepEqual((await statusOf(connections, 'opencode')).tool, { added: true, current: true });
  await connections.setTool('opencode', false);
  await connections.disconnect('opencode');
  assert.equal(await read(file), before);

  await writeFile(file, '{ "providers": { "corp": { "settings": { "baseURL": "https://corp.example.com/v1" } } }, "mcp": { "servers": { "x": { "type": "local", "command": ["x"] } } } }');
  const newer = make();
  await newer.connect('opencode');
  await newer.setTool('opencode', true);
  const settings = await json(file);
  assert.deepEqual([settings.providers.corp.settings.baseURL, settings.providers.openrouter.settings.baseURL, Object.keys(settings.mcp.servers), settings.provider], [`${G}/opencode-corp`, `${G}/opencode-openrouter`, ['x', 'thriftypiggy'], undefined]);
});

test('the document tool goes on every app\'s own list, next to what is there', async () => {
  const files = {
    zcode: [at('.zcode', 'cli', 'config.json'), '{\n  "mcp": { "servers": { "other": { "type": "http", "headers": { "a": "b" } } } },\n  "plugins": { "x": 1 }\n}\n', data => data.mcp.servers],
    'claude-code': [at('.claude.json'), '{"oauthAccount":{"x":1},"projects":{}}', data => data.mcpServers],
    cursor: [at('.cursor', 'mcp.json'), null, data => data.mcpServers],
    'claude-desktop': [at('AppData', 'Local', 'Claude-Data', 'anthropicpbc.claude_x', 'claude_desktop_config.json'), '{\n  "preferences": {}\n}', data => data.mcpServers]
  };
  await put(at('.zcode', 'v2', 'provider_config.json'), { config: { providerConfigRules: { providerRules: [] }, modelConfigRules: { providerModelRules: [] }, providerOrder: [] } });
  await mkdir(at('.claude'), { recursive: true });
  await mkdir(at('.cursor'), { recursive: true });
  for (const [path, text] of Object.values(files)) if (text !== null) await put(path, text);
  const connections = make();
  for (const [id, [path, text, list]] of Object.entries(files)) {
    assert.deepEqual((await statusOf(connections, id)).tool, { added: false, current: false }, id);
    await connections.setTool(id, true);
    assert.equal(list(await json(path)).thriftypiggy.args[0], 'C:\\app dir\\mcp.mjs', id);
    assert.deepEqual((await statusOf(connections, id)).tool, { added: true, current: true }, id);
    const moved = make({}, { command: () => ({ command: 'node', args: ['D:\\other\\mcp.mjs'] }) });
    assert.deepEqual((await statusOf(moved, id)).tool, { added: true, current: false }, `${id}: an entry of another copy`);
    await connections.setTool(id, false);
    if (text === null) await assert.rejects(read(path), { code: 'ENOENT' }); else assert.equal(await read(path), text, id);
  }
  // The program moved, or brings its own Node.js now: entries it made follow, and undoing still gives the old file back.
  for (const id of Object.keys(files)) await connections.setTool(id, true);
  const here = make({}, { command: () => ({ command: 'D:\\new\\node.exe', args: ['D:\\new\\mcp.mjs'] }) });
  await here.setTool('cursor', false);
  await here.refreshTools();
  for (const [id, [path, text, list]] of Object.entries(files)) {
    if (id !== 'cursor') assert.equal(list(await json(path)).thriftypiggy.args[0], 'D:\\new\\mcp.mjs', id);
    await here.setTool(id, false);
    if (text === null) await assert.rejects(read(path), { code: 'ENOENT' }); else assert.equal(await read(path), text, id);
  }
  // An entry without a note, such as one an older version made, can be removed too.
  await writeFile(files.cursor[0], '{"mcpServers":{"thriftypiggy":{"command":"old"},"x":{"command":"y"}}}');
  await make().setTool('cursor', false);
  assert.deepEqual(await json(files.cursor[0]), { mcpServers: { x: { command: 'y' } } });
});

test('any other app gets an address to paste', async () => {
  const connections = make();
  const link = await connections.addLink({ name: 'Cline', baseUrl: 'https://openrouter.ai/api/v1/' });
  assert.deepEqual(link, { id: 'link-cline', name: 'Cline', baseUrl: 'https://openrouter.ai/api/v1', address: `${G}/link-cline` });
  assert.equal((await connections.addLink({ name: 'Cline', baseUrl: 'http://192.168.0.4:1234/v1' })).id, 'link-cline-2');
  for (const [baseUrl, problem] of [['openrouter.ai', /full address/], ['ftp://x', /full address/], [`${G}/x`, /already/], ['https://api.z.ai/api/paas/v4', /GLM/]]) await assert.rejects(connections.addLink({ name: 'x', baseUrl }), problem);
  await assert.rejects(connections.addLink({ name: ' ', baseUrl: 'https://a.b' }), /name/);
  assert.equal((await make({}, { glm: () => true }).addLink({ name: 'GLM', baseUrl: 'https://api.z.ai/api/paas/v4' })).id, 'link-glm');
  await assert.rejects(make({}, { glm: () => true }).addLink({ name: 'x', baseUrl: 'https://api.z.ai/api/coding/paas/v4' }), /GLM/);
  await connections.removeLink('link-cline');
  assert.deepEqual(Object.keys(await json(at('routes.json'))), ['link-cline-2', 'link-glm']);
});

test('everything can be put back at once', async () => {
  const provider = { config: { providerConfigRules: { providerRules: [{ providerId: 'p', providerName: 'P', config: { access: { apiKey: 'x' }, api: { type: 'openai-responses', baseUrl: 'https://p.example.com/v1' }, personalModelIds: ['m'] } }] }, modelConfigRules: { providerModelRules: [] }, providerOrder: ['p'] } };
  const zcode = await put(at('.zcode', 'v2', 'provider_config.json'), provider);
  const claude = await put(at('.claude', 'settings.json'), '{"env":{"ANTHROPIC_API_KEY":"x"}}');
  const codex = await put(at('.codex', 'config.toml'), CODEX);
  const connections = make();
  await connections.connect('zcode');
  assert.equal((await json(zcode)).config.providerConfigRules.providerRules[0].config.api.baseUrl, `${G}/p`);
  await connections.connect('claude-code');
  await connections.connect('codex');
  await connections.setTool('codex', true);
  await writeFile(claude, 'broken');
  assert.deepEqual(await connections.restoreAll(), { problems: ['Claude Code: This settings file is not valid JSON.'], back: ['ZCode', 'Codex'] });
  assert.equal((await json(zcode)).config.providerConfigRules.providerRules[0].config.api.baseUrl, 'https://p.example.com/v1');
  assert.equal(await read(codex), CODEX);
  assert.deepEqual((await make().restoreAll()).back, []);

  // Without the note of what was changed, the address and the tool are still taken out.
  await writeFile(claude, '{"env":{"ANTHROPIC_API_KEY":"x"}}');
  await connections.connect('claude-code');
  await connections.setTool('claude-code', true);
  await rm(at('data', 'connections.json'));
  assert.deepEqual(await make().restoreAll(), { problems: [], back: ['Claude Code'] });
  assert.deepEqual([(await json(claude)).env, (await json(at('.claude.json'))).mcpServers?.thriftypiggy], [{ ANTHROPIC_API_KEY: 'x' }, undefined]);
});

test('plan sign-ins pass through unchanged and end the connection; keys are counted', async () => {
  const seen = [];
  const provider = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ url: req.url, headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"usage":{"input_tokens":5,"output_tokens":1}}');
  });
  const upstream = await listen(provider);
  const file = await put(at('.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: upstream.replace('127.0.0.1', 'lvh.me') } }));
  const config = { ...loadConfig({ SCALEDOWN_API_KEY: 'k' }) };
  const gateway = createGatewayServer(config, fetch, quiet, undefined, { connectionsPath: at('data', 'connections.json'), alertsPath: at('data', 'alerts.json') });
  const base = await listen(gateway);
  const call = async (path, method = 'GET', body = undefined) => { const response = await fetch(`${base}/api/${path}`, { method, headers: method === 'GET' ? {} : { 'x-scaledown-app': '1' }, body: body && JSON.stringify(body) }); return { status: response.status, ...await response.json() }; };
  assert.equal((await call('apps/claude-code/connect', 'POST', {})).status, 409);
  assert.deepEqual((await call('apps/claude-code/connect', 'POST', { ownKey: true })).routes, ['claude-code']);
  await writeFile(at('routes.json'), JSON.stringify({ 'claude-code': upstream }));

  const text = '{ "model": "claude-x",  "messages": [ { "role": "user", "content": "hi" } ] }';
  const send = headers => fetch(`${base}/r/claude-code/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: text });
  assert.equal((await send({ 'x-api-key': 'sk-ant-api03-x' })).status, 200);
  await until(async () => (await call('activity')).events.length === 1);
  assert.equal((await call('apps')).apps.find(app => app.id === 'claude-code').last.status, 200);

  assert.equal((await send({ authorization: 'Bearer sk-ant-oat01-x', 'anthropic-beta': 'a,oauth-2025-04-20' })).status, 200);
  assert.deepEqual([seen.at(-1).url, seen.at(-1).body, seen.at(-1).headers.authorization], ['/v1/messages?beta=true', text, 'Bearer sk-ant-oat01-x']);
  await until(async () => !(await call('apps')).apps.find(app => app.id === 'claude-code').route.on);
  assert.match((await json(file)).env.ANTHROPIC_BASE_URL, /lvh\.me/);
  const [notice] = (await call('notices')).notices;
  assert.deepEqual([notice.kind, notice.view, notice.title], ['plan', 'apps', 'Claude Code is no longer connected']);
  // The open session goes on until it is closed, still unchanged and uncounted.
  assert.equal((await send({ authorization: 'Bearer sk-ant-oat01-x' })).status, 200);
  assert.equal((await call('activity')).events.length, 1);

  const upgrade = await new Promise((resolve, reject) => http.request(`${base}/r/claude-code/responses`, { headers: { connection: 'Upgrade', upgrade: 'websocket' } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject).end());
  assert.equal(upgrade, 426);
  assert.equal((await fetch(`${base}/api/apps/zcode/disconnect`, { method: 'POST' })).status, 403, 'not from a website');
});
