// Collects the licences of everything the installer brings along in obj/THIRD-PARTY.txt.
//   node tools/licenses.mjs [x64|arm64]      after the app and the reader were published
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const chip = process.argv[2] ?? process.arch;
const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n').trim();
const nuget = join(process.env.NUGET_PACKAGES ?? join(homedir(), '.nuget', 'packages'));
const licence = folder => readdirSync(folder).filter(name => /^(licen[sc]e|notice)/i.test(name)).map(name => read(join(folder, name))).join('\n\n');
const parts = [];
const add = (name, source, text) => { if (!text) throw new Error(`No licence text found for ${name}.`); parts.push({ name, source, text }); };

const MIT = read(join(root, 'tools', 'licenses', 'MIT.txt')).split('\n\n').slice(2).join('\n\n');
for (const [name, author, source] of [
  ['Corbel (the dashboard\'s building blocks, adapted)', 'Code and Chill', 'https://21st.dev/@codeandchill/components/corbel-sales-dashboard'],
  ['Hover Card (adapted)', 'kuratlielia', 'https://21st.dev/@kuratlielia/components/hover-card'],
  ['Prestige UI Stat Card (adapted)', 'vora-aryan', 'https://github.com/vora-aryan/Prestige-UI'],
  ['Kokonut UI AI Context Meter (adapted)', 'kokonutd', 'https://21st.dev/@kokonutd/components/kokonut-ai-context-meter'],
  ['models.dev price list (a copy in prices.mjs)', 'the models.dev authors', 'https://models.dev']
]) add(name, source, `MIT License\n\nCopyright (c) ${author}\n\n${MIT}`);

add('Node.js', 'https://nodejs.org', 'Its licence is in node\\LICENSE.txt next to the program.');

// What the published programs were built from, as .NET wrote it down.
const runtime = new Set();
for (const app of ['ThriftyPiggy', 'DocumentReader']) for (const [key, { type }] of Object.entries(JSON.parse(read(join(root, 'dist', chip, `${app}.deps.json`))).libraries)) if (/^(package|runtimepack)$/.test(type)) runtime.add(key);
for (const key of [...runtime].sort()) {
  const [name, version] = key.replace(/^runtimepack\./, '').split('/');
  const folder = join(nuget, name.toLowerCase(), version);
  if (/^PdfPig$/i.test(name)) add(`PdfPig ${version}`, 'https://github.com/UglyToad/PdfPig', read(join(root, 'tools', 'licenses', 'PdfPig.txt')));
  else if (/^Microsoft\.Windows\.SDK\.NET/.test(name)) add(`${name} ${version}`, 'https://aka.ms/WinSDKProjectURL', 'Copyright (c) Microsoft Corporation. Redistributed under the Windows SDK licence: https://aka.ms/WinSDKLicenseURL');
  else add(`${name} ${version}`, 'https://www.nuget.org/packages/' + name, licence(folder) + (existsSync(join(folder, 'THIRD-PARTY-NOTICES.TXT')) ? `\n\n${read(join(folder, 'THIRD-PARTY-NOTICES.TXT'))}` : ''));
}

const { packages } = JSON.parse(read(join(root, 'ui', 'package-lock.json')));
for (const [path, { version, license, dev, optional, devOptional }] of Object.entries(packages)) {
  if (!path || dev || optional || devOptional) continue;
  const name = path.slice(path.lastIndexOf('node_modules/') + 13);
  add(`${name} ${version}`, `https://www.npmjs.com/package/${name}`, licence(join(root, 'ui', path)) || (license === 'MIT' ? `MIT License\n\nCopyright (c) the ${name} authors\n\n${MIT}` : ''));
}

const line = '='.repeat(78);
writeFileSync(join(root, 'obj', 'THIRD-PARTY.txt'), `ThriftyPiggy contains work by others. This lists each part with its licence.\n\n${parts.map(({ name, source }) => `  ${name}\n    ${source}`).join('\n')}\n\n${parts.map(({ name, text }) => `${line}\n${name}\n${line}\n\n${text}\n`).join('\n')}`.replaceAll('\n', '\r\n'));
console.log(`Licences of ${parts.length} parts`);
