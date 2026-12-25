// Runs before every push (.githooks/pre-push): keeps a folder's own history out of the public project.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkHistory } from './release-commit.mjs';

const { repository } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// git gives a line for each ref: local ref, local commit, remote ref, remote commit. Only zeros mean that a ref is deleted.
const pushed = readFileSync(0, 'utf8').split('\n').map(line => line.split(' ')[1]).filter(commit => commit && !/^0+$/.test(commit));
try { checkHistory({ root: fileURLToPath(new URL('..', import.meta.url)), slug: repository.replace('github:', ''), url: process.argv[2], pushed }); }
catch (error) { console.error(`\nStopped. ${error.message}\n`); process.exit(1); }
