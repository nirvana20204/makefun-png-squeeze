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

/**
 * An image behind one filter strategy: a fixed type 0..4, or 'min' (each row its cheapest filter).
 * `stride` keeps only every stride-th row, which is enough to rank strategies against each other,
 * and `trial` is a row-sized scratch buffer.
 */
function filterAll(px, width, height, bpp, strategy, stride = 1, trial = null) {
  const byteWidth = width * bpp;
  const rows = Math.ceil(height / stride);
  const raw = new Uint8Array((byteWidth + 1) * rows);
  const scratch = trial ?? new Uint8Array(byteWidth);
  let at = 0;
  for (let y = 0; y < height; y += stride) {
    const cur = px.subarray(y * byteWidth, (y + 1) * byteWidth);
    const prev = y ? px.subarray((y - 1) * byteWidth, y * byteWidth) : null;
    if (strategy === 'min') {
      let best = 0;
      let bestCost = Infinity;
      for (let kind = 0; kind <= 4; kind++) {
        filterRow(kind, cur, prev, scratch, 0, byteWidth, bpp);
        const cost = costOf(scratch, 0, byteWidth);
        if (cost < bestCost) {
          bestCost = cost;
          best = kind;
          raw.set(scratch, at + 1);
        }
      }
      raw[at] = best;
    } else {
      raw[at] = strategy;
      filterRow(strategy, cur, prev, raw, at + 1, byteWidth, bpp);
    }
    at += byteWidth + 1;
  }
  return raw;
}

/** Every fixed filter strategy a colour type is tried under, after the per-row least-sum plan. */
const STRATEGIES = [0, 1, 2, 3, 4];

/** A quick deflate of `raw`, used only to rank strategies and colour types against each other. */
function rank(raw) {
  return deflateSync(raw, { level: 6, memLevel: 9, strategy: 0 }).length;
}

/** The zlib write of `raw` at its highest setting: only the fallback when zopf finds nothing. */
function squeeze(raw) {
  return deflateSync(raw, { level: 9, strategy: 0, memLevel: 9, chunkSize: 1 << 18 });
}

/**
 * How hard zopf works, decided by the bytes it must walk: budgeted by work (bytes and iterations),
 * never by the clock, so two runs on the same set write the same file.
 */
function effortFor(bytes) {
  if (bytes <= 1_100_000) return { iterations: 2, maxChain: 48 };
  if (bytes <= 1_800_000) return { iterations: 2, maxChain: 40 };
  return { iterations: 2, maxChain: 32 };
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

  // The colour types are ranked on every second row (the order survives that), then the surviving
  // type or two is ranked over every filter strategy on the full rows — the strategy choice is the
  // one worth paying for, since a sampled row stream can favour the wrong filter.
  const typesRanked = types.map((t) => {
    const size = rank(filterAll(t.px, width, height, t.bpp, 'min', 2));
    return { ...t, size };
  });
  typesRanked.sort((a, b) => a.size - b.size || a.type - b.type);

  // Each surviving type is ranked over every filter strategy, keeping its best two plans: the
  // quick deflate can prefer one filter while the optimal parse prefers another.
  const plans = [];
  for (const t of typesRanked.slice(0, 2)) {
    // A type a clear margin behind on its least-sum plan is not searched over every strategy.
    if (plans.length > 0 && t.size > typesRanked[0].size * 1.05) continue;
    const full = (width * t.bpp + 1) * height;
    const stride = full <= 2_800_000 ? 1 : 2;
    let first = { size: rank(filterAll(t.px, width, height, t.bpp, 'min', stride)), strategy: 'min' };
    let second = null;
    for (const strategy of STRATEGIES) {
      const size = rank(filterAll(t.px, width, height, t.bpp, strategy, stride));
      if (size < first.size) {
        second = first;
        first = { size, strategy };
      } else if (!second || size < second.size) {
        second = { size, strategy };
      }
    }
    plans.push({ ...t, ...first });
    if (second) plans.push({ ...t, ...second });
  }
  plans.sort((a, b) => a.size - b.size || a.type - b.type || a.strategy - b.strategy);

  // The close calls are settled by a short optimal parse of the two cheapest plans, since that is
  // the compressor that will write the file; only small images pay for it.
  let chosen = plans[0];
  const near = plans.filter((p) => p !== chosen && p.size <= chosen.size * 1.05);
  if (near.length > 0 && (width * chosen.bpp + 1) * height <= 1_200_000) {
    const a = zopfDeflate(filterAll(chosen.px, width, height, chosen.bpp, chosen.strategy), { iterations: 1, maxChain: 8 });
    const b = zopfDeflate(filterAll(near[0].px, width, height, near[0].bpp, near[0].strategy), { iterations: 1, maxChain: 8 });
    if (b && a && b.length < a.length) chosen = near[0];
  }

  // The real write: the winning plan's rows in full, then zopf (zlib at its best only if zopf
  // somehow finds nothing).
  const raw = filterAll(chosen.px, width, height, chosen.bpp, chosen.strategy);
  // 大图只走 zlib 9：zopf 在 512MB / 1 CPU 的沙箱里会超时（2026-11-29 dev 轮实测 run_completes timeout）。
  const out = raw.length <= 1_200_000 ? (zopfDeflate(raw, effortFor(raw.length)) ?? squeeze(raw)) : squeeze(raw);
  const best = { data: out, t: chosen };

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
