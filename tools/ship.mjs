// Tests and builds, then installs on this PC (update.cmd) or tags a release (release.cmd), which GitHub
// then builds for everyone. Stops at the first failure, before anything on this PC or on GitHub has changed.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { releaseCommit } from './release-commit.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const release = process.argv.includes('--release');
const { version, repository } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const slug = repository.replace('github:', '');

// Shows a step's output only when it fails.
const step = (label, command, args) => new Promise((resolve, reject) => {
  const started = Date.now();
  // npm is a script on Windows and needs a shell.
  const child = command === 'npm' ? spawn(['npm', ...args].join(' '), { cwd: root, shell: true }) : spawn(command, args, { cwd: root });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.once('error', reject);
  child.once('exit', code => {
    console.log(`${code === 0 ? 'ok    ' : 'FAILED'} ${label} (${Math.round((Date.now() - started) / 1000)} s)`);
    if (code === 0) resolve(output); else {
      // What failed comes first; the end alone may belong to another test that ran at the same time.
      const lines = output.trim().split('\n');
      reject(new Error([...lines.filter(line => /^(FAIL|not ok|\w*Error:)/.test(line)), '...', ...lines.slice(-40)].join('\n')));
    }
  });
});
const all = async steps => { const failed = (await Promise.allSettled(steps)).filter(result => result.reason); if (failed.length) throw new Error(failed.map(result => result.reason.message).join('\n\n')); };

try {
  const publish = release && releaseCommit({ root, slug, version });
  await all([step('gateway tests', 'node', ['--test']), step('key check', 'node', ['tools/check-secrets.mjs']), step('build', 'node', ['tools/build.mjs'])]);
  // These use what was just built.
  await all([step('installer tests', 'node', ['setup/check.mjs']), step('app tests', 'npm', ['run', 'test:app'])]);
  if (release) {
    await step('push', 'git', ['push', '--atomic', publish.remote, `${publish.commit}:refs/heads/main`, `${publish.commit}:refs/tags/v${version}`]);
    console.log(`\nGitHub now builds version ${version}: https://github.com/${slug}/actions\nIt ends as a draft under Releases. The app offers it once you publish that.`);
  } else {
    await step('install', `${root}dist-setup\\ThriftyPiggy-Setup-${process.arch}.exe`, ['--quiet']);
    console.log(`\nVersion ${version} is installed. Your AI apps can stay open.`);
  }
} catch (error) {
  console.error(`\nStopped; nothing was ${release ? 'published' : 'installed'}.\n${error.message}`);
  process.exit(1);
}
