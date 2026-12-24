import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gatewayUrl, restoreProviders, routeProviders } from './routing.mjs';
import { normalizeParams } from './shim.mjs';

const rule = (providerId, type, baseUrl) => ({ providerId, config: { api: baseUrl ? { type, baseUrl } : undefined } });
const make = () => ({ config: { providerConfigRules: { providerRules: [
  rule('openai', 'openai-responses', 'http://127.0.0.1:8788/v1'),
  rule('minimax', 'anthropic-messages', 'https://api.minimax.io/anthropic'),
  rule('local', 'openai-chat-completions', 'http://10.0.0.5:8088/v1/'),
  rule('zai', 'openai-chat-completions', 'https://api.z.ai/api/coding/paas/v4'),
  rule('bare')
] } } });
const urls = data => data.config.providerConfigRules.providerRules.map(item => item.config.api?.baseUrl);

test('routes every provider except GLM, upgrades the old OpenAI route, and is repeatable', () => {
  const data = make();
  const routes = {};
  routeProviders(data, routes);
  assert.deepEqual(routes, { openai: 'https://api.openai.com/v1', minimax: 'https://api.minimax.io/anthropic', local: 'http://10.0.0.5:8088/v1' });
  assert.deepEqual(urls(data), [gatewayUrl('openai'), gatewayUrl('minimax'), gatewayUrl('local'), 'https://api.z.ai/api/coding/paas/v4', undefined]);
  const snapshot = JSON.stringify([data, routes]);
  routeProviders(data, routes);
  assert.equal(JSON.stringify([data, routes]), snapshot);
});

test('restore puts the original addresses back', () => {
  const data = make();
  const routes = {};
  routeProviders(data, routes);
  restoreProviders(data, routes);
  assert.deepEqual(urls(data), [undefined, 'https://api.minimax.io/anthropic', 'http://10.0.0.5:8088/v1', 'https://api.z.ai/api/coding/paas/v4', undefined]);
});

test('translates Responses-style fields only for the OpenAI chat endpoint', () => {
  const body = { model: 'm', reasoning: { effort: 'high' }, max_output_tokens: 9 };
  assert.deepEqual(normalizeParams(body, '/chat/completions', 'https://api.openai.com/v1'), { model: 'm', reasoning_effort: 'high', max_completion_tokens: 9 });
  assert.equal(normalizeParams(body, '/chat/completions', 'http://10.0.0.5:8088/v1'), body);
  assert.equal(normalizeParams(body, '/responses', 'https://api.openai.com/v1'), body);
});

test("an address of one's own for OpenAI is kept and comes back as it was", () => {
  const own = { type: 'openai-chat-completions', baseUrl: 'https://proxy.example.com/v1' };
  const make = api => ({ config: { providerConfigRules: { providerRules: [{ providerId: 'openai', config: { access: { apiKey: 'x' }, ...(api ? { api } : {}) } }] } } });
  for (const [before, type] of [[own, 'openai-chat-completions'], [undefined, 'openai-responses'], [{ ...own, baseUrl: 'https://api.openai.com/v1' }, 'openai-chat-completions']]) {
    const data = make(before);
    const routes = {};
    routeProviders(data, routes);
    assert.deepEqual(data.config.providerConfigRules.providerRules[0].config.api, { type, baseUrl: gatewayUrl('openai') });
    restoreProviders(data, routes);
    assert.deepEqual(data, make(before));
  }
});
