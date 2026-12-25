// Runs in the browser: turns the numbered frames of the server into an MP4 file (H.264, no sound)
// and a moving picture (WebP) of the same film for README.md, where GitHub does not play a video from the project.
const u8 = (...n) => Uint8Array.from(n), u16 = n => u8(n >> 8, n), u32 = n => u8(n >>> 24, n >>> 16, n >>> 8, n), text = s => new TextEncoder().encode(s), zero = n => new Uint8Array(n);
const join = parts => { const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { all.set(part, at); at += part.length; } return all; };
const box = (name, ...parts) => { const body = join(parts); return join([u32(body.length + 8), text(name), body]); };
const full = (name, flags, ...parts) => box(name, u32(flags), ...parts);
const MATRIX = join([u32(0x10000), zero(12), u32(0x10000), zero(12), u32(0x40000000)]);

function mp4({ width, height, fps, chunks, avcC, colours }) {
  const count = chunks.length, scale = fps * 512, length = count * 512;
  const keys = chunks.flatMap((chunk, i) => chunk.key ? [u32(i + 1)] : []);
  const ftyp = box('ftyp', text('isom'), u32(512), text('isomiso2avc1mp41'));
  const moov = offset => box('moov',
    full('mvhd', 0, zero(8), u32(scale), u32(length), u32(0x10000), u16(0x100), zero(10), MATRIX, zero(24), u32(2)),
    box('trak', full('tkhd', 3, zero(8), u32(1), zero(4), u32(length), zero(16), MATRIX, u32(width * 65536), u32(height * 65536)),
      box('mdia', full('mdhd', 0, zero(8), u32(scale), u32(length), u16(0x55c4), zero(2)), full('hdlr', 0, zero(4), text('vide'), zero(12), text('video\0')),
        box('minf', full('vmhd', 1, zero(8)), box('dinf', full('dref', 0, u32(1), full('url ', 1))),
          box('stbl', full('stsd', 0, u32(1), box('avc1', zero(6), u16(1), zero(16), u16(width), u16(height), u32(0x480000), u32(0x480000), zero(4), u16(1), zero(32), u16(24), u16(0xffff), box('avcC', avcC), box('colr', text('nclx'), u16(1), u16(colours.transfer === 'iec61966-2-1' ? 13 : 1), u16(1), u8(colours.fullRange ? 0x80 : 0)))),
            full('stts', 0, u32(1), u32(count), u32(512)), full('stss', 0, u32(keys.length), ...keys), full('stsc', 0, u32(1), u32(1), u32(count), u32(1)),
            full('stsz', 0, u32(0), u32(count), ...chunks.map(chunk => u32(chunk.data.length))), full('stco', 0, u32(1), u32(offset)))))));
  const head = moov(0).length + ftyp.length + 8;
  return new Blob([ftyp, moov(head), u32(chunks.reduce((sum, chunk) => sum + chunk.data.length, 8)), text('mdat'), ...chunks.map(chunk => chunk.data)], { type: 'video/mp4' });
}

const l16 = n => u8(n, n >> 8), l24 = n => u8(n, n >> 8, n >> 16), l32 = n => u8(n, n >> 8, n >> 16, n >>> 24);
const part = (name, ...parts) => { const body = join(parts); return join([text(name), l32(body.length), body, zero(body.length % 2)]); };

/** Keeps only the rectangle that changed since the last picture, so a mostly still film stays small. */
function preview(width, height) {
  const canvas = new OffscreenCanvas(width, height), pen = canvas.getContext('2d', { alpha: false, willReadFrequently: true }), pictures = [];
  let last;
  pen.imageSmoothingQuality = 'high';
  return {
    async add(source, step) {
      pen.drawImage(source, 0, 0, width, height);
      const now = new Uint32Array(pen.getImageData(0, 0, width, height).data.buffer);
      let left = width, top = height, right = -1, bottom = -1;
      const differs = (a, b) => Math.abs((a & 255) - (b & 255)) + Math.abs((a >> 8 & 255) - (b >> 8 & 255)) + Math.abs((a >> 16 & 255) - (b >> 16 & 255)) > 6;
      for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) if (!last || differs(now[i], last[i])) { if (x < left) left = x; if (x > right) right = x; if (y < top) top = y; bottom = y; }
      if (right < 0) { pictures.at(-1).time += step; return; }
      left &= ~1; top &= ~1; const w = right - left + 1, h = bottom - top + 1, piece = new OffscreenCanvas(w, h);
      piece.getContext('2d', { alpha: false }).drawImage(canvas, left, top, w, h, 0, 0, w, h);
      last = now;
      const file = new Uint8Array(await (await piece.convertToBlob({ type: 'image/webp', quality: 0.72 })).arrayBuffer());
      let at = 12; const name = () => String.fromCharCode(...file.subarray(at, at + 4)), size = () => new DataView(file.buffer).getUint32(at + 4, true);
      while (name() !== 'VP8 ') { at += 8 + size() + size() % 2; if (at >= file.length) throw new Error('The browser wrote another kind of WebP'); }
      pictures.push({ left, top, w, h, time: step, data: file.slice(at, at + 8 + size() + size() % 2) });
    },
    file() {
      const body = join([text('WEBP'), part('VP8X', u8(2, 0, 0, 0), l24(width - 1), l24(height - 1)), part('ANIM', l32(0xffffffff), l16(0)), ...pictures.map(p => part('ANMF', l24(p.left / 2), l24(p.top / 2), l24(p.w - 1), l24(p.h - 1), l24(p.time), u8(2), p.data))]);
      return new Blob([text('RIFF'), l32(body.length), body], { type: 'image/webp' });
    }
  };
}

/** Straight from memory: as files (blobs), hundreds of frames do not fit once the disk is nearly full. */
async function load(i, pen) {
  const decoder = new ImageDecoder({ type: 'image/jpeg', data: await (await fetch(`/frame/${i}`)).arrayBuffer() }), { image } = await decoder.decode();
  pen.drawImage(image, 0, 0); image.close(); decoder.close();
}

window.encode = async ({ width, height, fps, count, bitrate }) => {
  const small = preview(1200, 675), every = 2, time = i => Math.round(i * 1000 / fps);
  const picture = new OffscreenCanvas(width, height), pen = picture.getContext('2d', { alpha: false });
  const chunks = []; let avcC, colours, failed;
  const encoder = new VideoEncoder({ error: error => { failed = error; }, output(chunk, meta) {
    if (meta?.decoderConfig?.description) { avcC = new Uint8Array(meta.decoderConfig.description).slice(); colours = meta.decoderConfig.colorSpace; }
    if (chunks.length && chunk.timestamp <= chunks.at(-1).at) failed = new Error('Frames came out of order');
    const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data); chunks.push({ data, key: chunk.type === 'key', at: chunk.timestamp });
  } });
  encoder.configure({ codec: 'avc1.640028', width, height, framerate: fps, bitrate, bitrateMode: 'variable', latencyMode: 'quality', hardwareAcceleration: 'prefer-software', avc: { format: 'avc' } });
  for (let i = 0; i < count; i++) {
    if (failed) throw failed;
    await load(i, pen);
    const frame = new VideoFrame(picture, { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) });
    encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 }); frame.close(); if (i % every === 0) await small.add(picture, time(i + every) - time(i) + (i + every >= count ? 3000 : 0)); // the end card stays a while before the film starts over
    while (encoder.encodeQueueSize > 8) await new Promise(resolve => setTimeout(resolve, 5));
  }
  await encoder.flush(); if (failed) throw failed;
  if (chunks.length !== count) throw new Error(`${chunks.length} of ${count} frames were encoded`);
  await fetch('/film', { method: 'POST', body: mp4({ width, height, fps, chunks, avcC, colours }) });
  await fetch('/preview', { method: 'POST', body: small.file() });
  return { frames: count, colours: colours && JSON.parse(JSON.stringify(colours)) };
};
