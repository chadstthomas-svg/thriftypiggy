import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// Talks to DocumentReader.exe, which turns documents and pictures into text on this PC. It starts when
// there is something to read and ends itself after a while, so it is not in the way of an update.

const PLACES = ['./app/DocumentReader.exe', `./dist/${process.arch}/DocumentReader.exe`, './dist-debug/DocumentReader.exe'].map(place => fileURLToPath(new URL(place, import.meta.url)));
const IDLE_MS = 20000;
const GRACE_MS = 15000;
const MAX_KEPT_CHARS = 20000000;

/** A problem to tell the user about in these words. */
export class ReadError extends Error {}

export function createReader({ exe = process.env.DOCUMENT_READER_PATH || PLACES.find(existsSync), logger = console, idleMs = IDLE_MS } = {}) {
  const waiting = new Map(); // id -> { resolve, reject, timer }
  const kept = new Map(); // what was read before: hash -> answer. The same picture then always gives the same text.
  let keptChars = 0;
  let child = null;
  let idle = null;
  let last = 0;

  function end(reason) {
    const process = child;
    child = null;
    clearTimeout(idle);
    process?.kill();
    for (const [id, { reject, timer }] of waiting) { clearTimeout(timer); waiting.delete(id); reject(new ReadError(reason)); }
  }

  function start() {
    const process = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child = process;
    const gone = () => { if (child === process) end('This file could not be read.'); };
    process.once('error', error => { logger.warn(`[gateway] the document reader did not start: ${error.code ?? error.message}`); gone(); });
    process.once('exit', gone);
    process.stdin.on('error', gone);
    createInterface({ input: process.stdout }).on('line', line => {
      let answer;
      try { answer = JSON.parse(line); } catch { return; }
      const asked = waiting.get(answer.id);
      if (!asked) return;
      waiting.delete(answer.id);
      clearTimeout(asked.timer);
      if (answer.error) asked.reject(new ReadError(answer.error)); else asked.resolve(answer);
      if (!waiting.size) { idle = setTimeout(() => { if (!waiting.size) end(''); }, idleMs); idle.unref(); }
    });
    // Neither the reader nor a half-read file keeps the gateway from closing.
    process.unref();
    for (const pipe of [process.stdin, process.stdout]) pipe.unref?.();
  }

  // One file at a time: the reader works through its input in order.
  let queue = Promise.resolve();
  function ask(request, seconds) {
    const work = queue.then(() => new Promise((resolve, reject) => {
      if (!child) start();
      clearTimeout(idle);
      const id = String(last += 1);
      waiting.set(id, { resolve, reject, timer: setTimeout(() => end('Reading this file took too long.'), seconds * 1000 + GRACE_MS) });
      child.stdin.write(`${JSON.stringify({ id, seconds, ...request })}\n`);
    }));
    queue = work.catch(() => {});
    return work;
  }

  return {
    available: Boolean(exe),

    /** Pages of a file on this PC, or of `data`: { kind, unit, total, pages: [{ number, text, scanned, name }] }. */
    async read({ path, data, name, from = 1, to = 1000000, seconds = 60 }) {
      if (!exe) throw new ReadError('The document reader is missing. Install the app again.');
      if (path) return ask({ path, from, to }, seconds);
      const key = createHash('sha256').update(data).update(`|${name}|${from}|${to}`).digest('hex');
      if (kept.has(key)) return kept.get(key);
      const answer = await ask({ data: Buffer.isBuffer(data) ? data.toString('base64') : data, name, from, to }, seconds);
      const size = answer.pages.reduce((sum, page) => sum + page.text.length, 1000);
      kept.set(key, answer);
      keptChars += size;
      answer.size = size;
      for (const [old, { size: freed }] of kept) { if (keptChars <= MAX_KEPT_CHARS || old === key) break; kept.delete(old); keptChars -= freed; }
      return answer;
    },

    stop: () => end('')
  };
}
