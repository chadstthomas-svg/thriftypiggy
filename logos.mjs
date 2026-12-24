import { mkdirSync, openSync, readFileSync, readSync, closeSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

// Shows the provider logos that ZCode itself uses. They are read from the ZCode installed on
// this PC and kept in data/logos, so none of them are part of this project.

const DEFAULT_ASAR = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'ZCode', 'resources', 'app.asar');
const EXTENSION = { 'image/png': 'png', 'image/svg+xml': 'svg', 'image/webp': 'webp' };
const TYPE = { png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp' };

// First match wins, so the provider's address decides before model names do.
const HINTS = [
  ['openrouter', /openrouter/], ['alibaba-model-studio', /dashscope|aliyun|alibaba|bailian/], ['siliconflow', /siliconflow/], ['volcengine', /volces|volcengine|doubao/],
  ['tencent-cloud', /tencent|hunyuan/], ['minimax', /minimax/], ['deepseek', /deepseek/], ['moonshot-kimi', /moonshot|kimi/], ['anthropic', /anthropic\.com|claude/],
  ['google', /googleapis|gemini/], ['xai', /\bx\.ai|grok/], ['stepfun', /stepfun/], ['xiaomi-mimo', /xiaomi|mimo/], ['openai', /openai\.com|\bgpt-/], ['opencode', /opencode/], ['alibaba-model-studio', /qwen/]
];

export function logoKey({ templateId, id, name, baseUrl, models }, available) {
  if (available.has(templateId)) return templateId;
  if (available.has(id)) return id;
  for (const text of [baseUrl, name, (models ?? []).join(' ')]) {
    const hit = HINTS.find(([key, pattern]) => available.has(key) && pattern.test(String(text ?? '').toLowerCase()));
    if (hit) return hit[0];
  }
  return null;
}

// An .asar file is a JSON index followed by the files themselves.
function openAsar(path) {
  const file = openSync(path, 'r');
  const at = (length, position) => { const buffer = Buffer.alloc(length); readSync(file, buffer, 0, length, position); return buffer; };
  const sizes = at(16, 0);
  const start = 8 + sizes.readUInt32LE(4);
  const index = JSON.parse(at(sizes.readUInt32LE(12), 16).toString('utf8'));
  const assets = index.files.out?.files.renderer?.files.assets?.files ?? {};
  return { assets, read: name => at(assets[name].size, start + Number(assets[name].offset)), close: () => closeSync(file) };
}

// The interface code holds a table like {openai:{light:Zon},openrouter:{light:rsn,dark:isn}},
// where each name stands for an inline picture or a file next to the code.
export function findLogos(code) {
  const anchor = code.search(/["']?moonshot-kimi["']?:\{light:/);
  if (anchor < 0) return {};
  const picture = value => {
    if (/^[`"']/.test(value)) return value.slice(1, -1);
    const name = value.replace(/\$/g, '\\$');
    const found = new RegExp(`(?:[,;\\s])${name}=(?:(?:""|\`\`|'')\\+new URL\\()?([\`"'])((?:(?!\\1).)*)\\1`).exec(code);
    return found?.[2] ?? null;
  };
  const table = code.slice(Math.max(0, anchor - 4000), anchor + 200000);
  const offset = Math.min(anchor, 4000);
  const entry = /(?:["']([\w-]+)["']|([\w-]+)):\{light:(`[^`]*`|"[^"]*"|[\w$]+)(?:,dark:(`[^`]*`|"[^"]*"|[\w$]+))?\}/y;
  // Walk outwards from the entry we know: back to the opening brace, then forward one by one.
  let position = table.lastIndexOf('={', offset) + 2;
  const logos = {};
  for (;;) {
    entry.lastIndex = position;
    const match = entry.exec(table);
    if (!match) break;
    logos[match[1] ?? match[2]] = picture(match[3]);
    if (match[4]) logos[`${match[1] ?? match[2]}-dark`] = picture(match[4]);
    position = entry.lastIndex + 1;
  }
  return logos;
}

function extract(asarPath, dir, stamp) {
  const asar = openAsar(asarPath);
  const index = {};
  try {
    const code = Object.keys(asar.assets).filter(name => name.endsWith('.js') && !asar.assets[name].unpacked).sort((a, b) => asar.assets[b].size - asar.assets[a].size);
    let logos = {};
    for (const name of code.slice(0, 12)) {
      logos = findLogos(asar.read(name).toString('utf8'));
      if (Object.keys(logos).length) break;
    }
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const [key, source] of Object.entries(logos)) {
      if (!source || !/^[\w-]+$/.test(key)) continue;
      let body;
      let extension;
      const inline = /^data:([\w/+-]+)(;base64)?,(.*)$/s.exec(source);
      if (inline) {
        extension = EXTENSION[inline[1]];
        body = inline[2] ? Buffer.from(inline[3], 'base64') : Buffer.from(decodeURIComponent(inline[3]));
      } else if (asar.assets[source]) {
        extension = source.split('.').pop();
        body = asar.read(source);
      }
      if (!body || !TYPE[extension] || body.length > 500000) continue;
      index[key] = `${key}.${extension}`;
      writeFileSync(join(dir, index[key]), body);
    }
  } finally {
    asar.close();
  }
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ stamp, files: index }));
  return index;
}

export function createLogos({ dir, asarPath = process.env.THRIFTYPIGGY_ZCODE_ASAR || DEFAULT_ASAR, logger = console }) {
  let files = {};
  let checked = 0;
  let working = false;

  // Looks again now and then, because ZCode updates bring new logos. The reading takes a
  // moment, so it happens on a separate thread and never holds up a reply.
  function refresh() {
    if (working || Date.now() - checked < 600000) return;
    checked = Date.now();
    let stamp;
    try { const info = statSync(asarPath); stamp = `${info.size}-${info.mtimeMs}`; } catch { return; }
    try {
      const saved = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
      files = saved.files;
      if (saved.stamp === stamp) return;
    } catch { /* first time */ }
    working = true;
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { logos: { asarPath, dir, stamp } } });
    worker.on('message', found => { files = found; });
    worker.on('error', error => logger.warn(`[gateway] ZCode's logos could not be read: ${error.message}`));
    worker.on('exit', () => { working = false; });
    worker.unref();
  }

  return {
    refresh,
    keyFor(provider) {
      refresh();
      const key = logoKey(provider, new Set(Object.keys(files)));
      return key && { key, dark: Object.hasOwn(files, `${key}-dark`) };
    },
    read(key) {
      if (!Object.hasOwn(files, key)) return null;
      try { return { type: TYPE[files[key].split('.').pop()], body: readFileSync(join(dir, files[key])) }; } catch { return null; }
    }
  };
}

if (!isMainThread && workerData?.logos) parentPort.postMessage(extract(workerData.logos.asarPath, workerData.logos.dir, workerData.logos.stamp));
