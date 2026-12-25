import { createHash } from 'node:crypto';
import { mediaOf } from './attachments.mjs';
import { isToolMedia, NOTICE, splitNotices } from './shim.mjs';

// Recognises a chat by what is in it instead of by how it is written down. Every API words the same chat
// differently, and some join several messages into one, so when a chat moves to another model its messages no
// longer look the same. The ids of its tool calls and the words in it do stay the same.

const shortHash = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 12);

/** Raised whenever more is noted down about a shrunk part than before. */
export const NOTES = 2;
/** So much of a shrunk part has to be unchanged, by size, to recognise it. */
const SAME_SHARE = 0.7;

const partsOf = content => (typeof content === 'string' ? [{ text: content }] : Array.isArray(content) ? content : [content]);
const dataOf = media => media.data ?? media.plain ?? media.address;
/** What the user role says, without the app's notices, and those: { own, notices }. */
function takeApart(text) {
  const parts = text.split(NOTICE);
  return { own: parts.filter((_, index) => index % 2 === 0).map(part => part.trim()).filter(Boolean).join('\n\n'), notices: parts.filter((_, index) => index % 2) };
}

// Arguments are an object in one API and its JSON in the others.
function plainInput(input) {
  if (typeof input !== 'string') return JSON.stringify(input ?? {});
  try { return JSON.stringify(JSON.parse(input)); } catch { return input; }
}

/**
 * What a message consists of: { id, same, size, part, notice }. `same` stands for its whole content; `id`, which only tool
 * calls and results have, for the call it belongs to. Reasoning is left out, because models never share it. What was said
 * has a `part`, which can be put back into the message.
 *
 * Notices and the pictures of tool results are in a tool result for one API and in a message of the user for another, so
 * they are pieces of their own that look the same in both places.
 */
export function piecesOf(item) {
  const piece = (id, content, size, more) => ({ id: id && shortHash(id), same: shortHash([id, content]), size, ...more });
  const picture = part => { const media = mediaOf(part); return media ? [piece('', ['user', dataOf(media)], 0)] : []; };
  const call = (id, name, input) => { const text = plainInput(input); return piece(['call', id], [name, text], text.length); };
  const result = (id, content, asPart = () => undefined) => {
    const parts = partsOf(content);
    const { own, notices } = splitNotices(parts.map(part => part?.text ?? '').join('\n').trim());
    return [piece(['result', id], own, own.length), ...parts.flatMap(picture), ...notices.map(text => piece('', ['user', text], text.length, { part: asPart(text), notice: true }))];
  };
  if (['function_call', 'custom_tool_call'].includes(item?.type)) return [call(item.call_id, item.name, item.arguments ?? item.input)];
  if (['function_call_output', 'custom_tool_call_output'].includes(item?.type)) return result(item.call_id, item.output);
  if (['tool', 'function'].includes(item?.role)) return result(item.tool_call_id, item.content);
  if (!['user', 'assistant'].includes(item?.role)) return [];
  if (isToolMedia(item)) return item.content.flatMap(picture);
  return [
    ...partsOf(item.content ?? []).flatMap(part => {
      if (part.type === 'tool_use') return [call(part.id, part.name, part.input)];
      if (part.type === 'tool_result') return result(part.tool_use_id, part.content, text => ({ type: 'text', text }));
      if (['thinking', 'redacted_thinking'].includes(part.type)) return [];
      const media = mediaOf(part);
      // A picture hardly counts by the length of its data.
      if (media) return [piece('', [item.role, dataOf(media)], 2000, { part })];
      if (typeof part.text !== 'string') return [piece('', [item.role, JSON.stringify(part)], JSON.stringify(part).length, { part })];
      const { own, notices } = item.role === 'user' ? takeApart(part.text) : { own: part.text.trim(), notices: [] };
      return [...(own ? [[own, false]] : []), ...notices.map(text => [text, true])].map(([text, notice]) => piece('', [item.role, text], text.length, { part: { ...part, text }, notice }));
    }),
    ...(item.tool_calls ?? []).map(({ id, function: made, custom }) => call(id, made?.name ?? custom?.name, made?.arguments ?? custom?.input))
  ];
}

/** The same message with only these of its pieces, or null without any. */
function withOnly(item, pieces, all) {
  if (!pieces.length) return null;
  if (pieces.length === all.length) return item;
  const parts = pieces.map(({ part }) => part);
  return { ...item, content: typeof item.content === 'string' ? parts.map(({ text }) => text).join('\n\n') : parts };
}

/** A message with only what the user put in it, or null when all of it is from the app or a tool. */
export function ownWords(item) {
  const pieces = piecesOf(item);
  return withOnly(item, pieces.filter(({ part, notice }) => part && !notice), pieces);
}

/** What to note down about messages that are being replaced. Those kept word for word beside the shrunk part do not belong in here. */
export const noteDown = items => items.flatMap(item => piecesOf(item).map(({ id, same }) => [id, same]));

/**
 * Finds the shrunk part `known` in a chat. Every tool call and result there has to be a known one. What the user or
 * the app said and is not known comes back word for word, so nothing gets lost: `kept` belongs before the shrunk part, and
 * `rest` after it, because it was joined to the last message in there. Null when it is not the same chat.
 *
 * `notes` says how much was noted down. Older versions did not know notices inside tool results, so with their notes a notice
 * that seems to be new is most likely in the shrunk part already and does not come back.
 */
export function findShrunk({ known, notes }, items, views, pieces, places, lead) {
  // Tool calls are unique, words such as "continue" are not. So the last call comes first, then what was said after it.
  const last = known.findLastIndex(([id]) => id);
  const end = places.get(last < 0 ? known.at(-1)[1] : known[last][0]);
  if (end === undefined) return null;
  const ids = new Set(known.map(([id]) => id).filter(Boolean));
  const contents = new Set(known.map(([, same]) => same));
  const after = new Set(known.slice(last + 1).map(([, same]) => same));
  let cut = end + 1;
  for (let index = cut; last >= 0 && index < items.length; index += 1) {
    // Without a part it is a picture of the tool results before it.
    if (pieces[index].some(({ same, part }) => after.has(same) || (!part && contents.has(same)))) cut = index + 1;
    else if (pieces[index].length) break;
  }

  const kept = [];
  const rest = [];
  const noted = [];
  const open = new Set();
  let same = 0;
  let all = 0;
  for (let index = lead; index < cut; index += 1) {
    const { kind, barrier, calls, results } = views[index];
    if (barrier) return null;
    calls.forEach(id => open.add(id));
    results.forEach(id => open.delete(id));
    if (kind === 'system') { kept.push(items[index]); continue; }
    const fresh = [];
    for (const piece of pieces[index]) {
      all += piece.size;
      const isKnown = contents.has(piece.same);
      if (isKnown) same += piece.size;
      else if (piece.id && !ids.has(piece.id)) return null;
      if (!isKnown && piece.part && (notes === NOTES || !piece.notice)) fresh.push(piece);
      else noted.push([piece.id, piece.same]);
    }
    if (!fresh.length) continue;
    // The same calls with other words around them are still the same message. Without a call it is an unknown one.
    if (items[index].role === 'assistant') { if (calls.length) continue; return null; }
    (index === cut - 1 ? rest : kept).push(withOnly(items[index], fresh, pieces[index]));
  }
  if (open.size || same < all * SAME_SHARE) return null;
  // As it is written down here, after how it was written down elsewhere, so that it is found again in both.
  const now = new Set(noted.map(([, content]) => content));
  return { cut, kept, rest, notes: NOTES, known: [...known.filter(([, content]) => !now.has(content)), ...noted] };
}
