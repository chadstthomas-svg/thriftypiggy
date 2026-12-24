// Changes one value in a JSON file and leaves everything else as it was: comments, order, spacing,
// trailing commas. Only what these files need, so that no package has to be shipped for it.

/** { type, start, end, value?, props?, items? }; positions are offsets in the text. Throws on anything that is not JSON. */
export function parse(text) {
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const fail = () => { throw new Error('This settings file is not valid JSON.'); };
  function skip() {
    for (;;) {
      while (/\s/.test(text[at] ?? '')) at += 1;
      if (text.startsWith('//', at)) { const end = text.indexOf('\n', at); at = end < 0 ? text.length : end; }
      else if (text.startsWith('/*', at)) { const end = text.indexOf('*/', at + 2); if (end < 0) fail(); at = end + 2; }
      else return;
    }
  }
  function string() {
    const match = /"(?:[^"\\\n]|\\.)*"/y;
    match.lastIndex = at;
    const found = match.exec(text) ?? fail();
    at += found[0].length;
    return JSON.parse(found[0]);
  }
  function value() {
    skip();
    const start = at;
    if (text[at] === '{' || text[at] === '[') {
      const isObject = text[at] === '{';
      const close = isObject ? '}' : ']';
      const entries = [];
      at += 1;
      for (;;) {
        skip();
        if (text[at] === close) { at += 1; break; }
        const from = at;
        let key;
        if (isObject) { key = string(); skip(); if (text[at] !== ':') fail(); at += 1; }
        const node = value();
        entries.push({ key, start: from, end: node.end, node });
        skip();
        if (text[at] === ',') { entries.at(-1).comma = at; at += 1; } else if (text[at] !== close) fail();
      }
      return isObject ? { type: 'object', start, end: at, props: entries } : { type: 'array', start, end: at, items: entries };
    }
    if (text[at] === '"') { const read = string(); return { type: 'value', start, end: at, value: read }; }
    const word = /(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
    word.lastIndex = at;
    const found = word.exec(text) ?? fail();
    at += found[0].length;
    return { type: 'value', start, end: at, value: JSON.parse(found[0]) };
  }
  const root = value();
  skip();
  if (at !== text.length) fail();
  return root;
}

export const plain = node => (node.type === 'object' ? Object.fromEntries(node.props.map(prop => [prop.key, plain(prop.node)])) : node.type === 'array' ? node.items.map(item => plain(item.node)) : node.value);

// JSON takes the last of two equal names, and so do the apps.
const property = (node, key) => node?.props?.findLast(prop => prop.key === key);

export function get(text, path) {
  let node = parse(text);
  for (const key of path) { node = property(node, key)?.node; if (!node) return undefined; }
  return plain(node);
}

const newline = text => (text.includes('\r\n') ? '\r\n' : '\n');
const indentAt = (text, at) => /[^\S\r\n]*$/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1, at))[0];
const lineIndent = (text, at) => /^[^\S\r\n]*/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1))[0];
function step(text) {
  const found = /^([ \t]+)"/m.exec(text)?.[1] ?? '  ';
  return found.startsWith('\t') ? '\t' : found.slice(0, 8);
}
const write = (value, text, indent) => JSON.stringify(value, null, step(text)).replaceAll('\n', `${newline(text)}${indent}`);

export function set(text, path, value) {
  if (!text.trim()) text = '{}\n';
  let node = parse(text);
  if (node.type !== 'object') throw new Error('This settings file is not laid out as expected.');
  let depth = 0;
  for (; depth < path.length; depth += 1) {
    const next = property(node, path[depth])?.node;
    if (!next) break;
    node = next;
    if (depth < path.length - 1 && node.type !== 'object') throw new Error('This settings file is not laid out as expected.');
  }
  if (depth === path.length) return text.slice(0, node.start) + write(value, text, lineIndent(text, node.start)) + text.slice(node.end);
  for (const key of path.slice(depth + 1).toReversed()) value = { [key]: value };
  const last = node.props.at(-1);
  const outer = lineIndent(text, node.start);
  const oneLine = last && !text.slice(node.start, last.start).includes('\n');
  const indent = last && !oneLine ? indentAt(text, last.start) : outer + step(text);
  const entry = `${JSON.stringify(path[depth])}: ${oneLine ? JSON.stringify(value) : write(value, text, indent)}`;
  if (!last) return `${text.slice(0, node.start + 1)}${newline(text)}${indent}${entry}${newline(text)}${outer}${text.slice(node.end - 1)}`;
  const gap = oneLine ? ' ' : newline(text) + indent;
  const after = last.comma === undefined ? last.end : last.comma + 1;
  // A comment at the end of that line is about the entry before ours, so it stays with it.
  const remark = oneLine ? '' : /^[^\S\r\n]*(?:\/\/[^\r\n]*|\/\*[^\r\n]*?\*\/(?=[^\S\r\n]*\r?\n))/.exec(text.slice(after))?.[0] ?? '';
  return `${text.slice(0, after)}${last.comma === undefined ? ',' : ''}${remark}${gap}${entry}${last.comma === undefined ? '' : ','}${text.slice(after + remark.length)}`;
}

export function remove(text, path) {
  let node = parse(text);
  for (const key of path.slice(0, -1)) { node = property(node, key)?.node; if (!node) return text; }
  const prop = property(node, path.at(-1));
  if (!prop) return text;
  const index = node.props.indexOf(prop);
  const before = node.props[index - 1];
  // Either the comma after it goes too, or, for the last one, the comma before it.
  let [from, to] = [prop.start, prop.comma === undefined ? prop.end : prop.comma + 1];
  if (prop.comma === undefined && before) return text.slice(0, before.comma) + text.slice(before.comma + 1, from).replace(/\s+$/, '') + text.slice(to);
  const lineStart = text.lastIndexOf('\n', from - 1) + 1;
  const lineEnd = text.indexOf('\n', to);
  if (!text.slice(lineStart, from).trim() && lineEnd >= 0 && !text.slice(to, lineEnd).trim()) [from, to] = [lineStart, lineEnd + 1];
  const result = text.slice(0, from) + text.slice(to);
  // An object that is empty now closes up again.
  return node.props.length === 1 ? result.replace(/\{\s*\}/g, found => (result.indexOf(found) === node.start ? '{}' : found)) : result;
}
