import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { reasonFrom } from './alerts.mjs';
import { mediaOf } from './attachments.mjs';
import { kindOf, partsOfId, readFailure, SHORT_WAIT, turnOf } from './auto.mjs';
import { estimateTokens } from './compactor.mjs';
import { purposeOf } from './side-requests.mjs';
import { asStream, createAnswer, createReader, forOpenai, fromChat, toChat } from './translate.mjs';

// Carries a request to Auto to the model that auto.mjs picks, and to the next one when that fails. It asks through the gateway's
// own address for each provider, so shrinking, pictures, costs and notices work there as for any other request.
//
// Nothing of an answer is passed on while a model is only thinking. So as long as nobody has seen a word of it, another model
// can take over without the app noticing.

/** ZCode's address for Auto is this gateway with this name. */
export const AUTO = 'thriftypiggy';
/** Tells the gateway that a request comes from Auto, and why its model was picked. Taken off before anything leaves this PC. */
export const MARK = 'x-thriftypiggy-auto';
const MINUTE = 60000;
/** A provider shows some sign of life within this time, and a machine of one's own in twice the time it takes to read. */
const FIRST_SIGN = 90000;
/** Models may think for long without a word. ZCode itself gives up after five minutes. */
const SILENCE = 4.5 * MINUTE;
/** From here on the app gets a sign of life now and then. */
const OPEN_AFTER = 20000;
const SIGN_EVERY = 15000;
const NOT_PASSED_ON = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'expect', 'authorization', 'x-api-key', 'accept-encoding', MARK]);
/** Kinds of events with which something of an answer can be seen. */
const SHOWS = new Set(['response.output_text.delta', 'response.function_call_arguments.delta', 'response.function_call_arguments.done', 'response.custom_tool_call_input.delta', 'response.refusal.delta']);
const ENDS = new Set(['response.completed', 'response.incomplete']);

const digest = text => createHash('sha256').update(String(text ?? '')).digest();
const same = (one, other) => timingSafeEqual(digest(one), digest(other));
const sleep = (ms, signal) => new Promise(resolve => { const timer = setTimeout(resolve, ms); signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });

/** When MiniMax's plan is back, asked of MiniMax itself: the end of its five hours or of its week, whichever is used up. */
export async function askMinimax(key, fetchImpl) {
  try {
    const response = await fetchImpl('https://api.minimax.io/backend/account/token_plan/remains_percent', { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000), redirect: 'error' });
    const plan = (await response.json()).model_remains?.find(one => one.model_name === 'general');
    const ends = [plan?.current_interval_status === 2 && plan.end_time, plan?.current_weekly_status === 2 && plan.weekly_end_time].filter(at => at > Date.now());
    return ends.length ? Math.max(...ends) : null;
  } catch { return null; }
}

/** An answer to the app that is opened as late as possible. */
function createOutlet(res, stream) {
  let timer = null;
  const open = () => { if (!res.headersSent) res.writeHead(200, { 'content-type': stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-cache' }); };
  const sign = () => { if (res.destroyed) return; open(); res.write(': still working\n\n'); timer = setTimeout(sign, SIGN_EVERY); };
  if (stream) timer = setTimeout(sign, OPEN_AFTER);
  const stop = () => clearTimeout(timer);
  res.once('close', stop);
  return {
    write(data) { stop(); open(); if (!res.destroyed) res.write(data); },
    end(data) { stop(); open(); res.end(data); },
    /** A problem the app should show. Once the answer is open, it can only be told in the answer. */
    problem(status, message, code) {
      stop();
      if (res.headersSent) return void res.end(asStream(createAnswer({ model: 'auto' }).fail(message, code)));
      const body = Buffer.from(JSON.stringify({ error: { type: 'gateway_error', code, message } }));
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' }).end(body);
    },
    /** Something was shown already, so the app has to ask again. */
    broken() { stop(); res.destroy(); },
    stop
  };
}

/**
 * `auto` picks (auto.mjs), `providers()` gives id -> { apiType, key, headers, models: { model: { levels, most } } }, `secret` marks
 * requests as Auto's own, `password()` is what the app has to send, and `readSeconds(id, size)` how long a machine reads.
 */
export function createAutoRoute({ auto, providers, secret, password, readSeconds = () => 0, fetchImpl = globalThis.fetch, onAnswer = () => {}, logger = console, times = {} }) {
  const { firstSign = FIRST_SIGN, silence = SILENCE } = times;

  /** Asks one model. Gives { done } or { failure, shown, status, text }. */
  function attempt({ id, why, body, req, port, outlet, signal, size }) {
    const { provider, model } = partsOfId(id);
    const { apiType, key, headers: own = {}, models } = providers()[provider];
    const native = apiType === 'openai-responses';
    const sent = Buffer.from(JSON.stringify(native ? forOpenai(body, model) : toChat(body, { model, from: id, ...models[model] })));
    const headers = { ...Object.fromEntries(Object.entries(req.headers).filter(([name]) => !NOT_PASSED_ON.has(name))), ...own, ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json', 'content-length': sent.length, [MARK]: `${secret} ${encodeURIComponent(why)}` };

    return new Promise(resolve => {
      let over = false;
      let timer = null;
      const finish = result => { if (over) return; over = true; clearTimeout(timer); signal.removeEventListener('abort', stop); resolve(result); };
      const down = (reason, shown = false) => { finish({ failure: { kind: 'down', until: null }, shown, text: reason }); asked.destroy(); };
      const stop = () => { finish({ cancelled: true }); asked.destroy(); };
      const watch = ms => { clearTimeout(timer); timer = setTimeout(() => down('no sign of life', answer.shown), ms); };
      const answer = { shown: false };

      const asked = http.request({ host: '127.0.0.1', port, path: `/r/${encodeURIComponent(provider)}/${native ? 'responses' : 'chat/completions'}`, method: 'POST', headers, agent: false }, response => {
        watch(silence);
        const fail = (status, text) => {
          let code = '';
          try { code = JSON.parse(text).error?.code ?? ''; } catch { /* not JSON */ }
          const reason = [reasonFrom(text), typeof code === 'string' ? code : ''].filter(Boolean).join(' ');
          finish({ failure: readFailure({ status, reason, headers: response.headers }), shown: answer.shown, status, text });
          asked.destroy();
        };
        if (response.statusCode >= 400 || !body.stream) {
          const chunks = [];
          response.on('data', chunk => { watch(silence); chunks.push(chunk); }).on('error', error => down(error.message)).on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (response.statusCode >= 400) return fail(response.statusCode, text);
            let data;
            try { data = JSON.parse(text); } catch { return down('an answer that is not JSON'); }
            if (data.error || (!native && !data.choices?.length)) return fail(502, text);
            outlet.end(JSON.stringify(native ? data : fromChat(data, { model: 'auto', from: id })));
            return finish({ done: true });
          });
          return;
        }

        const reader = createReader();
        const writer = native ? null : createAnswer({ model: 'auto', from: id });
        let held = []; // what came before anything could be seen
        let ended = false;
        const pass = data => {
          if (!answer.shown) return void held.push(data);
          for (const early of held) outlet.write(early);
          held = [];
          outlet.write(data);
        };
        /** Takes one event of the provider. True when it was a failure. */
        const take = data => {
          if (data === null) { ended ||= !native; return false; }
          const problem = data.type === 'response.failed' ? data.response?.error : data.type === 'error' || data.error ? data.error ?? data : null;
          if (problem) { fail(Number(problem.http_code) || (/rate_limit|quota|exhausted|limit/i.test(problem.code ?? problem.type ?? '') ? 429 : 503), JSON.stringify({ error: problem })); return true; }
          if (native) {
            if (SHOWS.has(data.type)) answer.shown = true;
            if (ENDS.has(data.type)) { ended = true; answer.shown = true; }
            return false;
          }
          const events = writer.push(data);
          answer.shown = writer.shown;
          if (writer.finished) ended = true;
          if (events.length) pass(asStream(events));
          return false;
        };
        response.on('data', chunk => {
          if (over) return;
          watch(silence);
          for (const data of reader.push(chunk)) if (take(data)) return;
          // An answer that is in the right form already is passed on byte by byte.
          if (native) pass(chunk);
        });
        response.on('error', error => down(error.message, answer.shown));
        response.on('end', () => {
          if (over) return;
          for (const data of reader.end()) if (take(data)) return;
          if (!ended) return void down('the answer broke off', answer.shown);
          answer.shown = true;
          if (writer) pass(asStream(writer.end())); else pass('');
          outlet.end();
          finish({ done: true });
        });
      });
      asked.on('error', error => down(error.code ?? error.message, answer.shown));
      signal.addEventListener('abort', stop, { once: true });
      watch(firstSign + readSeconds(id, size) * 2000);
      asked.end(sent);
    });
  }

  return {
    /** The reason a request was given by Auto, or null for any other request. Takes the mark off. */
    readMark(headers) {
      const mark = headers[MARK];
      delete headers[MARK];
      if (typeof mark !== 'string') return null;
      const [given, why = ''] = mark.split(' ');
      return same(given, secret) ? decodeURIComponent(why) : null;
    },

    /** Answers a request to Auto. `payload` is its body. */
    async handle(req, res, path, payload) {
      const outlet = createOutlet(res, false);
      const wanted = password();
      const given = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? req.headers['x-api-key'];
      // Auto spends the user's own keys, so not every program on this PC may use it, and no website.
      if (!wanted || !given || !same(given, wanted) || req.headers.origin) return outlet.problem(401, 'Auto needs the password that ThriftyPiggy put into ZCode. Switch Auto off and on again in the app.', 'auto_password');
      if (req.method === 'GET' && path === '/models') return outlet.end(JSON.stringify({ object: 'list', data: [{ id: 'auto', object: 'model', owned_by: 'thriftypiggy' }] }));
      if (req.method !== 'POST' || path !== '/responses') return outlet.problem(404, 'Auto answers the Responses API only.', 'auto_path');
      let body;
      try { body = JSON.parse(payload); } catch { return outlet.problem(400, 'Request body must be a JSON object.', 'invalid_json'); }
      if (!body || typeof body !== 'object' || body.previous_response_id) return outlet.problem(400, 'Auto needs the whole chat in every request.', 'auto_whole_chat');
      outlet.stop();
      return answer(req, res, body);
    }
  };

  async function answer(req, res, body) {
    const outlet = createOutlet(res, body.stream === true);
    const gone = new AbortController();
    res.once('close', () => { if (!res.writableFinished) gone.abort(); });
    const items = Array.isArray(body.input) ? body.input : [{ role: 'user', content: String(body.input ?? '') }];
    const purpose = purposeOf(req.headers) ?? 'chat';
    const hasPicture = part => Boolean(mediaOf(part)?.picture);
    const request = {
      kind: kindOf({ purpose, items, tools: body.tools }), turn: turnOf(items), size: estimateTokens(body),
      // A helper shares nothing with the chat it works for. Other apps name no chat, so its first message stands for it.
      session: `${purpose === 'helper' ? 'helper ' : ''}${req.headers['x-session-id'] ?? digest(JSON.stringify(items.find(item => item.role === 'user') ?? '')).toString('hex')}`,
      pictures: items.some(item => [item.content, item.output].some(list => Array.isArray(list) && list.some(hasPicture)))
    };
    const skip = new Map();
    const waited = new Set();
    let refused = null;

    for (;;) {
      const { id, why, out } = auto.pick({ ...request, skip });
      if (!id) {
        if (refused) return outlet.problem(refused.status, reasonFrom(refused.text) || 'The request was refused.', 'auto_refused');
        // Not a status that ZCode would try again by itself.
        const list = out.map(({ name, reason }) => `${name} ${reason}`).join('; ');
        return outlet.problem(402, `Auto has nobody left to ask: ${list || 'no model is switched on for it'}.`, 'auto_nobody_left');
      }
      const started = Date.now();
      const result = await attempt({ id, why, body, req, port: req.socket.localPort, outlet, signal: gone.signal, size: request.size });
      if (result.cancelled) return outlet.stop();
      if (result.done) {
        auto.answered({ ...request, id });
        onAnswer({ id, kind: request.kind, ms: Date.now() - started });
        return undefined;
      }

      const { failure, status, text } = result;
      const { provider } = partsOfId(id);
      logger.info(`[gateway] auto: ${id} failed (${failure.kind}${status ? ` ${status}` : ''})${result.shown ? ' in the middle of its answer' : ''}`);
      const wait = failure.kind === 'busy' && failure.until ? failure.until - Date.now() : Infinity;
      if (!result.shown && wait <= SHORT_WAIT && !waited.has(id)) {
        waited.add(id);
        await sleep(Math.max(0, wait), gone.signal);
        if (gone.signal.aborted) return outlet.stop();
        continue;
      }
      if (failure.kind === 'request') {
        // Perhaps only this model cannot take it. If another one says the same, it is the request.
        if (refused) return outlet.problem(status, reasonFrom(text) || 'The request was refused.', 'auto_refused');
        refused = { status, text };
      } else {
        const { key, host } = providers()[provider];
        const until = failure.until ?? (failure.kind === 'quota' && host === 'api.minimax.io' ? await askMinimax(key, fetchImpl) : null);
        auto.failed(id, { ...failure, until });
      }
      if (result.shown) return outlet.broken();
      skip.set(id, failure.kind === 'request' ? 'refused the request' : '');
    }
  }
}
