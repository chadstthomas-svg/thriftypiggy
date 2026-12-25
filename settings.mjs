import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { replaceFileSync } from './files.mjs';

// Choices made in the app. They override .env and apply to the next request.
const integer = (min, max) => value => Number.isInteger(value) && value >= min && value <= max;
const idList = value => Array.isArray(value) && value.length <= 200 && value.every(id => typeof id === 'string' && id.length <= 200);
const startOf = integer(20000, 1000000);
const starts = value => value !== null && typeof value === 'object' && !Array.isArray(value) && idList(Object.keys(value)) && Object.values(value).every(startOf);
const names = value => value !== null && typeof value === 'object' && !Array.isArray(value) && idList(Object.keys(value)) && idList(Object.values(value));
const steps = value => value === null || (typeof value === 'object' && ['quick', 'work'].every(kind => idList(value[kind]) && value[kind].every(id => id.includes('|'))));
const sums = value => value !== null && typeof value === 'object' && !Array.isArray(value) && idList(Object.keys(value)) && Object.values(value).every(sum => Number.isFinite(sum) && sum >= 0 && sum <= 1e12);
const RULES = {
  compactionEnabled: value => typeof value === 'boolean',
  triggerTokens: startOf,
  preserveTokens: integer(5000, 400000),
  compressRate: value => value === 'auto' || (typeof value === 'number' && value >= 0.1 && value <= 0.9),
  rememberChats: value => typeof value === 'boolean',
  // Text instead of pictures for models that cannot see. Everything is read on this PC.
  readPictures: value => typeof value === 'boolean',
  // Whether ScaleDown may shorten documents: not asked yet, yes or no.
  shrinkDocuments: value => ['ask', 'yes', 'no'].includes(value),
  autoRoute: value => typeof value === 'boolean',
  // False until the user is through the first-run guide.
  welcomed: value => typeof value === 'boolean',
  // GLM is left alone unless the user has a normal, pay-as-you-go key.
  routeGlm: value => typeof value === 'boolean',
  skippedProviders: idList,
  importedProviders: idList,
  bypassProviders: idList,
  // Start points set by hand, for "provider|model" or for a whole provider; every other model gets one worked out for it.
  modelStarts: starts,
  providerStarts: starts,
  // Who answers for Auto, in this order: { quick, work } with "provider|model", or null until Auto was switched on once.
  autoSteps: steps,
  // The most Auto may use in a day: `total` in dollars, and `models` in dollars, or in tokens where nothing is paid for them.
  autoLimits: value => value !== null && typeof value === 'object' && (value.total === null || (Number.isFinite(value.total) && value.total >= 0)) && sums(value.models),
  // For a model of a plan or of the user's own, "provider|model": the public model whose price says what it is worth.
  priceAs: names
};

export const publicSettings = config => Object.fromEntries(Object.keys(RULES).map(key => [key, config[key]]));

export function loadSettings(config, path, logger = console) {
  if (!path) return;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    for (const [key, valid] of Object.entries(RULES)) if (key in saved && valid(saved[key])) config[key] = saved[key];
  } catch (error) {
    if (error.code !== 'ENOENT') logger.warn(`[gateway] settings.json was ignored: ${error.message}`);
  }
}

function write(settings, path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(settings, null, 2)}\n`);
  replaceFileSync(`${path}.tmp`, path);
}

/**
 * Where nothing of this app has run before, the guide comes first, and ZCode's providers are left alone
 * until the user connects ZCode there. Any of the `traces` means that this is not a new install.
 */
export function prepareFirstStart({ path, traces, holdPath }) {
  if ([path, ...traces].some(file => existsSync(file))) return false;
  mkdirSync(dirname(holdPath), { recursive: true });
  writeFileSync(holdPath, '');
  write({ welcomed: false }, path);
  return true;
}

/** After an uninstall everything is disconnected, so the next install starts with the guide again. */
export function welcomeAgain(path) {
  let saved = {};
  try { saved = JSON.parse(readFileSync(path, 'utf8')); } catch { /* none yet, or unreadable and ignored anyway */ }
  write({ ...saved, welcomed: false }, path);
}

export function saveSettings(config, changes, path) {
  for (const [key, value] of Object.entries(changes ?? {})) {
    if (!Object.hasOwn(RULES, key)) throw new Error(`Unknown setting: ${key}.`);
    if (!RULES[key](value)) throw new Error(`That value is not allowed for ${key}.`);
  }
  const next = { ...publicSettings(config), ...changes };
  if (next.preserveTokens > next.triggerTokens / 2) throw new Error('Keep the recent part to half of the start point or less.');
  if (path) write(next, path);
  Object.assign(config, next);
  return next;
}
