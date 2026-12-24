import { SECRET, estimateTokens } from './compactor.mjs';
import { wrap } from './attachments.mjs';
import { compress } from './scaledown.mjs';

// Documents for the dashboard and for the read_document tool. They are always read on this PC. Only
// a long one, asked about with a question, may be shortened by ScaleDown, and only after a yes.

/** About 10,000 tokens: what one answer may put into a chat. */
const MAX_ANSWER_CHARS = 40000;
/** From here on a document counts as long, and only the parts that matter are worth sending. */
const LONG_CHARS = 16000;
/** About 75,000 tokens: the most one question may send to ScaleDown. */
const MAX_SHRINK_CHARS = 300000;
/** AI apps do not wait forever for a tool. */
const SHRINK_MS = 40000;
/** Read in steps, so that a chat with a picture in it does not wait for a whole book. */
const STEP_PAGES = 40;
const STEP_SECONDS = 20;
const COMMON = new Set('the a an and or of to in on for is are was were be it its this that with as at by from what which who when where how why does do did can could should would please about into not no any all has have had der die das und ist wie was les des est que los las por para'.split(' '));

/** "2-4, 7" as [2, 3, 4, 7]. Null for everything. */
export function parsePages(text) {
  if (text === undefined || text === null || String(text).trim() === '') return null;
  const wanted = new Set();
  for (const piece of String(text).split(',')) {
    const match = /^\s*(\d{1,6})\s*(?:(?:-|–|to)\s*(\d{1,6}))?\s*$/.exec(piece);
    const [from, to] = [Number(match?.[1]), Number(match?.[2] ?? match?.[1])];
    if (!match || from < 1 || to < from) throw new Error('Give pages like 3, 5-9 or 2,4-6.');
    for (let page = from; page <= Math.min(to, from + 5000); page += 1) wanted.add(page);
  }
  return [...wanted].sort((a, b) => a - b);
}

const words = text => text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? [];

/** The pages that have the most to do with a question, best first. Rare words count more than common ones. */
export function rankPages(pages, question) {
  const asked = [...new Set(words(question))].filter(word => word.length > 1 && !COMMON.has(word));
  const counts = pages.map(page => {
    const found = new Map();
    for (const word of words(`${page.name ?? ''} ${page.text}`)) found.set(word, (found.get(word) ?? 0) + 1);
    // "prices" should also find "price", and the other way round.
    return asked.map(word => (found.get(word) ?? 0) + 0.5 * [...found].reduce((sum, [other, n]) => sum + (other !== word && word.length > 3 && other.length > 3 && (other.startsWith(word) || word.startsWith(other)) ? n : 0), 0));
  });
  const weight = asked.map((_, i) => Math.log(1 + pages.length / (1 + counts.filter(row => row[i] > 0).length)));
  return pages.map((page, i) => ({ page, score: counts[i].reduce((sum, n, w) => sum + Math.min(n, 4) ** 0.5 * weight[w], 0) }))
    .filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).map(({ page }) => page);
}

/** [1, 2, 3, 7] as "1-3, 7". */
export function listPages(numbers) {
  const runs = [];
  for (const number of numbers) {
    if (runs.at(-1)?.[1] === number - 1) runs.at(-1)[1] = number;
    else runs.push([number, number]);
  }
  return runs.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(', ');
}

export function createDocuments({ reader, config, fetchImpl, logger = console, onLong = () => {} }) {
  const heading = (unit, page) => `--- ${unit} ${page.number}${page.name ? ` (${page.name})` : ''}${page.scanned ? ', recognised from a picture' : ''} ---`;

  async function readPages(source, wanted, seconds) {
    const until = Date.now() + seconds * 1000;
    let document = null;
    let from = wanted?.[0] ?? 1;
    const last = wanted?.at(-1) ?? Infinity;
    while (from <= last && (document === null || from <= document.total)) {
      const left = Math.round((until - Date.now()) / 1000);
      if (document && left < 2) break;
      const step = await reader.read({ ...source, from, to: Math.min(last, from + STEP_PAGES - 1), seconds: Math.min(STEP_SECONDS, Math.max(left, 2)) });
      document = document ? { ...document, pages: [...document.pages, ...step.pages] } : { ...step };
      if (!step.pages.length) break;
      from = step.pages.at(-1).number + 1;
    }
    if (wanted) document.pages = document.pages.filter(page => wanted.includes(page.number));
    return document;
  }

  async function shorten(pages, block, question) {
    // Of a very long document, the pages that look most useful go first.
    const chosen = new Set();
    let room = MAX_SHRINK_CHARS;
    for (const page of new Set([...rankPages(pages, question), ...pages])) if ((room -= block(page).length) >= 0) chosen.add(page);
    const pieces = [];
    const safe = pages.filter(page => chosen.has(page)).map(block).join('\n\n').replace(SECRET, '[redacted]');
    for (let at = 0; at < safe.length; at += config.chunkChars) pieces.push(safe.slice(at, at + config.chunkChars));
    // Knowing the question, ScaleDown can leave out far more than from a chat. In a test 90% off kept the
    // answer, also when the question used other words than the document.
    const compressRate = Math.min(0.9, Math.max(0.5, Math.round((1 - LONG_CHARS / safe.length) * 100) / 100));
    const options = { ...config, compressRate, scaledownRetries: 0, scaledownTimeoutMs: Math.min(SHRINK_MS, config.scaledownTimeoutMs) };
    const results = [];
    for (let at = 0; at < pieces.length; at += config.scaledownConcurrency)
      results.push(...await Promise.all(pieces.slice(at, at + config.scaledownConcurrency).map(piece => compress(piece, options, fetchImpl, question))));
    return results.join('\n\n');
  }

  return {
    available: reader.available,

    /** Everything a file says, for the Documents page. */
    async show({ data, name, from = 1 }) {
      const document = await readPages({ data, name }, from > 1 ? Array.from({ length: 100000 }, (_, i) => from + i) : null, 90);
      return { name, kind: document.kind, unit: document.unit, total: document.total, pages: document.pages, tokens: estimateTokens(document.pages.map(page => page.text).join('\n')) };
    },

    /** What the read_document tool answers. */
    async answer({ path, pages, question }) {
      const wanted = parsePages(pages);
      const document = await readPages({ path }, wanted, 45);
      const { unit, total } = document;
      const name = path.split(/[\\/]/).at(-1).replace(/["\n]/g, ' ');
      const head = document.kind === 'picture' ? `Picture "${name}"` : `File "${name}"`;
      if (!document.pages.length) return `${head} has ${total} ${unit}${total === 1 ? '' : 's'}, so there is no ${unit} ${pages}.`;
      if (!document.pages.some(page => page.text)) return `${head} contains no readable text.`;
      const single = total === 1;
      const block = page => (single ? page.text : `${heading(unit, page)}\n${page.text}`);
      const full = document.pages.map(block).join('\n\n');
      const read = listPages(document.pages.map(page => page.number));
      const note = document.pages.some(page => page.scanned) ? ' Its text was recognised from a picture and may contain mistakes.' : '';
      const span = numbers => (single ? '' : `, ${unit}${/^\d+$/.test(numbers) ? '' : 's'} ${numbers} of ${total}`);
      const unread = document.pages.at(-1).number < total && !wanted ? `\nOnly ${unit}s ${read} were read in time. Ask for others with "pages".` : '';

      if (question && full.length > LONG_CHARS && config.scaledownApiKey) {
        if (config.shrinkDocuments === 'yes') {
          try {
            const short = await shorten(document.pages, block, question);
            if (short && short.length < full.length * 0.9 && short.length <= MAX_ANSWER_CHARS)
              return `${wrap(`${head}${span(read)}, shortened to what the question needs.${note} Parts are missing; ask for "pages" to read them in full`, short)}${unread}`;
          } catch (error) { logger.warn(`[gateway] a document could not be shortened (${error.status || 'network'}); sending the best ${unit}s instead`); }
        } else onLong();
      }
      if (full.length <= MAX_ANSWER_CHARS && !(question && full.length > LONG_CHARS)) return `${wrap(`${head}${span(read)}.${note} Here is its text`, full)}${unread}`;

      // Too much for one answer: the pages that fit the question, or else the first ones.
      const ranked = question ? rankPages(document.pages, question) : [];
      const chosen = [];
      let room = ranked.length ? LONG_CHARS : MAX_ANSWER_CHARS;
      for (const page of ranked.length ? ranked : document.pages) {
        const size = block(page).length;
        if (chosen.length && size > room) { if (ranked.length) continue; break; }
        chosen.push(page);
        room -= size;
      }
      chosen.sort((a, b) => a.number - b.number);
      const text = chosen.map(block).join('\n\n').slice(0, MAX_ANSWER_CHARS);
      const how = ranked.length ? `These ${unit}s fit the question best` : question ? `No ${unit} uses the words of the question, so these are the first ones` : 'It is long, so this is the beginning';
      const others = document.pages.filter(page => !chosen.includes(page)).map(page => page.number);
      return `${wrap(`${head}${span(listPages(chosen.map(page => page.number)))}. ${how}.${note} Here is their text`, text)}${others.length ? `\nNot shown: ${unit}s ${listPages(others)}. Ask for them with "pages".` : ''}${unread}`;
    }
  };
}
