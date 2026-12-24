import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// A throwaway profile, so these tests can never touch the real ZCode settings.
const home = await mkdtemp(join(tmpdir(), 'scaledown-documents-'));
process.env.USERPROFILE = home;
process.env.GATEWAY_ROUTES_PATH = join(home, 'routes.json');
const { lift } = await import('./attachments.mjs');
const { createDocuments, listPages, parsePages, rankPages } = await import('./documents.mjs');
const { ReadError } = await import('./reader.mjs');
const { createGatewayServer, loadConfig } = await import('./server.mjs');

const quiet = { info() {}, warn() {}, error() {} };
const servers = [];
const listen = async server => { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); servers.push(server); return server.address().port; };
after(async () => { for (const server of servers) { server.closeAllConnections(); server.close(); } await rm(home, { recursive: true, force: true }); });

/** A made-up book: every page has its number, some filler and a few facts. */
const facts = { 12: 'The notice period is ninety days.', 57: 'Parking costs 80 euro a month.' };
const book = (total, each = 2000) => Array.from({ length: total }, (_, i) => ({ number: i + 1, text: `Page number ${i + 1}. ${facts[i + 1] ?? ''} ${'Nothing special happens here. '.repeat(each / 30)}`, scanned: false }));
const bookReader = (pages, kind = 'pdf', unit = 'page') => ({ available: true, async read({ path, from = 1, to }) {
  if (path?.endsWith('missing.pdf')) throw new ReadError('There is no file at that path.');
  return { kind, unit, total: pages.length, pages: pages.filter(page => page.number >= from && page.number <= to) };
} });
const make = (pages, { answer = 'yes', reply = 'SHORT', kind, unit } = {}) => {
  const sent = [];
  let asked = 0;
  const config = { ...loadConfig({ SCALEDOWN_API_KEY: 'k', SCALEDOWN_RETRY_DELAY_MS: '1', SCALEDOWN_RETRIES: '0' }), shrinkDocuments: answer };
  const fetchImpl = async (_url, { body }) => { sent.push(JSON.parse(body)); return reply === null ? new Response('{}', { status: 500 }) : Response.json({ results: { success: true, compressed_prompt: reply } }); };
  return { sent, config, asked: () => asked, documents: createDocuments({ reader: bookReader(pages, kind, unit), config, fetchImpl, logger: quiet, onLong: () => { asked += 1; } }) };
};
const PATH = 'C:\\docs\\lease.pdf';

test('page numbers can be written in the usual ways', () => {
  assert.deepEqual([parsePages('3'), parsePages('2-4, 7'), parsePages('5 to 6'), parsePages(''), parsePages(undefined)], [[3], [2, 3, 4, 7], [5, 6], null, null]);
  for (const bad of ['x', '0', '5-2', '1;2']) assert.throws(() => parsePages(bad), /Give pages/);
  assert.equal(listPages([1, 2, 3, 7, 9, 10]), '1-3, 7, 9-10');
});

test('a short document arrives whole and can be recognised later in the chat', async () => {
  const { documents, sent } = make(book(3));
  const text = await documents.answer({ path: PATH, question: 'What is the notice period?' });
  assert.match(text, /^\[File "lease\.pdf", pages 1-3 of 3\. Here is its text:\n--- page 1 ---\n/);
  assert.equal(lift(text, ({ name }) => `<${name}>`), '<lease.pdf>');
  assert.equal(sent.length, 0);
  assert.equal(await make([{ number: 1, text: 'Only page' }]).documents.answer({ path: PATH }), '[File "lease.pdf". Here is its text:\nOnly page\n(end of file)]');
});

test('a long document: the pages asked for, the ones that fit the question, or the beginning', async () => {
  const { documents, sent, asked } = make(book(100), { answer: 'ask' });
  const some = await documents.answer({ path: PATH, pages: '57-58' });
  assert.match(some, /pages 57-58 of 100[\s\S]*Parking costs 80 euro/);
  const best = await documents.answer({ path: PATH, question: 'How much does parking cost?' });
  assert.match(best, /fit the question best/);
  assert.match(best, /Parking costs 80 euro/);
  assert.ok(best.length < 20000);
  assert.match(best, /\nNot shown: pages .*Ask for them with "pages"\.$/);
  const start = await documents.answer({ path: PATH });
  assert.match(start, /this is the beginning/);
  assert.ok(start.length < 42000 && /Page number 1\./.test(start));
  assert.match(await documents.answer({ path: PATH, question: 'xylophone?' }), /these are the first ones/);
  assert.equal(sent.length, 0, 'nothing leaves this PC before a yes');
  assert.ok(asked() >= 1);
  assert.match(await documents.answer({ path: PATH, pages: '400' }), /has 100 pages, so there is no page 400/);
});

test('after a yes a long document is shortened with the question itself, and an outage costs nothing', async () => {
  const pages = book(30);
  pages[3].text += ' key sk-abcdefghijklmnopqrstuvwxyz';
  const { documents, sent, asked } = make(pages);
  assert.match(await documents.answer({ path: PATH, question: 'What is the notice period?' }), /shortened to what the question needs[\s\S]*\nSHORT\n/);
  assert.ok(sent.length > 0 && sent.every(call => call.prompt === 'What is the notice period?'));
  assert.doesNotMatch(JSON.stringify(sent), /sk-abc/);
  assert.equal(asked(), 0);
  assert.match(await make(book(30), { reply: null }).documents.answer({ path: PATH, question: 'What is the notice period?' }), /fit the question best[\s\S]*ninety days/);
  const no = make(book(30), { answer: 'no' });
  await no.documents.answer({ path: PATH, question: 'What is the notice period?' });
  assert.equal(no.sent.length, 0);
});

test('says which text was recognised, and names slides and sheets as such', async () => {
  assert.match(await make([{ number: 1, text: 'Total 41', scanned: true }], { kind: 'picture', unit: 'picture' }).documents.answer({ path: 'C:\\a\\shot.png' }), /^\[Picture "shot\.png"\. Its text was recognised from a picture and may contain mistakes\. Here is its text:\nTotal 41/);
  assert.match(await make([{ number: 1, text: 'a', name: 'Orders' }, { number: 2, text: 'b', name: 'Totals' }], { kind: 'excel', unit: 'part' }).documents.answer({ path: 'C:\\a\\b.xlsx' }), /--- part 2 \(Totals\) ---\nb/);
  assert.match(await make([{ number: 1, text: '' }]).documents.answer({ path: PATH }), /no readable text/);
  assert.equal(rankPages([{ number: 1, text: 'prices' }, { number: 2, text: 'none' }], 'What is the price?')[0].number, 1);
});

test('the tool works from start to finish, over the standard protocol', async () => {
  const gateway = createGatewayServer(loadConfig({}), globalThis.fetch, quiet, () => null, { reader: bookReader(book(3)) });
  const port = await listen(gateway);
  const child = spawn(process.execPath, [fileURLToPath(new URL('./mcp.mjs', import.meta.url))], { env: { ...process.env, GATEWAY_PORT: String(port) }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', line => { const message = JSON.parse(line); waiting.get(message.id)?.(message); });
  const ask = (id, method, params) => new Promise(resolve => { waiting.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  try {
    const { result } = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.deepEqual([result.protocolVersion, result.serverInfo.name], ['2025-06-18', 'thriftypiggy']);
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const { tools } = (await ask(2, 'tools/list')).result;
    assert.deepEqual(tools.map(tool => tool.name), ['read_document']);
    assert.ok(JSON.stringify(tools).length < 1100, 'small, because it is part of every request');
    const read = await ask(3, 'tools/call', { name: 'read_document', arguments: { path: '/c/docs/lease.pdf', pages: '2' } });
    assert.match(read.result.content[0].text, /page 2 of 3[\s\S]*Page number 2/);
    const missing = await ask(4, 'tools/call', { name: 'read_document', arguments: { path: 'C:\\docs\\missing.pdf' } });
    assert.deepEqual(missing.result, { content: [{ type: 'text', text: 'There is no file at that path.' }], isError: true });
    assert.equal((await ask(5, 'resources/list')).error.code, -32601);
    assert.deepEqual((await ask(6, 'ping')).result, {});
  } finally { child.kill(); }
});

test('the Documents page: upload, question, and the answer that settles it', async () => {
  const config = loadConfig({ SCALEDOWN_API_KEY: 'k' });
  const base = `http://127.0.0.1:${await listen(createGatewayServer(config, globalThis.fetch, quiet, () => null, { reader: bookReader(book(100)), settingsPath: join(home, 'settings.json'), alertsPath: join(home, 'alerts.json') }))}`;
  const post = (path, body, headers) => fetch(`${base}/api/${path}`, { method: 'POST', headers: { 'x-scaledown-app': '1', ...headers }, body });
  const shown = await (await post('documents/read', Buffer.from('%PDF-'), { 'x-file-name': encodeURIComponent('Übersicht 1.pdf') })).json();
  assert.deepEqual([shown.name, shown.total, shown.pages.length], ['Übersicht 1.pdf', 100, 100]);
  assert.ok(shown.tokens > 1000);
  assert.equal((await fetch(`${base}/api/documents/read`, { method: 'POST', body: 'x' })).status, 403, 'not from a website');

  const question = JSON.stringify({ path: PATH, question: 'notice period' });
  await post('documents/ask', question);
  await post('documents/ask', question);
  const notices = async () => (await (await fetch(`${base}/api/notices`)).json()).notices;
  assert.deepEqual((await notices()).map(notice => [notice.kind, notice.view]), [['question', 'documents']]);
  await fetch(`${base}/api/settings`, { method: 'PUT', headers: { 'x-scaledown-app': '1' }, body: '{"shrinkDocuments":"no"}' });
  await post('documents/ask', question);
  assert.deepEqual(await notices(), []);
  assert.equal((await post('documents/ask', JSON.stringify({ path: PATH, pages: 'x' }))).status, 422);
});
