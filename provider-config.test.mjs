import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  addProviderToConfig,
  buildProviderRule,
  listProviders,
  normalizeModelIds,
  slugifyProviderId,
  updateProviderInConfig
} from './provider-config.mjs';

const SECRET = 'sk-test-secret-value';

function fixture() {
  return {
    schemaVersion: 1,
    config: {
      providerOrder: ['existing'],
      providerConfigRules: {
        providerRules: [{
          providerId: 'existing',
          providerName: 'Existing',
          config: {
            group: 'standard-personal',
            access: { type: 'api-key', apiKey: 'old-key' },
            api: { type: 'openai-chat-completions', baseUrl: 'https://existing.example/v1' },
            personalModelIds: ['old-model'],
            modelOrder: ['old-model']
          }
        }]
      },
      modelConfigRules: {
        providerModelRules: [{ modelId: 'old-model', config: { enabled: true }, providerId: 'existing' }],
        manualProviderModelRules: []
      }
    }
  };
}

test('adds a provider rule, model rules, and the provider order entry', () => {
  const data = fixture();
  const summary = addProviderToConfig(data, {
    providerName: 'My Provider',
    apiType: 'openai-chat-completions',
    baseUrl: 'https://new.example/v1',
    apiKey: SECRET,
    modelIds: ['model-a', 'model-b']
  });

  assert.equal(summary.providerId, 'my-provider');
  assert.deepEqual(summary.models, ['model-a', 'model-b']);

  const rule = data.config.providerConfigRules.providerRules.find(item => item.providerId === 'my-provider');
  assert.equal(rule.config.access.apiKey, SECRET);
  assert.equal(rule.config.access.type, 'api-key');
  assert.equal(rule.config.api.type, 'openai-chat-completions');
  assert.equal(rule.config.api.baseUrl, 'https://new.example/v1');
  assert.equal(rule.config.group, 'standard-personal');
  assert.deepEqual(rule.config.modelOrder, ['model-a', 'model-b']);
  assert.ok(data.config.providerOrder.includes('my-provider'));

  const modelRules = data.config.modelConfigRules.providerModelRules.filter(item => item.providerId === 'my-provider');
  assert.deepEqual(modelRules.map(item => item.modelId).sort(), ['model-a', 'model-b']);
  assert.ok(modelRules.every(item => item.config.enabled === true));
});

test('leaves existing providers untouched and never returns the key', () => {
  const data = fixture();
  const before = JSON.stringify(data.config.providerConfigRules.providerRules[0]);
  const summary = addProviderToConfig(data, {
    providerName: 'Another',
    apiType: 'openai-chat-completions',
    baseUrl: 'https://another.example/v1',
    apiKey: SECRET,
    modelIds: ['m']
  });

  assert.equal(JSON.stringify(data.config.providerConfigRules.providerRules[0]), before);
  assert.ok(!JSON.stringify(summary).includes(SECRET));
  assert.ok(!JSON.stringify(summary).includes('apiKey'));
});

test('gives duplicate provider names distinct IDs', () => {
  assert.equal(slugifyProviderId('Same Name', []), 'same-name');
  assert.equal(slugifyProviderId('Same Name', ['same-name']), 'same-name-2');
  assert.equal(slugifyProviderId('Same Name', ['same-name', 'same-name-2']), 'same-name-3');
  assert.equal(slugifyProviderId('***', []), 'provider');
});

test('updates an existing provider key, base URL, and model list', () => {
  const data = fixture();
  const summary = updateProviderInConfig(data, {
    providerId: 'existing',
    apiKey: SECRET,
    baseUrl: 'https://updated.example/v1',
    modelIds: ['fresh-model']
  });

  assert.equal(summary.baseUrl, 'https://updated.example/v1');
  const rule = data.config.providerConfigRules.providerRules.find(item => item.providerId === 'existing');
  assert.equal(rule.config.access.apiKey, SECRET);
  assert.deepEqual(rule.config.personalModelIds, ['fresh-model']);

  const rules = data.config.modelConfigRules.providerModelRules.filter(item => item.providerId === 'existing');
  const fresh = rules.find(item => item.modelId === 'fresh-model');
  const stale = rules.find(item => item.modelId === 'old-model');
  assert.equal(fresh.config.enabled, true);
  assert.equal(stale.config.enabled, false);
});

test('rejects invalid input before anything is written', () => {
  assert.throws(() => buildProviderRule({ providerName: '', apiType: 'openai-chat-completions', baseUrl: 'https://x.example/v1', apiKey: SECRET, modelIds: ['m'] }), /Provider name is required/);
  assert.throws(() => buildProviderRule({ providerName: 'n', apiType: 'bogus', baseUrl: 'https://x.example/v1', apiKey: SECRET, modelIds: ['m'] }), /API type must be one of/);
  assert.throws(() => buildProviderRule({ providerName: 'n', apiType: 'openai-chat-completions', baseUrl: 'not a url', apiKey: SECRET, modelIds: ['m'] }), /valid URL/);
  assert.throws(() => buildProviderRule({ providerName: 'n', apiType: 'openai-chat-completions', baseUrl: 'https://user:pass@x.example/v1', apiKey: SECRET, modelIds: ['m'] }), /embedded credentials/);
  assert.throws(() => buildProviderRule({ providerName: 'n', apiType: 'openai-chat-completions', baseUrl: 'https://x.example/v1', apiKey: SECRET, modelIds: [] }), /At least one model ID/);
});

test('normalizes model ID lists and drops duplicates', () => {
  assert.deepEqual(normalizeModelIds('a, b ,a'), ['a', 'b']);
  assert.deepEqual(normalizeModelIds(['a', ' a ']), ['a']);
  assert.throws(() => normalizeModelIds(''), /At least one model ID/);
});

test('lists providers without exposing keys', async () => {
  const data = fixture();
  const providers = listProviders(data);
  assert.equal(providers.length, 1);
  assert.equal(providers[0].providerId, 'existing');
  assert.ok(!JSON.stringify(providers).includes('old-key'));
});

test('writes the config atomically and keeps a backup', async () => {
  const { addProviderToConfig: add, writeConfig } = await import('./provider-config.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'provider-config-'));
  const configPath = join(directory, 'provider_config.json');
  const backupDir = join(directory, 'backup');
  await writeFile(configPath, JSON.stringify(fixture(), null, 2));

  const data = JSON.parse(await readFile(configPath, 'utf8'));
  add(data, {
    providerName: 'Saved Provider',
    apiType: 'openai-chat-completions',
    baseUrl: 'https://saved.example/v1',
    apiKey: SECRET,
    modelIds: ['m1']
  });
  await writeConfig(configPath, data, { backupDir });

  const saved = JSON.parse(await readFile(configPath, 'utf8'));
  assert.ok(saved.config.providerConfigRules.providerRules.some(rule => rule.providerId === 'saved-provider'));

  const { readdir } = await import('node:fs/promises');
  const backups = await readdir(backupDir);
  assert.equal(backups.length, 1);
  assert.ok(backups[0].endsWith('.bak'));
});
