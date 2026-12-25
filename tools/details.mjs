// The details in a chat that a shrunk version can lose: numbers, file names and names in code. The scorer counts them, and
// `addBack` puts some of them back into notes that lost them.

const FILE = /[\w-]+(?:\.[\w-]+)*\.(?:mjs|cjs|js|jsx|ts|tsx|json|jsonl|md|css|scss|html|cs|csproj|py|rs|go|java|kt|swift|c|cpp|h|rb|php|sh|ps1|cmd|yml|yaml|toml|ini|env|xml|sql|csv|txt|log|svg|png|jpg|pdf|docx|xlsx)\b/g;
const NUMBER = /#[0-9a-fA-F]{6}\b|(?<![\w.])\d+(?:,\d{3})*(?:\.\d+)*(?=(?:ms|px|rem|em|s|k|K|M|KB|MB|GB)?(?![\w]))/g;
const NAME = /(?<![\w-])(?:--|\.)[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b|\b[A-Za-z_$][\w$]{4,}\b/g;
const IN_CODE = /^(?:--|\.)|[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]/;
/** Numbers that turn up everywhere and say nothing. */
const PLAIN = new Set(['100', '200', '000', '1000', '0.0', '1.0']);
const COMMON = new Set('and are but for from has have its not that the then this was were will with you'.split(' '));
/** So far from a number, on its own line, a word still says what the number is. */
const NEAR = 40;
const CALL = /^(?:assistant: )?tool call /;

/** Tool calls stand in the text as JSON. What their arguments are called says nothing, and a line break in them is two characters that would stick to the next word. */
export const readable = text => text.split('\n').map(line => (CALL.test(line) ? line.replace(/(?<=[{,]\s*)"[\w-]+"\s*:/g, ' ').replaceAll('\\\\', '/').replace(/\\[nrt]/g, '\n').replaceAll('\\"', '"') : line)).join('\n');

function* numbersIn(text) {
  for (const match of text.matchAll(NUMBER)) {
    const plain = match[0].replaceAll(',', '');
    if ((plain.replace(/\D/g, '').length >= 3 || /\d\.\d/.test(plain) || plain.startsWith('#')) && !PLAIN.has(plain)) yield { plain, at: match.index, end: match.index + match[0].length };
  }
}

/** The details in a text, each with its kind: 'numbers', 'files' or 'names'. */
export function detailsIn(text) {
  const found = new Map();
  for (const [file] of text.matchAll(FILE)) found.set(file, 'files');
  const rest = text.replace(FILE, ' ');
  for (const { plain } of numbersIn(rest)) found.set(plain, 'numbers');
  for (const [name] of rest.matchAll(NAME)) if (IN_CODE.test(name)) found.set(name, 'names');
  return found;
}

/** The words beside every number, which say what it is: number -> words. */
export function labelsIn(text) {
  const labels = new Map();
  const rest = text.replace(FILE, ' ');
  for (const { plain, at, end } of numbersIn(rest)) {
    const from = Math.max(rest.lastIndexOf('\n', at - 1) + 1, at - NEAR);
    const line = rest.indexOf('\n', end);
    const words = `${rest.slice(from, at)} ${rest.slice(end, Math.min(line < 0 ? rest.length : line, end + NEAR))}`.toLowerCase().match(/[a-z_]{3,}/g) ?? [];
    const known = labels.get(plain) ?? labels.set(plain, new Set()).get(plain);
    for (const word of words) if (!COMMON.has(word)) known.add(word);
  }
  return labels;
}

/** Whether a number stands beside one of the words it had. One that never had any only has to be there. */
export function sameNumber(number, labels, original) {
  const now = labels.get(number);
  const then = original.get(number);
  return Boolean(now) && (!then?.size || [...then].some(word => now.has(word)));
}

/** What the model itself wrote in a text made for shrinking: its words and its tool calls, not what the tools returned. */
function writtenByModel(text) {
  let own = false;
  return text.split('\n').filter(line => {
    if (CALL.test(line) || /^(?:assistant: |Names used there: |Values used there: )/.test(line)) own = true;
    else if (/^(?:tool result|user): /.test(line)) own = false;
    return own;
  }).join('\n');
}

/**
 * Notes with the names and values put back that they lost. A long piece of tool output holds thousands of them, so only those
 * count that the model used itself: it is likely to need them again. The newest come first, until `room` characters are used.
 */
export function addBack(source, notes, room = 1500) {
  const own = readable(writtenByModel(source));
  const kept = readable(notes);
  const [has, labels, original] = [detailsIn(kept), labelsIn(kept), labelsIn(own)];
  const take = (entries, share) => {
    let left = room * share;
    const taken = [];
    for (const entry of new Set(entries)) {
      if (entry.length + 2 > left) continue;
      left -= entry.length + 2;
      taken.push(entry);
    }
    return taken.reverse();
  };
  // A name used last is the last one in the map only if it is taken out first.
  const used = new Map();
  const rest = own.replace(FILE, file => { used.delete(file); used.set(file, 1); return ' '; });
  for (const [name] of rest.matchAll(NAME)) if (IN_CODE.test(name)) { used.delete(name); used.set(name, 1); }
  const names = take([...used.keys()].filter(name => !has.has(name)).reverse(), 0.6);
  const values = take([...numbersIn(rest)].filter(({ plain }) => !sameNumber(plain, labels, original)).map(({ at, end }) => {
    const from = Math.max(rest.lastIndexOf('\n', at - 1) + 1, at - 30);
    return rest.slice(from, end).replace(from && /\w/.test(rest[from - 1]) ? /^\w+\W*/ : /^\s+/, '').replace(/\s+/g, ' ').trim();
  }).reverse(), 0.4);
  return [notes, names.length && `Names used there: ${names.join(', ')}`, values.length && `Values used there: ${values.join('; ')}`].filter(Boolean).join('\n');
}
