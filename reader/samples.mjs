// Made-up documents for the tests, written from scratch so that none has to be kept in the project.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';

/** A zip file without compression, which is all an Office file needs to be. */
export function zip(files) {
  const parts = [];
  const index = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const title = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt32LE(crc32(body), 14);
    head.writeUInt32LE(body.length, 18); head.writeUInt32LE(body.length, 22); head.writeUInt16LE(title.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); head.copy(entry, 16, 14, 28); entry.writeUInt32LE(at, 42);
    parts.push(head, title, body);
    index.push(entry, title);
    at += head.length + title.length + body.length;
  }
  const list = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(index.length / 2, 8); end.writeUInt16LE(index.length / 2, 10); end.writeUInt32LE(list.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, list, end]);
}

/** Each page is either lines of text or a JPEG { data, width, height }, as a scanner makes. */
export function pdf(pages, { locked = false } = {}) {
  const objects = [];
  const add = body => objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'));
  const stream = (head, body) => Buffer.concat([Buffer.from(`<<${head}/Length ${body.length}>>\nstream\n`, 'latin1'), body, Buffer.from('\nendstream')]);
  add('<</Type/Catalog/Pages 2 0 R>>');
  add(`<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, i) => `${4 + i * 3} 0 R`).join(' ')}]>>`);
  add('<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>');
  pages.forEach((page, i) => {
    const id = 4 + i * 3;
    const drawn = page.data ? 'q 612 0 0 792 0 0 cm /P Do Q' : `BT /F 12 Tf 16 TL 72 720 Td ${page.map(line => `(${line.replace(/[()\\]/g, '\\$&')}) Tj T*`).join(' ')} ET`;
    add(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F 3 0 R>>/XObject<</P ${id + 2} 0 R>>>>/Contents ${id + 1} 0 R>>`);
    add(stream('', Buffer.from(drawn, 'latin1')));
    add(page.data ? stream(`/Type/XObject/Subtype/Image/Width ${page.width}/Height ${page.height}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode`, page.data) : 'null');
  });
  if (locked) add(`<</Filter/Standard/V 1/R 2/P -4/O<${'41'.repeat(32)}>/U<${'42'.repeat(32)}>>>`);
  let out = Buffer.from('%PDF-1.4\n', 'latin1');
  const places = objects.map((body, i) => { const at = out.length; out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]); return at; });
  const table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${places.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.concat([out, Buffer.from(`${table}trailer\n<</Size ${objects.length + 1}/Root 1 0 R${locked ? `/Encrypt ${objects.length} 0 R/ID[<${'00'.repeat(16)}><${'00'.repeat(16)}>]` : ''}>>\nstartxref\n${out.length}\n%%EOF`, 'latin1')]);
}

const links = targets => `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${Object.entries(targets).map(([id, target]) => `<Relationship Id="${id}" Type="t" Target="${target}"/>`).join('')}</Relationships>`;
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';

export function word({ picture = null, paragraphs = [] } = {}) {
  const p = (text, look = '') => `<w:p><w:pPr>${look}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const cell = text => `<w:tc>${p(text)}</w:tc>`;
  return zip({
    'word/document.xml': `<?xml version="1.0"?><w:document ${NS}><w:body>${p('Lease agreement', '<w:pStyle w:val="Heading1"/>')}
      <w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t xml:space="preserve">The rent is </w:t></w:r><w:r><w:t>1,450 euro</w:t></w:r><w:r><w:tab/><w:t>a month.</w:t></w:r><w:del><w:r><w:delText>DELETED</w:delText></w:r></w:del></w:p>
      ${p('Keys are returned', '<w:numPr/>')}<w:tbl><w:tr>${cell('Room')}${cell('Size')}</w:tr><w:tr>${cell('Kitchen')}${cell('12 m2')}</w:tr></w:tbl>
      <w:p><mc:AlternateContent><mc:Choice><w:r><w:t>ONCE</w:t></w:r></mc:Choice><mc:Fallback><w:r><w:t>ONCE</w:t></w:r></mc:Fallback></mc:AlternateContent></w:p>
      ${picture ? '<w:p><w:r><a:blip r:embed="pic"/></w:r></w:p>' : ''}${paragraphs.map(text => p(text)).join('')}</w:body></w:document>`,
    'word/_rels/document.xml.rels': links({ pic: 'media/image1.png' }),
    'word/footnotes.xml': `<w:footnotes ${NS}><w:footnote w:type="separator" w:id="0">${p('LINE')}</w:footnote><w:footnote w:id="2">${p('Plus heating')}</w:footnote></w:footnotes>`,
    ...(picture ? { 'word/media/image1.png': picture } : {})
  });
}

export const excel = () => zip({
  'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Orders" r:id="a"/><sheet name="Totals" r:id="b"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': links({ a: 'worksheets/sheet1.xml', b: '/xl/worksheets/sheet2.xml' }),
  'xl/sharedStrings.xml': '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Date</t></si><si><r><t>Pr</t></r><r><t>ice</t></r></si><si><t>Paid</t></si></sst>',
  'xl/styles.xml': '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="0.00 &quot;days&quot;"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>',
  'xl/worksheets/sheet1.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="s"><v>2</v></c></row>
    <row><c r="A2" s="1"><v>46380</v></c><c r="B2"><v>0.10000000000000001</v></c><c r="D2" t="b"><v>1</v></c></row>
    <row><c r="B3" s="2"><v>46380</v></c><c r="C3" t="inlineStr"><is><t>note</t></is></c></row></sheetData></worksheet>`,
  'xl/worksheets/sheet2.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c r="A1" t="str"><f>1+1</f><v>two</v></c></row></sheetData></worksheet>'
});

export const powerpoint = () => {
  const slide = text => `<p:sld ${NS}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  return zip({
    'ppt/presentation.xml': `<p:presentation ${NS}><p:sldIdLst><p:sldId r:id="second"/><p:sldId r:id="first"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': links({ first: 'slides/slide1.xml', second: 'slides/slide2.xml' }),
    'ppt/slides/slide1.xml': slide('Shown last'), 'ppt/slides/slide2.xml': slide('Shown first'),
    'ppt/slides/_rels/slide2.xml.rels': links({ n: '../notesSlides/notesSlide1.xml' }),
    'ppt/notesSlides/notesSlide1.xml': `<p:notes ${NS}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Say hello</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>7</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`
  });
};

export const SCREEN = ['PS C:\\work\\shop> npm test', 'FAIL src/cart.test.ts (4.21 s)', "TypeError: Cannot read properties of undefined (reading 'price')", 'at totalOf (src/cart.ts:48:17)', 'Tests: 1 failed, 37 passed, 38 total'];
export const SCAN = ['INVOICE 2026-0417', 'Customer: Harbour Books, 12 Quay Street', 'Delivered on 3 November 2026', 'Total due: 1,284.50 EUR', 'Please pay within 30 days.'];

/** Pictures with known text, drawn by Windows: a dark screenshot, a scanned page, and black letters on a see-through background. */
export function pictures(folder) {
  const quote = lines => lines.map(line => `'${line.replaceAll("'", "''")}'`).join(',');
  const script = `Add-Type -AssemblyName System.Drawing
function Draw($file, $w, $h, $back, $brush, $font, $size, $x, $y, $step, $lines, $format) {
  $b = New-Object Drawing.Bitmap $w, $h; $g = [Drawing.Graphics]::FromImage($b); $g.Clear($back); $g.TextRenderingHint = 'AntiAliasGridFit'; $f = New-Object Drawing.Font $font, $size
  foreach ($l in $lines) { $g.DrawString($l, $f, $brush, $x, $y); $y += $step }
  $b.Save($file, $format); $g.Dispose(); $b.Dispose() }
$png = [Drawing.Imaging.ImageFormat]::Png
Draw '${join(folder, 'screen.png')}' 1100 260 ([Drawing.Color]::FromArgb(12,12,12)) ([Drawing.Brushes]::Gainsboro) 'Consolas' 15 10 10 38 @(${quote(SCREEN)}) $png
Draw '${join(folder, 'scan.jpg')}' 1275 1650 ([Drawing.Color]::White) ([Drawing.Brushes]::Black) 'Times New Roman' 26 120 150 80 @(${quote(SCAN)}) ([Drawing.Imaging.ImageFormat]::Jpeg)
Draw '${join(folder, 'clear.png')}' 900 200 ([Drawing.Color]::Transparent) ([Drawing.Brushes]::Black) 'Segoe UI' 24 20 40 60 @('Black letters on nothing') $png
Draw '${join(folder, 'dot.png')}' 8 8 ([Drawing.Color]::Red) ([Drawing.Brushes]::Black) 'Segoe UI' 8 0 0 1 @() $png`;
  writeFileSync(join(folder, 'draw.ps1'), script);
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(folder, 'draw.ps1')]);
  return Object.fromEntries(['screen.png', 'scan.jpg', 'clear.png', 'dot.png'].map(name => [name.split('.')[0], readFileSync(join(folder, name))]));
}
