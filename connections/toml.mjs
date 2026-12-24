// Changes one value or one table in a TOML file and leaves every other line as it was. A layout this
// does not understand is refused rather than guessed at.

const unquote = text => (text.startsWith("'") ? text.slice(1, -1) : JSON.parse(text.replace(/\\U([\da-fA-F]{8})/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16))).replace(/\\e/g, '\\u001b')));
const KEY = /(?:[\w-]+|"(?:[^"\\]|\\.)*"|'[^']*')/;
const PATH = new RegExp(`${KEY.source}(?:\\s*\\.\\s*${KEY.source})*`);
const splitPath = text => text.match(new RegExp(KEY, 'g')).map(part => (/^["']/.test(part) ? unquote(part) : part));

/** Every line that starts a table or a value: { table, path, line, last, from, to, value }. `last` is the value's final line. */
function read(text) {
  const lines = text.split(/(?<=\n)/);
  const entries = [];
  let table = [];
  for (let line = 0; line < lines.length; line += 1) {
    const head = new RegExp(`^\\s*(\\[\\[?)\\s*(${PATH.source})\\s*\\]\\]?\\s*(?:#.*)?\\r?\\n?$`).exec(lines[line].replace(/^\uFEFF/, ''));
    if (head) { table = splitPath(head[2]); entries.push({ head: true, list: head[1] === '[[', table, line, last: line }); continue; }
    const pair = new RegExp(`^(\\uFEFF?\\s*)(${PATH.source})(\\s*=\\s*)`).exec(lines[line]);
    if (!pair) { if (/^\uFEFF?\s*(?:#|$)/.test(lines[line])) continue; throw new Error('This settings file is not laid out as expected.'); }
    const from = pair[0].length;
    // Strings are skipped as a whole, so that a bracket or # in one means nothing.
    const start = line;
    let depth = 0;
    let open = '';
    let to = from;
    let rest = lines[line].slice(from);
    for (;;) {
      let match;
      if (open) {
        const end = rest.indexOf(open);
        if (end >= 0) { to += end + 3; rest = rest.slice(end + 3); open = ''; continue; }
      } else if ((match = /^\s*(?:"""|''')/.exec(rest))) { open = match[0].trim(); to += match[0].length; rest = rest.slice(match[0].length); continue; }
      else if ((match = /^\s*(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s"'#[\]{}]+)/.exec(rest))) { to += match[0].length; rest = rest.slice(match[0].length); continue; }
      else if ((match = /^\s*([[\]{}])/.exec(rest))) { depth += '[{'.includes(match[1]) ? 1 : -1; to += match[0].length; rest = rest.slice(match[0].length); continue; }
      if (!open && depth <= 0) break;
      line += 1;
      if (line >= lines.length) throw new Error('This settings file is not laid out as expected.');
      rest = lines[line];
      to = 0;
    }
    const raw = start === line ? lines[line].slice(from, to) : null;
    entries.push({ table, path: [...table, ...splitPath(pair[2])], line: start, last: line, from, to, raw, value: raw && /^(?:"(?:[^"\\]|\\.)*"|'[^']*')$/.test(raw) ? unquote(raw) : undefined });
  }
  return { lines, entries };
}

const same = (a, b) => a.length === b.length && a.every((part, i) => part === b[i]);
const newline = text => (text.includes('\r\n') ? '\r\n' : '\n');
const literal = value => (Array.isArray(value) ? `[${value.map(literal).join(', ')}]` : typeof value === 'string' && value.includes('\\') && !value.includes("'") ? `'${value}'` : JSON.stringify(value));

/** The text at a path, or for a table an object with its texts. Undefined when it is not there. */
export function get(text, path) {
  const { entries } = read(text);
  const value = entries.find(entry => entry.path && same(entry.path, path));
  if (value) return value.value ?? value.raw ?? null;
  const inside = entries.filter(entry => entry.path?.length > path.length && same(entry.path.slice(0, path.length), path));
  const head = entries.some(entry => entry.head && same(entry.table.slice(0, path.length), path));
  if (!inside.length && !head) return undefined;
  const found = {};
  for (const entry of inside) {
    let place = found;
    for (const key of entry.path.slice(path.length, -1)) place = place[key] ??= {};
    place[entry.path.at(-1)] = entry.value ?? entry.raw;
  }
  return found;
}

/** Sets a text, or adds a table when `value` is an object. */
export function set(text, path, value) {
  const { lines, entries } = read(text);
  const nl = newline(text);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (get(text, path) !== undefined) text = remove(text, path);
    const name = path.map(part => (/^[\w-]+$/.test(part) ? part : JSON.stringify(part))).join('.');
    const gap = !text.trim() ? '' : text.endsWith('\n') ? nl : nl + nl;
    return `${text}${gap}[${name}]${nl}${Object.entries(value).map(([key, item]) => `${key} = ${literal(item)}${nl}`).join('')}`;
  }
  const entry = entries.find(item => item.path && same(item.path, path));
  if (entry) {
    if (entry.raw === null) throw new Error('This settings file is not laid out as expected.');
    lines[entry.line] = lines[entry.line].slice(0, entry.from) + literal(value) + lines[entry.line].slice(entry.to);
    return lines.join('');
  }
  const added = `${path.at(-1)} = ${literal(value)}${nl}`;
  if (path.length === 1) {
    // Before the first table, because everything after one belongs to it.
    const firstTable = entries.find(item => item.head);
    const last = entries.filter(item => !item.head && !item.table.length).at(-1);
    const place = last ? last.last + 1 : 0;
    if (place > 0 && !lines[place - 1].endsWith('\n')) lines[place - 1] += nl;
    lines.splice(place, 0, added, ...(!last && firstTable ? [nl] : []));
    return lines.join('');
  }
  const head = entries.find(item => item.head && !item.list && same(item.table, path.slice(0, -1)));
  if (!head) throw new Error('This settings file is not laid out as expected.');
  if (!lines[head.line].endsWith('\n')) lines[head.line] += nl;
  lines.splice(head.line + 1, 0, added);
  return lines.join('');
}

export function remove(text, path) {
  const { lines, entries } = read(text);
  const entry = entries.find(item => item.path && same(item.path, path));
  if (entry) { lines.splice(entry.line, entry.last - entry.line + 1); return lines.join(''); }
  const drop = new Set();
  let first = null;
  entries.forEach((item, index) => {
    if (!item.head || !same(item.table.slice(0, path.length), path)) return;
    const next = entries.slice(index + 1).find(other => other.head);
    // Comments right above the next table belong to that one.
    let end = next ? next.line : lines.length;
    while (next && end > item.line + 1 && /^\s*#/.test(lines[end - 1])) end -= 1;
    for (let line = item.line; line < end; line += 1) drop.add(line);
    first ??= item.line;
  });
  if (first !== null && [...drop].at(-1) === lines.length - 1) for (let line = first - 1; line >= 0 && !lines[line].trim(); line -= 1) drop.add(line);
  return lines.filter((_, index) => !drop.has(index)).join('');
}
