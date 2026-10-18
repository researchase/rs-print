import { describe, it, expect, beforeAll } from "vitest";
import { optimizeShape, optimizeOptions, remapPicks } from "./topo.js";
import { solveStrength, refineMesh, MATERIALS } from "./fea.js";
import { loadManifold, manifoldToSoup, soupToManifold } from "./hollow.js";
import { bounds, volume } from "./mesh.js";

// "Make it lighter" (shape optimisation). Run: npx vitest run src/lib/topo.test.js
let Manifold;
beforeAll(async () => { ({ Manifold } = await loadManifold()); });

const T = 600_000;
const PLA = MATERIALS.find((m) => m.id === "pla");

function box(x0, y0, z0, x1, y1, z1) {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  const out = [];
  for (const t of f) for (const i of t) out.push(...v[i]);
  return new Float32Array(out);
}
function tris(pos, pred) {
  const r = [];
  for (let t = 0; t < pos.length / 9; t++) {
    let ok = true;
    for (let k = 0; k < 3; k++) if (!pred(pos[t * 9 + k * 3], pos[t * 9 + k * 3 + 1], pos[t * 9 + k * 3 + 2])) ok = false;
    if (ok) r.push(t);
  }
  return r;
}
const near = (a, b) => Math.abs(a - b) < 1e-4;
const pieces = (pos) => { const m = soupToManifold(pos); if (!m) return 0; const p = m.decompose(); const n = p.length; for (const q of p) q.delete(); m.delete(); return n; };
const badJoin = (w) => /isn't joined|isn't touching|left out|sits on a piece/.test(w);

// Cantilever slab 120 long (x), 10 thick (y), 40 tall (z): held at x = 0, 100 N down on the far end face.
const L = 120, TH = 10, HT = 40;
const slab = (th = TH) => box(0, -th / 2, -HT / 2, L, th / 2, HT / 2);
const slabPicks = (pos) => ({ fixed: [tris(pos, (x) => near(x, 0))], loads: [{ triangles: tris(pos, (x) => near(x, L)), force: [0, 0, -100] }] });

describe("cantilever slab, keep 40 %", () => {
  let pos, res, previews = 0, progress = [];
  beforeAll(async () => {
    pos = slab();
    res = await optimizeShape(pos, { material: PLA, ...slabPicks(pos), keepFraction: 0.4,
      onProgress: (f, pv) => { progress.push(f); if (pv) { previews++; expect(pv.positions).toBeInstanceOf(Float32Array); } } });
  }, T);

  it("(a) compliance falls, volume on target, one piece from the hold to the load, truss-like", () => {
    const hist = res.complianceHistory;
    console.log(`cantilever 40 %: ${res.stats.voxels} voxels (h ${res.stats.h.toFixed(2)} mm), ${res.iterations} steps, ${res.stats.cgIterations} CG steps | ` +
      `compliance ${hist[0].toFixed(1)} → ${hist[hist.length - 1].toFixed(1)} N·mm | density ${(res.densityFraction * 100).toFixed(1)} %, printed ${(res.keptFraction * 100).toFixed(1)} % | ` +
      `mass ${res.originalMassG.toFixed(1)} → ${res.massG.toFixed(1)} g | SF ${res.originalCheck.limitSafetyFactor.toFixed(2)} → ${res.check.limitSafetyFactor.toFixed(2)} | ` +
      `bend ${res.originalCheck.maxDisplacement.toFixed(3)} → ${res.check.maxDisplacement.toFixed(3)} mm | ${res.positions.length / 9} triangles`);
    expect(hist[hist.length - 1]).toBeLessThan(0.2 * hist[0]);
    for (let i = 1; i < 10; i++) expect(hist[i]).toBeLessThan(hist[i - 1]);
    expect(Math.abs(res.densityFraction - 0.4)).toBeLessThan(0.02 * 0.4);
    expect(Math.abs(res.keptFraction - 0.4)).toBeLessThan(0.05);
    expect(res.massG).toBeCloseTo(res.originalMassG * res.keptFraction, 6);
    // one closed piece, touching the held face and the pushed face
    expect(pieces(res.positions)).toBe(1);
    expect(res.stats.pieces).toBe(1);
    const b = bounds(res.positions);
    expect(b.min[0]).toBeLessThan(0.01); expect(b.max[0]).toBeGreaterThan(L - 0.01);
    expect(res.fixed[0].length).toBeGreaterThan(0);
    expect(res.loads[0].triangles.length).toBeGreaterThan(0);
    expect(Math.abs(volume(res.positions) / (res.keptFraction * L * TH * HT) - 1)).toBeLessThan(1e-3);
    // truss-like: the top and bottom edges near the support stay; the middle of the web is mostly carved out
    const [nx, ny, nz] = res.grid.dims, h = res.grid.h, o = res.grid.origin;
    const flange = [0, 0], web = [0, 0];
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = o[0] + (i + 0.5) * h, y = o[1] + (j + 0.5) * h, z = o[2] + (k + 0.5) * h;
      if (Math.abs(y) > TH / 2 || Math.abs(z) > HT / 2 || x < 0 || x > L) continue;
      const d = res.densities[i + nx * (j + ny * k)];
      if (x > 5 && x < 30 && Math.abs(z) > 15) { flange[0] += d; flange[1]++; }
      if (x > 30 && x < 90 && Math.abs(z) < 5) { web[0] += d; web[1]++; }
    }
    const fl = flange[0] / flange[1], wb = web[0] / web[1];
    console.log(`  density near the support's top/bottom edges ${fl.toFixed(2)}, middle of the web ${wb.toFixed(2)}`);
    expect(fl).toBeGreaterThan(0.8);
    expect(wb).toBeLessThan(fl - 0.3);
  });

  it("(b) the held and pushed regions stay solid", () => {
    const [nx, ny] = res.grid.dims, h = res.grid.h, o = res.grid.origin;
    let n = 0, nearHold = 0, nearLoad = 0;
    res.frozen.forEach((f, c) => {
      if (!f) return;
      n++;
      expect(res.densities[c]).toBeGreaterThan(0.999);
      const x = o[0] + (c % nx + 0.5) * h;
      if (x < 2 * h) nearHold++;
      if (x > L - 2 * h) nearLoad++;
      void ny;
    });
    expect(n).toBe(res.stats.frozenVoxels);
    expect(nearHold).toBeGreaterThan(0.9 * (TH / h) * (HT / h));
    expect(nearLoad).toBeGreaterThan(0.9 * (TH / h) * (HT / h));
  });

  it("(c) the printed shape passes its own strength check (holds and loads carried over)", () => {
    expect(res.check.warnings.filter(badJoin)).toEqual([]);
    expect(res.warnings.filter(badJoin)).toEqual([]);
    expect(Number.isFinite(res.check.safetyFactor)).toBe(true);
    expect(res.check.safetyFactor).toBeGreaterThan(1);
    expect(res.check.summary.words).toMatch(/Holds/);
    expect(res.check.vertexStress.length).toBe(res.positions.length / 3);
    expect(res.originalCheck.safetyFactor).toBeGreaterThan(res.check.safetyFactor);   // lighter is a bit less strong
  });

  it("(f) timing, previews and progress", () => {
    const s = res.stats;
    console.log(`timing (${s.voxels} voxels, Node): total ${res.ms.toFixed(0)} ms = prepare ${s.msPrepare.toFixed(0)} + optimise ${s.msOptimize.toFixed(0)} ` +
      `(solves ${s.msSolve.toFixed(0)}, previews ${s.msPreview.toFixed(0)} for ${previews}) + surface ${s.msSurface.toFixed(0)} + check ${s.msCheck.toFixed(0)} ms (+ the original's check)`);
    expect(s.voxels).toBeGreaterThan(25000);
    expect(s.voxels).toBeLessThan(40000);
    expect(previews).toBeGreaterThanOrEqual(res.iterations / 5 - 1);
    expect(s.msPreview / previews).toBeLessThan(100);
    expect(progress[progress.length - 1]).toBe(1);
    for (let i = 1; i < progress.length; i++) expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
  });
});

describe("the core claim", () => {
  it("(d) at 60 % it is stiffer than the same slab thinned evenly to the same mass", async () => {
    const pos = slab();
    const res = await optimizeShape(pos, { material: PLA, ...slabPicks(pos), keepFraction: 0.6, voxelTarget: 15000 });
    const th = TH * res.keptFraction, thin = slab(th);
    const even = solveStrength(thin, { material: PLA, ...slabPicks(thin), energyTol: 1e-8 });
    const full = res.originalCheck;
    console.log(`same mass (${(res.keptFraction * 100).toFixed(1)} %, ${res.massG.toFixed(1)} g of ${res.originalMassG.toFixed(1)} g): ` +
      `optimised bends ${res.check.maxDisplacement.toFixed(3)} mm, SF ${res.check.limitSafetyFactor.toFixed(2)} | evenly thinned (${th.toFixed(2)} mm) bends ` +
      `${even.maxDisplacement.toFixed(3)} mm, SF ${even.limitSafetyFactor.toFixed(2)} | full slab ${full.maxDisplacement.toFixed(3)} mm, SF ${full.limitSafetyFactor.toFixed(2)} | ${res.ms.toFixed(0)} ms`);
    expect(Math.abs(volume(thin) - volume(res.positions)) / volume(thin)).toBeLessThan(1e-3);
    expect(res.check.maxDisplacement).toBeLessThan(0.9 * even.maxDisplacement);
    expect(res.check.maxDisplacement).toBeGreaterThan(full.maxDisplacement);
  }, T);
});

describe("remapPicks", () => {
  it("(e) maps a face to the matching face of a re-triangulated mesh, and not to its neighbours", () => {
    const old = slab(), fine = refineMesh(old, 2);
    const end = tris(old, (x) => near(x, 0)), top = tris(old, (x, y, z) => near(z, HT / 2));
    const [a, b] = remapPicks(old, [end, top], fine, { tolerance: 1 });
    const want = (pred) => tris(fine, pred).sort((p, q) => p - q);
    expect(a.slice().sort((p, q) => p - q)).toEqual(want((x) => near(x, 0)));
    expect(b.slice().sort((p, q) => p - q)).toEqual(want((x, y, z) => near(z, HT / 2)));
    // a shifted copy (by less than the tolerance) still maps; one moved further away doesn't
    const moved = (d) => Float32Array.from(fine, (v, i) => (i % 3 === 0 ? v + d : v));
    expect(remapPicks(old, [end], moved(0.4), { tolerance: 1 })[0].length).toBe(a.length);
    expect(remapPicks(old, [end], moved(3), { tolerance: 1 })[0].length).toBe(0);
    expect(remapPicks(old, [[]], fine)).toEqual([[]]);
  });
});

describe("L-bracket (shelf bracket)", () => {
  it("60 × 60 × 20 with 5 mm arms, back held, 10 kg on the shelf face", async () => {
    // back plate against the wall (x = 0), the shelf arm across the top, 20 mm wide
    const pos = manifoldToSoup(Manifold.union([Manifold.cube([5, 20, 60]), Manifold.cube([60, 20, 5]).translate([0, 0, 55])]));
    const picks = { fixed: [tris(pos, (x) => near(x, 0))], loads: [{ triangles: tris(pos, (x, y, z) => near(z, 60)), force: [0, 0, -10 * 9.81] }] };
    const out = [];
    for (const keepFraction of [0.4, 0.6]) {
      const r = await optimizeShape(pos, { material: PLA, ...picks, keepFraction });
      out.push(r);
      console.log(`L-bracket keep ${keepFraction * 100} %: mass ${r.originalMassG.toFixed(1)} → ${r.massG.toFixed(1)} g | SF ${r.originalCheck.limitSafetyFactor.toFixed(2)} → ` +
        `${r.check.limitSafetyFactor.toFixed(2)} | bend ${r.originalCheck.maxDisplacement.toFixed(2)} → ${r.check.maxDisplacement.toFixed(2)} mm | ${r.stats.voxels} voxels, ` +
        `${r.iterations} steps, ${r.ms.toFixed(0)} ms | "${r.check.summary.words}" | ${JSON.stringify(r.warnings)}`);
      expect(pieces(r.positions)).toBe(1);
      expect(Math.abs(r.densityFraction - keepFraction)).toBeLessThan(0.02 * keepFraction);
      expect(r.check.warnings.filter(badJoin)).toEqual([]);
      expect(Number.isFinite(r.check.safetyFactor)).toBe(true);
    }
    expect(out[1].massG).toBeGreaterThan(out[0].massG);
    expect(out[1].check.maxDisplacement).toBeLessThan(out[0].check.maxDisplacement);
  }, T);
});

describe("several outcomes and odd inputs", () => {
  it("optimizeOptions: one outcome per fraction, previews tagged with the outcome", async () => {
    const pos = slab(), seen = new Set(), progress = [];
    const res = await optimizeOptions(pos, { material: PLA, ...slabPicks(pos), voxelTarget: 5000, maxIter: 30,
      onProgress: (f, pv) => { progress.push(f); if (pv) seen.add(pv.outcome); } }, [0.3, 0.6]);
    expect(res.length).toBe(2);
    expect(res.map((r) => r.outcome)).toEqual([0, 1]);
    expect([...seen].sort()).toEqual([0, 1]);
    expect(res[0].massG).toBeLessThan(res[1].massG);
    expect(res[0].check.maxDisplacement).toBeGreaterThan(res[1].check.maxDisplacement);
    expect(res[0].originalCheck).toEqual(res[1].originalCheck);
    expect(progress[progress.length - 1]).toBe(1);
    for (let i = 1; i < progress.length; i++) expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
  }, T);

  it("nothing held still: says so, returns no shape", async () => {
    const pos = slab();
    const r = await optimizeShape(pos, { material: PLA, fixed: [], loads: slabPicks(pos).loads });
    expect(r.positions.length).toBe(0);
    expect(r.words).toMatch(/hold it still/);
    expect(r.check).toBe(null);
  });
});
