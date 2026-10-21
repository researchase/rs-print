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
