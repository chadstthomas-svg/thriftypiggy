import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAlerts } from './alerts.mjs';
import { addAuto, isAuto, removeAuto } from './auto-models.mjs';
import { checkUp } from './checkup.mjs';
import { replaceFile } from './files.mjs';
import { addProviderToConfig, defaultConfigPath, listProviders, modelsOf, readConfig, updateProviderInConfig, writeConfig } from './provider-config.mjs';
import { createLimits } from './limits.mjs';
import { asCounted, billing } from './pricing.mjs';
import { isGatewayUrl, isGlm, readRoutes, restoreProviders, routeProviders, writeRoutes } from './routing.mjs';
import { compress } from './scaledown.mjs';
import { ReadError } from './reader.mjs';
import { publicSettings, saveSettings } from './settings.mjs';
import { ConnectionError, TOOL_NAME, toolCommand } from './connections/index.mjs';

const UI_ROOT = fileURLToPath(new URL('./ui/dist/', import.meta.url));
const ENV_PATH = fileURLToPath(new URL('./.env', import.meta.url));
const MAX_BODY = 64 * 1024;
const MAX_DOCUMENT = 100 * 1024 * 1024;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
const SAFE = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-origin' };
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Serves the dashboard and its data. Everything here is loopback only, API keys are never
// returned, and changes need a header that other websites cannot send.
export function createAppApi({ config, metrics, compactor, startedAt, fetchImpl, settingsPath = null, envPath = ENV_PATH, uiRoot = UI_ROOT, store = null, alerts = createAlerts(), logos = null, sync = null, serial = task => task(), limits = createLimits({ config }), version = '', billingOf = () => 'list', prices = () => Date.now(), handover = () => {}, leaving = () => false, documents = { available: false }, connections = null, auto = null, autoModels = null }) {
  const gateway = () => ({
    pid: process.pid, startedAt, scaledownKeyConfigured: Boolean(config.scaledownApiKey),
    compactionEnabled: config.compactionEnabled, compacting: compactor.active(),
    version, canRemember: Boolean(store?.available), savedChats: store?.count() ?? 0, welcomed: config.welcomed
  });

  /** ZCode's settings, or none on a PC without ZCode. */
  const zcode = () => readConfig(defaultConfigPath()).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return { config: { providerConfigRules: { providerRules: [] }, modelConfigRules: { providerModelRules: [] }, providerOrder: [] } };
  });

  /** The latest request of every route. */
  function lastRequests() {
    const last = {};
    for (const event of metrics.events()) if (['request', 'toolcall'].includes(event.kind)) last[event.provider] = { at: event.at, status: event.status, error: event.error, reason: event.reason, model: event.model };
    return last;
  }

  /** Routes of other apps: what to call them and which logo they get. */
  async function otherRoutes() {
    const routes = await readRoutes();
    return (connections?.names() ?? []).map(({ id, name, app }) => ({ id, name, app, baseUrl: routes[id] ?? null, billing: billing(routes[id], limits.subscribed(id)), logo: logos?.keyFor({ id, name: app === 'Claude Code' ? 'anthropic.com' : name, baseUrl: routes[id], models: [] }) ?? null }));
  }

  async function appList() {
    const last = lastRequests();
    const { apps, links } = await connections.status();
    const newest = ids => ids.map(id => last[id]).filter(Boolean).sort((a, b) => b.at - a.at)[0] ?? null;
    return { apps: apps.map(app => ({ ...app, logo: logos?.keyFor({ id: app.id, name: { 'claude-code': 'claude', 'claude-desktop': 'claude', codex: 'openai.com' }[app.id] ?? app.id, models: [] }) ?? null, last: newest((app.route?.routes ?? []).map(route => route.id)) })), links: links.map(link => ({ ...link, last: last[link.id] ?? null })) };
  }

  /** Is there anything at the address a pasted link leads to? No key is needed to find out. */
  async function testLink(id, port) {
    const link = (await connections.status()).links.find(item => item.id === id);
    if (!link) throw new ApiError(404, 'That address is gone already.');
    const started = Date.now();
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/r/${encodeURIComponent(id)}/models`, { signal: AbortSignal.timeout(15000) });
      const ms = Date.now() - started;
      if (response.status >= 500) return { ok: false, status: response.status, ms, message: `${new URL(link.baseUrl).host} could not be reached. Check the original address.` };
      return { ok: true, status: response.status, ms, message: response.status === 404 ? 'Something answers there. Send a message in the app to be sure.' : '' };
    } catch { return { ok: false, status: 0, ms: Date.now() - started, message: 'No reply within 15 seconds.' }; }
  }

  /** The public model whose price says what a model of a plan or of the user's own is worth. */
  function worthLike(provider, baseUrl, model) {
    const picked = config.priceAs[`${provider}|${model}`] ?? null;
    const found = prices.find(baseUrl, model, { as: picked, loosely: true });
    return { model, picked: Boolean(picked), like: found && { id: found.id, name: found.name, input: found.tiers[0][0], reply: found.tiers[0][3] } };
  }

  async function providerList() {
    const [data, routes] = [await zcode(), await readRoutes()];
    const usage = metrics.overview('30d').providers;
    const last = lastRequests();
    const recent = {};
    for (const event of metrics.events().toReversed()) if (['request', 'toolcall'].includes(event.kind)) {
      const seen = recent[event.provider] ??= [];
      if (!event.parts || seen.length >= 20) continue;
      const { at, after, parts, start, window, rate } = asCounted(event);
      seen.push({ at, after, parts, start, window, rate });
    }
    const biggest = id => recent[id]?.reduce((big, event) => (!big || event.after > big.after ? event : big), null) ?? null;
    const own = data.config.providerConfigRules.providerRules.find(isAuto)?.providerId;
    return listProviders(data).filter(provider => provider.providerId !== own).map(provider => {
      const viaGateway = isGatewayUrl(provider.baseUrl);
      const rule = data.config.providerConfigRules.providerRules.find(item => item.providerId === provider.providerId);
      const baseUrl = viaGateway ? routes[provider.providerId] ?? null : provider.baseUrl;
      const models = modelsOf(data, rule);
      const paidBy = billing(baseUrl, limits.subscribed(provider.providerId));
      return {
        logo: logos?.keyFor({ templateId: rule.templateId, id: provider.providerId, name: provider.providerName, baseUrl, models }) ?? null,
        id: provider.providerId, name: provider.providerName ?? provider.providerId, apiType: provider.apiType, models, baseUrl, viaGateway, billing: paidBy,
        hasKey: Boolean(rule.config?.access?.apiKey), compaction: !config.bypassProviders.includes(provider.providerId),
        shrink: limits.plan(provider.providerId, last[provider.providerId]?.model ?? models[0] ?? ''),
        starts: models.map(model => ({ model, ...limits.plan(provider.providerId, model) })), biggest: biggest(provider.providerId),
        worth: paidBy === 'list' ? [] : models.map(model => worthLike(provider.providerId, baseUrl, model)),
        usage: usage[provider.providerId] ?? null, last: last[provider.providerId] ?? null
      };
    });
  }

  async function notices() {
    const open = alerts.list();
    if (!open.length) return [];
    const data = await readConfig(defaultConfigPath()).catch(() => null);
    const names = new Map([...(connections?.names() ?? []).map(({ id, name }) => [id, name]), ...(data ? listProviders(data).map(provider => [provider.providerId, provider.providerName]) : [])]);
    return open.map(({ id, at, provider, kind, text, name, shown, hidden }) => {
      if (kind === 'question') return { id, at, provider, kind, title: 'May ScaleDown shorten long documents?', text: 'Documents are read on this PC. To pick out what matters in a long one, its text would go to ScaleDown, as your chats do.', view: 'documents', shown, hidden };
      if (kind === 'plan') return { id, at, provider, kind, title: `${name} is no longer connected`, text: `It signed in with a ${text} plan, and those only work directly. Its chats went through unchanged. The document tool works with it too.`, view: 'apps', shown, hidden };
      const who = names.get(provider) ?? (name || provider);
      const [title, detail] = provider === 'scaledown'
        ? [kind === 'key' ? 'ScaleDown rejected your key' : 'ScaleDown is out of credit', 'Long chats are sent in full until this is fixed.']
        : kind === 'added' ? [`${who} now goes through ThriftyPiggy`, 'It was added in ZCode and routed for you.']
          : [kind === 'key' ? `${who} rejected its API key` : `${who} has used up its quota`, text || 'Requests to it will fail until this is fixed.'];
      return { id, at, provider, kind, title, text: detail, view: provider === 'scaledown' ? 'settings' : connections?.names().some(route => route.id === provider) ? 'apps' : 'providers', shown, hidden };
    });
  }

  const only = (data, id) => {
    const rule = data.config.providerConfigRules.providerRules.find(item => item.providerId === id);
    if (!rule) throw new ApiError(404, 'That provider no longer exists in ZCode.');
    return { rule, view: { config: { providerConfigRules: { providerRules: [rule] } } } };
  };

  const changeProvider = (id, input) => serial(async () => {
    const data = await readConfig(defaultConfigPath());
    const routes = await readRoutes();
    let target = id;
    if (id === null) target = addProviderToConfig(data, input).providerId;
    const routed = id === null || isGatewayUrl(only(data, target).rule.config?.api?.baseUrl);
    if (id !== null) updateProviderInConfig(data, { ...input, providerId: id });
    const [report] = routed ? routeProviders(only(data, target).view, routes, { glm: config.routeGlm }) : [];
    await writeRoutes(routes);
    await writeConfig(defaultConfigPath(), data);
    return { id: target, note: report?.[1]?.startsWith('skipped') ? report[1] : null };
  });

  const setRouted = (id, on) => serial(async () => {
    const data = await readConfig(defaultConfigPath());
    const routes = await readRoutes();
    const { rule, view } = only(data, id);
    const [report] = on ? routeProviders(view, routes, { glm: config.routeGlm }) : restoreProviders(view, routes);
    const now = isGatewayUrl(rule.config?.api?.baseUrl);
    if (now !== on) throw new ApiError(409, /GLM/.test(report?.[1]) ? 'GLM subscriptions only work through ZCode itself, so they are not routed. With a normal GLM key, turn on GLM under Providers.' : `Could not change that route (${report?.[1] ?? 'no change'}).`);
    await writeRoutes(routes);
    await writeConfig(defaultConfigPath(), data);
    // Automatic routing waits its turn behind this, so it sees the choice before it looks again.
    const others = config.skippedProviders.filter(item => item !== id);
    saveSettings(config, { skippedProviders: on ? others : [...others, id] }, settingsPath);
  });

  /** GLM goes back to its own address when the user says so. */
  const releaseGlm = () => serial(async () => {
    const data = await zcode();
    const routes = await readRoutes();
    const rules = data.config.providerConfigRules.providerRules.filter(rule => isGatewayUrl(rule.config?.api?.baseUrl) && routes[rule.providerId] && isGlm(routes[rule.providerId]));
    if (!rules.length) return;
    restoreProviders({ config: { providerConfigRules: { providerRules: rules } } }, routes);
    await writeConfig(defaultConfigPath(), data);
  });

  /** Puts Auto into ZCode's list, or takes it out. The first time it gets staircases and limits to begin with. */
  const setAuto = on => serial(async () => {
    const data = await readConfig(defaultConfigPath()).catch(error => { throw error.code === 'ENOENT' ? new ApiError(409, 'Auto needs ZCode, which was not found on this PC.') : error; });
    if (on && config.autoSteps === null) {
      const { steps, limits: most } = autoModels.suggest();
      if (!steps.quick.length && !steps.work.length) throw new ApiError(409, 'No provider goes through ThriftyPiggy yet. Connect ZCode under Apps first.');
      saveSettings(config, { autoSteps: steps, autoLimits: most }, settingsPath);
    }
    if (on ? addAuto(data) : removeAuto(data)) await writeConfig(defaultConfigPath(), data);
  });

  async function testProvider(id, model, port) {
    const data = await readConfig(defaultConfigPath());
    const { rule } = only(data, id);
    const { api, access } = rule.config ?? {};
    if (!isGatewayUrl(api?.baseUrl)) throw new ApiError(409, 'Turn on routing for this provider first.');
    if (!modelsOf(data, rule).includes(model)) throw new ApiError(400, 'Pick one of this provider\'s models.');
    const ask = 'Reply with the single word: ready';
    const messages = [{ role: 'user', content: ask }];
    const [path, body] = api.type === 'anthropic-messages' ? ['/v1/messages', { model, max_tokens: 256, messages }]
      : api.type === 'openai-responses' ? ['/responses', { model, input: messages, max_output_tokens: 256, store: false }]
        : ['/chat/completions', { model, max_tokens: 256, messages }];
    const started = Date.now();
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/r/${encodeURIComponent(id)}${path}`, {
        method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(60000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${access?.apiKey}`, ...(api.type === 'anthropic-messages' ? { 'x-api-key': access?.apiKey, 'anthropic-version': '2023-06-01' } : {}) }
      });
      const text = await response.text();
      let message = '';
      try { message = JSON.parse(text).error?.message ?? ''; } catch { message = response.ok ? '' : text; }
      return { ok: response.ok, status: response.status, ms: Date.now() - started, message: String(message).slice(0, 300) };
    } catch (error) {
      return { ok: false, status: 0, ms: Date.now() - started, message: error.name === 'TimeoutError' ? 'No reply within 60 seconds.' : 'The gateway could not be reached.' };
    }
  }

  async function saveKey(value) {
    const key = typeof value === 'string' ? value.trim() : '';
    if (!/^[\x21-\x7e]{8,500}$/.test(key) || /["'#]/.test(key)) throw new ApiError(400, 'That does not look like an API key.');
    let source = '';
    try { source = await readFile(envPath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const line = `SCALEDOWN_API_KEY=${key}`;
    const next = /^SCALEDOWN_API_KEY=.*$/m.test(source) ? source.replace(/^SCALEDOWN_API_KEY=.*$/m, () => line) : `${source}${source && !source.endsWith('\n') ? '\n' : ''}${line}\n`;
    await writeFile(`${envPath}.tmp`, next, { mode: 0o600 });
    await replaceFile(`${envPath}.tmp`, envPath);
    config.scaledownApiKey = key;
  }

  async function testScaleDown() {
    if (!config.scaledownApiKey) return { ok: false, ms: 0, message: 'Add your ScaleDown key first.' };
    const started = Date.now();
    try {
      await compress('The gateway check ran on port 8788. '.repeat(20), { ...config, scaledownRetries: 0, scaledownTimeoutMs: 30000 }, fetchImpl);
      alerts.clear('scaledown');
      return { ok: true, ms: Date.now() - started, message: '' };
    } catch (error) {
      const reasons = { 401: 'ScaleDown rejected the key.', 402: 'Your ScaleDown account is out of credits.', 429: 'ScaleDown is rate limiting this key right now.' };
      return { ok: false, ms: Date.now() - started, message: reasons[error.status] ?? 'ScaleDown did not give a usable reply.' };
    }
  }

  async function checkup(port) {
    const [{ apps, links }, providers, open, key] = await Promise.all([appList(), providerList(), notices(), config.scaledownApiKey ? testScaleDown() : null]);
    const linkTests = await Promise.all(links.map(link => testLink(link.id, port)));
    return checkUp({ version, startedAt, port, config, apps, links, linkTests, providers, notices: open, key, documents: documents.available, canRemember: Boolean(store?.available), events: metrics.events() });
  }

  const digest = text => createHash('sha256').update(String(text ?? '')).digest();
  /** Shrunk chats are only shown to the app itself, which can prove that it holds the key they are saved with. */
  function shrunk(req, id) {
    if (!store?.viewToken || !timingSafeEqual(digest(req.headers['x-scaledown-chats']), digest(store.viewToken))) throw new ApiError(403, 'Shrunk chats can only be read in the app itself.');
    if (!id) return { chats: compactor.chats() };
    const parts = compactor.chat(id);
    if (!parts) throw new ApiError(404, 'That chat is no longer kept.');
    return { parts };
  }

  async function readBytes(req, most, problem) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > most) throw new ApiError(413, problem);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  const reading = async work => {
    try { return await work(); } catch (error) {
      // Everything the reader reports, and a wrong page number, is written for the user.
      if (error instanceof ReadError || /^Give pages/.test(error.message)) throw new ApiError(422, error.message);
      throw error;
    }
  };

  async function readJson(req) {
    const source = await readBytes(req, MAX_BODY, 'That request is too large.');
    try {
      const body = JSON.parse(source.toString('utf8') || '{}');
      if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    } catch { /* reported below */ }
    throw new ApiError(400, 'The request was not valid JSON.');
  }

  async function route(req, url) {
    const { method } = req;
    const [, , area, id, action] = url.pathname.split('/').map(decodeURIComponent);
    if (method === 'GET') {
      if (area === 'overview') {
        const view = metrics.overview(url.searchParams.get('range') ?? '7d');
        for (const [id, provider] of Object.entries(view.providers)) provider.billing = billingOf(id);
        return { gateway: gateway(), pricesFrom: prices.from(), ...view };
      }
      if (area === 'activity') return { gateway: gateway(), events: metrics.activity(500) };
      if (area === 'providers' && !id) return { gateway: gateway(), providers: await providerList(), others: await otherRoutes() };
      if (area === 'apps' && connections) return { gateway: gateway(), ...await appList(), documents: documents.available, tool: { name: TOOL_NAME, ...toolCommand() } };
      if (area === 'prices') return { models: prices.all() };
      if (area === 'auto' && auto) return { gateway: gateway(), on: Boolean(autoModels.password()), ...auto.status(), limits: config.autoLimits };
      if (area === 'notices') return { notices: await notices() };
      if (area === 'chats') return shrunk(req, id);
      if (area === 'settings') return { gateway: gateway(), settings: publicSettings(config) };
      if (area === 'documents') return { gateway: gateway(), available: documents.available, shrinkDocuments: config.shrinkDocuments };
      throw new ApiError(404, 'Not found.');
    }

    const origin = req.headers.origin;
    if (req.headers['x-scaledown-app'] !== '1' || (origin && origin !== `http://${req.headers.host}`)) throw new ApiError(403, 'Changes are only accepted from the ThriftyPiggy app.');
    if (method === 'POST' && area === 'documents' && id === 'read') {
      const data = await readBytes(req, MAX_DOCUMENT, 'This file is larger than 100 MB.');
      const name = decodeURIComponent(req.headers['x-file-name'] ?? 'file');
      return reading(() => documents.show({ data, name, from: Number(req.headers['x-from-page']) || 1 }));
    }
    const body = await readJson(req);
    if (method === 'POST' && area === 'handover') { handover(); return { ok: true, pid: process.pid }; }
    if (leaving()) throw new ApiError(503, 'The gateway is restarting. Try again in a moment.');
    if (method === 'PUT' && area === 'settings') {
      let settings;
      try { settings = saveSettings(config, body, settingsPath); } catch (error) { throw new ApiError(400, error.message); }
      if (!settings.rememberChats) store?.clear();
      if (body.autoRoute || body.routeGlm) sync?.recheck();
      if (body.routeGlm === false) await releaseGlm();
      if (['yes', 'no'].includes(body.shrinkDocuments)) alerts.answered('documents');
      return { settings };
    }
    if (area === 'auto' && auto) {
      if (method === 'PUT' && !id) { await setAuto(body.on === true); return { on: Boolean(autoModels.password()) }; }
      if (method === 'POST' && id === 'wake') { auto.wake(typeof body.provider === 'string' ? body.provider : ''); return { ok: true }; }
    }
    if (method === 'POST' && area === 'notices' && ['shown', 'hide'].includes(id)) {
      if (!Array.isArray(body.ids)) throw new ApiError(400, 'Name the notices.');
      alerts[id](body.ids.map(String));
      return { ok: true };
    }
    if (method === 'POST' && area === 'documents' && id === 'ask') {
      const { path, pages, question } = body;
      if (typeof path !== 'string') throw new ApiError(400, 'Give the path of the file.');
      return { text: await reading(() => documents.answer({ path, pages, question: typeof question === 'string' ? question.slice(0, 2000) : undefined })) };
    }
    if (['apps', 'links'].includes(area) && connections) {
      try {
        if (area === 'links' && method === 'POST' && !id) return await connections.addLink(body);
        if (area === 'links' && method === 'POST' && action === 'remove') { await connections.removeLink(id); return { ok: true }; }
        if (area === 'links' && method === 'POST' && action === 'test') return await testLink(id, req.socket.localPort);
        if (area === 'apps' && method === 'POST' && id === 'restore' && !action) return { ...await connections.restoreAll(), links: (await connections.status()).links.map(link => link.name) };
        if (area === 'apps' && method === 'PUT' && action === 'tool') { await connections.setTool(id, body.on === true); return { ok: true }; }
        if (area === 'apps' && method === 'POST' && action === 'connect') {
          const result = await connections.connect(id, { ownKey: body.ownKey === true });
          if (id === 'zcode') sync?.recheck();
          return result;
        }
        if (area === 'apps' && method === 'POST' && action === 'disconnect') return await connections.disconnect(id);
      } catch (error) {
        if (error instanceof ConnectionError || /settings (?:file|right now)/.test(error.message)) throw new ApiError(409, error.message);
        throw error;
      }
    }
    if (method === 'POST' && area === 'checkup' && connections) return checkup(req.socket.localPort);
    if (method === 'POST' && area === 'chats' && id === 'clear') return { cleared: store?.clear() ?? 0 };
    if (method === 'PUT' && area === 'key') { await saveKey(body.key); return { ok: true }; }
    if (method === 'POST' && area === 'scaledown' && id === 'test') return testScaleDown();
    if (area === 'providers') {
      if (method === 'POST' && id && action === 'test') return testProvider(id, body.model, req.socket.localPort);
      if (method === 'PUT' && id && action === 'route') { await setRouted(id, body.on === true); return { ok: true }; }
      if ((method === 'POST' && !id) || (method === 'PUT' && id && !action)) {
        const { providerName, apiType, baseUrl, apiKey, modelIds } = body;
        try {
          return await changeProvider(id ?? null, { providerName, apiType, baseUrl, apiKey: apiKey || undefined, modelIds });
        } catch (error) {
          if (error instanceof ApiError || error.code) throw error;
          throw new ApiError(400, error.message);
        }
      }
    }
    throw new ApiError(404, 'Not found.');
  }

  function serveFile(res, pathname) {
    const relative = normalize(decodeURIComponent(pathname.slice('/app/'.length)) || 'index.html');
    const file = join(uiRoot, relative);
    if (!file.startsWith(uiRoot.endsWith(sep) ? uiRoot : uiRoot + sep)) throw new ApiError(404, 'Not found.');
    let body;
    try {
      body = readFileSync(file);
    } catch {
      throw new ApiError(404, relative === 'index.html' ? 'The dashboard has not been built yet. Run build.cmd.' : 'Not found.');
    }
    const type = TYPES[extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, { ...SAFE, 'content-type': type, 'content-length': body.length, 'cache-control': relative.startsWith('assets') ? 'max-age=31536000, immutable' : 'no-cache', ...(type.startsWith('text/html') ? { 'content-security-policy': CSP } : {}) });
    res.end(body);
  }

  // Returns false when the path is not part of the app.
  return async (req, res, url) => {
    if (req.method === 'GET' && ['/', '/app'].includes(url.pathname)) {
      res.writeHead(302, { location: '/app/' }).end();
      return true;
    }
    const isApi = url.pathname.startsWith('/api/');
    if (!isApi && !url.pathname.startsWith('/app/')) return false;
    let status = 200;
    let value;
    try {
      const logo = isApi && req.method === 'GET' && /^\/api\/logo\/([\w-]+)$/.exec(url.pathname);
      if (logo) {
        const picture = logos?.read(logo[1]);
        if (!picture) throw new ApiError(404, 'Not found.');
        res.writeHead(200, { ...SAFE, 'content-type': picture.type, 'content-length': picture.body.length, 'cache-control': 'max-age=3600', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" }).end(picture.body);
        return true;
      }
      if (!isApi) {
        if (!['GET', 'HEAD'].includes(req.method)) throw new ApiError(405, 'Not allowed.');
        serveFile(res, url.pathname);
        return true;
      }
      value = await route(req, url);
    } catch (error) {
      status = error.status ?? 500;
      value = { error: { message: error.status ? error.message : `That did not work: ${error.message}` } };
    }
    const payload = Buffer.from(JSON.stringify(value));
    res.writeHead(status, { ...SAFE, 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length, 'cache-control': 'no-store' });
    res.end(payload);
    return true;
  };
}
