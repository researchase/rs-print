// Tiny PNG codec for RS Print's resin path. No DOM: runs in a Web Worker and in Node.
// decodePng(bytes) → { width, height, gray: Uint8Array(w*h) }   (any non-interlaced PNG, converted to 8-bit grey)
// encodeGrayPng(gray, width, height) → Uint8Array                (8-bit greyscale, filter 0 — for tests and tools)
import { unzlibSync, zlibSync } from "fflate";

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Decode a PNG to 8-bit grey (colour → luma, alpha ignored, 16-bit → high byte, palette → luma of the entry). */
export function decodePng(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  for (let i = 0; i < 8; i++) if (b[i] !== SIG[i]) throw new Error("png: not a PNG file");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let pos = 8, width = 0, height = 0, depth = 0, ctype = 0, interlace = 0, palette = null;
  const idat = [];
  let idatLen = 0;
  while (pos + 8 <= b.length) {
    const len = dv.getUint32(pos);
    const type = String.fromCharCode(b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]);
    const data = b.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = dv.getUint32(pos + 8);
      height = dv.getUint32(pos + 12);
      depth = b[pos + 16];
      ctype = b[pos + 17];
      interlace = b[pos + 20];
    } else if (type === "PLTE") palette = data;
    else if (type === "IDAT") { idat.push(data); idatLen += len; }
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (!width || !height) throw new Error("png: missing IHDR");
  if (interlace) throw new Error("png: interlaced PNGs are not supported");
  const ch = CHANNELS[ctype];
  if (!ch) throw new Error(`png: unknown colour type ${ctype}`);
  const z = new Uint8Array(idatLen);
  let o = 0;
  for (const d of idat) { z.set(d, o); o += d.length; }
  const raw = unzlibSync(z);

  const bitsPP = ch * depth;
  const bpp = Math.max(1, bitsPP >> 3);                 // filter byte distance
  const stride = Math.ceil((width * bitsPP) / 8);
  if (raw.length < height * (stride + 1)) throw new Error("png: image data is short");
  const cur = new Uint8Array(stride), prev = new Uint8Array(stride);
  const gray = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, up = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      switch (f) {
        case 0: break;
        case 1: v += a; break;
        case 2: v += up; break;
        case 3: v += (a + up) >> 1; break;
        case 4: {
          const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
          break;
        }
        default: throw new Error(`png: bad filter ${f} on row ${y}`);
      }
      cur[i] = v & 0xff;
    }
    const row = y * width;
    if (ctype === 0 && depth === 8) gray.set(cur.subarray(0, width), row);
    else {
      for (let x = 0; x < width; x++) gray[row + x] = sampleGray(cur, x, ctype, depth, ch, palette);
    }
    prev.set(cur);
  }
  return { width, height, gray };
}

function sampleAt(line, idx, depth) {
  if (depth === 8) return line[idx];
  if (depth === 16) return line[idx * 2];               // high byte
  const perByte = 8 / depth, byte = line[(idx / perByte) | 0];
  const shift = 8 - depth * ((idx % perByte) + 1);
  return (byte >> shift) & ((1 << depth) - 1);
}

function sampleGray(line, x, ctype, depth, ch, palette) {
  if (ctype === 3) {
    const i = sampleAt(line, x, depth) * 3;
    return palette ? luma(palette[i], palette[i + 1], palette[i + 2]) : 0;
  }
  const scale = depth < 8 ? 255 / ((1 << depth) - 1) : 1;
  if (ctype === 0 || ctype === 4) return Math.round(sampleAt(line, x * ch, depth) * scale);
  return luma(sampleAt(line, x * ch, depth), sampleAt(line, x * ch + 1, depth), sampleAt(line, x * ch + 2, depth));
}

const luma = (r, g, b) => Math.round((r * 299 + g * 587 + b * 114) / 1000);

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/** 8-bit greyscale PNG (each row filter 0, or `filter` 0–4 for testing the decoder). */
export function encodeGrayPng(gray, width, height, { filter = 0, level = 6 } = {}) {
  if (gray.length !== width * height) throw new Error(`png: ${gray.length} bytes for ${width}x${height}`);
  const raw = new Uint8Array(height * (width + 1));
  for (let y = 0; y < height; y++) {
    const f = typeof filter === "function" ? filter(y) : filter;
    const o = y * (width + 1);
    raw[o] = f;
    for (let x = 0; x < width; x++) {
      const v = gray[y * width + x];
      const a = x ? gray[y * width + x - 1] : 0, up = y ? gray[(y - 1) * width + x] : 0;
      const c = x && y ? gray[(y - 1) * width + x - 1] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = up;
      else if (f === 3) pred = (a + up) >> 1;
      else if (f === 4) {
        const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      raw[o + 1 + x] = (v - pred) & 0xff;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = 0;
  const parts = [new Uint8Array(SIG), chunk("IHDR", ihdr), chunk("IDAT", zlibSync(raw, { level })), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
