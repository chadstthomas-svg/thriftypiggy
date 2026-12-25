import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { addAuto, createAutoModels, isAuto, removeAuto } from './auto-models.mjs';
import { MARK } from './auto-route.mjs';
import { gatewayUrl } from './routing.mjs';
import { addressFor, createGatewayServer, loadConfig } from './server.mjs';

// A whole gateway with made-up providers behind it, each of which fails in the way the test wants.
const quiet = { info() {}, warn() {}, error() {} };
const [STUDIO, PLAN, LUNA] = ['studio|qwen', 'plan|m4', 'openai|gpt-6-luna'];
const sse = events => events.map(data => `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('');
const chat = (words, more = {}) => sse([{ choices: [{ delta: { role: 'assistant', content: '' } }] }, { choices: [{ delta: { reasoning_content: 'hm' } }] }, { choices: [{ delta: { content: words } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 5 } }, '[DONE]'].map(event => (event.usage ? { ...event, ...more } : event)));
const responses = words => sse([{ type: 'response.created', response: { id: 'r', created_at: 1, model: 'gpt-6-luna' } }, { type: 'response.output_text.delta', item_id: 'm', output_index: 0, content_index: 0, delta: words }, { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 60, output_tokens: 6 } } }]);

const stream = (res, text) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(text);
const refuse = (status, message, headers = {}, code = '') => (_req, res) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify({ error: { message, code } }));

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function setup(t, { steps = { quick: [STUDIO, PLAN, LUNA], work: [PLAN, LUNA, STUDIO] }, limits = { total: null, models: {} } } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'auto-route-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const seen = [];
  const answers = { studio: (_req, res) => stream(res, chat('from the studio')), plan: (_req, res) => stream(res, chat('from the plan')), openai: (_req, res) => stream(res, responses('from luna')) };
  const provider = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const who = req.url.split('/')[1];
    seen.push({ who, path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') });
    answers[who](req, res, seen.at(-1));
  });
  const port = await listen(provider);
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  // The same PC under an address that does not look like the user's own machine, so what is there counts as paid for or as a plan.
  const away = `http://[::ffff:127.0.0.1]:${port}`;
  const routes = { studio: `http://127.0.0.1:${port}/studio`, plan: `${away}/plan/coding`, openai: `${away}/openai` };

  const rule = (providerId, type, models) => ({ providerId, providerName: providerId, config: { access: { type: 'api-key', apiKey: `key-of-${providerId}` }, api: { type, baseUrl: gatewayUrl(providerId), ...(providerId === 'studio' ? { headers: { 'x-studio': 'yes' } } : {}) }, personalModelIds: models } });
  const zcode = { config: { providerOrder: ['studio', 'plan', 'openai'], providerConfigRules: { providerRules: [rule('studio', 'openai-chat-completions', ['qwen']), rule('plan', 'openai-chat-completions', ['m4']), rule('openai', 'openai-responses', ['gpt-6-luna'])] }, modelConfigRules: { providerModelRules: [{ providerId: 'studio', modelId: 'qwen', config: { enabled: true, optionSpecs: { reasoningLevel: { values: ['low', 'high'] }, maxOutputTokens: { max: 32000 } } } }] } } };
  addAuto(zcode);
  const password = zcode.config.providerConfigRules.providerRules.find(isAuto).config.access.apiKey;
  const zcodePath = join(folder, 'provider_config.json');
  writeFileSync(zcodePath, JSON.stringify(zcode));

  const config = { ...loadConfig({}), autoSteps: steps, autoLimits: limits };
  const gateway = createGatewayServer(config, globalThis.fetch, quiet, id => routes[id] ?? null, { zcodePath, autoPath: join(folder, 'auto.json') });
  const own = await listen(gateway);
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });

  const edit = [{ type: 'function_call', call_id: 'a', name: 'Edit', arguments: '{}' }, { type: 'function_call_output', call_id: 'a', output: 'ok' }];
  const says = text => ({ role: 'user', content: [{ type: 'input_text', text }] });
  /** Asks Auto as ZCode does. `work` puts a changed file into the chat. */
  const ask = async ({ work = true, input = [says('Fix it'), ...(work ? edit : [])], session = 's', key = password, headers = {}, source = 'main_turn', signal, ...more } = {}) => {
    const response = await fetch(`http://127.0.0.1:${own}/r/thriftypiggy/responses`, { method: 'POST', signal, headers: { authorization: `Bearer ${key}`, 'x-session-id': session, 'x-zcode-query-source': source, ...headers }, body: JSON.stringify({ model: 'Auto', stream: true, store: false, reasoning: { effort: 'max' }, max_output_tokens: 128000, input, ...more }) });
    const text = await response.text();
    const events = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    return { status: response.status, text, events, words: events.filter(event => event.type === 'response.output_text.delta').map(event => event.delta).join('') };
  };
  return { ask, seen, answers, gateway, own, password, config, says, who: () => seen.map(one => one.who), log: () => gateway.metrics.events().filter(event => event.kind === 'request') };
}

test('work goes to the plan, in its own API, with its own key, and comes back in the form ZCode reads', async t => {
  const { ask, seen, log } = await setup(t);
  const { status, words, events } = await ask();
  assert.deepEqual([status, words, events.at(-1).type, events.at(-1).response.usage.input_tokens], [200, 'from the plan', 'response.completed', 50]);
  const [{ path, headers, body }] = seen;
  assert.deepEqual([path, headers.authorization, headers[MARK], headers['x-session-id']], ['/plan/coding/chat/completions', 'Bearer key-of-plan', undefined, 's']);
  assert.deepEqual([body.model, body.messages.map(message => message.role), body.max_completion_tokens], ['m4', ['user', 'assistant', 'tool'], 128000]);
  assert.deepEqual([log().at(-1).provider, log().at(-1).model, log().at(-1).auto], ['plan', 'm4', '']);
});

test('a new chat starts at home, with what that machine can do', async t => {
  const { ask, seen } = await setup(t);
  assert.equal((await ask({ work: false })).words, 'from the studio');
  assert.deepEqual([seen[0].body.reasoning_effort, seen[0].body.max_completion_tokens, seen[0].headers['x-studio']], ['high', 32000, 'yes']);
});

test('a plan that is used up hands over unseen, and is not asked again until it is back', async t => {
  const { ask, who, answers, log } = await setup(t);
  answers.plan = refuse(429, 'Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)');
  const { status, words, events } = await ask();
  assert.deepEqual([status, words, events.filter(event => event.type === 'response.created').length], [200, 'from luna', 1]);
  await ask({ session: 'another' });
  assert.deepEqual(who(), ['plan', 'openai', 'openai']);
  assert.match(log().at(-1).auto, /^plan is used up until /);
});

test('a provider out of order, a broken line while thinking and a failure told in the stream all hand over unseen', async t => {
  for (const fail of [refuse(503, 'overloaded'), (_req, res) => res.destroy(), (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(sse([{ choices: [{ delta: { reasoning_content: 'hm' } }] }])); setTimeout(() => res.destroy(), 20); }, (_req, res) => stream(res, sse([{ error: { message: 'boom', code: 'server_error' } }]))]) {
    const { ask, answers, who } = await setup(t);
    answers.plan = fail;
    const { words, events } = await ask();
    assert.deepEqual([words, events.filter(event => event.type.startsWith('response.reasoning')).length, who()], ['from luna', 0, ['plan', 'openai']]);
  }
  const { ask, answers } = await setup(t, { steps: { quick: [], work: [LUNA, PLAN] } });
  answers.openai = (_req, res) => stream(res, sse([{ type: 'response.created', response: {} }, { type: 'response.failed', response: { error: { code: 'server_is_overloaded', message: 'busy' } } }]));
  const { words, events } = await ask();
  assert.deepEqual([words, events.some(event => event.type === 'response.failed')], ['from the plan', false]);
});

test('an answer that breaks off once it was seen is not mixed with another one; the next try goes elsewhere', async t => {
  const { ask, answers } = await setup(t);
  answers.plan = (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(sse([{ choices: [{ delta: { content: 'Half an ans' } }] }])); setTimeout(() => res.destroy(), 30); };
  await assert.rejects(ask());
  assert.equal((await ask()).words, 'from luna');
});

test('a provider that is only busy for a moment is waited for', async t => {
  const { ask, answers, who } = await setup(t);
  const { plan } = answers;
  answers.plan = (...call) => { answers.plan = plan; refuse(429, 'Rate limit reached', { 'retry-after-ms': '150' })(...call); };
  const from = Date.now();
  assert.equal((await ask()).words, 'from the plan');
  assert.ok(Date.now() - from >= 140);
  assert.deepEqual(who(), ['plan', 'plan']);
});

test('a refused request is tried with one other model, and then the reason is shown', async t => {
  const { ask, answers, who } = await setup(t);
  answers.plan = refuse(400, 'tools: too many');
  assert.equal((await ask()).words, 'from luna');
  assert.equal((await ask({ session: 'b' })).words, 'from luna');
  assert.deepEqual(who(), ['plan', 'openai', 'plan', 'openai'], 'the plan itself is fine');
  answers.openai = refuse(400, 'Invalid tools');
  const { status, text } = await ask({ session: 'c' });
  assert.equal(status, 400);
  assert.match(text, /Invalid tools/);
  assert.equal(who().length, 6, 'nobody else was asked');
});

test('with nobody left the answer says who is out and until when', async t => {
  const { ask, answers } = await setup(t, { steps: { quick: [], work: [PLAN, LUNA] } });
  answers.plan = refuse(429, 'Your token-plan 1-month quota has been exhausted. The quota will reset at 01-12 16:00:00 UTC.');
  answers.openai = refuse(429, 'You have run out of credits', {}, 'credit_balance_exhausted');
  const { status, text } = await ask();
  assert.equal(status, 402);
  const { message } = JSON.parse(text).error;
  assert.match(message, /^Auto has nobody left to ask: plan is used up until Jan 12, .*; gpt-6-luna is used up until \d/);
  assert.equal(JSON.parse((await ask()).text).error.message.slice(0, 60), message.slice(0, 60), 'the same without asking them again');
});

test('a machine that works for a helper with a fixed model is left alone', async t => {
  const { ask, answers, own } = await setup(t);
  let finish;
  answers.studio = (_req, res, { body }) => { if (body.messages[0].content === 'helper') finish = () => stream(res, chat('helped')); else stream(res, chat('from the studio')); };
  // As ZCode sends it for a helper that has the machine as its own model: straight to that provider.
  const helper = fetch(`http://127.0.0.1:${own}/r/studio/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer key-of-studio' }, body: JSON.stringify({ model: 'qwen', stream: true, messages: [{ role: 'user', content: 'helper' }] }) });
  while (!finish) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await ask({ work: false })).words, 'from the plan');
  finish();
  assert.match(await (await helper).text(), /helped/);
  assert.equal((await ask({ work: false, session: 'later' })).words, 'from the studio');
});

test('a chat keeps its model until its message is answered, and thoughts go back to who had them', async t => {
  const { ask, seen, answers, says } = await setup(t);
  answers.plan = refuse(503, 'overloaded');
  const first = await ask();
  assert.equal(first.words, 'from luna');
  answers.plan = (_req, res) => stream(res, chat('back'));
  assert.equal((await ask()).words, 'from luna', 'the same message');

  const { ask: other, seen: calls } = await setup(t);
  const { events } = await other({ work: false });
  const { output } = events.at(-1).response;
  await other({ input: [says('Fix it'), ...output, { type: 'function_call', call_id: 'b', name: 'Read', arguments: '{}' }, { type: 'function_call_output', call_id: 'b', output: 'x' }] });
  assert.equal(calls.at(-1).body.messages[1].reasoning_content, 'hm');
  assert.equal(seen.at(-1).who, 'openai');
});

test('at the limit for the day a paid model is passed over', async t => {
  const { ask, config, gateway } = await setup(t, { steps: { quick: [], work: [LUNA, PLAN] }, limits: { total: null, models: { [LUNA]: 0.001 } } });
  assert.equal((await ask()).words, 'from luna');
  gateway.metrics.request({ provider: 'openai', model: 'gpt-6-luna', status: 200, ms: 1, usage: { input: 50000, cached: 0, output: 100 } });
  assert.equal((await ask({ session: 'b' })).words, 'from the plan');
  config.autoLimits = { total: null, models: {} };
  assert.equal((await ask({ session: 'c' })).words, 'from luna');
});

test('only who has the password may use Auto, no website may, and nobody can pretend to be Auto', async t => {
  const { ask, own, seen, log } = await setup(t);
  assert.equal((await ask({ key: 'wrong' })).status, 401);
  assert.equal((await ask({ headers: { origin: 'https://example.com' } })).status, 401);
  assert.equal(seen.length, 0);
  await (await fetch(`http://127.0.0.1:${own}/r/studio/chat/completions`, { method: 'POST', headers: { [MARK]: 'guess because' }, body: JSON.stringify({ model: 'qwen', stream: true, messages: [{ role: 'user', content: 'x' }] }) })).text();
  assert.equal(seen[0].headers[MARK], undefined);
  assert.equal(log().at(-1).auto, undefined);
});

test('when the user stops, the model is stopped as well and nobody else is asked', async t => {
  const { ask, answers, who } = await setup(t);
  const stopped = new Promise(resolve => { answers.plan = (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': thinking\n\n'); res.once('close', resolve); }; });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 80);
  await assert.rejects(ask({ signal: stop.signal }));
  await stopped;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(who(), ['plan']);
});

test('it also works without a stream', async t => {
  const { ask, answers } = await setup(t);
  answers.plan = (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'whole' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
  const { output, status } = JSON.parse((await ask({ stream: false })).text);
  assert.deepEqual([status, output.at(-1).content[0].text], ['completed', 'whole']);
});

test('Auto goes into ZCode\'s settings and comes out without a trace', () => {
  const data = { config: { providerOrder: ['a'], providerConfigRules: { providerRules: [{ providerId: 'a', config: {} }, { providerId: 'thriftypiggy', config: { api: { baseUrl: 'https://example.com' } } }] }, modelConfigRules: { providerModelRules: [] } } };
  const before = JSON.stringify(data);
  assert.equal(addAuto(data), true);
  assert.equal(addAuto(data), false);
  const rule = data.config.providerConfigRules.providerRules.at(-1);
  assert.deepEqual([rule.providerId, rule.config.personalModelIds, data.config.providerOrder], ['thriftypiggy-2', ['Auto'], ['thriftypiggy-2', 'a']]);
  assert.match(rule.config.access.apiKey, /^tp-[0-9a-f]{48}$/);
  assert.equal(removeAuto(data), true);
  assert.equal(removeAuto(data), false);
  assert.equal(JSON.stringify(data), before);
});

test('MiniMax takes chat completions at another address, with the same key', () => {
  assert.equal(addressFor('https://api.minimax.io/anthropic', '/chat/completions'), 'https://api.minimax.io/v1');
  assert.equal(addressFor('https://api.minimax.io/anthropic/', '/v1/messages'), 'https://api.minimax.io/anthropic');
  assert.equal(addressFor('https://example.com/anthropic', '/chat/completions'), 'https://example.com/anthropic');
});

test('no key is written down', async t => {
  const { ask, answers, config } = await setup(t);
  answers.plan = refuse(401, 'invalid api key key-of-plan');
  await ask();
  assert.ok(!JSON.stringify(config).includes('key-of-'));
  const [file] = [new URL('./auto.mjs', import.meta.url)];
  assert.ok(!/apiKey|authorization/i.test(readFileSync(file, 'utf8')), 'the part that saves who is out never handles keys');
});

test('the uninstaller takes Auto out of ZCode and puts the providers back', t => {
  const folder = mkdtempSync(join(tmpdir(), 'auto-restore-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const place = join(folder, '.zcode', 'v2');
  mkdirSync(place, { recursive: true });
  const rule = { providerId: 'mine', providerName: 'Mine', config: { access: { type: 'api-key', apiKey: 'k' }, api: { type: 'openai-chat-completions', baseUrl: gatewayUrl('mine') }, personalModelIds: ['m'] } };
  const data = { config: { providerOrder: ['mine'], providerConfigRules: { providerRules: [rule] }, modelConfigRules: { providerModelRules: [] } } };
  addAuto(data);
  const file = join(place, 'provider_config.json');
  writeFileSync(file, JSON.stringify(data));
  writeFileSync(join(folder, 'routes.json'), JSON.stringify({ mine: 'https://example.com/v1' }));
  // The very command that setup runs before it removes the program.
  const { status, stderr } = spawnSync(process.execPath, ['configure-zcode.mjs', '--restore'], { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8', env: { ...process.env, USERPROFILE: folder, HOME: folder, CODEX_HOME: folder, APPDATA: folder, LOCALAPPDATA: folder, GATEWAY_ROUTES_PATH: join(folder, 'routes.json'), GATEWAY_DATA_DIR: join(folder, 'data') } });
  assert.equal(status, 0, stderr);
  const { providerOrder, providerConfigRules: { providerRules }, modelConfigRules: { providerModelRules } } = JSON.parse(readFileSync(file, 'utf8')).config;
  assert.deepEqual([providerOrder, providerRules.length, providerRules[0].config.api.baseUrl, providerModelRules], [['mine'], 1, 'https://example.com/v1', []]);
});

test('suggested are the newest model of a plan and the paid models that were used, not all that ZCode lists', () => {
  const rule = (providerId, type, models, modelOrder) => ({ providerId, providerName: providerId, config: { access: { apiKey: 'k' }, api: { type, baseUrl: gatewayUrl(providerId) }, personalModelIds: models, modelOrder } });
  const settings = { config: { providerConfigRules: { providerRules: [rule('home', 'openai-chat-completions', ['q']), rule('minimax', 'anthropic-messages', [], ['M4', 'M3']), rule('openai', 'openai-responses', ['luna', 'sol'], ['nano', 'luna', 'sol']), rule('claude', 'anthropic-messages', ['opus']), rule('glm', 'openai-chat-completions', ['glm-5.4', 'other'])] }, modelConfigRules: { providerModelRules: [{ providerId: 'minimax', modelId: 'M3', config: { enabled: true } }] } } };
  const address = { home: 'http://127.0.0.1:1/v1', minimax: 'https://api.minimax.io/anthropic', openai: 'https://api.openai.com/v1', claude: 'https://api.anthropic.com', glm: 'https://token-plan.example.com/v1' };
  const models = createAutoModels({
    read: () => settings, routeOf: id => address[id], billingOf: id => ({ home: 'own', minimax: 'plan', glm: 'plan' })[id] ?? 'list', prices: { find: (_base, model) => ({ tiers: [[{ nano: 0.05, luna: 0.1, sol: 2 }[model]]] }) },
    limits: { sight: () => ({ pictures: null }), plan: provider => ({ speed: provider === 'home' ? 3500 : null }), modelsOf: () => ['luna', 'sol'] }
  });
  assert.deepEqual(Object.keys(models.list()), ['home|q', 'minimax|M3', 'minimax|M4', 'openai|luna', 'openai|sol', 'openai|nano', 'glm|other'], 'neither GLM nor an API that cannot be translated');
  assert.deepEqual(models.suggest(), { steps: { quick: ['home|q', 'minimax|M4', 'openai|luna'], work: ['minimax|M4', 'openai|luna', 'home|q', 'openai|sol'] }, limits: { total: 5, models: { 'openai|luna': 2, 'openai|sol': 5 } } });
});
