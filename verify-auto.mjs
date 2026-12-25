// Live check of Auto with the real providers in ZCode's settings:
//   node verify-auto.mjs                 every model on the staircases, one after the other
//   node verify-auto.mjs mac luna        only those whose name has this in it
// Each gets a small made-up chat with two tool calls and has to answer with what the tools said. Then a provider that is out of
// order stands in front of the last one that worked. Runs in a gateway of its own that is gone afterwards, signs in with the keys
// from ZCode's settings, writes nothing down and costs a cent or two. Prints no key and no address.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { addAuto, isAuto } from './auto-models.mjs';
import { readConfig } from './provider-config.mjs';
import { createRouteTable, gatewayUrl } from './routing.mjs';
import { createGatewayServer, loadConfig } from './server.mjs';

const wanted = process.argv.slice(2).map(name => name.toLowerCase());
const installed = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'ThriftyPiggy');
const settings = await readConfig();
settings.config.providerConfigRules.providerRules = settings.config.providerConfigRules.providerRules.filter(rule => !isAuto(rule));
addAuto(settings); // in memory only
const password = settings.config.providerConfigRules.providerRules.find(isAuto).config.access.apiKey;
settings.config.providerConfigRules.providerRules.push({ providerId: 'out-of-order', providerName: 'Out of order', config: { access: { apiKey: 'none' }, api: { type: 'openai-chat-completions', baseUrl: gatewayUrl('out-of-order') }, personalModelIds: ['nothing'] } });
const routes = createRouteTable(join(installed, 'routes.json'));

const lines = [];
const note = line => lines.push(line);
const config = { ...loadConfig({}), autoSteps: { quick: [], work: [] }, autoLimits: { total: null, models: {} } };
const gateway = createGatewayServer(config, globalThis.fetch, { info: note, warn: note, error: note }, id => (id === 'out-of-order' ? 'http://127.0.0.1:9/v1' : routes(id)), { zcodeSettings: () => settings });
await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
const address = `http://127.0.0.1:${gateway.address().port}`;

const FILES = { 'a.txt': 'The first word is KESTREL.', 'b.txt': 'The second word is 4711.' };
const TOOLS = [{ type: 'function', name: 'Read', description: 'Reads a file and returns its text.', parameters: { type: 'object', properties: { file_path: { type: 'string', description: 'Name of the file' } }, required: ['file_path'] }, strict: false }];

async function ask(input, session) {
  const from = Date.now();
  const response = await fetch(`${address}/r/thriftypiggy/responses`, { method: 'POST', headers: { authorization: `Bearer ${password}`, 'x-session-id': session, 'x-zcode-query-source': 'main_turn' }, body: JSON.stringify({ model: 'Auto', stream: true, store: false, include: ['reasoning.encrypted_content'], tool_choice: 'auto', reasoning: { effort: 'low' }, max_output_tokens: 4000, tools: TOOLS, input }), signal: AbortSignal.timeout(100000) });
  const text = await response.text();
  if (!response.ok) throw new Error(JSON.parse(text).error?.message ?? `HTTP ${response.status}`);
  const events = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  const last = events.at(-1);
  if (last?.type !== 'response.completed') throw new Error(`ended with ${last?.type}: ${last?.response?.error?.message ?? ''}`);
  // The way ZCode puts an answer together: from the finished items, not from the summary at the end.
  return { items: events.filter(event => event.type === 'response.output_item.done').map(event => event.item), usage: last.response.usage, ms: Date.now() - from, first: events[0]?.type };
}

/** The whole small chat, answered by this model and no other. Gives the time it took. */
async function converse(id) {
  const session = randomUUID();
  const seen = gateway.metrics.events().length;
  const input = [{ role: 'system', content: 'You work with files. Use the tool to read them.' }, { role: 'user', content: [{ type: 'input_text', text: 'Read a.txt and b.txt, then tell me both words in one short sentence.' }] }];
  let ms = 0;
  const kinds = [];
  for (let step = 0; step < 5; step += 1) {
    const { items, usage, ms: took } = await ask(input, session);
    ms += took;
    kinds.push(items.map(item => item.type).join('+'));
    input.push(...items);
    const calls = items.filter(item => item.type === 'function_call');
    if (!calls.length) {
      const said = items.filter(item => item.type === 'message').flatMap(item => item.content).map(part => part.text).join(' ');
      if (!/kestrel/i.test(said) || !/4711/.test(said)) throw new Error(`the words are missing: ${said.slice(0, 120)}`);
      const others = gateway.metrics.events().slice(seen).filter(event => event.status === 200 && `${event.provider}|${event.model}` !== id);
      if (others.length) throw new Error(`${others[0].model} answered instead`);
      return `${(ms / 1000).toFixed(1)} s, steps ${kinds.join(' | ')}, last input ${usage?.input_tokens} tokens`;
    }
    for (const call of calls) input.push({ type: 'function_call_output', call_id: call.call_id, output: FILES[String(JSON.parse(call.arguments).file_path).split(/[\\/]/).at(-1)] ?? 'No such file.' });
  }
  throw new Error('it never stopped calling tools');
}

const models = gateway.autoModels.list();
const { steps } = gateway.autoModels.suggest();
const all = [...new Set([...steps.quick, ...steps.work])].concat(wanted.length ? Object.keys(models) : []);
const ids = [...new Set(all)].filter(id => id !== 'out-of-order|nothing' && (!wanted.length || wanted.some(name => `${id} ${models[id].name}`.toLowerCase().includes(name))));
let worked = null;
for (const id of ids) {
  config.autoSteps = { quick: [id], work: [id] };
  gateway.auto.wake('');
  try {
    console.log(`PASS ${models[id].provider}, ${models[id].model}: ${await converse(id)}`);
    worked = id;
  } catch (error) {
    process.exitCode = 1;
    console.log(`FAIL ${models[id].provider}, ${models[id].model}: ${error.message}`);
  }
}
if (worked) {
  config.autoSteps = { quick: ['out-of-order|nothing', worked], work: [] };
  gateway.auto.wake('');
  try {
    const said = await converse(worked);
    const [handed] = gateway.metrics.events().filter(event => event.auto?.includes('Out of order'));
    if (!handed) throw new Error('nobody noted that the first one was out of order');
    console.log(`PASS a provider out of order hands over to ${models[worked].model}: ${said}; noted as "${handed.auto}"`);
  } catch (error) { process.exitCode = 1; console.log(`FAIL a provider out of order: ${error.message}`); }
}
const spent = Object.entries(gateway.metrics.today()).map(([id, { requests }]) => `${models[id]?.model ?? id} ${requests}`);
console.log(`requests: ${spent.join(', ')}`);
if (process.exitCode) console.log(lines.filter(line => /auto:|status=[45]|failure/.test(line)).slice(-8).map(line => line.replace(/https?:\/\/\S+/g, '(address)')).join('\n'));
gateway.closeAllConnections();
gateway.close();
process.exit();
