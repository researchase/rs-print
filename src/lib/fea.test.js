import { describe, it, expect, beforeAll } from "vitest";
import { solveStrength, hexElement, MATERIALS } from "./fea.js";
import { loadManifold, manifoldToSoup } from "./hollow.js";

// Textbook checks for the "Will it hold?" solver. Run: npx vitest run src/lib/fea.test.js
let Manifold;
beforeAll(async () => { ({ Manifold } = await loadManifold()); });

const T = 120_000;   // ms per test (the fine-voxel convergence runs take a few seconds each)
const PLA = { name: "PLA (test)", E: 3500, nu: 0.36, yieldMPa: 50, densityGcm3: 1.24 };

/** Axis-aligned box as a 12-triangle soup (outward, CCW). */
function box(x0, y0, z0, x1, y1, z1) {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  const out = [];
  for (const t of f) for (const i of t) out.push(...v[i]);
  return new Float32Array(out);
}
const concat = (...a) => { const o = new Float32Array(a.reduce((s, x) => s + x.length, 0)); let k = 0; for (const x of a) { o.set(x, k); k += x.length; } return o; };
/** Triangles whose three vertices all satisfy pred(x, y, z). */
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
/** Mean of a displacement component over the input vertices that satisfy pred. */
function vertMean(pos, res, comp, pred) {
  let s = 0, n = 0;
  for (let v = 0; v < pos.length / 3; v++) if (pred(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2])) { s += res.vertexDisplacement[v * 3 + comp]; n++; }
  return s / n;
}
/** Voxel centres (x, y, z) with their von Mises stress. */
function voxels(res) {
  const [nx, ny] = res.grid.dims, h = res.grid.h, o = res.grid.origin, out = [];
  res.voxelIndex.forEach((c, i) => out.push({ x: o[0] + (c % nx + 0.5) * h, y: o[1] + (((c / nx) | 0) % ny + 0.5) * h, z: o[2] + (((c / (nx * ny)) | 0) + 0.5) * h, s: res.vonMises[i] }));
  return out;
}

// Cantilever 100 × 10 × 10 mm, clamped at x = 0, 10 N down at the tip.
const L = 100, B = 10, H = 10, F = 10, I = (B * H ** 3) / 12, A = B * H;
const beam = () => box(0, -B / 2, -H / 2, L, B / 2, H / 2);
const G = PLA.E / (2 * (1 + PLA.nu));
const tipTheory = (F * L ** 3) / (3 * PLA.E * I) + (F * L) / ((5 / 6) * G * A);    // Euler–Bernoulli + Timoshenko shear
function cantilever(voxel, extra = {}) {
  const pos = beam();
  const res = solveStrength(pos, { voxel, material: PLA, fixed: [tris(pos, (x) => near(x, 0))],
    loads: [{ triangles: tris(pos, (x) => near(x, L)), force: [0, 0, -F] }], ...extra });
  return { pos, res, tip: -vertMean(pos, res, 2, (x) => near(x, L)) };
}

describe("element", () => {
  it("has the six rigid-body modes and a symmetric stiffness", () => {
    const { K } = hexElement(0.3);
    for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) expect(K[i * 24 + j]).toBeCloseTo(K[j * 24 + i], 12);
    // translations and an infinitesimal rotation about z (u = −y, v = x) produce no forces
    const corner = (a) => [a & 1, (a >> 1) & 1, a >> 2];
    const modes = [0, 1, 2].map((c) => Array.from({ length: 24 }, (_, i) => (i % 3 === c ? 1 : 0)));
    modes.push(Array.from({ length: 24 }, (_, i) => { const p = corner((i / 3) | 0); return i % 3 === 0 ? -p[1] : i % 3 === 1 ? p[0] : 0; }));
    for (const m of modes) for (let i = 0; i < 24; i++) {
      let s = 0; for (let j = 0; j < 24; j++) s += K[i * 24 + j] * m[j];
      expect(Math.abs(s)).toBeLessThan(1e-12);
    }
  });
});

describe("cantilever (textbook bending)", () => {
  it("tip deflection FL³/3EI (+ shear) and bending stress Mc/I at the default resolution", () => {
    const { res, tip } = cantilever(undefined);
    const err = (tip - tipTheory) / tipTheory;
    // bending stress at x = 25: M c / I = F (L − x) (H/2) / I = 4.5 MPa; near the root 6 MPa
    const s25 = Math.max(...voxels(res).filter((v) => v.x > 24 && v.x < 26).map((v) => v.s));
    const s25Theory = (F * (L - 25) * (H / 2)) / I;
    console.log(`cantilever default: h=${res.grid.h.toFixed(3)} voxels=${res.stats.voxels} dofs=${res.stats.dofs} ` +
      `iterations=${res.stats.iterations} ${res.stats.ms.toFixed(0)} ms | tip ${tip.toFixed(4)} vs ${tipTheory.toFixed(4)} mm ` +
      `(${(err * 100).toFixed(1)} %) | σ(x=25) ${s25.toFixed(2)} vs ${s25Theory.toFixed(2)} MPa | max ${res.maxStress.toFixed(2)} vs 6.00 MPa at x=${res.weakest.at[0].toFixed(1)}`);
    expect(res.stats.voxels).toBeGreaterThan(30000);
    expect(res.stats.voxels).toBeLessThan(80000);
    expect(Math.abs(err)).toBeLessThan(0.05);
    expect(Math.abs(s25 - s25Theory) / s25Theory).toBeLessThan(0.07);
    expect(res.maxStress).toBeGreaterThan(5.7);          // 6 MPa at the root (the clamp's corners add a little)
    expect(res.maxStress).toBeLessThan(7.2);
    expect(res.weakest.at[0]).toBeLessThan(5);           // at the root
    expect(Math.abs(Math.abs(res.weakest.at[2]) - H / 2)).toBeLessThan(1.0);   // on the top or bottom face
    expect(res.safetyFactor).toBeCloseTo(PLA.yieldMPa / res.maxStress, 10);
    expect(res.summary.holds).toBe(true);
    expect(res.summary.words).toMatch(/^Holds with room to spare: about \d+× stronger than it needs to be\. It bends about 1\.1 mm\.$/);
    expect(res.warnings).toEqual([]);
    expect(res.stats.ms).toBeLessThan(10000);
  }, T);

  it("converges as the voxels get finer", () => {
    const rows = [];
    for (const voxel of [2.5, 2, 1.25, 1, 0.7]) {
      const { res, tip } = cantilever(voxel);
      rows.push({ h: voxel, voxels: res.stats.voxels, tip, err: (tip - tipTheory) / tipTheory, maxStress: res.maxStress, it: res.stats.iterations, ms: res.stats.ms });
    }
    console.log("cantilever convergence (theory tip " + tipTheory.toFixed(4) + " mm):\n" + rows.map((r) =>
      `  h=${r.h.toFixed(2)} voxels=${String(r.voxels).padStart(6)} tip=${r.tip.toFixed(4)} err=${(r.err * 100).toFixed(2).padStart(6)} % ` +
      `max σ=${r.maxStress.toFixed(2)} MPa it=${r.it} ${r.ms.toFixed(0)} ms`).join("\n"));
    // incompatible modes: even 4 voxels through the thickness bend correctly (measured: −1.4 % at h = 2.5; the same
    // grid of plain trilinear bricks is −5.4 %, and their error grows for flatter cells / thinner walls)
    for (const r of rows) expect(Math.abs(r.err)).toBeLessThan(0.05);
    expect(Math.abs(rows[rows.length - 1].err)).toBeLessThan(0.03);
    // the surface stress is resolved better on finer grids (Gauss-point recovery sits closer to the skin)
    expect(rows[rows.length - 1].maxStress).toBeGreaterThan(rows[0].maxStress);
    for (const r of rows) expect(r.it).toBeLessThan(60);     // multigrid: iterations don't grow with size
  }, T);

  it("is deterministic and mirror-symmetric", () => {
    const a = cantilever(1.25), b = cantilever(1.25);
    expect(Buffer.from(a.res.displacement.buffer).equals(Buffer.from(b.res.displacement.buffer))).toBe(true);
    expect(Buffer.from(a.res.vonMises.buffer).equals(Buffer.from(b.res.vonMises.buffer))).toBe(true);
    // mirror y → −y: u_x, u_z even, u_y odd
    const [nx, ny, nz] = a.res.grid.dims, NX = nx + 1, NY = ny + 1, d = a.res.displacement;
    let maxU = 0, maxDiff = 0;
    for (let k = 0; k <= nz; k++) for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) {
      const p = (i + NX * (j + NY * k)) * 3, q = (i + NX * (ny - j + NY * k)) * 3;
      maxU = Math.max(maxU, Math.abs(d[p + 2]));
      maxDiff = Math.max(maxDiff, Math.abs(d[p] - d[q]), Math.abs(d[p + 1] + d[q + 1]), Math.abs(d[p + 2] - d[q + 2]));
    }
    expect(maxDiff / maxU).toBeLessThan(1e-4);
    // per-vertex stress of mirrored corners agrees too
    const s = a.res.vertexStress, pos = a.pos, nv = pos.length / 3;
    for (let v = 0; v < nv; v++) for (let w = 0; w < nv; w++) {
      if (near(pos[v * 3], pos[w * 3]) && near(pos[v * 3 + 1], -pos[w * 3 + 1]) && near(pos[v * 3 + 2], pos[w * 3 + 2]))
        expect(Math.abs(s[v] - s[w])).toBeLessThan(1e-3 * a.res.maxStress);
    }
  }, T);

  it("self-weight: w L⁴ / 8EI", () => {
    const pos = beam();
    const res = solveStrength(pos, { material: PLA, fixed: [tris(pos, (x) => near(x, 0))], loads: [], gravity: true });
    const w = PLA.densityGcm3 * 1e-6 * 9.81 * A;                 // N/mm
    const theory = (w * L ** 4) / (8 * PLA.E * I) + (w * L * L) / (2 * (5 / 6) * G * A);
    const tip = -vertMean(pos, res, 2, (x) => near(x, L));
    expect(Math.abs(tip - theory) / theory).toBeLessThan(0.05);
  }, T);
});

describe("axial bar", () => {
  it("σ = F/A and δ = FL/(EA)", () => {
    const pos = beam(), P = 1000;
    const res = solveStrength(pos, { material: PLA, fixed: [tris(pos, (x) => near(x, 0))], loads: [{ triangles: tris(pos, (x) => near(x, L)), force: [P, 0, 0] }] });
    const delta = vertMean(pos, res, 0, (x) => near(x, L)), deltaTheory = (P * L) / (PLA.E * A);
    const mid = voxels(res).filter((v) => v.x > 45 && v.x < 55).map((v) => v.s).sort((a, b) => a - b);
    const median = mid[mid.length >> 1];
    console.log(`axial bar: δ ${delta.toFixed(4)} vs ${deltaTheory.toFixed(4)} mm, mid σ ${median.toFixed(3)} vs ${(P / A).toFixed(3)} MPa, ${res.stats.iterations} it, ${res.stats.ms.toFixed(0)} ms`);
    expect(Math.abs(delta - deltaTheory) / deltaTheory).toBeLessThan(0.05);   // the clamp's Poisson restraint stiffens a hair
    expect(Math.abs(median - P / A) / (P / A)).toBeLessThan(0.03);
  }, T);
});

describe("plate with a hole", () => {
  it("stress concentration ≈ 3 at the hole edge, beside the hole (not at its front)", () => {
    // 120 × 60 × 4 plate, Ø12 hole (d/W = 0.2): Peterson Kt ≈ 2.51 on the net section = 3.14 on the gross stress.
    const pos = manifoldToSoup(Manifold.cube([120, 60, 4]).subtract(Manifold.cylinder(10, 6, 6, 128).translate([60, 30, -3])));
    const sigma = 10, P = sigma * 60 * 4;
    const res = solveStrength(pos, { material: PLA, fixed: [tris(pos, (x) => near(x, 0))], loads: [{ triangles: tris(pos, (x) => near(x, 120)), force: [P, 0, 0] }] });
    const far = voxels(res).filter((v) => v.x > 20 && v.x < 30).map((v) => v.s).sort((a, b) => a - b);
    const Kt = res.maxStress / sigma, [wx, wy] = res.weakest.at;
    console.log(`plate with hole: h=${res.grid.h.toFixed(3)} far σ ${far[far.length >> 1].toFixed(2)} MPa, Kt ${Kt.toFixed(2)} (theory 3.14) at ` +
      `(${res.weakest.at.map((v) => v.toFixed(1)).join(", ")}), ${res.stats.iterations} it, ${res.stats.ms.toFixed(0)} ms`);
    expect(Math.abs(far[far.length >> 1] - sigma) / sigma).toBeLessThan(0.03);
    expect(Kt).toBeGreaterThan(2.5);
    expect(Kt).toBeLessThan(4.0);
    // at the hole's edge, on the sides at ±y (90° from the pull)
    expect(Math.abs(Math.hypot(wx - 60, wy - 30) - 6)).toBeLessThan(1.5);
    expect(Math.abs(wx - 60)).toBeLessThan(2.5);
  }, T);
});

describe("L-bracket (servo-bracket-like)", () => {
  it("weakest point at the inner corner", () => {
    // wall plate 4 × 30 × 40 screwed to the wall at x = 0; arm 40 mm long, 4 mm thick; 20 N (≈ 2 kg) on its end
    const pos = manifoldToSoup(Manifold.union([Manifold.cube([4, 30, 40]), Manifold.cube([44, 30, 4])]));
    const res = solveStrength(pos, { material: MATERIALS.find((m) => m.id === "pla"), fixed: [tris(pos, (x) => near(x, 0))],
      loads: [{ triangles: tris(pos, (x) => near(x, 44)), force: [0, 0, -20] }] });
    const [x, , z] = res.weakest.at;
    const nominal = (20 * 40 * 2) / ((30 * 4 ** 3) / 12);       // M c / I at the arm's root = 10 MPa
    console.log(`L-bracket: max ${res.maxStress.toFixed(2)} MPa (beam theory ${nominal.toFixed(1)} + corner) at (${res.weakest.at.map((v) => v.toFixed(1)).join(", ")}), ` +
      `SF ${res.safetyFactor.toFixed(2)}, "${res.summary.words}", ${res.stats.voxels} voxels, ${res.stats.iterations} it, ${res.stats.ms.toFixed(0)} ms`);
    expect(Math.hypot(x - 4, z - 4)).toBeLessThan(2);
    expect(res.maxStress).toBeGreaterThan(nominal);              // sharp inside corners concentrate stress
    expect(res.vertexStress.length).toBe(pos.length / 3);
    expect(res.vertexDisplacement.length).toBe(pos.length);
    // the arm's end moves down most; the wall side doesn't move
    const end = vertMean(pos, res, 2, (x) => near(x, 44));
    expect(end).toBeLessThan(-0.3);
    expect(Math.abs(vertMean(pos, res, 2, (x) => near(x, 0)))).toBeLessThan(0.01 * Math.abs(end));
  }, T);
});

describe("kind reports", () => {
  it("nothing held still", () => {
    const pos = beam();
    const res = solveStrength(pos, { voxel: 2, material: PLA, fixed: [], loads: [{ triangles: [6, 7], force: [0, 0, -10] }] });
    expect(res.summary.holds).toBe(false);
    expect(res.summary.words).toMatch(/needs something to hold it still/);
  });

  it("no loads", () => {
    const pos = beam();
    const res = solveStrength(pos, { voxel: 2, material: PLA, fixed: [tris(pos, (x) => near(x, 0))], loads: [] });
    expect(res.summary.words).toMatch(/Nothing is pushing or pulling/);
  });

  it("a separate piece and a load that touches nothing", () => {
    const pos = concat(beam(), box(0, 20, -5, 20, 30, 5));
    const nb = beam().length / 9;
    const res = solveStrength(pos, { voxel: 1.5, material: PLA, fixed: [tris(pos, (x, y) => near(x, 0) && y < 6)], loads: [
      { triangles: tris(pos, (x) => near(x, L)), force: [0, 0, -10] },
      { triangles: [nb + 6, nb + 7], force: [0, 0, -5] },            // on the loose block
      { triangles: [99999], force: [0, 0, -5] },                     // not a triangle at all
    ] });
    expect(res.warnings.some((w) => /One piece isn't joined/.test(w))).toBe(true);
    expect(res.warnings.some((w) => /sits on a piece that isn't held still/.test(w))).toBe(true);
    expect(res.warnings.some((w) => /isn't touching the part/.test(w))).toBe(true);
    expect(res.maxStress).toBeGreaterThan(0);
    // the loose block reports no stress / no movement
    const loose = voxels(res).filter((v) => v.y > 20);
    expect(loose.length).toBeGreaterThan(0);
    for (const v of loose) expect(v.s).toBe(0);
  });

  it("FDM layers pulled apart: layer safety factor and a warning", () => {
    // a 10 × 10 post standing up (printed upright), base held, pulled straight up with 500 N → σ_zz = 5 MPa
    const pos = box(-5, -5, 0, 5, 5, 60), pla = MATERIALS.find((m) => m.id === "pla");
    const res = solveStrength(pos, { voxel: 1, material: pla, fixed: [tris(pos, (x, y, z) => near(z, 0))], loads: [{ triangles: tris(pos, (x, y, z) => near(z, 60)), force: [0, 0, 500] }] });
    expect(res.layerSafetyFactor).toBeLessThan(res.safetyFactor);
    expect(res.layerSafetyFactor).toBeGreaterThan(3.5);                 // 0.5 × 50 / 5 = 5 away from the clamp
    expect(res.layerSafetyFactor).toBeLessThan(5.5);
    expect(res.warnings.some((w) => /weaker between layers/.test(w))).toBe(true);
    // the same pull sideways (in the layers) doesn't warn
    const side = solveStrength(box(0, -5, -5, 60, 5, 5), { voxel: 1, material: pla, fixed: [[10, 11]], loads: [{ triangles: [6, 7], force: [500, 0, 0] }] });
    expect(side.warnings.some((w) => /weaker between layers/.test(w))).toBe(false);
  });

  it("a part held at one point only is called floppy, not strong", () => {
    const pos = beam(), p2 = new Float32Array(pos.length + 9);
    p2.set(pos); p2.set([0, -5, -5, 0.01, -5, -5, 0, -4.99, -5], pos.length);    // a tiny triangle at one corner
    const res = solveStrength(p2, { voxel: 1, material: PLA, fixed: [[12]], loads: [{ triangles: [6, 7], force: [0, 0, -10] }] });
    expect(res.summary.holds).toBe(false);
    expect(res.summary.words).toMatch(/isn't held still enough/);
    expect(res.warnings.some((w) => /swing or twist/.test(w))).toBe(true);
  }, T);

  it("empty input", () => {
    const res = solveStrength(new Float32Array(0), { material: PLA, fixed: [[0]], loads: [] });
    expect(res.summary.holds).toBe(false);
    expect(res.empty).toBe(true);
  });

  it("a push on the held face: an answer in words, marked empty (no safety factor to show)", () => {
    const pos = box(0, -5, -5, 100, 5, 5), end = tris(pos, (x) => near(x, 0));
    const res = solveStrength(pos, { voxel: 1, material: PLA, fixed: [end], loads: [{ triangles: end, force: [0, 0, -10] }] });
    expect(res.summary.words).toMatch(/sits right on the held-still part/);
    expect(res.empty).toBe(true);
  }, T);

  it("non-convergence is reported, progress goes 0 → 1", () => {
    const seen = [];
    const { res } = cantilever(2, { maxIter: 1, onProgress: (f) => seen.push(f) });
    expect(res.warnings.some((w) => /didn't (fully )?settle/.test(w))).toBe(true);
    expect(seen[seen.length - 1]).toBe(1);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1] - 1e-12);
  });

  it("breaks: a thin PLA strip with a heavy load", () => {
    const pos = box(0, -5, -1, 60, 5, 1);
    const res = solveStrength(pos, { voxel: 0.5, material: MATERIALS[0], fixed: [tris(pos, (x) => near(x, 0))], loads: [{ triangles: tris(pos, (x) => near(x, 60)), force: [0, 0, -20] }] });
    expect(res.summary.holds).toBe(false);
    expect(res.summary.words).toMatch(/^Likely to break near the red spot/);
  });
});

describe("materials", () => {
  it("are complete and plausible", () => {
    expect(MATERIALS.map((m) => m.name)).toEqual(["PLA (FDM)", "PETG (FDM)", "ABS (FDM)", "TPU 95A (flexible)", "Standard resin", "Tough resin", "Aluminium 6061-T6 (for comparison)"]);
    for (const m of MATERIALS) {
      expect(m.E).toBeGreaterThan(10);
      expect(m.nu).toBeGreaterThan(0.2); expect(m.nu).toBeLessThan(0.5);
      expect(m.yieldMPa).toBeGreaterThan(1);
      expect(m.densityGcm3).toBeGreaterThan(0.9);
      expect(m.source.length).toBeGreaterThan(20);
      if (m.fdm) { expect(m.fdmLayerFactor).toBeGreaterThan(0.3); expect(m.fdmLayerFactor).toBeLessThanOrEqual(1); }
    }
  });
});
