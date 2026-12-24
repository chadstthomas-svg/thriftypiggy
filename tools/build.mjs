// Builds the dashboard, the app, the document reader and the installer. Everything a PC needs is
// inside: .NET is published with the app, and Node.js comes from nodejs.org, checked against the
// checksums below.
//   node tools/build.mjs                for this PC's chip
//   node tools/build.mjs x64 arm64      for both
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const NODE = {
  version: 'v26.15.1',
  // From https://nodejs.org/dist/<version>/SHASUMS256.txt
  sha256: { x64: 'd2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e', arm64: '41319cc1ed09ff2ec785fcc23343867d03e9479c5ebed3546a7fa50fb220729a' }
};
const root = fileURLToPath(new URL('..', import.meta.url));
const run = (command, args, cwd = root) => {
  // npm is a script on Windows and needs a shell.
  const how = { cwd, stdio: ['ignore', 'inherit', 'inherit'] };
  const { status } = command === 'npm' ? spawnSync(['npm', ...args].join(' '), { ...how, shell: true }) : spawnSync(command, args, how);
  if (status !== 0) throw new Error(`${command} ${args.slice(0, 2).join(' ')} failed.`);
};

/** Puts node.exe and its licence in obj/node-<chip>, unless this version is there already. */
async function fetchNode(chip) {
  const folder = join(root, 'obj', `node-${chip}`);
  const mark = join(folder, 'node.exe.txt');
  const label = `${NODE.version} ${NODE.sha256[chip]}`;
  if (existsSync(mark) && readFileSync(mark, 'utf8').trim() === label) return;
  const name = `node-${NODE.version}-win-${chip}`;
  console.log(`Downloading ${name}.zip from nodejs.org`);
  const response = await fetch(`https://nodejs.org/dist/${NODE.version}/${name}.zip`);
  if (!response.ok) throw new Error(`nodejs.org answered ${response.status}.`);
  const zip = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(zip).digest('hex') !== NODE.sha256[chip]) throw new Error('The Node.js download does not match its checksum.');
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'node.zip'), zip);
  // Windows' own tar reads zip files; another one may come first in the path.
  execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', 'node.zip', '--strip-components=1', `${name}/node.exe`, `${name}/LICENSE`], { cwd: folder });
  renameSync(join(folder, 'LICENSE'), join(folder, 'LICENSE.txt'));
  rmSync(join(folder, 'node.zip'));
  writeFileSync(mark, `${label}\n`);
}

const dotnet = (project, output, ...extra) => run('dotnet', ['publish', project, '-c', 'Release', '-o', output, '--nologo', '-v', 'quiet', ...extra]);

export async function build(chips = [process.arch]) {
  if (!existsSync(join(root, 'ui', 'node_modules'))) run('npm', ['ci', '--no-audit', '--no-fund'], join(root, 'ui'));
  run('npm', ['run', 'build', '--silent'], join(root, 'ui'));
  for (const chip of chips) {
    if (!NODE.sha256[chip]) throw new Error(`Unknown chip: ${chip}. Use x64 or arm64.`);
    await fetchNode(chip);
    const dist = `dist/${chip}`;
    rmSync(join(root, dist), { recursive: true, force: true });
    for (const project of ['app/ThriftyPiggy.csproj', 'reader/Reader.csproj']) dotnet(project, dist, '-r', `win-${chip}`, '--self-contained', 'true');
    run('node', ['tools/licenses.mjs', chip]);
    dotnet('setup/Setup.csproj', `obj/remover-${chip}`, `-p:Chip=${chip}`, '-p:Slim=true');
    dotnet('setup/Setup.csproj', 'dist-setup', `-p:Chip=${chip}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await build(process.argv.slice(2).length ? process.argv.slice(2) : undefined); }
  catch (error) { console.error(error.message); process.exit(1); }
}
