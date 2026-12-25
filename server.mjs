import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { Readable, Transform, pipeline } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAppApi } from './app-api.mjs';
import { createAttachments, refusedMedia } from './attachments.mjs';
import { createDocuments } from './documents.mjs';
import { createChatStore } from './chat-store.mjs';
import { createCompactor, estimateTokens, whatFills } from './compactor.mjs';
import { createConnections } from './connections/index.mjs';
import { createLimits } from './limits.mjs';
import { createMetrics, extractUsage } from './metrics.mjs';
import { LIVE, PORT } from './port.mjs';
import { createPriceList } from './price-list.mjs';
import { billing, costOf, planKey, priceRequest, worthOf } from './pricing.mjs';
import { createRouteTable, ROUTES_PATH } from './routing.mjs';
import { ScaleDownError, selectTool } from './scaledown.mjs';
import { loadSettings, prepareFirstStart, saveSettings } from './settings.mjs';
import { classify, createAlerts, reasonFrom } from './alerts.mjs';
import { createLogos } from './logos.mjs';
import { createSideRequests, isMemoryOfChat, purposeOf } from './side-requests.mjs';
import { createProviderSync, HOLD_PATH } from './provider-sync.mjs';
import { createReader } from './reader.mjs';
import { formatFor, markShrunk, normalizeParams, planSignIn } from './shim.mjs';
import { createAuto } from './auto.mjs';
import { AUTO, createAutoRoute } from './auto-route.mjs';
import { createAutoModels } from './auto-models.mjs';

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? '';
const GLM_MODEL = /(^|\/)glm/i;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'expect']);

function number(value, fallback, min = 1, max = Infinity) {
  const parsed = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function baseUrl(value, fallback) {
  const url = new URL(value || fallback);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('API base URL must use HTTP or HTTPS.');
  return url.href.replace(/\/+$/, '');
}

export function loadConfig(env = process.env) {
  const rate = env.SCALEDOWN_COMPRESS_RATE?.trim();
  return {
    port: number(env.GATEWAY_PORT, PORT),
    openaiBaseUrl: baseUrl(env.OPENAI_UPSTREAM_BASE_URL, 'https://api.openai.com/v1'),
    scaledownOrigin: new URL(baseUrl(env.SCALEDOWN_API_BASE_URL, 'https://api.scaledown.ai')).origin,
    scaledownApiKey: env.SCALEDOWN_API_KEY?.trim() || '',
    compactionEnabled: true,
    bypassProviders: [],
    autoRoute: true,
    welcomed: true,
    routeGlm: false,
    skippedProviders: [],
    importedProviders: [],
    modelStarts: {},
    providerStarts: {},
    priceAs: {},
    autoSteps: null,
    autoLimits: { total: null, models: {} },
    rememberChats: true,
    readPictures: true,
    shrinkDocuments: 'ask',
    triggerTokens: number(env.SCALEDOWN_TRIGGER_TOKENS, 100000),
    preserveTokens: number(env.SCALEDOWN_PRESERVE_TOKENS, 20000),
    minArchiveTokens: number(env.SCALEDOWN_MIN_ARCHIVE_TOKENS, 20000),
    // The API takes "auto" or a number; a numeric string is not a documented value.
    compressRate: rate === 'auto' ? 'auto' : number(rate, 0.5, 0.01, 0.99),
    summaryMaxTokens: number(env.SCALEDOWN_SUMMARY_MAX_TOKENS, 4000, 1, 4000),
    // Longest a chat too big for its model waits to be shrunk. ZCode gives up after five minutes.
    waitMs: number(env.SCALEDOWN_WAIT_MS, 240000, 0),
    // Your own machines may read for longer than the five minutes ZCode waits for a first sign of life.
    quietMs: number(env.GATEWAY_QUIET_MS, 240000, 1),
    chunkChars: number(env.SCALEDOWN_CHUNK_CHARS, 80000, 1000),
    scaledownConcurrency: number(env.SCALEDOWN_CONCURRENCY, 3),
    scaledownTimeoutMs: number(env.SCALEDOWN_TIMEOUT_MS, 120000),
    scaledownRetries: number(env.SCALEDOWN_RETRIES, 2, 0),
    retryDelayMs: number(env.SCALEDOWN_RETRY_DELAY_MS, 1000),
    idleTimeoutMs: number(env.GATEWAY_IDLE_TIMEOUT_MS, 900000),
    maxRequestBytes: number(env.GATEWAY_MAX_REQUEST_BYTES, 67108864),
    excludeModels: env.GATEWAY_EXCLUDE_MODELS ? new RegExp(env.GATEWAY_EXCLUDE_MODELS, 'i') : null
  };
}

function createStats() {
  return {
    requests: 0, compactedRequests: 0, compactions: 0, failures: 0, toolcalls: 0, tokensBefore: 0, tokensAfter: 0,
    record(before, after) {
      this.compactedRequests += 1;
      this.tokensBefore += before;
      this.tokensAfter += after;
    },
    snapshot() {
      const saved = this.tokensBefore - this.tokensAfter;
      return {
        upstreamRequests: this.requests,
        compactedRequests: this.compactedRequests,
        compactions: this.compactions,
        compactionFailures: this.failures,
        toolcallRequests: this.toolcalls,
        tokensBefore: this.tokensBefore,
        tokensAfter: this.tokensAfter,
        tokensSaved: saved,
        percentSaved: this.tokensBefore ? Math.round((saved / this.tokensBefore) * 1000) / 10 : 0
      };
    }
  };
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' });
  res.end(body);
}

/** MiniMax takes chat completions at another address than the one ZCode uses, with the same key. */
export const addressFor = (upstream, path) => (path === '/chat/completions' && /^https:\/\/api\.minimax(?:i\.com|\.io)\/anthropic\/*$/.test(upstream) ? upstream.replace(/\/anthropic\/*$/, '/v1') : upstream.replace(/\/+$/, ''));

const sendError = (res, status, code, message) => sendJson(res, status, { error: { type: 'gateway_error', code, message } });

function isLoopbackHost(host) {
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// ScaleDown's toolcall model always calls a tool and can never answer in prose, so it
// only handles requests that already demand exactly one call.
async function forcedToolCall(body, pathname, config, fetchImpl) {
  const isChat = pathname.endsWith('/chat/completions');
  const isResponses = pathname.endsWith('/responses') && !body.stream;
  if ((!isChat && !isResponses) || !config.scaledownApiKey || body.parallel_tool_calls === true || !Array.isArray(body.tools)) return null;

  const named = body.tool_choice?.type === 'function' ? body.tool_choice.function?.name ?? body.tool_choice.name : null;
  if (body.tool_choice !== 'required' && !named) return null;
  const tools = body.tools.map(tool => (isChat ? tool : { type: tool.type, function: { name: tool.name, description: tool.description ?? '', parameters: tool.parameters } }));
  const names = tools.map(tool => tool.function?.name);
  if (!tools.length || tools.length > 64 || new Set(names).size !== names.length) return null;
  if (tools.some(tool => tool.type !== 'function' || !tool.function?.name || tool.function.parameters?.type !== 'object')) return null;

  let messages;
  if (isChat) {
    messages = body.messages;
  } else if (typeof body.input === 'string') {
    messages = [{ role: 'user', content: body.input }];
  } else {
    messages = body.input?.filter(item => item.type !== 'reasoning').map(item => {
      if (item.type === 'function_call') return { role: 'assistant', content: null, tool_calls: [{ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } }] };
      if (item.type === 'function_call_output') return { role: 'tool', tool_call_id: item.call_id, content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output) };
      return { role: item.role, content: typeof item.content === 'string' ? item.content : item.content?.map(part => part.text).join('\n') };
    });
  }
  // System prompts stay with the model provider.
  messages = messages?.filter(message => !['system', 'developer'].includes(message.role));
  if (!messages?.length || messages.some(message => message.content != null && typeof message.content !== 'string')) return null;

  const choice = named ? { type: 'function', function: { name: named } } : 'required';
  const call = await selectTool(messages, tools, choice, estimateTokens({ messages, tools }), config, fetchImpl);
  const id = call.id || `call_${randomUUID().replaceAll('-', '')}`;
  const created = Math.floor(Date.now() / 1000);
  if (isResponses) {
    return {
      id: `resp_${randomUUID().replaceAll('-', '')}`, object: 'response', created_at: created, status: 'completed', model: body.model,
      output: [{ id: `fc_${randomUUID().replaceAll('-', '')}`, type: 'function_call', status: 'completed', call_id: id, name: call.name, arguments: call.arguments }],
      usage: { input_tokens: call.usage?.prompt_tokens ?? 0, output_tokens: call.usage?.completion_tokens ?? 0, total_tokens: call.usage?.total_tokens ?? 0 }
    };
  }
  return {
    id: `chatcmpl-${randomUUID()}`, object: 'chat.completion', created, model: body.model,
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: call.name, arguments: call.arguments } }] }, finish_reason: 'tool_calls' }],
    ...(call.usage ? { usage: call.usage } : {})
  };
}

function streamToolCall(res, completion, includeUsage) {
  const { id, created, model, usage, choices } = completion;
  const send = value => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, ...value })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  send({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, ...choices[0].message.tool_calls[0] }] }, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  if (includeUsage && usage) send({ choices: [], usage });
  res.end('data: [DONE]\n\n');
}

// Passes a reply through untouched while keeping enough of its start and end to read the
// provider's own token counts.
function usageTap() {
  const EDGE = 262144;
  let head = '';
  let tail = '';
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      const text = chunk.toString('latin1');
      if (head.length < 16384) head += text;
      tail = (tail + text).slice(-EDGE);
      done(null, chunk);
    }
  });
  return { stream, usage: () => extractUsage(`${head}\n${tail}`), text: () => Buffer.from(head, 'latin1').toString('utf8') };
}

// ZCode gives up on a request that stays silent for five minutes. Shortly before that, the reply is
// opened and given a blank now and then: a comment in a stream, white space before JSON. Both mean
// nothing to the reader. The price is that a later error can no longer change the status, so this
// is only for replies that would otherwise be lost.
function keepWaiting(res, stream, delay) {
  const blank = () => { if (!res.destroyed) res.write(stream ? ': still reading\n\n' : ' '); };
  const state = { opened: false, stream, stop: () => clearTimeout(timer) };
  let timer = setTimeout(() => {
    if (res.headersSent || res.destroyed) return;
    state.opened = true;
    res.writeHead(200, { 'content-type': stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-cache' });
    blank();
    timer = setInterval(blank, 30000);
  }, delay);
  res.once('close', state.stop);
  return state;
}

// Raw http(s) rather than fetch: fetch gives up after 300 s without headers or data,
// which long reasoning turns and slow local models can exceed.
// With `settle`, an error is shown to it first. If it can do something about it, the caller gets null
// and sends the request again; otherwise the error goes out as it came.
function forward(req, res, target, payload, config, tap = null, waiting = null, settle = null, retried = false) {
  return new Promise((resolve, reject) => {
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(name)) headers[name] = value;
    if (payload) headers['content-length'] = payload.length;
    // Compressed replies would hide the token counts, and saving bandwidth to loopback is moot.
    if (tap) headers['accept-encoding'] = 'identity';

    const upstream = (target.protocol === 'https:' ? https : http).request(target, { method: req.method, headers }, response => {
      const responseHeaders = {};
      for (const [name, value] of Object.entries(response.headers)) if (!HOP_BY_HOP.has(name) || name === 'content-length') responseHeaders[name] = value;
      waiting?.stop();
      if (settle && response.statusCode >= 400 && !waiting?.opened) {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk)).on('error', reject).on('end', () => {
          const body = Buffer.concat(chunks);
          if (settle(response.statusCode, body.toString('utf8'))) return resolve(null);
          res.writeHead(response.statusCode, responseHeaders);
          pipeline(Readable.from([body]), tap.stream, res, error => (error ? reject(error) : resolve(response.statusCode)));
        });
        return;
      }
      if (!waiting?.opened) {
        res.writeHead(response.statusCode, responseHeaders);
        res.flushHeaders();
      }
      const done = error => (error ? reject(error) : resolve(response.statusCode));
      if (waiting?.opened && waiting.stream && response.statusCode >= 400) {
        // The status is gone, so the error goes out as one complete event.
        const lines = new Transform({ transform(chunk, _encoding, next) { next(null, Buffer.from(chunk.toString('latin1').replace(/[\r\n]+/g, ' '), 'latin1')); }, flush(next) { next(null, '\n\n'); } });
        res.write('data: ');
        return void pipeline(response, tap.stream, lines, res, done);
      }
      if (tap) pipeline(response, tap.stream, res, done);
      else pipeline(response, res, done);
    });
    upstream.setTimeout(config.idleTimeoutMs, () => upstream.destroy(new Error('idle timeout')));
    upstream.on('error', error => {
      // The provider closed a kept-alive connection just as it was reused; nothing was processed.
      if (error.code === 'ECONNRESET' && upstream.reusedSocket && !retried && !res.headersSent && !res.destroyed) {
        forward(req, res, target, payload, config, tap, waiting, settle, true).then(resolve, reject);
      } else {
        reject(error);
      }
    });
    res.once('close', () => { if (!res.writableFinished) upstream.destroy(); });
    upstream.end(payload);
  });
}

export function createGatewayServer(config = loadConfig(), fetchImpl = globalThis.fetch, logger = console, lookupRoute = createRouteTable(), { metricsPath = null, settingsPath = null, envPath, uiRoot, chatsPath = null, chatKey = null, alertsPath = null, logosPath = null, pricesPath = null, limitsPath = null, connectionsPath = null, autoPath = null, zcodePath = undefined, zcodeSettings = null, syncProviders = false, reader = { available: false } } = {}) {
  loadSettings(config, settingsPath, logger);
  const stats = createStats();
  const upstreamOf = provider => lookupRoute(provider) ?? (provider === 'openai' ? config.openaiBaseUrl : null);
  const prices = createPriceList({ path: pricesPath, fetchImpl, logger });
  let limits = null; // It starts from the history, which already asks who has a plan.
  const subscribed = provider => Boolean(limits?.subscribed(provider));
  const billingOf = provider => billing(upstreamOf(provider), subscribed(provider));
  /** What a model charges for text it knows and for new text, or null where nothing is paid per token. `long` is in the gateway's own tokens. */
  function priceOf(provider, model, { window, room }) {
    const tiers = billingOf(provider) === 'list' ? prices.find(upstreamOf(provider), model)?.tiers : null;
    return tiers ? { read: tiers[0][1], write: tiers[0][2], long: tiers[1] ? tiers[1][4] / (room ? window / room : 1.2) : null } : null;
  }
  const pricedLike = (provider, model) => ({ baseUrl: upstreamOf(provider), model, plan: subscribed(provider), as: config.priceAs[`${provider}|${model}`] ?? null, prices });
  const metrics = createMetrics({ path: metricsPath, logger, free: provider => billingOf(provider) !== 'list',
    price: (provider, event) => priceRequest({ ...event, ...pricedLike(provider, event.model) }),
    worth: (provider, model, tokens) => worthOf({ ...tokens, ...pricedLike(provider, model) }) });
  // Older usage is priced once the current list is in, or could not be had.
  void (pricesPath ? prices.start() : Promise.resolve()).then(() => metrics.priceHistory(limits.modelsOf));
  limits = createLimits({ config, path: limitsPath, fetchImpl, logger, history: metrics.events(),
    isOwn: provider => billing(upstreamOf(provider)) === 'own', listed: (provider, model) => (upstreamOf(provider) ? prices.window(upstreamOf(provider), model) : null),
    takes: (provider, model) => (upstreamOf(provider) ? prices.takes(upstreamOf(provider), model) : null) });
  const attachments = createAttachments({ reader, logger });
  const alerts = createAlerts({ path: alertsPath, logger });
  const logos = logosPath ? createLogos({ dir: logosPath, logger }) : null;
  stats.onCompaction = details => { alerts.clear('scaledown'); metrics.compaction(details); };
  stats.onCompactionFailed = ({ status, ...details }) => {
    const problem = classify(status);
    if (problem) alerts.raise('scaledown', problem);
    metrics.compactionFailed(details);
  };
  // Asked once, and only when it would make a difference.
  const askAboutDocuments = () => { if (config.shrinkDocuments === 'ask' && config.scaledownApiKey) alerts.raise('documents', 'question'); };
  stats.onLongDocument = askAboutDocuments;
  // Provider changes read, edit and write one file, so they run one at a time.
  let queue = Promise.resolve();
  const serial = task => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };
  const sync = syncProviders ? createProviderSync({ config, serial, logger, fetchImpl, save: changes => saveSettings(config, changes, settingsPath), onRouted: ({ id, name }) => alerts.raise(id, 'added', '', name) }) : null;
  const connections = connectionsPath ? createConnections({ path: connectionsPath, glm: () => config.routeGlm, serial, logger }) : null;
  const store = chatsPath ? createChatStore({ dir: chatsPath, key: chatKey, enabled: () => config.rememberChats, logger }) : null;
  const compactor = createCompactor(config, fetchImpl, logger, stats, store, attachments);
  const sides = createSideRequests();

  // Auto: which models there are, who answers, and how the request gets there.
  const working = new Map(); // provider -> requests it is answering now
  const autoModels = createAutoModels({ configPath: zcodePath, read: zcodeSettings, routeOf: lookupRoute, billingOf, limits, prices, logger });
  const usedToday = () => Object.fromEntries(Object.entries(metrics.today()).map(([id, { requests, sent }]) => {
    const [provider, model] = [id.slice(0, id.indexOf('|')), id.slice(id.indexOf('|') + 1)];
    return [id, { requests, tokens: sent.input + sent.output, dollars: costOf({ ...pricedLike(provider, model), requests, sent }) }];
  }));
  const auto = createAuto({ config, path: autoPath, logger, list: autoModels.list, spent: usedToday, busy: provider => (working.get(provider) ?? 0) > 0,
    planOf: id => limits.plan(id.slice(0, id.indexOf('|')), id.slice(id.indexOf('|') + 1)) });
  const autoRoute = createAutoRoute({ auto, providers: autoModels.providers, password: autoModels.password, secret: randomBytes(24).toString('hex'), readSeconds: autoModels.readSeconds, fetchImpl, logger });
  let leaving = false;
  let active = 0;
  const startedAt = new Date().toISOString();
  const documents = createDocuments({ reader, config, fetchImpl, logger, onLong: askAboutDocuments });
  const appApi = createAppApi({ documents, connections, config, metrics, compactor, startedAt, fetchImpl, settingsPath, envPath, uiRoot, store, alerts, logos, sync, serial, limits, version: VERSION, prices, billingOf, auto, autoModels, handover, leaving: () => leaving });

  // Frees the port at once for a newer gateway, while replies in progress run to their end.
  function handover() {
    if (leaving) return;
    leaving = true;
    metrics.handOver();
    alerts.stop();
    sync?.stop();
    logger.info(`[gateway] handing over; replies in progress=${active}`);
    // Only the listening socket: http's own close() also drops idle connections, which
    // ZCode may be about to reuse. Those get one more answer and then close by themselves.
    net.Server.prototype.close.call(server, async () => {
      await Promise.race([compactor.idle(), new Promise(resolve => setTimeout(resolve, 600000).unref())]);
      logger.info('[gateway] handover complete');
      server.emit('left');
    });
  }

  const untouched = model => (config.excludeModels ? config.excludeModels.test(model) : !config.routeGlm && GLM_MODEL.test(model));

  /** An app that turns out to use a plan instead of a key goes back to talking to its provider directly. */
  async function letGo(provider, plan) {
    const owner = connections?.owner(provider);
    if (!owner) return;
    try {
      await connections.disconnect(owner.id);
      alerts.raise(owner.id, 'plan', plan, owner.name);
    } catch (error) {
      logger.warn(`[gateway] could not disconnect ${owner.id}: ${error.message}`);
    }
  }

  /** A request of ZCode's memory in the form of its chat's last one, or null when it has to go out as it came. */
  function likeTheChat(request) {
    let reason;
    try {
      const { most, keep } = limits.plan(request.provider, request.model);
      const found = sides.reuse(request);
      const after = found.body && estimateTokens(found.body);
      if (after <= most) return { ...found, after, parts: whatFills(found.body, request.format, keep) };
      reason = found.reason ?? 'too long for the model';
    } catch (error) {
      reason = error.message;
    }
    logger.info(`[gateway] ${request.provider} model=${request.model} a memory request goes out as it came: ${reason}`);
    return null;
  }

  async function handle(req, res) {
    if (!isLoopbackHost(req.headers.host)) return sendError(res, 421, 'loopback_only', 'This gateway accepts loopback connections only.');
    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && ['/healthz', '/health'].includes(url.pathname)) {
      return sendJson(res, 200, { status: 'ok', scaledownKeyConfigured: Boolean(config.scaledownApiKey), pid: process.pid, startedAt, version: VERSION, handover: true, active });
    }
    if (req.method === 'GET' && ['/stats', '/savings'].includes(url.pathname)) return sendJson(res, 200, { status: 'ok', savings: stats.snapshot() });

    if (await appApi(req, res, url)) return undefined;

    // /r/<providerId>/... goes to that provider; /v1/... is the original OpenAI route.
    const match = /^\/r\/([^/]+)(\/.*)$/.exec(url.pathname);
    const provider = match ? decodeURIComponent(match[1]) : 'openai';
    if (provider === AUTO) {
      const payload = req.method === 'POST' ? await readBody(req, config.maxRequestBytes) : '';
      return payload === null ? sendError(res, 413, 'request_too_large', 'Request body exceeds the local gateway limit.') : autoRoute.handle(req, res, match[2], payload);
    }
    const pickedBy = autoRoute.readMark(req.headers);
    const by = pickedBy === null ? {} : { auto: pickedBy };
    const upstream = match ? lookupRoute(provider) : url.pathname.startsWith('/v1/') ? config.openaiBaseUrl : null;
    if (!upstream) return sendError(res, 404, 'unknown_route', match ? `Provider "${provider}" is not in routes.json. Run: node configure-zcode.mjs` : 'Route not found.');
    const path = match ? match[2] : url.pathname.slice(3);
    let target = new URL(addressFor(upstream, path) + path + url.search);
    // Codex tries a lasting connection first and goes on without one when it is told so.
    if (req.headers.upgrade) return sendError(res, 426, 'no_websocket', 'This gateway answers normal requests only.');
    const plan = planSignIn(req.headers);
    if (plan) {
      // Those sign-ins have an address of their own.
      if (plan === 'ChatGPT' && target.hostname === 'api.openai.com') target = new URL(`https://chatgpt.com/backend-api/codex${path}${url.search}`);
      void letGo(provider, plan);
    }
    limits.subscribe(provider, planKey(req.headers));

    let payload = ['GET', 'HEAD'].includes(req.method) ? null : await readBody(req, config.maxRequestBytes);
    if (payload === null && !['GET', 'HEAD'].includes(req.method)) return sendError(res, 413, 'request_too_large', 'Request body exceeds the local gateway limit.');

    const format = payload?.length && !plan && !req.headers['content-encoding'] ? formatFor(path) : null;
    let compaction = { compacted: false };
    let model = '';
    let tokens = {};
    let streamed = false;
    let settle = null;
    let again = null;
    let keep = null;
    const purpose = purposeOf(req.headers);
    const started = Date.now();
    if (format) {
      let body;
      try {
        body = JSON.parse(payload);
      } catch {
        return sendError(res, 400, 'invalid_json', 'Request body must be a JSON object.');
      }
      model = typeof body?.model === 'string' ? body.model : '';
      streamed = body?.stream === true;
      if (body && typeof body === 'object' && !untouched(model)) {
        const original = body;
        const session = req.headers['x-session-id'];
        const shrinks = config.compactionEnabled && !config.bypassProviders.includes(provider);
        const has = config.readPictures && attachments.available ? attachments.count(body, format) : { pictures: 0, files: 0 };
        const asText = async lacks => {
          const swapped = await attachments.asText(body, format, lacks);
          body = swapped.body;
          tokens.read = (tokens.read ?? 0) + swapped.count;
        };
        const asItCame = async () => {
          if (has.pictures || has.files) {
            const sight = limits.sight(provider, model);
            const lacks = { pictures: Boolean(has.pictures) && sight.pictures === false, files: Boolean(has.files) && sight.files === false };
            if (lacks.pictures || lacks.files) await asText(lacks);
            const left = { pictures: lacks.pictures ? 0 : has.pictures, files: lacks.files ? 0 : has.files };
            // A model nobody knows gets the picture. If it refuses, the same request goes out once more with text.
            if (left.pictures || left.files) settle = (status, text) => {
              const refused = refusedMedia(status, reasonFrom(text) || text.slice(0, 2000), left);
              if (!refused) return false;
              again = async () => { await asText(refused); await prepare(); return refused; };
              return true;
            };
          }
          const outgoing = await prepare();
          if (!marks || !compaction.compacted) return outgoing;
          const media = settle;
          settle = (status, text) => {
            if (media?.(status, text)) return true;
            if (status !== 400) return false;
            // Nobody says what models without such marks do with them, so the same request goes out once more without.
            again = async () => { marks = false; await prepare(); return { marks: true }; };
            return true;
          };
          return outgoing;
        };
        let marks = path.endsWith('/responses') && (target.hostname === 'api.openai.com' || upstream === config.openaiBaseUrl) && limits.takesMarks(provider, model);
        const prepare = async () => {
          const plan = limits.plan(provider, model);
          // A start point set by hand is taken at its word.
          if (plan.why !== 'chosen') plan.price = priceOf(provider, model, plan);
          void limits.look(provider, model, new URL(target.href.replace(/(chat\/completions|responses|messages)(\?.*)?$/, 'models')), req.headers);
          try {
            if (shrinks) compaction = await compactor.apply(body, format, provider, plan, new Promise(resolve => { res.once('close', resolve); }));
          } catch (error) {
            // Compaction is an optimisation; it must never cost the user a request.
            logger.warn(`[gateway] compaction error, sending full history: ${error.message}`);
          }
          const before = compaction.before ?? estimateTokens(body);
          tokens = { ...(tokens.read ? { read: tokens.read } : {}), before, after: compaction.after ?? before, compacted: compaction.compacted, shrinking: compaction.shrinking, early: compaction.early };
          try {
            tokens.parts = whatFills(compaction.body ?? body, format, plan.keep);
          } catch { /* an unusual body; only the preview goes without */ }
          if (compaction.start) tokens.start = compaction.start;
          if (plan.window) tokens.window = plan.window;
          if (compaction.waited) tokens.waited = compaction.waited;
          const whole = normalizeParams(compaction.body ?? body, path, upstream);
          const outgoing = marks && compaction.compacted ? markShrunk(whole) : whole;
          payload = outgoing === original ? received : Buffer.from(JSON.stringify(outgoing));
          if (purpose === 'chat') keep = () => sides.keep({ session, provider, model, items: original[format.itemsKey], sent: outgoing, compacted: compaction.compacted, start: compaction.start });
          return outgoing;
        };
        const received = payload;
        // In the form of the chat's own last request the provider finds it in its cache.
        const asTheChat = ({ body: like, ...known }) => {
          const outgoing = normalizeParams(like, path, upstream);
          payload = Buffer.from(JSON.stringify(outgoing));
          tokens = { before: estimateTokens(original), ...known };
          compaction = tokens;
          // Should the provider not take it like that, it goes out as ZCode wrote it.
          settle = status => { if (![400, 404, 413, 422].includes(status)) return false; again = async () => { compaction = { compacted: false }; await asItCame(); return null; }; return true; };
          return outgoing;
        };
        const alike = shrinks && isMemoryOfChat(req.headers) ? likeTheChat({ session, provider, model, body, format }) : null;
        const outgoing = alike ? asTheChat(alike) : await asItCame();
        if (res.destroyed) {
          metrics.request({ provider, model, ...by, purpose, status: 0, ms: Date.now() - started, ...tokens, error: 'cancelled' });
          return logger.info(`[gateway] ${provider} ${path} model=${model} client_closed while shrinking elapsed_ms=${Date.now() - started}`);
        }
        try {
          const call = await forcedToolCall(outgoing, path, config, fetchImpl);
          if (call) {
            stats.toolcalls += 1;
            metrics.request({ provider, model, ...by, status: 200, ms: Date.now() - started, toolcall: true });
            logger.info(`[gateway] ${provider} ${path} model=${model} status=200 toolcall=scaledown`);
            return body.stream ? streamToolCall(res, call, body.stream_options?.include_usage === true) : sendJson(res, 200, call);
          }
        } catch (error) {
          if (!(error instanceof ScaleDownError)) throw error;
          logger.warn(`[gateway] ScaleDown toolcall failed (${error.status || 'network'}); using ${provider} instead.`);
        }
      }
    }

    stats.requests += 1;
    if (format) {
      working.set(provider, (working.get(provider) ?? 0) + 1);
      res.once('close', () => working.set(provider, working.get(provider) - 1));
    }
    const wait = () => (format && billing(upstream) === 'own' ? keepWaiting(res, streamed, Math.max(0, config.quietMs - (Date.now() - started))) : null);
    let tap = format ? usageTap() : null;
    let waiting = wait();
    try {
      let status = await forward(req, res, target, payload, config, tap, waiting, settle);
      if (status === null) {
        const refused = await again();
        [tap, waiting] = [usageTap(), wait()];
        status = await forward(req, res, target, payload, config, tap, waiting);
        // Only remembered once it is clear that this was the problem.
        if (refused && status < 400) {
          limits.refused(provider, model, refused);
          logger.info(`[gateway] ${provider} model=${model} ${refused.marks ? 'takes no marks for its cache; it goes without them' : `cannot take ${refused.pictures ? 'pictures' : 'files'}; it gets their text instead`}`);
        }
      }
      if (format) {
        const reason = status >= 400 ? reasonFrom(tap.text()) : '';
        const problem = classify(status, reason);
        if (problem) alerts.raise(provider, problem, reason);
        else if (status < 300) alerts.clear(provider);
        if (status < 300) keep?.();
        const usage = tap.usage();
        metrics.request({ provider, model, ...by, purpose, status, ms: Date.now() - started, ...tokens, usage, reason });
        limits.learn({ provider, model, status, ms: Date.now() - started - (tokens.waited ?? 0), after: tokens.after, usage, reason });
      }
      const size = compaction.before ? ` tokens~${compaction.before}${compaction.compacted ? `->${compaction.after}` : ''}${compaction.waited ? ` waited_ms=${compaction.waited}` : ''}${compaction.early ? ' shrinks_later' : ''}` : '';
      logger.info(`[gateway] ${provider} ${path} model=${model}${purpose && purpose !== 'chat' ? ` for=${purpose}` : ''}${pickedBy === null ? '' : ' by=auto'} status=${status}${size}${waiting?.opened ? ' kept_waiting' : ''} elapsed_ms=${Date.now() - started}`);
    } catch (error) {
      if (format) {
        const outcome = { provider, model, ...by, purpose, status: res.headersSent && !waiting?.opened ? res.statusCode : 0, ms: Date.now() - started, ...tokens, error: res.destroyed ? 'cancelled' : 'unreachable' };
        metrics.request(outcome);
        limits.learn({ ...outcome, ms: outcome.ms - (tokens.waited ?? 0) });
      }
      if (res.destroyed) return logger.info(`[gateway] ${provider} ${path} model=${model} client_closed elapsed_ms=${Date.now() - started}`);
      logger.error(`[gateway] ${provider} ${path} model=${model} upstream_failure=${error.code || error.message}`);
      waiting?.stop();
      if (res.headersSent) res.destroy();
      else sendError(res, 502, 'upstream_failure', `The gateway could not reach ${provider} at ${target.host} (${error.code || error.message}).`);
    }
  }

  const server = http.createServer((req, res) => {
    if (leaving) res.setHeader('connection', 'close');
    const isModelCall = /^\/(r|v1)\//.test(req.url);
    if (isModelCall) {
      active += 1;
      res.setMaxListeners(30); // several parts of the gateway wait for the same reply to end
      res.once('close', () => { active -= 1; });
    }
    handle(req, res).catch(error => {
      logger.error(`[gateway] request_failure=${error.name}: ${error.message}`);
      if (res.headersSent) res.destroy();
      else sendError(res, 500, 'gateway_failure', 'The local gateway could not process this request.');
    });
  });
  server.requestTimeout = 0;
  server.compactor = compactor;
  server.metrics = metrics;
  server.auto = auto;
  server.autoModels = autoModels;
  server.handover = handover;
  server.on('listening', () => { sync?.start(); if (syncProviders) void connections?.refreshTools(); });
  server.on('close', () => sync?.stop());
  return server;
}

// Writes to the console and to data/gateway.log, keeping one older file.
function fileLogger(path) {
  try { if (statSync(path).size > 5000000) renameSync(path, `${path}.old`); } catch { /* no log yet */ }
  const write = level => line => {
    console[level](line);
    try { appendFileSync(path, `${new Date().toISOString()} ${line}\n`); } catch { /* logging must never stop a request */ }
  };
  return { info: write('info'), warn: write('warn'), error: write('error') };
}

// The app sends the key for saved chats through standard input, so it never shows up in the
// process list, the environment or a log.
async function readChatKey() {
  if (process.env.GATEWAY_KEY_STDIN !== '1') return null;
  const line = await new Promise(resolve => {
    let text = '';
    const finish = () => { clearTimeout(timer); process.stdin.destroy(); resolve(text); };
    const timer = setTimeout(finish, 3000);
    process.stdin.setEncoding('utf8').on('data', chunk => { text += chunk; if (text.includes('\n')) finish(); }).on('end', finish).on('error', finish);
  });
  const key = Buffer.from(line.trim(), 'base64');
  return key.length === 32 ? key : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const data = process.env.GATEWAY_DATA_DIR || fileURLToPath(new URL('./data', import.meta.url));
  mkdirSync(data, { recursive: true });
  const logger = fileLogger(`${data}/gateway.log`);
  process.on('uncaughtExceptionMonitor', error => logger.error(`[gateway] crashed: ${error.stack}`));
  if (prepareFirstStart({ path: `${data}/settings.json`, traces: [`${data}/metrics.json`, ROUTES_PATH], holdPath: HOLD_PATH })) logger.info('[gateway] first start; nothing is routed until an app is connected');
  const server = createGatewayServer(config, undefined, logger, undefined, { metricsPath: `${data}/metrics.json`, settingsPath: `${data}/settings.json`, envPath: process.env.GATEWAY_ENV_PATH, chatsPath: `${data}/chats`, chatKey: await readChatKey(),
    alertsPath: `${data}/alerts.json`, logosPath: `${data}/logos`,
    limitsPath: `${data}/limits.json`, connectionsPath: `${data}/connections.json`, autoPath: `${data}/auto.json`, reader: createReader({ logger }),
    // Test copies use the bundled prices and stay offline.
    pricesPath: LIVE ? `${data}/prices.json` : null,
    // Only the real gateway may edit ZCode's providers; test copies run on other ports.
    syncProviders: LIVE || process.env.GATEWAY_SYNC === '1' });
  server.on('left', () => process.exit());
  let attempts = 0;
  server.on('error', error => {
    // The previous gateway may need a moment to let go of the port.
    if (error.code === 'EADDRINUSE' && (attempts += 1) < 15) return void setTimeout(() => server.listen(config.port, '127.0.0.1'), 200);
    logger.error(`[gateway] listen_failure=${error.code || error.name}`);
    return process.exit(1);
  });
  server.on('listening', () => {
    // Lets the app find this process even when it is too stuck to answer.
    try { writeFileSync(`${data}/gateway.pid`, String(process.pid)); } catch { /* only a convenience */ }
    logger.info(`[gateway] ${VERSION} listening on http://127.0.0.1:${config.port} trigger=${config.triggerTokens} rate=${config.compressRate} ScaleDown key configured=${Boolean(config.scaledownApiKey)}`);
  });
  server.listen(config.port, '127.0.0.1');
}
