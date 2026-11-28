// A zopfli-style deflate, in plain JavaScript and by the standard library only: LZ77 matches found in
// hash chains, an optimal parse (dynamic programming over the match lengths, priced by the previous
// round's Huffman statistics), dynamic blocks measured against fixed ones, length-limited Huffman
// trees by package-merge, and a handful of block splits tried at the end. No dependencies, no clock,
// no randomness: the same bytes in always write the same bytes out.
//
// The interface is one function, zopfDeflate(data, options) -> Uint8Array, a zlib stream (header,
// deflate blocks, Adler-32) of `data`, or null when the search gives nothing (the caller then keeps
// whatever zlib wrote).

import { adler32 } from './png.mjs';

const MIN_MATCH = 3;
const MAX_MATCH = 258;
const WINDOW = 32768;
const INF = Infinity;

/** Length codes 257..285: base length and extra bits. */
const LEN_BASE = Uint16Array.from([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]);
const LEN_EXTRA = Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]);
/** Distance codes 0..29: base distance and extra bits. */
const DIST_BASE = Uint16Array.from([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]);
const DIST_EXTRA = Uint8Array.from([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]);

/** Length (3..258) to its length code index (0..28, i.e. symbol 257..285). */
const LEN_CODE = new Uint8Array(MAX_MATCH + 1);
for (let c = 0; c < 29; c++) {
  const base = LEN_BASE[c];
  const span = c === 28 ? 1 : 1 << LEN_EXTRA[c];
  for (let k = 0; k < span; k++) {
    const l = base + k;
    if (l <= MAX_MATCH) LEN_CODE[l] = c;
  }
}
LEN_CODE[MAX_MATCH] = 28;

/** Distance (1..32768) to its distance code index 0..29. */
const DIST_CODE = new Uint8Array(WINDOW + 2);
for (let c = 0; c < 30; c++) {
  const base = DIST_BASE[c];
  const span = 1 << DIST_EXTRA[c];
  for (let k = 0; k < span; k++) {
    const d = base + k;
    if (d <= WINDOW) DIST_CODE[d] = c;
  }
}
for (let d = 1; d <= WINDOW; d++) if (DIST_CODE[d] === 0 && d > 1) DIST_CODE[d] = DIST_CODE[d - 1];

/** The code-length alphabet's transmission order (RFC 1951). */
const CL_ORDER = Uint8Array.from([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

/** Bit reversal of a code of `len` bits, so the writer can put it out least significant bit first. */
function reverseBits(code, len) {
  let r = 0;
  for (let k = 0; k < len; k++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

/** Canonical Huffman codes of `lens`, bit-reversed for an LSB-first writer. */
function canonicalCodes(lens) {
  const n = lens.length;
  const blCount = new Uint16Array(16);
  for (let i = 0; i < n; i++) blCount[lens[i]]++;
  blCount[0] = 0;
  const next = new Uint16Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    next[bits] = code;
  }
  const codes = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const len = lens[i];
    if (len !== 0) codes[i] = reverseBits(next[len]++, len);
  }
  return codes;
}

/**
 * Huffman code lengths for `freq`, none longer than `maxBits`: package-merge, which yields the
 * cheapest length-limited prefix code and always a complete one (Kraft 1) — the code-length
 * alphabet and zlib's inflate both insist on completeness. Each symbol's length is the number of
 * selected coins that contain it. Deterministic: ties break on the symbol.
 */
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) {
    // Two 1-bit codes: a lone code is legal for the literal/length and distance trees but not for
    // the code-length tree, and the header writer always uses this one builder.
    lens[syms[0]] = 1;
    lens[syms[0] === 0 ? 1 : 0] = 1;
    return lens;
  }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const m = syms.length;
  const cap = 2 * m - 2;
  const maxCoins = m + cap * maxBits + 8;
  const weight = new Float64Array(maxCoins);
  const kidL = new Int32Array(maxCoins);
  const kidR = new Int32Array(maxCoins);
  const leafSym = new Int32Array(maxCoins).fill(-1);
  let coins = 0;
  const leaves = new Int32Array(m);
  for (let k = 0; k < m; k++) {
    const id = coins++;
    weight[id] = freq[syms[k]];
    leafSym[id] = syms[k];
    leaves[k] = id;
  }
  let list = Array.from(leaves);
  for (let level = 1; level < maxBits; level++) {
    const packs = [];
    for (let k = 0; k + 1 < list.length; k += 2) {
      const id = coins++;
      weight[id] = weight[list[k]] + weight[list[k + 1]];
      kidL[id] = list[k];
      kidR[id] = list[k + 1];
      packs.push(id);
    }
    const merged = [];
    let a = 0;
    let b = 0;
    while (merged.length < cap && (a < packs.length || b < m)) {
      if (b >= m || (a < packs.length && weight[packs[a]] <= weight[leaves[b]])) merged.push(packs[a++]);
      else merged.push(leaves[b++]);
    }
    list = merged;
  }
  // Take the cap cheapest coins of the last list; every leaf inside each is one level longer.
  const stack = [];
  for (let k = 0; k < cap && k < list.length; k++) stack.push(list[k]);
  while (stack.length > 0) {
    const id = stack.pop();
    const sym = leafSym[id];
    if (sym >= 0) lens[sym] += 1;
    else {
      stack.push(kidL[id], kidR[id]);
    }
  }
  let kraft = 0;
  let missing = 0;
  for (let k = 0; k < m; k++) {
    const sym = syms[k];
    if (lens[sym] === 0 || lens[sym] > maxBits) missing += 1;
    kraft += 2 ** -lens[sym];
  }
  if (missing !== 0 || Math.abs(kraft - 1) > 1e-9) {
    // A belt-and-braces branch, never reached in practice: the balanced code (two adjacent
    // depths, the shorter to the heavier symbols) is always complete.
    let k = 1;
    while (1 << k < m) k += 1;
    const short = (1 << k) - m;
    const heavy = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    for (let i = 0; i < m; i++) lens[heavy[i]] = i < short ? k - 1 : k;
  }
  return lens;
}

/** A bit writer: least significant bit first, bytes flushed as they fill. */
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(Math.max(64, cap));
    this.pos = 0;
    this.acc = 0;
    this.n = 0;
  }

  put(value, bits) {
    this.acc |= value << this.n;
    this.n += bits;
    while (this.n >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.n -= 8;
    }
  }

  grow() {
    const bigger = new Uint8Array(this.buf.length * 2);
    bigger.set(this.buf);
    this.buf = bigger;
  }

  align() {
    if (this.n > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc = 0;
      this.n = 0;
    }
  }

  /** Bits written so far, counting the partial byte. */
  bits() {
    return this.pos * 8 + this.n;
  }

  bytes() {
    this.align();
    return this.buf.subarray(0, this.pos);
  }
}

/** Frequencies of the tokens as lit/len and distance symbols, then the two Huffman trees. */
function statsOf(tokens, from, to) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let k = from; k < to; k++) {
    const len = tokens.len[k];
    if (len === 0) litFreq[tokens.lit[k]] += 1;
    else {
      litFreq[257 + LEN_CODE[len]] += 1;
      distFreq[DIST_CODE[tokens.dist[k]]] += 1;
    }
  }
  litFreq[256] += 1;
  const litLens = huffmanLengths(litFreq, 15);
  const distLens = huffmanLengths(distFreq, 15);
  if (distFreq.some((v) => v > 0) === false) distLens[0] = 1;
  return { litLens, distLens, litFreq, distFreq };
}

/** Write the dynamic block's tree description (RFC 1951 3.2.7). */
function writeTree(bits, litLens, distLens) {
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit -= 1;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist -= 1;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLens.subarray(0, hlit), 0);
  all.set(distLens.subarray(0, hdist), hlit);
  const syms = [];
  const vals = [];
  const extras = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run += 1;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        syms.push(18);
        vals.push(take - 11);
        extras.push(7);
        r -= take;
      }
      if (r >= 3) {
        syms.push(17);
        vals.push(r - 3);
        extras.push(3);
        r = 0;
      }
      while (r > 0) {
        syms.push(0);
        vals.push(0);
        extras.push(0);
        r -= 1;
      }
    } else {
      syms.push(v);
      vals.push(0);
      extras.push(0);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        syms.push(16);
        vals.push(take - 3);
        extras.push(2);
        r -= take;
      }
      while (r > 0) {
        syms.push(v);
        vals.push(0);
        extras.push(0);
        r -= 1;
      }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const s of syms) clFreq[s] += 1;
  const clLens = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen -= 1;
  const clCodes = canonicalCodes(clLens);
  bits.put(hlit - 257, 5);
  bits.put(hdist - 1, 5);
  bits.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bits.put(clLens[CL_ORDER[k]], 3);
  for (let k = 0; k < syms.length; k++) {
    const s = syms[k];
    bits.put(clCodes[s], clLens[s]);
    if (extras[k] !== 0) bits.put(vals[k], extras[k]);
  }
}

/** Fixed Huffman code lengths (RFC 1951 3.2.6). */
const FIXED_LIT_LENS = (() => {
  const lens = new Uint8Array(288);
  for (let i = 0; i < 144; i++) lens[i] = 8;
  for (let i = 144; i < 256; i++) lens[i] = 9;
  for (let i = 256; i < 280; i++) lens[i] = 7;
  for (let i = 280; i < 288; i++) lens[i] = 8;
  return lens;
})();
const FIXED_DIST_LENS = new Uint8Array(30).fill(5);
const FIXED_LIT_CODES = canonicalCodes(FIXED_LIT_LENS);
const FIXED_DIST_CODES = canonicalCodes(FIXED_DIST_LENS);

/** Write the tokens tokens[from, to) of `data` (their bytes starting at `start`) as a block. */
function writeTokens(bits, data, tokens, from, to, start) {
  const { litLens, distLens } = tokens;
  writeTree(bits, litLens, distLens);
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  for (let k = from; k < to; k++) {
    const len = tokens.len[k];
    if (len === 0) {
      const v = data[start];
      bits.put(litCodes[v], litLens[v]);
      start += 1;
    } else {
      const d = tokens.dist[k];
      const lc = LEN_CODE[len];
      bits.put(litCodes[257 + lc], litLens[257 + lc]);
      if (LEN_EXTRA[lc] !== 0) bits.put(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[d];
      bits.put(distCodes[dc], distLens[dc]);
      if (DIST_EXTRA[dc] !== 0) bits.put(d - DIST_BASE[dc], DIST_EXTRA[dc]);
      start += len;
    }
  }
  bits.put(litCodes[256], litLens[256]);
}

/** The same tokens under the fixed code, for the cases where the tree costs more than it saves. */
function writeFixedTokens(bits, data, tokens, from, to, start) {
  for (let k = from; k < to; k++) {
    const len = tokens.len[k];
    if (len === 0) {
      const v = data[start];
      bits.put(FIXED_LIT_CODES[v], FIXED_LIT_LENS[v]);
      start += 1;
    } else {
      const d = tokens.dist[k];
      const lc = LEN_CODE[len];
      bits.put(FIXED_LIT_CODES[257 + lc], FIXED_LIT_LENS[257 + lc]);
      if (LEN_EXTRA[lc] !== 0) bits.put(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      bits.put(FIXED_DIST_CODES[DIST_CODE[d]], 5);
      const dc = DIST_CODE[d];
      if (DIST_EXTRA[dc] !== 0) bits.put(d - DIST_BASE[dc], DIST_EXTRA[dc]);
      start += len;
    }
  }
  bits.put(FIXED_LIT_CODES[256], FIXED_LIT_LENS[256]);
}

/** Append all of `src`'s bits to `dst`, with no padding in between. */
function copyBits(dst, src) {
  for (let k = 0; k < src.pos; k++) dst.put(src.buf[k], 8);
  if (src.n > 0) dst.put(src.acc, src.n);
}

/** One block, as the smaller of its dynamic and fixed writes (stored is weighed at the top level). */
function writeBestBlock(bits, data, tokens, from, to, start, last) {
  const dynamic = new BitWriter(1024);
  dynamic.put(last ? 1 : 0, 1);
  dynamic.put(2, 2);
  writeTokens(dynamic, data, tokens, from, to, start);
  const dynamicBits = dynamic.bits();

  const fixed = new BitWriter(1024);
  fixed.put(last ? 1 : 0, 1);
  fixed.put(1, 2);
  writeFixedTokens(fixed, data, tokens, from, to, start);
  const fixedBits = fixed.bits();

  if (fixedBits < dynamicBits) copyBits(bits, fixed);
  else copyBits(bits, dynamic);
}

/** Tokens in order: length (0 for a literal), distance, and the byte offset each token starts at. */
function tokensOf(parse, data) {
  const count = parse.count;
  const len = new Uint16Array(count);
  const dist = new Uint16Array(count);
  const lit = new Uint8Array(count);
  const pos = new Uint32Array(count + 1);
  let p = 0;
  for (let k = 0; k < count; k++) {
    const L = parse.len[count - 1 - k];
    const D = parse.dist[count - 1 - k];
    len[k] = L;
    dist[k] = D;
    lit[k] = L === 0 ? data[p] : 0;
    pos[k] = p;
    p += L === 0 ? 1 : L;
  }
  pos[count] = p;
  return { len, dist, lit, pos, count };
}

/** Encode a token list as a zlib stream, one block, or `splits` blocks of near-equal size. */
function encode(tokens, data, splits) {
  const bits = new BitWriter(Math.max(1024, (data.length >>> 2) + 1024));
  bits.put(0x78, 8);
  bits.put(0xda, 8);
  const n = tokens.count;
  const bounds = [0];
  if (splits > 1) {
    const total = data.length;
    let k = 0;
    for (let s = 1; s < splits; s++) {
      const target = Math.floor((total * s) / splits);
      while (k < n && tokens.pos[k] < target) k += 1;
      if (k > bounds[bounds.length - 1] && k < n) bounds.push(k);
    }
  }
  bounds.push(n);
  const { litLens, distLens } = statsOf(tokens, 0, n);
  for (let b = 0; b + 1 < bounds.length; b++) {
    const from = bounds[b];
    const to = bounds[b + 1];
    const last = b + 2 === bounds.length;
    if (bounds.length === 2) {
      tokens.litLens = litLens;
      tokens.distLens = distLens;
    } else {
      const s = statsOf(tokens, from, to);
      tokens.litLens = s.litLens;
      tokens.distLens = s.distLens;
    }
    writeBestBlock(bits, data, tokens, from, to, tokens.pos[from], last);
  }
  bits.align();
  const ad = adler32(data);
  bits.put((ad >>> 24) & 0xff, 8);
  bits.put((ad >>> 16) & 0xff, 8);
  bits.put((ad >>> 8) & 0xff, 8);
  bits.put(ad & 0xff, 8);
  return bits.bytes();
}

/** Entropy cost of each symbol of `counts`, in bits: the model the next parse is priced with. */
function entropyCosts(counts, out) {
  let sum = 0;
  for (let i = 0; i < counts.length; i++) sum += counts[i];
  const base = Math.log2(sum + 2);
  for (let i = 0; i < counts.length; i++) {
    const c = counts[i];
    out[i] = c > 0 ? Math.max(0.6, base - Math.log2(c)) : base + 1;
  }
}

/**
 * One optimal parse of `data` under `costs`: at every position the cheapest of a literal and every
 * match length reachable from the hash chain, found by dynamic programming from the end of the file
 * backwards in cost, forwards in position.
 */
function parseOnce(data, costs, maxChain, scratch) {
  const n = data.length;
  const { cost, plen, pdist, sublen, head, prev, view } = scratch;
  cost.fill(INF);
  head.fill(-1);
  prev.fill(-1);
  cost[0] = 0;
  const litCost = costs.lit;
  const lenCost = costs.len;
  const distCost = costs.dist;
  for (let i = 0; i < n; i++) {
    if (i + 4 <= n) {
      const h = hashAt(data, i);
      prev[i] = head[h];
      head[h] = i;
    }
    const c = cost[i];
    if (c === INF) continue;
    const v = data[i];
    const lc = c + litCost[v];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      plen[i + 1] = 0;
      pdist[i + 1] = 0;
    }
    if (i + MIN_MATCH > n) continue;
    const maxLen = Math.min(MAX_MATCH, n - i);
    let best = MIN_MATCH - 1;
    let p = prev[i];
    let chain = maxChain;
    const limit = i > WINDOW ? i - WINDOW : 0;
    while (p >= limit && chain > 0) {
      chain -= 1;
      if (data[p + best] === data[i + best]) {
        // Four bytes at a time through a DataView: the runs in filtered rows are long, and the
        // byte-at-a-time walk was the whole cost of the search.
        let l = 0;
        while (l + 4 <= maxLen && view.getUint32(p + l, true) === view.getUint32(i + l, true)) l += 4;
        while (l < maxLen && data[p + l] === data[i + l]) l += 1;
        if (l > best) {
          const d = i - p;
          for (let k = best + 1; k <= l; k++) sublen[k] = d;
          best = l;
          if (l >= maxLen) break;
        }
      }
      p = prev[p];
    }
    if (best < MIN_MATCH) continue;
    for (let k = 0; k < CANDIDATE_LENGTHS.length; k++) {
      const l = CANDIDATE_LENGTHS[k];
      if (l > best) break;
      const mc = c + lenCost[l] + distCost[sublen[l]];
      const t = i + l;
      if (mc < cost[t]) {
        cost[t] = mc;
        plen[t] = l;
        pdist[t] = sublen[l];
      }
    }
    for (let l = Math.max(MIN_MATCH, best - 3); l <= best; l++) {
      const mc = c + lenCost[l] + distCost[sublen[l]];
      const t = i + l;
      if (mc < cost[t]) {
        cost[t] = mc;
        plen[t] = l;
        pdist[t] = sublen[l];
      }
    }
  }
  // Walk back from the end: every token with its length and distance, last first.
  let at = n;
  let count = 0;
  while (at > 0) {
    const L = plen[at];
    scratch.revLen[count] = L;
    scratch.revDist[count] = pdist[at];
    count += 1;
    at -= L === 0 ? 1 : L;
  }
  return { len: scratch.revLen, dist: scratch.revDist, count };
}

/** The lengths the parse prices at every position: all short ones, then a spread of longer ones. */
const CANDIDATE_LENGTHS = (() => {
  const set = new Set();
  for (let l = MIN_MATCH; l <= 32; l++) set.add(l);
  for (let l = 40; l <= 128; l += 8) set.add(l);
  for (let l = 144; l < MAX_MATCH; l += 16) set.add(l);
  for (let c = 0; c < 29; c++) set.add(LEN_BASE[c]);
  set.add(MAX_MATCH);
  return Int32Array.from([...set].filter((l) => l >= MIN_MATCH && l <= MAX_MATCH).sort((a, b) => a - b));
})();

/** A 15-bit hash of the four bytes at `i`: four bytes rather than three keeps the chains short. */
function hashAt(data, i) {
  const v = (data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3];
  return (Math.imul(v, 0x1e35a7bd) >>> 17) & 0x7fff;
}

/** The cost model of a parse's own statistics, and the sizes of its price arrays. */
function makeCosts() {
  return {
    lit: new Float64Array(286),
    len: new Float64Array(MAX_MATCH + 1),
    dist: new Float64Array(WINDOW + 1),
  };
}

/** Price arrays from a parse's symbol counts: Huffman entropy plus the extra bits of length/distance. */
function costsFrom(parse, tokens, costs, distCodeCost) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let k = 0; k < tokens.count; k++) {
    const L = tokens.len[k];
    if (L === 0) litFreq[tokens.lit[k]] += 1;
    else {
      litFreq[257 + LEN_CODE[L]] += 1;
      distFreq[DIST_CODE[tokens.dist[k]]] += 1;
    }
  }
  litFreq[256] += 1;
  entropyCosts(litFreq, costs.lit);
  entropyCosts(distFreq, distCodeCost);
  for (let l = MIN_MATCH; l <= MAX_MATCH; l++) {
    const c = LEN_CODE[l];
    costs.len[l] = costs.lit[257 + c] + LEN_EXTRA[c];
  }
  for (let d = 1; d <= WINDOW; d++) {
    const c = DIST_CODE[d];
    costs.dist[d] = distCodeCost[c] + DIST_EXTRA[c];
  }
}

/**
 * zopfDeflate: the smallest deflate of `data` this search finds, as a zlib stream.
 * options: { iterations, maxChain } — a budget of work, never of the clock.
 */
export function zopfDeflate(data, options = {}) {
  const n = data.length;
  if (n === 0) return null;
  const iterations = Math.max(1, options.iterations ?? 4);
  const maxChain = Math.max(4, options.maxChain ?? 96);
  const scratch = {
    cost: new Float64Array(n + 1),
    plen: new Uint16Array(n + 1),
    pdist: new Uint16Array(n + 1),
    sublen: new Uint16Array(MAX_MATCH + 1),
    revLen: new Uint16Array(n),
    revDist: new Uint16Array(n),
    head: new Int32Array(1 << 15),
    prev: new Int32Array(n),
    view: new DataView(data.buffer, data.byteOffset, data.length),
  };
  const costs = makeCosts();
  const distCodeCost = new Float64Array(30);
  // The first model: byte frequencies of the whole file, distances at a middling price.
  const litFreq = new Uint32Array(286);
  for (let i = 0; i < n; i++) litFreq[data[i]] += 1;
  litFreq[256] += 1;
  entropyCosts(litFreq, costs.lit);
  for (let l = MIN_MATCH; l <= MAX_MATCH; l++) costs.len[l] = costs.lit[257 + LEN_CODE[l]] + LEN_EXTRA[LEN_CODE[l]];
  for (let d = 1; d <= WINDOW; d++) costs.dist[d] = 5 + DIST_EXTRA[DIST_CODE[d]];

  let best = null;
  let bestTokens = null;
  for (let it = 0; it < iterations; it++) {
    const parse = parseOnce(data, costs, maxChain, scratch);
    if (parse.count === 0) return null;
    const tokens = tokensOf(parse, data);
    const out = encode(tokens, data, 1);
    if (!best || out.length < best.length) {
      best = out;
      bestTokens = tokens;
    }
    costsFrom(parse, tokens, costs, distCodeCost);
  }
  if (!best) return null;
  // Splitting the best parse into a few blocks sometimes pays for itself on a long file: the trees
  // then fit their own half of the data. The tokens are already there, so this costs only the writes.
  if (n > 65536 && bestTokens) {
    for (const splits of [2, 3, 4, 5, 6]) {
      const out = encode(bestTokens, data, splits);
      if (out.length < best.length) best = out;
    }
  }
  return best;
}
