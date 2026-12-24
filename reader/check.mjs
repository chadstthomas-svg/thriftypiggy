// Reads made-up documents of every kind with the real reader and compares the text with what went in.
//   npm run test:reader
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReader } from '../reader.mjs';
import { excel, pdf, pictures, powerpoint, SCAN, SCREEN, word, zip } from './samples.mjs';

const folder = mkdtempSync(join(tmpdir(), 'document-reader-'));
const reader = createReader({ exe: process.argv[2] ?? fileURLToPath(new URL('../dist-debug/DocumentReader.exe', import.meta.url)) });
const read = (data, name, more) => reader.read({ data, name, ...more });
const all = document => document.pages.map(page => page.text).join('\n');
const check = async (name, work) => { try { const note = await work(); console.log('PASS', name, note ?? ''); } catch (error) { process.exitCode = 1; console.log('FAIL', name, error.message); } };
/** The share of words that came back right; recognised text is rarely perfect. */
const right = (text, lines) => { const got = new Set(text.split(/\s+/)); const want = lines.join(' ').split(/\s+/); return want.filter(word => got.has(word)).length / want.length; };
const picture = pictures(folder);

await check('PDF text is exact, page by page', async () => {
  const file = pdf([['Contract no. 4471', 'Notice period: 90 days (written)'], ['Second page of the contract is here'], ['Third page of the contract is here']]);
  const document = await read(file, 'a.pdf');
  assert.equal(document.total, 3); assert.equal(document.unit, 'page');
  assert.match(document.pages[0].text, /Contract no\. 4471\s+Notice period: 90 days \(written\)/);
  assert.equal(document.pages[0].scanned, false);
  const part = await read(file, 'a.pdf', { from: 2, to: 2 });
  assert.deepEqual(part.pages.map(page => page.number), [2]); assert.equal(part.total, 3);
});
await check('scanned PDF is recognised and marked', async () => {
  const document = await read(pdf([['This page has its own text and needs no recognition.'], { data: picture.scan, width: 1275, height: 1650 }]), 'b.pdf');
  assert.deepEqual(document.pages.map(page => page.scanned), [false, true]);
  const share = right(document.pages[1].text, SCAN); assert.ok(share > 0.9, document.pages[1].text);
  return `${Math.round(share * 100)}% of words`;
});
await check('screenshot', async () => {
  const document = await read(picture.screen, 'x.png');
  const share = right(all(document), SCREEN); assert.ok(share > 0.8, all(document));
  assert.match(all(document), /reading 'price'\)/, 'a line cut in two is put back together');
  return `${Math.round(share * 100)}% of words\n${all(document).replace(/^/gm, '       ')}`;
});
await check('letters on a see-through background', async () => assert.match(all(await read(picture.clear, 'x.png')), /Black letters on nothing/));
await check('a tiny picture has no text', async () => assert.equal(all(await read(picture.dot, 'x.png')), ''));
await check('Word: headings, lists, tables, notes, pictures', async () => {
  const text = all(await read(word({ picture: picture.scan }), 'c.docx'));
  for (const part of ['# Lease agreement', 'The rent is 1,450 euro\ta month.', '- Keys are returned', 'Room | Size\nKitchen | 12 m2', '[footnote 2] Plus heating', 'Total due']) assert.ok(text.includes(part), `${part} in:\n${text}`);
  assert.ok(!/DELETED|LINE/.test(text)); assert.equal(text.match(/ONCE/g).length, 1);
});
await check('Word: a long text comes in parts without losing any', async () => {
  const paragraphs = Array.from({ length: 300 }, (_, i) => `Paragraph ${i} ${'talks about the harbour. '.repeat(4)}`);
  const document = await read(word({ paragraphs }), 'd.docx');
  assert.ok(document.total > 5); assert.equal(all(document).match(/Paragraph \d+ /g).length, 300);
});
await check('Excel: dates, empty cells, several sheets', async () => {
  const document = await read(excel(), 'e.xlsx');
  assert.deepEqual(document.pages.map(page => [page.name, page.text]), [['Orders', 'Date\tPrice\t\tPaid\n2026-12-24\t0.1\t\tTRUE\n\t46380\tnote'], ['Totals', 'two']]);
});
await check('PowerPoint: order of slides, notes', async () => assert.deepEqual((await read(powerpoint(), 'f.pptx')).pages.map(page => page.text), ['Shown first\nNotes: Say hello', 'Shown last']));
await check('HTML and old text files', async () => {
  assert.equal(all(await read(Buffer.from('<html><head><title>no</title></head><body><h1>Prices</h1><script>bad()</script><p>Tea &amp; cake<br>4&nbsp;euro</p><table><tr><td>a</td><td>b</td></tr></table></body>'), 'g.html')), 'Prices\nTea & cake\n4\u00a0euro\na | b');
  assert.equal(all(await read(Buffer.from('Caf\xe9 \x80 5', 'latin1'), 'h.txt')), 'Café € 5');
});
await check('says what is wrong with a file', async () => {
  const cases = [
    [pdf([['Secret']], { locked: true }), 'x.pdf', /password/], [Buffer.from('%PDF-1.7 broken'), 'x.pdf', /could not be read/], [Buffer.from('\xD0\xCF\x11\xE0 old', 'latin1'), 'x.doc', /old or password/],
    [Buffer.concat([picture.screen.subarray(0, 60)]), 'x.png', /damaged|could not be read/], [zip({ 'a.txt': 'x' }), 'x.zip', /cannot be read/], [Buffer.from('KEY=1'), '.env', /cannot be read/], [Buffer.alloc(0), 'x.pdf', /empty/]
  ];
  for (const [data, name, reason] of cases) await assert.rejects(read(data, name), error => { assert.match(error.message, reason, name); return true; });
  // Something that asks for a file outside the document must get nothing.
  await assert.rejects(read(zip({ 'word/document.xml': '<!DOCTYPE d [<!ENTITY x SYSTEM "file:///C:/Windows/win.ini">]><d>&x;</d>' }), 'x.docx'));
});
await check('opens documents only, and only on this PC', async () => {
  writeFileSync(join(folder, 'real.txt'), 'found it'); writeFileSync(join(folder, '.env'), 'KEY=1'); writeFileSync(join(folder, 'keys.json'), '{}');
  assert.equal(all(await reader.read({ path: join(folder, 'real.txt') })), 'found it');
  for (const path of [join(folder, '.env'), join(folder, 'keys.json'), join(folder, 'missing.pdf'), '\\\\server\\share\\a.pdf', '//server/share/a.pdf', '\\\\?\\C:\\a.pdf', 'a.pdf', `${join(folder, '.env')}:a.txt`, 'https://example.com/a.pdf']) await assert.rejects(reader.read({ path }), error => error.constructor.name === 'ReadError' && !/could not be read/.test(error.message), path);
});
await check('still works after a file that made it give up', async () => {
  await assert.rejects(read(zip({ 'word/document.xml': 'not xml' }), 'x.docx'));
  assert.equal(all(await read(Buffer.from('fine'), 'x.txt')), 'fine');
});
reader.stop();
