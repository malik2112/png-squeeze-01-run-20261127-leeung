// leeung-png-squeeze — a from-scratch lossless PNG squeezer for
// png-squeeze-01-run-20261127 ("Squeeze screenshots into the smallest PNG").
//
// Written from the kit's published rules (competition.yaml, scale.mjs's screen
// idea, the checker decoder's accepted forms) and the PNG spec, in this file
// only. No code is copied from any other entry.
//
// How it works, per 1280x720 RGBA screenshot:
//   1. Decode the stored input PNG with our own decoder (node:zlib inflate).
//   2. Analyse once: opaque? grey? how many distinct colours (up to 256)?
//      Is there a single fully-transparent colour no opaque pixel uses?
//   3. Try the cheapest legal colour form: palette (type 3, transparent
//      entries first so tRNS stays short) in count order and in luminance
//      order when the image holds at most 256 colours; grey (0) / grey+alpha
//      (4); RGB (2) / RGBA (6); RGB or grey plus a tRNS key when the single
//      transparent colour applies. A fully transparent pixel's colour is
//      always preserved exactly.
//   4. Per scanline, pick a filter by three costs computed in one pass:
//      the minimum signed-byte sum, the fewest distinct byte pairs, and a
//      brute-force cost (deflate level 4 of the row against the previous
//      32 KiB, as the reference screens it), plus fixed-None/Sub/Up/Average/
//      Paeth variants (channel forms) and fixed-None/Sub/Up (palette).
//      Screen every candidate with zlib level 6 (plus PLTE/tRNS chunk
//      overhead) and keep the smallest; ties go to the first candidate.
//      (v2: the fixed filters and the pairs choice are what v1 missed —
//      the scale compressor screens them, and on the alpha screenshots
//      they beat v1's minimum-sum/brute-force/Paeth set by a wide margin:
//      v1 wrote i007 in 77,693 bytes, the scale in 64,285.)
//   5. Final deflate: zlib level 9 / memLevel 9, default strategy and
//      Z_FILTERED, block-split streams (64/128/256 KiB chunks, Z_SYNC_FLUSH,
//      wrapped as one zlib stream), plus our own optimal-parse-lite DEFLATE
//      (v3: lazy LZ77 matching with hash chains, dynamic Huffman per
//      256 KiB block, length-limited Huffman with a Kraft repair) — each
//      stream is used only when it is smaller AND inflates back to the
//      exact same bytes.
//   6. Self-check: every written PNG is decoded again and compared pixel
//      for pixel; on any mismatch fall back to fixed-Paeth RGBA at level 9,
//      and per instance to a verbatim copy of the input file, so an answer
//      is always exact and readable.
//
// Determinism: the program never reads the wall clock (the competition rules
// say to budget by work, not by the clock, and forbid the clock as a source
// of variation). Every choice is a function of the input bytes plus fixed
// tie-breaks, so two executions write identical bytes.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateRawSync, deflateSync, inflateSync } from 'node:zlib';

// ------------------------------------------------------------------ checksums

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ------------------------------------------------------------------ PNG writer

function pngFile(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  const view = new DataView(out.buffer);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrData(w: number, h: number, ct: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, w);
  v.setUint32(4, h);
  d[8] = 8;
  d[9] = ct;
  return d;
}

function buildPng(
  w: number,
  h: number,
  ct: number,
  plte: Uint8Array | null,
  trns: Uint8Array | null,
  idat: Uint8Array,
): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrData(w, h, ct)]];
  if (plte !== null) chunks.push(['PLTE', plte]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngFile(chunks);
}

// ------------------------------------------------------------------ PNG decoder

const CHANS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p >= a ? p - a : a - p;
  const pb = p >= b ? p - b : b - p;
  const pc = p >= c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 8) throw new Error('png too short');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error('bad png signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; ct: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let idatLen = 0;
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overrun');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('two IHDR');
      if (len !== 13) throw new Error('bad IHDR length');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      const w = dv.getUint32(0);
      const h = dv.getUint32(4);
      const depth = data[8];
      const ct = data[9];
      if (w === 0 || h === 0) throw new Error('zero size');
      if (depth !== 8) throw new Error('bit depth not 8');
      if (CHANS[ct] === undefined) throw new Error('bad colour type');
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('bad methods/interlace');
      header = { width: w, height: h, ct };
    } else if (type === 'PLTE') {
      if (palette !== null) throw new Error('two PLTE');
      if (header === null || header.ct !== 3) throw new Error('PLTE without type 3');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) throw new Error('two tRNS');
      if (header === null) throw new Error('tRNS before IHDR');
      const ct = header.ct;
      if (ct === 3) {
        if (palette === null) throw new Error('tRNS before PLTE');
        if (len > palette.length / 3) throw new Error('tRNS longer than palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error('bad tRNS length');
      } else {
        throw new Error('tRNS with colour type ' + ct);
      }
      trns = data;
    } else if (type === 'IDAT') {
      if (header === null) throw new Error('IDAT before IHDR');
      idatParts.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('IEND not empty');
      ended = true;
    } else {
      throw new Error('unknown chunk ' + type);
    }
  }
  if (header === null) throw new Error('no IHDR');
  if (!ended) throw new Error('no IEND');
  if (idatParts.length === 0) throw new Error('no IDAT');
  const w = header.width;
  const h = header.height;
  const ct = header.ct;
  const bpp = CHANS[ct];
  const stride = w * bpp;
  const expected = h * (stride + 1);
  const idat = new Uint8Array(idatLen);
  let o = 0;
  for (const p of idatParts) {
    idat.set(p, o);
    o += p.length;
  }
  const raw = inflateSync(idat, { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflate length mismatch');

  // Unfilter row by row.
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), dst);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[dst + i] = raw[src + i] + (i >= bpp ? samples[dst + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[dst + i] = raw[src + i] + (y > 0 ? samples[up + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[dst + i - bpp] : 0;
        const b = y > 0 ? samples[up + i] : 0;
        samples[dst + i] = raw[src + i] + ((a + b) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[dst + i - bpp] : 0;
        const b = y > 0 ? samples[up + i] : 0;
        const c = y > 0 && i >= bpp ? samples[up + i - bpp] : 0;
        samples[dst + i] = raw[src + i] + paethPredictor(a, b, c);
      }
    } else {
      throw new Error('bad filter ' + ft);
    }
  }

  // Expand to RGBA.
  const n = w * h;
  const rgba = new Uint8Array(n * 4);
  if (ct === 6) {
    rgba.set(samples);
  } else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width: w, height: h, rgba };
}

// ------------------------------------------------------------------ analysis

type Analysis = { opaque: boolean; grey: boolean; colours: Map<number, number> | null; key: number | null };

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  let many = false;
  const counts = new Map<number, number>();
  let tRgb: number[] | null = null;
  let tBad = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!many) {
      const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
      const prev = counts.get(key);
      if (prev === undefined) {
        if (counts.size >= 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, prev + 1);
      }
    }
    if (a === 0) {
      if (tRgb === null) tRgb = [r, g, b];
      else if (tRgb[0] !== r || tRgb[1] !== g || tRgb[2] !== b) tBad = true;
    } else if (a !== 255) {
      tBad = true;
    }
  }
  let key: number | null = null;
  if (tRgb !== null && !tBad) {
    let clash = false;
    for (let i = 0; i < n; i++) {
      const d = i * 4;
      if (rgba[d + 3] === 255 && rgba[d] === tRgb[0] && rgba[d + 1] === tRgb[1] && rgba[d + 2] === tRgb[2]) {
        clash = true;
        break;
      }
    }
    if (!clash) key = grey ? tRgb[0] : (tRgb[0] << 16) | (tRgb[1] << 8) | tRgb[2];
  }
  return { opaque, grey, colours: many ? null : counts, key };
}

// ------------------------------------------------------------------ colour forms

type PalEntry = { key: number; r: number; g: number; b: number; a: number; count: number };

function comparePalette(x: PalEntry, y: PalEntry, mode: string): number {
  const tx = x.a === 255 ? 1 : 0;
  const ty = y.a === 255 ? 1 : 0;
  if (tx !== ty) return tx - ty;
  if (tx === 0 && x.a !== y.a) return x.a - y.a;
  if (mode === 'lum') {
    const lx = 299 * x.r + 587 * x.g + 114 * x.b;
    const ly = 299 * y.r + 587 * y.g + 114 * y.b;
    if (lx !== ly) return lx - ly;
  } else {
    if (x.count !== y.count) return y.count - x.count;
  }
  return x.key - y.key;
}

function buildPaletteForm(
  rgba: Uint8Array,
  counts: Map<number, number>,
  mode: string,
): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const entries: PalEntry[] = [];
  for (const [key, count] of counts) {
    entries.push({ key, r: (key >>> 24) & 0xff, g: (key >>> 16) & 0xff, b: (key >>> 8) & 0xff, a: key & 0xff, count });
  }
  entries.sort((x, y) => comparePalette(x, y, mode));
  const index = new Map<number, number>();
  const plte = new Uint8Array(entries.length * 3);
  let tc = 0;
  entries.forEach((e, i) => {
    index.set(e.key, i);
    plte[i * 3] = e.r;
    plte[i * 3 + 1] = e.g;
    plte[i * 3 + 2] = e.b;
    if (e.a !== 255) tc = i + 1;
  });
  const trns = tc === 0 ? null : Uint8Array.from(entries.slice(0, tc), (e) => e.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    const key = (((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0);
    indices[i] = index.get(key) ?? 0;
  }
  return { plte, trns, indices };
}

function samplesFor(rgba: Uint8Array, ct: number): Uint8Array {
  if (ct === 6) return rgba;
  const n = rgba.length >>> 2;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

type Form = { ct: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null };

function channelForm(rgba: Uint8Array, grey: boolean, opaque: boolean, key: number | null): Form {
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 2 ? 3 : ct === 4 ? 2 : 4;
  return { ct, bpp, samples: samplesFor(rgba, ct), plte: null, trns };
}

// ------------------------------------------------------------------ filtering

function filterRowInto(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paethPredictor(a, b, c);
  }
}

function absSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * The fewest-distinct-pairs heuristic's cost: how many distinct pairs of
 * neighbouring bytes a filtered row holds. A row whose bytes repeat in few
 * pairs compresses better under LZ77 than its signed sum alone suggests,
 * because DEFLATE matches pairs, not small values; the scale compressor
 * screens this choice too. It is the adaptive choice that wins on alpha
 * screenshots (soft shadows, antialiased edges), where the minimum sum
 * keeps picking filters whose residuals rarely repeat.
 * `seen`/`stamp` are module state, advanced in a fixed order, so the
 * result is a deterministic function of the input.
 */
const PAIRS_SEEN = new Uint32Array(65536);
let pairsStamp = 0;

function pairsOf(row: Uint8Array): number {
  const stamp = ++pairsStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIRS_SEEN[pair] !== stamp) {
      PAIRS_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * One pass over the rows computing the five filtered trials per row, and
 * writing three filtered images at once: the minimum-signed-sum choice, the
 * fewest-distinct-pairs choice, and, when `brute` is set, the choice whose
 * deflate level 4 size against the previous 32 KiB is smallest.
 */
function filterAdaptive(
  samples: Uint8Array,
  w: number,
  h: number,
  bpp: number,
  brute: boolean,
): { min: Uint8Array; brute: Uint8Array | null; pairs: Uint8Array } {
  const stride = w * bpp;
  const rawMin = new Uint8Array(h * (stride + 1));
  const rawBrute = brute ? new Uint8Array(h * (stride + 1)) : null;
  const rawPairs = new Uint8Array(h * (stride + 1));
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const r = new Uint8Array(stride + 1);
    r[0] = t;
    trials.push(r);
  }
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bm = 0;
    let bs = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t].subarray(1));
      const s = absSum(trials[t].subarray(1));
      if (s < bs) {
        bs = s;
        bm = t;
      }
    }
    rawMin[at] = bm;
    rawMin.set(trials[bm].subarray(1), at + 1);
    let bp = 0;
    let ps = Infinity;
    for (let t = 0; t < 5; t++) {
      const c = pairsOf(trials[t].subarray(1));
      if (c < ps) {
        ps = c;
        bp = t;
      }
    }
    rawPairs.set(trials[bp], at);
    if (brute && rawBrute !== null) {
      const before = rawBrute.subarray(Math.max(0, at - 32768), at);
      let bb = 0;
      let bl = Infinity;
      for (let t = 0; t < 5; t++) {
        const len =
          before.length === 0
            ? deflateSync(trials[t], { level: 4, memLevel: 9 }).length
            : deflateSync(trials[t], { level: 4, memLevel: 9, dictionary: before }).length;
        if (len < bl) {
          bl = len;
          bb = t;
        }
      }
      rawBrute.set(trials[bb], at);
    }
  }
  return { min: rawMin, brute: rawBrute, pairs: rawPairs };
}

function filterFixed(samples: Uint8Array, w: number, h: number, bpp: number, type: number): Uint8Array {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    filterRowInto(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ------------------------------------------------------------------ deflate

/**
 * A single zlib stream of `raw` split into `chunk`-byte blocks, each block
 * with its own Huffman tables: non-final blocks are flushed with
 * Z_SYNC_FLUSH (their trailing 00 00 FF FF empty stored block is stripped)
 * and the final block finishes the stream. Returns null when anything
 * looks off; the caller validates the round-trip before using it.
 */
function deflateSplit(raw: Uint8Array, chunk: number): Uint8Array | null {
  const CHUNK = chunk;
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let off = 0; off < raw.length; off += CHUNK) {
    const piece = raw.subarray(off, Math.min(raw.length, off + CHUNK));
    const last = off + CHUNK >= raw.length;
    const comp: Uint8Array = last
      ? deflateRawSync(piece, { level: 9, memLevel: 9 })
      : deflateRawSync(piece, { level: 9, memLevel: 9, flush: constants.Z_SYNC_FLUSH });
    if (!last) {
      const n = comp.length;
      if (n < 4) return null;
      if (comp[n - 4] !== 0 || comp[n - 3] !== 0 || comp[n - 2] !== 0xff || comp[n - 1] !== 0xff) return null;
      const body = comp.subarray(0, n - 4);
      parts.push(body);
      total += body.length;
    } else {
      parts.push(comp);
      total += comp.length;
    }
  }
  const out = new Uint8Array(total + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  let at = 2;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  const ad = adler32(raw);
  out[at] = (ad >>> 24) & 0xff;
  out[at + 1] = (ad >>> 16) & 0xff;
  out[at + 2] = (ad >>> 8) & 0xff;
  out[at + 3] = ad & 0xff;
  return out;
}

// ------------------------------------------------------------------ zopfli-lite deflate (v3)
//
// Our own DEFLATE encoder, written from RFC 1951: lazy LZ77 matching with
// hash chains, dynamic Huffman codes per 256 KiB block (length-limited
// Huffman lengths with a Kraft repair, canonical codes, run-length-coded
// code lengths). It is only a candidate: compressFinal keeps its stream
// only when it is smaller than zlib's AND inflates back to the exact same
// bytes, so a bug here can cost time, never correctness. Work is bounded
// by the input size (fixed chain limits, no clock reads), so two executions
// write identical bytes.
//
// Why this exists: the reference compressor writes its winner with an
// optimal-parsing deflate "in the manner of zopfli" and scores ~770-790
// where v1's zlib level 9 scores 674; the gap is the deflate encoder, not
// the filter screen (v1 already brute-forces filters). Lazy matching plus
// per-block dynamic Huffman recovers a good part of that gap.

const LEN_BASE: number[] = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE: number[] = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA: number[] = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** [symbol, extra bit count, extra value] for a match length 3..258. */
function lengthCode(len: number): [number, number, number] {
  for (let i = 0; i < 29; i++) {
    const next = i === 28 ? 259 : LEN_BASE[i + 1];
    if (len >= LEN_BASE[i] && len < next) return [257 + i, LEN_EXTRA[i], len - LEN_BASE[i]];
  }
  return [285, 0, 0];
}

/** [symbol, extra bit count, extra value] for a match distance 1..32768. */
function distanceCode(dist: number): [number, number, number] {
  for (let i = 0; i < 30; i++) {
    const next = i === 29 ? 32769 : DIST_BASE[i + 1];
    if (dist >= DIST_BASE[i] && dist < next) return [i, DIST_EXTRA[i], dist - DIST_BASE[i]];
  }
  return [29, 13, 8191];
}

type Bw = { data: number[]; acc: number; nbits: number };

function bwNew(): Bw {
  return { data: [], acc: 0, nbits: 0 };
}

/** Write `count` bits of `value`, least-significant bit first (DEFLATE's packing). */
function bwBits(bw: Bw, value: number, count: number): void {
  bw.acc |= (value & ((1 << count) - 1)) << bw.nbits;
  bw.nbits += count;
  while (bw.nbits >= 8) {
    bw.data.push(bw.acc & 0xff);
    bw.acc >>>= 8;
    bw.nbits -= 8;
  }
}

/** Write a Huffman code, most-significant bit first (DEFLATE's code packing). */
function bwCode(bw: Bw, code: number, len: number): void {
  for (let i = len - 1; i >= 0; i--) {
    bw.acc |= ((code >> i) & 1) << bw.nbits;
    bw.nbits++;
    if (bw.nbits === 8) {
      bw.data.push(bw.acc);
      bw.acc = 0;
      bw.nbits = 0;
    }
  }
}

function bwFinish(bw: Bw): Uint8Array {
  if (bw.nbits > 0) bw.data.push(bw.acc);
  return Uint8Array.from(bw.data);
}

/**
 * Huffman code lengths for `freqs`, each at most `maxLen` bits. Built with
 * a heap (ties break by node id, so the result is deterministic), then
 * repaired: lengths over the limit are capped, the least frequent symbols
 * are lengthened until the code is not over-subscribed, and the most
 * frequent shortened until the code is complete (Kraft sum exactly
 * 2^maxLen). Returns null when no valid complete code exists; a single
 * used symbol gets length 1 (the one-symbol code inflate accepts).
 */
function huffmanLengths(freqs: ArrayLike<number>, maxLen: number): Uint8Array | null {
  const n = freqs.length;
  let used = 0;
  let single = -1;
  for (let i = 0; i < n; i++) {
    if (freqs[i] > 0) {
      used++;
      single = i;
    }
  }
  if (used === 0) return null;
  const lens = new Uint8Array(n);
  if (used === 1) {
    lens[single] = 1;
    return lens;
  }
  const nodeFreq: number[] = [];
  const nodeLeft: number[] = [];
  const nodeRight: number[] = [];
  for (let i = 0; i < n; i++) {
    nodeFreq.push(freqs[i]);
    nodeLeft.push(-1);
    nodeRight.push(-1);
  }
  const heap: number[] = [];
  const less = (a: number, b: number): boolean =>
    nodeFreq[a] !== nodeFreq[b] ? nodeFreq[a] < nodeFreq[b] : a < b;
  const heapPush = (id: number): void => {
    heap.push(id);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const heapPop = (): number => {
    const top = heap[0];
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i];
        heap[i] = heap[m];
        heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freqs[i] > 0) heapPush(i);
  let nextId = n;
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    nodeLeft.push(a);
    nodeRight.push(b);
    heapPush(nextId);
    nextId++;
  }
  const stack: Array<[number, number]> = [[heap[0], 0]];
  while (stack.length > 0) {
    const pair = stack.pop() as [number, number];
    const id = pair[0];
    const d = pair[1];
    if (nodeLeft[id] === -1) {
      lens[id] = d;
    } else {
      stack.push([nodeLeft[id], d + 1]);
      stack.push([nodeRight[id], d + 1]);
    }
  }
  const full = 1 << maxLen;
  const kraft = (): number => {
    let k = 0;
    for (let i = 0; i < n; i++) if (lens[i] > 0) k += 1 << (maxLen - lens[i]);
    return k;
  };
  let maxGot = 0;
  for (let i = 0; i < n; i++) if (lens[i] > maxGot) maxGot = lens[i];
  if (maxGot > maxLen) {
    for (let i = 0; i < n; i++) if (lens[i] > maxLen) lens[i] = maxLen;
    while (kraft() > full) {
      let pick = -1;
      let pickFreq = Infinity;
      for (let i = 0; i < n; i++) {
        if (lens[i] > 0 && lens[i] < maxLen && freqs[i] < pickFreq) {
          pickFreq = freqs[i];
          pick = i;
        }
      }
      if (pick === -1) return null;
      lens[pick]++;
    }
    // Shorten symbols until the code is complete. The symbol shortened
    // must add no more than the deficit (its Kraft term must fit in it):
    // the longest code's term always fits (it divides the deficit), so a
    // pick always exists, and the sum can never overshoot the full code.
    while (kraft() < full) {
      const deficit = full - kraft();
      let pick = -1;
      let pickFreq = -1;
      for (let i = 0; i < n; i++) {
        if (lens[i] > 1 && (1 << (maxLen - lens[i])) <= deficit && freqs[i] > pickFreq) {
          pickFreq = freqs[i];
          pick = i;
        }
      }
      if (pick === -1) return null;
      lens[pick]--;
    }
  }
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (freqs[i] > 0) {
      if (lens[i] < 1 || lens[i] > maxLen) return null;
      k += 1 << (maxLen - lens[i]);
    } else if (lens[i] !== 0) {
      return null;
    }
  }
  if (k !== full) return null;
  return lens;
}

/** Canonical Huffman codes for `lengths` (RFC 1951 section 3.2.2). */
function canonicalCodes(lengths: Uint8Array): Int32Array {
  const n = lengths.length;
  const codes = new Int32Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  let code = 0;
  const nextCode = new Int32Array(16);
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) {
      codes[i] = nextCode[len];
      nextCode[len]++;
    }
  }
  return codes;
}

const ZO_HASH_SIZE = 16384;
const ZO_HASH_MASK = ZO_HASH_SIZE - 1;
const ZO_BLOCK = 262144;

function zoHash(data: Uint8Array, p: number): number {
  return ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & ZO_HASH_MASK;
}

/**
 * The longest match at `pos` in `data[start, end)`: packed as
 * length | (distance << 10), or 0 when there is none of length >= 3.
 * Walks the hash chain of positions with the same 3 bytes, at most
 * `chainLimit` candidates, within the 32 KiB window, never past `end`.
 * `head`/`prev` hold only positions < `pos` (the caller inserts `pos`
 * after this call).
 */
function zoLongest(
  data: Uint8Array,
  pos: number,
  end: number,
  start: number,
  head: Int32Array,
  prev: Int32Array,
  chainLimit: number,
): number {
  const maxLen = Math.min(258, end - pos);
  if (maxLen < 3) return 0;
  const h = zoHash(data, pos);
  const first = data[pos];
  const second = data[pos + 1];
  let bestLen = 2;
  let bestDist = 0;
  let cand = head[h];
  let chain = 0;
  while (cand !== -1 && pos - cand <= 32768 && chain < chainLimit) {
    chain++;
    // A match longer than bestLen must agree at offset bestLen; the first
    // two bytes must agree too (hash collisions share the hash, not bytes).
    if (data[cand + bestLen] === data[pos + bestLen] && data[cand] === first && data[cand + 1] === second) {
      let len = 0;
      while (len < maxLen && data[cand + len] === data[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = pos - cand;
        if (len >= maxLen || len >= 128) break;
      }
    }
    cand = prev[cand - start];
  }
  if (bestLen < 3) return 0;
  return bestLen | (bestDist << 10);
}

/**
 * Lazy LZ77 parse of `data[start, end)` into tokens: `syms` holds a
 * literal byte (0..255) or a length symbol (257..285), `lens` the match
 * length (0 for a literal), `dists` the match distance (0 for a literal).
 * At each position the longest match is compared with the match one byte
 * on; a longer match there means a literal is emitted instead (lazy
 * matching). Matches of length >= 32 are taken at once: the lookahead
 * almost never beats them, and skipping it keeps flat regions fast.
 * Returns the token count (at most end - start).
 */
function zoParse(
  data: Uint8Array,
  start: number,
  end: number,
  chainLimit: number,
  head: Int32Array,
  prev: Int32Array,
  syms: Int32Array,
  lens: Int32Array,
  dists: Int32Array,
): number {
  head.fill(-1);
  let ntok = 0;
  let pos = start;
  while (pos < end) {
    const m0 = zoLongest(data, pos, end, start, head, prev, chainLimit);
    const len0 = m0 & 1023;
    // Insert pos now: positions < pos are already chained; pos joins so
    // the lookahead at pos+1 (and every later position) can see it.
    if (pos + 2 < end) {
      const h = zoHash(data, pos);
      prev[pos - start] = head[h];
      head[h] = pos;
    }
    if (len0 >= 3 && len0 < 32) {
      const m1 = zoLongest(data, pos + 1, end, start, head, prev, chainLimit);
      if ((m1 & 1023) > len0) {
        syms[ntok] = data[pos];
        lens[ntok] = 0;
        dists[ntok] = 0;
        ntok++;
        pos++;
        continue;
      }
    }
    if (len0 >= 3) {
      const dist0 = m0 >>> 10;
      syms[ntok] = lengthCode(len0)[0];
      lens[ntok] = len0;
      dists[ntok] = dist0;
      ntok++;
      for (let p = pos + 1; p < pos + len0; p++) {
        if (p + 2 < end) {
          const h = zoHash(data, p);
          prev[p - start] = head[h];
          head[h] = p;
        }
      }
      pos += len0;
    } else {
      syms[ntok] = data[pos];
      lens[ntok] = 0;
      dists[ntok] = 0;
      ntok++;
      pos++;
    }
  }
  return ntok;
}

/**
 * Emit one dynamic-Huffman DEFLATE block for `ntok` tokens. The literal /
 * length and distance code lengths come from the tokens' exact
 * frequencies; the code-length code is built the same way (at most 7
 * bits), and the 316 lengths are run-length coded with symbols 16/17/18.
 * Dummy distance symbols are added when a block holds fewer than two, so
 * no alphabet ever has a single code (inflate rejects a one-symbol
 * code-length code). Returns false when no valid code can be built.
 */
function zoEmitBlock(
  bw: Bw,
  syms: Int32Array,
  lens: Int32Array,
  dists: Int32Array,
  ntok: number,
  last: boolean,
): boolean {
  const llFreq = new Uint32Array(286);
  const dFreq = new Uint32Array(30);
  for (let i = 0; i < ntok; i++) {
    llFreq[syms[i]]++;
    if (lens[i] > 0) dFreq[distanceCode(dists[i])[0]]++;
  }
  llFreq[256]++;
  let dUsed = 0;
  for (let i = 0; i < 30; i++) if (dFreq[i] > 0) dUsed++;
  if (dUsed === 0) {
    dFreq[0] = 1;
    dFreq[1] = 1;
  } else if (dUsed === 1) {
    if (dFreq[0] === 0) dFreq[0] = 1;
    else dFreq[1] = 1;
  }
  const llLens = huffmanLengths(llFreq, 15);
  const dLens = huffmanLengths(dFreq, 15);
  if (llLens === null || dLens === null) return false;
  const allLens = new Uint8Array(286 + 30);
  allLens.set(llLens, 0);
  allLens.set(dLens, 286);
  const clSyms: number[] = [];
  const clExtra: number[] = [];
  let i = 0;
  while (i < allLens.length) {
    const v = allLens[i];
    let run = 1;
    while (i + run < allLens.length && allLens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        clSyms.push(18);
        clExtra.push(take - 11);
        r -= take;
      }
      if (r >= 3) {
        clSyms.push(17);
        clExtra.push(r - 3);
        r = 0;
      }
      while (r > 0) {
        clSyms.push(0);
        clExtra.push(0);
        r--;
      }
    } else {
      clSyms.push(v);
      clExtra.push(0);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        clSyms.push(16);
        clExtra.push(take - 3);
        r -= take;
      }
      while (r > 0) {
        clSyms.push(v);
        clExtra.push(0);
        r--;
      }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const s of clSyms) clFreq[s]++;
  let clUsed = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) clUsed++;
  if (clUsed < 2) {
    for (let s = 0; s < 19; s++) {
      if (clFreq[s] === 0) {
        clFreq[s] = 1;
        break;
      }
    }
  }
  const clLens = huffmanLengths(clFreq, 7);
  if (clLens === null) return false;
  let hlit = 286;
  while (hlit > 257 && llLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && dLens[hdist - 1] === 0) hdist--;
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 4;
  for (let k = 0; k < 19; k++) if (clLens[ORDER[k]] > 0) hclen = k + 1;
  if (hclen < 4) hclen = 4;
  bwBits(bw, last ? 1 : 0, 1);
  bwBits(bw, 2, 2);
  bwBits(bw, hlit - 257, 5);
  bwBits(bw, hdist - 1, 5);
  bwBits(bw, hclen - 4, 4);
  const clCodes = canonicalCodes(clLens);
  for (let k = 0; k < hclen; k++) bwBits(bw, clLens[ORDER[k]], 3);
  const llCodes = canonicalCodes(llLens);
  const dCodes = canonicalCodes(dLens);
  for (let k = 0; k < clSyms.length; k++) {
    const s = clSyms[k];
    bwCode(bw, clCodes[s], clLens[s]);
    if (s === 16) bwBits(bw, clExtra[k], 2);
    else if (s === 17) bwBits(bw, clExtra[k], 3);
    else if (s === 18) bwBits(bw, clExtra[k], 7);
  }
  for (let t = 0; t < ntok; t++) {
    const sym = syms[t];
    bwCode(bw, llCodes[sym], llLens[sym]);
    if (lens[t] > 0) {
      const lc = lengthCode(lens[t]);
      bwBits(bw, lc[2], lc[1]);
      const dc = distanceCode(dists[t]);
      bwCode(bw, dCodes[dc[0]], dLens[dc[0]]);
      bwBits(bw, dc[2], dc[1]);
    }
  }
  bwCode(bw, llCodes[256], llLens[256]);
  return true;
}

/**
 * A whole zlib stream of `raw` written by the encoder above, in 256 KiB
 * blocks. Returns null when a block cannot be coded (the caller then
 * keeps zlib's stream). The chain limit is smaller for large inputs, so
 * the work stays bounded: 16 for inputs over 1 MiB, 64 below it.
 */
function deflateZopfli(raw: Uint8Array): Uint8Array | null {
  if (raw.length === 0) return null;
  const chainLimit = raw.length > 1048576 ? 16 : 64;
  const bw = bwNew();
  const head = new Int32Array(ZO_HASH_SIZE);
  const prev = new Int32Array(ZO_BLOCK);
  const syms = new Int32Array(ZO_BLOCK + 1);
  const lens = new Int32Array(ZO_BLOCK + 1);
  const dists = new Int32Array(ZO_BLOCK + 1);
  for (let off = 0; off < raw.length; off += ZO_BLOCK) {
    const end = Math.min(raw.length, off + ZO_BLOCK);
    const last = end === raw.length;
    const ntok = zoParse(raw, off, end, chainLimit, head, prev, syms, lens, dists);
    if (!zoEmitBlock(bw, syms, lens, dists, ntok, last)) return null;
  }
  const body = bwFinish(bw);
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(raw);
  const at = body.length + 2;
  out[at] = (ad >>> 24) & 0xff;
  out[at + 1] = (ad >>> 16) & 0xff;
  out[at + 2] = (ad >>> 8) & 0xff;
  out[at + 3] = ad & 0xff;
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function compressFinal(raw: Uint8Array): Uint8Array {
  let best: Uint8Array = deflateSync(raw, { level: 9, memLevel: 9 });
  const alt: Uint8Array = deflateSync(raw, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
  if (alt.length < best.length) best = alt;
  // A candidate stream replaces the best only when it is smaller AND
  // inflates back to the exact same bytes (checked with a bounded output,
  // so a broken stream throws instead of allocating without limit).
  const take = (cand: Uint8Array | null): void => {
    if (cand === null || cand.length >= best.length) return;
    try {
      const back = inflateSync(cand, { maxOutputLength: raw.length + 1 });
      if (back.length === raw.length && sameBytes(back, raw)) best = cand;
    } catch {
      // Keep the current best stream.
    }
  };
  for (const chunk of [131072, 65536]) {
    if (raw.length > chunk) take(deflateSplit(raw, chunk));
  }
  if (raw.length > 262144) take(deflateSplit(raw, 262144));
  try {
    take(deflateZopfli(raw));
  } catch {
    // Keep the current best stream.
  }
  return best;
}

function packFallback(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const raw = filterFixed(rgba, w, h, 4, 4);
  const z: Uint8Array = deflateSync(raw, { level: 9, memLevel: 9 });
  return buildPng(w, h, 6, null, null, z);
}

// ------------------------------------------------------------------ solve one image

function solveOne(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const an = analyse(rgba);
  let best: { bytes: number; raw: Uint8Array; ct: number; plte: Uint8Array | null; trns: Uint8Array | null } | null = null;
  const consider = (raw: Uint8Array, form: Form): void => {
    const z = deflateSync(raw, { level: 6, memLevel: 8 });
    const bytes =
      z.length +
      (form.plte !== null ? 12 + form.plte.length : 0) +
      (form.trns !== null ? 12 + form.trns.length : 0);
    if (best === null || bytes < best.bytes) {
      best = { bytes, raw, ct: form.ct, plte: form.plte, trns: form.trns };
    }
  };

  if (an.colours !== null) {
    for (const mode of ['count', 'lum']) {
      const pf = buildPaletteForm(rgba, an.colours, mode);
      const form: Form = { ct: 3, bpp: 1, samples: pf.indices, plte: pf.plte, trns: pf.trns };
      const ad = filterAdaptive(pf.indices, w, h, 1, mode === 'lum');
      consider(ad.min, form);
      consider(filterFixed(pf.indices, w, h, 1, 0), form);
      consider(filterFixed(pf.indices, w, h, 1, 1), form);
      consider(filterFixed(pf.indices, w, h, 1, 2), form);
      consider(ad.pairs, form);
      if (mode === 'lum' && ad.brute !== null) consider(ad.brute, form);
    }
  }
  if (an.colours === null || an.grey) {
    const cf = channelForm(rgba, an.grey, an.opaque, an.key);
    const ad = filterAdaptive(cf.samples, w, h, cf.bpp, true);
    consider(ad.min, cf);
    if (ad.brute !== null) consider(ad.brute, cf);
    consider(filterFixed(cf.samples, w, h, cf.bpp, 4), cf);
    consider(filterFixed(cf.samples, w, h, cf.bpp, 0), cf);
    consider(filterFixed(cf.samples, w, h, cf.bpp, 1), cf);
    consider(filterFixed(cf.samples, w, h, cf.bpp, 2), cf);
    consider(filterFixed(cf.samples, w, h, cf.bpp, 3), cf);
    consider(ad.pairs, cf);
  }
  if (best === null) throw new Error('no candidate form');

  const png = buildPng(w, h, best.ct, best.plte, best.trns, compressFinal(best.raw));
  const back = decodePng(png);
  if (back.width === w && back.height === h && sameBytes(back.rgba, rgba)) return png;
  const fb = packFallback(rgba, w, h);
  const back2 = decodePng(fb);
  if (back2.width === w && back2.height === h && sameBytes(back2.rgba, rgba)) return fb;
  throw new Error('self-check failed');
}

// ------------------------------------------------------------------ main

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(IN).sort()) {
  const src = join(IN, id, 'image.png');
  const dst = join(OUT, id, 'image.png');
  mkdirSync(join(OUT, id), { recursive: true });
  try {
    const img = decodePng(readFileSync(src));
    writeFileSync(dst, solveOne(img.rgba, img.width, img.height));
  } catch {
    try {
      copyFileSync(src, dst);
    } catch {
      // Nothing else to try for this instance; the other instances continue.
    }
  }
}
