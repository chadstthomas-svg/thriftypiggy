import { piecesOf } from './recognise.mjs';

// ZCode names what each of its requests is for. Most are the chat itself or a helper's own chat; a few work beside it.
const PURPOSES = {
  main_turn: 'chat', subagent: 'helper', project_memory_extract: 'memory', project_memory_dream: 'memory', project_memory_recall: 'memory',
  web_fetch_processing: 'page', session_title: 'title', goal_summary_title: 'title'
};
export const purposeOf = headers => PURPOSES[headers['x-zcode-query-source']] ?? null;
/** The one that sends a whole chat once more, to note down what is worth remembering. */
export const isMemoryOfChat = headers => headers['x-zcode-query-source'] === 'project_memory_extract';

const MOST_CHATS = 3;
const LIFE = 15 * 60000;
/** ZCode allows these replies 5,000 tokens and no thinking. With the chat's own thinking some would be cut short by that. */
const ROOM_TO_THINK = 15000;
/** Providers take no more marks for their cache than this. */
const MOST_MARKS = 4;
const LIMITS = ['max_output_tokens', 'max_completion_tokens', 'max_tokens'];

const listOf = value => (Array.isArray(value) ? value : []);
const textsIn = value => (typeof value === 'string' ? [value] : listOf(value).map(part => part?.text ?? '')).map(text => text.trim()).filter(Boolean);

/** The instructions a request opens with, wherever its API keeps them. */
function opening(body, format) {
  const items = body[format.itemsKey];
  const end = items.findIndex(item => format.describe(item).kind !== 'system');
  return [body.system, body.instructions, ...items.slice(0, end < 0 ? items.length : end).map(item => item.content)].flatMap(textsIn);
}

const marksIn = body => [body.system, body.tools, ...listOf(body.messages).map(message => message.content)].flatMap(listOf).filter(part => part?.cache_control).length;
const unmarked = item => (Array.isArray(item.content) ? { ...item, content: item.content.map(({ cache_control: _mark, ...part }) => part) } : item);

/**
 * Where the new part of a request begins that repeats everything `earlier` said, or -1 when it does not. Only what was said and
 * done counts: ZCode leaves notices out there or words them anew. It also names its tool search differently and shortens
 * what that found, so a tool call is known by its id.
 */
function newPart(earlier, items) {
  const keyOf = piece => piece.id || piece.same;
  const said = earlier.flatMap(piecesOf);
  const known = said.filter(piece => !piece.notice).map(keyOf);
  const notices = new Set(said.filter(piece => piece.notice).map(piece => piece.same));
  let at = 0;
  let cut = 0;
  for (; cut < items.length && at < known.length; cut += 1) {
    for (const piece of piecesOf(items[cut])) if (!piece.notice && keyOf(piece) !== known[at++]) return -1;
  }
  if (at < known.length) return -1;
  const isKnownNotice = item => { const pieces = piecesOf(item); return pieces.length > 0 && pieces.every(piece => piece.notice && notices.has(piece.same)); };
  while (cut < items.length && isKnownNotice(items[cut])) cut += 1;
  return items.slice(cut).some(item => piecesOf(item).some(piece => !piece.notice)) ? cut : -1;
}

/**
 * After a finished turn ZCode's memory sends the chat once more, with an instruction at its end. It comes with other tools and
 * without thinking, so the provider finds nothing of the chat in its cache and all of it is read at the full price. This
 * keeps the last answered request of a chat as it went out, so that the memory's can go out as that same request plus what is
 * new. ZCode itself refuses all but a few tools there, and those are among the chat's.
 *
 * All of it stays in memory, for the three chats used last, and is gone after a quarter of an hour.
 */
export function createSideRequests({ now = Date.now } = {}) {
  const chats = new Map(); // session -> { last, used }: the last request, and the one its memory is working with

  function sweep() {
    for (const [session, { last }] of chats) if (now() - last.at > LIFE) chats.delete(session);
    while (chats.size > MOST_CHATS) chats.delete(chats.keys().next().value);
  }
  setInterval(sweep, 60000).unref();

  return {
    /** Called with every answered request of a chat: its messages as they came, and the body as it went out. */
    keep({ session, provider, model, items, sent, compacted = false, start }) {
      if (!session || !Array.isArray(items) || !Array.isArray(sent?.input ?? sent?.messages)) return;
      const { used } = chats.get(session) ?? {};
      chats.delete(session);
      chats.set(session, { used, last: { at: now(), provider, model, items, sent, compacted, start } });
      sweep();
    },

    /** The same request in the form of the chat's last one: { body, compacted, start }, or { reason } when it does not fit. */
    reuse({ session, provider, model, body, format }) {
      sweep();
      const chat = chats.get(session);
      const items = body[format.itemsKey];
      if (!chat) return { reason: 'the chat is not known' };
      if (!Array.isArray(items)) return { reason: 'it has no messages' };
      let reason = '';
      // The chat may have gone on while its memory is still at work.
      for (const one of new Set([chat.last, chat.used].filter(Boolean))) {
        const { sent } = one;
        if (one.provider !== provider || one.model !== model) { reason ||= 'the chat moved to another model'; continue; }
        const cut = newPart(one.items, items);
        if (cut < 0) { reason ||= 'its messages differ from the chat'; continue; }
        const told = opening(sent, format);
        if (opening(body, format).some(text => !told.includes(text))) { reason ||= 'its instructions differ from the chat'; continue; }

        const mayMark = marksIn(sent) < MOST_MARKS;
        const fresh = items.slice(cut).map((item, index, all) => (mayMark && index === all.length - 1 ? item : unmarked(item)));
        const next = { ...sent, [format.itemsKey]: [...sent[format.itemsKey], ...fresh] };
        for (const field of ['stream', 'stream_options']) if (body[field] === undefined) delete next[field]; else next[field] = body[field];
        const limit = LIMITS.find(field => body[field]);
        if (limit) {
          const most = sent[LIMITS.find(field => sent[field])] ?? Infinity;
          for (const field of LIMITS) delete next[field];
          next[limit] = Math.min(most, body[limit] + ROOM_TO_THINK + (sent.thinking?.budget_tokens ?? 0));
        }
        chat.used = one;
        return { body: next, compacted: one.compacted, start: one.start };
      }
      return { reason };
    }
  };
}
