// Uses the Apps page of the real app with made-up settings of other AI apps: connects them, gives
// them the document tool, and checks that switching off brings back the very same files.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from './harness.mjs';

const home = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'thriftypiggy-app-'));
const put = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); return path; };
const CLAUDE = '{\n  // mine\n  "model": "opus"\n}\n';
const CODEX = '# mine\nmodel = "gpt-6-luna"\n\n[model_providers.work]\nname = "Work"\nbase_url = "https://llm.example.com/v1"\nenv_key = "WORK"\n';
const claude = put(join(home, '.claude', 'settings.json'), CLAUDE);
const codex = put(join(home, '.codex', 'config.toml'), CODEX);
mkdirSync(join(home, '.cursor'), { recursive: true });
const cursor = join(home, '.cursor', 'mcp.json');
const provider = http.createServer((req, res) => { req.resume(); res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"message":"no key"}}'); });
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));

const { S, G, main, log, click, text, sleep, until, openDashboard, stop } = await startApp({ port: 8804, hook: 9338, folder: home });
const zcode = join(home, '.zcode', 'v2', 'provider_config.json');
const addresses = () => JSON.parse(readFileSync(zcode, 'utf8')).config.providerConfigRules.providerRules.map(rule => rule.config.api?.baseUrl ?? '');
const settled = async (what, done) => { const [ok, ms] = await until(done, 9000); log(what, Boolean(ok), `${ms} ms`); await sleep(250); };
const fill = (label, value) => main.js(`(()=>{const field=[...document.querySelectorAll('label')].find(l=>l.innerText.trim().startsWith(${JSON.stringify(label)})).querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(value)});field.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);

await openDashboard();
await main.js(`location.hash='#/apps'`);
await settled('finds the AI apps on this PC and names the others', async () => { const page = await text(main); return ['ZCode', 'Claude Code', 'Codex', 'Cursor'].every(name => page.includes(name)) && /Not found on this PC: OpenCode, Claude Desktop/.test(page); });
await sleep(900);
writeFileSync(join(S, 'native-apps.png'), await main.pic());

await click(main, 'Shrink long chats in Claude Code');
await settled('asks how someone signs in to Claude Code', async () => /How do you sign in to Claude Code\?/.test(await text(main)));
await click(main, 'With my Claude plan');
await settled('leaves a plan alone', async () => /may only be used by Claude Code itself/.test(await text(main)) && readFileSync(claude, 'utf8') === CLAUDE);
await click(main, 'Shrink long chats in Claude Code');
await sleep(300);
await click(main, 'With an Anthropic API key');
await settled('connects Claude Code with a key', async () => readFileSync(claude, 'utf8').includes(`"ANTHROPIC_BASE_URL": "${G}/r/claude-code"`) && /waiting for its first request/.test(await text(main)));
await click(main, 'Shrink long chats in Codex');
await sleep(300);
await click(main, 'With my ChatGPT account');
await settled("connects Codex's own providers next to a ChatGPT account", async () => readFileSync(codex, 'utf8') === CODEX.replace('https://llm.example.com/v1', `${G}/r/codex-work`));
await click(main, 'Document tool in Cursor');
await settled('gives Cursor the document tool', async () => existsSync(cursor) && /mcp\.mjs/.test(readFileSync(cursor, 'utf8')));

await click(main, 'Add');
await sleep(300);
await fill('App', 'Cline');
await fill('Address it uses now', `http://127.0.0.1:${provider.address().port}/v1`);
await click(main, 'Get address');
await settled('makes an address for any other app', async () => (await text(main)).includes(`${G}/r/link-cline`));
await click(main, 'Test');
await settled('tests that address', async () => /127\.0\.0\.1:\d+ answers/.test(await text(main)));
await sleep(3200);
writeFileSync(join(S, 'native-apps-connected.png'), await main.pic());
await main.js(`document.querySelector('main').scrollTo(0, 9999)`);
await sleep(400);
writeFileSync(join(S, 'native-apps-more.png'), await main.pic());

const routed = addresses().filter(url => url.startsWith(G)).length;
await click(main, 'Shrink long chats in ZCode');
await settled('gives ZCode its own addresses back', async () => routed > 0 && !addresses().some(url => url.startsWith(G)));
await click(main, 'Shrink long chats in ZCode');
await settled('and connects it again', async () => addresses().filter(url => url.startsWith(G)).length >= routed);
for (const label of ['Shrink long chats in Claude Code', 'Shrink long chats in Codex', 'Document tool in Cursor']) { await click(main, label); await sleep(900); }
await settled('switching off brings back the very same files', async () => readFileSync(claude, 'utf8') === CLAUDE && readFileSync(codex, 'utf8') === CODEX && !existsSync(cursor));
await stop();
console.log(`Pictures: ${S}`);
process.exit();
