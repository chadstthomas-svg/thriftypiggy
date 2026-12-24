import { arch, release } from 'node:os';

// "Check for problems": what works, what does not and what to do about it. The same findings make a
// report to copy into a bug report, without chats, keys, addresses or any name the user gave something.

const DAY = 86400000;
const failed = last => Boolean(last) && (last.error ? last.error !== 'cancelled' : last.status >= 400);
const said = last => (!last ? 'no request yet' : last.error ? `last request ${codeOf(last.error)}` : `last request ${last.status}`);
const seconds = ms => `${(ms / 1000).toFixed(1)} s`;

/** A short code out of an error, never its full text: that can hold an address. */
export function codeOf(error) {
  const text = String(error);
  return /\b(E[A-Z]{4,}|UND_ERR_\w+|ERR_\w+)\b/.exec(text)?.[1] ?? /\((\d{3})\)/.exec(text)?.[1] ?? (/^[a-z][a-z ]{2,30}$/.test(text) ? text : 'other');
}

function ago(at, now) {
  const minutes = Math.round((now - at) / 60000);
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : minutes < 2880 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`;
}

function tally(values) {
  const counts = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([value, count]) => `${value} x${count}`).join(', ') || 'none';
}

/**
 * Turns what the gateway knows into findings. `state` is ok, info, warn or bad. A `fix` either opens a
 * page (`view`) or is a change the app can make at once (`method`, `path`, `body`).
 */
export function checkUp({ version, startedAt, port, config, apps, links, linkTests, providers, notices, key, documents, canRemember, events, now = Date.now() }) {
  const results = [];
  const report = [];
  const add = (state, title, text, note, fix) => { results.push({ state, title, text, ...(fix ? { fix } : {}) }); report.push(`[${state}] ${note}`); };
  const open = (view, label) => ({ label, view });

  add('ok', 'Gateway', `Version ${version} is running on port ${port}.`, `gateway: port ${port === 8788 ? '8788' : 'chosen by setup'}, started ${ago(Date.parse(startedAt), now)}`);
  if (!key) add('info', 'ScaleDown key', 'There is none yet, so long chats are sent in full. Everything else works without it.', 'ScaleDown key: none', open('settings', 'Add key'));
  else if (key.ok) add('ok', 'ScaleDown key', `ScaleDown answered in ${seconds(key.ms)}.`, `ScaleDown key: works, ${seconds(key.ms)}`);
  else add('bad', 'ScaleDown key', `${key.message} Long chats are sent in full until this is fixed.`, `ScaleDown key: ${key.message}`, open('settings', 'Open Settings'));
  if (!config.compactionEnabled) add('info', 'Shrinking is off', 'Long chats are sent in full because you switched it off.', 'shrinking: switched off', { label: 'Switch on', method: 'PUT', path: 'settings', body: { compactionEnabled: true } });
  if (documents) add('ok', 'Document reader', 'It is ready.', 'document reader: ready');
  else add('bad', 'Document reader', 'It is missing. Install the app again to get it back.', 'document reader: missing');
  if (config.rememberChats && !canRemember) add('info', 'Shrunk chats', 'They are kept only until the gateway restarts. Start the app from the Start menu, then restart the gateway from its menu.', 'saved chats: not available');

  for (const app of apps.filter(item => item.found)) {
    const { route, tool, last } = app;
    if (route?.lost) add('warn', app.name, 'Its address was changed outside this app, so it talks to its provider directly.', `${app.id}: address changed by something else`, open('apps', 'Open Apps'));
    else if (route?.on) {
      const count = route.routes.filter(item => item.on).length;
      const note = `${app.id}: connected, routes ${count}, ${said(last)}`;
      if (app.id !== 'zcode' && failed(last)) add('bad', app.name, `Its last request failed ${ago(last.at, now)}.`, note, open('activity', 'Open Activity'));
      else if (!last) add('info', app.name, `It is connected, but nothing has come through yet. ${app.again}`, note);
      else add('ok', app.name, `${app.id === 'zcode' ? `${count} ${count === 1 ? 'provider is' : 'providers are'} connected` : 'It is connected'}. The last request came through ${ago(last.at, now)}.`, note);
    }
    if (tool?.added && !tool.current) add('warn', `Document tool in ${app.name}`, 'It points to another copy of this app.', `${app.id}: document tool points elsewhere`, { label: 'Repair', method: 'PUT', path: `apps/${app.id}/tool`, body: { on: true } });
    else if (tool?.added) report.push(`[ok] ${app.id}: document tool added`);
  }
  links.forEach((link, index) => {
    const test = linkTests[index];
    const note = `other address ${index + 1}: ${test.ok ? 'answers' : 'no answer'}, ${said(link.last)}`;
    if (test.ok) add('ok', link.name, 'The provider behind its address answers.', note);
    else add('bad', link.name, test.message, note, open('apps', 'Open Apps'));
  });
  if (!links.length && !apps.some(app => app.found && (app.route?.on || app.tool?.added))) add('info', 'No app is connected', 'Connect one under Apps and it shows up here.', 'apps: none connected', open('apps', 'Open Apps'));

  const told = new Set();
  for (const notice of notices.filter(item => ['quota', 'key'].includes(item.kind) && item.provider !== 'scaledown')) {
    told.add(notice.provider);
    add('bad', notice.title, notice.text, `a provider: ${notice.kind === 'key' ? 'rejects its key' : 'quota used up'}`, open(notice.view, `Open ${notice.view === 'apps' ? 'Apps' : 'Providers'}`));
  }
  providers.filter(provider => provider.viaGateway).forEach((provider, index) => {
    const { last } = provider;
    report.push(`[${failed(last) ? 'bad' : 'ok'}] provider ${index + 1}: ${provider.apiType}, ${{ own: 'own machine', plan: 'plan', list: 'pay per use' }[provider.billing] ?? 'unknown'}, ${said(last)}`);
    if (failed(last) && !told.has(provider.id)) results.push({ state: 'bad', title: provider.name, text: `Its last request failed ${ago(last.at, now)}${last.status >= 400 ? ` (${last.status})` : ''}.`, fix: open('activity', 'Open Activity') });
  });

  const recent = events.filter(event => event.at > now - 7 * DAY);
  const requests = recent.filter(event => event.kind === 'request');
  report.push('',
    `last 7 days: ${requests.length} requests, ${recent.filter(event => event.kind === 'compaction').length} chats shrunk`,
    `failed requests: ${tally(requests.filter(failed).map(event => (event.error ? codeOf(event.error) : event.status)))}`,
    `failed shrinks: ${tally(recent.filter(event => event.kind === 'compaction_failed').map(event => codeOf(event.error)))}`,
    `settings: start ${config.triggerTokens}, keep ${config.preserveTokens}, strength ${config.compressRate}, documents ${config.shrinkDocuments}, new providers ${config.autoRoute ? 'automatic' : 'by hand'}, GLM ${config.routeGlm ? 'on' : 'off'}`);
  const heading = [`ThriftyPiggy ${version}`, `Windows ${release()} ${arch()}, Node.js ${process.versions.node}`, `${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC`, ''];
  return { at: now, results, report: [...heading, ...report].join('\n') };
}
