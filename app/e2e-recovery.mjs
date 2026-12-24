// Freezes and kills a real gateway to see that the app tells busy from broken.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { startApp } from './harness.mjs';

const { S, main, log, text, sleep, until, health, openDashboard, stop } = await startApp({ port: 8798, hook: 9334, env: { THRIFTYPIGGY_HUNG_SECONDS: '14' } });
const appLog = () => readFileSync(`${S}/data/app.log`, 'utf8');
const signature = '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);';
const freeze = (pid, seconds) => promisify(execFile)('powershell', ['-NoProfile', '-Command', `$n = Add-Type -Name N -Namespace F -PassThru -MemberDefinition '${signature}'; $p = Get-Process -Id ${pid}; [void]$n::NtSuspendProcess($p.Handle); ${seconds ? `Start-Sleep ${seconds}; [void]$n::NtResumeProcess($p.Handle)` : ''}`]);
// A busy PC can take longer than one health check allows.
const answer = async () => (await until(health, 15000))[0];
const replaced = old => until(async () => (await health()).pid !== old, 45000);

try {
  let { pid } = await answer();
  const before = appLog();
  await freeze(pid, 8);
  await sleep(3000);
  log('a slow gateway is left alone', (await answer())?.pid === pid && appLog() === before);

  const [hung, hungMs] = await (await freeze(pid, 0), replaced(pid));
  log('a stuck gateway is replaced', Boolean(hung) && /has not answered/.test(appLog()), `${hungMs}ms`);

  // A hidden page does not refresh itself, so the window has to be open to show that it recovers.
  const [opened] = await openDashboard();
  const [running] = await until(async () => /Gateway running/.test(await text(main)), 15000);
  log('the open window shows the new gateway', Boolean(opened && running));

  await sleep(6000);
  ({ pid } = await answer());
  process.kill(pid);
  const [back, ms] = await replaced(pid);
  log('a crashed gateway is back within seconds', Boolean(back) && ms < 6000, `${ms}ms`);
  const [shown] = await until(async () => /Gateway running/.test(await text(main)), 10000);
  log('the window recovers', Boolean(shown), shown ? '' : `it shows: ${String(await text(main)).replace(/\s+/g, ' ').slice(0, 200)}`);
  log('shrunk chats can be saved', (await (await fetch('http://127.0.0.1:8798/api/settings')).json()).gateway.canRemember === true);
} finally {
  await stop();
}
process.exit();
