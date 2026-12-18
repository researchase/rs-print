// RS Print — Anycubic Photon Workshop files (.pm3n, .pm4n, .pm5s, .px6s, …) from three-slicer's .sl1 resin slice.
//
// Layout reference: UVtools (github.com/sn4k3/UVtools, AGPL-3.0) UVtools.Core/FileFormats/AnycubicFile.cs, checked
// field by field against real Photon Mono 2 files sliced by CHITUBOX (file version 517). Where the two differ, this
// writer follows the real file, because that file is known to print on the school's printer:
//   * the file mark is 64 bytes with 11 tables (UVtools: 60 bytes / 9 tables at v517) — SUBIMGS is present at v517;
//   * HEADER table length 96, MACHINE table length 224 (UVtools uses those only at v518);
//   * the grey-level table holds 0 entries (UVtools writes 16 + a trailing u32);
//   * SOFTWARE table length field 128 (UVtools: 164); MODEL has a 12-byte name and no length field;
//   * the per-layer LiftSpeed in LAYERDEF is in mm/min (header and EXTRA speeds are mm/s).
//
// File order (byte offsets are stored in the file mark):
//   MARK · HEADER · PREVIEW (224×168 RGB565) · grey table · LAYERDEF · EXTRA · MACHINE · SOFTWARE · MODEL · SUBIMGS ·
//   [PREVIEW2 at v518] · layer images (PW0 run-length encoded, one after another).
//
// Images: rows of ResolutionX pixels, ResolutionY rows, row-major, exactly as the SL1 mask when the slicer is set up with
// slicerSettings(printer) (landscape, the printer's pixel grid, mirrored the way Anycubic's LCD needs).
import { unzipSync } from "fflate";
import { decodePng, encodeGrayPng } from "./png.js";
import { layerChecker } from "./redraw.js";

export { decodePng, encodeGrayPng };

const MARK = "ANYCUBIC";
const RLE_MAX_BW = 0xfff;          // 4095: longest black/white run in one 2-byte PW0 code
const RLE_MAX_GREY = 0xf;          // 15: longest grey run in one 1-byte PW0 code
const PREVIEW_W = 224, PREVIEW_H = 168;
const PREVIEW2_W = 320, PREVIEW2_H = 190;

// ─── printers ────────────────────────────────────────────────────────────────────────────────────────────────────────
// display: the LCD's active area in mm (= the printable X×Y); bed: { w, d, h } build volume in mm (h = max Z).
// pixelUm: [x, y] µm. machine: what goes in the MACHINE table (name, max anti-aliasing, property fields).
// sources: where each number comes from. uncertain: fields we could not confirm from a real file of that printer.
export const ANYCUBIC_PRINTERS = [
  {
    id: "photon-mono-2",
    name: "Anycubic Photon Mono 2",
    ext: "pm3n",
    version: 517,
    resolution: [4096, 2560],
    display: { w: 143.36, h: 89.1 },
    pixelUm: [35, 34.8046875],
    bed: { w: 143.36, d: 89.1, h: 165 },
    machine: { name: "AnyCubic Photon Mono 2", maxAA: 8, propertyFields: 7, maxFileVersion: 517 },
    defaults: { exposure: 2.5, bottomExposure: 25, bottomLayers: 5, transitionLayers: 10, lightOff: 1,
      liftHeight: 2, liftSpeed: 1, liftHeight2: 4, liftSpeed2: 4, retractSpeed: 5, retractSpeed2: 2 },
    sources: "Real CHITUBOX v517 .pm3n files for this printer (every field); Anycubic spec page (4096×2560, 165×89×143 mm HWD); UVtools machine list (143.36 × 89.6 — the real file says 89.1).",
    uncertain: [],
  },
  {
    id: "photon-mono-4",
    name: "Anycubic Photon Mono 4",
    ext: "pm4n",
    version: 517,
    resolution: [9024, 5120],
    display: { w: 153.408, h: 87.04 },
    pixelUm: [17, 17],
    bed: { w: 153.408, d: 87.04, h: 165 },
    machine: { name: "AnyCubic Photon Mono 4", maxAA: 8, propertyFields: 7, maxFileVersion: 517 },
    defaults: { exposure: 2.5, bottomExposure: 25, bottomLayers: 5, transitionLayers: 10, lightOff: 1,
      liftHeight: 2, liftSpeed: 1, liftHeight2: 6, liftSpeed2: 2, retractSpeed: 2, retractSpeed2: 1 },
    sources: "Anycubic spec page (10K, 17×17 µm, 153.4×87×165 mm); UVtools machine list + PrusaSlicer profile (9024×5120, 153.408×87.04, 165).",
    uncertain: ["version (517 assumed — UVtools does not pin pm4n to a version)", "machine name string", "maxAA / propertyFields copied from the Mono 2 file"],
  },
  {
    id: "photon-mono-x-6ks",
    name: "Anycubic Photon Mono X 6Ks",
    ext: "px6s",
    version: 517,
    resolution: [5760, 3600],
    display: { w: 195.84, h: 122.4 },
    pixelUm: [34, 34],
    bed: { w: 195.84, d: 122.4, h: 200 },
    machine: { name: "AnyCubic Photon Mono X 6Ks", maxAA: 8, propertyFields: 7, maxFileVersion: 517 },
    defaults: { exposure: 2.5, bottomExposure: 30, bottomLayers: 5, transitionLayers: 10, lightOff: 1,
      liftHeight: 2, liftSpeed: 1, liftHeight2: 6, liftSpeed2: 3, retractSpeed: 3, retractSpeed2: 1 },
    sources: "Anycubic spec page (5760×3600, 195.84×122.4×200 mm); UVtools: px6s is version 517 only.",
    uncertain: ["machine name string", "maxAA / propertyFields copied from the Mono 2 file"],
  },
  {
    id: "photon-mono-m5s",
    name: "Anycubic Photon Mono M5s",
    ext: "pm5s",
    version: 518,
    resolution: [11520, 5120],
    display: { w: 218.88, h: 122.88 },
    pixelUm: [19, 24],
    bed: { w: 218.88, d: 122.88, h: 200 },
    machine: { name: "AnyCubic Photon Mono M5s", maxAA: 8, propertyFields: 15, maxFileVersion: 518 },
    defaults: { exposure: 2.5, bottomExposure: 30, bottomLayers: 5, transitionLayers: 10, lightOff: 1,
      liftHeight: 2, liftSpeed: 1, liftHeight2: 6, liftSpeed2: 3, retractSpeed: 3, retractSpeed2: 1 },
    sources: "Anycubic spec page (12K 11520×5120, 200×218×123 mm HWD); UVtools machine list + profile (218.88×122.88, 200); UVtools: pm5s is version 518 only.",
    uncertain: ["machine name string", "v518 layout (PREVIEW2, SUBIMGS, header 96 / machine 224, 15 property fields) from UVtools only — no real file seen", "maxAA"],
  },
];

export const printerById = (id) => ANYCUBIC_PRINTERS.find((p) => p.id === id);

/**
 * three-slicer SLA keys so the .sl1 masks land on the printer's own pixel grid, the way the Anycubic file stores them.
 * Landscape: PNG width = resolution X, height = resolution Y.
 * Mirroring: Anycubic's LCD is mirrored horizontally (UVtools: DisplayMirror = Horizontally; UVtools' PrusaSlicer
 * profiles: display_mirror_x = 1, landscape). In three-slicer's raster (sl1_write: col = mirror_x ? W/2-x : x+W/2,
 * row = mirror_y ? H/2-y : y+H/2) that means mirror_x AND mirror_y true: the image is the top view with X flipped
 * (row 0 = the back, +Y), which is what PrusaSlicer writes for mirror_x = 1 / mirror_y = 0 (its raster flips Y
 * internally to put the origin top-left).
 */
export function slicerSettings(printer) {
  const p = typeof printer === "string" ? printerById(printer) : printer;
  const [px, py] = p.resolution;
  return {
    display_width: p.display.w,
    display_height: p.display.h,
    display_pixels_x: px,
    display_pixels_y: py,
    display_orientation: "landscape",
    display_mirror_x: true,
    display_mirror_y: true,
    printable_height: p.bed.h,               // schema key for max Z (three-slicer derives the bed from the display)
    printer_model: p.ext.toUpperCase(),
    printer_variant: "default",
    printer_settings_id: p.name,
  };
}

// ─── little binary helpers ───────────────────────────────────────────────────────────────────────────────────────────
class Writer {
  constructor(size = 1 << 20) { this.buf = new Uint8Array(size); this.dv = new DataView(this.buf.buffer); this.pos = 0; this.len = 0; }
  ensure(n) {
    if (this.pos + n <= this.buf.length) return;
    let s = this.buf.length * 2;
    while (s < this.pos + n) s *= 2;
    const nb = new Uint8Array(s);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb; this.dv = new DataView(nb.buffer);
  }
  seek(p) { this.ensure(Math.max(0, p - this.pos)); this.pos = p; if (p > this.len) this.len = p; }
  bump(n) { this.pos += n; if (this.pos > this.len) this.len = this.pos; }
  u32(v) { this.ensure(4); this.dv.setUint32(this.pos, v >>> 0, true); this.bump(4); }
  u16(v) { this.ensure(2); this.dv.setUint16(this.pos, v, true); this.bump(2); }
  f32(v) { this.ensure(4); this.dv.setFloat32(this.pos, v, true); this.bump(4); }
  str(s, n) { this.ensure(n); for (let i = 0; i < n; i++) this.buf[this.pos + i] = i < s.length ? s.charCodeAt(i) & 0xff : 0; this.bump(n); }
  bytes(b) { this.ensure(b.length); this.buf.set(b, this.pos); this.bump(b.length); }
  out() { return this.buf.slice(0, this.len); }
}

class Reader {
  constructor(bytes) { this.b = bytes; this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); this.pos = 0; }
  u32() { const v = this.dv.getUint32(this.pos, true); this.pos += 4; return v; }
  u16() { const v = this.dv.getUint16(this.pos, true); this.pos += 2; return v; }
  f32() { const v = this.dv.getFloat32(this.pos, true); this.pos += 4; return v; }
  str(n) { let s = ""; for (let i = 0; i < n; i++) { const c = this.b[this.pos + i]; if (!c) break; s += String.fromCharCode(c); } this.pos += n; return s; }
}

const f32 = (v) => Math.fround(v);
const round = (v, d) => { const m = 10 ** d; return Math.round(v * m) / m; };

// ─── PW0 run-length encoding ─────────────────────────────────────────────────────────────────────────────────────────
// Each pixel is reduced to its high nibble (0–15). Black (0) and white (15) runs: 2 bytes, big-endian
// [nibble<<12 | run], run 1–4095. Grey runs (1–14): 1 byte [nibble<<4 | run], run 1–15. Decoded grey = nibble × 17.
// Same as UVtools EncodePW0/DecodePW0, and matches CHITUBOX's output byte for byte (see tests).
export function encodePW0(pixels) {
  const n = pixels.length;
  const out = new Uint8Array(Math.max(256, Math.ceil(n / RLE_MAX_BW) * 2 + 16));
  let o = 0, buf = out;
  const put = (b) => {
    if (o >= buf.length) { const nb = new Uint8Array(buf.length * 2); nb.set(buf); buf = nb; }
    buf[o++] = b;
  };
  let i = 0;
  while (i < n) {
    const c = pixels[i] >> 4;
    let j = i + 1;
    while (j < n && pixels[j] >> 4 === c) j++;
    let reps = j - i;
    i = j;
    if (c === 0 || c === 15) {
      while (reps > 0) { const d = Math.min(reps, RLE_MAX_BW); const w = d | (c << 12); put(w >> 8); put(w & 0xff); reps -= d; }
    } else {
      while (reps > 0) { const d = Math.min(reps, RLE_MAX_GREY); put(d | (c << 4)); reps -= d; }
    }
  }
  return buf.slice(0, o);
}

/** PW0 → Uint8Array(pixelCount) of 0, 17, 34 … 255. Throws if the data runs past or stops short of the image. */
export function decodePW0(data, pixelCount) {
  const img = new Uint8Array(pixelCount);
  let p = 0;
  for (let i = 0; i < data.length && p < pixelCount; i++) {
    const b = data[i], code = b >> 4;
    let reps, color;
    if (code === 0 || code === 15) {
      if (++i >= data.length) throw new Error("pw0: truncated two-byte run");
      reps = ((b & 0xf) << 8) | data[i];
      color = code === 0 ? 0 : 255;
    } else {
      reps = b & 0xf;
      color = code * 17;
    }
    if (p + reps > pixelCount) throw new Error(`pw0: image ran off the end (${p} + ${reps} > ${pixelCount})`);
    if (color) img.fill(color, p, p + reps);
    p += reps;
  }
  if (p !== pixelCount) throw new Error(`pw0: image ended short (${p} of ${pixelCount} pixels)`);
  return img;
}

/** What the printer will actually show for a grey value: its high nibble ×17 (0x00–0x0F → 0, 0xF0–0xFF → 255). */
export const quantize = (v) => (v >> 4) * 17;

// ─── RGB565 preview ──────────────────────────────────────────────────────────────────────────────────────────────────
// UVtools DATATYPE_RGB565 (little-endian u16): R in bits 11–15, G 5–10, B 0–4.
const rgb565 = (r, g, b) => ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);

/**
 * A simple thumbnail built layer by layer: the union of the masks seen from above (as stored — CHITUBOX's own
 * preview shows the parts the same way round), scaled to fit, resin-orange on Anycubic's dark background, brighter
 * where more layers are cured (taller).
 */
export class PreviewBuilder {
  constructor(resX, resY, w = PREVIEW_W, h = PREVIEW_H, sample = 8) {
    Object.assign(this, { resX, resY, w, h, sample });
    this.count = new Uint16Array(w * h);
    this.scale = Math.max(resX / w, resY / h);
    this.ox = (w - resX / this.scale) / 2;
    this.oy = (h - resY / this.scale) / 2;
  }
  add(px) {
    const { resX, resY, w, h, sample, scale, ox, oy, count } = this;
    for (let ty = 0; ty < h; ty++) {
      const sy = Math.floor((ty - oy + 0.5) * scale);
      if (sy < 0 || sy >= resY) continue;
      for (let tx = 0; tx < w; tx++) {
        const sx0 = Math.floor((tx - ox) * scale);
        if (sx0 < 0 || sx0 >= resX) continue;
        for (let k = 0; k < sample; k++) {
          const sx = Math.min(resX - 1, sx0 + Math.floor((k * scale) / sample));
          if (px[sy * resX + sx] >= 128) { if (count[ty * w + tx] < 65535) count[ty * w + tx]++; break; }
        }
      }
    }
  }
  finish() {
    const { w, h, count } = this;
    let max = 1;
    for (const v of count) if (v > max) max = v;
    const data = new Uint8Array(w * h * 2);
    const dv = new DataView(data.buffer);
    for (let i = 0; i < w * h; i++) {
      const t = count[i] / max;
      const c = count[i] ? rgb565(150 + 105 * t, 80 + 100 * t, 30 + 40 * t) : rgb565(30, 36, 48);
      dv.setUint16(i * 2, c, true);
    }
    return { width: w, height: h, data };
  }
}

export function makePreview(layers, resX, resY, w = PREVIEW_W, h = PREVIEW_H) {
  const b = new PreviewBuilder(resX, resY, w, h);
  for (const px of layers) b.add(px);
  return b.finish();
}

// ─── writer ──────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Low-level writer. layers: [{ pixels: Uint8Array(resX*resY) }] in print order (layer 0 = touching the plate).
 * settings (mm, s, mm/s): layerHeight, exposure, bottomExposure, bottomLayers, transitionLayers, lightOff,
 *   liftHeight, liftSpeed, liftHeight2, liftSpeed2, retractSpeed, retractSpeed2 (and bottom* variants of the
 *   lift/retract values, defaulting to the normal ones), volumeMl, weightG, price, printTime (s),
 *   model: { minX, minY, minZ, maxX, maxY, maxZ } (mm, centred on the display), supports (bool), supportDensity.
 */
export function writeAnycubic(printer, layers, settings = {}) {
  const p = typeof printer === "string" ? printerById(printer) : printer;
  const [resX, resY] = p.resolution;
  const version = p.version;
  if (version !== 517 && version !== 518) throw new Error(`anycubic: writer supports file versions 517 and 518, not ${version}`);
  const s = { ...p.defaults, layerHeight: 0.05, ...settings };
  for (const k of ["liftHeight", "liftSpeed", "liftHeight2", "liftSpeed2", "retractSpeed", "retractSpeed2"]) {
    const bk = "bottom" + k[0].toUpperCase() + k.slice(1);
    if (s[bk] == null) s[bk] = s[k];
  }
  const n = layers.length;
  const npx = resX * resY;

  // one pass over the masks: PW0-encode, count lit pixels, bounding box, thumbnails. Only the RLE is kept, so a
  // 4096×2560 × 1000-layer print never holds more than one mask in memory (layers may give { get: () => pixels }).
  const prevB = settings.preview ? null : new PreviewBuilder(resX, resY);
  const prev2B = version >= 518 && !settings.preview2 ? new PreviewBuilder(resX, resY, PREVIEW2_W, PREVIEW2_H) : null;
  const defs = [];
  let bx0 = resX, by0 = resY, bx1 = -1, by1 = -1, topLayer = -1;
  for (let i = 0; i < n; i++) {
    const px = layers[i].pixels ?? layers[i].get();
    if (px.length !== npx) throw new Error(`anycubic: layer ${i} has ${px.length} pixels, expected ${resX}×${resY}`);
    let nz = 0;
    for (let y = 0; y < resY; y++) {
      const row = y * resX;
      let first = -1, last = -1;
      for (let x = 0; x < resX; x++) if (px[row + x] >= 16) { nz++; if (first < 0) first = x; last = x; }   // lit after the 4-bit cut
      if (first >= 0) {
        if (first < bx0) bx0 = first; if (last > bx1) bx1 = last; if (y < by0) by0 = y; if (y > by1) by1 = y;
        topLayer = i;
      }
    }
    prevB?.add(px);
    prev2B?.add(px);
    defs.push({ rle: encodePW0(px), nonZero: nz });
  }
  const W = new Writer(1 << 20);

  // file mark: 12-byte name + 13 u32 (version … preview2) = 64 bytes, as CHITUBOX writes for v517 and UVtools for v518
  const MARK_SIZE = 64;
  const addr = {};
  W.seek(MARK_SIZE);

  // HEADER (table length 96, excludes the 16-byte name+length)
  addr.header = W.pos;
  W.str("HEADER", 12); W.u32(96);
  W.f32(p.pixelUm[0]);                       // PixelSizeUm (CHITUBOX: the X pixel, 35 on the Mono 2)
  W.f32(s.layerHeight);
  W.f32(s.exposure);
  W.f32(s.lightOff);                         // WaitTimeBeforeCure / light-off delay, s
  W.f32(s.bottomExposure);
  W.f32(s.bottomLayers);
  W.f32(s.liftHeight);                       // first-stage lift height, as CHITUBOX (UVtools writes the total)
  W.f32(s.liftSpeed);                        // mm/s
  W.f32(s.retractSpeed);                     // mm/s
  W.f32(s.volumeMl ?? 0);
  W.u32(1);                                  // AntiAliasing (1 = off; greys still pass through as 4-bit levels)
  W.u32(resX); W.u32(resY);
  W.f32(s.weightG ?? 0);
  W.f32(s.price ?? 0);
  W.str("$", 4);                             // PriceCurrencySymbol
  W.u32(0);                                  // PerLayerSettings: MUST be 0, else the firmware follows the layer table (UVtools #742)
  W.u32(Math.round(s.printTime ?? 0));
  W.u32(s.transitionLayers);
  W.u32(0);                                  // TransitionLayerType (0 = linear)
  W.u32(1);                                  // AdvancedMode (1 = two-stage lift "TSMC" from EXTRA), as CHITUBOX
  W.u16(s.grey ?? 4);                        // Grey      } CHITUBOX's values on the Mono 2 (meaning not
  W.u16(s.blurLevel ?? 2);                   // BlurLevel } documented; UVtools never sets them)
  W.u32(s.resinType ?? 10);                  // ResinType }
  W.u32(0);                                  // IntelligentMode
  if (W.pos !== addr.header + 16 + 96) throw new Error("anycubic: header size");

  // PREVIEW (table length includes its 16-byte base: 28 + w*h*2)
  const prev = settings.preview ?? prevB.finish();
  addr.preview = W.pos;
  W.str("PREVIEW", 12); W.u32(12 + prev.width * prev.height * 2);    // CHITUBOX: excludes the 16-byte base
  W.u32(prev.width); W.str("*", 4); W.u32(prev.height);                 // CHITUBOX writes "*" (UVtools "x")
  W.bytes(prev.data);

  // grey-level table: UseFullGreyscale, GreyMaxCount = 0 (as CHITUBOX)
  addr.colorTable = W.pos;
  W.u32(0); W.u32(0);

  // LAYERDEF (length = 4 + 32·n, excludes base) — filled after the images are placed
  addr.layerDef = W.pos;
  W.seek(W.pos + 16 + 4 + 32 * n);

  // EXTRA (length field 24, as both CHITUBOX and UVtools write; 52 bytes of data follow)
  addr.extra = W.pos;
  W.str("EXTRA", 12); W.u32(24);
  W.u32(2); W.f32(s.bottomLiftHeight); W.f32(s.bottomLiftSpeed); W.f32(s.bottomRetractSpeed2);
  W.f32(s.bottomLiftHeight2); W.f32(s.bottomLiftSpeed2); W.f32(s.bottomRetractSpeed);
  W.u32(2); W.f32(s.liftHeight); W.f32(s.liftSpeed); W.f32(s.retractSpeed2);
  W.f32(s.liftHeight2); W.f32(s.liftSpeed2); W.f32(s.retractSpeed);

  // MACHINE (length 224 incl. base)
  addr.machine = W.pos;
  W.str("MACHINE", 12); W.u32(224);
  W.str(p.machine.name, 96);
  W.str("pw0Img", 16);
  W.u32(p.machine.maxAA);
  W.u32(p.machine.propertyFields);
  W.f32(p.display.w); W.f32(p.display.h); W.f32(p.bed.h);
  W.u32(p.machine.maxFileVersion);
  W.u32(6506241);                            // MachineBackground (0x634701, same in CHITUBOX and UVtools)
  W.f32(p.pixelUm[0]); W.f32(p.pixelUm[1]);
  for (let i = 0; i < 8; i++) W.u32(0);
  W.u32(1);                                  // DisplayCount
  W.u32(0);
  W.u16(resX); W.u16(resY);
  for (let i = 0; i < 4; i++) W.u32(0);
  if (W.pos !== addr.machine + 224) throw new Error("anycubic: machine size");

  // SOFTWARE (32-byte name, u32 128, 32 version, 64 OS, 32 OpenGL)
  addr.software = W.pos;
  const sw = s.software ?? {};
  W.str(sw.name ?? "RS Print", 32); W.u32(128); W.str(sw.version ?? "1.0", 32); W.str(sw.os ?? "Web", 64);
  W.str(sw.openGL ?? "3.3-CoreProfile", 32);

  // MODEL (12-byte name, no length): bounding box (mm, display-centred), supports flag, support density
  addr.model = W.pos;
  const m = s.model ?? modelBox(p, bx0, by0, bx1, by1, topLayer, s.layerHeight);
  W.str("Model", 12);
  W.f32(m.minX); W.f32(m.minY); W.f32(m.minZ); W.f32(m.maxX); W.f32(m.maxY); W.f32(m.maxZ);
  W.u32(s.supports === false ? 0 : 1); W.f32(s.supportDensity ?? 50);

  // SUBIMGS (length incl. base = 24 + 44·n) — filled after the images
  addr.subImgs = W.pos;
  W.seek(W.pos + 24 + 44 * n);

  // PREVIEW2 (v518 only): 320×190 RGB565, colours 4293/0
  addr.preview2 = 0;
  if (version >= 518) {
    const p2 = settings.preview2 ?? prev2B.finish();
    addr.preview2 = W.pos;
    W.str("PREVIEW2", 12); W.u32(28 + p2.width * p2.height * 2);
    W.u32(p2.width); W.u16(4293); W.u16(0); W.u32(p2.height);
    W.bytes(p2.data);
  }

  // layer images
  addr.layerImage = W.pos;
  for (const d of defs) {
    d.address = W.pos;
    d.length = d.rle.length;
    W.bytes(d.rle);
    d.rle = null;
  }
  const end = W.len;

  // LAYERDEF entries
  W.seek(addr.layerDef);
  W.str("LAYERDEF", 12); W.u32(4 + 32 * n); W.u32(n);
  // per-layer heights as float32 differences of float32-accumulated positions (matches CHITUBOX to the 7th digit)
  let zPrev = 0;
  for (let i = 0; i < n; i++) {
    const bottom = i < s.bottomLayers;
    const zNext = f32(zPrev + f32(s.layerHeight));
    const lh = layers[i].height ?? f32(zNext - zPrev);
    zPrev = zNext;
    W.u32(defs[i].address); W.u32(defs[i].length);
    W.f32(bottom ? s.bottomLiftHeight : s.liftHeight);
    W.f32((bottom ? s.bottomLiftSpeed : s.liftSpeed) * 60);       // mm/min here (CHITUBOX)
    W.f32(layers[i].exposure ?? exposureFor(i, s));
    W.f32(lh);
    W.u32(defs[i].nonZero); W.u32(0);
  }
  // SUBIMGS entries
  W.seek(addr.subImgs);
  W.str("SUBIMGS", 12); W.u32(24 + 44 * n); W.u32(n); W.u32(1);
  for (let i = 0; i < n; i++) {
    W.u32(defs[i].address); W.u32(defs[i].length); W.u32(defs[i].nonZero);
    for (let k = 0; k < 8; k++) W.u32(0);
  }
  // file mark
  W.seek(0);
  W.str(MARK, 12);
  W.u32(version);
  W.u32(11);                                 // NumberOfTables (CHITUBOX v517 and UVtools v518)
  W.u32(addr.header); W.u32(addr.software); W.u32(addr.preview); W.u32(addr.colorTable); W.u32(addr.layerDef);
  W.u32(addr.extra); W.u32(addr.machine); W.u32(addr.layerImage); W.u32(addr.model); W.u32(addr.subImgs);
  W.u32(addr.preview2);
  W.seek(end);
  return W.out();
}

/**
 * Exposure written in the layer table for layer i: bottom layers, then a linear transition, then normal. The step
 * (bottom − normal) / (bottomLayers + transition + 1) reproduces CHITUBOX's table exactly for 5 bottom + 10 transition
 * layers (25 s → 2.5 s: 23.59375, 22.1875 …); with PerLayerSettings = 0 the printer computes its own transition from
 * the header, so this table is informational.
 */
export function exposureFor(i, s) {
  if (i < s.bottomLayers) return s.bottomExposure;
  const t = s.transitionLayers | 0;
  if (t > 0 && i < s.bottomLayers + t) {
    const k = i - s.bottomLayers + 1;
    return s.bottomExposure - ((s.bottomExposure - s.exposure) * k) / (s.bottomLayers + t + 1);
  }
  return s.exposure;
}

function modelBox(p, x0, y0, x1, y1, topLayer, layerHeight) {
  const [resX, resY] = p.resolution;
  const zTop = (topLayer + 1) * layerHeight;
  if (x1 < 0) return { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
  const mx = p.display.w / resX, my = p.display.h / resY;
  // back to the scene frame (image column = −X, row = −Y, both centred), as CHITUBOX's MODEL box is
  return {
    minX: round(p.display.w / 2 - (x1 + 1) * mx, 4), maxX: round(p.display.w / 2 - x0 * mx, 4),
    minY: round(p.display.h / 2 - (y1 + 1) * my, 4), maxY: round(p.display.h / 2 - y0 * my, 4),
    minZ: 0, maxZ: round(zTop, 4),
  };
}

// ─── SL1 → Anycubic ──────────────────────────────────────────────────────────────────────────────────────────────────
/** Parse an ini body ("key = value" lines) into an object of strings. */
export function parseIni(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([^#;=\s][^=]*?)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/**
 * Open an .sl1 zip: { config, prusa, names, width, height, layer(i) → grey Uint8Array }. Masks are decoded on demand
 * (one at a time), so a full-resolution print never needs all of them in memory.
 */
export function readSl1(sl1Bytes) {
  const files = unzipSync(sl1Bytes instanceof Uint8Array ? sl1Bytes : new Uint8Array(sl1Bytes));
  const td = new TextDecoder();
  const config = files["config.ini"] ? parseIni(td.decode(files["config.ini"])) : {};
  const prusa = files["prusaslicer.ini"] ? parseIni(td.decode(files["prusaslicer.ini"])) : {};
  // layer masks: <jobDir><5 digits>.png at the zip root (three-slicer: plate00000.png …; thumbnails live in thumbnail/)
  const names = Object.keys(files).filter((k) => /^[^/]*\d{5}\.png$/i.test(k)).sort();
  if (!names.length) throw new Error("This .sl1 has no layer pictures in it.");
  const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const width = dv(files[names[0]]).getUint32(16), height = dv(files[names[0]]).getUint32(20);   // IHDR
  const layer = (i) => {
    const img = decodePng(files[names[i]]);
    if (img.width !== width || img.height !== height) throw new Error(`Layer ${names[i]} has a different size`);
    return img.gray;
  };
  return { config, prusa, names, width, height, layer, files };
}

/**
 * Nearest-neighbour resample by pixel centres, both images centred on the same point. srcMm / dstMm: the physical
 * size { w, h } of each image; when srcMm is unknown the source is assumed to cover the same area as the target.
 * Returns { gray, clipped } — clipped counts lit source pixels that fall outside the target (part off the screen).
 */
export function resample(gray, w, h, W2, H2, srcMm = null, dstMm = null) {
  if (w === W2 && h === H2 && !srcMm) return { gray, clipped: 0 };
  const sMm = srcMm ?? dstMm ?? { w: 1, h: 1 }, dMm = dstMm ?? sMm;
  const out = new Uint8Array(W2 * H2);
  const kx = (dMm.w / W2) * (w / sMm.w), ky = (dMm.h / H2) * (h / sMm.h);       // source pixels per target pixel
  const ox = w / 2 - (W2 / 2) * kx, oy = h / 2 - (H2 / 2) * ky;
  for (let y = 0; y < H2; y++) {
    const sy = Math.floor(oy + (y + 0.5) * ky);
    if (sy < 0 || sy >= h) continue;
    for (let x = 0; x < W2; x++) {
      const sx = Math.floor(ox + (x + 0.5) * kx);
      if (sx >= 0 && sx < w) out[y * W2 + x] = gray[sy * w + sx];
    }
  }
  // lit source pixels outside the target window
  let clipped = 0;
  const x0 = ox, x1 = ox + W2 * kx, y0 = oy, y1 = oy + H2 * ky;
  if (x0 > 0 || y0 > 0 || x1 < w || y1 < h) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (gray[y * w + x] >= 128 && (x + 0.5 < x0 || x + 0.5 > x1 || y + 0.5 < y0 || y + 0.5 > y1)) clipped++;
    }
  }
  return { gray: out, clipped };
}

/**
 * Portrait mask (three-slicer's default SL1 raster: col = Y, row = mirrored X) → the landscape grid that
 * slicerSettings() produces (row = mirrored Y, col = mirrored X). L[y][x] = P[x][H-1-y].
 */
export function portraitToLandscape(gray, pw, ph) {
  const W2 = ph, H2 = pw, out = new Uint8Array(W2 * H2);
  for (let y = 0; y < H2; y++) for (let x = 0; x < W2; x++) out[y * W2 + x] = gray[x * pw + (pw - 1 - y)];
  return out;
}

const num = (v, d) => { const x = parseFloat(v); return Number.isFinite(x) ? x : d; };

/**
 * sl1Bytes: three-slicer's .sl1 export. printer: an ANYCUBIC_PRINTERS entry or id.
 * opts: { name, exposure, bottomExposure, bottomLayers, transitionLayers, lightOff, lift…, retract…, orientation:
 *   "auto" | "landscape" | "portrait", resample: true, sourceDisplay: { w, h } mm of the slice's screen if it was not
 *   this printer's, keepGrey: false } — anything not given comes from config.ini, then the printer.
 *   display: the display_* settings it was sliced with (default: this printer's), redraw: false to keep the slicer's
 *   layers exactly as they are.
 * Returns { bytes, filename, warnings, redrawn } — redrawn: the layers the slicer had drawn wrongly (redraw.js).
 */
export function sl1ToAnycubic(sl1Bytes, printer, opts = {}) {
  const p = typeof printer === "string" ? printerById(printer) : printer;
  if (!p) throw new Error("Unknown printer");
  const [resX, resY] = p.resolution;
  const sl1 = readSl1(sl1Bytes);
  const c = sl1.config;
  const warnings = [];

  let { width, height } = sl1;
  const steps = [];                                  // per-layer transforms, applied lazily
  const orient = opts.orientation ?? "auto";
  if (orient === "portrait" || (orient === "auto" && width === resY && height === resX && resX !== resY)) {
    const [pw, ph] = [width, height];
    steps.push((g) => portraitToLandscape(g, pw, ph));
    [width, height] = [height, width];
    warnings.push("The slice was made sideways (portrait), so it was turned to fit this printer.");
  }
  let clipped = 0;
  if (width !== resX || height !== resY || opts.sourceDisplay) {
    if (opts.resample === false) throw new Error(`The slice is ${width}×${height} pixels but this printer needs ${resX}×${resY}. Slice again with this printer picked.`);
    const [sw, sh] = [width, height];
    steps.push((g) => { const r = resample(g, sw, sh, resX, resY, opts.sourceDisplay ?? null, p.display); clipped += r.clipped; return r.gray; });
    if (!opts.sourceDisplay) {
      warnings.push(`The slice was made for a ${width}×${height} screen, not this printer's ${resX}×${resY}, so it was stretched to fit — sizes may be off. Pick this printer and slice again for an exact print.`);
    } else if (width !== resX || height !== resY) {
      warnings.push(`The slice was made for a different screen, so it was redrawn on this printer's ${resX}×${resY} pixels. Slicing again with this printer picked gives the sharpest edges.`);
    }
  }
  // The Mono 2 files from CHITUBOX (anti-aliasing off) hold only black and white. Grey levels are valid PW0, but we
  // keep to what is known to print unless asked: every pixel ≥ 128 is lit.
  if (!opts.keepGrey) steps.push((g) => { for (let i = 0; i < g.length; i++) g[i] = g[i] >= 128 ? 255 : 0; return g; });
  // opts.onProgress(done, total): the app shows a progress bar while a thousand masks are decoded (RS Print)
  const layerHeight = num(opts.layerHeight ?? c.layerHeight, 0.05);
  const check = opts.redraw === false ? null : layerChecker({ files: sl1.files, count: sl1.names.length, width: sl1.width, height: sl1.height,
    layerHeight: num(c.layerHeight, layerHeight), settings: opts.display ?? slicerSettings(p), layer: sl1.layer });
  const source = (i) => { const g = sl1.layer(i); return check ? check.fix(i, g) : g; };
  const getLayer = (i) => { if (opts.onProgress && i % 10 === 0) opts.onProgress(i, sl1.names.length); return steps.reduce((g, f) => f(g), source(i)); };

  const exposure = num(opts.exposure ?? c.expTime, p.defaults.exposure);
  const bottomExposure = num(opts.bottomExposure ?? c.expTimeFirst, p.defaults.bottomExposure);
  // SL1 has one first-layer exposure plus numFade layers fading to the normal time; Anycubic has a bottom-layer
  // count plus transition layers. Map: bottomLayers from opts or the printer default, transition = numFade.
  const bottomLayers = Math.max(1, Math.round(num(opts.bottomLayers, p.defaults.bottomLayers)));
  const transitionLayers = Math.max(0, Math.round(num(opts.transitionLayers ?? c.numFade, p.defaults.transitionLayers)));
  const settings = {
    ...p.defaults,
    ...pick(opts, ["lightOff", "liftHeight", "liftSpeed", "liftHeight2", "liftSpeed2", "retractSpeed", "retractSpeed2",
      "bottomLiftHeight", "bottomLiftSpeed", "bottomLiftHeight2", "bottomLiftSpeed2", "bottomRetractSpeed", "bottomRetractSpeed2",
      "supports", "supportDensity", "price", "weightG"]),
    layerHeight, exposure, bottomExposure, bottomLayers, transitionLayers,
    volumeMl: num(opts.volumeMl ?? c.usedMaterial, 0),
    printTime: num(opts.printTime ?? c.printTime, 0),
  };
  if (settings.weightG == null) settings.weightG = round(settings.volumeMl * 1.1, 3);   // typical resin ~1.1 g/ml
  const layers = sl1.names.map((_, i) => ({ get: () => getLayer(i) }));
  const bytes = writeAnycubic(p, layers, settings);
  if (clipped) warnings.push("Part of the print is outside this printer's screen and was cut off. Move or shrink the part and slice again.");
  const base = String(opts.name ?? c.jobDir ?? "print").replace(/[^\w\- ]+/g, "_").trim() || "print";
  return { bytes, filename: `${base}.${p.ext}`, warnings, redrawn: check ? check.redrawn : [] };
}

const pick = (o, keys) => { const r = {}; for (const k of keys) if (o[k] != null) r[k] = o[k]; return r; };

// ─── parser ──────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Parse any Photon Workshop binary file (v1/515/516/517/518). Returns { mark, header, preview, colorTable, extra,
 * machine, software, model, subImgs, preview2, layerDefs, layers: [{ z, height, exposure, liftHeight, liftSpeed,
 * nonZero, address, length, pixels? }] }. opts.decode = false skips decoding layer images.
 */
export function parseAnycubic(input, { decode = true } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const r = new Reader(bytes);
  const mark = { name: r.str(12), version: r.u32(), numberOfTables: r.u32(), header: r.u32() };
  if (mark.name !== MARK) throw new Error("Not an Anycubic Photon Workshop file");
  const slots = (mark.header - 24) / 4;          // u32 address slots after HeaderAddress
  const order = ["software", "preview", "colorTable", "layerDef", "extra"];
  if (mark.version >= 516 || slots >= 7) order.push("machine");
  order.push("layerImage", "model", "subImgs", "preview2");
  for (let i = 0; i < Math.min(slots, order.length); i++) mark[order[i]] = r.u32();
  mark.size = mark.header;

  r.pos = mark.header;
  const header = { tableName: r.str(12), tableLength: r.u32() };
  const H = header, hs = r.pos;
  Object.assign(H, {
    pixelSizeUm: r.f32(), layerHeight: r.f32(), exposure: r.f32(), lightOff: r.f32(), bottomExposure: r.f32(),
    bottomLayers: r.f32(), liftHeight: r.f32(), liftSpeed: r.f32(), retractSpeed: r.f32(), volumeMl: r.f32(),
    antiAliasing: r.u32(), resolutionX: r.u32(), resolutionY: r.u32(), weightG: r.f32(), price: r.f32(),
    currency: r.str(4), perLayerSettings: r.u32(), printTime: r.u32(), transitionLayers: r.u32(), transitionType: r.u32(),
  });
  if (H.tableLength >= 84) H.advancedMode = r.u32();
  if (H.tableLength >= 86) H.grey = r.u16();
  if (H.tableLength >= 88) H.blurLevel = r.u16();
  if (H.tableLength >= 92) H.resinType = r.u32();
  if (H.tableLength >= 96) H.intelligentMode = r.u32();
  if (r.pos - hs !== H.tableLength) throw new Error(`HEADER length ${H.tableLength} but ${r.pos - hs} bytes read`);
  const resX = H.resolutionX, resY = H.resolutionY;

  const readPreview = (at, two) => {
    r.pos = at;
    const t = { tableName: r.str(12), tableLength: r.u32(), width: r.u32() };
    if (two) { t.color1 = r.u16(); t.color2 = r.u16(); } else t.mark = r.str(4);
    t.height = r.u32();
    t.data = bytes.subarray(r.pos, r.pos + t.width * t.height * 2);
    return t;
  };
  const preview = mark.preview ? readPreview(mark.preview, false) : null;
  const preview2 = mark.preview2 ? readPreview(mark.preview2, true) : null;

  let colorTable = null;
  if (mark.colorTable) {
    r.pos = mark.colorTable;
    colorTable = { useFullGreyscale: r.u32(), greyMaxCount: r.u32() };
    colorTable.grey = Array.from(bytes.subarray(r.pos, r.pos + colorTable.greyMaxCount));
  }

  let extra = null;
  if (mark.extra && mark.version >= 516) {
    r.pos = mark.extra;
    extra = { tableName: r.str(12), tableLength: r.u32(),
      bottomLiftCount: r.u32(), bottomLiftHeight: r.f32(), bottomLiftSpeed: r.f32(), bottomRetractSpeed2: r.f32(),
      bottomLiftHeight2: r.f32(), bottomLiftSpeed2: r.f32(), bottomRetractSpeed: r.f32(),
      liftCount: r.u32(), liftHeight: r.f32(), liftSpeed: r.f32(), retractSpeed2: r.f32(),
      liftHeight2: r.f32(), liftSpeed2: r.f32(), retractSpeed: r.f32() };
  }

  let machine = null;
  if (mark.machine) {
    r.pos = mark.machine;
    const ms = r.pos;
    machine = { tableName: r.str(12), tableLength: r.u32(), name: r.str(96), imageFormat: r.str(16), maxAA: r.u32(),
      propertyFields: r.u32(), displayWidth: r.f32(), displayHeight: r.f32(), machineZ: r.f32(), maxFileVersion: r.u32(),
      background: r.u32() };
    if (machine.tableLength >= 160) machine.pixelWidthUm = r.f32();
    if (machine.tableLength >= 164) machine.pixelHeightUm = r.f32();
    if (machine.tableLength >= 200) { r.pos = ms + 196; machine.displayCount = r.u32(); }
    if (machine.tableLength >= 208) { r.pos = ms + 204; machine.resolutionX = r.u16(); machine.resolutionY = r.u16(); }
  }

  let software = null;
  if (mark.software && mark.version >= 517) {
    r.pos = mark.software;
    software = { name: r.str(32), tableLength: r.u32(), version: r.str(32), os: r.str(64), openGL: r.str(32) };
  }

  let model = null;
  if (mark.model) {
    r.pos = mark.model;
    model = { tableName: r.str(12) };
    // CHITUBOX writes no length field here; UVtools writes "MODEL" + 48
    const peek = r.dv.getUint32(r.pos, true);
    if (peek === 48) model.tableLength = r.u32();
    Object.assign(model, { minX: r.f32(), minY: r.f32(), minZ: r.f32(), maxX: r.f32(), maxY: r.f32(), maxZ: r.f32(),
      supports: r.u32(), supportDensity: r.f32() });
  }

  let subImgs = null;
  if (mark.subImgs) {
    r.pos = mark.subImgs;
    subImgs = { tableName: r.str(12), tableLength: r.u32(), count: r.u32(), index: r.u32(), entries: [] };
    for (let i = 0; i < subImgs.count; i++) {
      const e = { address: r.u32(), length: r.u32(), nonZero: r.u32() };
      r.pos += 32;
      subImgs.entries.push(e);
    }
  }

  r.pos = mark.layerDef;
  const ld = { tableName: r.str(12), tableLength: r.u32(), count: r.u32() };
  if (ld.tableName !== "LAYERDEF") throw new Error("LAYERDEF table missing");
  const layers = [];
  let z = 0;
  for (let i = 0; i < ld.count; i++) {
    const L = { address: r.u32(), length: r.u32(), liftHeight: r.f32(), liftSpeed: r.f32(), exposure: r.f32(),
      height: r.f32(), nonZero: r.u32(), padding: r.u32() };
    z += L.height;
    L.z = z;
    layers.push(L);
  }
  if (decode) {
    for (const L of layers) L.pixels = decodePW0(bytes.subarray(L.address, L.address + L.length), resX * resY);
  }
  return { mark, header, preview, preview2, colorTable, extra, machine, software, model, subImgs, layerDef: ld, layers,
    resolution: [resX, resY] };
}
