const API_KEY = process.env.SCALEDOWN_API_KEY?.trim();
const API_BASE = new URL(process.env.SCALEDOWN_API_BASE_URL || 'https://api.scaledown.ai/v1');
const CHAT_URL = new URL('chat/completions', `${API_BASE.href.replace(/\/+$/, '')}/`);
const COMPRESS_URL = new URL('/compress/raw/', API_BASE.origin);

if (!API_KEY) {
  console.error('ScaleDown key is missing. Fill SCALEDOWN_API_KEY in .env and run this again.');
  process.exit(1);
}

async function post(url, payload) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': API_KEY
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
    redirect: 'manual'
  });

  if (!response.ok) return { ok: false, status: response.status };
  try {
    return { ok: true, status: response.status, data: await response.json() };
  } catch {
    return { ok: false, status: response.status };
  }
}

async function check(label, url, payload, validate) {
  try {
    const result = await post(url, payload);
    const valid = result.ok && validate(result.data);
    console.log(`${label}: ${valid ? 'PASS' : `FAIL (HTTP ${result.status})`}`);
    if (!valid) process.exitCode = 1;
  } catch {
    console.log(`${label}: FAIL (network error)`);
    process.exitCode = 1;
  }
}

await check('compress', COMPRESS_URL, {
  context: 'A local test gateway keeps the latest prompt and compacts older history.',
  prompt: 'Preserve the key facts in this sample context.',
  scaledown: { rate: 'auto' }
}, data => Array.isArray(data.results)
  ? data.results.some(result => result?.success && typeof result.compressed_prompt === 'string')
  : Boolean((data.results ?? data).success) && typeof (data.results ?? data).compressed_prompt === 'string');

await check('summarize', CHAT_URL, {
  model: 'summarize',
  messages: [{ role: 'user', content: 'The gateway runs on loopback and forwards GPT requests to OpenAI.' }],
  max_tokens: 128,
  stream: false
}, data => typeof data.choices?.[0]?.message?.content === 'string');

await check('toolcall', CHAT_URL, {
  model: 'toolcall',
  messages: [{ role: 'user', content: 'Make one echo call with the text sample.' }],
  tools: [{
    type: 'function',
    function: {
      name: 'echo',
      description: 'Echo the supplied text.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false
      }
    }
  }],
  stream: false
}, data => Array.isArray(data.choices?.[0]?.message?.tool_calls)
  && data.choices[0].message.tool_calls.length === 1);
