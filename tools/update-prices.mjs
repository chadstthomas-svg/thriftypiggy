// Rewrites prices.mjs, the price list the gateway falls back to offline, from models.dev.
//   node tools/update-prices.mjs [saved-api.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { readModelsDev } from '../price-list.mjs';

const list = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : await (await fetch('https://models.dev/api.json', { signal: AbortSignal.timeout(60000) })).json();
const lines = Object.entries(readModelsDev(list).models).sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, tiers]) => `  ${JSON.stringify(id)}: ${JSON.stringify(tiers)}`);
writeFileSync(new URL('../prices.mjs', import.meta.url), `// Written by tools/update-prices.mjs from models.dev. US dollars per million tokens:
// [fresh input, cached input, cache write, reply], then the same with the input size above which it applies.
export const PRICES_FROM = '${new Date().toLocaleDateString('sv')}';
export const PRICES = {\n${lines.join(',\n')}\n};\n`);
