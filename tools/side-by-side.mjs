// Runs Node scripts at the same time and fails if any of them does, or if one is not done after five minutes.
import { spawn } from 'node:child_process';

const LIMIT_MS = 300000;
const run = file => new Promise(resolve => {
  const started = Date.now();
  const child = spawn(process.execPath, [file], { stdio: 'inherit' });
  let late = false;
  const timer = setTimeout(() => { late = true; child.kill(); }, LIMIT_MS);
  child.once('exit', code => {
    clearTimeout(timer);
    console.log(`${code === 0 ? 'done  ' : 'FAILED'} ${file} (${Math.round((Date.now() - started) / 1000)} s)${late ? ', stopped because it took too long' : ''}`);
    resolve(code !== 0);
  });
});
// GitHub's machines have few cores and draw every window without a graphics chip, so they get two at a time.
const files = process.argv.slice(2);
const lanes = Array.from({ length: process.env.CI ? 2 : files.length }, async () => { let failed = false; while (files.length) failed = await run(files.shift()) || failed; return failed; });
process.exit((await Promise.all(lanes)).some(Boolean) ? 1 : 0);
