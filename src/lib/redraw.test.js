import { describe, it, expect } from "vitest";
import { readdirSync } from "node:fs";
import { unzipSync } from "fflate";
import { createSlicer } from "three-slicer";
import { deriveSlaParams } from "three-slicer/settings";
import { SCENE, readScene, displayMap, sliceable, drawLayer, wrongPixels, layerChecker, repairSl1 } from "./redraw.js";
import { decodePng } from "./png.js";
import { toStl } from "./mesh.js";
import { printerById, slicerSettings, sl1ToAnycubic, parseAnycubic } from "./anycubic.js";

// three-slicer-viewer's own .sl1 writer, so the test file is what the app really exports
const dist = new URL("../../node_modules/three-slicer-viewer/dist/", import.meta.url);
const { m: writeSl1 } = await import(/* @vite-ignore */ new URL(readdirSync(dist).find((f) => /^sl1_write/.test(f)), dist).href);

// the Mono 2 on a small, coarse screen, so whole prints stay quick
const P = { ...printerById("photon-mono-2"), id: "mono2-small", resolution: [640, 400], display: { w: 32, h: 20 } };
const DISPLAY = slicerSettings(P), PIXEL = (32 / 640) * (20 / 400), LH = 0.05;

// a closed ring of N sides, radius outer..inner, tilted; optionally with an inner, inverted shell (a hollow part)
function tube(deg, { N = 96, H = 12, Ro = 5, Ri = 3 } = {}) {
  const c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180), out = [];
  const v = (r, k, z) => { const a = ((k % N) / N) * 2 * Math.PI, x = r * Math.cos(a); return [x * c + z * s, r * Math.sin(a), -x * s + z * c]; };
  const quad = (a, b, d, e) => out.push(...a, ...b, ...d, ...a, ...d, ...e);
  for (let k = 0; k < N; k++) {
    quad(v(Ro, k, 0), v(Ro, k + 1, 0), v(Ro, k + 1, H), v(Ro, k, H));
    quad(v(Ri, k + 1, 0), v(Ri, k, 0), v(Ri, k, H), v(Ri, k + 1, H));
    quad(v(Ro, k, H), v(Ro, k + 1, H), v(Ri, k + 1, H), v(Ri, k, H));
    quad(v(Ro, k + 1, 0), v(Ro, k, 0), v(Ri, k, 0), v(Ri, k + 1, 0));
  }
  return Float32Array.from(out);
}
function box(a, b, flip = false) {
  const p = (i) => [i & 1 ? b[0] : a[0], i & 2 ? b[1] : a[1], i & 4 ? b[2] : a[2]], out = [];
  for (const [w, x, y, z] of [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]])
    for (const t of [[w, x, y], [w, y, z]]) for (const i of flip ? [...t].reverse() : t) out.push(...p(i));
  return out;
}
// seat on z = 0 and centre, as the app does before slicing
function seat(tri) {
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9], out = new Float32Array(tri.length);
  for (let i = 0; i < tri.length; i++) { lo[i % 3] = Math.min(lo[i % 3], tri[i]); hi[i % 3] = Math.max(hi[i % 3], tri[i]); }
  const d = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]];
  for (let i = 0; i < tri.length; i++) out[i] = tri[i] - d[i % 3];
  return out;
}
let engine;
async function slice(tri, { supports = false } = {}) {
  engine ??= await createSlicer();
  const params = deriveSlaParams({ printer_technology: "SLA", ...DISPLAY, layer_height: LH, initial_layer_height: LH, exposure_time: 2.5,
    initial_exposure_time: 25, supports_enable: supports, pad_enable: supports });
  const stl = new Uint8Array(toStl(tri, "part")), r = engine.sliceSla(stl, params);
  if (r.error) throw new Error(String(r.error));
  const bytes = await writeSl1({ layers: r.layers, params, stats: r.stats, jobName: "plate", timestamp: "", aa: 1,
    scene: { modelSTL: stl, supportMesh: r.support_mesh, padMesh: r.pad_mesh, lift: r.stats.lift_layers * LH } });
  return { bytes, layers: r.layers.length, lift: r.stats.lift_layers };
}
// solid area (mm²) of a flat cut through a closed mesh, straight from its triangles
function cutArea(tri, z) {
  let A = 0;
  for (let o = 0; o < tri.length; o += 9) {
    let p, q;
    for (let k = 0; k < 3; k++) {
      const a = o + 3 * k, b = o + 3 * ((k + 1) % 3), ua = tri[a + 2] >= z, ub = tri[b + 2] >= z;
      if (ua === ub) continue;
      const t = (z - tri[a + 2]) / (tri[b + 2] - tri[a + 2]), P2 = [tri[a] + (tri[b] - tri[a]) * t, tri[a + 1] + (tri[b + 1] - tri[a + 1]) * t];
      if (ub) p = P2; else q = P2;
    }
    if (p && q) A += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(A / 2);
}
const lit = (g) => { let n = 0; for (const v of g) if (v >= 128) n++; return n * PIXEL; };
const wrongAreas = (masks, tri, lift = 0) => masks.filter((g, i) => i >= lift && Math.abs(lit(g) - cutArea(tri, (i - lift + 0.5) * LH)) > 1).length;
const masksOf = (sl1) => { const f = unzipSync(sl1); return Object.keys(f).filter((k) => /^plate\d{5}\.png$/.test(k)).sort().map((k) => decodePng(f[k]).gray); };
const drawAll = (tri, i, dz = 0) => { const v = displayMap(DISPLAY), m = new Uint8Array(v.width * v.height), open = drawLayer(sliceable(tri, LH, dz), i, v, m); return { m, open }; };

describe("strict drawing", () => {
  it("draws every layer of a tilted tube with the right area and nothing left open", () => {
    for (const deg of [15, 30, 60]) {
      const tri = seat(tube(deg)), v = displayMap(DISPLAY), shape = sliceable(tri, LH), m = new Uint8Array(v.width * v.height);
      for (let i = 0; i < 200; i++) {
        m.fill(0);
        expect(drawLayer(shape, i, v, m)).toBe(0);
        expect(Math.abs(lit(m) - cutArea(tri, (i + 0.5) * LH))).toBeLessThan(0.6);
      }
    }
  });
  it("merges overlapping shells and keeps a hollow empty", () => {
    const two = Float32Array.from([...box([-4, -2, 0], [1, 2, 2]), ...box([-1, -2, 0], [4, 2, 2])]);
    expect(lit(drawAll(two, 10).m)).toBeCloseTo(32, 0);
    const hollow = Float32Array.from([...box([-4, -4, 0], [4, 4, 4]), ...box([-2, -2, 1], [2, 2, 3], true)]);
    expect(lit(drawAll(hollow, 40).m)).toBeCloseTo(48, 0);
    expect(lit(drawAll(hollow, 5).m)).toBeCloseTo(64, 0);
  });
  it("says so when the mesh is not closed", () => {
    const b = box([-4, -4, 0], [4, 4, 4]);
    expect(drawAll(Float32Array.from(b), 20).open).toBe(0);
    expect(drawAll(Float32Array.from(b.slice(0, -9)), 20).open).toBeGreaterThan(0);
  });
  it("puts +X, +Y where each screen expects it", () => {
    const land = displayMap(DISPLAY).map(5, 5);
    expect(land[0]).toBeLessThan(320);
    expect(land[1]).toBeLessThan(200);
    const port = displayMap({ ...DISPLAY, display_orientation: "portrait", display_mirror_y: false });
    expect([port.width, port.height]).toEqual([400, 640]);
    expect(port.map(0, 5)[0]).toBeGreaterThan(200);
  });
  it("does not call a shifted or soft edge a fault", () => {
    const w = 60, h = 40, a = new Uint8Array(w * h), b = new Uint8Array(w * h), c = new Uint8Array(w * h);
    for (let y = 8; y < 30; y++) for (let x = 10; x < 40; x++) { a[y * w + x] = 255; b[y * w + x + 1] = 255; if (x < 25) c[y * w + x] = 255; }
    for (let y = 8; y < 30; y++) a[y * w + 9] = 90;
    expect(wrongPixels(a, b, w, h)).toBe(0);
    expect(wrongPixels(a, c, w, h)).toBeGreaterThan(150);
  });
});

describe("wrong layers from three-slicer (issue 1)", () => {
  it("a .pm3n of a tilted tube has the right outline on every layer", async () => {
    let before = 0, after = 0, total = 0;
    for (const deg of [20, 30, 60]) {
      const tri = seat(tube(deg)), { bytes, layers } = await slice(tri);
      before += wrongAreas(masksOf(bytes), tri);
      const out = sl1ToAnycubic(bytes, P), back = parseAnycubic(out.bytes).layers.map((l) => l.pixels);
      expect(back.length).toBe(layers);
      after += wrongAreas(back, tri);
      total += layers;
      expect(sl1ToAnycubic(bytes, P, { redraw: false }).redrawn).toEqual([]);
    }
    expect(total).toBeGreaterThan(500);
    expect(after).toBe(0);
    // When this fails, three-slicer has been fixed and redraw.js can go.
    expect(before).toBeGreaterThan(0);
  });
  it("puts a .sl1 right too, and leaves every other layer byte for byte", async () => {
    const tri = seat(tube(30)), { bytes } = await slice(tri), out = repairSl1(bytes, DISPLAY);
    expect(out.redrawn.length).toBeGreaterThan(0);
    expect(wrongAreas(masksOf(out.bytes), tri)).toBe(0);
    const a = unzipSync(bytes), b = unzipSync(out.bytes);
    expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
    const changed = Object.keys(a).filter((k) => !Buffer.from(a[k]).equals(Buffer.from(b[k])));
    expect(changed.sort()).toEqual(out.redrawn.map((i) => `plate${String(i).padStart(5, "0")}.png`));
  });
  it("keeps supports and raft", async () => {
    const tri = seat(tube(30)), { bytes, lift } = await slice(tri, { supports: true }), out = repairSl1(bytes, DISPLAY);
    expect(lift).toBeGreaterThan(0);
    const a = masksOf(bytes), b = masksOf(out.bytes);
    for (let i = 0; i < lift; i++) expect(Math.abs(lit(a[i]) - lit(b[i]))).toBeLessThan(0.5);
    const scene = readScene(unzipSync(bytes)[SCENE]);
    expect(scene.support.length).toBeGreaterThan(0);
    // the model is there on every layer, whatever the supports add
    b.forEach((g, i) => { if (i >= lift) expect(lit(g)).toBeGreaterThan(cutArea(tri, (i - lift + 0.5) * LH) - 0.6); });
  });
});

describe("hands off when it cannot be sure", () => {
  const count = 40, v = displayMap(DISPLAY), good = new Uint8Array(v.width * v.height).fill(0);
  it("no shapes in the file, or another screen", () => {
    const args = { count, width: v.width, height: v.height, layerHeight: LH, settings: DISPLAY, layer: () => good };
    expect(layerChecker({ ...args, files: {} })).toBe(null);
    expect(layerChecker({ ...args, files: { [SCENE]: new Uint8Array([84, 83, 83, 49, 0, 0]) } })).toBe(null);
  });
  it("shapes that do not match the slice", async () => {
    const { bytes } = await slice(seat(tube(30))), files = unzipSync(bytes), names = Object.keys(files).filter((k) => /^plate\d{5}\.png$/.test(k)).sort();
    const ask = (settings, width = v.width) => layerChecker({ files, count: names.length, width, height: v.height, layerHeight: LH, settings, layer: (i) => decodePng(files[names[i]]).gray });
    expect(ask(DISPLAY)).not.toBe(null);
    expect(ask({ ...DISPLAY, display_mirror_x: false })).toBe(null);       // mirrored the other way: nearly every layer disagrees
    expect(ask(DISPLAY, 512)).toBe(null);
  });
});
