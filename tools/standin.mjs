// A stand-in for ScaleDown: answers the two calls the gateway makes, with notes written by a model of your choice.
//
//   node tools/standin.mjs --writer mac                      your own machine writes, and nothing goes to ScaleDown
//   node tools/standin.mjs --writer mac --backup scaledown   ScaleDown steps in when it is busy, asleep or wrong
//   node tools/standin.mjs --writer luna                     GPT-6 Luna writes
//
// It listens on this PC only, at http://127.0.0.1:9000, for SCALEDOWN_API_BASE_URL in the gateway's .env. --check puts lost names
// and values back, --port takes another port. Without a backup a chat goes out in full whenever the writer fails.
//
// Documents and forced tool calls are ScaleDown's: they go to the backup, or are refused.
//
// This belongs beside scaledown.mjs once it is in use; setup does not pack this folder.
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readConfig } from '../provider-config.mjs';
import { repeatsInstruction, SUMMARY_INSTRUCTIONS, withoutRepeats } from '../scaledown.mjs';
import { addBack } from './details.mjs';

const SCALEDOWN = 'https://api.scaledown.ai';
/** How the gateway's own question begins when it shrinks a chat. Any other question is about a document. */
const ABOUT_A_CHAT = 'Continue this coding task.';
const MAX_BODY = 8 * 1024 * 1024;

/** ScaleDown's two forms of an answer. */
const compressed = text => Response.json({ results: { success: true, compressed_prompt: text } });
const summarized = text => Response.json({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ summary: text, finish_reason: 'stop' }) }, finish_reason: 'stop' }] });
const failed = (status, message) => Response.json({ error: { message } }, { status });

/** What a call wants shrunk: { text, reply }, or null for a document or a tool call. */
export function wanted(url, body) {
  const { pathname } = new URL(url);
  if (pathname === '/compress/raw/' && typeof body.context === 'string' && body.prompt?.startsWith(ABOUT_A_CHAT)) return { text: body.context, reply: compressed };
  if (pathname === '/v1/chat/completions' && body.model === 'summarize') return { text: body.messages.at(-1).content, reply: summarized };
  return null;
}

/** The text of an answer in either form. */
export async function textIn(response) {
  const data = await response.json();
  return data.results ? data.results.compressed_prompt : JSON.parse(data.choices[0].message.content).summary;
}

/** Adds lost names and values to whatever answers; for ScaleDown as well as for a model. */
export const checked = fetchImpl => async (url, options) => {
  const response = await fetchImpl(url, options);
  const call = response.ok ? wanted(url, JSON.parse(options.body)) : null;
  return call ? call.reply(addBack(call.text, await textIn(response))) : response;
};

/**
 * Answers like ScaleDown, as a function in place of `fetch`. `ask(instructions, text, signal)` gives { text, whole } from a model.
 *
 * The gateway sends up to three pieces at once and waits two minutes for each, and a chat that is too long for its model waits
 * four minutes in all. So the time for a piece counts from when the model starts on it, and after `busyMs` without a pause the
 * rest goes to the backup.
 */
export function createWriter({ ask, backup = null, atOnce = 1, limitMs = 75000, busyMs = 150000, now = Date.now, logger = { info() {} } }) {
  const queue = [];
  let running = 0;
  let since = 0;
  const turn = async () => {
    if (!running) since = now();
    // Whoever is done hands over the place, so it stays taken.
    if (running >= atOnce) await new Promise(resolve => queue.push(resolve));
    else running += 1;
  };
  const free = () => {
    const next = queue.shift();
    if (next) next();
    else running -= 1;
  };

  async function write(text) {
    for (const instructions of [SUMMARY_INSTRUCTIONS, `${SUMMARY_INSTRUCTIONS} At most 800 words.`]) {
      const notes = await ask(instructions, text, AbortSignal.timeout(limitMs));
      const clean = withoutRepeats(notes.text ?? '');
      if (clean && notes.whole && clean.length > notes.text.length * 0.75 && clean.length < text.length && !repeatsInstruction(clean)) return clean;
    }
    throw new Error('the notes were cut off, repeated themselves or were no shorter');
  }

  return async (url, options) => {
    const call = wanted(url, JSON.parse(options.body));
    const pass = reason => {
      logger.info(`${reason}${backup ? '; ScaleDown answers' : ''}`);
      return backup ? backup(url, options) : failed(call ? 503 : 501, reason);
    };
    if (!call) return pass('not a chat');
    await turn();
    try {
      if (now() - since > busyMs) return await pass('the writer has been busy for too long');
      const from = now();
      const notes = await write(call.text);
      logger.info(`${call.text.length} characters became ${notes.length} in ${((now() - from) / 1000).toFixed(0)} s`);
      return call.reply(notes);
    } catch (error) {
      return await pass(`the writer failed: ${error.message}`);
    } finally {
      free();
    }
  };
}

const TOKENS = 4000;
const answerOf = async response => {
  const text = await response.text();
  if (response.ok) return JSON.parse(text);
  let reason = '';
  try { reason = JSON.parse(text).error?.message ?? ''; } catch { /* not JSON */ }
  throw new Error(`HTTP ${response.status} ${String(reason).slice(0, 160)}`.trim());
};

/** A model behind the chat completions API, such as one of your own. */
export const chatModel = ({ baseUrl, key, model, headers = {}, more = {}, fetchImpl = globalThis.fetch }) => async (instructions, text, signal) => {
  const data = await answerOf(await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST', signal, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: JSON.stringify({ model, temperature: 0.2, max_tokens: TOKENS, stream: false, messages: [{ role: 'system', content: instructions }, { role: 'user', content: text }], ...more })
  }));
  const [{ message, finish_reason: finish }] = data.choices;
  // Some models think aloud although they were asked not to.
  return { text: String(message.content ?? '').replace(/^[\s\S]*<\/think>/, '').trim(), whole: finish !== 'length', usage: data.usage };
};

/** A model behind OpenAI's Responses API. Nothing is stored there. */
export const openaiModel = ({ key, model, effort = 'low', fetchImpl = globalThis.fetch }) => async (instructions, text, signal) => {
  const data = await answerOf(await fetchImpl('https://api.openai.com/v1/responses', {
    method: 'POST', signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    // Its thinking counts as part of the reply.
    body: JSON.stringify({ model, store: false, reasoning: { effort }, max_output_tokens: TOKENS * 2, instructions, input: text })
  }));
  return { text: (data.output ?? []).flatMap(item => item.content ?? []).map(part => part.text ?? '').join('').trim(), whole: data.status === 'completed', usage: data.usage };
};

/** Where a provider of ZCode really is. While it is routed, only the installed gateway knows. */
function addressOf(rule) {
  for (const name of ['ThriftyPiggy', 'ScaleDown']) try {
    const routes = JSON.parse(readFileSync(join(process.env.LOCALAPPDATA ?? '', 'Programs', name, 'routes.json'), 'utf8'));
    if (routes[rule.providerId]) return routes[rule.providerId];
  } catch { /* not installed under that name */ }
  return rule.config?.api?.baseUrl ?? null;
}

/**
 * How to reach a model: 'mac' for Qwen on your own machine, or one of OpenAI's by its name. Signs in with the keys from ZCode's
 * own settings, which are never shown.
 */
export async function findModel(name) {
  const { providerConfigRules: { providerRules: rules }, modelConfigRules: { providerModelRules: models } } = (await readConfig()).config;
  if (/^gpt-/.test(name)) {
    const key = rules.find(rule => rule.providerId === 'openai')?.config?.access?.apiKey;
    if (!key) throw new Error('ZCode has no key for OpenAI.');
    return { provider: 'openai', model: name, key };
  }
  if (name !== 'mac') throw new Error(`Unknown model: ${name}. There are mac and OpenAI's, such as gpt-6-luna.`);
  const found = models.find(({ modelId }) => /^qwen4-35/i.test(modelId));
  const rule = rules.find(({ providerId }) => providerId === found?.providerId);
  if (!rule) throw new Error('ZCode has no provider with Qwen4-35.');
  return {
    provider: rule.providerId, own: true, model: found.modelId, key: rule.config.access?.apiKey, baseUrl: addressOf(rule),
    // The proxy in front of the model must neither shorten the text nor add to it.
    headers: { ...rule.config.api?.headers, 'x-ledger': 'off', 'x-ledger-window': 'off' }, more: { chat_template_kwargs: { enable_thinking: false } }
  };
}

/** The writers by name, luna and mac: { ask, provider }. */
export async function findWriter(name) {
  if (!['luna', 'mac'].includes(name)) throw new Error(`Unknown writer: ${name}. There are mac and luna.`);
  const model = await findModel(name === 'luna' ? 'gpt-6-luna' : name);
  return { provider: model.provider, ask: model.own ? chatModel(model) : openaiModel(model) };
}

const isHere = host => { try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(`http://${host}`).hostname); } catch { return false; } };

/** The writer as a service on this PC. No website can use it: a browser names itself in `origin`, or another host. */
export function createStandin(answer) {
  return http.createServer(async (req, res) => {
    const send = async response => {
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' }).end(body);
    };
    try {
      if (!isHere(req.headers.host) || req.headers.origin) return await send(failed(403, 'Only programs on this PC may ask.'));
      if (req.method !== 'POST') return await send(req.url === '/health' ? Response.json({ status: 'ok' }) : failed(404, 'Not found.'));
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) return await send(failed(413, 'That text is too long.'));
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString('utf8');
      try { JSON.parse(body); } catch { return await send(failed(400, 'That is not JSON.')); }
      return await send(await answer(new URL(req.url, 'http://127.0.0.1').href, { body, headers: { 'x-api-key': req.headers['x-api-key'] ?? '' } }));
    } catch (error) {
      if (!res.headersSent) return await send(failed(502, error.message));
      return res.destroy();
    }
  });
}

/** ScaleDown itself, with the key that came with the call. */
export const scaledown = (fetchImpl = globalThis.fetch) => (url, { body, headers }) =>
  fetchImpl(new URL(new URL(url).pathname, SCALEDOWN), { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': headers['x-api-key'] }, body, signal: AbortSignal.timeout(100000), redirect: 'manual' });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { writer: { type: 'string', default: 'mac' }, backup: { type: 'string', default: 'none' }, check: { type: 'boolean' }, port: { type: 'string', default: '9000' } } });
  if (!['none', 'scaledown'].includes(values.backup)) throw new Error('--backup is none or scaledown.');
  const { ask } = await findWriter(values.writer);
  const say = { info: line => console.log(`${new Date().toLocaleTimeString()}  ${line}`) };
  const writer = createWriter({ ask, backup: values.backup === 'scaledown' ? scaledown() : null, logger: say });
  createStandin(values.check ? checked(writer) : writer).listen(Number(values.port), '127.0.0.1', () => {
    say.info(`${values.writer} writes the notes at http://127.0.0.1:${values.port}; backup: ${values.backup === 'scaledown' ? 'ScaleDown' : 'none, so nothing goes there'}`);
  });
}
