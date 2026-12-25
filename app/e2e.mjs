// Presses the real app's buttons and compares what it shows with the data.
//   npm run test:app
import { spawnSync } from 'node:child_process';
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
log('the leaderboard shows the average, and the best saver first, in dollars and tokens',board.startsWith(`${share(api.totals)}|saved on average`)&&new RegExp(`\\|1 [^|]* tokens, at list price \\$[\\d.,]+ ${share(best)} saved\\|`).test(board)&&/ tokens, no public price \d+% saved/.test(board)&&!board.includes('¢'),board);
const shot=async(w,f)=>writeFileSync(`${S}/${f}`,await w.pic());
await shot(main,'native-main.png');
await main.js(`location.hash='#/activity'`);
// The colour of the figure on a request's card, found by what its row and its card say.
const colour=async(row,says)=>{const [found]=await until(()=>main.js(`(()=>{[...document.querySelectorAll('tbody tr')].find(r=>${row}.test(r.innerText))?.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerType:'mouse'}));return [...document.querySelectorAll('[role=tooltip]')].find(t=>${says}.test(t.innerText))?.querySelector('p').className})()`),5000);return found?/cb-(up|down)/.exec(found)?.[1]??'none':'no card'};
const [cheaper,once,early,running]=[await colour(/\b52K \d+% saved/,/% less than without shrinking/),await colour(/\b50K \d+% saved/,/First after a shrink, so it costs more once/),await colour(/\b101K\b/,/Not shrunk yet, to save you money/),await colour(/\b104K\b/,/Sent in full while it was being shrunk/)];
log('a request that was cheaper than the chat in full is shown in green',cheaper==='up',cheaper);await shot(main,'native-activity.png');
log('the first one after a shrink, one sent while that was running, and one from before it paid, are not shown as a loss',once==='none'&&early==='none'&&running==='none',`${once}, ${early}, ${running}`);
await main.js(`location.hash='#/settings'`);await sleep(1500);
await click(main,'Dark');await sleep(1200);
log('tray panel closed itself',!(await tray.visible()));log('theme reaches the tray panel',(await tray.js(`document.querySelector('.cb').dataset.theme`))==='dark');await shot(main,'native-settings.png');
log('native settings shown',/Start with Windows/.test(await text(main)));
const auto=()=>main.js(`document.querySelector('[aria-label="Start with Windows"]').getAttribute('aria-checked')`);
// What starts when the owner of this PC signs in is their choice. The switch in this test must not reach it.
const signIn=()=>spawnSync('reg',['query','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'],{encoding:'utf8'}).stdout.split(/\r?\n/).filter(line=>/ThriftyPiggy/i.test(line)).join().trim()||'nothing';
const a0=await auto(),s0=signIn();await click(main,'Start with Windows');const [on]=await until(async()=>await auto()!==a0,5000);const s1=signIn();await click(main,'Start with Windows');const [back]=await until(async()=>await auto()===a0,5000);log('start with Windows switches on and back',Boolean(on&&back),`from ${a0}`);
const s2=signIn();log('what really starts with Windows on this PC stays as it was',s1===s0&&s2===s0,[s0,s1,s2].join(' -> '));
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
