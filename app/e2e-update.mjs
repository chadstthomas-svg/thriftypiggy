// The Update button: refuses a file that does not match its checksum, then performs a real
// update into a scratch folder. A small server plays GitHub; nothing is downloaded or uploaded.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp } from './harness.mjs';

const folder = mkdtempSync(join(tmpdir(), 'thriftypiggy-app-'));
const name = `ThriftyPiggy-Setup-${process.arch}.exe`;
const setup = fileURLToPath(new URL(`../dist-setup/${name}`, import.meta.url));
const { repository } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const project = repository.replace('github:', '');
const right = `sha256:${createHash('sha256').update(readFileSync(setup)).digest('hex')}`;
let digest = `sha256:${'0'.repeat(64)}`;
const asked = [];
const github = http.createServer((req, res) => {
  asked.push(req.headers);
  const files = `/${project}/releases/download/v9.9.9/`;
  if (req.url === `/repos/${project}/releases/latest`) res.setHeader('content-type', 'application/json').end(JSON.stringify({ tag_name: 'v9.9.9', assets: ['ThriftyPiggy-Setup-other.exe', name].map(name => ({ name, digest, browser_download_url: `http://${req.headers.host}${files}${name}` })) }));
  else if (req.url === files + name) createReadStream(setup).pipe(res);
  else res.writeHead(404).end();
});
await new Promise(resolve => github.listen(0, '127.0.0.1', resolve));
const target = join(folder, 'installed');

const { G, app, tray, main, log, click, text, sleep, until, health, openDashboard, stop } = await startApp({ port: 8794, hook: 9336, folder, env: { THRIFTYPIGGY_TEST_RELEASES: `http://127.0.0.1:${github.address().port}`, THRIFTYPIGGY_INSTALL_DIR: target, GATEWAY_DATA_DIR: join(target, 'data') } });
await openDashboard();
await main.js("location.hash='#/settings'");
const [offered] = await until(async () => /Version 9\.9\.9 is ready/.test(await text(main)));
log('a new version is found without asking', Boolean(offered));
writeFileSync(join(folder, 'settings.png'), await main.pic());

await click(main, 'Install 9.9.9');
const [refused] = await until(async () => /does not match GitHub's checksum/.test(await text(main)), 40000);
log('a file with the wrong checksum is refused', Boolean(refused) && !existsSync(join(target, 'app')));

digest = right;
await click(main, 'Check for updates');
await until(async () => /Version 9\.9\.9 is ready/.test(await text(main)) && !/Downloading/.test(await text(main)));
const before = (await health()).pid;
await click(main, 'Install 9.9.9');
// Setup only ends apps in its own folder during a test, so this one has to make room itself.
for (const end = Date.now() + 120000; !existsSync(join(target, 'app')) && Date.now() < end;) await sleep(20);
app.kill();
const [now] = await until(async () => { const state = await health(); return state.pid !== before && state; }, 30000);
log('the button installs the new version', Boolean(now), `${G} pid ${before} -> ${now?.pid}`);
const report = join(target, 'data', 'update-result.json');
await until(async () => existsSync(report), 5000);
const [told] = await until(async () => !existsSync(report), 15000);
log('asks without an account or anything about this PC', asked.every(headers => !headers.authorization && !headers.cookie && headers['user-agent'] === 'ThriftyPiggy'));
log('the new app reports how it went', Boolean(told), readFileSync(join(target, 'data', 'app.log'), 'utf8').trim().split('\n').pop());

execFileSync('powershell', ['-NoProfile', '-Command', `Get-Process ThriftyPiggy -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '${target}\\*' } | Stop-Process -Force`]);
await stop();
github.close();
console.log(`Pictures: ${folder}`);
process.exit();
