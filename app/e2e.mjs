// Presses the real app's buttons and compares what it shows with the data.
//   npm run test:app
import { writeFileSync } from 'node:fs';
import { startApp } from './harness.mjs';

const { S, G, D, tray, main, log, click, text, sleep, until,openDashboard, health, stop } = await startApp({ port: 8799, hook: 9333, folder: process.argv[2] });
const [figures]=await until(async()=>/tokens saved/i.test(await text(tray)));await sleep(1200);
writeFileSync(S+'/native-tray.png',await tray.pic());log('tray shows figures',!!figures);
await openDashboard();await until(async()=>/Share saved/.test(await text(main)));await sleep(2500);
log('tray button opens the dashboard',(await main.js('document.visibilityState+location.hash'))==='visible#/overview',await main.js('document.visibilityState+location.hash'));
const api=await (await fetch(G+'/api/overview?range=7d')).json();
const shown=await main.js(`[...document.querySelectorAll('article p:first-of-type')].filter((_,i)=>i%2==0).map(e=>e.innerText).join('|')+'|'+document.querySelector('section[aria-label="Share saved"] b').innerText`);
log('figures match the data',shown.includes(`|${api.totals.requests}|`)&&shown.endsWith(`|${Math.round(api.totals.percentSaved*100)}`),shown);
await main.js(`document.querySelector('article').dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerType:'mouse'}))`);
const [peek]=await until(async()=>/Actually sent/.test(await main.js(`document.querySelector('[role=tooltip]')?.innerText??''`)),5000);log('hovering a card opens its preview',peek);
await main.js(`document.querySelector('article').dispatchEvent(new PointerEvent('pointerout',{bubbles:true,pointerType:'mouse',relatedTarget:document.body}))`);await sleep(500);
// Dollars saved and in full: paid ones, or at list price where nothing is paid per token, as everywhere in this test.
const money=v=>v.priced?[v.moneySaved,v.full]:v.valued?[v.worthSaved,v.worthFull]:null;
const share=v=>{const [saved,full]=money(v)??[v.percentSaved,1];return Math.round(saved/full*100)+'%'};
const [best]=Object.values(api.providers).sort((a,b)=>(money(b)?.[0]??0)-(money(a)?.[0]??0)||b.saved-a.saved);
const board=await main.js(`[...document.querySelectorAll('section[aria-label="Savings leaderboard"] :is(p,li)')].map(e=>e.innerText.replace(/\\s+/g,' ').trim()).join('|')`);
log('the leaderboard shows the average, and the best saver first, in dollars and tokens',board.startsWith(`${share(api.totals)}|saved on average`)&&new RegExp(`\\|1 [^|]* tokens, at list price \\$[\\d.,]+ ${share(best)} saved\\|`).test(board)&&/ tokens, no public price \d+% saved/.test(board),board);
const shot=async(w,f)=>writeFileSync(`${S}/${f}`,await w.pic());
await shot(main,'native-main.png');
await main.js(`location.hash='#/activity'`);
const [green]=await until(()=>main.js(`(()=>{[...document.querySelectorAll('tbody tr')].find(r=>/% saved/.test(r.innerText))?.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerType:'mouse'}));const tip=document.querySelector('[role=tooltip]');return /% less than without shrinking/.test(tip?.innerText)&&/cb-up/.test(tip.querySelector('p').className)})()`),5000);
log('a request that was cheaper than the chat in full is shown in green',green===true);await shot(main,'native-activity.png');
await main.js(`location.hash='#/settings'`);await sleep(1500);
await click(main,'Dark');await sleep(1200);
log('tray panel closed itself',!(await tray.visible()));log('theme reaches the tray panel',(await tray.js(`document.querySelector('.cb').dataset.theme`))==='dark');await shot(main,'native-settings.png');
log('native settings shown',/Start with Windows/.test(await text(main)));
const auto=()=>main.js(`document.querySelector('[aria-label="Start with Windows"]').getAttribute('aria-checked')`);
const a0=await auto();await click(main,'Start with Windows');const [on]=await until(async()=>await auto()!==a0,5000);await click(main,'Start with Windows');const [back]=await until(async()=>await auto()===a0,5000);log('start with Windows switches on and back',Boolean(on&&back),`from ${a0}`);
let p=(await health()).pid;await click(main,'Restart');let [h,ms]=await until(async()=>{const x=await health();return x.pid!==p&&x});log('restart button replaces the gateway',!!h,`${ms}ms`);
const shrinks=async()=>(await (await fetch(G+'/api/settings')).json()).settings.compactionEnabled;
await click(tray,'Shrink long chats');const [off]=await until(async()=>await shrinks()===false,5000);log('tray switch turns compaction off',!!off);
// Pressed again once it shows that it is off, as a person would.
await until(()=>tray.js(`document.querySelector('[role=switch][aria-label="Shrink long chats"]').ariaChecked==='false'`),5000);await click(tray,'Shrink long chats');const [onAgain]=await until(async()=>await shrinks()===true,5000);log('and on again',!!onAgain);
await click(main,'System');await sleep(500);
await click(tray,'Quit').catch(()=>{}); // it may close before it can answer
const [gone]=await until(async()=>{try{await fetch(D+'/main/visible',{signal:AbortSignal.timeout(1000)});return false}catch{return true}});await sleep(500);log('quit closes the app, gateway stays',gone&&!!(await health()).pid);

await stop();
console.log(`Pictures: ${S}`);
process.exit();
