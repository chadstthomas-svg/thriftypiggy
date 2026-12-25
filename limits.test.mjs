import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createLimits, limitFrom, limitInList } from './limits.mjs';

const dir = await mkdtemp(join(tmpdir(), 'scaledown-limits-'));
after(() => rm(dir, { recursive: true, force: true }));
const config = (extra = {}) => ({ triggerTokens: 150000, preserveTokens: 40000, providerStarts: {}, ...extra });
const read = (provider, input, ms, extra = {}) => ({ kind: 'request', provider, model: 'M', status: 200, after: Math.round(input / 1.2), ms, usage: { input, cached: 0, output: 100 }, ...extra });

test('size limits are read from the ways providers word a refusal, and from nothing else', () => {
  for (const [text, limit] of [
    ['prompt exceeds the context window: 815730 tokens > 262143 maximum input tokens', 262143],
    ['prompt is too long: 205,000 tokens > 200,000 maximum', 200000],
    ["This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.", 128000],
    ['Range of input length should be [1, 258048]', 258048],
    ['request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it', 8192],
    ['Your token-plan 1-month quota has been exhausted. The quota will reset at 01-12 16:00:00 UTC.', null],
    ['Rate limit reached: 200000 tokens per minute', null], ['', null], [undefined, null]
  ]) assert.equal(limitFrom(text), limit, text);
  assert.equal(limitInList({ data: [{ id: 'small-model', context_length: 131072 }, { id: 'big-model', context_length: 262144 }] }, 'Big-Model'), 262144);
  assert.equal(limitInList({ data: [{ id: 'other', context_length: 5000 }] }, 'M'), null);
  assert.equal(limitInList('nonsense', 'M'), null);
});

test('who can take pictures: the list for known providers, a refusal for the others, and that is asked again later', async () => {
  let time = 1e12;
  const path = join(dir, 'sight.json');
  const make = () => createLimits({ config: config(), path, now: () => time, isOwn: id => id === 'mine', takes: (_provider, model) => (model === 'M' ? { pictures: false, files: null } : { pictures: true, files: null }) });
  const limits = make();
  assert.deepEqual(limits.sight('cloud', 'M'), { pictures: false, files: null });
  assert.deepEqual(limits.sight('cloud', 'other'), { pictures: true, files: null });
  assert.deepEqual(limits.sight('mine', 'M'), { pictures: null, files: null }, 'a list says nothing about your own machine');
  limits.refused('mine', 'M', { pictures: true, files: false });
  assert.deepEqual(make().sight('mine', 'M'), { pictures: false, files: null }, 'kept across restarts');
  time += 8 * 86400000;
  assert.deepEqual(limits.sight('mine', 'M'), { pictures: null, files: null });
});

test('a slow machine and a small model start sooner; a big cloud model keeps the usual point', () => {
  const limits = createLimits({ config: config(), isOwn: id => id !== 'cloud', listed: () => 1050000,
    history: [read('slow', 48000, 140000), read('slow', 40000, 115000), read('quick', 90000, 22000), { ...read('quick', 0, 5), status: 400, usage: null, reason: '272187 tokens > 200000 maximum input tokens' }] });
  const [cloud, slow, quick] = ['cloud', 'slow', 'quick'].map(id => limits.plan(id, 'M'));
  assert.deepEqual([cloud.start, cloud.keep, cloud.why], [150000, 40000, 'default']);
  assert.equal(slow.why, 'speed');
  assert.ok(slow.start > 35000 && slow.start < 50000 && slow.keep === Math.round(slow.start / 4), JSON.stringify(slow));
  assert.deepEqual([quick.why, quick.window], ['window', 200000]);
  assert.ok(quick.start > 100000 && quick.start < 130000 && quick.most < 200000 / 1.2);
});

test('your own start point wins, the lowest one stays usable, and only suitable requests are learned from', () => {
  const settings = config({ providerStarts: { slow: 90000 } });
  const limits = createLimits({ config: settings, isOwn: () => true });
  for (let i = 0; i < 5; i += 1) limits.learn(read('slow', 10000, 200000));
  assert.deepEqual([limits.plan('slow', 'M').start, limits.plan('slow', 'M').why, limits.plan('slow', 'M').automatic], [90000, 'chosen', 20000]);
  // Mostly cached, small, or a long answer: these say nothing about reading.
  limits.learn(read('b', 60000, 5000, { usage: { input: 60000, cached: 59000, output: 10 } }));
  limits.learn(read('b', 500, 9000));
  limits.learn(read('b', 60000, 700000, { usage: { input: 60000, cached: 0, output: 12000 } }));
  assert.equal(limits.plan('b', 'M').why, 'default');
  // Given up on after five minutes counts; stopped after ten seconds does not.
  limits.learn({ provider: 'b', model: 'M', status: 0, error: 'cancelled', ms: 10000, after: 100000 });
  assert.equal(limits.plan('b', 'M').speed, null);
  limits.learn({ provider: 'b', model: 'M', status: 0, error: 'cancelled', ms: 305000, after: 100000 });
  assert.equal(limits.plan('b', 'M').why, 'speed');
});

test('every model starts at the usual point, whatever it costs, and a start point can be set per model', () => {
  const settings = config();
  const limits = createLimits({ config: settings });
  const plan = (provider, model) => { const { start, keep, why } = limits.plan(provider, model); return [start, keep, why]; };
  assert.deepEqual(plan('cloud', 'large'), [150000, 40000, 'default']);
  settings.modelStarts = { 'cloud|large': 60000 };
  assert.deepEqual(plan('cloud', 'large'), [60000, 22500, 'chosen']);
  assert.deepEqual(plan('cloud', 'middle'), [150000, 40000, 'default'], 'other models of the provider keep theirs');
  settings.providerStarts = { cloud: 100000 };
  assert.deepEqual([plan('cloud', 'large')[0], plan('cloud', 'middle')[0]], [60000, 100000], 'the model comes before the provider');
});

test('it knows which models of a provider were ever used', () => {
  const limits = createLimits({ config: config(), history: [read('mine', 48000, 12000)] });
  assert.deepEqual([limits.modelsOf('mine'), limits.modelsOf('min')], [['M'], []]);
});

test('a plan is known by its key, or because the provider refuses a request over it', () => {
  const open = history => createLimits({ config: config(), path: join(dir, 'plans.json'), history });
  const limits = open([]);
  const steps = [[null, false], [true, true], [null, true], [false, false]];
  assert.deepEqual(steps.map(([said]) => { limits.subscribe('minimax', said); return limits.subscribed('minimax'); }), steps.map(([, now]) => now));
  limits.learn({ provider: 'minimax', model: 'MiniMax-M4', status: 402, reason: 'Insufficient balance. Top up or buy a Token Plan.' });
  assert.equal(limits.subscribed('minimax'), false, 'an offer is not a plan');
  const refusal = { provider: 'minimax', model: 'MiniMax-M4', status: 429, reason: 'Token Plan usage limit reached: Upgrade your plan or purchase Credits for more usage. (2056)' };
  limits.learn(refusal);
  assert.ok(limits.subscribed('minimax') && !limits.subscribed('openai'));
  assert.ok(open([]).subscribed('minimax'), 'after a restart too');
  limits.subscribe('minimax', false);
  assert.ok(open([{ kind: 'request', ...refusal }]).subscribed('minimax'), 'also when it happened before this version');
  assert.deepEqual(limits.modelsOf('minimax'), []);
});

test('what was learned survives a restart, and a machine of your own is asked for its limits once a day', async () => {
  const path = join(dir, 'limits.json');
  let time = 1e12;
  const asked = [];
  const fetchImpl = async (url, options) => { asked.push([String(url), options.headers]); return Response.json({ data: [{ id: 'm', context_length: 131072 }] }); };
  const make = (extra = {}) => createLimits({ config: config(), path, fetchImpl, now: () => time, isOwn: id => id === 'mine', ...extra });
  const limits = make({ history: [read('mine', 48000, 12000)] });
  await limits.look('cloud', 'M', 'https://x/models', {});
  await limits.look('mine', 'M', 'http://x/models', { authorization: 'Bearer k', cookie: 'private' });
  await limits.look('mine', 'M', 'http://x/models', {});
  assert.deepEqual(asked, [['http://x/models', { authorization: 'Bearer k' }]]);
  const again = make();
  assert.deepEqual([again.plan('mine', 'M').window, again.plan('mine', 'M').speed], [131072, 4000]);
  assert.ok(!(await readFile(path, 'utf8')).includes('Bearer'));
  time += 2 * 86400000;
  await again.look('mine', 'M', 'http://x/models', {});
  assert.equal(asked.length, 2);
});
