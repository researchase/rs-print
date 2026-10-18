import { describe, it, expect, beforeAll } from "vitest";
import { hollow, placeHoles, analyseCavity, loadManifold, soupToManifold, manifoldToSoup } from "./hollow.js";
import { closestPointOnTriangle } from "./sdf.js";
import { volume, bounds } from "./mesh.js";

let Manifold;
beforeAll(async () => { ({ Manifold } = await loadManifold()); });

const soup = (m) => { const s = manifoldToSoup(m); m.delete(); return s; };
const cube40 = () => soup(Manifold.cube([40, 40, 40]));
const sphere = () => soup(Manifold.sphere(25, 96).translate([0, 0, 25]));
// A figurine-like blob ~100 mm tall: body, head, two "arms", a neck.
const blob = () => soup(Manifold.union([
  Manifold.sphere(30, 128).translate([0, 0, 30]), Manifold.sphere(22, 128).translate([0, 0, 75]),
  Manifold.sphere(12, 64).translate([28, 0, 50]), Manifold.sphere(12, 64).translate([-28, 0, 50]),
  Manifold.cylinder(30, 9, 9, 64).translate([0, 0, 40]),
]));
const plate = () => soup(Manifold.cube([60, 60, 3]));
const lumps = () => soup(Manifold.union([Manifold.cube([20, 20, 20]), Manifold.sphere(12, 64).translate([50, 0, 12])]));

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Exact unsigned distance from p to a soup (brute force). */
function distTo(pos, p) {
  let best = Infinity; const q = [0, 0, 0];
  for (let t = 0; t < pos.length; t += 9) {
    closestPointOnTriangle(p[0], p[1], p[2], pos, t, q);
    best = Math.min(best, (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2);
  }
  return Math.sqrt(best);
}

/** Sample result vertices that belong to the cavity surface (not on the outer skin, not near a hole). */
function wallSamples(orig, res, holes, n = 250) {
  const out = [];
  const nv = res.positions.length / 3, step = Math.max(1, Math.floor(nv / (n * 8)));
  for (let i = 0; i < nv && out.length < n; i += step) {
    const p = [res.positions[i * 3], res.positions[i * 3 + 1], res.positions[i * 3 + 2]];
    if (holes.some((h) => {
      const d = [p[0] - h.from[0], p[1] - h.from[1], p[2] - h.from[2]], a = dot(d, h.dir);
      return Math.hypot(d[0] - a * h.dir[0], d[1] - a * h.dir[1], d[2] - a * h.dir[2]) < h.diameter / 2 + 1.5;
    })) continue;
    const d = distTo(orig, p);
    if (d > 0.3) out.push(d);
  }
  return out;
}

function checkClosed(res) {
  const m = soupToManifold(res.positions);
  expect(m.status()).toBe("NoError");
  const v = m.volume(), g = m.genus();
  m.delete();
  expect(v).toBeGreaterThan(0);
  expect(Math.abs(v - res.solidVolume) / res.solidVolume).toBeLessThan(1e-3);
  return g;
}

/** A hole is open if a ray from inside the pocket out along `dir` crosses no surface of the hollowed part,
 *  and it starts inside an enclosed pocket if the opposite ray does hit the part. */
function checkHoleOpen(res, h) {
  const m = soupToManifold(res.positions);
  const end = [h.at[0] + h.dir[0] * 3, h.at[1] + h.dir[1] * 3, h.at[2] + h.dir[2] * 3];
  const out = m.rayCast(h.from, end);
  // sideways (perpendicular to the hole) so the ray can't leave through another hole on the same axis
  const s = Math.abs(h.dir[0]) < 0.9 ? [0, -h.dir[2], h.dir[1]] : [-h.dir[1], h.dir[0], 0], l = Math.hypot(...s);
  const back = m.rayCast(h.from, [h.from[0] + s[0] / l * 500, h.from[1] + s[1] / l * 500, h.from[2] + s[2] / l * 500]);
  m.delete();
  expect(out.length).toBe(0);
  expect(back.length).toBeGreaterThanOrEqual(2);
}

describe("hollow — 40 mm cube", () => {
  let orig, res;
  beforeAll(async () => { orig = cube40(); res = await hollow(orig, { wall: 2 }); }, 60000);

  it("is a closed manifold and the volumes add up", () => {
    const genus = checkClosed(res);
    expect(genus).toBe(res.holes.length - 1);           // two holes into one hollow → a (thick) ring, genus 1
    expect(res.cavityVolume).toBeGreaterThan(0.95 * 36 ** 3);
    expect(res.cavityVolume).toBeLessThan(1.01 * 36 ** 3);
    expect(Math.abs(res.solidVolume - (res.outerVolume - res.cavityVolume)) / res.solidVolume).toBeLessThan(0.03);
    expect(res.warnings).toEqual([]);
  });

  it("keeps the outer surface exact", () => {
    const b = bounds(res.positions);
    expect(b.min).toEqual([0, 0, 0]);
    expect(b.max).toEqual([40, 40, 40]);
  });

  it("walls are the requested thickness", () => {
    const d = wallSamples(orig, res, res.holes);
    expect(d.length).toBeGreaterThan(50);
    const mean = d.reduce((a, b) => a + b, 0) / d.length;
    expect(Math.abs(mean - 2)).toBeLessThan(0.1);
    for (const x of d) expect(Math.abs(x - 2)).toBeLessThan(0.3);
  });

  it("drain hole on the build-plate side, vent far away, both open", () => {
    expect(res.holes.length).toBe(2);
    const [drain, vent] = res.holes;
    expect(drain.at[2]).toBeLessThan(2 + 3);             // near z = 0 (plate side for up = +z)
    expect(drain.dir[2]).toBeLessThan(-0.9);             // straight out through the floor: the shortest way
    const far = Math.hypot(...[0, 1, 2].map((k) => drain.at[k] - vent.at[k]));
    expect(far).toBeGreaterThan(25);
    for (const h of res.holes) { checkHoleOpen(res, h); expect(h.why.length).toBeGreaterThan(10); }
  });

  it("follows the print direction: up = +y puts the drain on the y-min side", async () => {
    const r = await hollow(orig, { wall: 2, up: [0, 1, 0] });
    expect(r.holes[0].at[1]).toBeLessThan(5);
    expect(r.holes[0].dir[1]).toBeLessThan(-0.9);
  }, 60000);
});

describe("hollow — sphere", () => {
  let orig, res;
  beforeAll(async () => { orig = sphere(); res = await hollow(orig, { wall: 2.5 }); }, 60000);

  it("closed, inner radius = R − wall", () => {
    expect(checkClosed(res)).toBe(1);
    const d = wallSamples(orig, res, res.holes);
    const mean = d.reduce((a, b) => a + b, 0) / d.length;
    expect(Math.abs(mean - 2.5)).toBeLessThan(0.1);
    for (const x of d) expect(Math.abs(x - 2.5)).toBeLessThan(0.3);
    expect(Math.abs(res.solidVolume - (res.outerVolume - res.cavityVolume)) / res.solidVolume).toBeLessThan(0.03);
  });

  it("drain at the bottom (plate side), vent at the top", () => {
    const [drain, vent] = res.holes;
    expect(drain.at[2]).toBeLessThan(1);
    expect(vent.at[2]).toBeGreaterThan(40);
    for (const h of res.holes) checkHoleOpen(res, h);
  });
});

describe("hollow — figurine blob (~100 mm)", () => {
  let orig, res, ms;
  beforeAll(async () => {
    orig = blob();
    const t = performance.now();
    res = await hollow(orig, { wall: 2 });
    ms = performance.now() - t;
    console.log(`blob ${bounds(orig).size.map((s) => s.toFixed(0)).join("×")} mm, ${orig.length / 9} tris: ${ms.toFixed(0)} ms`, res.stats);
  }, 60000);

  it("is fast enough", () => { expect(ms).toBeLessThan(10000); });

  it("closed, walls right, holes open and on the plate side", () => {
    checkClosed(res);
    const d = wallSamples(orig, res, res.holes, 150);
    const mean = d.reduce((a, b) => a + b, 0) / d.length;
    expect(Math.abs(mean - 2)).toBeLessThan(0.15);
    expect(res.holes.length).toBeGreaterThanOrEqual(2);
    expect(res.holes[0].at[2]).toBeLessThan(3);
    for (const h of res.holes) checkHoleOpen(res, h);
    expect(Math.abs(res.solidVolume - (res.outerVolume - res.cavityVolume)) / res.solidVolume).toBeLessThan(0.03);
  });
});

describe("hollow — thin plate", () => {
  it("is not hollowed and says why", async () => {
    const p = plate();
    const res = await hollow(p, { wall: 2 });
    expect(res.positions).toBe(p);
    expect(res.holes).toEqual([]);
    expect(res.cavityVolume).toBe(0);
    expect(res.warnings.join(" ")).toMatch(/thin/i);
  });
});

describe("hollow — two separate lumps", () => {
  it("each hollow gets its own holes", async () => {
    const res = await hollow(lumps(), { wall: 2 });
    checkClosed(res);
    const byCav = new Map();
    for (const h of res.holes) byCav.set(h.cavity, [...(byCav.get(h.cavity) || []), h]);
    expect(byCav.size).toBe(2);
    for (const hs of byCav.values()) expect(hs.length).toBe(2);
    // one pair per lump
    const xs = [...byCav.values()].map((hs) => hs[0].at[0]).sort((a, b) => a - b);
    expect(xs[0]).toBeLessThan(21);
    expect(xs[1]).toBeGreaterThan(37);
    for (const h of res.holes) { checkHoleOpen(res, h); expect(h.why).toMatch(/own holes|air|drain/); }
  }, 60000);
});

describe("hollow — imperfect meshes", () => {
  it("overlapping shells (a raw, un-unioned soup) hollow as one solid", async () => {
    const a = soup(Manifold.sphere(20, 64).translate([0, 0, 20]));
    const b = soup(Manifold.sphere(20, 64).translate([15, 0, 20]));
    const both = new Float32Array(a.length + b.length); both.set(a); both.set(b, a.length);
    const res = await hollow(both, { wall: 2 });
    checkClosed(res);
    const u = Manifold.union(Manifold.sphere(20, 64).translate([0, 0, 20]), Manifold.sphere(20, 64).translate([15, 0, 20]));
    const uv = u.volume(); u.delete();
    // one cavity (no internal walls left from the overlap)
    expect(new Set(res.holes.map((h) => h.cavity)).size).toBe(1);
    expect(Math.abs(res.solidVolume - (uv - res.cavityVolume)) / res.solidVolume).toBeLessThan(0.05);
  }, 60000);

  it("a mesh with a gap doesn't crash: warns and stays solid", async () => {
    const s = sphere();
    const open = s.slice(0, s.length - 9 * 6);              // drop six triangles
    const res = await hollow(open, { wall: 2 });
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(res.positions).toBe(open);
  }, 60000);
});

describe("placeHoles", () => {
  it("works on its own from an analysis", async () => {
    const p = cube40();
    const cav = analyseCavity(p, { wall: 2 });
    expect(cav.comps.length).toBe(1);
    const holes = placeHoles(p, cav, { count: 3, diameter: 4 });
    expect(holes.length).toBe(3);
    for (const h of holes) {
      expect(h.diameter).toBe(4);
      expect(Math.hypot(...h.dir)).toBeCloseTo(1, 5);
    }
    // all well apart
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++)
      expect(Math.hypot(...[0, 1, 2].map((k) => holes[i].from[k] - holes[j].from[k]))).toBeGreaterThan(8);
    expect(volume(p)).toBeCloseTo(64000, 0);
  });
});
