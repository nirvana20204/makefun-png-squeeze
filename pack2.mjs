// The squeeze: choose the colour type the image earns (grey, palette, RGB or RGBA), filter every row by the
// filter that leaves the least to compress (chosen per row, not one filter throughout), and deflate the result
// at the smallest zlib setting the data allows. Lossless: every channel of every pixel decodes as it came.
//
// Derived from make.fun's fixed-paeth 1.0.0 (MIT) and pngjs 7.0.0 (MIT); see NOTICE.
import { deflateSync } from 'node:zlib';
import { ihdrOf, pngOf } from './png.mjs';

/** The five PNG row filters, applied to one row of byteWidth bytes, bpp bytes a pixel. */
function filterRow(kind, cur, prev, out, at, byteWidth, bpp) {
  for (let x = 0; x < byteWidth; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v = cur[x];
    if (kind === 1) v -= a;
    else if (kind === 2) v -= b;
    else if (kind === 3) v -= (a + b) >> 1;
    else if (kind === 4) {
      const p = a + b - c;
      const pa = p > a ? p - a : a - p;
      const pb = p > b ? p - b : b - p;
      const pc = p > c ? p - c : c - p;
      v -= pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[at + x] = v & 0xff;
  }
}

/** Sum of absolute signed values: the usual guess at which filter compresses best, without compressing. */
function costOf(out, at, byteWidth) {
  let sum = 0;
  for (let x = 0; x < byteWidth; x++) {
    const v = out[at + x];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

/** Every row behind its own filter byte, the filter chosen per row by costOf. */
function filterAll(px, width, height, bpp) {
  const byteWidth = width * bpp;
  const raw = new Uint8Array((byteWidth + 1) * height);
  const trial = new Uint8Array(byteWidth);
  let at = 0;
  for (let y = 0; y < height; y++) {
    const cur = px.subarray(y * byteWidth, (y + 1) * byteWidth);
    const prev = y ? px.subarray((y - 1) * byteWidth, y * byteWidth) : null;
    let best = 0;
    let bestCost = Infinity;
    for (let kind = 0; kind <= 4; kind++) {
      filterRow(kind, cur, prev, trial, 0, byteWidth, bpp);
      const cost = kind === 0 ? costOf(trial, 0, byteWidth) : costOf(trial, 0, byteWidth);
      if (cost < bestCost) {
        bestCost = cost;
        best = kind;
        raw.set(trial, at + 1);
      }
    }
    raw[at] = best;
    at += byteWidth + 1;
  }
  return raw;
}

/** The smallest deflate of `raw` over the settings that pay off here; ties go to the earlier setting. */
function squeeze(raw, allowSweep) {
  let best = null;
  const settings = allowSweep
    ? [
        { level: 9, strategy: 0, memLevel: 9, chunkSize: 1 << 18 },
        { level: 9, strategy: 1, memLevel: 9, chunkSize: 1 << 18 },
        { level: 9, strategy: 0, memLevel: 9, chunkSize: 1 << 16 },
      ]
    : [{ level: 9, strategy: 0, memLevel: 9, chunkSize: 1 << 18 }];
  for (const s of settings) {
    const out = deflateSync(raw, s);
    if (!best || out.length < best.length) best = out;
  }
  return best;
}

/** What the image can be written as: grey, grey+alpha, palette, RGB or RGBA, whichever is smallest. */
function plan(rgba, width, height) {
  const n = width * height;
  let grey = true;
  let opaque = true;
  const colours = new Map();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (grey && (r !== g || g !== b)) grey = false;
    if (colours.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const hit = colours.get(key);
      if (hit === undefined) colours.set(key, 1);
      else colours.set(key, hit + 1);
    }
  }
  const paletteFits = colours.size <= 256;
  return { grey, opaque, paletteFits, colours };
}

/** The palette, ordered by use so the frequent indices are the small ones; tRNS only when some alpha is not 255. */
function paletteOf(colours) {
  const entries = [...colours.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]);
  const plte = new Uint8Array(entries.length * 3);
  const alpha = new Uint8Array(entries.length).fill(255);
  const index = new Map();
  let anyAlpha = false;
  entries.forEach(([key], i) => {
    const r = (key >>> 24) & 0xff;
    const g = (key >>> 16) & 0xff;
    const b = (key >>> 8) & 0xff;
    const a = key & 0xff;
    plte[i * 3] = r;
    plte[i * 3 + 1] = g;
    plte[i * 3 + 2] = b;
    alpha[i] = a;
    if (a !== 255) anyAlpha = true;
    index.set(key, i);
  });
  return { plte, alpha, index, anyAlpha, count: entries.length };
}

/** The candidate writes, smallest first by the bytes that actually land in the file. */
export function pack(rgba, width, height) {
  const p = plan(rgba, width, height);
  const candidates = [];

  if (p.grey) {
    const bpp = p.opaque ? 1 : 2;
    const px = new Uint8Array(width * height * bpp);
    for (let i = 0; i < width * height; i++) {
      px[i * bpp] = rgba[i * 4];
      if (bpp === 2) px[i * bpp + 1] = rgba[i * 4 + 3];
    }
    const type = p.opaque ? 0 : 4;
    candidates.push(build(px, width, height, bpp, type, null));
  }
  if (p.paletteFits && p.colours.size <= 256) {
    const pal = paletteOf(p.colours);
    const px = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      px[i] = pal.index.get(key);
    }
    candidates.push(build(px, width, height, 1, 3, pal));
  }
  if (p.opaque) {
    const px = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      px[i * 3] = rgba[i * 4];
      px[i * 3 + 1] = rgba[i * 4 + 1];
      px[i * 3 + 2] = rgba[i * 4 + 2];
    }
    candidates.push(build(px, width, height, 3, 2, null));
  }
  const rgbaCopy = new Uint8Array(rgba);
  candidates.push(build(rgbaCopy, width, height, 4, 6, null));

  let best = null;
  for (const c of candidates) if (!best || c.length < best.length) best = c;
  return best;
}

/** One candidate PNG: filtered rows, the best deflate of them, the chunks in order. */
function build(px, width, height, bpp, type, pal) {
  const raw = filterAll(px, width, height, bpp);
  const data = squeeze(raw, bpp <= 2);
  const chunks = [['IHDR', ihdrOf(width, height, type)]];
  if (pal) {
    chunks.push(['PLTE', pal.plte]);
    if (pal.anyAlpha) chunks.push(['tRNS', pal.alpha]);
  }
  chunks.push(['IDAT', new Uint8Array(data)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
