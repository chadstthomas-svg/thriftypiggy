// The document tool for AI apps: a small MCP server that passes questions on to the running gateway.
// Apps start it themselves. It has exactly one tool, because every tool takes up room in every request.
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { GATEWAY_ORIGIN } from './routing.mjs';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const TOOL = {
  name: 'read_document',
  title: 'Read a document',
  description: 'Reads a PDF, Word, Excel, PowerPoint, HTML, CSV or text file, or the text in a picture or scan, on this PC. A long file comes in parts: give a question to get what matters for it, or pages to read on.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Full path of the file' },
      question: { type: 'string', description: 'What you want to know from it' },
      pages: { type: 'string', description: 'Pages, slides or parts, such as 3 or 5-9' }
    },
    required: ['path']
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
};
const say = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

/** Models also write paths the way Git Bash, WSL and links do. */
const windowsPath = path => resolve(path.trim().replace(/^file:\/{3}/i, '').replace(/^\/(?:mnt\/)?([a-z])\//i, '$1:/'));

async function read({ path, question, pages } = {}) {
  if (typeof path !== 'string' || !path.trim()) throw new Error('Give the path of the file.');
  const ask = () => fetch(`${GATEWAY_ORIGIN}/api/documents/ask`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-scaledown-app': '1' }, signal: AbortSignal.timeout(120000),
    body: JSON.stringify({ path: windowsPath(path), ...(question ? { question: String(question) } : {}), ...(pages ? { pages: String(pages) } : {}) })
  });
  let response;
  for (let attempt = 0; ; attempt += 1) {
    try { response = await ask(); if (response.status !== 503) break; } catch (error) {
      if (error.name === 'TimeoutError') throw new Error('Reading this file took too long. Ask for fewer pages.');
    }
    // It may just be starting or restarting.
    if (attempt === 8) throw new Error('The app that reads documents is not running. Start it from the Start menu, then try again.');
    await new Promise(done => setTimeout(done, 500));
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error?.message ?? 'This file could not be read.');
  return body.text;
}

async function answer({ id, method, params }) {
  if (id === undefined || id === null) return; // a notification
  if (method === 'initialize') {
    const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    return say({ id, result: { protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[1], capabilities: { tools: {} }, serverInfo: { name: 'thriftypiggy', title: 'ThriftyPiggy documents', version } } });
  }
  if (method === 'ping') return say({ id, result: {} });
  if (method === 'tools/list') return say({ id, result: { tools: [TOOL] } });
  if (method !== 'tools/call') return say({ id, error: { code: -32601, message: 'Method not found' } });
  if (params?.name !== TOOL.name) return say({ id, error: { code: -32602, message: 'Unknown tool' } });
  try { say({ id, result: { content: [{ type: 'text', text: await read(params.arguments) }] } }); } catch (error) {
    say({ id, result: { content: [{ type: 'text', text: error.message }], isError: true } });
  }
}

createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return say({ id: null, error: { code: -32700, message: 'Parse error' } }); }
  void answer(message ?? {});
});
