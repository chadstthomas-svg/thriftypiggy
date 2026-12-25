// Makes the project image, the film and the pictures of the app for README.md and the web page.
//   node tools/media/make.mjs             everything (about a minute, needs Windows and `npm run test:app` once before)
//   node tools/media/make.mjs image       only the image
//   node tools/media/make.mjs film        image and film, with the app pictures of the last run
//   node tools/media/make.mjs film 3 14   single moments of the film as pictures, to look at while changing it
// The player in README.md shows an upload, because GitHub plays no film from the project itself. After a change:
// gh issue comment 1 --attach ui/site/public/thriftypiggy.mp4, then put the new address into README.md.
// Everything shown is made up: the app runs on the data of its own tests.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, sleep } from './browser.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url))), shots = join(tmpdir(), 'thriftypiggy-shots'), site = join(root, 'ui', 'site', 'public');
const [what = 'all', ...moments] = process.argv.slice(2);
const FPS = 30, PAGES = 4;
mkdirSync(shots, { recursive: true });

async function photographApp(browser) {
  const { startApp } = await import('../../app/harness.mjs');
  const home = mkdtempSync(join(tmpdir(), 'thriftypiggy-app-'));
  const put = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
  put(join(home, '.claude', 'settings.json'), '{\n  "model": "opus"\n}\n');
  put(join(home, '.codex', 'config.toml'), 'model = "gpt-6-luna"\n\n[model_providers.work]\nname = "Work"\nbase_url = "https://llm.example.com/v1"\nenv_key = "WORK"\n');
  put(join(home, '.config', 'opencode', 'opencode.json'), '{\n  "provider": { "work": { "options": { "baseURL": "https://llm.example.com/v1", "apiKey": "{env:WORK}" } } }\n}\n');
  const app = await startApp({ port: 8812, hook: 9352, folder: home, env: { CODEX_HOME: join(home, '.codex') } });
  try {
    const page = await browser.page('about:blank', 1440, 810, 2);
    // Logos belong to the providers and apps, so the pictures show letters instead.
    await page.send('Network.enable'); await page.send('Network.setBlockedURLs', { urls: ['*/api/logo/*'] });
    const save = async name => writeFileSync(join(shots, `${name}.jpg`), await page.picture({ format: 'jpeg', quality: 92 }));
    const button = label => `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || b.innerText).trim().startsWith(${JSON.stringify(label)}))`;
    const spot = async label => page.run(`(() => { const r = ${button(label)}.getBoundingClientRect(); return [(r.left + r.width * 0.6) / innerWidth, (r.top + r.height * 0.5) / innerHeight]; })()`);
    const press = async label => { await page.until(`!!${button(label)} && !${button(label)}.disabled`); const at = await spot(label); await page.run(`${button(label)}.click()`); return at; };
    await page.send('Page.navigate', { url: `${app.G}/app/#/overview` }); await page.until("/Share saved/.test(document.body.innerText)"); await sleep(2500); await save('overview');
    writeFileSync(join(root, 'assets', 'app-overview.jpg'), await page.picture({ format: 'jpeg', quality: 88, clip: { x: 0, y: 0, width: 1440, height: 810, scale: 0.5 } }));
    await page.run("location.hash = '#/apps'"); await page.until("/Any other app/.test(document.body.innerText)"); await sleep(1500); await save('apps-before');
    const first = await press('Shrink long chats in Claude Code'); await page.until(`!!${button('With an Anthropic API key')}`); await sleep(900); await save('apps-ask');
    const second = await press('With an Anthropic API key'); await page.until("/waiting for its first request/.test(document.body.innerText)"); await sleep(5500); await save('apps');
    writeFileSync(join(shots, 'spots.json'), JSON.stringify([first, second]));
  } finally { await app.stop(); }
}

const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', jpg: 'image/jpeg' };
const frames = [], wanted = new Map(); const made = {};
const server = http.createServer(async (request, response) => {
  const path = decodeURIComponent(new URL(request.url, 'http://local').pathname);
  if (request.method === 'POST') { const parts = []; for await (const part of request) parts.push(part); made[path.slice(1)] = Buffer.concat(parts); return response.end(); }
  if (path.startsWith('/frame/')) { const i = Number(path.slice(7)); const frame = frames[i] ?? await new Promise(resolve => wanted.set(i, resolve)); frames[i] = null; return response.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }).end(frame); }
  const file = path.startsWith('/shots/') ? join(shots, path.slice(7)) : join(root, path);
  if (!TYPES[file.split('.').pop()] || !(file.startsWith(root + sep) || file.startsWith(shots + sep)) || !existsSync(file)) return response.writeHead(404).end();
  response.writeHead(200, { 'content-type': TYPES[file.split('.').pop()], 'cache-control': 'no-store' }).end(readFileSync(file));
});
server.keepAliveTimeout = 0; // the encoder may be busy for a while between two frames
await new Promise(done => server.listen(0, '127.0.0.1', done));
const at = `http://127.0.0.1:${server.address().port}`, browser = await openBrowser();

try {
  if (what === 'all') await photographApp(browser);
  if (!moments.length) {
    const page = await browser.page(`${at}/tools/media/image.html`, 1280, 640); await page.until('window.ready');
    writeFileSync(join(site, 'social.png'), await page.picture()); console.log('image: ui/site/public/social.png');
  }
  if (what !== 'image') {
    const open = async () => { const page = await browser.page(`${at}/tools/media/film.html`, 1920, 1080); await page.until('window.ready'); await page.run(`[window.SWITCH, window.CHOICE] = ${readFileSync(join(shots, 'spots.json'), 'utf8')}`); return page; };
    if (moments.length) {
      const page = await open();
      for (const moment of moments) { await page.run(`draw(${Number(moment)})`); writeFileSync(join(shots, `film-${moment}.jpg`), await page.picture({ format: 'jpeg', quality: 85 })); }
      console.log(`moments: ${shots}`);
    } else {
      const pages = await Promise.all(Array.from({ length: PAGES }, open)), count = Math.round(await pages[0].run('SECONDS') * FPS);
      const encoder = await browser.page(`${at}/tools/media/art.mjs`); await sleep(300); await encoder.run(readFileSync(join(root, 'tools', 'media', 'encode.js'), 'utf8') + ';true');
      const encoded = encoder.run(`encode(${JSON.stringify({ width: 1920, height: 1080, fps: FPS, count, bitrate: 3_500_000 })})`);
      let next = 0;
      await Promise.all([encoded, ...pages.map(async page => { while (next < count) { const i = next++; await page.run(`draw(${i / FPS})`); const picture = await page.picture({ format: 'jpeg', quality: 95 }); const waits = wanted.get(i); waits ? waits(picture) : frames[i] = picture; } })]);
      writeFileSync(join(site, 'thriftypiggy.mp4'), made.film);
      console.log(`film: ui/site/public/thriftypiggy.mp4, ${(made.film.length / 1e6).toFixed(1)} MB`);
      await pages[0].run('draw(16.9)'); writeFileSync(join(site, 'poster.jpg'), await pages[0].picture({ format: 'jpeg', quality: 86 }));
    }
  }
} finally { await browser.close(); server.closeAllConnections(); server.close(); }
process.exit();
