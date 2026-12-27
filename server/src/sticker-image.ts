// Background removal for die-cut word stickers.
//
// Muse's image-edit model cannot emit transparency, so the cutout prompt
// places the single object (with a thin white sticker outline) on a flat
// solid magenta backdrop. This module keys that backdrop out to real alpha:
// flood-fill the borders first. Check each enclosed candidate as a whole,
// so a single near-magenta highlight cannot flood a larger pink object.
// The second attempt can use a green screen instead.

// Pure functions over RGBA buffers; imported only by the privileged handler
// (node:zlib), never by action-reachable code.

import { deflateSync } from "node:zlib";

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array; // RGBA, width*height*4
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** Sample the backdrop color from the corners / top edge (median per channel). */
export function sampleBackdrop(img: RgbaImage): { r: number; g: number; b: number } {
  const { width: w, height: h, data } = img;
  const points: [number, number][] = [
    [2, 2],
    [w - 3, 2],
    [2, h - 3],
    [w - 3, h - 3],
    [Math.floor(w / 2), 2],
    [Math.floor(w / 2), h - 3],
  ];
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (const [x, y] of points) {
    const i = (y * w + x) * 4;
    rs.push(data[i] ?? 0);
    gs.push(data[i + 1] ?? 0);
    bs.push(data[i + 2] ?? 0);
  }
  return { r: median(rs), g: median(gs), b: median(bs) };
}

/** The model sometimes ignores the magenta instruction; detect that. */
export function isMagentaBackdrop(bg: { r: number; g: number; b: number }): boolean {
  return bg.r > 165 && bg.g < 115 && bg.b > 105 && bg.r - bg.g > 85 && bg.b - bg.g > 55;
}

export function keyOutBackdrop(img: RgbaImage, screen: "magenta" | "green" = "magenta"): RgbaImage | null {
  const { width: w, height: h, data } = img;
  const bg = sampleBackdrop(img);
  const green = screen === "green";
  if (green ? bg.g < 160 || bg.g - Math.max(bg.r, bg.b) < 85 : !isMagentaBackdrop(bg)) return null;

  const dist2 = (i: number): number => {
    const dr = (data[i] ?? 0) - bg.r;
    const dg = (data[i + 1] ?? 0) - bg.g;
    const db = (data[i + 2] ?? 0) - bg.b;
    return dr * dr + dg * dg + db * db;
  };

  // Flood-fill the backdrop from every border pixel close to the backdrop
  // color. Threshold 78 (euclidean) absorbs webp noise / slight vignetting
  // while stopping at the white outline.
  const FLOOD_DIST2 = 78 * 78;
  const flood = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let qHead = 0;
  let qTail = 0;
  const seed = (x: number, y: number, maxDist2: number = FLOOD_DIST2) => {
    const p = y * w + x;
    if (!flood[p] && dist2(p * 4) < maxDist2) {
      flood[p] = 1;
      queue[qTail++] = p;
    }
  };
  for (let x = 0; x < w; x++) {
    seed(x, 0);
    seed(x, h - 1);
  }
  for (let y = 0; y < h; y++) {
    seed(0, y);
    seed(w - 1, y);
  }
  const drain = () => {
    while (qHead < qTail) {
      const p = queue[qHead++]!;
      const x = p % w;
      if (x > 0) seed(x - 1, Math.floor(p / w));
      if (x < w - 1) seed(x + 1, Math.floor(p / w));
      if (p >= w) seed(x, Math.floor(p / w) - 1);
      if (p < w * (h - 1)) seed(x, Math.floor(p / w) + 1);
    }
  };
  drain();
  let floodCount = qTail;
  for (let p = 0; p < w * h; p++) {
    if (flood[p] || dist2(p * 4) >= FLOOD_DIST2) continue;
    const start = qTail;
    seed(p % w, Math.floor(p / w));
    drain();
    let exact = 0, flat = 0, rim = 0, white = 0;
    for (let i = start; i < qTail; i++) {
      const pos = queue[i]!;
      const j = pos * 4;
      if (dist2(j) < 12 * 12) exact++;
      // Allow a uniform desaturation of the backdrop inside small holes.
      const dr = data[j]! - bg.r;
      const dg = data[j + 1]! - bg.g;
      const db = data[j + 2]! - bg.b;
      if (green ? Math.abs(dg) < 9 && Math.abs(dr - db) < 9 : Math.abs(dr) < 9 && Math.abs(db) < 9) flat++;
      for (const n of [pos - 1, pos + 1, pos - w, pos + w]) {
        if (flood[n] === 1) continue;
        rim++;
        if (Math.min(data[4*n]!, data[4*n+1]!, data[4*n+2]!) > 200) white++;
      }
    }
    const size = qTail - start;
    if (exact >= size * 0.55 || flat >= size * 0.9 || (white > rim * 0.65 && exact > 0)) {
      floodCount += size;
    } else {
      for (let i = start; i < qTail; i++) flood[queue[i]!] = 2;
    }
  }
  for (let p = 0; p < flood.length; p++) if (flood[p] === 2) flood[p] = 0;
  const floodFraction = floodCount / (w * h);
  if (floodFraction < 0.03 || floodFraction > 0.97) return null;

  // Feather band: non-backdrop pixels within 3px of the backdrop get alpha
  // from their distance to the backdrop color, with the backdrop un-blended
  // out of their color so no pink fringe survives on light surfaces.
  const band = new Uint8Array(w * h);
  let frontier: number[] = [];
  for (let p = 0; p < w * h; p++) if (flood[p]) frontier.push(p);
  for (let step = 0; step < 3; step++) {
    const next: number[] = [];
    for (const p of frontier) {
      const x = p % w;
      const y = Math.floor(p / w);
      const neighbors = [
        x > 0 ? p - 1 : -1,
        x < w - 1 ? p + 1 : -1,
        y > 0 ? p - w : -1,
        y < h - 1 ? p + w : -1,
      ];
      for (const n of neighbors) {
        if (n >= 0 && !flood[n] && !band[n]) {
          band[n] = 1;
          next.push(n);
        }
      }
    }
    frontier = next;
  }

  const out = new Uint8Array(data);
  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    if (flood[p]) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }
    if (!band[p]) {
      out[i + 3] = 255;
      continue;
    }
    const d = Math.sqrt(dist2(i));
    const a = Math.max(0, Math.min(1, (d - 30) / 185));
    if (a <= 0.01) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }
    const unblend = (c: number, bgc: number) =>
      Math.max(0, Math.min(255, Math.round((c - (1 - a) * bgc) / a)));
    let r = unblend(data[i] ?? 0, bg.r);
    let g = unblend(data[i + 1] ?? 0, bg.g);
    let b = unblend(data[i + 2] ?? 0, bg.b);
    // Extra despill: any remaining magenta cast (r and b both far above g)
    // in the edge band is backdrop bleed, not object color.
    const excess = green ? g - Math.max(r, b) : Math.min(r, b) - g;
    if (excess > 14) {
      const cut = Math.round((excess - 14) * 0.65);
      if (green) g = Math.max(0, g - cut);
      else {
        r = Math.max(0, r - cut);
        b = Math.max(0, b - cut);
      }
    }
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = Math.round(a * 255);
  }

  // Trim to the alpha bounding box with a small breathing margin.
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if ((out[(y * w + x) * 4 + 3] ?? 0) > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  const pad = 6;
  minX = Math.max(0, minX - pad);
  minY = Math.max(0, minY - pad);
  maxX = Math.min(w - 1, maxX + pad);
  maxY = Math.min(h - 1, maxY + pad);
  const tw = maxX - minX + 1;
  const th = maxY - minY + 1;
  const trimmed = new Uint8Array(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const srcStart = ((minY + y) * w + minX) * 4;
    trimmed.set(out.subarray(srcStart, srcStart + tw * 4), y * tw * 4);
  }
  return downscaleToFit({ width: tw, height: th, data: trimmed }, 768);
}

/** Bilinear downscale so the long edge is at most maxDim (display is ~170css px). */
function downscaleToFit(img: RgbaImage, maxDim: number): RgbaImage {
  const { width: w, height: h, data } = img;
  const long = Math.max(w, h);
  if (long <= maxDim) return img;
  const scale = maxDim / long;
  const nw = Math.max(1, Math.round(w * scale));
  const nh = Math.max(1, Math.round(h * scale));
  const out = new Uint8Array(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const sy = (y + 0.5) / scale - 0.5;
    const y0 = Math.max(0, Math.floor(sy));
    const y1 = Math.min(h - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < nw; x++) {
      const sx = (x + 0.5) / scale - 0.5;
      const x0 = Math.max(0, Math.floor(sx));
      const x1 = Math.min(w - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const o = (y * nw + x) * 4;
      for (let c = 0; c < 4; c++) {
        const top = (data[(y0 * w + x0) * 4 + c] ?? 0) * (1 - fx) + (data[(y0 * w + x1) * 4 + c] ?? 0) * fx;
        const bottom = (data[(y1 * w + x0) * 4 + c] ?? 0) * (1 - fx) + (data[(y1 * w + x1) * 4 + c] ?? 0) * fx;
        out[o + c] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return { width: nw, height: nh, data: out };
}

// --- Minimal PNG encoder (RGBA8, per-row filter choice, zlib deflate) ---

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export function encodePng(img: RgbaImage): Uint8Array {
  const { width: w, height: h, data } = img;
  const stride = w * 4;
  const raw = new Uint8Array(h * (stride + 1));
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    // Score each filter by sum of absolute signed filtered bytes.
    let bestFilter = 0;
    let bestScore = Number.POSITIVE_INFINITY;
    const filtered = new Uint8Array(stride);
    const best = new Uint8Array(stride);
    for (let filter = 0; filter <= 4; filter++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const cur = data[rowStart + i] ?? 0;
        const left = i >= 4 ? (data[rowStart + i - 4] ?? 0) : 0;
        const up = y > 0 ? (data[prevStart + i] ?? 0) : 0;
        const upLeft = y > 0 && i >= 4 ? (data[prevStart + i - 4] ?? 0) : 0;
        const predictor =
          filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? Math.floor((left + up) / 2) : paeth(left, up, upLeft);
        const v = (cur - predictor) & 0xff;
        filtered[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = filter;
        best.set(filtered);
      }
    }
    raw[y * (stride + 1)] = bestFilter;
    raw.set(best, y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, w);
  ihdrView.setUint32(4, h);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = deflateSync(raw, { level: 6 });
  const parts = [signature, chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array(idat)), chunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}
