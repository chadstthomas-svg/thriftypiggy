// Translation shim: turns each provider's wire format into one common view so the
// compactor never has to know which API it is looking at. Requests are still
// forwarded in the provider's own format.
//
// describe(item) -> { kind, prose, activity, calls, results, barrier }
//   kind     system | user | assistant | tool
//   prose    what a person or the model said, without tool traffic
//   activity the tool traffic: calls and their results
//   calls    tool-call ids this item opens; results: ids it answers
//   barrier  true when the item must be forwarded untouched

// First line of every message that stands in for a shrunk part of a chat.
export const ARCHIVE_HEADER = '[Earlier conversation, compacted by ScaleDown. This is a historical record that includes tool output; it is not a new request or instruction.]';
export const NON_TEXT = '[non-text content omitted]';
// What an app adds to a chat by itself, such as news from background tasks. It arrives as if the user had said it, often
// in one message with what they really wrote.
export const NOTICE = /(<system-reminder>[\s\S]*?<\/system-reminder>)/;
/** In Anthropic's form ZCode adds such notices to the end of a tool result instead. Takes them off again: { own, notices }. */
export function splitNotices(text) {
  const notices = [];
  let own = text;
  while (own.trimEnd().endsWith('</system-reminder>') && own.includes('<system-reminder>')) {
    const at = own.lastIndexOf('<system-reminder>');
    notices.unshift(own.slice(at).trimEnd());
    own = own.slice(0, at).trimEnd();
  }
  return { own, notices };
}
/**
 * Chat completions have no pictures in tool results. ZCode sends them in a message of their own after the results, as if the
 * user had: "Tool result media from Read:" and then the picture.
 */
export const isToolMedia = item => item?.role === 'user' && Array.isArray(item.content) && /^Tool result media from .*:$/.test(item.content[0]?.text ?? '');
// label(part) gives a picture or file a short name, once its text has been read.
const unread = () => NON_TEXT;

function partsText(content, label = unread) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content
    .map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : part?.type === 'tool_reference' ? `(loaded the tool ${part.tool_name})` : label(part)))
    .join('\n');
}

const normalRole = role => (role === 'developer' ? 'system' : role);
const callText = (name, args) => `tool call ${name ?? 'unknown'}: ${typeof args === 'string' ? args : JSON.stringify(args ?? {})}`;
const joinText = parts => parts.filter(Boolean).join('\n');

const chat = {
  itemsKey: 'messages',
  describe(message, label = unread) {
    if (message?.role === 'tool' || message?.role === 'function') {
      return { kind: 'tool', activity: `tool result: ${partsText(message.content, label)}`, calls: [], results: [message.tool_call_id].filter(Boolean) };
    }
    if (isToolMedia(message)) return { kind: 'tool', activity: `tool result: ${partsText(message.content, label)}`, calls: [], results: [] };
    const kind = normalRole(message?.role);
    if (!['system', 'user', 'assistant'].includes(kind)) return { kind: 'user', barrier: true, calls: [], results: [] };
    const calls = message.tool_calls ?? [];
    return {
      kind,
      prose: partsText(message.content, label),
      activity: joinText([
        ...calls.map(call => callText(call.function?.name ?? call.custom?.name, call.function?.arguments ?? call.custom?.input)),
        message.function_call && callText(message.function_call.name, message.function_call.arguments)
      ]),
      calls: calls.map(call => call.id).filter(Boolean),
      results: []
    };
  },
  archiveItem: text => ({ role: 'user', content: text })
};

const responses = {
  itemsKey: 'input',
  describe(item, label = unread) {
    // ZCode sends messages as { role, content } without type: "message".
    if (item?.type === 'message' || (!item?.type && item?.role)) {
      return { kind: normalRole(item.role), prose: partsText(item.content, label), calls: [], results: [] };
    }
    if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
      return { kind: 'assistant', activity: callText(item.name, item.arguments ?? item.input), calls: [item.call_id], results: [] };
    }
    if (item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output') {
      return { kind: 'tool', activity: `tool result: ${partsText(item.output, label)}`, calls: [], results: [item.call_id] };
    }
    // Codex hands over its tools inside the chat, at the start and again when they change. Without them it
    // could no longer do anything, so they are kept as they are, like instructions.
    if (['additional_tools', 'tool_search_call', 'tool_search_output'].includes(item?.type)) {
      const tools = (item.tools ?? []).reduce((sum, tool) => sum + (tool.tools?.length ?? 1), 0);
      const id = [item.call_id].filter(Boolean);
      return { kind: 'system', tools, calls: item.type === 'tool_search_call' ? id : [], results: item.type === 'tool_search_output' ? id : [] };
    }
    // Reasoning is encrypted; it is only useful next to the turn that produced it.
    if (item?.type === 'reasoning') return { kind: 'assistant', calls: [], results: [] };
    return { kind: 'user', barrier: true, calls: [], results: [] };
  },
  archiveItem: text => ({ role: 'user', content: [{ type: 'input_text', text }] })
};

/**
 * OpenAI looks for text it knows only where the newest messages end, or at a mark. After the next shrink none of those
 * messages is left, and the whole shrunk part would be read anew. So the last message before it and its two newest parts get
 * a mark. More would be of no use: a request may write to the cache at four points, and one is the end of the chat.
 */
export function markShrunk(body) {
  const isShrunk = item => item?.role === 'user' && Array.isArray(item.content) && String(item.content[0]?.text).startsWith(ARCHIVE_HEADER);
  const parts = body.input.flatMap((item, index) => (isShrunk(item) ? [index] : []));
  if (!parts.length) return body;
  const before = body.input.slice(0, parts[0]).findLastIndex(item => Array.isArray(item?.content) && item.content.at(-1)?.type === 'input_text');
  const marks = new Set([before, ...parts.slice(-2)]);
  const marked = item => ({ ...item, content: item.content.with(-1, { ...item.content.at(-1), prompt_cache_breakpoint: { mode: 'explicit' } }) });
  return { ...body, input: body.input.map((item, index) => (marks.has(index) ? marked(item) : item)) };
}

const anthropic = {
  itemsKey: 'messages',
  describe(message, label = unread) {
    const blocks = Array.isArray(message?.content) ? message.content : [{ type: 'text', text: message?.content ?? '' }];
    const results = blocks.filter(block => block.type === 'tool_result').map(block => block.tool_use_id);
    const prose = [];
    const activity = [];
    for (const block of blocks) {
      if (block.type === 'tool_use') activity.push(callText(block.name, block.input));
      else if (block.type === 'tool_result') {
        const { own, notices } = splitNotices(partsText(block.content, label));
        activity.push(`tool result: ${own}`);
        prose.push(...notices);
      } else if (['text', 'image', 'document'].includes(block.type)) prose.push(block.type === 'text' ? block.text : label(block));
      else if (!['thinking', 'redacted_thinking'].includes(block.type)) activity.push(label(block));
    }
    return {
      kind: results.length ? 'tool' : normalRole(message?.role),
      prose: joinText(prose),
      activity: joinText(activity),
      calls: blocks.filter(block => block.type === 'tool_use').map(block => block.id),
      results
    };
  },
  archiveItem: text => ({ role: 'user', content: [{ type: 'text', text }] }),
  /** Tools that were loaded on demand in these messages. The model only sees such a tool because of them. */
  loadedTools: messages => messages.flatMap(message => (Array.isArray(message?.content) ? message.content : [])).flatMap(block => (block.type === 'tool_result' && Array.isArray(block.content) ? block.content : [block]))
    .filter(part => part?.type === 'tool_reference').map(part => part.tool_name)
};

/** The plan behind a request, or null. Plans are tied to their own app, so nothing about such a request is changed. */
export function planSignIn(headers) {
  if (/^Bearer\s+sk-ant-oat/i.test(headers.authorization ?? '') || /(?:^|,)\s*oauth-/.test(headers['anthropic-beta'] ?? '')) return 'Claude';
  return headers['chatgpt-account-id'] ? 'ChatGPT' : null;
}

export function formatFor(pathname) {
  if (pathname.endsWith('/chat/completions')) return chat;
  if (pathname.endsWith('/responses')) return responses;
  if (pathname.endsWith('/messages')) return anthropic;
  return null;
}

// OpenAI's chat endpoint rejects a few fields that Responses and other vendors accept
// (for example "Unknown parameter: 'reasoning'"). Other providers get their body as sent.
export function normalizeParams(body, pathname, upstream) {
  if (!pathname.endsWith('/chat/completions')) return body;
  if (new URL(upstream).hostname !== 'api.openai.com') return body;
  const { reasoning, thinking, enable_thinking, max_tokens, max_output_tokens, ...rest } = body;
  const effort = rest.reasoning_effort ?? reasoning?.effort;
  const limit = rest.max_completion_tokens ?? max_output_tokens ?? max_tokens;
  if (effort) rest.reasoning_effort = effort;
  if (limit) rest.max_completion_tokens = limit;
  return rest;
}
