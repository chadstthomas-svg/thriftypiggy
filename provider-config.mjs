import { homedir } from 'node:os';
import { join } from 'node:path';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { replaceFile } from './files.mjs';
import { isGatewayUrl, readRoutes, routeProviders, writeRoutes } from './routing.mjs';

export const API_TYPES = ['openai-chat-completions', 'openai-responses', 'anthropic-messages'];

const MAX_STDIN_BYTES = 64 * 1024;

export function defaultConfigPath() {
  return join(process.env.USERPROFILE || homedir(), '.zcode', 'v2', 'provider_config.json');
}

export function defaultBackupDir() {
  return join(process.env.USERPROFILE || homedir(), '.zcode', 'backup');
}

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} is required.`);
  }
  return value.trim();
}

function validateApiType(value) {
  const apiType = requireText(value, 'API type');
  if (!API_TYPES.includes(apiType)) {
    throw new Error(`API type must be one of: ${API_TYPES.join(', ')}.`);
  }
  return apiType;
}

function validateBaseUrl(value) {
  const raw = requireText(value, 'Base URL');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Base URL must be a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Base URL must use http or https.');
  }
  if (url.username || url.password) {
    throw new Error('Base URL must not contain embedded credentials.');
  }
  return raw;
}

export function normalizeModelIds(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(',');
  const ids = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (ids.includes(trimmed)) continue;
    ids.push(trimmed);
  }
  if (ids.length === 0) {
    throw new Error('At least one model ID is required.');
  }
  if (ids.length > 64) {
    throw new Error('At most 64 model IDs are supported.');
  }
  return ids;
}

export function slugifyProviderId(name, takenIds = []) {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'provider';

  let candidate = base;
  let suffix = 2;
  while (takenIds.includes(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export function buildProviderRule(input, takenIds = []) {
  const providerName = requireText(input.providerName, 'Provider name');
  const apiType = validateApiType(input.apiType);
  const baseUrl = validateBaseUrl(input.baseUrl);
  const apiKey = requireText(input.apiKey, 'API key');
  const modelIds = normalizeModelIds(input.modelIds);

  return {
    providerId: slugifyProviderId(providerName, takenIds),
    providerName,
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey },
      api: { type: apiType, baseUrl },
      personalModelIds: modelIds,
      modelOrder: [...modelIds]
    }
  };
}

function ensureShape(data) {
  const config = data?.config;
  if (!config) throw new Error('The provider config has no config section.');
  if (!Array.isArray(config.providerConfigRules?.providerRules)) {
    throw new Error('The provider config has no providerRules list.');
  }
  if (!Array.isArray(config.modelConfigRules?.providerModelRules)) {
    throw new Error('The provider config has no providerModelRules list.');
  }
  if (!Array.isArray(config.providerOrder)) {
    throw new Error('The provider config has no providerOrder list.');
  }
  return config;
}

export function addProviderToConfig(data, input) {
  const config = ensureShape(data);
  const takenIds = config.providerConfigRules.providerRules.map(rule => rule.providerId);
  const rule = buildProviderRule(input, takenIds);

  config.providerConfigRules.providerRules.push(rule);
  config.providerOrder.push(rule.providerId);
  for (const modelId of rule.config.personalModelIds) {
    config.modelConfigRules.providerModelRules.push({
      modelId,
      config: { enabled: true },
      providerId: rule.providerId
    });
  }

  return summarizeProvider(rule);
}

export function updateProviderInConfig(data, input) {
  const config = ensureShape(data);
  const providerId = requireText(input.providerId, 'Provider ID');
  const rule = config.providerConfigRules.providerRules.find(item => item.providerId === providerId);
  if (!rule) throw new Error(`No provider with ID "${providerId}" was found.`);

  if (input.apiKey !== undefined) {
    rule.config.access = { ...rule.config.access, apiKey: requireText(input.apiKey, 'API key') };
  }
  if (input.baseUrl !== undefined) {
    rule.config.api = { ...rule.config.api, baseUrl: validateBaseUrl(input.baseUrl) };
  }
  if (input.modelIds !== undefined) {
    const modelIds = normalizeModelIds(input.modelIds);
    rule.config.personalModelIds = modelIds;
    rule.config.modelOrder = [...modelIds];

    const existing = new Map(
      config.modelConfigRules.providerModelRules
        .filter(item => item.providerId === providerId)
        .map(item => [item.modelId, item])
    );
    for (const modelId of modelIds) {
      if (existing.has(modelId)) {
        existing.get(modelId).config = { ...existing.get(modelId).config, enabled: true };
      } else {
        config.modelConfigRules.providerModelRules.push({
          modelId,
          config: { enabled: true },
          providerId
        });
      }
    }
    for (const [modelId, item] of existing) {
      if (!modelIds.includes(modelId)) {
        item.config = { ...item.config, enabled: false };
      }
    }
  }

  return summarizeProvider(rule);
}

export function summarizeProvider(rule) {
  return {
    providerId: rule.providerId,
    providerName: rule.providerName,
    apiType: rule.config?.api?.type ?? null,
    baseUrl: rule.config?.api?.baseUrl ?? null,
    models: rule.config?.personalModelIds ?? []
  };
}

/** A provider's own list, plus built-in models ZCode only records in its order, minus any switched off. */
export function modelsOf(data, rule) {
  const states = new Map(data.config.modelConfigRules.providerModelRules.filter(item => item.providerId === rule.providerId).map(item => [item.modelId, item.config?.enabled !== false]));
  const enabled = [...states].filter(([, on]) => on).map(([id]) => id);
  return [...new Set([...(rule.config?.personalModelIds ?? []), ...enabled, ...(rule.config?.modelOrder ?? [])])].filter(id => states.get(id) !== false);
}

export function listProviders(data) {
  const config = ensureShape(data);
  return config.providerConfigRules.providerRules.map(summarizeProvider);
}

export async function readConfig(configPath = defaultConfigPath()) {
  const source = await readFile(configPath, 'utf8');
  return JSON.parse(source.replace(/^\uFEFF/, ''));
}

export async function writeConfig(configPath, data, { backupDir = defaultBackupDir() } = {}) {
  await mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await copyFile(configPath, join(backupDir, `provider_config.json.${stamp}.bak`));

  const temporaryPath = `${configPath}.tmp-${process.pid}`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await replaceFile(temporaryPath, configPath);
  } catch (error) {
    await import('node:fs/promises').then(fs => fs.unlink(temporaryPath)).catch(() => {});
    throw error;
  }
}

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_STDIN_BYTES) throw new Error('Input is larger than the allowed size.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function printSummary(summary) {
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

async function main() {
  const [command, ...flags] = process.argv.slice(2);
  const dryRun = flags.includes('--dry-run');
  const configPath = defaultConfigPath();

  if (command === 'list') {
    const data = await readConfig(configPath);
    const routes = await readRoutes();
    const providers = listProviders(data).map(provider => (
      isGatewayUrl(provider.baseUrl) ? { ...provider, baseUrl: routes[provider.providerId] ?? provider.baseUrl, viaGateway: true } : provider
    ));
    if (flags.includes('--json')) {
      process.stdout.write(`${JSON.stringify(providers)}\n`);
      return;
    }
    for (const provider of providers) {
      process.stdout.write(`${provider.providerId}\t${provider.providerName}\t${provider.apiType}\t${provider.models.length} models\n`);
    }
    return;
  }

  if (command === 'add' || command === 'update') {
    const raw = await readStdin();
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      throw new Error('The provider payload was not valid JSON.');
    }
    if (!input || typeof input !== 'object') throw new Error('The provider payload must be an object.');

    const data = await readConfig(configPath);
    const summary = command === 'add'
      ? addProviderToConfig(data, input)
      : updateProviderInConfig(data, input);

    if (!dryRun) {
      // New providers and changed base URLs go through the gateway like the rest.
      const routes = await readRoutes();
      routeProviders(data, routes);
      await writeRoutes(routes);
      await writeConfig(configPath, data);
    }
    printSummary(summary);
    if (dryRun) {
      process.stdout.write('dry run: no settings were changed.\n');
    }
    return;
  }

  throw new Error('Usage: provider-config.mjs <add|update|list> [--json] [--dry-run]');
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).href;
if (invokedDirectly) {
  main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
