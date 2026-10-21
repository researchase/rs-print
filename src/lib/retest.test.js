// "Test it again" repeats the test Violet was asked about (C-TT-04, C-BF-04; 21 Oct 2026)
import { describe, it, expect } from "vitest";
import { MATERIALS } from "./fea.js";
import { setupFromReport, pickRetest, sameMesh, matchTriangle } from "./retest.js";

// RS Print's report of the bar test that failed: PLA, 3 kg hanging down on the free end
const failed = {
  type: "rs-strength", name: "My part", material: "PLA (FDM)", matId: "pla", yieldMPa: 50, kg: 3,
  words: "Likely to break near the red spot", safetyFactor: 0.8, maxStress: 64.6, bend: 14.78,
  holds: [{ at: [0, 10, 1.5], n: [-1, 0, 0] }],
  pushes: [{ at: [60, 10, 1.5], n: [1, 0, 0], towards: [0, 0, -1], unit: [0, 0, -1], dir: "down" }],
};

describe("setupFromReport", () => {
  it("keeps the failed test's weight, material, faces and push directions, and its result as the before", () => {
    const s = setupFromReport(failed, MATERIALS);
    expect(s.kg).toBe(3);
    expect(s.matId).toBe("pla");
    expect(s.fixed).toEqual([{ at: [0, 10, 1.5], n: [-1, 0, 0] }]);
    expect(s.loads[0].unit).toEqual([0, 0, -1]);
    expect(s.loads[0].dir).toBe("down");
    expect(s.result.sf).toBe(0.8);
    expect(s.result.bend).toBe(14.78);
  });
  it("reads older reports (material by name, the rounded 'towards' as the push)", () => {
    const old = { ...failed, matId: undefined, pushes: [{ at: [60, 10, 1.5], n: [1, 0, 0], towards: [0.71, 0, -0.71] }] };
    const s = setupFromReport(old, MATERIALS);
    expect(s.matId).toBe("pla");
    expect(Math.hypot(...s.loads[0].unit)).toBeCloseTo(1, 6);
    expect(s.loads[0].unit[2]).toBeLessThan(0);
  });
  it("guesses nothing from a report it can't repeat exactly", () => {
    expect(setupFromReport(null, MATERIALS)).toBe(null);
    expect(setupFromReport({ ...failed, kg: 0 }, MATERIALS)).toBe(null);
    expect(setupFromReport({ ...failed, matId: "x", material: "unobtainium" }, MATERIALS)).toBe(null);
    expect(setupFromReport({ ...failed, holds: [] }, MATERIALS)).toBe(null);
    expect(setupFromReport({ ...failed, pushes: [{ at: [1, 2], n: [1, 0, 0] }] }, MATERIALS)).toBe(null);
  });
});

describe("pickRetest", () => {
  const handed = { id: "k1", setup: setupFromReport(failed, MATERIALS) };
  // this tab's own last test: the retest's result (3.4), written over the 0.8 test after the retest ran
  const tabLast = { matId: "pla", kg: 3, fixed: [], loads: [], result: { sf: 3.4, bend: 1.92 } };
  it("repeats the test Violet was asked about, handed over with this retest's id", () => {
    expect(pickRetest({ id: "k1", handed, tabLast, navType: "navigate" }).result.sf).toBe(0.8);
  });
  it("a reload of the retest compares with the real before, not with itself (C-BF-04)", () => {
    // the hand-over is still there for the same id …
    expect(pickRetest({ id: "k1", handed, tabLast, navType: "reload" }).result.sf).toBe(0.8);
    // … and an older Workshop's ?retest=1 uses what that retest first used
    const memo = { id: "1", last: { ...tabLast, result: { sf: 0.8, bend: 14.78 } } };
    expect(pickRetest({ id: "1", memo, tabLast, navType: "reload" }).result.sf).toBe(0.8);
  });
  it("an older Workshop's next ?retest=1 (a new change) compares with the last test", () => {
    const memo = { id: "1", last: { ...tabLast, result: { sf: 0.8 } } };
    expect(pickRetest({ id: "1", memo, tabLast, navType: "navigate" }).result.sf).toBe(3.4);
  });
  it("a hand-over for another retest is not used", () => {
    expect(pickRetest({ id: "k2", handed, tabLast, navType: "navigate" })).toBe(tabLast);
    expect(pickRetest({ id: "k2", handed, navType: "navigate" })).toBe(null);
  });
});

describe("sameMesh", () => {
  it("is true only for the same triangles", () => {
    const a = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    expect(sameMesh(a, new Float32Array(a))).toBe(true);
    expect(sameMesh(a, new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 1]))).toBe(false);
    expect(sameMesh(a, new Float32Array(18))).toBe(false);
    expect(sameMesh(a, null)).toBe(false);
  });
});

// a box as a triangle soup (outward normals)
function box(x0, y0, z0, x1, y1, z1) {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  const out = [];
  for (const t of f) for (const i of t) out.push(...v[i]);
  return new Float32Array(out);
}
const nOf = (P, t) => { const q = t * 9, u = [P[q + 3] - P[q], P[q + 4] - P[q + 1], P[q + 5] - P[q + 2]], v = [P[q + 6] - P[q], P[q + 7] - P[q + 1], P[q + 8] - P[q + 2]];
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], l = Math.hypot(...n); return n.map((x) => Math.round(x / l)); };

describe("matchTriangle (RP-14)", () => {
  // the beam the test was set up on: 100 long in x, held at x = 0, pushed at x = 100
  const hold = { at: [0, 5, 5], n: [-1, 0, 0] }, push = { at: [100, 5, 5], n: [1, 0, 0] };
  it("finds the same end faces on a thicker beam (the change Violet makes)", () => {
    const P = box(0, 0, 0, 100, 10, 15);
    const h = matchTriangle(P, hold), p = matchTriangle(P, push);
    expect(nOf(P, h)).toEqual([-1, 0, 0]);
    expect(nOf(P, p)).toEqual([1, 0, 0]);
    expect(P[p * 9]).toBe(100);
  });
  it("finds nothing on the beam turned 90° (no other face that merely faces the same way)", () => {
    const P = box(0, 0, 0, 10, 100, 10);
    expect(matchTriangle(P, push)).toBe(-1);
    // the x = 0 side does pass through the old hold point [0, 5, 5]: that one is still found
    expect(nOf(P, matchTriangle(P, hold))).toEqual([-1, 0, 0]);
  });
  it("finds nothing on a beam that got longer (its end moved away from the tap)", () => {
    expect(matchTriangle(box(0, 0, 0, 140, 10, 10), push)).toBe(-1);
  });
});
