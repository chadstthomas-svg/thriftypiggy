// Live check of what the providers' caches do with a chat, asked directly and without the gateway:
//   node verify-cache.mjs          a chat whose end changes, with and without marks, and another thinking level
//   node verify-cache.mjs long     whether a mark is still good after 40 minutes, in a busy and in a silent chat
// Signs in with the keys from ZCode's settings and costs a few cents. Prints token counts only.
import { randomUUID } from 'node:crypto';
import { extractUsage } from './metrics.mjs';
import { readConfig } from './provider-config.mjs';

const rules = (await readConfig()).config.providerConfigRules.providerRules;
const keyOf = id => rules.find(rule => rule.providerId === id)?.config?.access?.apiKey;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const WORDS = 'amber basin cobalt drift ember fjord granite harbor inlet jetty kelp lagoon marsh nectar orchard pebble quarry reef summit tundra umber valley willow yonder zephyr anchor beacon canyon delta estuary'.split(' ');
/** Made-up text of about so many tokens, always the same for the same seed. */
function text(seed, tokens) {
  let state = [...seed].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) >>> 0, 7);
  const next = () => (state = (state * 1103515245 + 12345) >>> 0) >>> 8;
  return `${seed}: ${Array.from({ length: Math.round(tokens / 1.15) }, (_, index) => WORDS[next() % WORDS.length] + (index % 14 === 13 ? '.' : '')).join(' ')}`;
}

const TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'WebFetch', 'TodoWrite'].map(name => ({ name, description: text(`The tool ${name}`, 120), schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } }));
const ASK = 'Reply with the single word ready.';

// Both write a chat down the way ZCode does. `marked` are the places after which the cache should look.
const providers = {
  openai: {
    url: 'https://api.openai.com/v1/responses', headers: key => ({ authorization: `Bearer ${key}` }), high: 'high', low: 'low',
    body: ({ system, messages, effort, most }) => ({
      model: 'gpt-6-luna', store: false, include: ['reasoning.encrypted_content'], tool_choice: 'auto', reasoning: { effort }, max_output_tokens: most,
      tools: TOOLS.map(({ name, description, schema }) => ({ type: 'function', name, description, parameters: schema })),
      input: [{ role: 'system', content: system }, ...messages.map(({ role, said, marked }) => ({ role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: said, ...(marked ? { prompt_cache_breakpoint: { mode: 'explicit' } } : {}) }] }))]
    })
  },
  minimax: {
    url: 'https://api.minimax.io/anthropic/v1/messages', headers: key => ({ 'x-api-key': key, authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01' }), high: 'max', low: 'low',
    // ZCode marks its instructions and the newest message.
    body: ({ system, messages, effort, most }) => ({
      model: 'MiniMax-M3.1-Flash', max_tokens: most, thinking: { type: 'adaptive' }, output_config: { effort }, tool_choice: { type: 'auto' },
      system: [{ type: 'text', text: 'You are a test.' }, { type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      tools: TOOLS.map(({ name, description, schema }) => ({ name, description, input_schema: schema })),
      messages: messages.map(({ role, said, marked }, index) => ({ role, content: [{ type: 'text', text: said, ...(marked || index === messages.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }] }))
    })
  }
};

async function ask(id, request) {
  const { url, headers, body } = providers[id];
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers(keyOf(id)) }, body: JSON.stringify(body(request)), signal: AbortSignal.timeout(120000) });
  const raw = await response.text();
  if (response.ok) return extractUsage(raw);
  let reason = '';
  try { reason = JSON.parse(raw).error?.message ?? ''; } catch { /* not JSON */ }
  throw new Error(`HTTP ${response.status} ${reason.slice(0, 200)}`);
}

const user = (said, marked) => ({ role: 'user', said, marked });
const talk = (seed, turns) => Array.from({ length: turns }, (_, index) => [{ role: 'assistant', said: text(`${seed} reply ${index}`, 350) }, user(text(`${seed} result ${index}`, 350))]).flat();
/** A chat as it looks after a shrink: the first message, the condensed part, and what came after. */
const chatOf = (run, marked) => ({ system: text(`Rules ${run}`, 1800), start: [user(text(`Task ${run}`, 500), marked), user(text(`Condensed ${run}`, 5000), marked)] });
const show = (label, usage) => console.log(`${label.padEnd(58)} input ${String(usage.input).padStart(6)}  cached ${String(usage.cached).padStart(6)}  written ${String(usage.written ?? 0).padStart(6)}`);

/** The end of the chat changes, as after the next shrink. Is the condensed part still in the cache? */
async function changedEnd(id, marked, sample) {
  const run = randomUUID().slice(0, 8);
  const { system, start } = chatOf(run, marked);
  const label = `${id} ${marked ? 'with marks' : 'without marks'}, ${sample}`;
  const send = messages => ask(id, { system, messages, effort: providers[id].high, most: 300 });
  const first = await send([...start, ...talk('one', 4), user(ASK)]);
  await sleep(4000);
  const second = await send([...start, ...talk('two', 4), user(ASK)]);
  show(`${label}: first request`, first);
  show(`${label}: the end changed`, second);
}

/** The chat goes on with another limit for the reply, then with another thinking level, then with the first one again. */
async function otherLevel(id, sample) {
  const run = randomUUID().slice(0, 8);
  const { system, start } = chatOf(run, false);
  const { high, low } = providers[id];
  const messages = [...start, ...talk('one', 4), user(ASK)];
  for (const [label, effort, most] of [[`thinking ${high}`, high, 400], ['another limit', high, 300], [`thinking ${low}`, low, 300], [`thinking ${high} again`, high, 300]]) {
    show(`${id} goes on, ${sample}: ${label}`, await ask(id, { system, messages, effort, most }));
    messages.push({ role: 'assistant', said: 'ready' }, user(`${ASK} (${messages.length})`));
    await sleep(4000);
  }
}

async function long(id, busy) {
  const run = randomUUID().slice(0, 8);
  const { system, start } = chatOf(run, true);
  const send = messages => ask(id, { system, messages, effort: providers[id].low, most: 60 });
  const messages = [...start, ...talk('one', 4), user(ASK)];
  show(`${id} ${busy ? 'busy' : 'silent'}: start`, await send(messages));
  for (let minute = 4; minute <= 40; minute += 4) {
    await sleep(240000);
    if (!busy) continue;
    messages.push({ role: 'assistant', said: 'ready' }, user(`${ASK} (${minute})`));
    show(`${id} busy: minute ${minute}`, await send(messages));
  }
  show(`${id} ${busy ? 'busy' : 'silent'}: the end changed after 40 minutes`, await send([...start, ...talk('two', 4), user(ASK)]));
}

const ids = Object.keys(providers).filter(keyOf);
const checks = process.argv[2] === 'long'
  ? ids.flatMap(id => [() => long(id, true), () => long(id, false)])
  : ids.flatMap(id => ['a', 'b'].flatMap(sample => [() => changedEnd(id, true, sample), () => changedEnd(id, false, sample), () => otherLevel(id, sample)]));
const failed = (await Promise.allSettled(checks.map(check => check()))).filter(result => result.status === 'rejected');
for (const { reason } of failed) console.log(`FAIL ${reason.message}`);
process.exit(failed.length ? 1 : 0);
