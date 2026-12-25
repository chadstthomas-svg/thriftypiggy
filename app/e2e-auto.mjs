// Auto in the real app: it goes into ZCode's list and out again without a trace, its staircases can be changed, and a limit
// can be set. Made-up data in a throwaway folder; no provider is asked anything.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from './harness.mjs';

const folder = mkdtempSync(join(tmpdir(), 'thriftypiggy-app-'));
mkdirSync(join(folder, 'data'), { recursive: true });
// The gateway already knows that the workstation is quick and that MiniMax is a plan.
writeFileSync(join(folder, 'data', 'limits.json'), JSON.stringify({ 'new-provider|Qwen4-35-A3B': { speeds: [3500] }, minimax: { subscribed: true } }));
const { S, G, main, log, click, text, until, openDashboard, stop } = await startApp({ port: 8806, hook: 9342, folder });
// Prices and plans belong to a maker's address. Nothing is ever sent there.
writeFileSync(join(S, 'routes.json'), JSON.stringify({ 'new-provider': 'http://127.0.0.1:9/v1', minimax: 'https://api.minimax.io/anthropic', openai: 'https://api.openai.com/v1' }));

const file = join(S, '.zcode', 'v2', 'provider_config.json');
const zcode = () => JSON.parse(readFileSync(file, 'utf8')).config;
const before = JSON.stringify(zcode());
const settings = async () => (await (await fetch(`${G}/api/settings`)).json()).settings;
const providers = async () => (await (await fetch(`${G}/api/providers`)).json()).providers.map(provider => provider.id);
const known = await providers();

await openDashboard();
await main.js("location.hash='#/auto'");
const [shown] = await until(async () => /Offer Auto in ZCode/.test(await text(main)), 15000);
log('the page is there, and Auto is off to begin with', Boolean(shown) && !/Real work/.test(await text(main)) && JSON.stringify(zcode()) === before);

await click(main, 'Offer Auto in ZCode');
const [on] = await until(async () => zcode().providerConfigRules.providerRules.find(rule => rule.providerName === 'ThriftyPiggy'));
log('switched on, Auto is the first entry in ZCode, with a password of its own', on?.config.personalModelIds[0] === 'Auto' && /^tp-[0-9a-f]{48}$/.test(on.config.access.apiKey) && zcode().providerOrder[0] === on.providerId && on.config.api.type === 'openai-responses', on?.config.api.baseUrl);
log('it is not listed as a provider', (await providers()).join() === known.join());
const steps = await settings();
log('it begins with the quick machine, the plan and the cheapest model, and a dearer one last', JSON.stringify(steps.autoSteps) === JSON.stringify({ quick: ['new-provider|Qwen4-35-A3B', 'minimax|MiniMax-M3', 'openai|gpt-6-luna'], work: ['minimax|MiniMax-M3', 'openai|gpt-6-luna', 'new-provider|Qwen4-35-A3B', 'openai|gpt-6-sol'] }) && steps.autoLimits.total === 5, JSON.stringify(steps.autoSteps));

const [listed] = await until(async () => /Real work/.test(await text(main)) && /Limits for a day/.test(await text(main)), 15000);
log('the staircases and limits are shown', Boolean(listed));
writeFileSync(join(S, 'native-auto.png'), await main.pic());

await click(main, 'Take OpenAI, gpt-6-sol out');
const [out] = await until(async () => !(await settings()).autoSteps.work.includes('openai|gpt-6-sol'));
log('a model can be taken out', Boolean(out));
// The first such button is in the list for quick things.
await click(main, 'Ask MiniMax, MiniMax-M3 earlier');
const [moved] = await until(async () => (await settings()).autoSteps.quick[0] === 'minimax|MiniMax-M3');
log('and moved up', Boolean(moved));

// A window nobody looks at sends no event of its own when a field is left.
const type = (label, value) => main.js(`(()=>{const i=document.querySelector('input[aria-label^=${JSON.stringify(label)}]');if(!i)return false;i.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,${JSON.stringify(value)});i.dispatchEvent(new Event('input',{bubbles:true}));setTimeout(()=>i.dispatchEvent(new FocusEvent('focusout',{bubbles:true})),50);return true})()`);
await type('gpt-6-luna, most in a day', '1.5');
const [limited] = await until(async () => (await settings()).autoLimits.models['openai|gpt-6-luna'] === 1.5);
log('a limit can be set', Boolean(limited));
await type('All paid models together', '');
const [free] = await until(async () => (await settings()).autoLimits.total === null);
log('and taken away', Boolean(free));

await click(main, 'Offer Auto in ZCode');
const [off] = await until(async () => JSON.stringify(zcode()) === before);
log('switched off, ZCode is as it was', Boolean(off));
log('what was set is still there for the next time', (await settings()).autoSteps.quick[0] === 'minimax|MiniMax-M3');
console.log(`pictures in ${S}`);
await stop();
