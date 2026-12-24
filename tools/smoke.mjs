// Starts the gateway the way someone without the Windows app does, in a folder of its own, and looks at it.
//   npm run build:ui && node tools/smoke.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'thriftypiggy-smoke-'));
const url = 'http://127.0.0.1:8791';
const env = { ...process.env, HOME: home, USERPROFILE: home, GATEWAY_PORT: '8791', GATEWAY_DATA_DIR: join(home, 'data'), GATEWAY_ENV_PATH: join(home, '.env'), GATEWAY_ROUTES_PATH: join(home, 'routes.json'), DOCUMENT_READER_PATH: '' };
const child = spawn(process.execPath, ['server.mjs'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: ['ignore', 'ignore', 'inherit'] });
const get = path => fetch(url + path, { headers: { connection: 'close' } });
try {
  let health;
  for (const end = Date.now() + 30000; !health && Date.now() < end;) { health = await get('/healthz').then(reply => reply.json()).catch(() => null); if (!health) await new Promise(resolve => setTimeout(resolve, 200)); }
  assert.equal(health?.status, 'ok');
  const page = await (await get('/')).text();
  assert.match(page, /<title>ThriftyPiggy/);
  const script = /src="([^"]+\.js)"/.exec(page)[1];
  assert.equal((await get(new URL(script, `${url}/app/`).pathname)).status, 200);
  assert.equal((await (await get('/api/overview')).json()).gateway.welcomed, false);
  assert.ok(Array.isArray((await (await get('/api/apps')).json()).apps));
  console.log(`PASS the gateway and its dashboard run on ${process.platform} ${process.arch}, version ${health.version}`);
} finally {
  child.kill();
  await new Promise(resolve => (child.exitCode !== null || child.signalCode ? resolve() : child.once('exit', resolve)));
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
