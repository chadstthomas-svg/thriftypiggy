import { randomUUID } from 'node:crypto';

// Auto speaks OpenAI's Responses API to ZCode, whoever answers. OpenAI's own models take that as it is; all the others take
// chat completions, so for them the request is turned into those, and the answer back again while it is still being written.
//
// Models that think while they use tools want to see their earlier thoughts. The Responses API has a place for that in the chat,
// a text that only the model can read, and ZCode hands it back unchanged. The thoughts of other models travel there too, with the
// name of the model in front. Another model never gets to see them.

const THOUGHTS = 'tp1.';
const newId = kind => `${kind}_${randomUUID().replaceAll('-', '')}`;

const wrapThoughts = (model, text) => `${THOUGHTS}${Buffer.from(JSON.stringify({ model, text })).toString('base64url')}`;
/** The thoughts in a reasoning item if they are this model's, or ''. */
function thoughtsOf(item, model) {
  if (!item.encrypted_content?.startsWith(THOUGHTS)) return '';
  try {
    const found = JSON.parse(Buffer.from(item.encrypted_content.slice(THOUGHTS.length), 'base64url').toString('utf8'));
    return found.model === model ? String(found.text ?? '') : '';
  } catch { return ''; }
}

/** A request for one of OpenAI's own models: the same, without the thoughts of others. `all` takes out its own as well. */
export const forOpenai = (body, model, { all = false } = {}) => ({
  ...body, model, ...(Array.isArray(body.input) ? { input: body.input.filter(item => item.type !== 'reasoning' || (!all && !item.encrypted_content?.startsWith(THOUGHTS))) } : {})
});

const partsOf = content => (typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []);
/** Text, pictures and files in the words of the chat completions API. */
function chatPart(part) {
  if (typeof part.text === 'string') return { type: 'text', text: part.text };
  if (part.type === 'input_image' && part.image_url) return { type: 'image_url', image_url: { url: part.image_url, ...(part.detail && part.detail !== 'auto' ? { detail: part.detail } : {}) } };
  if (part.type === 'input_file' && part.file_data) return { type: 'file', file: { filename: part.filename ?? 'file', file_data: part.file_data } };
  return null;
}
/** Plain text where there is nothing else, because some servers take only that. */
function chatContent(content) {
  const parts = partsOf(content).map(chatPart).filter(Boolean);
  return parts.every(part => part.type === 'text') ? parts.map(part => part.text).join('\n') : parts;
}

function chatMessages({ instructions, input }, from) {
  const messages = instructions ? [{ role: 'system', content: instructions }] : [];
  const items = typeof input === 'string' ? [{ role: 'user', content: input }] : input ?? [];
  // Only the thoughts since the user's last message are of use; the ones before would fill the chat.
  const lastWords = items.findLastIndex(item => item.role === 'user');
  const names = new Map(items.filter(item => item.type === 'function_call').map(item => [item.call_id, item.name]));
  let turn = null; // the reply that the next call belongs to
  let thoughts = '';
  let media = []; // pictures from tools go behind all results of that turn, the way ZCode does it for this API
  const reply = () => {
    if (!turn) messages.push(turn = { role: 'assistant', content: null });
    if (thoughts) { turn.reasoning_content = [turn.reasoning_content, thoughts].filter(Boolean).join('\n'); thoughts = ''; }
    return turn;
  };
  const showMedia = () => { messages.push(...media); media = []; };
  for (const [at, item] of items.entries()) {
    if (item.type === 'reasoning') {
      if (at > lastWords) thoughts = [thoughts, thoughtsOf(item, from)].filter(Boolean).join('\n');
    } else if (item.type === 'function_call') {
      if (media.length) { showMedia(); turn = null; }
      (reply().tool_calls ??= []).push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments || '{}' } });
    } else if (item.type === 'function_call_output') {
      turn = null;
      const parts = partsOf(item.output).map(chatPart).filter(Boolean);
      const seen = parts.filter(part => part.type !== 'text');
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: parts.filter(part => part.type === 'text').map(part => part.text).join('\n') || (seen.length ? '(see the next message)' : '(nothing)') });
      if (seen.length) media.push({ role: 'user', content: [{ type: 'text', text: `Tool result media from ${names.get(item.call_id) ?? 'a tool'}:` }, ...seen] });
    } else if (item.role === 'assistant') {
      if (media.length) { showMedia(); turn = null; }
      if (turn?.tool_calls) turn = null;
      const said = chatContent(item.content);
      const to = reply();
      to.content = [to.content, typeof said === 'string' ? said : ''].filter(Boolean).join('\n') || null;
    } else if (item.role) {
      showMedia();
      turn = null;
      thoughts = '';
      messages.push({ role: item.role === 'user' ? 'user' : 'system', content: chatContent(item.content) });
    }
  }
  showMedia();
  return messages;
}

/** How hard to think, in the levels a model knows: the same one, or else the next lower that it has. */
const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export function effortFor(wanted, known) {
  if (!wanted || !known?.length || known.includes(wanted)) return wanted;
  const upTo = LEVELS.indexOf(wanted);
  return LEVELS.slice(0, upTo + 1).findLast(level => known.includes(level)) ?? LEVELS.find(level => known.includes(level));
}

/** A Responses request as chat completions. `from` names the model for its thoughts, `levels` and `most` are what it can do. */
export function toChat(body, { model, from = model, levels = null, most = null }) {
  const effort = effortFor(body.reasoning?.effort, levels);
  const limit = most ? Math.min(most, body.max_output_tokens ?? most) : body.max_output_tokens;
  const tools = (body.tools ?? []).filter(tool => tool.type === 'function').map(({ name, description, parameters, strict }) => ({ type: 'function', function: { name, description, parameters, ...(strict ? { strict } : {}) } }));
  const choice = body.tool_choice;
  const { format } = body.text ?? {};
  return {
    model, messages: chatMessages(body, from), stream: body.stream === true, ...(body.stream ? { stream_options: { include_usage: true } } : {}),
    ...(tools.length ? { tools, ...(choice ? { tool_choice: choice.type === 'function' ? { type: 'function', function: { name: choice.name } } : choice } : {}) } : {}),
    ...(tools.length && body.parallel_tool_calls !== undefined ? { parallel_tool_calls: body.parallel_tool_calls } : {}),
    ...(limit ? { max_completion_tokens: limit } : {}), ...(effort ? { reasoning_effort: effort } : {}),
    ...(body.temperature === undefined ? {} : { temperature: body.temperature }), ...(body.top_p === undefined ? {} : { top_p: body.top_p }),
    ...(format?.type === 'json_schema' ? { response_format: { type: 'json_schema', json_schema: { name: format.name, schema: format.schema, ...(format.strict ? { strict: true } : {}) } } } : format?.type === 'json_object' ? { response_format: { type: 'json_object' } } : {})
  };
}

const usageOf = (usage = {}) => {
  const [input, output] = [usage.prompt_tokens ?? 0, usage.completion_tokens ?? 0];
  return {
    input_tokens: input, input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0 },
    output_tokens: output, output_tokens_details: { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? 0 }, total_tokens: input + output
  };
};

/**
 * Writes an answer in the events of the Responses API. push() takes the pieces of a chat completions stream and gives the events
 * they become; end() closes the answer, and fail() gives it up with a reason. `shown` is true once there was more than thinking:
 * until then nobody has seen anything of it, and another model can still take over.
 */
export function createAnswer({ model, from = model }) {
  const id = newId('resp');
  const created = Math.floor(Date.now() / 1000);
  const output = []; // items that are complete, by their place
  const calls = new Map(); // place among the calls of the stream -> the item it became
  let number = 0;
  let next = 0; // place of the next item
  let open = null; // the thoughts or words being written
  let usage;
  let finish = null;
  let started = false;
  let shown = false;

  const event = (type, more) => ({ type, ...more });
  /** Numbered as they go out. */
  const send = events => events.map(({ type, ...more }) => ({ type, sequence_number: number++, ...more }));
  const response = (status, more = {}) => ({
    id, object: 'response', created_at: created, status, model, output: output.filter(Boolean), error: null, incomplete_details: null, parallel_tool_calls: true, tool_choice: 'auto', tools: [], usage: usage ? usageOf(usage) : null, ...more
  });
  const begin = () => {
    if (started) return [];
    started = true;
    return [event('response.created', { response: response('in_progress') }), event('response.in_progress', { response: response('in_progress') })];
  };

  function close() {
    if (!open) return [];
    const { kind, item, place, text } = open;
    open = null;
    const at = { item_id: item.id, output_index: place };
    if (kind === 'thoughts') {
      const part = { type: 'summary_text', text };
      output[place] = { ...item, summary: [part], encrypted_content: wrapThoughts(from, text) };
      return [event('response.reasoning_summary_text.done', { ...at, summary_index: 0, text }), event('response.reasoning_summary_part.done', { ...at, summary_index: 0, part }), event('response.output_item.done', { output_index: place, item: output[place] })];
    }
    const part = { type: 'output_text', text, annotations: [] };
    output[place] = { ...item, status: 'completed', content: [part] };
    return [event('response.output_text.done', { ...at, content_index: 0, text }), event('response.content_part.done', { ...at, content_index: 0, part }), event('response.output_item.done', { output_index: place, item: output[place] })];
  }

  function write(kind, delta) {
    const events = [];
    if (open?.kind !== kind) {
      events.push(...close());
      const place = next++;
      const item = kind === 'thoughts' ? { type: 'reasoning', id: newId('rs'), summary: [] } : { type: 'message', id: newId('msg'), role: 'assistant', status: 'in_progress', content: [] };
      open = { kind, item, place, text: '' };
      const at = { item_id: item.id, output_index: place };
      events.push(event('response.output_item.added', { output_index: place, item }), kind === 'thoughts'
        ? event('response.reasoning_summary_part.added', { ...at, summary_index: 0, part: { type: 'summary_text', text: '' } })
        : event('response.content_part.added', { ...at, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }));
    }
    open.text += delta;
    const at = { item_id: open.item.id, output_index: open.place };
    events.push(kind === 'thoughts' ? event('response.reasoning_summary_text.delta', { ...at, summary_index: 0, delta }) : event('response.output_text.delta', { ...at, content_index: 0, delta }));
    return events;
  }

  function call({ index = 0, id: callId, function: { name, arguments: text } = {} }) {
    const events = [];
    let item = calls.get(index);
    // Some servers give every call the same number, so a new id is a new call.
    if (item && callId && item.call_id !== callId && name) { events.push(...closeCall(index)); item = undefined; }
    if (!item) {
      events.push(...close());
      item = { type: 'function_call', id: newId('fc'), call_id: callId || newId('call'), name: name ?? '', arguments: '', place: next++ };
      calls.set(index, item);
      const { place, ...shownItem } = item;
      events.push(event('response.output_item.added', { output_index: place, item: { ...shownItem, status: 'in_progress' } }));
    }
    if (text) {
      item.arguments += text;
      events.push(event('response.function_call_arguments.delta', { item_id: item.id, output_index: item.place, delta: text }));
    }
    return events;
  }

  function closeCall(index) {
    const { place, ...item } = calls.get(index);
    calls.delete(index);
    // A call without arguments comes without any text at all.
    output[place] = { ...item, arguments: item.arguments || '{}', status: 'completed' };
    return [event('response.function_call_arguments.done', { item_id: item.id, output_index: place, name: item.name, arguments: output[place].arguments }), event('response.output_item.done', { output_index: place, item: output[place] })];
  }

  return {
    get shown() { return shown; },
    get finished() { return finish !== null; },

    push(data) {
      if (data.usage) usage = data.usage;
      const [choice] = data.choices ?? [];
      const delta = choice?.delta ?? choice?.message;
      const events = [];
      const thoughts = delta?.reasoning_content ?? delta?.reasoning;
      if (typeof thoughts === 'string' && thoughts) events.push(...write('thoughts', thoughts));
      if (typeof delta?.content === 'string' && delta.content) { shown = true; events.push(...write('words', delta.content)); }
      for (const one of delta?.tool_calls ?? []) { shown = true; events.push(...call(one)); }
      if (choice?.finish_reason) finish = choice.finish_reason;
      return send(events.length ? [...begin(), ...events] : events);
    },

    end() {
      const events = [...begin(), ...close(), ...[...calls.keys()].flatMap(closeCall)];
      const cut = finish === 'length' ? 'max_output_tokens' : finish === 'content_filter' ? 'content_filter' : null;
      return send([...events, cut ? event('response.incomplete', { response: response('incomplete', { incomplete_details: { reason: cut } }) }) : event('response.completed', { response: response('completed') })]);
    },

    fail(message, code = 'server_error') {
      return send([...begin(), event('response.failed', { response: response('failed', { error: { code, message } }) })]);
    }
  };
}

/** A whole chat completions answer as one of the Responses API. */
export function fromChat(data, options) {
  const answer = createAnswer(options);
  answer.push(data);
  return answer.end().at(-1).response;
}

export const asStream = events => events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

/** Takes the bytes of an event stream as they come and gives the data of every complete event. A last [DONE] is null. */
export function createReader() {
  const decoder = new TextDecoder();
  let rest = '';
  const read = text => {
    rest += text;
    const blocks = rest.split(/\r?\n\r?\n/);
    rest = blocks.pop();
    return blocks.flatMap(block => {
      const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) return []; // a comment, sent as a sign of life
      if (data === '[DONE]') return [null];
      try { return [JSON.parse(data)]; } catch { return []; }
    });
  };
  return { push: chunk => read(decoder.decode(chunk, { stream: true })), end: () => read(`${decoder.decode()}\n\n`) };
}
