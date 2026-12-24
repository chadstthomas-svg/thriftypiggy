// Live check: real gpt-6-luna and ScaleDown calls through a private copy of the gateway.
//   node --env-file=.env verify-luna.mjs basic     streaming, parameter translation, forced tool call
//   node --env-file=.env verify-luna.mjs compact   history compaction, fact recall, cache reuse
//   add --full to compact at the production trigger instead of a small, cheap one
import { readFileSync } from 'node:fs';
import { readConfig } from './provider-config.mjs';
import { createGatewayServer, loadConfig } from './server.mjs';

const MODEL = 'gpt-6-luna';
const mode = process.argv[2];
const full = process.argv.includes('--full');
const provider = (await readConfig()).config.providerConfigRules.providerRules.find(rule => rule.providerId === 'openai');
const key = provider?.config?.access?.apiKey;
if (!key) throw new Error('No OpenAI key in the ZCode provider config.');

const small = { SCALEDOWN_TRIGGER_TOKENS: '15000', SCALEDOWN_PRESERVE_TOKENS: '3000', SCALEDOWN_MIN_ARCHIVE_TOKENS: '4000' };
const gateway = createGatewayServer(loadConfig({ ...process.env, ...(full ? {} : small) }), globalThis.fetch, { info: console.log, warn: console.log, error: console.log }, () => null);
await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${gateway.address().port}`;
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
const outputText = response => response.output?.flatMap(item => item.content ?? []).map(part => part.text ?? '').join('') ?? '';

function check(label, passed, detail = '') {
  console.log(`${passed ? 'PASS' : 'FAIL'} ${label}${detail && ` - ${detail}`}`);
  if (!passed) process.exitCode = 1;
}

async function basic() {
  const input = [{ role: 'user', content: [{ type: 'input_text', text: 'Reply with the single word ready.' }] }];
  const stream = await post('/v1/responses', { model: MODEL, input, stream: true, store: false, reasoning: { effort: 'low' }, max_output_tokens: 128000 });
  const events = await stream.text();
  check('streamed Responses turn with a 128k output allowance', stream.status === 200 && events.includes('response.completed'), `HTTP ${stream.status}`);

  const chat = await post('/v1/chat/completions', { model: MODEL, messages: [{ role: 'user', content: 'Reply with the single word ready.' }], reasoning: { effort: 'low' }, max_output_tokens: 2000 });
  const chatBody = await chat.json();
  check('chat request with Responses-only fields is translated', chat.status === 200, chat.status === 200 ? '' : chatBody.error?.message);

  const tools = [{ type: 'function', name: 'read_file', description: 'Read a file at an absolute path', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];
  const forced = await (await post('/v1/responses', { model: MODEL, input: [{ role: 'user', content: 'Open C:/a/b.txt' }], tools, tool_choice: 'required' })).json();
  check('forced tool call answered by ScaleDown', forced.output?.[0]?.arguments?.includes('C:/a/b.txt'), forced.output?.[0]?.arguments);
}

async function compact() {
  const source = ['compactor.mjs', 'server.mjs', 'shim.mjs', 'routing.mjs', 'tray-app.ps1'].map(name => readFileSync(new URL(name, import.meta.url), 'utf8')).join('\n');
  const facts = [];
  const input = [{ role: 'system', content: 'You are a coding agent.' }, { role: 'user', content: 'Set up the services. Record each decision.' }];
  const turns = full ? 72 : 24;
  const size = full ? 8500 : 3000;
  for (let i = 0; i < turns; i += 1) {
    const service = `svc${i}`;
    const port = 41000 + i * 37;
    facts.push([service, String(port)]);
    const at = (i * 3701) % (source.length - size);
    input.push({ type: 'function_call', call_id: `call_${i}`, name: 'read_file', arguments: JSON.stringify({ path: `src/${service}.ts` }) });
    input.push({ type: 'function_call_output', call_id: `call_${i}`, output: source.slice(at, at + size) });
    input.push({ role: 'assistant', content: [{ type: 'output_text', text: `Decision: ${service} listens on port ${port}, because the previous port was taken.` }] });
  }
  const tools = [{ type: 'function', name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];
  const archived = facts.slice(0, Math.floor(turns * 0.6)).filter((_, index) => index % Math.ceil(turns / 12) === 0);
  const question = `From the record above only, without calling tools, give the port for each of: ${archived.map(([service]) => service).join(', ')}. One "service: port" per line, or "unknown".`;
  // Like ZCode, each turn appends to the conversation.
  const ask = text => ({ model: MODEL, input: input.push({ role: 'user', content: [{ type: 'input_text', text }] }) && input, tools, store: false, reasoning: { effort: 'low' }, max_output_tokens: 128000 });
  const turn = async text => {
    const response = await post('/v1/responses', ask(text));
    const body = await response.json();
    input.push({ role: 'assistant', content: [{ type: 'output_text', text: outputText(body) || 'ok' }] });
    return { status: response.status, usage: body.usage, text: outputText(body), error: body.error?.message };
  };

  const first = await turn('Reply with the single word ready.');
  check('over-trigger request is answered immediately', first.status === 200, first.error ?? `${first.usage.input_tokens} input tokens`);
  const started = Date.now();
  await gateway.compactor.idle();
  console.log(`background compaction took a further ${Date.now() - started} ms`);

  const second = await turn(question);
  const recalled = archived.filter(([service, port]) => new RegExp(`${service}\\W+${port}`).test(second.text)).length;
  check('compacted request is accepted and smaller', second.status === 200 && second.usage.input_tokens < first.usage.input_tokens, second.error ?? `${first.usage.input_tokens} -> ${second.usage.input_tokens} input tokens`);
  check('Luna recalls archived facts', recalled >= archived.length * 0.9, `${recalled}/${archived.length}`);

  const third = await turn('Reply with the single word done.');
  const cached = third.usage?.input_tokens_details?.cached_tokens ?? 0;
  check('the compacted prefix is served from the prompt cache', cached > third.usage?.input_tokens * 0.5, `${cached}/${third.usage?.input_tokens} cached`);
}

await ({ basic, compact }[mode] ?? (() => { throw new Error('Usage: verify-luna.mjs <basic|compact> [--full]'); }))();
gateway.close();
gateway.closeAllConnections();
