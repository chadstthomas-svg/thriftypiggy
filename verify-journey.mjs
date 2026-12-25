// Live check of a whole working session, the way ZCode drives it: a chat with tool calls grows
// turn by turn, is shrunk in the background, the gateway is swapped for a new one mid-session,
// the chat goes on, is shrunk a second time, and then ZCode asks for its memory. Prints what the provider itself reports as
// cached on every turn.
//   node --env-file=.env verify-journey.mjs            GPT-6 Luna and MiniMax-M3, side by side
//   node --env-file=.env verify-journey.mjs openai     only one of them
// Uses real keys and a little credit. Runs on its own port with scratch data.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from './provider-config.mjs';
import { extractUsage } from './metrics.mjs';
import { readRoutes } from './routing.mjs';

const port = Number(process.env.JOURNEY_PORT) || 8796;
const base = `http://127.0.0.1:${port}`;
const home = mkdtempSync(join(tmpdir(), 'scaledown-journey-'));
const chatKey = randomBytes(32).toString('base64');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const rules = (await readConfig()).config.providerConfigRules.providerRules;
const keyOf = id => rules.find(rule => rule.providerId === id)?.config?.access?.apiKey;
writeFileSync(join(home, 'routes.json'), JSON.stringify(await readRoutes()));

const health = async () => (await fetch(`${base}/healthz`, { headers: { connection: 'close' } })).json();
async function start() {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: ['pipe', 'ignore', 'ignore'],
    env: { ...process.env, GATEWAY_PORT: String(port), GATEWAY_DATA_DIR: join(home, 'data'), GATEWAY_ROUTES_PATH: join(home, 'routes.json'), GATEWAY_KEY_STDIN: '1', SCALEDOWN_TRIGGER_TOKENS: '14000', SCALEDOWN_PRESERVE_TOKENS: '2500', SCALEDOWN_MIN_ARCHIVE_TOKENS: '4000' }
  });
  child.stdin.end(`${chatKey}\n`);
  for (let tries = 0; tries < 200; tries += 1) { try { if ((await health()).pid === child.pid) return child; } catch { /* starting */ } await sleep(50); }
  throw new Error('the gateway did not start');
}

// Facts the model must still know at the end, each buried in early tool output.
const run = randomUUID().slice(0, 8);
const facts = [['the staging port', '48213'], ['the retry limit', '17'], ['the build codename', 'heron-lake'], ['the cache folder', 'D:/spool/k9']];
const isLong = step => step < 6 || (step > 10 && step < 17);
const report = step => `Report ${run}-${step}\n${Array.from({ length: isLong(step) ? 116 : 30 }, (_, line) => `${step}.${line} module_${(step * 61 + line * 7) % 97} finished in ${(step * 37 + line * 13) % 900} ms with ${line % 5} warnings in src/part_${step}/file_${line}.ts`).join('\n')}\n${facts[step] ? `IMPORTANT: ${facts[step][0]} is ${facts[step][1]}.` : ''}`;
const RULES = `You are checking build reports for run ${run}. After each report reply with only the word "noted". ${'Keep replies minimal and never call a tool. '.repeat(120)}`;
const MEMORY = 'You are now acting as the memory extraction subagent. Reply with only the word "stored" and never call a tool.';
const QUESTION = `From the reports: what are ${facts.map(([name]) => name).join(', ')}? One line each.`;

const styles = {
  openai: {
    path: '/r/openai/responses', headers: key => ({ authorization: `Bearer ${key}` }),
    open: () => [{ role: 'system', content: RULES }, { role: 'user', content: [{ type: 'input_text', text: 'Start.' }] }],
    turn: step => [{ type: 'function_call', call_id: `c${step}`, name: 'read_report', arguments: `{"step":${step}}` }, { type: 'function_call_output', call_id: `c${step}`, output: report(step) }],
    ask: text => ({ role: 'user', content: [{ type: 'input_text', text }] }),
    body: input => ({ model: 'gpt-6-luna', input, store: false, reasoning: { effort: 'low' }, max_output_tokens: 1200, tools: [{ type: 'function', name: 'read_report', description: 'Reads a report', parameters: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'] } }] }),
    text: reply => reply.output.flatMap(item => item.content ?? []).map(part => part.text ?? '').join('')
  },
  minimax: {
    path: '/r/minimax/v1/messages', headers: key => ({ 'x-api-key': key, authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01' }),
    open: () => [{ role: 'user', content: [{ type: 'text', text: 'Start.' }] }],
    turn: step => [{ role: 'assistant', content: [{ type: 'tool_use', id: `t${step}`, name: 'read_report', input: { step } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${step}`, content: report(step) }] }],
    ask: text => ({ role: 'user', content: [{ type: 'text', text }] }),
    // The newest message carries the cache marker, as in ZCode.
    body: messages => ({ model: 'MiniMax-M3', max_tokens: 1200, system: [{ type: 'text', text: RULES, cache_control: { type: 'ephemeral' } }], tools: [{ name: 'read_report', description: 'Reads a report', input_schema: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'] } }],
      messages: messages.map((message, index) => (index < messages.length - 1 ? message : { ...message, content: message.content.map((part, at) => (at < message.content.length - 1 ? part : { ...part, cache_control: { type: 'ephemeral' } })) })) }),
    text: reply => reply.content.map(part => part.text ?? '').join('')
  }
};

let passed = true;
const check = (label, ok, detail = '') => { passed &&= ok; console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail && ` - ${detail}`}`); };
const savedChats = async () => (await (await fetch(`${base}/api/settings`)).json()).gateway;

const [, , only] = process.argv;
const chats = Object.entries(styles).filter(([id]) => keyOf(id) && (!only || id === only)).map(([id, style]) => ({ id, style, items: style.open(), step: 0, log: [] }));
if (!chats.length) { console.log('No key for that provider in ZCode.'); process.exit(1); }
// ZCode asks for its memory with the whole chat, many more tools and the lowest thinking level.
const forMemory = body => {
  const [tool] = body.tools;
  const more = Array.from({ length: 100 }, (_, index) => ({ ...tool, name: `other_tool_${index}`, description: `Tool ${index}, which only the memory request has. ${'It does something else. '.repeat(8)}` }));
  return { ...body, tools: [...more, tool], ...(body.reasoning ? { reasoning: { effort: 'none' } } : {}) };
};
async function send(chat, phase, extra) {
  const items = extra ? [...chat.items, extra] : chat.items;
  const body = chat.style.body(items);
  const labels = { 'x-session-id': `${run}-${chat.id}`, 'x-zcode-query-source': phase === 'memory' ? 'project_memory_extract' : 'main_turn' };
  const response = await fetch(base + chat.style.path, { method: 'POST', headers: { 'content-type': 'application/json', ...labels, ...chat.style.headers(keyOf(chat.id)) }, body: JSON.stringify(phase === 'memory' ? forMemory(body) : body) });
  const raw = await response.text();
  if (!response.ok) throw new Error(`${chat.id} answered ${response.status}: ${raw.slice(0, 200)}`);
  const usage = extractUsage(raw);
  chat.log.push({ phase, ...usage, share: usage.cached / usage.input });
  console.log(`${chat.id.padEnd(8)} ${phase.padEnd(14)} input ${String(usage.input).padStart(6)}  cached ${String(Math.round((usage.cached / usage.input) * 100)).padStart(3)}%`);
  return chat.style.text(JSON.parse(raw));
}
const shrunkBy = async times => {
  const count = async () => (await (await fetch(`${base}/api/activity`)).json()).events.filter(event => event.kind === 'compaction').length;
  for (let tries = 0; tries < 140; tries += 1) { if (!(await savedChats()).compacting && await count() >= times * chats.length) return; await sleep(500); }
  throw new Error('the chats were not shrunk within 70 seconds');
};
const grow = (phase, turns) => Promise.all(chats.map(async chat => { for (let i = 0; i < turns; i += 1) { chat.items.push(...chat.style.turn(chat.step++)); await send(chat, phase); } }));

let gateway = await start();
try {
  await grow('growing', 6);
  await shrunkBy(1);
  await grow('shrunk', 2);

  const old = gateway;
  const during = grow('swapping', 1); // a request is on its way while the gateway is replaced
  await sleep(300);
  await fetch(`${base}/api/handover`, { method: 'POST', headers: { 'x-scaledown-app': '1' }, body: '{}' });
  gateway = await start();
  await during;
  check('a request in progress survived the swap', gateway.pid !== old.pid);
  await grow('after restart', 2);
  await grow('growing again', 6);
  await shrunkBy(2);
  await grow('shrunk twice', 2);
  const { events } = await (await fetch(`${base}/api/activity`)).json();

  for (const chat of chats) {
    const remembered = await send(chat, 'memory', chat.style.ask(MEMORY));
    const answer = await send(chat, 'question', chat.style.ask(QUESTION));
    const of = phase => chat.log.filter(entry => entry.phase === phase);
    const low = entries => Math.min(...entries.map(entry => entry.share));
    check(`${chat.id}: the cache works while the chat grows`, low(of('growing').slice(1)) > 0.5, `lowest ${Math.round(low(of('growing').slice(1)) * 100)}%`);
    check(`${chat.id}: the shrunk chat is smaller`, of('shrunk')[0].input < of('growing').at(-1).input, `${of('growing').at(-1).input} -> ${of('shrunk')[0].input}`);
    check(`${chat.id}: the cache is back one turn after shrinking`, low(of('shrunk').slice(1)) > 0.5, `lowest ${Math.round(low(of('shrunk').slice(1)) * 100)}%`);
    check(`${chat.id}: a restart does not lose the cache`, low([...of('swapping'), ...of('after restart')]) > 0.5, `lowest ${Math.round(low([...of('swapping'), ...of('after restart')]) * 100)}%`);
    if (chat.id === 'openai') {
      // What the first condensed part took up in the last request before the second shrink, in tokens as the provider counts.
      const last = of('growing again').at(-1);
      const { parts, after } = events.find(event => event.kind === 'request' && event.usage?.input === last.input);
      const part = Math.round(parts.shrunk * last.input / after);
      const more = of('shrunk twice')[0].cached - of('shrunk')[0].cached;
      check(`${chat.id}: the condensed part stays in the cache through the second shrink`, more > part * 0.8, `${more} tokens more than after the first shrink; that part has ~${part}`);
    }
    const [memory] = of('memory');
    check(`${chat.id}: a memory request goes out like the chat and comes from the cache`, /stored/i.test(remembered) && memory.share > 0.8 && memory.input < of('shrunk twice').at(-1).input + 1000, `${memory.input} tokens, ${Math.round(memory.share * 100)}% from the cache`);
    const known = facts.filter(([, value]) => answer.toLowerCase().includes(value.toLowerCase())).length;
    check(`${chat.id}: early facts survive`, known === facts.length, `${known}/${facts.length}`);
  }
  const { events: all } = await (await fetch(`${base}/api/activity`)).json();
  const requests = all.filter(event => event.kind === 'request');
  check('every request is in the usage history', requests.length === chats.reduce((sum, chat) => sum + chat.log.length, 0), `${requests.length}`);
  const shrinks = all.filter(event => event.kind === 'compaction').length;
  check('every chat was shrunk twice, not more', shrinks === chats.length * 2, `${shrinks} shrinks`);
} catch (error) {
  check('the session ran to the end', false, error.message);
  console.log(readFileSync(join(home, 'data', 'gateway.log'), 'utf8').split('\n').slice(-6).join('\n'));
} finally {
  gateway.kill();
  await sleep(300);
  rmSync(home, { recursive: true, force: true });
}
process.exit(passed ? 0 : 1);
