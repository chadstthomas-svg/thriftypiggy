// A provider added in ZCode shows up routed, with its logo, and a used-up quota is announced
// once. Runs the real app against a throwaway ZCode folder.
import http from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { startApp } from './harness.mjs';

const { S, G, tray, main, log, click, text, sleep, until, openDashboard, stop } = await startApp({ port: 8795, hook: 9335, env: { GATEWAY_SYNC: '1', CODEX_HOME: 'Z:/none' } });
const quota = http.createServer((req, res) => { req.resume(); res.writeHead(429, { 'content-type': 'application/json' }).end('{"error":{"message":"Your monthly quota has been exhausted. It resets on January 12."}}'); });
await new Promise(resolve => quota.listen(0, '127.0.0.1', resolve));
const file = `${S}/.zcode/v2/provider_config.json`;
const providers = async () => (await (await fetch(`${G}/api/providers`)).json()).providers;
const notices = async () => (await (await fetch(`${G}/api/notices`)).json()).notices;

const [first] = await until(async () => (await providers()).find(p => p.id === 'new-provider-3')?.viaGateway);
log('a provider that ZCode talks to directly gets routed', Boolean(first));

const data = JSON.parse(readFileSync(file, 'utf8'));
data.config.providerConfigRules.providerRules.push({ providerId: 'acme', providerName: 'DeepSeek Pro', config: { access: { type: 'api-key', apiKey: 'demo' }, api: { type: 'openai-chat-completions', baseUrl: `http://127.0.0.1:${quota.address().port}/v1` }, personalModelIds: ['deepseek-chat'] } });
// Nothing is ever sent to this one. Its address is only there because prices belong to a maker's address.
data.config.providerConfigRules.providerRules.push({ providerId: 'cloud', providerName: 'Cloud Models', config: { access: { type: 'api-key', apiKey: 'demo' }, api: { type: 'anthropic-messages', baseUrl: 'https://api.minimax.io/anthropic' }, personalModelIds: ['MiniMax-M3', 'MiniMax-M4'] } });
writeFileSync(file, JSON.stringify(data));
const [added, ms] = await until(async () => (await providers()).find(p => p.id === 'acme')?.viaGateway);
log('a provider added in ZCode is routed by itself', Boolean(added), `${ms}ms`);
const [told] = await until(async () => (await notices()).find(n => n.id === 'added|acme')?.shown);
log('the tray announces it', Boolean(told));

await openDashboard();
await main.js("location.hash='#/providers'");
const [seen] = await until(async () => /DeepSeek Pro/.test(await text(main)), 15000);
log('it appears in the window', Boolean(seen));
let logos = '';
const zcode = existsSync(`${process.env.LOCALAPPDATA}/Programs/ZCode/resources/app.asar`); // GitHub's machines do not have it
if (zcode) await until(async () => { logos = await main.js("[...document.querySelectorAll('article img, section img')].filter(i => i.src.includes('/api/logo/')).map(i => i.src.split('/').pop() + ':' + (i.naturalWidth > 0)).join()"); return /deepseek:true/.test(logos) && !/false/.test(logos); }, 8000);
if (zcode) log('logos come from ZCode', /deepseek:true/.test(logos) && !/false/.test(logos), logos);

await fetch(`${G}/r/acme/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"deepseek-chat","messages":[{"role":"user","content":"hi"}]}' });
const [warned] = await until(async () => (await notices()).find(n => n.id === 'quota|acme')?.shown);
log('a used-up quota is announced', Boolean(warned));
const [explained] = await until(async () => /resets on January 12/.test(await text(main)) && /Providers \(1\)/.test(await text(main)), 15000);
log('the provider shows why', Boolean(explained), explained ? '' : JSON.stringify({ visible: await main.js('document.visibilityState'), at: await main.js('location.hash'), text: (await text(main)).slice(0, 700), notices: await notices() }));
writeFileSync(`${S}/providers.png`, await main.pic());

const starts = async () => (await providers()).find(p => p.id === 'cloud').starts.map(({ model, start, why }) => [model, start / 1000, why].join(' ')).join();
const [usual] = await until(async () => /M3 100 default,MiniMax-M4 100 default/.test(await starts()) && /Starts at 100K tokens/.test(await text(main)));
log('every model starts to shrink at the usual point', Boolean(usual), await starts());
const card = name => `[...document.querySelectorAll('section, article')].find(s => s.getAttribute('aria-label') === '${name}' || s.querySelector('h2')?.textContent === '${name}')`;
const change = (selector, value, event) => main.js(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(value)}); e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true; })()`).then(done => done && event ? main.js(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }))`) : done);
await main.js(`${card('Cloud Models')}?.querySelector('[aria-expanded]')?.click()`);
await until(() => change('select[aria-label^="Model of Cloud Models"]', 'MiniMax-M4'), 5000);
await until(() => main.js(`!!document.querySelector('input[aria-label="Start shrinking MiniMax-M4 at"]')`), 5000);
await main.js(`${card('Cloud Models')}.scrollIntoView({ block: 'center' })`);
await sleep(700);
writeFileSync(`${S}/starts.png`, await main.pic());
await change('input[aria-label="Start shrinking MiniMax-M4 at"]', '60000', true);
const [own] = await until(async () => /M3 100 default,MiniMax-M4 60 chosen/.test(await starts()), 8000);
log('its start point can be changed without touching the other models', Boolean(own), await starts());
await until(() => main.js(`(() => { const b = [...${card('Cloud Models')}.querySelectorAll('button')].find(b => b.textContent === 'Automatic'); if (!b || b.disabled) return false; b.click(); return true; })()`), 5000);
const [back] = await until(async () => /M3 100 default,MiniMax-M4 100 default/.test(await starts()), 8000);
log('and set back to automatic', Boolean(back), await starts());

// Nobody sells the model of this machine of your own, so its tokens can be valued like a similar one.
const homelab = async () => ({ ...(await providers()).find(p => p.id === 'new-provider-3').worth[0], ...(await (await fetch(`${G}/api/overview?range=30d`)).json()).providers['new-provider-3'] });
const unknown = await homelab();
await until(() => main.js(`(() => { const b = [...${card('Homelab')}.querySelectorAll('button')].find(b => b.textContent.startsWith('Pick')); b?.click(); return Boolean(b); })()`), 8000);
await until(() => main.js(`Boolean(document.querySelector('input[aria-label="Value big-model like"]')?.list?.options.length)`), 20000);
await change('input[aria-label="Value big-model like"]', 'openai/gpt-6-luna');
const [valued] = await until(async () => { const { picked, like, worthSaved } = await homelab(); return picked && like.id === 'openai/gpt-6-luna' && worthSaved > 0; }, 8000);
log('a model without a public price can be valued like another, for what it did before too', unknown.model === 'big-model' && !unknown.like && !unknown.worthSaved && unknown.saved > 0 && Boolean(valued), JSON.stringify(await homelab()).slice(0, 200));

await click(main, 'Use the gateway for DeepSeek Pro');
const [off] = await until(async () => (await providers()).find(p => p.id === 'acme')?.viaGateway === false);
await sleep(6000);
log('switching one off lasts', Boolean(off) && (await providers()).find(p => p.id === 'acme').viaGateway === false);
await main.js("location.hash='#/overview'");
await sleep(2500);
writeFileSync(`${S}/overview.png`, await main.pic());
writeFileSync(`${S}/tray.png`, await tray.pic());

await stop();
quota.close();
console.log(`Pictures: ${S}`);
process.exit();
