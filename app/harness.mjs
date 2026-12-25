// Starts the real Windows app against a throwaway gateway with made-up data. Nothing here
// touches ZCode's settings or the live gateway on port 8788.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMetrics } from '../metrics.mjs';

/** With `fresh`, the app finds a PC where it has never run: no routes, no history and no key. */
export async function startApp({ port, hook, folder = mkdtempSync(join(tmpdir(), 'thriftypiggy-app-')), env = {}, fresh = false }) {
const S = folder;
mkdirSync(join(S, '.zcode', 'v2'), { recursive: true });
mkdirSync(join(S, 'data'), { recursive: true });

// Thirty days of simulated use.
let t=Date.now()-30*864e5; const end=Date.now(); let x=7; const r=()=>(x=x*16807%2147483647)/2147483647; const m=createMetrics({path:S+'/data/metrics.json',now:()=>t,saveDelayMs:1e9});
const P=[['openai','gpt-6-luna',.5],['minimax','MiniMax-M3',.25],['new-provider-2','qwen4-max',.1],['new-provider','Qwen4-35-A3B',.1],['new-provider-3','big-model',.05]];
while(!fresh&&t<end-6e4){const h=new Date(t).getHours();const busy=h>8&&h<23?1:.06;if(r()<busy*.5){let q=r(),p=P.find(z=>(q-=z[2])<0)??P[0];const before=Math.round(8000+r()**3*420000);const c=before>150000;const bad=r()<.03;
 m.request({provider:p[0],model:p[1],status:bad?429:200,ms:900+r()*40000,before,after:c?Math.round(before*(.3+r()*.25)):before,compacted:c,usage:bad?null:{input:before*.5|0,cached:before*.5*(.7+r()*.28)|0,output:900}});
 if(c&&r()<.12)m.compaction({provider:p[0],method:'compress',archived:before*.7|0,ms:38000});if(r()<.004)m.compactionFailed({provider:p[0],error:'ScaleDown request failed (502).'})}
 t+=(6+r()*22)*6e4}
// At last one chat as it gets shrunk: in full while that would not pay yet, and while it runs, then the first shrunk request, which costs more once, and the next.
const chat=(before,after,cached,more)=>{t+=2e4;m.request({provider:'openai',model:'gpt-6-luna',status:200,ms:4000,before,after,compacted:after<before,start:100000,usage:{input:after,cached,output:300},...more})};
if(!fresh){t=end-3e5;chat(98000,98000,96000);chat(101000,101000,98000,{early:true});chat(104000,104000,101000,{shrinking:true});m.compaction({provider:'openai',method:'compress',archived:60000,ms:15000});chat(106000,50000,8000);chat(108000,52000,50000);m.flush()}
const mk=(id,n,type,url,models)=>({providerId:id,providerName:n,config:{access:{type:'api-key',apiKey:'demo-key'},api:{type,baseUrl:url},personalModelIds:models}});
const R=[mk('new-provider','Workstation','openai-chat-completions',`http://127.0.0.1:${port}/r/new-provider`,['Qwen4-35-A3B']),mk('minimax','MiniMax','anthropic-messages',`http://127.0.0.1:${port}/r/minimax`,['MiniMax-M3']),mk('new-provider-2','Qwen','openai-chat-completions',`http://127.0.0.1:${port}/r/new-provider-2`,['qwen4-max','qwen4-plus']),mk('new-provider-3','Homelab','openai-chat-completions','http://127.0.0.1:9/v1',['big-model']),mk('openai','OpenAI','openai-responses',`http://127.0.0.1:${port}/r/openai`,['gpt-6-luna','gpt-6-sol'])];
if(fresh)for(const rule of R)if(rule.config.api.baseUrl?.includes(`:${port}/`))rule.config.api.baseUrl='http://127.0.0.1:9/v1';
writeFileSync(S+'/.zcode/v2/provider_config.json',JSON.stringify({config:{providerConfigRules:{providerRules:R},modelConfigRules:{providerModelRules:[]},providerOrder:R.map(p=>p.providerId)}}));
if(!fresh)writeFileSync(S+'/routes.json',JSON.stringify({'new-provider':'http://127.0.0.1:9/v1',minimax:'http://127.0.0.1:9/anthropic','new-provider-2':'http://127.0.0.1:9/v1',openai:'http://127.0.0.1:9/v1'}));
if(!fresh)writeFileSync(S+'/.env','SCALEDOWN_API_KEY=demo-demo-demo\n');

const settings = { USERPROFILE: S, GATEWAY_PORT: String(port), GATEWAY_DATA_DIR: join(S, 'data'), GATEWAY_ROUTES_PATH: join(S, 'routes.json'), GATEWAY_ENV_PATH: join(S, '.env'), SCALEDOWN_API_KEY: fresh ? '' : 'demo-demo-demo', SCALEDOWN_API_BASE_URL: 'http://127.0.0.1:9', THRIFTYPIGGY_TEST_PORT: String(hook), THRIFTYPIGGY_UNSEEN: '1', DOCUMENT_READER_PATH: fileURLToPath(new URL('../dist-debug/DocumentReader.exe', import.meta.url)),
  // Several test windows cover each other, and Windows would report the covered ones as hidden.
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--disable-features=CalculateNativeWinOcclusion', ...env };
// Nothing here may point at the settings of the AI apps on this PC.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|CLAUDE|OPENAI|CODEX|OPENCODE|XDG)_|_API_KEY$/i.test(name)));
// The gateway of a run that was broken off would answer in place of the new one.
try { process.kill((await (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) })).json()).pid); await new Promise(r => setTimeout(r, 500)); } catch { /* the port is free, as usual */ }
const app = spawn(fileURLToPath(new URL('../dist-debug/ThriftyPiggy.exe', import.meta.url)), ['--tray'], { env: { ...inherited, ...settings }, stdio: 'ignore' });
let ending = false;
const born = Date.now();
app.once('exit', (code, signal) => { if (!ending) console.log(`(the app on port ${port} ended after ${Math.round((Date.now() - born) / 1000)} s, code ${code} ${signal ?? ''})`); });
// A test that fails halfway leaves nothing behind either.
process.once('exit', () => { if (ending) return; app.kill(); try { process.kill(Number(readFileSync(join(S, 'data', 'gateway.pid'), 'utf8'))); } catch { /* it was not running */ } });
const G=`http://127.0.0.1:${port}`,D=`http://127.0.0.1:${hook}`;const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// Three times the usual limit, so that a PC that is busy with something else does not fail a test.
const until=async(f,ms=20000)=>{ms*=3;const t=Date.now();while(Date.now()-t<ms){try{const v=await f();if(v)return[v,Date.now()-t]}catch{}await sleep(250)}return[null,ms]};
const health=async()=>(await fetch(G+'/healthz',{signal:AbortSignal.timeout(1000)})).json();
const [up]=await until(async()=>(await fetch(D+'/main/visible')).ok,40000);if(!up)throw Error('app did not start');
// A new connection each time: a kept one may be closed by the app just when it is used again.
const headers={connection:'close'};
const w=n=>({js:async x=>{const t=await (await fetch(`${D}/${n}`,{method:'POST',body:x,headers})).text();try{return JSON.parse(t)}catch{return t}},pic:async()=>Buffer.from(await (await fetch(`${D}/${n}/picture`,{headers})).arrayBuffer()),visible:async()=>(await fetch(`${D}/${n}/visible`,{headers})).json()});
const tray=w('tray'),main=w('main');await fetch(D+'/tray/show');
const log=(n,ok,x='')=>{if(!ok)process.exitCode=1;console.log(ok?'PASS':'FAIL',n,x)};
// Waits for the button like a person would: it can still be on its way, or greyed out while the last change is saved.
const click=async(w,label)=>Boolean((await until(()=>w.js(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>(b.getAttribute('aria-label')||b.innerText).trim().startsWith(${JSON.stringify(label)}));if(!b||b.disabled||b.ariaDisabled==='true')return false;b.click();return true})()`),5000))[0]);
const text=w=>w.js('document.body.innerText');
// Pressed once: a second press that arrives late would lead the window away from the page a test has gone to.
const openDashboard = async () => {
  for (let tries = 0; tries < 2; tries += 1) {
    await click(tray, 'Open dashboard');
    const shown = await until(async () => (await main.js(`document.visibilityState === 'visible' && location.pathname.startsWith('/app') && /Overview|Welcome/.test(document.body.innerText)`)) === true, 10000);
    if (shown[0]) return shown;
  }
  return [null];
};
const stop = async () => {
  ending = true;
  try { process.kill((await health()).pid); } catch { /* already stopped */ }
  app.kill();
};
return { S, G, D, app, tray, main, log, click, text, sleep, until, health, openDashboard, stop };
}
