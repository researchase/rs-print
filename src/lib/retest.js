// "🧪 Test it again" after Violet changed a design (RS Workshop → RS Print's Will it hold?, or the Workshop's own
// Strength test panel). 21 Oct 2026: the retest repeats THE test the student asked Violet about — its held faces, its
// pushes and their directions, its weight and material — and compares with THAT test's result. A part that failed a
// 3 kg test is never shown a 1 kg pass, and a reload never compares the retest with itself.

const ok3 = (v) => Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(x));
const unitOf = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };

// What "Ask Violet to make it stronger" sent → the setup to repeat and its result (the "before"), in RS Print's form:
// { matId, kg, fixed: [{at, n}], loads: [{at, n, unit, dir}], result: {words, sf, maxStress, bend} }. null when the
// report can't be repeated exactly (then nothing is guessed).
export function setupFromReport(rep, materials) {
  if (!rep || !Array.isArray(rep.holds) || !Array.isArray(rep.pushes) || !rep.holds.length || !rep.pushes.length) return null;
  const mat = materials.find((m) => m.id === rep.matId) || materials.find((m) => m.name === rep.material);
  const kg = Number(rep.kg);
  if (!mat || !(kg > 0)) return null;
  const fixed = rep.holds.filter((h) => h && ok3(h.at) && ok3(h.n)).map((h) => ({ at: h.at, n: h.n }));
  const loads = rep.pushes.filter((p) => p && ok3(p.at) && ok3(p.n)).map((p) => ({
    at: p.at, n: p.n, dir: p.dir,
    unit: ok3(p.unit) ? unitOf(p.unit) : ok3(p.towards) ? unitOf(p.towards) : p.n.map((v) => -v),
  }));
  if (fixed.length !== rep.holds.length || loads.length !== rep.pushes.length) return null;
  const sf = Number(rep.safetyFactor);
  return {
    matId: mat.id, kg, fixed, loads,
    result: { words: rep.words || "", sf: Number.isFinite(sf) ? sf : 0, maxStress: Number(rep.maxStress) || 0, bend: Number(rep.bend) || 0 },
  };
}

// Which test a page opened with ?retest=<id> repeats:
//  1. the report RS Workshop handed over with this id (`handed` = {id, setup});
//  2. a reload (or the same id again) of a retest this tab already ran: what that retest first used (`memo` =
//     {id, last}), so its "before" stays the real before and not the retest's own result. Older Workshops send
//     ?retest=1 every time, so for them only a reload or back/forward counts as "the same retest";
//  3. otherwise this tab's last test (`tabLast`), as before.
export function pickRetest({ id, handed, memo, tabLast, navType }) {
  const rid = String(id);
  if (handed && handed.setup && String(handed.id) === rid) return handed.setup;
  const again = memo && memo.last && String(memo.id) === rid && (rid !== "1" || navType === "reload" || navType === "back_forward");
  if (again) return memo.last;
  return tabLast || null;
}

// The same triangles, in the same order: the design didn't change (closing and reopening the Strength test,
// signing in meanwhile, …), so its test and answer still stand.
export function sameMesh(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ---- finding a tapped face again on a changed design (RP-14, 21 Oct 2026) ----
// The face must face the same way AND pass (nearly) through the old tap point. "The nearest triangle facing the same
// way" alone matched a different face on a turned part (16.9 → 817.8 "stronger"); now such a face is not found, and
// the caller says it couldn't find the same faces instead of reporting a number.
function closestOnTri(ax, ay, az, bx, by, bz, cx, cy, cz, px, py, pz) {
  // Ericson, Real-Time Collision Detection 5.1.5
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return [ax, ay, az];
  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return [bx, by, bz];
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return [ax + v * abx, ay + v * aby, az + v * abz]; }
  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return [cx, cy, cz];
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return [ax + w * acx, ay + w * acy, az + w * acz]; }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / (d4 - d3 + (d5 - d6)); return [bx + w * (cx - bx), by + w * (cy - by), bz + w * (cz - bz)]; }
  const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
  return [ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w];
}

// how far a tap point may be from the face found for it: 3 % of the part's size, at least 1 mm (a hole drilled where
// the student tapped, a fillet at the face's edge still find it; a turned or moved part does not)
export function matchTolerance(P) {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < P.length; i += 3) {
    x0 = Math.min(x0, P[i]); x1 = Math.max(x1, P[i]); y0 = Math.min(y0, P[i + 1]); y1 = Math.max(y1, P[i + 1]); z0 = Math.min(z0, P[i + 2]); z1 = Math.max(z1, P[i + 2]);
  }
  return Math.max(1, 0.03 * Math.hypot(x1 - x0, y1 - y0, z1 - z0));
}

// The triangle of `P` (a triangle soup) for a pick {at, n}: facing the same way (within ~25°) and nearest to the tap
// point; -1 when none is within `tol` of it.
export function matchTriangle(P, pk, tol = matchTolerance(P)) {
  let best = -1, bd = Infinity;
  const [px, py, pz] = pk.at;
  for (let t = 0; t < P.length / 9; t++) {
    const q = t * 9;
    const ux = P[q + 3] - P[q], uy = P[q + 4] - P[q + 1], uz = P[q + 5] - P[q + 2], vx = P[q + 6] - P[q], vy = P[q + 7] - P[q + 1], vz = P[q + 8] - P[q + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.hypot(nx, ny, nz);
    if (!l || (nx * pk.n[0] + ny * pk.n[1] + nz * pk.n[2]) / l < 0.9) continue;
    const c = closestOnTri(P[q], P[q + 1], P[q + 2], P[q + 3], P[q + 4], P[q + 5], P[q + 6], P[q + 7], P[q + 8], px, py, pz);
    const d = Math.hypot(c[0] - px, c[1] - py, c[2] - pz);
    if (d < bd) { bd = d; best = t; }
  }
  return bd <= tol ? best : -1;
}
