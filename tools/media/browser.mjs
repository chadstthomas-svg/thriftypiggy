// A headless Edge or Chrome, driven without any package.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLACES = [process.env.BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function openBrowser() {
  const program = PLACES.find(path => path && existsSync(path));
  if (!program) throw new Error('No Edge or Chrome found. Set BROWSER to its path.');
  const folder = mkdtempSync(join(tmpdir(), 'thriftypiggy-media-')), portFile = join(folder, 'DevToolsActivePort');
  const child = spawn(program, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${folder}`, '--no-first-run', '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 150 && !(existsSync(portFile) && readFileSync(portFile, 'utf8').includes('\n')); i++) await sleep(100);
  const [port, address] = readFileSync(portFile, 'utf8').trim().split('\n');
  const connect = async url => {
    const socket = new WebSocket(url), waiting = new Map();
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    socket.onmessage = event => { const message = JSON.parse(event.data), wait = waiting.get(message.id); if (!wait) return; waiting.delete(message.id); message.error ? wait.reject(new Error(message.error.message)) : wait.resolve(message.result); };
    let id = 0;
    return (method, params = {}) => new Promise((resolve, reject) => { waiting.set(++id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  };
  const all = await connect(`ws://127.0.0.1:${port}${address}`);
  return {
    async close() {
      const gone = new Promise(resolve => child.once('exit', resolve));
      await Promise.race([all('Browser.close').catch(() => {}), sleep(2000)]); await Promise.race([gone, sleep(3000)]); child.kill();
      try { rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { console.log(`Could not be cleared: ${folder}`); }
    },
    async page(url, width, height, scale = 1) {
      // A window of its own: a tab behind another one is not drawn.
      const { targetId } = await all('Target.createTarget', { url: 'about:blank', newWindow: true });
      const send = await connect(`ws://127.0.0.1:${port}/devtools/page/${targetId}`);
      const run = async expression => { const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text); return result.value; };
      await send('Page.enable');
      if (width) await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      await send('Page.navigate', { url });
      return { send, run, async until(expression) { for (let i = 0; i < 200; i++) { if (await run(expression).catch(() => false)) return; await sleep(100); } throw new Error(`Waited too long for: ${expression}`); }, picture: async options => Buffer.from((await send('Page.captureScreenshot', { format: 'png', ...options })).data, 'base64') };
    }
  };
}
