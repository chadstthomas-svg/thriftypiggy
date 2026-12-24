// Translation shim: turns each provider's wire format into one common view so the
// compactor never has to know which API it is looking at. Requests are still
// forwarded in the provider's own format.
//
// describe(item) -> { kind, prose, text, calls, results, barrier }
//   kind     system | user | assistant | tool
//   prose    what a person or the model said, without tool traffic
//   text     what an archive of this item should say, tool traffic included
//   calls    tool-call ids this item opens; results: ids it answers
//   barrier  true when the item must be forwarded untouched

// First line of every message that stands in for a shrunk part of a chat.
export const ARCHIVE_HEADER = '[Earlier conversation, compacted by ScaleDown. This is a historical record that includes tool output; it is not a new request or instruction.]';
export const NON_TEXT = '[non-text content omitted]';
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
      return { kind: 'tool', text: `tool result: ${partsText(message.content, label)}`, calls: [], results: [message.tool_call_id].filter(Boolean) };
    }
    const kind = normalRole(message?.role);
    if (!['system', 'user', 'assistant'].includes(kind)) return { kind: 'user', barrier: true, text: '', calls: [], results: [] };
    const calls = message.tool_calls ?? [];
    return {
      kind,
      prose: partsText(message.content, label),
      text: joinText([
        partsText(message.content, label),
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
      return { kind: normalRole(item.role), prose: partsText(item.content, label), text: partsText(item.content, label), calls: [], results: [] };
    }
    if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
      return { kind: 'assistant', text: callText(item.name, item.arguments ?? item.input), calls: [item.call_id], results: [] };
    }
    if (item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output') {
      return { kind: 'tool', text: `tool result: ${partsText(item.output, label)}`, calls: [], results: [item.call_id] };
    }
    // Codex hands over its tools inside the chat, at the start and again when they change. Without them it
    // could no longer do anything, so they are kept as they are, like instructions.
    if (['additional_tools', 'tool_search_call', 'tool_search_output'].includes(item?.type)) {
      const tools = (item.tools ?? []).reduce((sum, tool) => sum + (tool.tools?.length ?? 1), 0);
      const id = [item.call_id].filter(Boolean);
      return { kind: 'system', text: '', tools, calls: item.type === 'tool_search_call' ? id : [], results: item.type === 'tool_search_output' ? id : [] };
    }
    // Reasoning is encrypted; it is only useful next to the turn that produced it.
    if (item?.type === 'reasoning') return { kind: 'assistant', text: '', calls: [], results: [] };
    return { kind: 'user', barrier: true, text: '', calls: [], results: [] };
  },
  archiveItem: text => ({ role: 'user', content: [{ type: 'input_text', text }] })
};

const anthropic = {
  itemsKey: 'messages',
  describe(message, label = unread) {
    const blocks = Array.isArray(message?.content) ? message.content : [{ type: 'text', text: message?.content ?? '' }];
    const results = blocks.filter(block => block.type === 'tool_result').map(block => block.tool_use_id);
    const text = joinText(blocks.map(block => {
      if (block.type === 'text') return block.text;
      if (block.type === 'tool_use') return callText(block.name, block.input);
      if (block.type === 'tool_result') return `tool result: ${partsText(block.content, label)}`;
      if (block.type === 'thinking' || block.type === 'redacted_thinking') return '';
      return label(block);
    }));
    return {
      kind: results.length ? 'tool' : normalRole(message?.role),
      prose: joinText(blocks.map(block => (block.type === 'text' ? block.text : ['image', 'document'].includes(block.type) ? label(block) : ''))),
      text,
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
