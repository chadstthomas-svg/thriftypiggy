// The first start on a PC that has never seen this app: another program holds the port, the guide
// comes up, nothing is touched until something is connected, and one button puts it all back.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from './harness.mjs';

const port = 8805;
const home = mkdtempSync(join(tmpdir(), 'thriftypiggy-app-'));
const put = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); return path; };
const CLAUDE = '{\n  "model": "opus"\n}\n';
const CODEX = 'model = "gpt-6-luna"\n\n[model_providers.work]\nname = "Work"\nbase_url = "http://127.0.0.1:9/v1"\nenv_key = "WORK"\n';
const claude = put(join(home, '.claude', 'settings.json'), CLAUDE);
const codex = put(join(home, '.codex', 'config.toml'), CODEX);
const listen = async (server, at = 0) => { await new Promise(resolve => server.listen(at, '127.0.0.1', resolve)); return server.address().port; };
const stranger = http.createServer((_req, res) => { res.writeHead(404).end('not yours'); });
await listen(stranger, port);
// Stands in for ScaleDown and for a provider.
const service = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url === '/compress/raw/' ? { results: { success: true, compressed_prompt: 'CONDENSED_BY_STAND_IN' } } : { usage: { input_tokens: 10, output_tokens: 1 } }));
});
const origin = `http://127.0.0.1:${await listen(service)}`;

const { S, G, main, log, click, text, sleep, until, health, openDashboard, stop } = await startApp({
  port, hook: 9339, folder: home, fresh: true,
  env: { GATEWAY_SYNC: '1', SCALEDOWN_API_BASE_URL: origin, OPENAI_UPSTREAM_BASE_URL: `${origin}/v1`, SCALEDOWN_TRIGGER_TOKENS: '3000', SCALEDOWN_PRESERVE_TOKENS: '600', SCALEDOWN_MIN_ARCHIVE_TOKENS: '500' }
});
const settled = async (what, done, ms = 9000) => { const [ok, took] = await until(done, ms); log(what, Boolean(ok), `${took} ms`); await sleep(250); };
const shows = (pattern, ms) => until(async () => pattern.test(await text(main)), ms);
const zcode = join(home, '.zcode', 'v2', 'provider_config.json');
const ZCODE = JSON.parse(readFileSync(zcode, 'utf8'));
const addresses = () => JSON.parse(readFileSync(zcode, 'utf8')).config.providerConfigRules.providerRules.map(rule => rule.config.api?.baseUrl ?? '');
const own = ZCODE.config.providerConfigRules.providerRules.map(rule => rule.config.api?.baseUrl ?? '');
const direct = () => JSON.stringify(addresses()) === JSON.stringify(own);
const tool = () => existsSync(join(home, '.claude.json')) && /thriftypiggy/.test(readFileSync(join(home, '.claude.json'), 'utf8'));
const picture = async name => { await sleep(900); writeFileSync(join(S, `native-${name}.png`), await main.pic()); };

try {
  await settled('says which program holds the port', async () => new RegExp(`node is using port ${port}\\. Close it`).test(readFileSync(join(S, 'data', 'app.log'), 'utf8')), 25000);
  stranger.closeAllConnections();
  await new Promise(resolve => stranger.close(resolve));
  await settled('starts by itself once the port is free', async () => (await health()).scaledownKeyConfigured === false, 20000);
  await openDashboard();
  await settled('a new install begins with the guide', async () => { const page = await text(main); return ['Welcome', 'What goes where', 'ZCode', 'Claude Code', 'Codex', 'ScaleDown key'].every(part => page.includes(part)) && !/Providers/.test(page); }, 20000);
  if (process.exitCode) throw new Error(`The guide did not appear. The window shows: ${JSON.stringify(await main.js('({ url: location.href, ready: document.readyState, hidden: document.hidden, text: document.body.innerText.slice(0, 300) })'))}; the panel shows: ${JSON.stringify(await main.js('0') === 0 && String(await text(main)).slice(0, 80))}`);
  await picture('welcome');
  await sleep(2500);
  log('no app has been touched so far', direct() && readFileSync(claude, 'utf8') === CLAUDE && readFileSync(codex, 'utf8') === CODEX);

  await click(main, 'Connect Claude Code');
  await shows(/How do you sign in to Claude Code\?/, 5000);
  await click(main, 'With my Claude plan');
  await shows(/may only be used by Claude Code itself/, 5000);
  await click(main, 'Add document tool');
  await settled('a Claude plan gets the document tool and stays direct', async () => tool() && readFileSync(claude, 'utf8') === CLAUDE);
  await click(main, 'Connect Codex');
  await shows(/How do you sign in to Codex\?/, 5000);
  await click(main, 'With my ChatGPT account');
  await settled('connects Codex', async () => readFileSync(codex, 'utf8').includes(`${G}/r/codex-work`));
  await click(main, 'Connect ZCode');
  await settled('connects ZCode', async () => addresses().some(url => url.startsWith(G)));

  await main.js(`(()=>{const field=document.querySelector('input[type=password]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'made-up-key-123');field.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await sleep(200);
  await click(main, 'Save key');
  await settled('saves and checks the key', async () => /The key works/.test(await text(main)) && (await health()).scaledownKeyConfigured);
  await main.js(`document.querySelector('main').scrollTo(0, 9999)`);
  await picture('welcome-connected');
  await click(main, 'Open the dashboard');
  await settled('then shows the dashboard, for good', async () => /Input tokens saved/.test(await text(main)) && JSON.parse(readFileSync(join(S, 'data', 'settings.json'), 'utf8')).welcomed === true);

  // A long chat, sent twice as an app would: the first time it is shrunk in the background.
  const input = [{ role: 'user', content: 'Start' }];
  for (let i = 0; i < 12; i += 1) input.push({ role: 'assistant', content: `Step ${i}, the port is 48${10 + i}` }, { type: 'function_call', call_id: `c${i}`, name: 'Read', arguments: JSON.stringify({ file_path: `C:\\work\\part-${i % 3}.mjs` }) }, { type: 'function_call_output', call_id: `c${i}`, output: 'detail '.repeat(300) });
  const send = () => fetch(`${G}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer x' }, body: JSON.stringify({ model: 'gpt-6-luna', input }) });
  await send();
  await until(async () => (await (await fetch(`${G}/api/activity`)).json()).events.some(event => event.kind === 'compaction'), 10000);
  await send();
  await main.js(`location.hash='#/activity'`);
  await shows(/What happened/, 5000);
  await click(main, 'Shrunk chats');
  await settled('shows what the model gets instead of the older part', async () => { const page = await text(main); return page.includes('CONDENSED_BY_STAND_IN') && page.includes('the port is 4811') && /Files it worked with\s+only read in C:\\work: part-/i.test(page); });
  log('and shows it to nobody else', (await fetch(`${G}/api/chats`)).status === 403);
  await picture('chats');

  await main.js(`location.hash='#/settings'`);
  await shows(/Something not working\?/, 5000);
  await click(main, 'Check for problems');
  await settled('checks everything', async () => /ScaleDown answered in/.test(await text(main)) && /Document reader/.test(await text(main)));
  const report = await main.js(`document.querySelector('pre[aria-label=Report]').textContent`);
  log('the report names no provider, address or key', /^\[ok\] ScaleDown key: works/m.test(report) && !/127\.0|http|made-up|Workstation|MiniMax|big-model|Work\b/.test(report));
  await main.js(`document.querySelector('main').scrollTo(0, 9999)`);
  await picture('checkup');

  await main.js(`location.hash='#/apps'`);
  await shows(/Put everything back/, 5000);
  await click(main, 'Put everything back');
  await sleep(300);
  await click(main, 'Yes, disconnect all');
  await settled('one button puts every app back', async () => direct() && !tool() && readFileSync(claude, 'utf8') === CLAUDE && readFileSync(codex, 'utf8') === CODEX);
  await shows(/own settings back/, 5000);
  await main.js(`document.querySelector('main').scrollTo(0, 9999)`);
  await picture('put-back');
  await sleep(4500);
  log('and they stay that way', direct());
} finally {
  await stop();
  service.closeAllConnections();
}
console.log(`Pictures: ${S}`);
process.exit();
