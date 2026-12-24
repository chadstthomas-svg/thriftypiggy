// Renders the SVG artwork to app.ico, tray.ico (running), tray-off.ico (stopped) and PNGs.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const { Resvg } = createRequire(new URL('ui/package.json', root))('@resvg/resvg-js');
const read = name => readFileSync(new URL(`assets/${name}`, root), 'utf8');
const draw = (svg, size) => new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render();

// Windows reads small icon frames most reliably as 32-bit bitmaps; 256 px is stored as PNG.
function frame(svg, size) {
  const image = draw(svg, size);
  if (size === 256) return image.asPng();
  const { pixels } = image; // premultiplied RGBA
  const mask = Math.ceil(size / 32) * 4 * size;
  const out = Buffer.alloc(40 + size * size * 4 + mask);
  out.writeUInt32LE(40, 0); out.writeInt32LE(size, 4); out.writeInt32LE(size * 2, 8);
  out.writeUInt16LE(1, 12); out.writeUInt16LE(32, 14);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const from = (y * size + x) * 4;
      const to = 40 + ((size - 1 - y) * size + x) * 4;
      const alpha = pixels[from + 3];
      const plain = value => (alpha ? Math.min(255, Math.round((value * 255) / alpha)) : 0);
      out[to] = plain(pixels[from + 2]); out[to + 1] = plain(pixels[from + 1]); out[to + 2] = plain(pixels[from]); out[to + 3] = alpha;
    }
  }
  return out;
}

function ico(pick, sizes) {
  const frames = sizes.map(size => frame(pick(size), size));
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2); header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((size, index) => {
    const at = 6 + index * 16;
    header[at] = size % 256; header[at + 1] = size % 256;
    header.writeUInt16LE(1, at + 4); header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(frames[index].length, at + 8); header.writeUInt32LE(offset, at + 12);
    offset += frames[index].length;
  });
  return Buffer.concat([header, ...frames]);
}

const big = read('savings.svg');
const small = read('savings-small.svg');
const off = small.replaceAll('#1d7a51', '#6b7280').replace('#ffd15c', '#d1d5db');
const save = (name, data) => writeFileSync(new URL(`assets/${name}`, root), data);
save('app.ico', ico(size => (size <= 32 ? small : big), [16, 20, 24, 32, 40, 48, 64, 128, 256]));
save('tray.ico', ico(() => small, [16, 20, 24, 32, 40, 48]));
save('tray-off.ico', ico(() => off, [16, 20, 24, 32, 40, 48]));
save('savings.png', draw(big, 512).asPng());
if (process.argv[2]) {
  // Contact sheet for checking legibility.
  const cell = (svg, size, x) => `<image x="${x}" y="${(280 - size * 1) / 2}" width="${size}" height="${size}" href="data:image/png;base64,${draw(svg, size).asPng().toString('base64')}"/>`;
  writeFileSync(process.argv[2], draw(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 760 280"><rect width="760" height="280" fill="#e9ebe4"/><rect x="540" width="220" height="280" fill="#1c1c1c"/>${cell(big, 256, 12)}${cell(big, 64, 290)}${cell(big, 48, 370)}${cell(small, 32, 435)}${cell(small, 24, 480)}${cell(small, 16, 515)}${cell(small, 32, 560)}${cell(small, 24, 610)}${cell(small, 16, 650)}${cell(off, 24, 690)}</svg>`, 1520).asPng());
}
