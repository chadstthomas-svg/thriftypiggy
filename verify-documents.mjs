// Live check of pictures and documents with GPT-6 Luna: a screenshot from early in a chat is still
// known after that part was shrunk, and a question about a long PDF is answered through the document
// tool, first without ScaleDown and then with it. Also sends MiniMax a picture, if it is set up.
//   node --env-file=.env verify-documents.mjs
// Uses real keys and a little credit. Runs on its own port with scratch data and made-up documents.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readConfig } from './provider-config.mjs';
import { pdf, pictures } from './reader/samples.mjs';
import { readRoutes } from './routing.mjs';

const port = 8797;
const base = `http://127.0.0.1:${port}`;
const home = mkdtempSync(join(tmpdir(), 'scaledown-documents-live-'));
const rules = (await readConfig()).config.providerConfigRules.providerRules;
const keyOf = id => rules.find(rule => rule.providerId === id)?.config?.access?.apiKey;
writeFileSync(join(home, 'routes.json'), JSON.stringify(await readRoutes()));
const reader = ['./dist-debug/DocumentReader.exe', `./dist/${process.arch}/DocumentReader.exe`].map(place => fileURLToPath(new URL(place, import.meta.url))).find(existsSync);
const env = { ...process.env, GATEWAY_PORT: String(port), GATEWAY_DATA_DIR: join(home, 'data'), GATEWAY_ROUTES_PATH: join(home, 'routes.json'), DOCUMENT_READER_PATH: reader, SCALEDOWN_TRIGGER_TOKENS: '14000', SCALEDOWN_PRESERVE_TOKENS: '2500', SCALEDOWN_MIN_ARCHIVE_TOKENS: '4000' };
const gateway = spawn(process.execPath, ['server.mjs'], { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: process.argv.includes('--log') ? ['ignore', 'inherit', 'inherit'] : 'ignore', env });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
for (let tries = 0; tries < 200; tries += 1) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* starting */ } await sleep(50); }

let passed = true;
const check = (label, ok, detail = '') => { passed &&= Boolean(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail && ` - ${detail}`}`); };
const luna = async (input, tools) => {
  const response = await fetch(`${base}/r/openai/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${keyOf('openai')}` }, body: JSON.stringify({ model: 'gpt-6-luna', input, store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'low' }, max_output_tokens: 1500, ...(tools ? { tools } : {}) }) });
  const body = await response.json();
  if (!response.ok) throw new Error(`Luna answered ${response.status}: ${body.error?.message}`);
  return { body, text: body.output.flatMap(item => item.content ?? []).map(part => part.text ?? '').join('') };
};
const user = (...content) => ({ role: 'user', content: content.map(part => (typeof part === 'string' ? { type: 'input_text', text: part } : part)) });
const drawn = pictures(home);

async function oldPicture() {
  const report = step => Array.from({ length: 230 }, (_, line) => `${step}.${line} module_${(step * 61 + line * 7) % 97} finished in ${(step * 37 + line * 13) % 900} ms with ${line % 5} warnings`).join('\n');
  const input = [{ role: 'system', content: 'Reply with only the word "noted" unless you are asked a question.' }, user('Start.'), { role: 'assistant', content: [{ type: 'output_text', text: 'noted' }] },
    user('Keep this invoice in mind for later.', { type: 'input_image', image_url: `data:image/jpeg;base64,${drawn.scan.toString('base64')}` }), { role: 'assistant', content: [{ type: 'output_text', text: 'noted' }] }];
  for (let step = 0; step < 5; step += 1) input.push({ type: 'function_call', call_id: `c${step}`, name: 'read_report', arguments: `{"step":${step}}` }, { type: 'function_call_output', call_id: `c${step}`, output: report(step) }, { role: 'assistant', content: [{ type: 'output_text', text: 'noted' }] });
  await luna([...input, user('Go on.')]);
  for (let tries = 0; tries < 450 && !(await (await fetch(`${base}/stats`)).json()).savings.compactions; tries += 1) await sleep(200);
  const { text } = await luna([...input, user('Which customer is on the invoice I showed you, and what is the total due? If you cannot know, say so.')]);
  const last = (await (await fetch(`${base}/api/activity`)).json()).events.find(event => event.kind === 'request' && event.provider === 'openai');
  check('the chat was shrunk', last.compacted, `${last.before} -> ${last.after} tokens`);
  check('Luna still knows the old picture', /Harbour Books/i.test(text) && /1[,.]?284[.,]50/.test(text), text.replace(/\s+/g, ' ').slice(0, 160));
}

async function documentTool() {
  const path = join(home, 'handbook.pdf');
  const topics = ['heating', 'parking', 'pets', 'waste', 'garden', 'laundry', 'balcony', 'visitors'];
  writeFileSync(path, pdf(Array.from({ length: 60 }, (_, page) => page === 42 ? ['Section 43. Deposits', 'The deposit is 2,175 euro and is paid back within 45 days', 'after the keys are returned.']
    : [`Section ${page + 1}. About ${topics[page % 8]}`, ...Array.from({ length: 38 }, (_, line) => `Rule ${page + 1}.${line + 1}: the ${topics[(page + line) % 8]} area is kept clean and checked every ${(page * line) % 27 + 2} days.`)])));
  const mcp = spawn(process.execPath, [fileURLToPath(new URL('./mcp.mjs', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  const ask = async (method, params) => { mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`); return JSON.parse((await lines.next()).value).result; };
  await ask('initialize', { protocolVersion: '2025-06-18' });
  const [tool] = (await ask('tools/list')).tools;
  const tools = [{ type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema }];
  const full = 60 * 39 * 75;
  for (const answer of ['ask', 'yes']) {
    await fetch(`${base}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-scaledown-app': '1' }, body: JSON.stringify({ shrinkDocuments: answer }) });
    const input = [user(`In the file ${path}, how high is the deposit and when is it paid back?`)];
    let calls = 0;
    let size = 0;
    let how = '';
    let text = '';
    for (let turn = 0; turn < 5; turn += 1) {
      const reply = await luna(input, tools);
      text = reply.text;
      const wanted = reply.body.output.filter(item => item.type === 'function_call');
      if (!wanted.length) break;
      input.push(...reply.body.output);
      for (const call of wanted) {
        calls += 1;
        const { content } = await ask('tools/call', { name: call.name, arguments: JSON.parse(call.arguments) });
        size += content[0].text.length;
        how = /shortened to what/.test(content[0].text) ? 'shortened by ScaleDown' : /fit the question/.test(content[0].text) ? 'pages chosen on this PC' : 'as it is';
        input.push({ type: 'function_call_output', call_id: call.call_id, output: content[0].text });
      }
    }
    check(`Luna finds the answer in a 60-page PDF, ScaleDown: ${answer}`, /2[,.]?175/.test(text) && /45/.test(text), `${calls} call(s), ${size} of about ${full} characters sent, ${how}`);
  }
  mcp.kill();
}

async function otherModel() {
  const key = keyOf('minimax');
  if (!key) return;
  const response = await fetch(`${base}/r/minimax/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'MiniMax-M3', max_tokens: 1500, messages: [{ role: 'user', content: [{ type: 'text', text: 'What is the total due on this invoice?' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: drawn.scan.toString('base64') } }] }] }) });
  const body = await response.json();
  const text = body.content?.map(part => part.text ?? '').join('') ?? '';
  const event = (await (await fetch(`${base}/api/activity`)).json()).events.find(item => item.provider === 'minimax');
  check('MiniMax can answer about a picture', /1[,.]?284[.,]50/.test(text), `status ${response.status}, ${event?.read ? 'it got the text' : 'it saw the picture'}${response.ok ? '' : `, ${body.error?.message}`}`);
}

try {
  for (const result of await Promise.allSettled(process.argv.includes('--chat') ? [oldPicture()] : process.argv.includes('--file') ? [documentTool()] : [oldPicture(), documentTool(), otherModel()])) if (result.reason) check('live check', false, result.reason.message);
} finally {
  gateway.kill();
  await sleep(300);
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(passed ? 0 : 1);
