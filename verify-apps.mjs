// Live check of other AI apps: connects the real command-line tools the way the Apps page does, in a
// throwaway profile, and has each one work through a long chat that ScaleDown shrinks, remember its
// beginning, and answer a question about a PDF with the document tool.
//   node --env-file=.env verify-apps.mjs codex=<codex.exe> claude=<claude.exe> opencode=<opencode.exe>
// OpenCode talks to GPT-6 Luna with the OpenAI key from ZCode. Codex and Claude Code talk to a scripted
// model on this PC; --live-codex uses Luna there too. Uses a little credit. --log shows what happens.
// limit=<seconds> gives each run more time: here OpenCode's own start sometimes takes over a minute.
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from './provider-config.mjs';
import { pdf } from './reader/samples.mjs';

const given = Object.fromEntries(process.argv.slice(2).filter(arg => arg.includes('=')).map(arg => arg.split(/=(.*)/s)));
const port = 8798;
const base = `http://127.0.0.1:${port}`;
const fresh = mkdtempSync(join(tmpdir(), 'scaledown-apps-live-'));
const home = given.home ?? fresh; // OpenCode's first start in a new profile takes a while, so one can be used again
const key = (await readConfig()).config.providerConfigRules.providerRules.find(rule => rule.providerId === 'openai')?.config?.access?.apiKey;
const reader = ['./dist-debug/DocumentReader.exe', `./dist/${process.arch}/DocumentReader.exe`].map(place => fileURLToPath(new URL(place, import.meta.url))).find(existsSync);
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|CLAUDE|OPENAI|CODEX|OPENCODE|XDG)_|_API_KEY$/i.test(name)));
const put = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); return path; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** A model that follows a script: it uses the same tools a real one would, and answers only from what it was sent. */
function decide({ prompt, done, all, last, names }) {
  const mcp = names.find(name => name.endsWith('read_document')) ?? 'mcp__thriftypiggy__read_document';
  const files = ['notes.txt', ...[1, 2, 3, 4, 5].map(part => `report-${part}.txt`)];
  if (prompt.startsWith('Read notes.txt')) return done < files.length ? { read: files[done] } : { say: 'done' };
  if (prompt.startsWith('From memory')) return { say: /code word of this project is ([\w-]+)/.exec(all)?.[1] ?? 'I do not know' };
  if (!prompt.startsWith('Use the read_document')) return { say: 'ok' };
  const document = /tool on (.+?\.pdf)/.exec(prompt)[1];
  if (names.includes('ToolSearch') && !done) return { tool: 'ToolSearch', input: { query: `select:${mcp}`, max_results: 1 } };
  return /notice period is/.test(last) ? { say: /notice period is [^.]+/.exec(last)[0] } : done > 2 ? { say: `nothing found in: ${last.slice(0, 200)}` } : { document, tool: mcp };
}
const textOf = value => (typeof value === 'string' ? value : Array.isArray(value) ? value.map(part => part.text ?? textOf(part.content ?? '')).join('\n') : '');
const slashes = path => path.replaceAll('\\', '/');
const scripted = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const path = req.url.split('?')[0];
  if (req.method !== 'POST' || !/\/(responses|messages)$/.test(path)) return void res.writeHead(path.endsWith('/hello') ? 200 : 404, { 'content-type': 'application/json' }).end('{}');
  const body = JSON.parse(raw);
  const id = Math.random().toString(36).slice(2, 10);
  const send = events => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); res.end(); };
  if (path.endsWith('/responses')) {
    const at = body.input.findLastIndex(item => item.role === 'user' && item.content.some(part => /^(Read notes|From memory|Use the read)/.test(part.text)));
    const results = body.input.slice(at + 1).filter(item => item.type.endsWith('_output'));
    const next = decide({ prompt: textOf(body.input[at]?.content), done: results.length, all: body.input.map(item => textOf(item.content ?? item.output)).join('\n'), last: textOf(results.at(-1)?.output), names: [] });
    const work = next.read ? { path: slashes(join(home, 'work-codex', next.read)) } : { path: next.document, question: 'How long is the notice period?' };
    const item = next.say ? { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: next.say, annotations: [] }] }
      : { type: 'custom_tool_call', id: `ctc_${id}`, call_id: `call_${id}`, name: 'exec', namespace: 'functions', status: 'completed', input: `const r = await tools.mcp__thriftypiggy__read_document(${JSON.stringify(work)}); text(r.content[0].text);` };
    const response = { id: `resp_${id}`, object: 'response', created_at: 1, model: body.model, status: 'completed', output: [item], usage: { input_tokens: Math.round(raw.length / 4), input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: Math.round(raw.length / 4) + 5 } };
    return send([['response.created', { response: { ...response, status: 'in_progress', output: [] } }], ['response.output_item.added', { output_index: 0, item }], ['response.output_item.done', { output_index: 0, item }], ['response.completed', { response }]]);
  }
  const blocks = message => (Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }]);
  const at = body.messages.findLastIndex(message => message.role === 'user' && blocks(message).some(part => /^(Read notes|From memory|Use the read)/.test(part.text ?? '')));
  const results = body.messages.slice(at + 1).flatMap(blocks).filter(part => part.type === 'tool_result');
  const next = at < 0 ? { say: 'ok' } : decide({ prompt: blocks(body.messages[at]).map(part => part.text ?? '').find(text => /^(Read notes|From memory|Use the read)/.test(text)), done: results.length, all: body.messages.flatMap(blocks).map(part => part.text ?? textOf(part.content ?? '')).join('\n'), last: textOf(results.at(-1)?.content), names: (body.tools ?? []).map(tool => tool.name) });
  const block = next.say ? { type: 'text', text: '' } : { type: 'tool_use', id: `toolu_${id}`, name: next.read ? 'Read' : next.tool, input: {} };
  const input = next.read ? { file_path: join(home, 'work-claude', next.read) } : next.input ?? { path: next.document, question: 'How long is the notice period?' };
  send([['message_start', { message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: Math.round(raw.length / 4), output_tokens: 1 } } }], ['content_block_start', { index: 0, content_block: block }],
    ['content_block_delta', { index: 0, delta: next.say ? { type: 'text_delta', text: next.say } : { type: 'input_json_delta', partial_json: JSON.stringify(input) } }], ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: next.say ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }], ['message_stop', {}]]);
});
await new Promise(resolve => scripted.listen(0, '127.0.0.1', resolve));
const stage = `http://127.0.0.1:${scripted.address().port}`;
const liveCodex = process.argv.includes('--live-codex');

const files = { codex: join(home, '.codex', 'config.toml'), claude: join(home, '.claude', 'settings.json'), claudeTools: join(home, '.claude.json'), opencode: join(home, '.config', 'opencode', 'opencode.json') };
put(files.codex, `# mine\nmodel = "gpt-6-luna"\nmodel_reasoning_effort = "low"\n${liveCodex ? '' : `openai_base_url = "${stage}/v1"\n`}`);
put(files.claude, `{\n  "model": "sonnet",\n  "env": { "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1" }\n}\n`);
// Without its search tools OpenCode does not have to fetch a search program first.
put(files.opencode, '{\n  "model": "openai/gpt-6-luna",\n  "small_model": "openai/gpt-6-luna",\n  "tools": { "glob": false, "grep": false },\n  "autoupdate": false\n}\n');
const before = Object.fromEntries(['codex', 'claude', 'opencode'].map(id => [id, readFileSync(files[id], 'utf8')]));
const gateway = spawn(process.execPath, ['server.mjs'], { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: process.argv.includes('--log') ? ['ignore', 'inherit', 'inherit'] : 'ignore',
  env: { ...clean, SCALEDOWN_API_KEY: process.env.SCALEDOWN_API_KEY, OPENAI_API_KEY: key, USERPROFILE: home, GATEWAY_PORT: String(port), GATEWAY_DATA_DIR: join(fresh, 'data'), GATEWAY_ROUTES_PATH: join(fresh, 'routes.json'), DOCUMENT_READER_PATH: reader, SCALEDOWN_TRIGGER_TOKENS: '16000', SCALEDOWN_PRESERVE_TOKENS: '2500', SCALEDOWN_MIN_ARCHIVE_TOKENS: '4000' } });
for (let tries = 0; tries < 200; tries += 1) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* starting */ } await sleep(50); }
const call = async (path, method = 'GET', body) => { const response = await fetch(`${base}/api/${path}`, { method, headers: { 'x-scaledown-app': '1' }, body: body && JSON.stringify(body) }); const value = await response.json(); if (!response.ok) throw new Error(value.error.message); return value; };

let passed = true;
const check = (label, ok, detail = '') => { passed &&= Boolean(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail && ` - ${detail}`}`); };
const run = (exe, args, cwd, extra) => new Promise(resolve => {
  const started = Date.now();
  const child = spawn(exe, args, { cwd, env: { ...clean, USERPROFILE: home, HOME: home, PWD: cwd, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let all = '';
  child.stdout.on('data', chunk => { out += chunk; all += chunk; });
  child.stderr.on('data', chunk => { all += chunk; });
  const timer = setTimeout(() => child.kill(), Number(given.limit ?? 70) * 1000);
  child.once('close', code => { clearTimeout(timer); if (process.argv.includes('--log')) console.log(all.slice(-1800)); resolve({ code, out: out.replace(/\x1b\[[\d;]*m/g, '').trim(), seconds: Math.round((Date.now() - started) / 1000) }); });
});
const events = async route => (await call('activity')).events.filter(event => event.provider === route);

async function journey(id, name, exe, route, start, more, extra) {
  const work = join(home, `work-${id}`);
  put(join(work, 'notes.txt'), 'Notes for later: the code word of this project is marigold-47.\n');
  for (let part = 1; part < 6; part += 1) put(join(work, `report-${part}.txt`), Array.from({ length: 170 }, (_, line) => `${part}.${line} module_${(part * 61 + line * 7) % 97} finished in ${(part * 37 + line * 13) % 900} ms with ${line % 5} warnings`).join('\n'));
  spawnSync('git', ['init', '--quiet'], { cwd: work }); // outside a git project OpenCode looks through the whole drive
  const lease = join(work, 'lease.pdf');
  writeFileSync(lease, pdf([...Array.from({ length: 25 }, (_, i) => Array.from({ length: 40 }, () => `Page ${i + 1} describes the garden, the roof and the shared stairs.`)), ['The notice period is ninety-one days.']]));

  const first = await run(exe, start('Read notes.txt completely. Then read report-1.txt, report-2.txt, report-3.txt, report-4.txt and report-5.txt completely, one after the other, each with its own command. Do not summarise. When done, reply with only: done'), work, extra);
  const worked = /done/i.test(first.out);
  check(`${name} works through the gateway`, worked, `${(await events(route)).length} requests, ${first.seconds} s`);
  if (!worked) return;
  let shrunk;
  for (let tries = 0; tries < 900 && !shrunk; tries += 1) { shrunk = (await events(route)).find(event => event.kind === 'compaction'); await sleep(200); }
  const second = await run(exe, more('From memory, without opening any file: what is the code word of this project?'), work, extra);
  const last = (await events(route)).filter(event => event.compacted)[0];
  check(`${name}: the long chat was shrunk`, last, last ? `${last.before} -> ${last.after} tokens` : 'no shrunk request');
  check(`${name} still knows how the chat began`, /marigold-47/.test(second.out), second.out.slice(-80));
  const third = await run(exe, start(`Use the read_document tool on ${lease} and tell me how long the notice period is.`), work, extra);
  check(`${name} reads a long PDF with the document tool`, /ninety-one|91/.test(third.out), third.out.slice(-120));
}

try {
  // Their instructions and tools alone take 15,000 tokens and more, so these two start later.
  await call('settings', 'PUT', { shrinkDocuments: 'yes', providerStarts: { codex: 25000, 'claude-code': 24000 } });
  const jobs = [];
  if (given.codex) {
    await call('apps/codex/connect', 'POST', { ownKey: true });
    await call('apps/codex/tool', 'PUT', { on: true });
    const file = files.codex;
    const connected = readFileSync(file, 'utf8');
    appendFileSync(file, `\n[mcp_servers.thriftypiggy.env]\nGATEWAY_PORT = "${port}"\n`); // this copy, not the installed one
    const options = ['--skip-git-repo-check', '--color', 'never'];
    jobs.push(journey('codex', 'Codex', given.codex, 'codex', prompt => ['exec', ...options, '--sandbox', 'read-only', prompt], prompt => ['exec', 'resume', '--last', '--skip-git-repo-check', prompt], { CODEX_HOME: join(home, '.codex'), CODEX_API_KEY: liveCodex ? key : 'made-up' }).finally(() => writeFileSync(file, connected)));
  }
  if (given.claude) {
    await call('apps/claude-code/connect', 'POST', { ownKey: true });
    await call('apps/claude-code/tool', 'PUT', { on: true });
    // An address on this PC would count as another program like this one, so the scripted model comes in behind it.
    const routes = join(fresh, 'routes.json');
    writeFileSync(routes, JSON.stringify({ ...JSON.parse(readFileSync(routes, 'utf8')), 'claude-code': stage }));
    const connected = readFileSync(files.claudeTools, 'utf8');
    writeFileSync(files.claudeTools, connected.replace('"args"', `"env": { "GATEWAY_PORT": "${port}" }, "args"`));
    const options = ['--allowedTools', 'Read', 'mcp__thriftypiggy__read_document', '-p'];
    jobs.push(journey('claude', 'Claude Code', given.claude, 'claude-code', prompt => [...options, prompt], prompt => ['--continue', ...options, prompt], { ANTHROPIC_API_KEY: 'sk-ant-api03-made-up' }));
  }
  if (given.opencode) {
    await call('apps/opencode/connect', 'POST', {});
    await call('apps/opencode/tool', 'PUT', { on: true });
    const file = files.opencode;
    const connected = readFileSync(file, 'utf8');
    writeFileSync(file, connected.replace('"enabled": true', `"enabled": true, "environment": { "GATEWAY_PORT": "${port}" }`));
    jobs.push(journey('opencode', 'OpenCode', given.opencode, 'opencode-openai', prompt => ['run', prompt], prompt => ['run', '--continue', prompt], { OPENAI_API_KEY: key }).finally(() => writeFileSync(file, connected)));
  }
  for (const { reason } of await Promise.allSettled(jobs)) if (reason) check('the run', false, reason.message);
  for (const id of ['codex', 'claude', 'opencode']) if (given[id]) {
    const app = id === 'claude' ? 'claude-code' : id;
    await call(`apps/${app}/tool`, 'PUT', { on: false });
    await call(`apps/${app}/disconnect`, 'POST', {});
    check(`${id} has its own settings back`, readFileSync(files[id], 'utf8') === before[id]);
  }
} catch (error) { check('the run', false, error.message); }
gateway.kill();
process.exit(passed ? 0 : 1);
