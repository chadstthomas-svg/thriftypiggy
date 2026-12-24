// Uses the Documents page of the real app with the real reader: drops files, copies the setup, adds
// the tool to a throwaway ZCode profile and then asks that tool a question, as an AI app would.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pdf, pictures } from '../reader/samples.mjs';
import { startApp } from './harness.mjs';

const { S, G, main, tray, log, click, text, sleep, until, openDashboard, stop } = await startApp({ port: 8803, hook: 9337, folder: process.argv[2] });
await openDashboard();
await main.js(`location.hash='#/documents'`);
const [ready] = await until(async () => /Drop a file here/.test(await text(main)));
log('the Documents page is ready', !!ready);
await sleep(900);
writeFileSync(join(S, 'native-documents.png'), await main.pic());

const seen = pictures(S);
const lease = pdf([['Lease for 12 Quay Street', 'The notice period is ninety days.'], { data: seen.scan, width: 1275, height: 1650 }]);
const drop = (name, data) => main.js(`(()=>{const files=new DataTransfer();files.items.add(new File([Uint8Array.from(atob('${data.toString('base64')}'),c=>c.charCodeAt(0))],${JSON.stringify(name)}));[...document.querySelectorAll('button')].find(b=>/Drop a file/.test(b.innerText)).dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:files}));return true})()`);
await drop('Lease 2026.pdf', lease);
const [read, ms] = await until(async () => /ninety days[\s\S]*Total due/.test(await text(main)));
log('a dropped PDF shows its text and its scanned page', !!read, `${ms} ms`);
log('it says what was recognised', !!(await until(async () => /The text of 1 page was recognised/.test(await text(main)), 2000))[0]);
writeFileSync(join(S, 'native-documents-read.png'), await main.pic());
await click(main, 'Close');
await sleep(300);
await drop('broken.pdf', Buffer.from('%PDF-1.7 broken'));
log('a damaged file is explained', !!(await until(async () => /could not be read/.test(await text(main)), 8000))[0]);

await click(main, 'Open Apps');
await until(async () => /Document tool in ZCode/.test(await main.js(`[...document.querySelectorAll('[role=switch]')].map(s=>s.getAttribute('aria-label')).join()`)), 5000);
await click(main, 'Document tool in ZCode');
const config = join(S, '.zcode', 'cli', 'config.json');
const [entry] = await until(async () => JSON.parse(readFileSync(config, 'utf8')).mcp.servers.thriftypiggy, 5000);
const [added] = await until(async () => /Added/.test(await text(main)), 2000);
log('one click adds the tool to ZCode', entry?.type === 'stdio' && !!added);

mkdirSync(join(S, 'papers'), { recursive: true });
const path = join(S, 'papers', 'lease.pdf');
writeFileSync(path, pdf([...Array.from({ length: 30 }, (_, i) => Array.from({ length: 40 }, () => `Page ${i + 1} describes the garden, the roof and the shared stairs.`)), ['The notice period is ninety days.']]));
const tool = spawn(entry.command, entry.args, { env: { ...process.env, GATEWAY_PORT: new URL(G).port }, stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: tool.stdout })[Symbol.asyncIterator]();
const ask = async (method, params) => { tool.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`); return JSON.parse((await lines.next()).value).result; };
await ask('initialize', { protocolVersion: '2025-06-18' });
const answer = await ask('tools/call', { name: 'read_document', arguments: { path, question: 'How long is the notice period?' } });
log('the tool finds the right page of a long file', /page 31 of 31|pages [\d, -]*31 of 31/.test(answer.content[0].text) && /ninety days/.test(answer.content[0].text), `${answer.content[0].text.length} characters`);
tool.kill();

await main.js(`location.hash='#/overview'`);
const [asked] = await until(async () => /May ScaleDown shorten long documents\?/.test(await text(main)), 9000);
log('a long document asks once for permission', !!asked && (await (await fetch(`${G}/api/notices`)).json()).notices.length === 1);
await sleep(500);
writeFileSync(join(S, 'native-question.png'), await main.pic());
await click(main, 'No');
const [settled] = await until(async () => (await (await fetch(`${G}/api/settings`)).json()).settings.shrinkDocuments === 'no' && !/May ScaleDown shorten/.test(await text(main)), 5000);
log('the answer is kept and the question goes away', !!settled);
void tray;
await stop();
try { execFileSync('taskkill', ['/F', '/T', '/PID', String(tool.pid)], { stdio: 'ignore' }); } catch { /* already gone */ }
console.log(`Pictures: ${S}`);
process.exit();
