// Pictures and files inside a chat. They are read on this PC in two cases only: when an older part of
// the chat is shrunk and they would be lost otherwise, and when the model cannot see them.
// Recognised text can contain mistakes, so a model that can look at the picture itself always gets it.

const EXTENSION = { 'text/plain': '.txt', 'text/markdown': '.md', 'text/csv': '.csv', 'text/html': '.html', 'application/pdf': '.pdf' };
const EACH_SECONDS = 30;
const ALL_SECONDS = 90;
const MAX_FILE_CHARS = 400000;

// Text that was read on this PC has a clear beginning and end, so that it can be told apart from what
// was said when the chat is shrunk later. Nobody has allowed ScaleDown to see it just by chatting.
const BLOCK = /\[(Picture|File)\b[^\n]{0,400}?:(?:\n|\\n)([\s\S]*?)(?:\n|\\n)\(end of (?:picture|file)\)\]/g;
export const wrap = (head, text) => `[${head}:\n${text.replace(/\(end of (picture|file)\)\]/g, '(end of $1)')}\n(end of ${head.startsWith('Picture') ? 'picture' : 'file'})]`;

/** Replaces every such block by what `label` makes of { text, picture, name }. */
export const lift = (text, label) => text?.replace(BLOCK, (block, what, inside) =>
  label({ text: inside, picture: what === 'Picture', name: /"((?:[^"\\]|\\[^"])+)/.exec(block.slice(0, 400))?.[1] ?? 'file' }));

/** The picture or file a part of a message carries: { data, name, picture }, { plain } for a file sent as text, { address } for one on the web, or null. */
export function mediaOf(part) {
  const source = part?.image_url?.url ?? part?.image_url ?? part?.file?.file_data ?? part?.file_data;
  const given = part?.filename ?? part?.file?.filename ?? part?.title ?? '';
  const found = (data, type = '') => ({ data, picture: type.startsWith('image/'), name: /\.\w+$/.test(given) ? given : `${given || 'file'}${EXTENSION[type] ?? ''}` });
  if (typeof source === 'string') {
    const head = /^data:([\w.+/-]*)(?:;[\w=.+-]+)*;base64,/i.exec(source.slice(0, 200));
    if (head) return found(source.slice(head[0].length), head[1].toLowerCase());
    return part.image_url && /^https?:/i.test(source) ? { address: source, picture: true } : null;
  }
  if (!['image', 'document'].includes(part?.type)) return null;
  if (part.source?.type === 'base64') return found(part.source.data, part.source.media_type);
  if (part.source?.type === 'text') return { plain: part.source.data, picture: false, name: given || 'file' };
  return part.type === 'image' && part.source?.type === 'url' ? { address: part.source.url, picture: true } : null;
}

/** Every part with a picture or file, also inside tool results. */
function* partsIn(list) {
  for (const part of Array.isArray(list) ? list : []) {
    if (mediaOf(part)) yield part;
    else { yield* partsIn(part?.content); yield* partsIn(part?.output); }
  }
}

/**
 * What a provider means when it refuses a request that had pictures or files in it: { pictures, files }
 * says which kind the model cannot take. Null when something else is wrong, such as a picture that is too big.
 */
export function refusedMedia(status, reason, has) {
  const text = String(reason ?? '');
  if (![400, 404, 415, 422, 500, 501].includes(status) || !(has.pictures || has.files)) return null;
  if (/exceed|too (?:large|big|many|long)|dimension|resolution|corrupt|media.?type|(?:image|file|picture) format|could not (?:process|download|decode)/i.test(text)) return null;
  const unable = /not (?:support|enabled|available|accept|a (?:multimodal|vision))|n't support|unsupported|only (?:support|accept|text)|unknown variant|no endpoints found|at most 0|mmproj|must be a string|expected (?:a )?string|invalid content type/i.test(text);
  if (!unable || !/image|picture|vision|visual|multi-?modal|modalit|mmproj|file|pdf|document|content/i.test(text)) return null;
  const aboutFiles = /\b(?:input_)?files?\b|pdf|document/i.test(text);
  const aboutPictures = /image|picture|vision|visual|multi-?modal|modalit|mmproj/i.test(text);
  const pictures = Boolean(has.pictures) && (aboutPictures || !has.files);
  return { pictures, files: Boolean(has.files) && (aboutFiles || !pictures || !has.pictures) };
}

export function createAttachments({ reader, logger = console }) {
  const textOf = document => document.pages.map(page => page.text).filter(Boolean).join('\n').trim();

  /** The text of each part, or null for what could not be read in time. */
  async function readAll(parts) {
    const until = Date.now() + ALL_SECONDS * 1000;
    const texts = new Map();
    for (const part of parts) {
      const media = mediaOf(part);
      const seconds = Math.min(EACH_SECONDS, Math.round((until - Date.now()) / 1000));
      let read = media.plain === undefined ? null : { text: media.plain, recognised: false, picture: false, name: media.name };
      if (media.data && reader.available && seconds > 1) {
        try {
          const document = await reader.read({ data: media.data, name: media.name, seconds });
          read = { text: textOf(document), recognised: document.pages.some(page => page.scanned), picture: media.picture || document.kind === 'picture', name: media.name };
        } catch (error) { logger.warn(`[gateway] a ${media.picture ? 'picture' : 'file'} in a chat was not read: ${error.message}`); }
      }
      texts.set(part, read);
    }
    return texts;
  }

  return {
    get available() { return reader.available; },

    /** How many pictures and files a request carries. */
    count(body, format) {
      const has = { pictures: 0, files: 0 };
      for (const part of partsIn(body[format.itemsKey])) has[mediaOf(part).picture ? 'pictures' : 'files'] += 1;
      return has;
    },

    /** What the pictures and files in these messages say: part -> { text, picture, name }, or null. */
    read: items => readAll([...partsIn(items)]),

    /** The same request with text in place of what the model cannot take. Always the same text for the same picture. */
    async asText(body, format, { pictures, files }) {
      const wanted = part => (mediaOf(part).picture ? pictures : files);
      const texts = await readAll([...partsIn(body[format.itemsKey])].filter(wanted));
      const type = format.itemsKey === 'input' ? 'input_text' : 'text';
      const say = part => {
        const { address, picture, name } = mediaOf(part);
        const read = texts.get(part);
        const what = picture ? 'Picture' : `File "${name.replace(/["\n]/g, ' ')}"`;
        const why = picture ? 'This model cannot see pictures' : 'This model cannot open files';
        if (address) return `[Picture at ${address}. ${why}.]`;
        if (!read) return `[${what}. ${why}, and no text could be read from it.]`;
        if (!read.text) return `[${what} without readable text. ${why}.]`;
        const note = read.recognised ? 'here is the text recognised in it, which may contain mistakes' : 'here is its text';
        return wrap(`${what}. ${why}, so ${note}`, read.text.slice(0, MAX_FILE_CHARS));
      };
      const swap = list => {
        if (!Array.isArray(list)) return list;
        let changed = false;
        const next = list.map(part => {
          if (mediaOf(part)) {
            if (!wanted(part)) return part;
            changed = true;
            return { type, text: say(part) };
          }
          const [content, output] = [swap(part?.content), swap(part?.output)];
          if (content === part?.content && output === part?.output) return part;
          changed = true;
          // Tool results are plain text for most models that cannot see.
          const plain = part.role === 'tool' && content.every(item => typeof item?.text === 'string') ? content.map(item => item.text).join('\n') : content;
          return { ...part, ...(content === undefined ? {} : { content: plain }), ...(output === undefined ? {} : { output }) };
        });
        return changed ? next : list;
      };
      return { body: { ...body, [format.itemsKey]: swap(body[format.itemsKey]) }, count: texts.size };
    }
  };
}
