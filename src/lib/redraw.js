// RS Print — puts right the resin layers three-slicer draws wrongly. No DOM: runs in a Web Worker and in Node.
//
// three-slicer (0.3.5, and still 0.5.0) returns a wrong outline for some layers of a perfectly closed mesh: about 4 %
// of the layers of a tilted tube, usually one 0.05 mm layer at a time (github.com/researchase/rs-print/issues/1). Its
// .sl1 export carries the shapes it sliced (Metadata/threeslicer_scene.bin), so each layer is drawn again here straight
// from the triangles and compared; only a layer that is really wrong is replaced.
//
// The strict drawing needs no outline to be joined up: the triangles are cut at the layer's middle height, both
// triangles of an edge compute the same cut point, and each pixel row is filled by winding number, so overlapping
// shells merge and an inner, inverted shell (a hollow) stays empty.
import { unzipSync, zipSync } from "fflate";
import { parseStl } from "./mesh.js";
import { decodePng, encodeGrayPng } from "./png.js";

export const SCENE = "Metadata/threeslicer_scene.bin";

/** The shapes inside a three-slicer .sl1: { lift (mm), model, support, pad } as triangle soups, or null. */
export function readScene(bytes) {
  if (!bytes || bytes.length < 20 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== "TSS1") return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lift = dv.getFloat32(4, true);
  let at = 8;
  const block = (size) => {
    if (at + 4 > bytes.length) return null;
    const n = dv.getUint32(at, true);
    at += 4;
    if (at + n * size > bytes.length) return null;
    const b = bytes.slice(at, at + n * size);
    at += n * size;
    return size === 1 ? b : new Float32Array(b.buffer);
  };
  const stl = block(1), support = block(4), pad = block(4);
  if (!stl || !support || !pad || !stl.length) return null;
  return { lift, model: parseStl(stl), support, pad };
}

/** Plate millimetres → pixel position of the layer picture (the same mapping as three-slicer's sl1_write). */
export function displayMap(s) {
  const pos = (v, d) => (Number(v) > 0 ? Number(v) : d);
  const W = pos(s.display_width, 120.96), H = pos(s.display_height, 68.04);
  const nx = Math.round(pos(s.display_pixels_x, 2560)), ny = Math.round(pos(s.display_pixels_y, 1440));
  const mx = s.display_mirror_x !== false, my = s.display_mirror_y === true;
  const along = (x) => ((mx ? W / 2 - x : x + W / 2) * nx) / W, across = (y) => ((my ? H / 2 - y : y + H / 2) * ny) / H;
  return (s.display_orientation ?? "portrait") !== "landscape"
    ? { width: ny, height: nx, map: (x, y) => [across(y), along(x)] }
    : { width: nx, height: ny, map: (x, y) => [along(x), across(y)] };
}

/** Sort triangles by the layers they can touch. tri: 9 numbers per triangle; dz: how far the shape is lifted (mm). */
export function sliceable(tri, layerHeight, dz = 0) {
  const n = Math.floor(tri.length / 9), from = new Int32Array(n), to = new Int32Array(n);
  let top = -1;
  for (let i = 0; i < n; i++) {
    const a = tri[9 * i + 2], b = tri[9 * i + 5], c = tri[9 * i + 8];
    // one layer of slack each way: rounding here must never drop a triangle, drawLayer() does the exact test
    from[i] = Math.max(0, Math.floor((Math.min(a, b, c) + dz) / layerHeight - 0.5));
    to[i] = Math.ceil((Math.max(a, b, c) + dz) / layerHeight - 0.5) + 1;
    if (to[i] > top) top = to[i];
  }
  const start = new Uint32Array(Math.max(0, top) + 2);
  for (let i = 0; i < n; i++) for (let k = from[i]; k < to[i]; k++) start[k + 1]++;
  for (let k = 0; k + 1 < start.length; k++) start[k + 1] += start[k];
  const list = new Uint32Array(start[start.length - 1]), at = start.slice();
  for (let i = 0; i < n; i++) for (let k = from[i]; k < to[i]; k++) list[at[k]++] = i;
  return { tri, layerHeight, dz, start, list };
}

/** Draw layer i of one shape into mask (255 = solid). Returns the number of pixel rows left open (0 for a closed mesh). */
export function drawLayer(shape, i, view, mask) {
  const { tri, start, list } = shape;
  if (i + 1 >= start.length) return 0;
  const z = (i + 0.5) * shape.layerHeight - shape.dz, rows = new Map(), seg = [0, 0, 0, 0];
  for (let q = start[i]; q < start[i + 1]; q++) {
    const o = 9 * list[q];
    let cuts = 0;
    for (let k = 0; k < 3; k++) {
      const a = o + 3 * k, b = o + 3 * ((k + 1) % 3), aboveA = tri[a + 2] >= z, aboveB = tri[b + 2] >= z;
      if (aboveA === aboveB) continue;
      const lo = aboveA ? b : a, hi = aboveA ? a : b;            // always from the lower end: both neighbours agree
      const t = (z - tri[lo + 2]) / (tri[hi + 2] - tri[lo + 2]), w = aboveB ? 0 : 2;
      seg[w] = tri[lo] + (tri[hi] - tri[lo]) * t;
      seg[w + 1] = tri[lo + 1] + (tri[hi + 1] - tri[lo + 1]) * t;
      cuts++;
    }
    if (cuts !== 2) continue;
    const [ax, ay] = view.map(seg[0], seg[1]), [bx, by] = view.map(seg[2], seg[3]);
    if (ay === by) continue;
    const down = by > ay, x0 = down ? ax : bx, y0 = down ? ay : by, x1 = down ? bx : ax, y1 = down ? by : ay;
    for (let r = Math.max(0, Math.ceil(y0 - 0.5)); r < view.height && r + 0.5 < y1; r++) {
      let row = rows.get(r);
      if (!row) rows.set(r, (row = []));
      row.push([x0 + ((r + 0.5 - y0) / (y1 - y0)) * (x1 - x0), down ? 1 : -1]);
    }
  }
  let open = 0;
  for (const [r, row] of rows) {
    row.sort((p, q) => p[0] - q[0]);
    let wind = 0;
    for (let k = 0; k < row.length; k++) {
      wind += row[k][1];
      if (!wind || k + 1 === row.length) continue;
      const a = Math.max(0, Math.ceil(row[k][0] - 0.5)), b = Math.min(view.width, Math.ceil(row[k + 1][0] - 0.5));
      if (b > a) mask.fill(255, r * view.width + a, r * view.width + b);
    }
    if (wind) open++;
  }
  return open;
}

/**
 * How many pixels differ for real. A pixel counts only if both pictures are plain (no edge) within 2 pixels of it, so
 * an edge that moved by a pixel or two, or an anti-aliased one, is not a fault.
 */
export function wrongPixels(mask, strict, width, height) {
  let n = 0;
  // nearly every pixel agrees: step over those four at a time
  const words = !(mask.byteOffset & 3) && !(strict.byteOffset & 3), four = (g) => new Uint32Array(g.buffer, g.byteOffset, g.length >> 2);
  const a = words ? four(mask) : null, b = words ? four(strict) : null;
  for (let y = 2; y < height - 2; y++) {
    for (let p = y * width + 2, end = (y + 1) * width - 2; p < end; p++) {
      if (words && !(p & 3)) { while (p + 4 <= end && a[p >> 2] === b[p >> 2]) p += 4; if (p >= end) break; }
      const on = mask[p] >= 128, want = strict[p] >= 128;
      if (on === want) continue;
      let plain = true;
      for (const q of [p - 2, p + 2, p - 2 * width, p + 2 * width]) if (mask[q] >= 128 !== on || strict[q] >= 128 !== want) { plain = false; break; }
      if (plain) n++;
    }
  }
  return n;
}

const FAULT_PIXELS = 20;      // smaller differences are specks, not a wrong outline
const TRUST = 0.4;            // if more of the layers than this disagree, the shapes do not match the slice: hands off

/**
 * A checker for one resin slice. files: the unzipped .sl1; count: layers; settings: the display_* keys it was sliced
 * with; layer(i): the slicer's mask. Returns { fix(i, mask) → mask, redrawn: [layer…] } or null when it cannot help
 * (no shapes in the file, another screen, or the shapes do not line up).
 */
export function layerChecker({ files, count, width, height, layerHeight, settings, layer }) {
  const scene = readScene(files[SCENE]), view = displayMap(settings);
  if (!scene || view.width !== width || view.height !== height || !(layerHeight > 0)) return null;
  const shapes = [sliceable(scene.model, layerHeight, scene.lift), sliceable(scene.support, layerHeight), sliceable(scene.pad, layerHeight)];
  const strict = new Uint8Array(width * height), redrawn = [];
  const judge = (i, mask) => {
    strict.fill(0);
    let open = 0;
    for (const s of shapes) open += drawLayer(s, i, view, strict);
    return !open && wrongPixels(mask, strict, width, height) > FAULT_PIXELS;
  };
  const samples = Math.min(count, 25);
  let off = 0;
  for (let k = 0; k < samples; k++) { const i = Math.floor(((k + 0.5) * count) / samples); if (judge(i, layer(i))) off++; }
  if (off > Math.max(2, samples * TRUST)) return null;
  return {
    redrawn,
    fix(i, mask) {
      if (!judge(i, mask)) return mask;
      redrawn.push(i);
      return strict.slice();
    },
  };
}

/** Correct a three-slicer .sl1 for printers that read .sl1 themselves. Returns { bytes, redrawn: [layer…] }. */
export function repairSl1(sl1Bytes, settings, { onProgress } = {}) {
  const files = unzipSync(sl1Bytes), names = Object.keys(files).filter((k) => /^[^/]*\d{5}\.png$/i.test(k)).sort();
  if (!names.length) return { bytes: sl1Bytes, redrawn: [] };
  const first = decodePng(files[names[0]]), ini = files["config.ini"] ? new TextDecoder().decode(files["config.ini"]) : "";
  const layerHeight = parseFloat((/^\s*layerHeight\s*=\s*(\S+)/m.exec(ini) || [])[1]), layer = (i) => decodePng(files[names[i]]).gray;
  const check = layerChecker({ files, count: names.length, width: first.width, height: first.height, layerHeight, settings, layer });
  if (!check) return { bytes: sl1Bytes, redrawn: [] };
  for (let i = 0; i < names.length; i++) {
    if (onProgress && i % 10 === 0) onProgress(i, names.length);
    const mask = layer(i), good = check.fix(i, mask);
    if (good !== mask) files[names[i]] = encodeGrayPng(good, first.width, first.height);
  }
  if (!check.redrawn.length) return { bytes: sl1Bytes, redrawn: [] };
  const out = {};
  for (const [k, v] of Object.entries(files)) out[k] = [v, { level: /\.png$/i.test(k) ? 0 : 6 }];
  return { bytes: zipSync(out), redrawn: check.redrawn };
}
