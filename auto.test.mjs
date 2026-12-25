import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAuto, firstSteps, kindOf, readFailure, resetFrom, turnOf } from './auto.mjs';

const NOON = Date.UTC(2026, 11, 25, 12);
const quiet = { info() {}, warn() {} };
const [STUDIO, PLAN, LUNA, SOL] = ['studio|qwen', 'minimax|m4', 'openai|luna', 'openai|sol'];
const KNOWN = { [STUDIO]: { name: 'Qwen', billing: 'own', sees: true, main: true }, [PLAN]: { name: 'MiniMax', billing: 'plan', sees: false, main: true }, [LUNA]: { name: 'Luna', billing: 'list', sees: true }, [SOL]: { name: 'Sol', billing: 'list', sees: true } };

function setup({ steps = { quick: [STUDIO, PLAN, LUNA], work: [PLAN, LUNA, STUDIO, SOL] }, limits = {}, path = null } = {}) {
  const state = { now: NOON, spent: {}, busy: new Set(), known: { ...KNOWN } };
  const config = { autoSteps: steps, autoLimits: limits };
  const auto = createAuto({ config, path, list: () => state.known, spent: () => state.spent, busy: provider => state.busy.has(provider), now: () => state.now, logger: quiet,
    planOf: id => (id === STUDIO ? { most: 170000, speed: 3500, window: 256000, room: 208000 } : { most: 800000 }) });
  const pick = (more = {}) => auto.pick({ kind: 'work', session: 's', turn: 1, size: 20000, ...more });
  return { auto, pick, state, config };
}

test('quick things start at home, work with the plan', () => {
  const { pick } = setup();
  assert.equal(pick({ kind: 'quick' }).id, STUDIO);
  assert.equal(pick().id, PLAN);
});

test('a machine at work for a helper is left alone, and so is one that would read too long', () => {
  const { pick, state } = setup();
  assert.equal(pick({ kind: 'quick', size: 90000 }).id, PLAN, '90K tokens take it more than 20 seconds');
  state.busy.add('studio');
  assert.deepEqual(pick({ kind: 'quick' }), { id: PLAN, why: 'Qwen is working for something else' });
});

test('when the plan is used up the next one answers, until the plan is back', () => {
  const { auto, pick, state, config } = setup();
  const back = NOON + 3 * 3600000;
  auto.failed(PLAN, { kind: 'quota', until: back });
  const { id, why } = pick();
  assert.equal(id, LUNA);
  assert.match(why, /^MiniMax is used up until \d+:\d\d [AP]M$/);
  auto.answered({ session: 's', turn: 1, id: LUNA, size: 20000 });
  state.now = back + 1;
  assert.equal(pick().id, LUNA, 'the same message is finished by who began it');
  assert.equal(pick({ turn: 2 }).id, PLAN, 'the next one goes back');
  config.autoSteps = { quick: [], work: [STUDIO] };
  assert.equal(pick().id, STUDIO, 'a model that was taken out does not go on, not even with the same message');
});

test('a provider that is down is tried again later and later, and at once after it worked', () => {
  const { auto, pick, state } = setup();
  const rests = [];
  for (let at = 0; at < 6; at += 1) {
    auto.failed(PLAN, { kind: 'down' });
    const from = state.now;
    while (pick({ session: '' }).id !== PLAN) state.now += 60000;
    rests.push((state.now - from) / 60000);
  }
  assert.deepEqual(rests, [1, 2, 4, 8, 15, 15]);
  auto.answered({ session: '', id: PLAN, size: 1 });
  auto.failed(PLAN, { kind: 'down' });
  state.now += 60000;
  assert.equal(pick({ session: '' }).id, PLAN);
});

test('being busy is about one model, being out of credit about all of a provider', () => {
  const { auto, pick } = setup({ steps: { quick: [], work: [LUNA, SOL, PLAN] } });
  auto.failed(LUNA, { kind: 'busy' });
  assert.equal(pick().id, SOL);
  auto.failed(SOL, { kind: 'quota' });
  assert.equal(pick().id, PLAN);
  auto.failed(PLAN, { kind: 'request' });
  assert.equal(pick().id, PLAN, 'a bad request says nothing about the provider');
});

test('a limit for the day stops a model, and one for all stops every paid model but not the plan', () => {
  const { pick, state, config } = setup({ steps: { quick: [], work: [LUNA, SOL, PLAN] }, limits: { total: 5, models: { [LUNA]: 2, [PLAN]: 1000 } } });
  assert.equal(pick().id, LUNA);
  state.spent = { [LUNA]: { dollars: 2.01, tokens: 9 } };
  assert.deepEqual(pick(), { id: SOL, why: 'Luna reached its $2 for today' });
  state.spent[SOL] = { dollars: 3, tokens: 9 };
  assert.equal(pick().id, PLAN);
  state.spent[PLAN] = { tokens: 1000 };
  const { id, out } = pick();
  assert.equal(id, null);
  assert.deepEqual(out.map(one => [one.name, one.reason]), [['Luna', 'reached its $2 for today'], ['Sol', 'all paid models together reached $5 for today'], ['MiniMax', 'reached its tokens for today']]);
  config.autoLimits = {};
  assert.equal(pick().id, LUNA);
});

test('a machine too slow for a quick thing is still the last resort, but not for a whole minute and more', () => {
  const { auto, pick } = setup({ steps: { quick: [STUDIO, LUNA], work: [] } });
  assert.equal(pick({ kind: 'quick', size: 90000 }).id, LUNA);
  auto.failed(LUNA, { kind: 'quota' });
  assert.equal(pick({ kind: 'quick', size: 90000 }).id, STUDIO);
});

test('what a machine has just read does not count again', () => {
  const { auto, pick } = setup();
  auto.answered({ session: 's', turn: 1, id: STUDIO, size: 85000 });
  assert.equal(pick({ kind: 'quick', turn: 2, size: 90000 }).id, STUDIO);
  assert.equal(pick({ kind: 'quick', turn: 2, size: 90000, session: 'other' }).id, PLAN);
});

test('pictures go to one that can see, a memory to who knows the chat, and models gone from ZCode are passed over', () => {
  const { auto, pick, state } = setup();
  assert.equal(pick({ pictures: true }).id, LUNA);
  auto.answered({ session: 's', turn: 1, id: LUNA, size: 20000 });
  assert.equal(pick({ kind: 'memory' }).id, LUNA);
  assert.equal(pick({ kind: 'memory', session: 'unknown' }).id, STUDIO);
  delete state.known[PLAN];
  assert.equal(pick({ turn: 2 }).id, LUNA);
  assert.equal(pick({ turn: 2, skip: new Map([[LUNA, '']]) }).id, STUDIO);
});

test('who is out is still known after a restart, and can be woken', t => {
  const folder = mkdtempSync(join(tmpdir(), 'auto-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'auto.json');
  setup({ path }).auto.failed(PLAN, { kind: 'key' });
  const { auto, pick } = setup({ path });
  assert.equal(pick().why, 'MiniMax refuses its key');
  assert.equal(auto.status().work[0].against, 'refuses its key');
  auto.wake('minimax');
  assert.equal(pick().id, PLAN);
});

test('what the refusals of real providers mean', () => {
  const read = (status, reason, headers) => readFailure({ status, reason, headers, now: NOON });
  assert.deepEqual(read(429, 'Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)'), { kind: 'quota', until: null });
  assert.deepEqual(read(429, 'Your token-plan 1-month quota has been exhausted. The quota will reset at 01-12 16:00:00 UTC.'), { kind: 'quota', until: Date.UTC(2027, 0, 12, 16) });
  assert.deepEqual(read(429, 'credit_balance_exhausted'), { kind: 'quota', until: null });
  assert.deepEqual(read(429, 'Rate limit reached. Please try again in 1.5s.', { 'retry-after-ms': '1500' }), { kind: 'busy', until: NOON + 1500 });
  assert.deepEqual(read(429, 'Requests rate limit exceeded', { 'retry-after': '30' }), { kind: 'busy', until: NOON + 30000 });
  assert.equal(read(401, 'invalid x-api-key').kind, 'key');
  assert.equal(read(503, 'server_is_overloaded').kind, 'down');
  assert.equal(read(0, 'ENOTFOUND').kind, 'down');
  assert.equal(read(404, 'The model `x` does not exist').kind, 'missing');
  assert.equal(read(400, 'Invalid value for tools').kind, 'request');
});

test('the time a provider names, in the ways they write it', () => {
  assert.equal(resetFrom('resets at 2026-12-25T20:00:00Z', NOON), Date.UTC(2026, 11, 25, 20));
  assert.equal(resetFrom('back on 2026-12-26 08:00:00 +08:00', NOON), Date.UTC(2026, 11, 26, 0));
  assert.equal(resetFrom('available again Jan 3, 04:30 UTC', NOON), Date.UTC(2027, 0, 3, 4, 30));
  assert.equal(resetFrom('Please try again in 2h30m.', NOON), NOON + 9000000);
  assert.equal(resetFrom('it was reset at 2020-01-01T00:00:00Z', NOON), null);
  assert.equal(resetFrom('no idea', NOON), null);
});

test('what a request is for', () => {
  const read = { type: 'function_call', name: 'Read' };
  const edit = { type: 'function_call', name: 'Edit' };
  assert.equal(kindOf({ purpose: 'title', items: [] }), 'quick');
  assert.equal(kindOf({ purpose: 'memory', items: [] }), 'memory');
  assert.equal(kindOf({ purpose: 'chat', items: [read] }), 'quick');
  assert.equal(kindOf({ purpose: 'chat', items: [read, edit] }), 'work');
  assert.equal(kindOf({ purpose: 'helper', items: [read], tools: [{ name: 'Read' }, { name: 'Grep' }] }), 'quick');
  assert.equal(kindOf({ purpose: 'helper', items: [], tools: [{ name: 'Read' }, { name: 'Edit' }] }), 'work');
});

test('a notice from the app does not begin a new turn', () => {
  const says = text => ({ role: 'user', content: [{ type: 'input_text', text }] });
  assert.equal(turnOf([says('Fix it'), { type: 'function_call', call_id: 'a', name: 'Read', arguments: '{}' }, says('<system-reminder>\nTodo\n</system-reminder>')]), 1);
  assert.equal(turnOf([says('Fix it'), says('And this')]), 2);
});

test('the first staircases: home, plans whose terms were read, the cheapest paid model, and a dearer one only for work', () => {
  const known = { ...KNOWN, [LUNA]: { ...KNOWN[LUNA], main: true }, [SOL]: { ...KNOWN[SOL], main: true }, 'openai|old': { name: 'Old', billing: 'list', main: false }, 'mimo|pro': { name: 'MiMo', billing: 'plan', main: true }, 'openai|astra': { name: 'Astra', billing: 'list' }, 'lenovo|x': { name: 'X', billing: 'own', main: false } };
  assert.deepEqual(firstSteps(known, { price: id => ({ [LUNA]: 0.1, [SOL]: 2, 'openai|astra': 8, 'openai|old': 0.05 })[id] ?? null, allowed: id => id === PLAN }), { quick: [STUDIO, PLAN, LUNA], work: [PLAN, LUNA, STUDIO, SOL] });
  assert.deepEqual(firstSteps({ 'openai|old': known['openai|old'] }, { price: () => 1, allowed: () => false }).work, ['openai|old'], 'where none was ever used');
  const slow = { 'lenovo|x': known['lenovo|x'] };
  assert.deepEqual(firstSteps(slow, { price: () => null, allowed: () => false }), { quick: ['lenovo|x'], work: ['lenovo|x'] });
  assert.deepEqual(firstSteps({}, { price: () => null, allowed: () => false }), { quick: [], work: [] });
});
