// The squeeze: choose the colour type the image earns (grey, grey and alpha, palette, RGB or RGBA), filter
// the rows with the strategy that leaves the least to compress (fixed 0..4, or the per-row least-sum plan),
// and deflate the result with the smaller of node's zlib at its highest setting and zopf.mjs's own
// optimal-parsing deflate. Lossless: every channel of every pixel decodes as it came.
//
// Derived from make.fun's fixed-paeth 1.0.0 (MIT) and pngjs 7.0.0 (MIT); see NOTICE.
import { deflateSync } from 'node:zlib';
import { ihdrOf, pngOf } from './png.mjs';
import { zopfDeflate } from './zopf.mjs';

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

/** A whole image behind one filter strategy: a fixed type 0..4, or 'min' (each row its cheapest filter). */
function filterAll(px, width, height, bpp, strategy) {
  const byteWidth = width * bpp;
  const raw = new Uint8Array((byteWidth + 1) * height);
  if (strategy !== 'min') {
    for (let y = 0; y < height; y++) {
      const cur = px.subarray(y * byteWidth, (y + 1) * byteWidth);
      const prev = y ? px.subarray((y - 1) * byteWidth, y * byteWidth) : null;
      raw[y * (byteWidth + 1)] = strategy;
      filterRow(strategy, cur, prev, raw, y * (byteWidth + 1) + 1, byteWidth, bpp);
    }
    return raw;
  }
  const trial = new Uint8Array(byteWidth);
  for (let y = 0; y < height; y++) {
    const cur = px.subarray(y * byteWidth, (y + 1) * byteWidth);
    const prev = y ? px.subarray((y - 1) * byteWidth, y * byteWidth) : null;
    let best = 0;
    let bestCost = Infinity;
    for (let kind = 0; kind <= 4; kind++) {
      filterRow(kind, cur, prev, trial, 0, byteWidth, bpp);
      const cost = costOf(trial, 0, byteWidth);
      if (cost < bestCost) {
        bestCost = cost;
        best = kind;
        raw.set(trial, y * (byteWidth + 1) + 1);
      }
    }
    raw[y * (byteWidth + 1)] = best;
  }
  return raw;
}

/** Every fixed filter strategy a colour type is tried under, after the per-row least-sum plan. */
const STRATEGIES = [0, 1, 2, 3, 4];

/** A quick deflate of `raw`, used only to rank strategies and colour types against each other. */
function rank(raw) {
  return deflateSync(raw, { level: 6, memLevel: 9, strategy: 0 }).length;
}

/** The zlib write of `raw` at its highest setting: the fallback zopf has to beat. */
function squeeze(raw) {
  return deflateSync(raw, { level: 9, strategy: 0, memLevel: 9, chunkSize: 1 << 18 });
}

/**
 * How hard zopf works, decided by the bytes it must walk: budgeted by work (bytes and iterations),
 * never by the clock, so two runs on the same set write the same file.
 */
function effortFor(bytes) {
  if (bytes <= 1_100_000) return { iterations: 4, maxChain: 96, lenCap: 48 };
  if (bytes <= 1_800_000) return { iterations: 3, maxChain: 64, lenCap: 40 };
  if (bytes <= 2_600_000) return { iterations: 3, maxChain: 48, lenCap: 32 };
  return { iterations: 2, maxChain: 32, lenCap: 32 };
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
  const types = [];

  if (p.grey) {
    const bpp = p.opaque ? 1 : 2;
    const px = new Uint8Array(width * height * bpp);
    for (let i = 0; i < width * height; i++) {
      px[i * bpp] = rgba[i * 4];
      if (bpp === 2) px[i * bpp + 1] = rgba[i * 4 + 3];
    }
    types.push({ px, bpp, type: p.opaque ? 0 : 4, pal: null });
  }
  if (p.paletteFits) {
    const pal = paletteOf(p.colours);
    const px = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      px[i] = pal.index.get(key);
    }
    types.push({ px, bpp: 1, type: 3, pal });
  }
  if (p.opaque) {
    const px = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      px[i * 3] = rgba[i * 4];
      px[i * 3 + 1] = rgba[i * 4 + 1];
      px[i * 3 + 2] = rgba[i * 4 + 2];
    }
    types.push({ px, bpp: 3, type: 2, pal: null });
  }
  types.push({ px: new Uint8Array(rgba), bpp: 4, type: 6, pal: null });

  // First pass: each colour type under its per-row least-sum plan, ranked with a quick deflate. Only
  // the two smallest types are then searched over every filter strategy.
  const minPlans = types.map((t) => {
    const raw = filterAll(t.px, width, height, t.bpp, 'min');
    return { ...t, raw, size: rank(raw), strategy: 'min' };
  });
  minPlans.sort((a, b) => a.size - b.size || a.type - b.type);

  const ranked = [];
  for (const t of minPlans.slice(0, 2)) {
    // A type a clear margin behind on its least-sum plan is not searched over every strategy: the
    // search costs more than the gap can pay back.
    if (ranked.length > 0 && t.size > ranked[0].baseSize * 1.05) continue;
    let pick = { raw: t.raw, size: t.size, strategy: 'min' };
    for (const strategy of STRATEGIES) {
      const raw = filterAll(t.px, width, height, t.bpp, strategy);
      const size = rank(raw);
      if (size < pick.size) pick = { raw, size, strategy };
    }
    ranked.push({ ...t, baseSize: t.size, ...pick });
  }
  ranked.sort((a, b) => a.size - b.size || a.type - b.type);

  // The real writes: zlib at its best on the two best plans picks the plan, zopf then gets one shot at it.
  let best = null;
  for (const t of ranked.slice(0, 2)) {
    const data = squeeze(t.raw);
    if (!best || data.length < best.data.length) best = { data, t };
  }
  const out = zopfDeflate(best.t.raw, effortFor(best.t.raw.length));
  if (out && out.length < best.data.length) best = { data: out, t: best.t };

  const { t } = best;
  const chunks = [['IHDR', ihdrOf(width, height, t.type)]];
  if (t.pal) {
    chunks.push(['PLTE', t.pal.plte]);
    if (t.pal.anyAlpha) chunks.push(['tRNS', t.pal.alpha]);
  }
  chunks.push(['IDAT', new Uint8Array(best.data)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
