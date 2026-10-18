// RS Print — best print orientations for filament (FDM) and resin (mSLA). See CONTRACTS.md §1.
//
// An orientation is fully described by the part's "up" direction u (a unit vector in the part's own frame): the
// spin about the vertical only changes how the footprint sits on the bed, so that is chosen afterwards to fit.
// Everything is measured in the part's own frame by projecting onto u, so no mesh copies are made per candidate.
//
//   1. prepare: per-triangle normals/areas, centre of mass, de-duplicated vertices (for islands), a small set of
//      outer points (an inner approximation of the convex hull, for fast heights and footprints), flat-face
//      clusters (mean-shift on normals), principal axes, and an area-stratified triangle sample for coarse scoring.
//   2. candidates: largest flat faces down (and up), principal axes, a 300-point Fibonacci sphere, and for resin
//      tilts of 15–55° around the biggest flat faces.
//   3. coarse score on the sample → pattern-search refinement of the best few → full-resolution score of the
//      finalists (adds island counting and the exact per-layer area profile) → rank (fitting first) → pick
//      distinct ones → label + kind reasons.
// Deterministic: no randomness, ties broken by a tiny preference for the part's drawn orientation.

import { bounds } from "./mesh.js";

const DEG = Math.PI / 180;
const COARSE_TRIS = 16000;        // coarse-phase triangle sample
const HULL_DIRS = 500;            // directions used to collect outer points
const TOUCH_COS = Math.cos(5 * DEG);
const TOUCH_TOL = 0.2;            // mm: a face this close to the bed counts as lying on it
const FLAT_COS = Math.cos(10 * DEG);
const SLA_LIFT = 5;               // mm allowed for the support lift when checking the resin Z height
const SUP_MIN_H = 1;              // mm: every supported spot costs at least this much support height
const NSF = 16;                   // directions for the stability support function
const SF_C = new Float64Array(NSF), SF_S = new Float64Array(NSF);
for (let k = 0; k < NSF; k++) { SF_C[k] = Math.cos((2 * Math.PI * k) / NSF); SF_S[k] = Math.sin((2 * Math.PI * k) / NSF); }

/**
 * Suggest print orientations, best first (all that fit the bed come before any that do not).
 * @param {Float32Array} positions triangle soup, mm
 * @param {{tech?: "fdm"|"sla", bed?: {w:number,d:number,h:number}, criticalAngle?: number, count?: number}} opts
 */
export function bestOrientations(positions, opts = {}) {
  const tech = opts.tech === "sla" ? "sla" : "fdm";
  const bed = { w: 220, d: 220, h: 250, ...(opts.bed || {}) };
  const crit = Math.min(89, Math.max(1, opts.criticalAngle ?? 45));
  const count = Math.max(1, opts.count ?? 3);
  const pos = positions instanceof Float32Array ? positions : Float32Array.from(positions || []);
  if (pos.length < 9) return [];

  const G = prepare(pos);
  if (G.S <= 0) return [];
  const cfg = { tech, bed, sinC: Math.sin(crit * DEG), lift: tech === "sla" ? SLA_LIFT : 0 };
  // the part's longest straight length (its farthest pair of points, from the vertices; good enough to say
  // "too long to lie flat" when it only fits turned on the diagonal or tilted up)
  let partLen = 0;
  { let mx = [Infinity, Infinity, Infinity], Mx = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) { mx[k] = Math.min(mx[k], pos[i + k]); Mx[k] = Math.max(Mx[k], pos[i + k]); }
    partLen = Math.max(Mx[0] - mx[0], Mx[1] - mx[1], Mx[2] - mx[2]); }
  cfg.partLen = partLen;

  // ---- candidates ---------------------------------------------------------------------------------------------
  const cands = [];
  const add = (v, tag) => { const u = norm3(v); if (u) cands.push({ u, tag }); };
  add([0, 0, 1], "drawn");
  for (const c of G.clusters) { add(neg3(c.n), "face"); add(c.n, "face"); }
  for (const a of G.axes) { add(a, "axis"); add(neg3(a), "axis"); }
  for (const f of fibonacci(300)) add(f, "sphere");
  if (tech === "sla") {
    const tilts = [15, 20, 25, 30, 35, 40, 45, 55];
    for (const c of G.clusters.slice(0, 4)) {
      // azimuth 0 points at the next flat face's direction so tilts hinge on real edges as well as corners
      const ref = G.clusters.find((o) => Math.abs(dot3(o.n, c.n)) < 0.9);
      for (const s of [-1, 1]) {
        const u0 = s < 0 ? neg3(c.n) : c.n;
        const [b1, b2] = basisFrom(u0, ref ? ref.n : null);
        for (let a = 0; a < 8; a++) {
          const ca = Math.cos(a * 45 * DEG), sa = Math.sin(a * 45 * DEG);
          const t = [b1[0] * ca + b2[0] * sa, b1[1] * ca + b2[1] * sa, b1[2] * ca + b2[2] * sa];
          for (const tl of tilts) {
            const ct = Math.cos(tl * DEG), st = Math.sin(tl * DEG);
            add([u0[0] * ct + t[0] * st, u0[1] * ct + t[1] * st, u0[2] * ct + t[2] * st], "tilt");
          }
        }
      }
    }
  }

  // ---- coarse scoring -------------------------------------------------------------------------------------------
  for (const c of cands) { c.m = evaluate(G, G.sample, c.u, cfg, false); c.score = scoreOf(c.m, G, cfg); }
  G.drawnSupA = cands[0].m.supA;   // how much the part, as drawn, would need supports (for the reasons)
  cands.sort((a, b) => a.score - b.score);

  // ---- refine the best few (pattern search on the sample) -----------------------------------------------------------
  const seeds = pickSpread(cands, 6, 10 * DEG);
  const refined = [];
  for (const s of seeds) {
    let cur = s, step = 8 * DEG;
    let guard = 0;
    while (step >= 0.9 * DEG && guard++ < 40) {
      const [e1, e2] = basis(cur.u);
      let best = null;
      for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const t = Math.tan(step);
        const u = norm3([cur.u[0] + t * (a * e1[0] + b * e2[0]), cur.u[1] + t * (a * e1[1] + b * e2[1]), cur.u[2] + t * (a * e1[2] + b * e2[2])]);
        const m = evaluate(G, G.sample, u, cfg, false);
        const sc = scoreOf(m, G, cfg);
        if (sc < cur.score - 1e-9 && (!best || sc < best.score)) best = { u, m, score: sc, tag: cur.tag };
      }
      if (best) cur = best; else step /= 2;
    }
    refined.push(cur);
  }

  // ---- finalists at full resolution ---------------------------------------------------------------------------------
  const pool = pickSpread([...refined, ...cands].sort((a, b) => a.score - b.score), 16, 5 * DEG);
  const finals = pool.map((c) => {
    const m = evaluate(G, G.full, c.u, cfg, true);
    return { u: c.u, tag: c.tag, m, score: scoreOf(m, G, cfg) };
  });
  for (const f of finals) placeOnBed(G, f, cfg);   // exact footprint, matrix, exact fit
  finals.sort((a, b) => (a.fits === b.fits ? a.score - b.score : a.fits ? -1 : 1));

  // ---- distinct picks -----------------------------------------------------------------------------------------------
  const picks = [];
  for (const f of finals) {
    if (picks.length >= count) break;
    if (picks.some((p) => angle(p.u, f.u) < 15 * DEG || equivalent(p, f, G, cfg))) continue;
    picks.push(f);
  }
  return describe(picks, G, cfg);
}

// =====================================================================================================================
// Preparation
// =====================================================================================================================

function prepare(pos) {
  const n = (pos.length / 9) | 0;
  const nrm = new Float32Array(n * 3), area = new Float32Array(n);
  let S = 0, vol6 = 0, cx = 0, cy = 0, cz = 0, ax = 0, ay = 0, az = 0;
  for (let t = 0; t < n; t++) {
    const p = t * 9;
    const x0 = pos[p], y0 = pos[p + 1], z0 = pos[p + 2], x1 = pos[p + 3], y1 = pos[p + 4], z1 = pos[p + 5];
    const x2 = pos[p + 6], y2 = pos[p + 7], z2 = pos[p + 8];
    const ux = x1 - x0, uy = y1 - y0, uz = z1 - z0, vx = x2 - x0, vy = y2 - y0, vz = z2 - z0;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    if (l > 0) { nrm[t * 3] = nx / l; nrm[t * 3 + 1] = ny / l; nrm[t * 3 + 2] = nz / l; }
    const a = l / 2;
    area[t] = a; S += a;
    const v6 = x0 * (y1 * z2 - z1 * y2) - y0 * (x1 * z2 - z1 * x2) + z0 * (x1 * y2 - y1 * x2);
    vol6 += v6;
    cx += v6 * (x0 + x1 + x2); cy += v6 * (y0 + y1 + y2); cz += v6 * (z0 + z1 + z2);
    ax += a * (x0 + x1 + x2); ay += a * (y0 + y1 + y2); az += a * (z0 + z1 + z2);
  }
  const vol = vol6 / 6;
  const b = bounds(pos);
  const D = Math.hypot(b.size[0], b.size[1], b.size[2]) || 1;
  // centre of mass of the solid; for open or broken meshes fall back to the surface centroid
  let com = Math.abs(vol6) > 1e-9 * D * D * D ? [cx / (4 * vol6), cy / (4 * vol6), cz / (4 * vol6)] : null;
  if (com && !com.every((v, k) => v >= b.min[k] - 1e-6 && v <= b.max[k] + 1e-6)) com = null;
  if (!com) com = S > 0 ? [ax / (3 * S), ay / (3 * S), az / (3 * S)] : [0, 0, 0];

  const { verts, vid } = dedupe(pos, Math.max(1e-5 * D, 1e-6));
  const full = { m: n, nrm, tri: pos, w: area };
  const clusters = faceClusters(full, S);
  const axes = principalAxes(full, S, [ax / (3 * S), ay / (3 * S), az / (3 * S)]);
  const extraDirs = [];
  for (const c of clusters) extraDirs.push(c.n, neg3(c.n));
  for (const a of axes) extraDirs.push(a, neg3(a));
  const hull = outerPoints(verts, extraDirs);
  const sample = n <= COARSE_TRIS ? full : stratifiedSample(full, S, COARSE_TRIS);

  // the reference axes "tilt" is measured from: big flat faces if there are any, else the principal axes of an
  // elongated part, else none (a ball has no natural "flat")
  const ev = axes.ev;
  const axisRef = ev[0] > 1.3 * ev[1] ? { a: axes[0], long: true } : ev[1] > 1.3 * ev[2] ? { a: axes[2], long: false } : null;
  let tiltAxes = clusters.filter((c) => c.area >= 0.05 * S).map((c) => c.n);
  let tiltKind = "face";
  if (!tiltAxes.length) {
    tiltAxes = axisRef ? [axisRef.a] : [];
    tiltKind = axisRef ? "axis" : "none";
  }
  // biggest flat face, and whether its opposite face is as big (then we cannot tell which side is the "front")
  const big = clusters[0] && clusters[0].area >= 0.08 * S ? clusters[0] : null;
  const twin = big && clusters.some((c) => c !== big && dot3(c.n, big.n) < -0.99 && c.area > 0.85 * big.area);

  return {
    n, S, vol: Math.abs(vol), com, D, Aref: S / 6, verts, vid, hull, full, sample, clusters, axes,
    tiltAxes, tiltKind, axisRef, cosmetic: big && !twin ? big : null,
    bufH: new Float64Array(verts.length / 3), bufS: new Float64Array(verts.length / 3), bufMin: new Uint8Array(verts.length / 3),
  };
}

/** Weld vertices that agree within `q` mm (grid snap) → {verts: Float64Array xyz, vid: Int32Array per corner}. */
function dedupe(pos, q) {
  const nc = (pos.length / 3) | 0;
  const key = new Int32Array(nc * 3);
  for (let i = 0; i < nc * 3; i++) key[i] = Math.round(pos[i] / q) | 0;
  let size = 1; while (size < nc * 2) size <<= 1;
  const table = new Int32Array(size).fill(-1);
  const vid = new Int32Array(nc);
  const first = new Int32Array(nc);   // unique vertex → first corner using it
  let nv = 0;
  for (let c = 0; c < nc; c++) {
    const x = key[c * 3], y = key[c * 3 + 1], z = key[c * 3 + 2];
    let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & (size - 1);
    for (;;) {
      const e = table[h];
      if (e < 0) { table[h] = nv; first[nv] = c; vid[c] = nv++; break; }
      const o = first[e] * 3;
      if (key[o] === x && key[o + 1] === y && key[o + 2] === z) { vid[c] = e; break; }
      h = (h + 1) & (size - 1);
    }
  }
  const verts = new Float64Array(nv * 3);
  for (let v = 0; v < nv; v++) { const o = first[v] * 3; verts[v * 3] = pos[o]; verts[v * 3 + 1] = pos[o + 1]; verts[v * 3 + 2] = pos[o + 2]; }
  return { verts, vid };
}

/** Points extreme along many directions: an inner approximation of the convex hull (exact when small). */
function outerPoints(verts, extraDirs) {
  const nv = verts.length / 3;
  if (nv <= 3000) return verts;
  const dirs = [...fibonacci(HULL_DIRS), ...extraDirs, [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const keep = new Uint8Array(nv);
  const B = 8;
  for (let d0 = 0; d0 < dirs.length; d0 += B) {
    const nb = Math.min(B, dirs.length - d0);
    const best = new Float64Array(nb).fill(-Infinity), arg = new Int32Array(nb);
    for (let v = 0; v < nv; v++) {
      const x = verts[v * 3], y = verts[v * 3 + 1], z = verts[v * 3 + 2];
      for (let k = 0; k < nb; k++) {
        const d = dirs[d0 + k];
        const s = x * d[0] + y * d[1] + z * d[2];
        if (s > best[k]) { best[k] = s; arg[k] = v; }
      }
    }
    for (let k = 0; k < nb; k++) keep[arg[k]] = 1;
  }
  let cnt = 0; for (let v = 0; v < nv; v++) cnt += keep[v];
  const out = new Float64Array(cnt * 3);
  for (let v = 0, j = 0; v < nv; v++) if (keep[v]) { out[j++] = verts[v * 3]; out[j++] = verts[v * 3 + 1]; out[j++] = verts[v * 3 + 2]; }
  return out;
}

/** Area-proportional, evenly spaced (deterministic) triangle sample; weights keep total area. */
function stratifiedSample(full, S, M) {
  const step = S / M;
  const idx = [], wts = [];
  let acc = 0, next = step / 2;
  for (let t = 0; t < full.m; t++) {
    const a = full.w[t];
    acc += a;
    let k = 0;
    while (next < acc) { k++; next += step; }
    if (k) { idx.push(t); wts.push(k * step); }
  }
  const m = idx.length;
  const nrm = new Float32Array(m * 3), tri = new Float32Array(m * 9), w = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    const t = idx[i];
    nrm.set(full.nrm.subarray(t * 3, t * 3 + 3), i * 3);
    tri.set(full.tri.subarray(t * 9, t * 9 + 9), i * 9);
    w[i] = wts[i];
  }
  return { m, nrm, tri, w };
}

/** Flat-face clusters: cube-map bins of normals → mean-shift (1.5° window) → merged, biggest first. */
function faceClusters(full, S) {
  const R = 24, nb = 6 * R * R;
  const bArea = new Float64Array(nb), bSum = new Float64Array(nb * 3);
  const { m, nrm, w } = full;
  for (let t = 0; t < m; t++) {
    const x = nrm[t * 3], y = nrm[t * 3 + 1], z = nrm[t * 3 + 2], a = w[t];
    if (!(a > 0)) continue;
    const X = Math.abs(x), Y = Math.abs(y), Z = Math.abs(z);
    let f, p, q;
    if (X >= Y && X >= Z) { f = x < 0 ? 1 : 0; p = y / X; q = z / X; }
    else if (Y >= Z) { f = y < 0 ? 3 : 2; p = x / Y; q = z / Y; }
    else { f = z < 0 ? 5 : 4; p = x / Z; q = y / Z; }
    const i = Math.min(R - 1, ((p + 1) * 0.5 * R) | 0), j = Math.min(R - 1, ((q + 1) * 0.5 * R) | 0);
    const b = (f * R + i) * R + j;
    bArea[b] += a; bSum[b * 3] += a * x; bSum[b * 3 + 1] += a * y; bSum[b * 3 + 2] += a * z;
  }
  const order = [];
  for (let b = 0; b < nb; b++) if (bArea[b] > 0) order.push(b);
  order.sort((a, b) => bArea[b] - bArea[a] || a - b);
  const seeds = [];
  for (const b of order.slice(0, 40)) {
    const u = norm3([bSum[b * 3], bSum[b * 3 + 1], bSum[b * 3 + 2]]);
    if (u && !seeds.some((s) => dot3(s, u) > Math.cos(1.5 * DEG))) seeds.push(u);
    if (seeds.length >= 24) break;
  }
  const win = Math.cos(1.5 * DEG);
  const out = [];
  for (let s of seeds) {
    let areaIn = 0, bigT = -1, bigA = 0;
    for (let it = 0; it < 3; it++) {
      let sx = 0, sy = 0, sz = 0; areaIn = 0; bigT = -1; bigA = 0;
      for (let t = 0; t < m; t++) {
        const x = nrm[t * 3], y = nrm[t * 3 + 1], z = nrm[t * 3 + 2];
        if (x * s[0] + y * s[1] + z * s[2] < win) continue;
        const a = w[t];
        sx += a * x; sy += a * y; sz += a * z; areaIn += a;
        if (a > bigA) { bigA = a; bigT = t; }
      }
      const ns = norm3([sx, sy, sz]);
      if (!ns) break;
      s = ns;
    }
    if (bigT < 0) continue;
    // represent the cluster by its biggest triangle's exact normal: flat CAD faces then touch the bed exactly
    const n = [nrm[bigT * 3], nrm[bigT * 3 + 1], nrm[bigT * 3 + 2]];
    const dup = out.find((c) => dot3(c.n, n) > Math.cos(1 * DEG));
    if (dup) { dup.area = Math.max(dup.area, areaIn); continue; }
    out.push({ n, area: areaIn });
  }
  out.sort((a, b) => b.area - a.area);
  return out.filter((c) => c.area >= 0.002 * S).slice(0, 16);
}

/** Principal axes of the surface (area-weighted triangle centroids), largest spread first. */
function principalAxes(full, S, c) {
  const C = [0, 0, 0, 0, 0, 0];   // xx yy zz xy xz yz
  const { m, tri, w } = full;
  for (let t = 0; t < m; t++) {
    const p = t * 9, a = w[t];
    const x = (tri[p] + tri[p + 3] + tri[p + 6]) / 3 - c[0], y = (tri[p + 1] + tri[p + 4] + tri[p + 7]) / 3 - c[1];
    const z = (tri[p + 2] + tri[p + 5] + tri[p + 8]) / 3 - c[2];
    C[0] += a * x * x; C[1] += a * y * y; C[2] += a * z * z; C[3] += a * x * y; C[4] += a * x * z; C[5] += a * y * z;
  }
  const A = [[C[0], C[3], C[4]], [C[3], C[1], C[5]], [C[4], C[5], C[2]]].map((r) => r.map((v) => v / (S || 1)));
  const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = 0;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) off += A[p][q] * A[p][q];
    if (off < 1e-18) break;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) {
      if (Math.abs(A[p][q]) < 1e-30) continue;
      const th = (A[q][q] - A[p][p]) / (2 * A[p][q]);
      const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const cs = 1 / Math.sqrt(t * t + 1), sn = t * cs;
      for (let k = 0; k < 3; k++) { const a = A[k][p], b = A[k][q]; A[k][p] = cs * a - sn * b; A[k][q] = sn * a + cs * b; }
      for (let k = 0; k < 3; k++) { const a = A[p][k], b = A[q][k]; A[p][k] = cs * a - sn * b; A[q][k] = sn * a + cs * b; }
      for (let k = 0; k < 3; k++) { const a = V[k][p], b = V[k][q]; V[k][p] = cs * a - sn * b; V[k][q] = sn * a + cs * b; }
    }
  }
  const idx = [0, 1, 2].sort((a, b) => A[b][b] - A[a][a]);
  const axes = idx.map((i) => {
    const v = norm3([V[0][i], V[1][i], V[2][i]]) || [1, 0, 0];
    // fix the sign so results do not depend on round-off
    const k = Math.abs(v[0]) >= Math.abs(v[1]) && Math.abs(v[0]) >= Math.abs(v[2]) ? 0 : Math.abs(v[1]) >= Math.abs(v[2]) ? 1 : 2;
    return v[k] < 0 ? neg3(v) : v;
  });
  axes.ev = idx.map((i) => A[i][i]);
  return axes;
}

// =====================================================================================================================
// Measuring one orientation
// =====================================================================================================================

/**
 * Measure the part standing with `u` up. `P` is the triangle set (sample or full); `full` adds islands and uses
 * every vertex for heights.
 */
function evaluate(G, P, u, cfg, full) {
  const ux = u[0], uy = u[1], uz = u[2];
  const [e1, e2] = basis(u);
  const pts = full ? G.verts : G.hull;
  let hmin = Infinity, hmax = -Infinity;
  for (let i = 0; i < pts.length; i += 3) {
    const h = pts[i] * ux + pts[i + 1] * uy + pts[i + 2] * uz;
    if (h < hmin) hmin = h; if (h > hmax) hmax = h;
  }
  const H = hmax - hmin;
  const com = G.com;
  const c1 = com[0] * e1[0] + com[1] * e1[1] + com[2] * e1[2], c2 = com[0] * e2[0] + com[1] * e2[1] + com[2] * e2[2];
  const comH = com[0] * ux + com[1] * uy + com[2] * uz - hmin;

  const sla = cfg.tech === "sla", sinC = cfg.sinC;
  const wantProfile = sla || full;
  const NB = full ? 256 : 96;
  const prof = wantProfile ? new Float64Array(NB) : null;
  const bw = H > 0 ? H / NB : 1;
  const sf = new Float64Array(NSF).fill(-Infinity);   // support function of contact + support points around the COM
  let baseArea = 0, supA = 0, supAW = 0, supV = 0, flatArea = 0, cosmeticSup = 0;
  const cos = G.cosmetic;
  const { m, nrm, tri, w } = P;
  for (let t = 0; t < m; t++) {
    const d = nrm[t * 3] * ux + nrm[t * 3 + 1] * uy + nrm[t * 3 + 2] * uz;
    const a = w[t];
    const down = d < -sinC;
    if (!wantProfile && !down) continue;
    const p = t * 9;
    const h0 = tri[p] * ux + tri[p + 1] * uy + tri[p + 2] * uz - hmin;
    const h1 = tri[p + 3] * ux + tri[p + 4] * uy + tri[p + 5] * uz - hmin;
    const h2 = tri[p + 6] * ux + tri[p + 7] * uy + tri[p + 8] * uz - hmin;
    if (wantProfile) deposit(prof, NB, bw, h0, h1, h2, -d * a);
    if (d > FLAT_COS || d < -FLAT_COS) flatArea += a;
    if (!down) continue;
    if (!sla && d < -TOUCH_COS && h0 < TOUCH_TOL && h1 < TOUCH_TOL && h2 < TOUCH_TOL) {   // lies on the bed
      baseArea += a;
      for (let k = 0; k < 3; k++) sfAdd(sf, tri, p + k * 3, e1, e2, c1, c2);
      continue;
    }
    const sev = (-d - sinC) / (1 - sinC);
    supA += a; supAW += a * sev;
    const hc = (h0 + h1 + h2) / 3;
    supV += a * -d * (hc + SUP_MIN_H);
    if (!sla) {   // FDM: supports reach the bed and hold the part, so their feet widen the stance
      const x = (tri[p] + tri[p + 3] + tri[p + 6]) / 3, y = (tri[p + 1] + tri[p + 4] + tri[p + 7]) / 3, z = (tri[p + 2] + tri[p + 5] + tri[p + 8]) / 3;
      const q1 = x * e1[0] + y * e1[1] + z * e1[2] - c1, q2 = x * e2[0] + y * e2[1] + z * e2[2] - c2;
      for (let k = 0; k < NSF; k++) { const s = q1 * SF_C[k] + q2 * SF_S[k]; if (s > sf[k]) sf[k] = s; }
    }
    if (cos && nrm[t * 3] * cos.n[0] + nrm[t * 3 + 1] * cos.n[1] + nrm[t * 3 + 2] * cos.n[2] > 0.999) cosmeticSup += a;
  }
  // stability: smallest distance from the COM (seen from above) to the edge of what holds the part up
  let margin = Infinity;
  for (let k = 0; k < NSF; k++) margin = Math.min(margin, sf[k]);
  if (!isFinite(margin)) margin = 0;
  const tip = Math.atan2(margin, Math.max(comH, 1e-6)) / DEG;

  let maxSection = 0;
  if (prof) { let acc = 0; for (let b = 0; b < NB; b++) { acc += prof[b]; if (b < NB - 1 && acc > maxSection) maxSection = acc; } }

  let islands = 0;
  if (full) islands = countIslands(G, u, hmin, cfg.tech === "fdm" ? TOUCH_TOL : -Infinity);

  const fp = footprint(G.hull, e1, e2, cfg.bed);
  const fitsH = H + cfg.lift <= cfg.bed.h + 1e-6;

  // tilt from the nearest natural "flat" axis
  let tilt = 0;
  if (G.tiltAxes.length) {
    let best = 0;
    for (const a of G.tiltAxes) best = Math.max(best, Math.abs(dot3(a, u)));
    tilt = Math.acos(Math.min(1, best)) / DEG;
  }
  return {
    H, baseArea, supA, supAW, supV, flatArea, maxSection, islands, tip, comH, tilt, cosmeticSup,
    fp, fits: fp.fits && fitsH, drawnDot: uz,
  };
}

function sfAdd(sf, tri, o, e1, e2, c1, c2) {
  const x = tri[o], y = tri[o + 1], z = tri[o + 2];
  const q1 = x * e1[0] + y * e1[1] + z * e1[2] - c1, q2 = x * e2[0] + y * e2[1] + z * e2[2] - c2;
  for (let k = 0; k < NSF; k++) { const s = q1 * SF_C[k] + q2 * SF_S[k]; if (s > sf[k]) sf[k] = s; }
}

/**
 * Per-layer area profile: by the divergence theorem the cross-section at height z equals −Σ (n·u) dA over the
 * surface below z. Each triangle's share of area below t grows as a "tent" CDF between its lowest and highest
 * corner, so we spread its signed projected area over the bins exactly.
 */
function deposit(prof, NB, bw, a, b, c, val) {
  if (val === 0) return;
  let t;
  if (a > b) { t = a; a = b; b = t; }
  if (b > c) { t = b; b = c; c = t; }
  if (a > b) { t = a; a = b; b = t; }
  let i0 = Math.floor(a / bw), i2 = Math.floor(c / bw);
  if (i0 < 0) i0 = 0; if (i0 > NB - 1) i0 = NB - 1;
  if (i2 < 0) i2 = 0; if (i2 > NB - 1) i2 = NB - 1;
  if (i0 === i2 || c - a < 1e-9) { prof[i0] += val; return; }
  const span = c - a;
  let prev = 0;
  for (let i = i0; i <= i2; i++) {
    const e = i === i2 ? c : (i + 1) * bw;
    let F;
    if (e <= a) F = 0;
    else if (e >= c) F = 1;
    else if (e < b) F = ((e - a) * (e - a)) / (span * (b - a));
    else F = 1 - ((c - e) * (c - e)) / (span * (c - b));
    prof[i] += val * (F - prev);
    prev = F;
  }
}

/**
 * Local minima of the surface along u: spots where a new piece starts in mid-air. Equal heights (flat faces) are
 * ordered by a sideways direction, so a flat top or ledge never counts and a flat bottom counts once.
 */
function countIslands(G, u, hmin, ignoreBelow) {
  const { verts, vid } = G;
  const nv = verts.length / 3;
  const h = G.bufH, sx = G.bufS, isMin = G.bufMin;
  const [e1] = basis(u);
  for (let v = 0; v < nv; v++) {
    const x = verts[v * 3], y = verts[v * 3 + 1], z = verts[v * 3 + 2];
    h[v] = x * u[0] + y * u[1] + z * u[2];
    sx[v] = x * e1[0] + y * e1[1] + z * e1[2];
  }
  const eps = 1e-6 * G.D;
  isMin.fill(1);
  const lower = (a, b) => {   // marks the higher of a, b as "not a minimum"
    if (a === b) return;
    const dh = h[a] - h[b];
    let aLow;
    if (dh < -eps) aLow = true;
    else if (dh > eps) aLow = false;
    else { const ds = sx[a] - sx[b]; aLow = ds < -eps ? true : ds > eps ? false : a < b; }
    if (aLow) isMin[b] = 0; else isMin[a] = 0;
  };
  for (let c = 0; c < vid.length; c += 3) {
    const a = vid[c], b = vid[c + 1], d = vid[c + 2];
    lower(a, b); lower(b, d); lower(d, a);
  }
  let n = 0;
  for (let v = 0; v < nv; v++) if (isMin[v] && h[v] - hmin > ignoreBelow) n++;
  return n;
}

/**
 * Footprint seen from above and how to spin it to fit the bed. Tries the minimum-area rectangle first (keeps the
 * part's edges square to the bed), then other spins if that does not fit.
 */
function footprint(pts, e1, e2, bed) {
  const n = pts.length / 3;
  const P = new Array(n);
  for (let i = 0; i < n; i++) {
    const x = pts[i * 3], y = pts[i * 3 + 1], z = pts[i * 3 + 2];
    P[i] = [x * e1[0] + y * e1[1] + z * e1[2], x * e2[0] + y * e2[1] + z * e2[2]];
  }
  const hull = hull2(P);
  const angles = [];
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    let th = Math.atan2(b[1] - a[1], b[0] - a[0]);
    th = ((th % (Math.PI / 2)) + Math.PI / 2) % (Math.PI / 2);
    angles.push(th);
  }
  const ext = (th) => {
    const c = Math.cos(th), s = Math.sin(th);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of hull) {
      const x = p[0] * c + p[1] * s, y = -p[0] * s + p[1] * c;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return [x1 - x0, y1 - y0];
  };
  const W = bed.w, Dd = bed.d, eps = 1e-6;
  const fitOf = (ex, ey) => {
    const a = ex <= W + eps && ey <= Dd + eps, b = ex <= Dd + eps && ey <= W + eps;
    if (!a && !b) return null;
    // prefer the long side along the bed's long side
    const swap = a && b ? (ex >= ey) !== (W >= Dd) : !a;
    const slack = swap ? Math.min(Dd - ex, W - ey) : Math.min(W - ex, Dd - ey);
    return { swap, slack };
  };
  let best = null;
  for (const th of angles) {
    const [ex, ey] = ext(th);
    if (!best || ex * ey < best.area - 1e-9) best = { th, ex, ey, area: ex * ey };
  }
  if (!best) best = { th: 0, ex: 0, ey: 0, area: 0 };
  let f = fitOf(best.ex, best.ey);
  if (f) return { theta: best.th, swap: f.swap, ex: best.ex, ey: best.ey, fits: true };
  let alt = null;
  for (let k = 0; k < 90; k++) {
    const th = (k * Math.PI) / 180;
    const [ex, ey] = ext(th);
    const g = fitOf(ex, ey);
    if (g && (!alt || g.slack > alt.slack)) alt = { theta: th, swap: g.swap, ex, ey, slack: g.slack };
  }
  if (alt) return { theta: alt.theta, swap: alt.swap, ex: alt.ex, ey: alt.ey, fits: true };
  return { theta: best.th, swap: (best.ex >= best.ey) !== (W >= Dd), ex: best.ex, ey: best.ey, fits: false };
}

function hull2(P) {
  const pts = P.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const p of pts) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop();
    up.push(p);
  }
  lo.pop(); up.pop();
  return lo.concat(up);
}

// =====================================================================================================================
// Scores (lower is better). Every term is scaled by the part's own size so the weights work for a 10 mm charm
// and a 200 mm vase alike: areas by Aref (a sixth of the surface ≈ one face of a same-sized cube), heights by the
// bounding-box diagonal, support volume by the part's own volume.
// =====================================================================================================================

function scoreOf(m, G, cfg) {
  const { Aref, D } = G;
  const vol = Math.max(G.vol, Aref * 0.5);
  const hN = m.H / D;
  let s;
  if (cfg.tech === "fdm") {
    const baseRef = Math.min(0.8 * Aref, 600);
    const tall = Math.min(1, m.H / 15);                       // flat parts cannot tip over
    s = 1.0 * (m.supAW / Aref)                                // support marks on the surface, worse when flatter
      + 2.0 * (m.supV / vol)                                  // support plastic and time
      + 1.5 * (1 - Math.min(1, m.baseArea / baseRef))         // a good first layer is what makes a print stick
      + 0.8 * hN                                              // print time, wobble
      + 2.0 * clamp01((20 - m.tip) / 20) * tall               // tall parts with a narrow stance wobble or snap off
      + 0.1 * Math.min(m.islands, 20);                        // tips hanging in the air
  } else {
    let band = 0;
    if (G.tiltKind === "face") band = m.tilt < 20 ? (20 - m.tilt) / 20 : m.tilt > 50 ? (m.tilt - 50) / 40 : 0;
    s = 1.5 * (m.maxSection / Aref)                           // peel force each lift ∝ layer area
      + 1.0 * (m.flatArea / Aref)                             // whole flat faces cured in one layer: suction, terraces
      + 0.8 * (m.supAW / Aref)                                // number of support tips
      + 0.1 * (m.supV / vol)
      + 1.2 * hN                                              // resin print time is set by height alone
      + 0.1 * Math.min(m.islands, 30)                         // each mid-air start needs its own tip
      + 0.5 * band                                            // the 20–50° tilt that resin printers like
      + 0.4 * Math.min(1, m.cosmeticSup / Aref);              // keep the big front face free of support marks
  }
  s += 1e-3 * (1 - m.drawnDot) / 2;                           // ties: stay closest to how it was drawn
  if (!m.fits) s += 1000;
  return s;
}

// =====================================================================================================================
// Placing, choosing, describing
// =====================================================================================================================

function placeOnBed(G, f, cfg) {
  const u = f.u;
  const [e1, e2] = basis(u);
  const phi = -f.m.fp.theta + (f.m.fp.swap ? Math.PI / 2 : 0);
  const c = Math.cos(phi), s = Math.sin(phi);
  const r0 = [c * e1[0] - s * e2[0], c * e1[1] - s * e2[1], c * e1[2] - s * e2[2]];
  const r1 = [s * e1[0] + c * e2[0], s * e1[1] + c * e2[1], s * e1[2] + c * e2[2]];
  const r2 = u;
  const V = G.verts;
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < V.length; i += 3) {
    const x = V[i], y = V[i + 1], z = V[i + 2];
    const q = [r0[0] * x + r0[1] * y + r0[2] * z, r1[0] * x + r1[1] * y + r1[2] * z, r2[0] * x + r2[1] * y + r2[2] * z];
    for (let k = 0; k < 3; k++) { if (q[k] < mn[k]) mn[k] = q[k]; if (q[k] > mx[k]) mx[k] = q[k]; }
  }
  const t = [-(mn[0] + mx[0]) / 2, -(mn[1] + mx[1]) / 2, -mn[2]];
  // column-major; x,y centred on the origin (three-slicer seats plate-local coordinates on its bed itself)
  const M = new Float32Array(16);
  M[0] = r0[0]; M[4] = r0[1]; M[8] = r0[2]; M[12] = t[0];
  M[1] = r1[0]; M[5] = r1[1]; M[9] = r1[2]; M[13] = t[1];
  M[2] = r2[0]; M[6] = r2[1]; M[10] = r2[2]; M[14] = t[2];
  M[15] = 1;
  const size = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
  const eps = 1e-3;
  const fits = size[0] <= cfg.bed.w + eps && size[1] <= cfg.bed.d + eps && size[2] + cfg.lift <= cfg.bed.h + eps;
  if (fits !== f.m.fits) { f.m.fits = fits; f.score = scoreOf(f.m, G, cfg); }
  f.fits = fits;
  f.matrix = M;
  f.size = size;
}

/** Two orientations that would print about the same (e.g. a rod rolled onto another facet) count as one. */
function equivalent(a, b, G, cfg) {
  if (a.fits !== b.fits) return false;
  const A = a.m, B = b.m, S = G.S;
  const rel = (x, y, f, abs) => Math.abs(x - y) / (f * Math.max(x, y) + abs);
  let d = Math.max(
    Math.abs(A.H - B.H) / (0.03 * G.D + 0.5),
    rel(A.baseArea, B.baseArea, 0.15, 0.01 * S),
    rel(A.supA, B.supA, 0.35, 0.01 * S),
    rel(A.maxSection, B.maxSection, 0.2, 0.01 * S));
  if (cfg.tech === "sla") d = Math.max(d, Math.abs(A.tilt - B.tilt) / 12);
  return d < 1;
}

function describe(picks, G, cfg) {
  const minH = Math.min(...picks.map((p) => p.m.H));
  const used = new Map();
  return picks.map((p) => {
    const m = p.m;
    const base = labelOf(p, G, cfg);
    const k = (used.get(base) || 0) + 1;
    used.set(base, k);
    const label = k === 1 ? base : k === 2 ? `${base} (another way)` : `${base} (way ${k})`;
    const reasons = cfg.tech === "fdm" ? fdmReasons(p, G, cfg, minH, picks.length) : slaReasons(p, G, cfg, minH, picks.length);
    return {
      matrix: p.matrix,
      score: Math.round(p.score * 1e4) / 1e4,
      fits: p.fits,
      label,
      reasons,
      metrics: {
        supportArea: r1(m.supA), supportVolume: r1(m.supV), height: r2(m.H), baseArea: r1(m.baseArea),
        maxSectionArea: r1(m.maxSection), flatLayerArea: r1(m.flatArea), islands: m.islands, tiltDeg: r1(m.tilt),
        tipAngleDeg: cfg.tech === "fdm" ? r1(m.tip) : null, size: p.size.map(r2), up: p.u.map((v) => Math.round(v * 1e5) / 1e5),
      },
    };
  });
}

function labelOf(p, G, cfg) {
  const m = p.m, ext = p.size, u = p.u;
  const longest = Math.max(...ext), shortest = Math.min(...ext), elongated = longest > 1.5 * shortest;
  const aspect = () => m.H >= 0.9 * longest && elongated ? "Standing up"
    : m.H <= 1.1 * shortest && elongated ? "Lying down" : "On its side";
  const tilted = (deg) => `Tilted ${Math.max(5, Math.round(deg / 5) * 5)}°`;
  const top = G.clusters[0] ? G.clusters[0].area : 0;
  const onLargest = top >= 0.05 * G.S && G.clusters.some((c) => c.area >= 0.98 * top && dot3(c.n, u) < -0.999);
  if (cfg.tech === "fdm" && m.baseArea >= Math.max(0.01 * G.S, 10)) {      // sits on a real flat face
    if (m.drawnDot < -0.985) return "Upside down";
    if (onLargest) return "Flat on its largest face";
    if (m.drawnDot > 0.985) return "As it was drawn";
    return aspect();
  }
  if (G.tiltKind === "face") {
    const onAFace = G.clusters.some((c) => c.area >= 0.005 * G.S && Math.abs(dot3(c.n, u)) > Math.cos(5 * DEG));
    if (m.tilt > 5 && !onAFace) return tilted(m.tilt);
    return cfg.tech === "sla" && G.clusters.some((c) => c.area >= 0.98 * top && Math.abs(dot3(c.n, u)) > 0.996) ? "Flat on the plate" : aspect();
  }
  if (G.tiltKind === "axis") {
    const el = Math.asin(Math.min(1, Math.abs(dot3(G.axisRef.a, u)))) / DEG;   // how far the axis rises from the bed
    const rise = G.axisRef.long ? el : 90 - el;                              // 0 = lying flat
    if (rise < 10) return G.axisRef.long ? "Lying down" : "Flat on the plate";
    if (rise > 80) return G.axisRef.long ? "Standing up" : "On its edge";
    return tilted(Math.min(rise, 90 - rise));
  }
  return m.drawnDot > 0.985 ? "As it was drawn" : "Any way up";
}

function fdmReasons(p, G, cfg, minH, n) {
  const m = p.m, out = [];
  if (!p.fits) out.push("Too big for this printer when turned this way");
  if (p.fits && cfg.partLen > Math.max(cfg.bed.w, cfg.bed.d) + 0.5)
    out.push("Too long to lie flat on this bed, so it is turned to fit — or split it into two parts");

  const supRel = m.supV / Math.max(G.vol, G.Aref * 0.5);
  if (m.supA < Math.max(5, 0.005 * G.S)) out.push("Needs no supports — nothing hangs in the air");
  else if (supRel < 0.15) out.push("Needs only a little support");
  else if (supRel < 0.6) out.push("Needs some supports under the parts that stick out");
  else out.push("Needs lots of supports — more plastic and more clean-up");
  if (m.drawnDot < -0.985 && m.supA < 0.02 * G.S && G.drawnSupA > 0.05 * G.S) out.push("The wide part rests on the bed, so nothing hangs over empty air");
  const baseRef = Math.min(0.8 * G.Aref, 600);
  if (m.baseArea >= baseRef) out.push("Lies flat on a big face — the first layer sticks well");
  else if (m.baseArea < 0.25 * baseRef) out.push("Only a little of it touches the bed — a brim helps it stick");
  if (m.H > 15 && m.tip < 10) out.push("Tall and thin this way — it may wobble while printing");
  else if (m.H > 15 && m.tip > 30 && out.length < 3) out.push("Steady — its weight sits over its base");
  const ext = p.size, inPlane = Math.max(ext[0], ext[1]);
  if (inPlane > 2.5 * m.H && out.length < 4) out.push("Layers run along its length, which makes it strong");
  else if (m.H > 2.5 * inPlane && out.length < 4) out.push("Layers stack up its length — it is weaker if bent there");
  if (n > 1 && m.H <= minH + 1e-6 && out.length < 4) out.push("Shortest print — fewer layers, so faster");
  return out.slice(0, 4);
}

function slaReasons(p, G, cfg, minH, n) {
  const m = p.m, out = [];
  if (!p.fits) out.push("Too big for this printer when turned this way");
  if (p.fits && cfg.partLen > Math.max(cfg.bed.w, cfg.bed.d) + 0.5)
    out.push("Too long to lie flat on this bed, so it is turned to fit — or split it into two parts");

  if (m.flatArea > 0.25 * G.Aref) out.push("A big flat face is made in a single layer — it can stick to the screen like a suction cup");
  else if (G.tiltKind === "face" && m.tilt > 5) out.push("Tilted, so no layer is one big flat sheet — each one peels off the screen gently");
  if (m.maxSection < 0.35 * G.Aref) out.push("Small layers all the way up — less pull on every lift");
  else if (m.maxSection > Math.max(2000, 1.2 * G.Aref)) out.push("Some layers are very big — they pull hard on each lift");
  if (m.islands <= 1) out.push("Grows from one starting point — no bits begin in mid-air");
  else if (m.islands <= 5) out.push(`${m.islands} spots begin in mid-air — each gets a support tip`);
  else out.push("Many spots begin in mid-air — it needs lots of support tips");
  if (G.cosmetic && m.cosmeticSup < 0.02 * G.cosmetic.area && out.length < 4) out.push("The big flat face stays free of support marks");
  if (n > 1 && m.H <= minH + 1e-6 && out.length < 4) out.push("Shortest print — resin print time depends on height");
  return out.slice(0, 4);
}

// =====================================================================================================================
// Small vector helpers
// =====================================================================================================================

function pickSpread(list, k, minAng) {
  const out = [];
  for (const c of list) {
    if (out.length >= k) break;
    if (out.every((o) => angle(o.u, c.u) >= minAng)) out.push(c);
  }
  return out;
}
function fibonacci(N) {
  const out = [], ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < N; i++) {
    const z = 1 - (2 * i + 1) / N, r = Math.sqrt(Math.max(0, 1 - z * z)), a = i * ga;
    out.push([r * Math.cos(a), r * Math.sin(a), z]);
  }
  return out;
}
/** Right-handed orthonormal (e1, e2) with e1 × e2 = u. */
function basis(u) { return basisFrom(u, null); }
function basisFrom(u, ref) {
  let a = ref && Math.abs(dot3(ref, u)) < 0.95 ? ref : Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const d = dot3(a, u);
  const e1 = norm3([a[0] - d * u[0], a[1] - d * u[1], a[2] - d * u[2]]);
  const e2 = [u[1] * e1[2] - u[2] * e1[1], u[2] * e1[0] - u[0] * e1[2], u[0] * e1[1] - u[1] * e1[0]];
  return [e1, e2];
}
function norm3(v) { const l = Math.hypot(v[0], v[1], v[2]); return l > 1e-12 ? [v[0] / l, v[1] / l, v[2] / l] : null; }
function neg3(v) { return [-v[0], -v[1], -v[2]]; }
function dot3(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function angle(a, b) { return Math.acos(Math.max(-1, Math.min(1, dot3(a, b)))); }
function clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function r1(x) { return Math.round(x * 10) / 10; }
function r2(x) { return Math.round(x * 100) / 100; }
