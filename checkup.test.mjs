import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { checkUp, codeOf } from './checkup.mjs';
import { loadConfig } from './server.mjs';
import { prepareFirstStart, welcomeAgain } from './settings.mjs';

const home = mkdtempSync(join(tmpdir(), 'scaledown-check-'));
after(() => rmSync(home, { recursive: true, force: true }));
const now = Date.parse('2026-12-24T12:00:00Z');
const good = { at: now - 60000, status: 200 };
const all = {
  version: '9.9.9', startedAt: new Date(now - 7200000).toISOString(), port: 47801, config: loadConfig({}), documents: true, canRemember: true, now,
  key: { ok: true, ms: 1234 }, links: [], linkTests: [], providers: [], notices: [], events: [], apps: []
};
const app = (id, name, route, tool = null, last = null) => ({ id, name, found: true, again: 'Restart it.', route, tool, last });
const by = (findings, title) => findings.results.find(item => item.title === title);

test('a healthy setup has no problems, and an empty one says what to do first', () => {
  const healthy = checkUp({ ...all, apps: [app('codex', 'Codex', { on: true, routes: [{ on: true }] }, { added: true, current: true }, good)] });
  assert.deepEqual(healthy.results.map(item => item.state), ['ok', 'ok', 'ok', 'ok']);
  const empty = checkUp({ ...all, key: null, apps: [app('codex', 'Codex', { on: false, routes: [] }, { added: false })] });
  assert.equal(by(empty, 'ScaleDown key').state, 'info');
  assert.equal(by(empty, 'No app is connected').fix.view, 'apps');
});

test('every kind of problem is found and comes with a way to fix it', () => {
  const findings = checkUp({
    ...all, documents: false, key: { ok: false, ms: 10, message: 'ScaleDown rejected the key.' }, config: { ...all.config, compactionEnabled: false },
    apps: [app('claude-code', 'Claude Code', { on: false, lost: true, routes: [] }, { added: true, current: false }), app('codex', 'Codex', { on: true, routes: [{ on: true }] }, null, { at: now - 1, status: 502 }), app('opencode', 'OpenCode', { on: true, routes: [{ on: true }] })],
    links: [{ id: 'link-a', name: 'Cline', last: null }], linkTests: [{ ok: false, message: 'No reply.' }],
    notices: [{ kind: 'quota', provider: 'a', title: 'A has used up its quota', text: 'x', view: 'providers' }, { kind: 'key', provider: 'scaledown', title: 'old', text: '', view: 'settings' }],
    providers: [{ id: 'a', name: 'A', viaGateway: true, last: { at: now, status: 429 } }, { id: 'b', name: 'B', viaGateway: true, last: { at: now, error: 'ECONNREFUSED' } }, { id: 'c', name: 'C', viaGateway: true, last: { at: now, error: 'cancelled' } }]
  });
  const states = Object.fromEntries(findings.results.map(item => [item.title, item.state]));
  assert.deepEqual(states, { Gateway: 'ok', 'ScaleDown key': 'bad', 'Shrinking is off': 'info', 'Document reader': 'bad', 'Claude Code': 'warn', 'Document tool in Claude Code': 'warn', Codex: 'bad', OpenCode: 'info', Cline: 'bad', 'A has used up its quota': 'bad', B: 'bad' });
  assert.deepEqual(by(findings, 'Document tool in Claude Code').fix, { label: 'Repair', method: 'PUT', path: 'apps/claude-code/tool', body: { on: true } });
  for (const item of findings.results) if (['warn', 'bad'].includes(item.state) && item.title !== 'Document reader') assert.ok(item.fix, item.title);
});

test('the report holds no names, addresses or messages', () => {
  const secret = 'http://10.0.0.7:8092/v1';
  const { report } = checkUp({
    ...all, apps: [app('zcode', 'ZCode', { on: true, routes: [{ on: true, name: 'My Server', upstream: secret }] }, null, good)],
    links: [{ id: 'link-private', name: 'Private app', baseUrl: secret, last: good }], linkTests: [{ ok: false, message: `${secret} could not be reached` }],
    notices: [{ kind: 'key', provider: 'mine', title: 'My Server rejected its API key', text: `sk-abc at ${secret}`, view: 'providers' }],
    providers: [{ id: 'mine', name: 'My Server', baseUrl: secret, apiType: 'openai-responses', billing: 'own', viaGateway: true, last: { at: now, error: `connect ECONNREFUSED ${secret}`, model: 'my-model', reason: 'private reason' } }],
    events: [{ at: now, kind: 'request', provider: 'mine', model: 'my-model', error: `connect ECONNREFUSED ${secret}` }, { at: now, kind: 'request', status: 429 }, { at: now, kind: 'request', status: 200 }, { at: now, kind: 'compaction_failed', error: 'ScaleDown request failed (502).' }, { at: now - 8 * 86400000, kind: 'request', status: 500 }]
  });
  assert.doesNotMatch(report, /10\.0\.0\.7|http|sk-|private|My Server|mine|my-model/i);
  assert.match(report, /^\[bad\] provider 1: openai-responses, own machine, last request ECONNREFUSED$/m);
  assert.match(report, /last 7 days: 3 requests/);
  assert.match(report, /failed requests: 429 x1, ECONNREFUSED x1/);
  assert.match(report, /failed shrinks: 502 x1/);
  assert.equal(codeOf('something with C:\\Users\\me'), 'other');
});

test('only a truly new install starts with the guide, and an uninstall brings it back', () => {
  const path = join(home, 'data', 'settings.json');
  const holdPath = join(home, 'hold', 'no-auto-route');
  const routes = join(home, 'routes.json');
  writeFileSync(routes, '{}');
  assert.equal(prepareFirstStart({ path, traces: [routes], holdPath }), false);
  assert.ok(!existsSync(path) && !existsSync(holdPath));
  rmSync(routes);
  assert.equal(prepareFirstStart({ path, traces: [routes], holdPath }), true);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { welcomed: false });
  assert.ok(existsSync(holdPath));
  assert.equal(prepareFirstStart({ path, traces: [routes], holdPath }), false);
  writeFileSync(path, '{"welcomed":true,"triggerTokens":90000}');
  welcomeAgain(path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { welcomed: false, triggerTokens: 90000 });
});
