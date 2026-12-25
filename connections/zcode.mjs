import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isAuto, removeAuto } from '../auto-models.mjs';
import { defaultConfigPath, readConfig, writeConfig } from '../provider-config.mjs';
import { HOLD_PATH } from '../provider-sync.mjs';
import { isGatewayUrl, readRoutes, restoreProviders, routeProviders, writeRoutes } from '../routing.mjs';

// ZCode keeps a list of providers instead of one address, and new ones are routed as they appear
// (provider-sync.mjs), so it has its own way of connecting.

export async function zcodeStatus({ glm = false } = {}) {
  let data;
  try { data = await readConfig(defaultConfigPath()); } catch (error) { return { found: error.code !== 'ENOENT', on: false, routes: [], ...(error.code === 'ENOENT' ? {} : { problem: error.message }) }; }
  const routes = await readRoutes();
  // Auto is this app's own entry, not a provider.
  const list = data.config.providerConfigRules.providerRules.filter(rule => !isAuto(rule)).map(rule => ({ id: rule.providerId, name: rule.providerName ?? rule.providerId, on: isGatewayUrl(rule.config?.api?.baseUrl), upstream: isGatewayUrl(rule.config?.api?.baseUrl) ? routes[rule.providerId] ?? null : rule.config?.api?.baseUrl ?? null, ask: false }));
  // Those that cannot be routed, GLM subscriptions for one, are not missing.
  const able = new Set(routeProviders(structuredClone(data), { ...routes }, { glm }).filter(([, outcome]) => /routed/.test(outcome)).map(([id]) => id));
  return { found: true, on: list.some(route => route.on), partly: list.some(route => route.on) && list.some(route => !route.on && able.has(route.id)), ask: false, routes: list.filter(route => route.on || able.has(route.id)) };
}

/** Returns what happened to each provider: [id, outcome]. */
export async function connectZcode({ glm = false, dryRun = false } = {}) {
  if (!dryRun) rmSync(HOLD_PATH, { force: true });
  const data = await readConfig(defaultConfigPath());
  const before = JSON.stringify(data);
  const routes = await readRoutes();
  const report = routeProviders(data, routes, { glm });
  // Routes first, so ZCode never points at a route the gateway does not know.
  if (!dryRun && JSON.stringify(data) !== before) { await writeRoutes(routes); await writeConfig(defaultConfigPath(), data); }
  return report;
}

export async function disconnectZcode({ dryRun = false } = {}) {
  // A gateway that is still running must not route everything again right away.
  if (!dryRun) { mkdirSync(dirname(HOLD_PATH), { recursive: true }); writeFileSync(HOLD_PATH, ''); }
  const data = await readConfig(defaultConfigPath());
  const before = JSON.stringify(data);
  // Without the gateway nobody would answer for Auto.
  removeAuto(data);
  const report = restoreProviders(data, await readRoutes());
  if (!dryRun && JSON.stringify(data) !== before) await writeConfig(defaultConfigPath(), data);
  return report;
}

export const zcodeToolPlace = (home, { command, args }) => ({ file: join(home, '.zcode', 'cli', 'config.json'), path: ['mcp', 'servers'], value: { type: 'stdio', command, args } });
