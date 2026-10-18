import { describe, it, expect } from "vitest";
import { bestOrientations } from "./orient.js";
import { applyMatrix, bounds } from "./mesh.js";

// ---- test meshes (closed, counter-clockwise outward) ------------------------------------------------------------------

/** Ear-clipping triangulation of a simple CCW polygon [[x,y]...] → index triples. */
function earClip(poly) {
  const idx = poly.map((_, i) => i), out = [];
  const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inside = (p, a, b, c) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
  while (idx.length > 3) {
    let cut = false;
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
      const a = poly[ia], b = poly[ib], c = poly[ic];
      if (cross(a, b, c) <= 0) continue;
      if (idx.some((j) => j !== ia && j !== ib && j !== ic && inside(poly[j], a, b, c))) continue;
      out.push([ia, ib, ic]); idx.splice(i, 1); cut = true; break;
    }
    if (!cut) throw new Error("bad polygon");
  }
  out.push([idx[0], idx[1], idx[2]]);
  return out;
}

/** Extrude a CCW polygon in xy from z=0 to z=L. */
function extrude(poly, L) {
  const t = [];
  const tri = (a, b, c) => t.push(...a, ...b, ...c);
  for (const [a, b, c] of earClip(poly)) {
    tri([...poly[a], L], [...poly[b], L], [...poly[c], L]);
    tri([...poly[a], 0], [...poly[c], 0], [...poly[b], 0]);
  }
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    tri([...p, 0], [...q, 0], [...q, L]);
    tri([...p, 0], [...q, L], [...p, L]);
  }
  return new Float32Array(t);
}

/** Surface of revolution about z from a profile [[r, z]...] that starts and ends on the axis. */
function lathe(profile, seg = 48) {
  const t = [];
  const P = (j, i) => {
    const [r, z] = profile[j], a = (2 * Math.PI * (i % seg)) / seg;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
  const tri = (a, b, c) => { if (!same(a, b) && !same(b, c) && !same(a, c)) t.push(...a, ...b, ...c); };
  for (let j = 0; j + 1 < profile.length; j++) {
    for (let i = 0; i < seg; i++) {
      const a = P(j, i), b = P(j, i + 1), c = P(j + 1, i + 1), d = P(j + 1, i);
      tri(a, b, c); tri(a, c, d);
    }
  }
  return new Float32Array(t);
}

const box = (w, d, h) => extrude([[0, 0], [w, 0], [w, d], [0, d]], h);
// servo bracket: 64 × 44 × 4 base with a 40 mm tall, 4 mm wall along one long edge (profile in y–z, extruded along x)
function bracket() {
  const p = extrude([[0, 0], [44, 0], [44, 40], [40, 40], [40, 4], [0, 4]], 64);
  // (x, y, z) → (z, x, y): a proper rotation, keeps the winding outward
  const out = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) { out[i] = p[i + 2]; out[i + 1] = p[i]; out[i + 2] = p[i + 1]; }
  return out;
}
const cylinder = (r, h, seg = 48) => lathe([[0, 0], [r, 0], [r, h], [0, h]], seg);
const mushroom = () => lathe([[0, 0], [5, 0], [5, 30], [20, 30], [20, 38], [0, 38]], 48);
function sphere(R, rings = 24, seg = 48) {
  const prof = [];
  for (let k = 0; k <= rings; k++) { const a = -Math.PI / 2 + (Math.PI * k) / rings; prof.push([k === 0 || k === rings ? 0 : R * Math.cos(a), R * Math.sin(a)]); }
  return lathe(prof, seg);
}
/** A bumpy ball with about n triangles (for timing). */
function lumpy(n = 200000, R = 40) {
  const k = Math.round(Math.sqrt(n / 2));
  const P = (i, j) => {
    const th = (Math.PI * i) / k, ph = (2 * Math.PI * j) / k;
    const r = R * (1 + 0.12 * Math.sin(5 * th) * Math.sin(4 * ph) + 0.05 * Math.cos(9 * ph));
    return [r * Math.sin(th) * Math.cos(ph), r * Math.sin(th) * Math.sin(ph), r * Math.cos(th) * 1.3];
  };
  const t = [];
  for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) {
    const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
    t.push(...a, ...b, ...c, ...a, ...c, ...d);
  }
  return new Float32Array(t);
}
/** Box with every face split into an n × n grid (CAD-like: big flat faces made of many small triangles). */
function fineBox(W, D, H, n) {
  const t = [];
  const face = (o, a, b) => {
    const P = (i, j) => [0, 1, 2].map((k) => o[k] + (a[k] * i) / n + (b[k] * j) / n);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const p0 = P(i, j), p1 = P(i + 1, j), p2 = P(i + 1, j + 1), p3 = P(i, j + 1);
      t.push(...p0, ...p1, ...p2, ...p0, ...p2, ...p3);
    }
  };
  face([0, 0, 0], [0, D, 0], [W, 0, 0]); face([0, 0, H], [W, 0, 0], [0, D, 0]);
  face([0, 0, 0], [W, 0, 0], [0, 0, H]); face([0, D, 0], [0, 0, H], [W, 0, 0]);
  face([0, 0, 0], [0, 0, H], [0, D, 0]); face([W, 0, 0], [0, D, 0], [0, 0, H]);
  return new Float32Array(t);
}
const rotX = (pos, deg) => {
  const c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180);
  return applyMatrix(pos, [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]);
};

const BIG = { w: 220, d: 220, h: 250 };
const fdm = (pos, bed = BIG, extra = {}) => bestOrientations(pos, { tech: "fdm", bed, ...extra });
const sla = (pos, bed = { w: 130, d: 80, h: 165 }, extra = {}) => bestOrientations(pos, { tech: "sla", bed, ...extra });
const upZ = (r) => r.metrics.up[2];

// ---- tests --------------------------------------------------------------------------------------------------------

describe("orient: filament (FDM)", () => {
  it("plate lies flat on its largest face, no supports", () => {
    const r = fdm(box(64, 44, 4));
    expect(r.length).toBeGreaterThan(0);
    const b = r[0];
    expect(b.fits).toBe(true);
    expect(b.metrics.height).toBeCloseTo(4, 2);
    expect(b.metrics.baseArea).toBeGreaterThan(2800);
    expect(b.metrics.supportArea).toBeLessThan(1);
    expect(b.label).toMatch(/largest face|As it was drawn/);
    expect(b.reasons.join(" ")).toMatch(/no supports/i);
  });

  it("plate drawn standing on its edge is still laid flat", () => {
    const r = fdm(rotX(box(64, 44, 4), 90));
    expect(r[0].metrics.height).toBeCloseTo(4, 1);
    expect(r[0].label).toBe("Flat on its largest face");
  });

  it("servo bracket sits flat on a big face with (almost) no support", () => {
    const r = fdm(bracket());
    const b = r[0];
    expect(b.fits).toBe(true);
    expect(b.metrics.baseArea).toBeGreaterThan(2500);
    expect(b.metrics.supportArea).toBeLessThan(50);
    expect(b.metrics.height).toBeLessThanOrEqual(44.01);
  });

  it("mushroom / T shape goes upside down, cap on the bed", () => {
    const r = fdm(mushroom());
    const b = r[0];
    expect(upZ(b)).toBeLessThan(-0.98);
    expect(b.label).toBe("Upside down");
    expect(b.metrics.supportArea).toBeLessThan(50);
    expect(b.metrics.baseArea).toBeGreaterThan(1200);
  });

  it("thin rod lies down when the bed is big enough", () => {
    const r = fdm(cylinder(3, 150, 32));
    expect(Math.abs(upZ(r[0]))).toBeLessThan(0.1);
    expect(r[0].fits).toBe(true);
    expect(r[0].label).toBe("Lying down");
  });

  it("thin rod stands up when the bed is too short for it lying down", () => {
    const r = fdm(cylinder(3, 150, 32), { w: 100, d: 100, h: 200 }, { count: 6 });
    expect(r[0].fits).toBe(true);
    expect(Math.abs(upZ(r[0]))).toBeGreaterThan(0.98);
    expect(r[0].label).toBe("Standing up");
    expect(r[0].reasons.join(" ")).toMatch(/wobble/);
    // fitting results always come before ones that do not fit
    const firstBad = r.findIndex((x) => !x.fits);
    if (firstBad >= 0) expect(r.slice(firstBad).every((x) => !x.fits)).toBe(true);
  });

  it("sphere: any way up, needs a little support", () => {
    const r = fdm(sphere(15));
    expect(r.length).toBeGreaterThan(0);
    expect(r[0].fits).toBe(true);
    expect(r[0].metrics.supportArea).toBeGreaterThan(0);
    expect(r[0].reasons.length).toBeGreaterThan(0);
  });

  it("a part too big for the bed is marked fits:false", () => {
    const r = fdm(bracket(), { w: 30, d: 30, h: 30 });
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((x) => !x.fits)).toBe(true);
    expect(r[0].reasons[0]).toMatch(/Too big/);
    for (let i = 1; i < r.length; i++) expect(r[i].score).toBeGreaterThanOrEqual(r[i - 1].score);
  });

  it("parts that fit only one way rank that way first, the rest last", () => {
    // a 150 mm bar fits a 120 × 120 bed only lying across the diagonal
    const r = fdm(box(150, 12, 12), { w: 120, d: 120, h: 160 }, { count: 5 });
    expect(r[0].fits).toBe(true);
    expect(r[0].metrics.height).toBeCloseTo(12, 1);
    expect(r[0].metrics.size[0]).toBeLessThanOrEqual(120);
    expect(r[0].metrics.size[1]).toBeLessThanOrEqual(120);
    let seenBad = false;
    for (const x of r) { if (!x.fits) seenBad = true; else expect(seenBad).toBe(false); }
  });
});

describe("orient: resin (mSLA)", () => {
  it("flat plate is tilted, not printed flat", () => {
    const r = sla(box(60, 40, 3));
    const b = r[0];
    expect(b.label).toMatch(/^Tilted \d+°$/);
    expect(b.metrics.tiltDeg).toBeGreaterThan(15);
    expect(b.metrics.tiltDeg).toBeLessThan(60);
    expect(b.metrics.flatLayerArea).toBeLessThan(10);
    expect(b.metrics.maxSectionArea).toBeLessThan(600);   // flat it would be 2400 mm² every layer
    expect(b.fits).toBe(true);
  });

  it("cube is tilted too", () => {
    const r = sla(box(20, 20, 20));
    expect(r[0].metrics.tiltDeg).toBeGreaterThan(10);
  });

  it("rod is not laid flat for resin (huge layers)", () => {
    const r = sla(cylinder(3, 100, 32));
    expect(Math.abs(upZ(r[0]))).toBeGreaterThan(0.5);
  });

  it("too tall for the resin printer → fits:false, ranked last", () => {
    const r = sla(box(150, 150, 150), { w: 130, d: 80, h: 165 });
    expect(r.every((x) => !x.fits)).toBe(true);
  });
});

describe("orient: matrices and behaviour", () => {
  it("matrix is a proper rotation that seats the part centred on z = 0", () => {
    const cases = [...fdm(bracket()).map((r) => [r, bracket()]), ...sla(mushroom()).map((r) => [r, mushroom()])];
    for (const [r, part] of cases) {
      const m = r.matrix;
      expect(m).toBeInstanceOf(Float32Array);
      const c = [[m[0], m[1], m[2]], [m[4], m[5], m[6]], [m[8], m[9], m[10]]];
      const d = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) expect(d(c[i], c[j])).toBeCloseTo(i === j ? 1 : 0, 5);
      const det = c[0][0] * (c[1][1] * c[2][2] - c[2][1] * c[1][2]) - c[1][0] * (c[0][1] * c[2][2] - c[2][1] * c[0][2]) + c[2][0] * (c[0][1] * c[1][2] - c[1][1] * c[0][2]);
      expect(det).toBeCloseTo(1, 5);
      const b = bounds(applyMatrix(part, m));
      expect(b.min[2]).toBeCloseTo(0, 3);
    }
    const r = fdm(bracket())[0];
    const b = bounds(applyMatrix(bracket(), r.matrix));
    expect(b.min[2]).toBeCloseTo(0, 3);
    expect(b.min[0] + b.max[0]).toBeCloseTo(0, 3);
    expect(b.min[1] + b.max[1]).toBeCloseTo(0, 3);
    expect(b.size[2]).toBeCloseTo(r.metrics.height, 1);
  });

  it("is deterministic", () => {
    const a = fdm(mushroom()), b = fdm(mushroom());
    expect(a.map((x) => Array.from(x.matrix))).toEqual(b.map((x) => Array.from(x.matrix)));
    const c = sla(bracket()), d = sla(bracket());
    expect(c.map((x) => Array.from(x.matrix))).toEqual(d.map((x) => Array.from(x.matrix)));
  });

  it("returns short plain reasons and distinct labels", () => {
    for (const r of [fdm(bracket()), sla(bracket()), fdm(mushroom())]) {
      const labels = r.map((x) => x.label);
      expect(new Set(labels).size).toBe(labels.length);
      for (const x of r) for (const s of x.reasons) { expect(typeof s).toBe("string"); expect(s.length).toBeLessThan(100); }
    }
  });

  it("≈200k triangles in under 2 s (FDM and resin; organic and CAD-like)", () => {
    for (const [name, pos] of [["bumpy ball", lumpy(200000)], ["fine box", fineBox(80, 50, 30, 129)]]) {
      expect(pos.length / 9).toBeGreaterThan(195000);
      for (const tech of ["fdm", "sla"]) {
        const t0 = performance.now();
        const r = bestOrientations(pos, { tech, bed: BIG });
        const ms = performance.now() - t0;
        console.log(`orient ${tech} ${name} ${pos.length / 9} tris: ${ms.toFixed(0)} ms → ${r[0].label}`);
        expect(r.length).toBeGreaterThan(0);
        expect(ms).toBeLessThan(2000);
      }
    }
    // the fine box still lands flat on its largest face for filament
    const r = bestOrientations(fineBox(80, 50, 30, 129), { tech: "fdm", bed: BIG });
    expect(r[0].metrics.height).toBeCloseTo(30, 1);
  }, 30000);
});
