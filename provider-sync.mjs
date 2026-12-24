import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { addProviderToConfig, defaultConfigPath, readConfig, writeConfig } from './provider-config.mjs';
import { isGatewayUrl, readRoutes, routeProviders, ROUTES_PATH, writeRoutes } from './routing.mjs';

// Keeps ZCode's provider list and the gateway in step: a provider added in ZCode, or one with
// its own API key in Codex, is routed without anyone having to do anything. Providers the user
// switched off stay off, and GLM is never touched (routing.mjs decides that).

// While this file exists nothing is routed by itself; pointing ZCode back (uninstall) creates it.
export const HOLD_PATH = join(dirname(ROUTES_PATH), 'data', 'no-auto-route');
const SETTLE_MS = 1500;
const MAX_TRIES = 3;
const TRY_WINDOW_MS = 600000;
const ANY_GATEWAY = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/r\//i;

const isHttp = value => { try { return /^https?:$/.test(new URL(value).protocol); } catch { return false; } };

// Ready means someone has finished filling it in: an address, a model, and a key unless it is a local server.
function isReady(rule) {
  const { api, access, personalModelIds, modelOrder } = rule.config ?? {};
  if (ANY_GATEWAY.test(api?.baseUrl ?? '')) return false;
  if (rule.providerId === 'openai' && !api?.baseUrl) return Boolean(access?.apiKey);
  if (!isHttp(api?.baseUrl) || !(personalModelIds?.length || modelOrder?.length)) return false;
  const local = /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.|\[)/.test(new URL(api.baseUrl).hostname);
  return Boolean(access?.apiKey) || local;
}

// Reads [model_providers.*] from Codex's config.toml. Codex's own models use the ChatGPT
// sign-in instead of a key; those only work in Codex, and its sign-in file is never opened.
export function codexProviders(toml) {
  const tables = { '': {} };
  let table = tables[''];
  for (const line of toml.split(/\r?\n/)) {
    const head = /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (head) { table = tables[head[1].replace(/["'\s]/g, '')] ??= {}; continue; }
    const pair = /^\s*([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
    if (pair) table[pair[1]] = pair[2] ?? pair[3];
  }
  return Object.entries(tables).filter(([name]) => /^model_providers\.[^.]+$/.test(name)).map(([name, value]) => {
    const id = name.slice('model_providers.'.length);
    const models = [tables[''], ...Object.entries(tables).filter(([key]) => key.startsWith('profiles.')).map(([, profile]) => profile)]
      .filter(source => source.model_provider === id && source.model).map(source => source.model);
    return { id, name: value.name || id, baseUrl: value.base_url ?? '', keyName: value.env_key ?? '', apiType: value.wire_api === 'chat' ? 'openai-chat-completions' : 'openai-responses', models: [...new Set(models)] };
  });
}

export function createProviderSync({ config, serial, save, onRouted = () => {}, logger, fetchImpl = globalThis.fetch, configPath = defaultConfigPath(), routesPath = ROUTES_PATH, holdPath = HOLD_PATH, codexPath = join(process.env.CODEX_HOME || join(process.env.USERPROFILE || homedir(), '.codex'), 'config.toml'), env = process.env, now = Date.now, settleMs = SETTLE_MS }) {
  const seen = {};
  const tries = new Map();
  let timer = null;
  let busy = false;

  // True once per change, after the writer has had a moment to finish.
  async function changed(path) {
    const modified = await stat(path).then(info => info.mtimeMs, () => 0);
    if (!modified || modified === seen[path] || now() - modified < settleMs) return false;
    seen[path] = modified;
    return true;
  }

  // If something keeps pointing a provider back, stop after a few rounds instead of fighting it.
  function mayRoute(id) {
    const recent = (tries.get(id) ?? []).filter(at => now() - at < TRY_WINDOW_MS);
    tries.set(id, recent);
    if (recent.length >= MAX_TRIES) return false;
    recent.push(now());
    return true;
  }

  const route = () => serial(async () => {
    const before = (await stat(configPath)).mtimeMs;
    const data = await readConfig(configPath);
    const routes = await readRoutes(routesPath);
    const known = new Set(Object.keys(routes));
    const waiting = data.config.providerConfigRules.providerRules.filter(rule => isReady(rule) && !config.skippedProviders.includes(rule.providerId));
    const report = routeProviders({ config: { providerConfigRules: { providerRules: waiting.filter(rule => mayRoute(rule.providerId)) } } }, routes, { glm: config.routeGlm });
    const routed = report.filter(([, outcome]) => outcome.startsWith('routed')).map(([id]) => id);
    if (!routed.length) return;
    // ZCode may have saved again in the meantime; its version wins and the next look handles it.
    if ((await stat(configPath)).mtimeMs !== before) { delete seen[configPath]; return; }
    await writeRoutes(routes, routesPath);
    await writeConfig(configPath, data, { backupDir: join(dirname(dirname(configPath)), 'backup') });
    seen[configPath] = (await stat(configPath)).mtimeMs;
    for (const id of routed) {
      const rule = data.config.providerConfigRules.providerRules.find(item => item.providerId === id);
      logger.info(`[gateway] ${id} is now routed${known.has(id) ? ' again' : ''}`);
      if (!known.has(id)) onRouted({ id, name: rule.providerName ?? id });
    }
  });

  async function modelsFor(provider, key) {
    if (provider.models.length) return provider.models;
    const response = await fetchImpl(`${provider.baseUrl.replace(/\/+$/, '')}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000), redirect: 'error' });
    const list = (await response.json()).data;
    return (Array.isArray(list) ? list : []).map(model => model?.id).filter(id => typeof id === 'string').slice(0, 64);
  }

  async function importCodex() {
    for (const provider of codexProviders(await readFile(codexPath, 'utf8'))) {
      const key = env[provider.keyName];
      if (config.importedProviders.includes(provider.id) || !key || !isHttp(provider.baseUrl) || ANY_GATEWAY.test(provider.baseUrl)) continue;
      try {
        const modelIds = await modelsFor(provider, key);
        if (!modelIds.length) continue;
        await serial(async () => {
          const data = await readConfig(configPath);
          const same = Object.values(await readRoutes(routesPath)).concat(data.config.providerConfigRules.providerRules.map(rule => rule.config?.api?.baseUrl)).some(url => url?.replace(/\/+$/, '') === provider.baseUrl.replace(/\/+$/, ''));
          if (!same) {
            addProviderToConfig(data, { providerName: provider.name, apiType: provider.apiType, baseUrl: provider.baseUrl, apiKey: key, modelIds });
            await writeConfig(configPath, data, { backupDir: join(dirname(dirname(configPath)), 'backup') });
            logger.info(`[gateway] added ${provider.id} from Codex to ZCode`);
          }
          // Remembered, so deleting it in ZCode later is respected.
          save({ importedProviders: [...config.importedProviders, provider.id] });
        });
      } catch (error) {
        logger.warn(`[gateway] could not add ${provider.id} from Codex: ${error.message}`);
      }
    }
  }

  async function check() {
    if (busy || !config.autoRoute || existsSync(holdPath)) return;
    busy = true;
    try {
      if (await changed(codexPath)) await importCodex();
      if (await changed(configPath)) await route();
    } catch (error) {
      logger.warn(`[gateway] could not update the provider list: ${error.message}`);
    } finally {
      busy = false;
    }
  }

  return {
    check,
    recheck() { delete seen[configPath]; },
    start() { timer ??= setInterval(check, 2000); timer.unref(); void check(); },
    stop() { clearInterval(timer); timer = null; }
  };
}
