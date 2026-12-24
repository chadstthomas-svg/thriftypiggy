// Compares every file git would upload with the real keys and private addresses on this PC,
// and looks for text shaped like a key. Prints file names only, never a value.
//   node tools/check-secrets.mjs      (also runs before every push and release)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const installed = ['ThriftyPiggy', 'ScaleDown'].map(name => join(process.env.LOCALAPPDATA ?? '', 'Programs', name)); // the app's name and its first one
const read = path => { try { return readFileSync(path, 'utf8').replace(/^\uFEFF/, ''); } catch { return ''; } };
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 1 << 28 });

const secrets = new Map();
const add = (name, value) => { if (typeof value === 'string' && value.length >= 8) secrets.set(value, name); };
for (const folder of [root, ...installed]) {
  for (const [, name, value] of read(join(folder, '.env')).matchAll(/^\s*(\w*(?:KEY|TOKEN|SECRET)\w*)\s*=\s*["']?([^"'\r\n]+)/gm)) add(name, value.trim());
  // Addresses of machines on the private network.
  for (const url of Object.values(JSON.parse(read(join(folder, 'routes.json')) || '{}'))) { const host = new URL(url).hostname; if (/^\d+(\.\d+){3}$/.test(host) && !host.startsWith('127.')) add('private address', host); }
}
const providers = JSON.parse(read(join(homedir(), '.zcode', 'v2', 'provider_config.json')) || '{}').config?.providerConfigRules?.providerRules ?? [];
for (const rule of providers) add(`key of provider ${rule.providerId}`, rule.config?.access?.apiKey);
add('home folder', homedir());

const SHAPE = /\b(?:sk-[\w-]{20,}|gh[pousr]_\w{30,}|github_pat_\w{30,}|AKIA[0-9A-Z]{16})\b/g;
const isExample = text => /(abcdef|123456|example|secret|test|fake|demo)/i.test(text);
const problems = [];
const files = git('ls-files', '-z').toString().split('\0').filter(Boolean);
for (const file of files) {
  const body = git('show', `:${file}`);
  for (const [value, name] of secrets) if (body.includes(value) || body.includes(Buffer.from(value, 'utf16le')) || body.includes(value.replaceAll('\\', '/'))) problems.push(`${file}: contains ${name}`);
  for (const [text] of body.toString('latin1').matchAll(SHAPE)) if (!isExample(text)) problems.push(`${file}: contains text shaped like a key`);
}
for (const file of files) if (/(^|\/)(\.env(?!\.example)|routes\.json|provider_config.*\.json)$|(^|\/)data\//.test(file)) problems.push(`${file}: must not be in git`);
if (!secrets.size) problems.push('No keys were found on this PC to compare with, so this check proves nothing.');
console.log(problems.length ? `STOP\n${problems.join('\n')}` : `No keys in ${files.length} files (compared with ${secrets.size} values).`);
process.exit(problems.length ? 1 : 0);
