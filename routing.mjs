import { readFileSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { replaceFile } from './files.mjs';
import { PORT } from './port.mjs';

export const GATEWAY_ORIGIN = `http://127.0.0.1:${PORT}`;
export const ROUTES_PATH = process.env.GATEWAY_ROUTES_PATH || fileURLToPath(new URL('./routes.json', import.meta.url));
const OPENAI_BASE = 'https://api.openai.com/v1';
// Z.ai / BigModel subscriptions are tied to ZCode's own client, so GLM is never routed.
// With a normal, pay-as-you-go GLM key that rule does not apply; the user can say so in Settings.
const GLM_HOST = /(^|\.)(z\.ai|bigmodel\.cn)$/i;
/** Whether an address belongs to GLM and has to be left alone. An address of the coding plan always is. */
export function isGlm(url, allowed = false) {
  const { hostname, pathname } = new URL(url);
  return GLM_HOST.test(hostname) && (!allowed || /\/coding(\/|$)/.test(pathname));
}

export const gatewayUrl = providerId => `${GATEWAY_ORIGIN}/r/${encodeURIComponent(providerId)}`;
export const isGatewayUrl = url => typeof url === 'string' && `${url}/`.startsWith(`${GATEWAY_ORIGIN}/`);

// Reads routes.json again whenever it changes, so adding a provider needs no restart.
export function createRouteTable(path = ROUTES_PATH) {
  let stamp = -1;
  let routes = {};
  return providerId => {
    try {
      const modified = statSync(path).mtimeMs;
      if (modified !== stamp) {
        routes = JSON.parse(readFileSync(path, 'utf8'));
        stamp = modified;
      }
    } catch {
      // Keep the last good table if the file is missing or half written.
    }
    return Object.hasOwn(routes, providerId) ? routes[providerId] : null;
  };
}

export async function readRoutes(path = ROUTES_PATH) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

export async function writeRoutes(routes, path = ROUTES_PATH) {
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(routes, null, 2)}\n`, 'utf8');
  await replaceFile(temporary, path);
}

// Points every eligible provider at the gateway and records where it really goes.
export function routeProviders(data, routes, { glm = false } = {}) {
  const report = [];
  for (const rule of data.config.providerConfigRules.providerRules) {
    const { providerId } = rule;
    const api = rule.config?.api;
    const legacyOpenAi = isGatewayUrl(api?.baseUrl) && !routes[providerId] && providerId === 'openai';
    if (isGatewayUrl(api?.baseUrl) && routes[providerId]) {
      report.push([providerId, 'already routed']);
      continue;
    }
    if (!api?.baseUrl && providerId !== 'openai') {
      report.push([providerId, 'skipped: no base URL set']);
      continue;
    }
    const upstream = legacyOpenAi || !api?.baseUrl ? OPENAI_BASE : api.baseUrl.replace(/\/+$/, '');
    if (isGatewayUrl(upstream)) {
      report.push([providerId, 'skipped: points at the gateway but has no recorded upstream']);
      continue;
    }
    if (isGlm(upstream, glm)) {
      report.push([providerId, 'skipped: GLM subscription']);
      continue;
    }
    routes[providerId] = upstream;
    // ZCode's built-in OpenAI provider has no address of its own and speaks the Responses API.
    rule.config.api = { ...api, type: api?.type ?? 'openai-responses', baseUrl: gatewayUrl(providerId) };
    report.push([providerId, `routed to ${upstream}`]);
  }
  return report;
}

export function restoreProviders(data, routes) {
  const report = [];
  for (const rule of data.config.providerConfigRules.providerRules) {
    const { providerId } = rule;
    if (!isGatewayUrl(rule.config?.api?.baseUrl)) continue;
    const builtIn = providerId === 'openai' && (routes.openai ?? OPENAI_BASE) === OPENAI_BASE && rule.config.api.type === 'openai-responses';
    if (builtIn) delete rule.config.api;
    else if (routes[providerId]) rule.config.api.baseUrl = routes[providerId];
    else {
      report.push([providerId, 'left alone: no recorded upstream']);
      continue;
    }
    report.push([providerId, 'restored']);
  }
  return report;
}
