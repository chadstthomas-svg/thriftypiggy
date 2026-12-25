import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { firstSteps, partsOfId } from './auto.mjs';
import { defaultConfigPath, modelsOf } from './provider-config.mjs';
import { gatewayUrl, isGatewayUrl, isGlm } from './routing.mjs';

// The models Auto can use are the ones ZCode has, with ZCode's own keys. They are read from its settings when they are needed
// and stay in memory only. Auto itself is one more provider in that list, whose key is a password made here: Auto spends the
// user's keys, so it does not answer everybody on this PC.

/** The name of ZCode's entry in the gateway's addresses; see auto-route.mjs. */
const ADDRESS = 'thriftypiggy';
const NAME = 'ThriftyPiggy';
const MODEL = 'Auto';
const GLM_MODEL = /(^|\/)glm/i;
/** A machine of one's own that reads slower than this many tokens a second is not suggested. */
const FAST_ENOUGH = 1000;
/** Plans whose terms allow any tool one person works with. The others are for the user to switch on. */
const ALLOWED_PLANS = /(^|\.)minimax(?:i\.com|\.io)$/;

const isAuto = rule => rule.config?.api?.baseUrl === gatewayUrl(ADDRESS);
const rulesOf = data => data.config.providerConfigRules.providerRules;

/** Puts Auto into ZCode's settings. Gives false when it is there already. */
export function addAuto(data) {
  if (rulesOf(data).some(isAuto)) return false;
  const taken = new Set(rulesOf(data).map(rule => rule.providerId));
  const providerId = [ADDRESS, ...Array.from({ length: 99 }, (_, at) => `${ADDRESS}-${at + 2}`)].find(id => !taken.has(id));
  rulesOf(data).push({
    providerId, providerName: NAME,
    config: { group: 'standard-personal', access: { type: 'api-key', apiKey: `tp-${randomBytes(24).toString('hex')}` }, api: { type: 'openai-responses', baseUrl: gatewayUrl(ADDRESS) }, personalModelIds: [MODEL], modelOrder: [MODEL] }
  });
  data.config.providerOrder.unshift(providerId);
  data.config.modelConfigRules.providerModelRules.push({
    modelId: MODEL, providerId,
    // The gateway shrinks a chat to what the model takes that answers, so ZCode need not.
    config: { enabled: true, properties: { contextWindow: 1000000, inputFormat: { supportsImage: true } }, optionSpecs: { reasoningLevel: { values: ['low', 'medium', 'high', 'xhigh', 'max'] } } }
  });
  return true;
}

/** Takes Auto out of ZCode's settings again. Gives false when it was not there. */
export function removeAuto(data) {
  const ids = new Set(rulesOf(data).filter(isAuto).map(rule => rule.providerId));
  if (!ids.size) return false;
  const { config } = data;
  config.providerConfigRules.providerRules = rulesOf(data).filter(rule => !ids.has(rule.providerId));
  config.providerOrder = config.providerOrder.filter(id => !ids.has(id));
  config.modelConfigRules.providerModelRules = config.modelConfigRules.providerModelRules.filter(rule => !ids.has(rule.providerId));
  return true;
}
export { isAuto };

export function createAutoModels({ configPath = defaultConfigPath(), read = null, routeOf, billingOf, limits, prices, logger = console }) {
  let stamp = -1;
  let data = null;

  // Read again whenever ZCode has saved it.
  function settings() {
    if (read) return read();
    try {
      const modified = statSync(configPath).mtimeMs;
      if (modified !== stamp) {
        data = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
        stamp = modified;
      }
    } catch (error) {
      if (error.code === 'ENOENT') data = null; // otherwise it is being written, and the last one still counts
      else if (!data) logger.warn(`[gateway] ZCode's settings could not be read for Auto: ${error.message}`);
    }
    return data;
  }

  /** The providers Auto may ask, with their real address. */
  function usable() {
    const all = settings();
    if (!all) return [];
    return rulesOf(all).flatMap(rule => {
      const { api, access } = rule.config ?? {};
      const address = isGatewayUrl(api?.baseUrl) && !isAuto(rule) ? routeOf(rule.providerId) : null;
      // GLM subscriptions are tied to ZCode, also when a normal key for GLM is routed.
      if (!address || isGlm(address)) return [];
      const { hostname: host } = new URL(address);
      const billing = billingOf(rule.providerId);
      if (!access?.apiKey && billing !== 'own') return [];
      // Of the providers with Anthropic's API, MiniMax takes chat completions as well.
      if (api.type === 'anthropic-messages' && !ALLOWED_PLANS.test(host)) return [];
      const models = modelsOf(all, rule).filter(model => !GLM_MODEL.test(model));
      // ZCode sorts its built-in models with the newest first.
      const newest = [...(rule.config.modelOrder ?? []), ...models].find(model => models.includes(model));
      return [{ id: rule.providerId, name: rule.providerName ?? rule.providerId, type: api.type, key: access?.apiKey ?? '', headers: api.headers ?? {}, host, billing, models, newest }];
    });
  }
  const ruleOf = (provider, model) => settings()?.config.modelConfigRules.providerModelRules.find(rule => rule.providerId === provider && rule.modelId === model)?.config ?? {};

  function list() {
    const found = {};
    for (const { id: provider, name, billing, models, newest } of usable()) for (const model of models) {
      const pictures = limits.sight(provider, model).pictures ?? (ruleOf(provider, model).properties?.inputFormat?.supportsImage || null);
      // Suggested are fast machines, the newest model of a plan, and of the paid ones only those that were used before: ZCode
      // lists many that nobody asked for.
      const main = billing === 'own' ? (limits.plan(provider, model).speed ?? 0) >= FAST_ENOUGH : billing === 'plan' ? model === newest : limits.modelsOf(provider).includes(model);
      found[`${provider}|${model}`] = { name: billing === 'list' ? model : name, provider: name, model, billing, sees: pictures, main };
    }
    return found;
  }

  return {
    list,

    /** What it takes to ask them: id -> { apiType, key, headers, host, models: { model: { levels, most } } }. */
    providers: () => Object.fromEntries(usable().map(({ id, type, key, headers, host, models }) => [id, {
      apiType: type, key, headers, host,
      models: Object.fromEntries(models.map(model => { const { optionSpecs = {} } = ruleOf(id, model); return [model, { levels: optionSpecs.reasoningLevel?.values ?? null, most: optionSpecs.maxOutputTokens?.max ?? null }]; }))
    }])),

    /** What the app has to send as its key, or null while Auto is not in ZCode's list. */
    password: () => { const all = settings(); return (all && rulesOf(all).find(isAuto)?.config.access?.apiKey) || null; },

    /** How long a machine of one's own reads a request of this size. */
    readSeconds(id, size) {
      const { provider, model } = partsOfId(id);
      if (billingOf(provider) !== 'own') return 0;
      const { speed, window, room } = limits.plan(provider, model);
      return size * (room ? window / room : 1.2) / (speed ?? 300);
    },

    /** What to begin with: the staircases, and limits for the paid models in them. */
    suggest() {
      const known = list();
      const price = id => { const { provider, model } = partsOfId(id); return prices.find(routeOf(provider), model)?.tiers[0][0] ?? null; };
      const steps = firstSteps(known, { price, allowed: id => ALLOWED_PLANS.test(new URL(routeOf(partsOfId(id).provider)).hostname) });
      const paid = steps.work.filter(id => known[id].billing === 'list');
      return { steps, limits: { total: 5, models: Object.fromEntries(paid.map((id, at) => [id, at ? 5 : 2])) } };
    }
  };
}
