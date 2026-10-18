// RS Print — "Make it lighter": shape (topology) optimisation of a part on its own voxels.
// Plain ES module, no DOM: runs in a Web Worker and in Node. Units: mm, N, MPa. Soups: 9 floats / triangle.
//
// How it works
//   1. The part is voxelised exactly like the strength check (fea.js: cubes of side h with partial fill, 8-node hexes
//      with incompatible modes, the same holds and loads). Every voxel of the part is a design variable x (0…1).
//   2. Frozen voxels: those within ~1.5 h of a held face or a pushed face always stay solid, so screw faces and load
//      faces survive.
//   3. SIMP: a voxel's stiffness is fill · (Emin + (1 − Emin) x̄³) — half-full material is a poor deal, which pushes
//      every voxel towards empty or full. Goal: the stiffest part (least compliance fᵀu, i.e. least bending under the
//      loads) that keeps `keepFraction` of the volume.
//   4. Density filter (radius max(1.5 h, minThickness / 2)): x̃ is a weighted average of x over a small ball, so no
//      member can be thinner than about the filter's diameter and no chequerboards appear. In the last third a
//      Heaviside projection x̄ = H_β(x̃) with β = 2 → 4 → 8 sharpens the grey edges into solid / empty.
//   5. Optimality criteria: x ← x · √(−∂c/∂x / (λ ∂V/∂x)), limited to ±0.2 per step, λ found by bisection so the
//      volume comes out exactly on target. Sensitivities go back through the projection and the filter.
//   6. Every step solves K(x̄) u = f with fea.js's multigrid-preconditioned CG on an assembled level 0, warm-started
//      from the previous u, with a looser tolerance in the early steps (they only need the trend).
//   7. The result is made ONE piece: material not joined to the holds is dropped; a hold or load cut off from the
//      rest gets the strongest path back (the widest bottleneck through the density field), thickened to minThickness.
//   8. Surface: manifold-3d's level set of x̄ = 0.5 (smoothed with Taubin passes), intersected with the original part
//      so its outer faces, the held faces and the pushed faces come out exactly as they were. Then the result is
//      checked with solveStrength using the same holds and loads, remapped onto the new mesh.

import { MATERIALS, buildVoxels, setupProblem, buildLevels, pcgSolve, buildAssembled, assembleLevel0, solveStrength, triList } from "./fea.js";
import { bounds, volume } from "./mesh.js";
import { closestPointOnTriangle } from "./sdf.js";
import { loadManifold, soupToManifold, manifoldToSoup } from "./hollow.js";

const P_SIMP = 3, EMIN = 1e-9, MOVE = 0.2, ETA = 0.5, VOID = 1e-3;
const REBUILD = 3;            // rebuild the coarse levels every 3rd step (in between, the last ones precondition fine)
const SMOOTH = 1;            // Jacobi sweeps per V-cycle side: with the energy stop, one sweep is the least work
const CHECK_ENERGY_TOL = 1e-8;   // solveStrength's stop for the checks: same numbers as 1e-6 residual, ~3× sooner
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

// ---------------------------------------------------------------------------------------------- triangle proximity

/** Spatial hash of some triangles of a soup: candidates(x, y, z) → triangle ids that may lie within `radius`. */
function triHash(pos, tris, radius) {
  const nt = (pos.length / 9) | 0, list = triList(tris).filter((t) => t >= 0 && t < nt);
  if (!list.length) return null;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const t of list) for (let v = 0; v < 3; v++) for (let k = 0; k < 3; k++) {
    const c = pos[t * 9 + v * 3 + k];
    if (c < lo[k]) lo[k] = c; if (c > hi[k]) hi[k] = c;
  }
  for (let k = 0; k < 3; k++) { lo[k] -= radius; hi[k] += radius; }
  let cell = Math.max(radius, 1e-3, Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 400);
  const span = (t, k, c) => [Math.floor((Math.min(pos[t * 9 + k], pos[t * 9 + 3 + k], pos[t * 9 + 6 + k]) - radius - lo[k]) / c),
    Math.floor((Math.max(pos[t * 9 + k], pos[t * 9 + 3 + k], pos[t * 9 + 6 + k]) + radius - lo[k]) / c)];
  for (;;) {           // keep the table small
    let entries = 0;
    for (const t of list) { let p = 1; for (let k = 0; k < 3; k++) { const [a, b] = span(t, k, cell); p *= b - a + 1; } entries += p; }
    if (entries < 3e6) break;
    cell *= 1.6;
  }
  const n = [0, 1, 2].map((k) => Math.floor((hi[k] - lo[k]) / cell) + 1);
  const map = new Map();
  for (const t of list) {
    const [i0, i1] = span(t, 0, cell), [j0, j1] = span(t, 1, cell), [k0, k1] = span(t, 2, cell);
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const key = i + n[0] * (j + n[1] * k);
      const b = map.get(key);
      if (b) b.push(t); else map.set(key, [t]);
    }
  }
  const empty = [];
  const candidates = (x, y, z) => {
    if (x < lo[0] || y < lo[1] || z < lo[2] || x > hi[0] || y > hi[1] || z > hi[2]) return empty;
    const i = Math.floor((x - lo[0]) / cell), j = Math.floor((y - lo[1]) / cell), k = Math.floor((z - lo[2]) / cell);
    return map.get(i + n[0] * (j + n[1] * k)) || empty;
  };
  const q = [0, 0, 0];
  /** squared distance to the nearest of the triangles (Infinity if none is within the radius' cell) */
  const dist2 = (x, y, z) => {
    let best = Infinity;
    for (const t of candidates(x, y, z)) {
      closestPointOnTriangle(x, y, z, pos, t * 9, q);
      const d = (q[0] - x) ** 2 + (q[1] - y) ** 2 + (q[2] - z) ** 2;
      if (d < best) best = d;
    }
    return best;
  };
  return { candidates, dist2, list };
}

function triNormal(pos, t, out) {
  const p = t * 9;
  const ux = pos[p + 3] - pos[p], uy = pos[p + 4] - pos[p + 1], uz = pos[p + 5] - pos[p + 2];
  const vx = pos[p + 6] - pos[p], vy = pos[p + 7] - pos[p + 1], vz = pos[p + 8] - pos[p + 2];
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.hypot(nx, ny, nz);
  if (!(l > 0)) return 0;
  out[0] = nx / l; out[1] = ny / l; out[2] = nz / l;
  return l / 2;
}

/**
 * Carry picked face regions over to a new mesh: each region (a list of triangle ids of oldPositions) becomes the
 * triangles of newPositions whose centre lies within `tolerance` mm of the region and whose normal agrees with the
 * nearby old triangle's (dot > minDot). picks: [[tri…]…] → [[tri…]…] (same order; a region can come back empty).
 */
export function remapPicks(oldPositions, picks, newPositions, { tolerance = 1, minDot = 0.8 } = {}) {
  const nt = (newPositions.length / 9) | 0, n = [0, 0, 0], m = [0, 0, 0], q = [0, 0, 0], r2 = tolerance * tolerance;
  return (picks || []).map((region) => {
    const H = triHash(oldPositions, region, tolerance);
    if (!H) return [];
    const out = [];
    for (let t = 0; t < nt; t++) {
      const p = t * 9;
      const cx = (newPositions[p] + newPositions[p + 3] + newPositions[p + 6]) / 3;
      const cy = (newPositions[p + 1] + newPositions[p + 4] + newPositions[p + 7]) / 3;
      const cz = (newPositions[p + 2] + newPositions[p + 5] + newPositions[p + 8]) / 3;
      const cand = H.candidates(cx, cy, cz);
      if (!cand.length || !triNormal(newPositions, t, n)) continue;
      for (const o of cand) {
        if (!triNormal(oldPositions, o, m) || n[0] * m[0] + n[1] * m[1] + n[2] * m[2] <= minDot) continue;
        closestPointOnTriangle(cx, cy, cz, oldPositions, o * 9, q);
        if ((q[0] - cx) ** 2 + (q[1] - cy) ** 2 + (q[2] - cz) ** 2 <= r2) { out.push(t); break; }
      }
    }
    return out;
  });
}

// ---------------------------------------------------------------------------------------------- surfaces from a grid

/**
 * Naive surface nets of a scalar grid (values at voxel centres origin + (i + ½) h; inside = value > level).
 * Returns { verts: Float64Array, tris: Uint32Array } (outward, CCW). The grid's outer layer must be outside.
 */
function surfaceNets(V, nx, ny, nz, origin, h, level) {
  const cx = nx - 1, cy = ny - 1, cz = nz - 1, sxy = nx * ny;
  const vid = new Int32Array(Math.max(0, cx * cy * cz)).fill(-1);
  const verts = [], tris = [];
  const val = new Float64Array(8);
  for (let k = 0; k < cz; k++) for (let j = 0; j < cy; j++) for (let i = 0; i < cx; i++) {
    let mask = 0;
    for (let a = 0; a < 8; a++) {
      const v = V[(i + (a & 1)) + nx * ((j + ((a >> 1) & 1)) + ny * (k + (a >> 2)))];
      val[a] = v; if (v > level) mask |= 1 << a;
    }
    if (mask === 0 || mask === 255) continue;
    let sx = 0, sy = 0, sz = 0, cnt = 0;
    for (let a = 0; a < 8; a++) for (let bit = 1; bit < 8; bit <<= 1) {
      if (a & bit) continue;
      const b = a | bit, ia = (mask >> a) & 1, ib = (mask >> b) & 1;
      if (ia === ib) continue;
      const t = (level - val[a]) / (val[b] - val[a]);
      const ax = a & 1, ay = (a >> 1) & 1, az = a >> 2;
      sx += ax + (bit === 1 ? t : 0); sy += ay + (bit === 2 ? t : 0); sz += az + (bit === 4 ? t : 0); cnt++;
    }
    vid[i + cx * (j + cy * k)] = verts.length / 3;
    verts.push(origin[0] + (i + 0.5 + sx / cnt) * h, origin[1] + (j + 0.5 + sy / cnt) * h, origin[2] + (k + 0.5 + sz / cnt) * h);
  }
  const C = (i, j, k) => vid[i + cx * (j + cy * k)];
  const quad = (a, b, c, d, flip) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) tris.push(a, d, c, a, c, b); else tris.push(a, b, c, a, c, d);
  };
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const p = i + nx * (j + ny * k), s0 = V[p] > level, s1 = V[p + 1] > level;
    if (s0 !== s1) quad(C(i, j - 1, k - 1), C(i, j, k - 1), C(i, j, k), C(i, j - 1, k), !s0);
  }
  for (let k = 1; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const p = i + nx * (j + ny * k), s0 = V[p] > level, s1 = V[p + nx] > level;
    if (s0 !== s1) quad(C(i - 1, j, k - 1), C(i - 1, j, k), C(i, j, k), C(i, j, k - 1), !s0);
  }
  for (let k = 0; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const p = i + nx * (j + ny * k), s0 = V[p] > level, s1 = V[p + sxy] > level;
    if (s0 !== s1) quad(C(i - 1, j - 1, k), C(i, j - 1, k), C(i, j, k), C(i - 1, j, k), !s0);
  }
  return { verts: Float64Array.from(verts), tris: Uint32Array.from(tris) };
}

function indexedToSoup(verts, tris) {
  const out = new Float32Array(tris.length * 3);
  for (let i = 0; i < tris.length; i++) { const o = tris[i] * 3; out[i * 3] = verts[o]; out[i * 3 + 1] = verts[o + 1]; out[i * 3 + 2] = verts[o + 2]; }
  return out;
}

/** Taubin λ|μ smoothing (no shrinking) of an indexed mesh, in place. */
function taubin(verts, tris, passes = 4, lambda = 0.5, mu = -0.53) {
  const nv = verts.length / 3, deg = new Int32Array(nv + 1);
  const edges = [];
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = tris[t + e], b = tris[t + (e + 1) % 3];
    edges.push(a, b); deg[a + 1]++; deg[b + 1]++;
  }
  for (let i = 0; i < nv; i++) deg[i + 1] += deg[i];
  const nbr = new Int32Array(deg[nv]), fill = deg.slice(0, nv);
  for (let e = 0; e < edges.length; e += 2) { nbr[fill[edges[e]]++] = edges[e + 1]; nbr[fill[edges[e + 1]]++] = edges[e]; }
  const tmp = new Float64Array(verts.length);
  for (let p = 0; p < 2 * passes; p++) {
    const f = p % 2 === 0 ? lambda : mu;
    for (let v = 0; v < nv; v++) {
      const s = deg[v], e = deg[v + 1];
      if (e === s) { tmp[v * 3] = verts[v * 3]; tmp[v * 3 + 1] = verts[v * 3 + 1]; tmp[v * 3 + 2] = verts[v * 3 + 2]; continue; }
      let ax = 0, ay = 0, az = 0;
      for (let k = s; k < e; k++) { const o = nbr[k] * 3; ax += verts[o]; ay += verts[o + 1]; az += verts[o + 2]; }
      const inv = 1 / (e - s);
      for (let c = 0; c < 3; c++) { const x = verts[v * 3 + c]; tmp[v * 3 + c] = x + f * ((c === 0 ? ax : c === 1 ? ay : az) * inv - x); }
    }
    verts.set(tmp);
  }
}

// ---------------------------------------------------------------------------------------------- set-up

function clampFraction(k) { return Math.min(0.9, Math.max(0.15, Number.isFinite(k) ? k : 0.4)); }

/** Voxelise, build the problem (fea.js), frozen voxels, the density filter, the assembled operator. */
function prepare(positions, opts) {
  const T0 = now();
  const material = opts.material || MATERIALS[0];
  const fixed = opts.fixed || [], loads = opts.loads || [];
  const warnings = [], stats = {};
  const target = opts.voxelTarget > 0 ? opts.voxelTarget : 30000;
  const bb = bounds(positions), bboxVol = bb.size[0] * bb.size[1] * bb.size[2];
  let V = Math.abs(volume(positions));
  if (!(V > 0) || V > bboxVol * 1.01) V = bboxVol * 0.3;
  let h = opts.voxel > 0 ? opts.voxel : Math.cbrt(V / target);
  let vox = buildVoxels(positions, h);
  if (!(opts.voxel > 0) && vox.count > 0 && Math.abs(vox.count / target - 1) > 0.12) {
    h *= Math.cbrt(vox.count / target);
    vox = buildVoxels(positions, h);
  }
  if (vox.badRays > 0) warnings.push("The model has small gaps in its surface; they were patched over.");
  const { g, frac } = vox;
  const P = setupProblem(positions, g, frac, h, { fixed, loads, gravity: false, material }, warnings, stats);
  if (P.empty) return { empty: true, words: P.words, warnings: P.warnings, h, g };
  const { ne, cell0, conn, nn, w: fill, fixedDof, nx, ny, nz } = P, sxy = nx * ny;

  // frozen voxels: near a held face or a pushed face (centre within 1.5 h), or carrying a support / load node
  const rF = 1.5 * h, rF2 = rF * rF;
  const centre = (c, out) => { out[0] = g.origin[0] + (c % nx + 0.5) * h; out[1] = g.origin[1] + (((c / nx) | 0) % ny + 0.5) * h; out[2] = g.origin[2] + (((c / sxy) | 0) + 0.5) * h; return out; };
  const regionOf = new Int16Array(ne).fill(-1);     // -1 design; ≥ 0: index into regions (holds first, then loads)
  const regions = [];
  const c3 = [0, 0, 0];
  const mark = (tris, kind, nodeSet) => {
    const H = triHash(positions, tris, rF), id = regions.length, elems = [];
    regions.push({ kind, elems });
    for (let q = 0; q < ne; q++) {
      let hit = false;
      if (nodeSet) for (let a = 0; a < 8 && !hit; a++) if (nodeSet(conn[q * 8 + a])) hit = true;
      if (!hit && H) { centre(cell0[q], c3); if (H.dist2(c3[0], c3[1], c3[2]) <= rF2) hit = true; }
      if (hit) { elems.push(q); if (regionOf[q] < 0) regionOf[q] = id; }
    }
  };
  for (const s of fixed) mark(s, "hold", null);
  const fixedNode = (m) => fixedDof[m * 3] === 1;
  if (regions.length === 0 || regions.every((r) => !r.elems.length)) mark([], "hold", fixedNode);
  loads.forEach((ld, i) => {
    const nodes = P.loadNodes[i];
    const set = nodes ? new Set(nodes) : null;
    mark(ld.triangles, "load", set ? (m) => set.has(m) : null);
  });
  const frozen = new Uint8Array(ne);
  for (let q = 0; q < ne; q++) if (regionOf[q] >= 0) frozen[q] = 1;
  // any element touching a held node stays solid too (a hold on a void voxel would be meaningless)
  for (let q = 0; q < ne; q++) for (let a = 0; a < 8; a++) if (fixedDof[conn[q * 8 + a] * 3]) { frozen[q] = 1; break; }

  // density filter (linear hat, radius R)
  const minThickness = opts.minThickness > 0 ? opts.minThickness : 2;
  const R = Math.max(1.5 * h, minThickness / 2), rv = R / h, ri = Math.ceil(rv);
  const offs = [];
  for (let dz = -ri; dz <= ri; dz++) for (let dy = -ri; dy <= ri; dy++) for (let dx = -ri; dx <= ri; dx++) {
    const wgt = rv - Math.hypot(dx, dy, dz);
    if (wgt > 0) offs.push([dx, dy, dz, wgt]);
  }
  const elemAt = new Int32Array(g.n).fill(-1);
  for (let q = 0; q < ne; q++) elemAt[cell0[q]] = q;
  const fStart = new Int32Array(ne + 1), fIdx = [], fW = [];
  const Hs = new Float64Array(ne);
  for (let q = 0; q < ne; q++) {
    const c = cell0[q], i = c % nx, j = ((c / nx) | 0) % ny, k = (c / sxy) | 0;
    for (const [dx, dy, dz, wgt] of offs) {
      const ii = i + dx, jj = j + dy, kk = k + dz;
      if (ii < 0 || jj < 0 || kk < 0 || ii >= nx || jj >= ny || kk >= nz) continue;
      const e = elemAt[ii + nx * (jj + ny * kk)];
      if (e < 0) continue;
      fIdx.push(e); fW.push(wgt); Hs[q] += wgt;
    }
    fStart[q + 1] = fIdx.length;
  }
  // face neighbours (for pieces / paths)
  const nb6 = new Int32Array(ne * 6).fill(-1);
  for (let q = 0; q < ne; q++) {
    const c = cell0[q], i = c % nx, j = ((c / nx) | 0) % ny, k = (c / sxy) | 0;
    if (i > 0) nb6[q * 6] = elemAt[c - 1]; if (i < nx - 1) nb6[q * 6 + 1] = elemAt[c + 1];
    if (j > 0) nb6[q * 6 + 2] = elemAt[c - nx]; if (j < ny - 1) nb6[q * 6 + 3] = elemAt[c + nx];
    if (k > 0) nb6[q * 6 + 4] = elemAt[c - sxy]; if (k < nz - 1) nb6[q * 6 + 5] = elemAt[c + sxy];
  }
  const L0 = { cx: nx, cy: ny, cz: nz, ne, cell: cell0, conn, nn, nodeGrid: P.nodeGrid, K: P.el.K, w: new Float64Array(ne), fixed: fixedDof,
    skip: new Uint8Array(ne) };     // voxels left out of the operator (empty ones, see runSIMP)
  buildAssembled(L0, P.NX, P.NY);
  let Vall = 0, Vfrozen = 0;
  for (let q = 0; q < ne; q++) { Vall += fill[q]; if (frozen[q]) Vfrozen += fill[q]; }
  stats.msPrepare = now() - T0;
  return { positions, material, fixed, loads, warnings, stats, h, g, frac, P, ne, fill, frozen, regions, regionOf,
    filter: { start: fStart, idx: Int32Array.from(fIdx), w: Float64Array.from(fW), Hs, R }, nb6, elemAt, L0, Vall, Vfrozen,
    minThickness, originalVolume: Math.abs(volume(positions)) };
}

// ---------------------------------------------------------------------------------------------- the optimisation

function applyFilter(F, x, out) {
  const { start, idx, w, Hs } = F;
  for (let q = 0, n = Hs.length; q < n; q++) {
    let s = 0;
    for (let k = start[q]; k < start[q + 1]; k++) s += w[k] * x[idx[k]];
    out[q] = s / Hs[q];
  }
}
function applyFilterT(F, d, out) {          // out = Hᵀ (d / Hs) — H is symmetric
  const { start, idx, w, Hs } = F;
  for (let q = 0, n = Hs.length; q < n; q++) {
    let s = 0;
    for (let k = start[q]; k < start[q + 1]; k++) { const j = idx[k]; s += w[k] * d[j] / Hs[j]; }
    out[q] = s;
  }
}
function projectInto(xT, beta, frozen, xP, dP) {
  if (!(beta > 0)) {
    for (let q = 0; q < xT.length; q++) { if (frozen[q]) { xP[q] = 1; if (dP) dP[q] = 0; } else { xP[q] = xT[q]; if (dP) dP[q] = 1; } }
    return;
  }
  const tb = Math.tanh(beta * ETA), den = tb + Math.tanh(beta * (1 - ETA));
  for (let q = 0; q < xT.length; q++) {
    if (frozen[q]) { xP[q] = 1; if (dP) dP[q] = 0; continue; }
    const th = Math.tanh(beta * (xT[q] - ETA));
    xP[q] = (tb + th) / den;
    if (dP) dP[q] = (beta * (1 - th * th)) / den;
  }
}

/** Quick preview surface of the current design (surface nets of x̄ on the voxel grid, no smoothing). */
function previewSurface(S, xP) {
  const { g, P, ne } = S, V = new Float32Array(g.n);
  for (let q = 0; q < ne; q++) V[P.cell0[q]] = xP[q];
  const { verts, tris } = surfaceNets(V, g.nx, g.ny, g.nz, g.origin, g.v, 0.5);
  return indexedToSoup(verts, tris);
}

function runSIMP(S, keepFraction, opts, report, wantPreview) {
  const { ne, fill, frozen, filter, L0, P } = S, el = P.el, K = el.K;
  const maxIter = Math.max(5, Math.round(opts.maxIter > 0 ? opts.maxIter : 60));
  const material = S.material, E = material.E, h = S.h;
  const warnings = [];
  let Vt = keepFraction * S.Vall;
  const Vdesign = S.Vall - S.Vfrozen;
  if (S.Vfrozen >= Vt - 0.02 * S.Vall) {
    warnings.push(`The held and pushed areas alone are ${Math.round((100 * S.Vfrozen) / S.Vall)} % of the part, so it can't get as light as you asked.`);
    Vt = Math.min(S.Vall, S.Vfrozen + 0.05 * Vdesign);
  }
  const x0 = Math.min(1, Math.max(0.01, (Vt - S.Vfrozen) / Math.max(1e-12, Vdesign)));
  const x = new Float64Array(ne), xT = new Float64Array(ne), xP = new Float64Array(ne), dP = new Float64Array(ne);
  for (let q = 0; q < ne; q++) x[q] = frozen[q] ? 1 : x0;
  const ndof = P.ndof, b = new Float64Array(ndof), u = new Float64Array(ndof), f = P.f;
  const scale = 1 / (E * h);
  for (let i = 0; i < ndof; i++) b[i] = f[i] * scale;
  const ce = new Float64Array(ne), dc = new Float64Array(ne), dv = new Float64Array(ne), tmp = new Float64Array(ne), xn = new Float64Array(ne);
  const ue = new Float64Array(24), conn = P.conn;
  const fixedBase = P.fixedDof.slice();
  // projection starts at 2/3 of maxIter, or earlier once the plain filtered design has settled (< 0.5 % in 5 steps)
  const history = [], stageLen = Math.max(1, Math.ceil((maxIter - Math.floor((2 * maxIter) / 3)) / 3));
  let stageStart = Math.floor((2 * maxIter) / 3);
  const minStart = Math.max(10, Math.floor(maxIter / 3));
  const betaAt = (it) => (it < stageStart ? 0 : [2, 4, 8][Math.min(2, Math.floor((it - stageStart) / stageLen))]);
  let mg = null, omegas = null, cgIters = 0, lastChange = 1, iter = 0, msSolve = 0, msPreview = 0;
  // Empty voxels (x̄ < VOID) are left out of the solve, and a node with only empty voxels around it is held at zero:
  // its motion costs nothing and doesn't matter, and keeping it slows the solver (a soft cloud hanging off the part).
  // (Their sensitivity, ∝ x̄², is nil either way.)
  const skip = L0.skip;
  const dropVoid = (xv) => { for (let q = 0; q < ne; q++) skip[q] = xv[q] < VOID && !frozen[q] ? 1 : 0; };
  const physical = (xv, beta, withD) => { applyFilter(filter, xv, xT); projectInto(xT, beta, frozen, xP, withD ? dP : null); };
  const volOf = () => { let v = 0; for (let q = 0; q < ne; q++) v += fill[q] * xP[q]; return v; };

  for (iter = 0; iter < Math.min(maxIter, stageStart + 3 * stageLen); iter++) {
    const beta = betaAt(iter);
    physical(x, beta, true);
    // stiffness, operator, multigrid
    const T = now();
    const w = L0.w;
    for (let q = 0; q < ne; q++) w[q] = fill[q] * (EMIN + (1 - EMIN) * xP[q] ** P_SIMP);
    L0.fixed = fixedBase.slice();
    dropVoid(xP);
    assembleLevel0(L0);
    const reuse = mg && iter >= 5 && iter % REBUILD !== 0 && beta === betaAt(iter - 1) ? mg : null;
    mg = buildLevels(L0, el, { NX: P.NX, NY: P.NY, stencil: false, coarseFree: 300, omegas, smooth: SMOOTH, reuse });
    const { levels, top, omegas: om } = mg;
    omegas = om;
    if (opts._debug && iter % 10 === 0) { let nf = 0; for (let i = 0; i < L0.fixed.length; i++) nf += L0.fixed[i]; opts._debug({ fixedDofs: nf, of: L0.fixed.length, omegas: om }); }
    // stop CG on the energy (compliance) settling, loosely at first: the early steps only need the trend
    const energyTol = iter < 5 ? 1e-4 : iter < stageStart ? 1e-5 : 1e-6;
    const Tc = now();
    const sol = pcgSolve(levels, top, b, u, { energyTol, maxIter: 300 });
    cgIters += sol.it;
    msSolve += now() - T;
    if (opts._debug) opts._debug({ iter, beta, cg: sol.it, rel: sol.rel, msSetup: Tc - T, msCG: now() - Tc, levels: levels.length });
    // compliance and sensitivities
    let c = 0;
    for (let i = 0; i < ndof; i++) c += f[i] * u[i];
    history.push(c);
    if (beta === 0 && iter >= minStart && iter + 1 < stageStart && (history[iter - 5] - c) < 0.005 * c) stageStart = iter + 1;
    let dmax = 0;
    for (let q = 0; q < ne; q++) {
      for (let a = 0; a < 8; a++) { const bb = conn[q * 8 + a] * 3; ue[a * 3] = u[bb]; ue[a * 3 + 1] = u[bb + 1]; ue[a * 3 + 2] = u[bb + 2]; }
      let s = 0;
      if (!skip[q]) for (let i = 0; i < 24; i++) { let r = 0; const o = i * 24; for (let j = 0; j < 24; j++) r += K[o + j] * ue[j]; s += r * ue[i]; }
      ce[q] = s;
      tmp[q] = frozen[q] ? 0 : -fill[q] * P_SIMP * (1 - EMIN) * xP[q] ** (P_SIMP - 1) * s * dP[q];
    }
    applyFilterT(filter, tmp, dc);
    for (let q = 0; q < ne; q++) tmp[q] = frozen[q] ? 0 : fill[q] * dP[q];
    applyFilterT(filter, tmp, dv);
    for (let q = 0; q < ne; q++) if (!frozen[q] && -dc[q] > dmax) dmax = -dc[q];
    let vmax = 0;
    for (let q = 0; q < ne; q++) if (!frozen[q] && dv[q] > vmax) vmax = dv[q];
    dmax = dmax || 1; vmax = vmax || 1;
    // optimality criteria with bisection on λ (log scale), volume measured on the physical field
    let l1 = 1e-15, l2 = 1e15;
    const move = beta > 0 ? 0.1 : MOVE;
    for (let bis = 0; bis < 80 && l2 / l1 > 1 + 1e-5; bis++) {
      const lm = Math.sqrt(l1 * l2);
      for (let q = 0; q < ne; q++) {
        if (frozen[q]) { xn[q] = 1; continue; }
        const B = Math.max(1e-30, -dc[q] / dmax) / (lm * Math.max(1e-30, dv[q] / vmax));
        const xq = x[q], v = xq * Math.sqrt(B);
        xn[q] = Math.max(0, Math.max(xq - move, Math.min(1, Math.min(xq + move, v))));
      }
      physical(xn, beta, false);
      if (volOf() > Vt) l1 = lm; else l2 = lm;
    }
    let change = 0;
    for (let q = 0; q < ne; q++) { const d = Math.abs(xn[q] - x[q]); if (d > change) change = d; }
    x.set(xn);
    lastChange = change;
    // progress + preview every 5 steps
    let preview;
    if (wantPreview && (iter % 5 === 4 || iter === 0)) {
      const Tp = now();
      physical(x, beta, false);
      preview = { positions: previewSurface(S, xP), iteration: iter + 1, compliance: c };
      msPreview += now() - Tp;
    }
    report((iter + 1) / Math.min(maxIter, stageStart + 3 * stageLen), preview);
    if (iter >= stageStart + 2 * stageLen && change < 0.005) { iter++; break; }
  }
  // final physical field and its compliance (one more solve)
  const beta = betaAt(Math.max(0, iter - 1));
  physical(x, beta, false);
  const w = L0.w;
  for (let q = 0; q < ne; q++) w[q] = fill[q] * (EMIN + (1 - EMIN) * xP[q] ** P_SIMP);
  L0.fixed = fixedBase.slice();
  dropVoid(xP);
  assembleLevel0(L0);
  const { levels, top } = buildLevels(L0, el, { NX: P.NX, NY: P.NY, stencil: false, coarseFree: 300, omegas, smooth: SMOOTH });
  const sol = pcgSolve(levels, top, b, u, { energyTol: 1e-8, maxIter: 500 });
  cgIters += sol.it;
  let c = 0;
  for (let i = 0; i < ndof; i++) c += f[i] * u[i];
  history.push(c);
  let vol = 0, grey = 0;
  for (let q = 0; q < ne; q++) { vol += fill[q] * xP[q]; if (xP[q] > 0.1 && xP[q] < 0.9) grey += fill[q]; }
  // the surface is drawn from the filtered field x̃ (smooth; its ½ level is the same as x̄'s, since H_β(½) = ½)
  const field = Float64Array.from(xT);
  for (let q = 0; q < ne; q++) if (frozen[q]) field[q] = 1;
  return { xP: Float64Array.from(xP), field, compliance: c, history, iterations: iter, cgIterations: cgIters, change: lastChange,
    densityFraction: vol / S.Vall, targetFraction: Vt / S.Vall, greyFraction: grey / S.Vall, warnings, msSolve, msPreview, beta };
}

// ---------------------------------------------------------------------------------------------- one piece

/**
 * Solid = x̄ ≥ ½ or frozen. Every hold and load region must sit in ONE face-connected piece: the piece holding the
 * first load (or the biggest hold) is the main one; any region outside it is joined back along the path whose
 * weakest voxel is as dense as possible, thickened to the filter radius. Everything else is dropped.
 * Returns { keep: Uint8Array, repaired, dropped (fill volume), joined: boolean }.
 */
function makeOnePiece(S, xP, field) {
  const { ne, frozen, regions, nb6, fill, P, g } = S;
  const solid = new Uint8Array(ne);
  for (let q = 0; q < ne; q++) solid[q] = frozen[q] || xP[q] >= 0.5 ? 1 : 0;
  const label = new Int32Array(ne), queue = new Int32Array(ne);
  const pieces = () => {
    label.fill(-1);
    let n = 0;
    for (let s = 0; s < ne; s++) {
      if (!solid[s] || label[s] >= 0) continue;
      let qh = 0, qt = 0; queue[qt++] = s; label[s] = n;
      while (qh < qt) { const e = queue[qh++]; for (let d = 0; d < 6; d++) { const m = nb6[e * 6 + d]; if (m >= 0 && solid[m] && label[m] < 0) { label[m] = n; queue[qt++] = m; } } }
      n++;
    }
    return n;
  };
  pieces();
  const live = regions.filter((r) => r.elems.length);
  const firstLoad = live.find((r) => r.kind === "load") || live[0];
  if (!firstLoad) return { keep: solid, repaired: 0, dropped: 0, joined: false };
  let main = label[firstLoad.elems[0]];
  let repaired = 0;
  const inMain = (r) => r.elems.some((q) => label[q] === main);
  const { nx, ny } = g, sxy = nx * ny, rv = S.filter.R / S.h;
  for (const r of live) {
    if (inMain(r)) continue;
    // widest path (maximise the smallest x̄ along it) from the main piece to region r, through the part's voxels
    const best = new Float64Array(ne).fill(-1), from = new Int32Array(ne).fill(-1), target = new Uint8Array(ne);
    for (const q of r.elems) target[q] = 1;
    const heap = [];        // binary max-heap of [value, q]
    const push = (v, q) => { heap.push([v, q]); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] >= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, rr = l + 1; let m = i; if (l < heap.length && heap[l][0] > heap[m][0]) m = l; if (rr < heap.length && heap[rr][0] > heap[m][0]) m = rr; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
    for (let q = 0; q < ne; q++) if (label[q] === main) { best[q] = 2; push(2, q); }
    let hit = -1;
    while (heap.length) {
      const [v, e] = pop();
      if (v < best[e]) continue;
      if (target[e]) { hit = e; break; }
      for (let d = 0; d < 6; d++) {
        const m = nb6[e * 6 + d]; if (m < 0) continue;
        const nv = Math.min(v, solid[m] ? 1.5 : xP[m]);
        if (nv > best[m]) { best[m] = nv; from[m] = e; push(nv, m); }
      }
    }
    if (hit < 0) continue;
    // thicken the path by the filter radius
    const path = [];
    for (let e = hit; e >= 0 && label[e] !== main; e = from[e]) path.push(e);
    const ri = Math.ceil(rv);
    for (const e of path) {
      const c = P.cell0[e], i = c % nx, j = ((c / nx) | 0) % ny, k = (c / sxy) | 0;
      for (let dz = -ri; dz <= ri; dz++) for (let dy = -ri; dy <= ri; dy++) for (let dx = -ri; dx <= ri; dx++) {
        if (Math.hypot(dx, dy, dz) > rv) continue;
        const ii = i + dx, jj = j + dy, kk = k + dz;
        if (ii < 0 || jj < 0 || kk < 0 || ii >= nx || jj >= ny || kk >= g.nz) continue;
        const m = S.elemAt[ii + nx * (jj + ny * kk)];
        if (m >= 0 && !solid[m]) { solid[m] = 1; xP[m] = 1; field[m] = 1; repaired += fill[m]; }
      }
    }
    pieces();
    main = label[firstLoad.elems[0]];
  }
  let dropped = 0;
  const keep = new Uint8Array(ne);
  for (let q = 0; q < ne; q++) { if (solid[q] && label[q] === main) keep[q] = 1; else if (solid[q]) dropped += fill[q]; }
  const joined = live.every((r) => r.elems.some((q) => keep[q]));
  return { keep, repaired, dropped, joined };
}

/** Empty voxels of the part that can't be reached from outside (sealed pockets). Fills them if `fill`. → volume mm³ */
function closedVoids(S, xP, field, keep, fill) {
  const { g, P, ne } = S, { nx, ny, nz } = g, sxy = nx * ny;
  const solid = new Uint8Array(g.n), seen = new Uint8Array(g.n), queue = new Int32Array(g.n);
  for (let q = 0; q < ne; q++) if (keep[q]) solid[P.cell0[q]] = 1;
  let qt = 0;
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (i && j && k && i < nx - 1 && j < ny - 1 && k < nz - 1) continue;
    const c = i + nx * (j + ny * k);
    if (!solid[c] && !seen[c]) { seen[c] = 1; queue[qt++] = c; }
  }
  for (let qh = 0; qh < qt; qh++) {
    const c = queue[qh], i = c % nx, j = ((c / nx) | 0) % ny, k = (c / sxy) | 0;
    const nb = [i > 0 ? c - 1 : -1, i < nx - 1 ? c + 1 : -1, j > 0 ? c - nx : -1, j < ny - 1 ? c + nx : -1, k > 0 ? c - sxy : -1, k < nz - 1 ? c + sxy : -1];
    for (const d of nb) if (d >= 0 && !solid[d] && !seen[d]) { seen[d] = 1; queue[qt++] = d; }
  }
  let vol = 0;
  for (let q = 0; q < ne; q++) {
    const c = P.cell0[q];
    if (keep[q] || seen[c]) continue;
    vol += S.fill[q];
    if (fill) { keep[q] = 1; xP[q] = 1; field[q] = 1; }
  }
  return vol * S.h ** 3;
}

// ---------------------------------------------------------------------------------------------- the surface

async function buildSurface(S, xP, keep) {
  const { g, P, ne, h } = S, PAD = 3;
  const mx = g.nx + 2 * PAD, my = g.ny + 2 * PAD, mz = g.nz + 2 * PAD, mxy = mx * my;
  const F = new Float32Array(mx * my * mz), dom = new Uint8Array(mx * my * mz);
  const at = (c) => (c % g.nx + PAD) + mx * ((((c / g.nx) | 0) % g.ny + PAD) + my * (((c / (g.nx * g.ny)) | 0) + PAD));
  // kept voxels ≥ ½, dropped islands 0, the rest as they are (all < ½)
  for (let q = 0; q < ne; q++) { const i = at(P.cell0[q]); dom[i] = 1; F[i] = keep[q] ? Math.max(0.5001, xP[q]) : xP[q] >= 0.5 ? 0 : xP[q]; }
  // grow the field 2 voxels out of the part, so where material is kept its surface lies outside the original and the
  // intersection with the original keeps the original's exact faces
  for (let layer = 0; layer < 2; layer++) {
    const src = F.slice(), sd = dom.slice();
    for (let k = 1; k < mz - 1; k++) for (let j = 1; j < my - 1; j++) for (let i = 1; i < mx - 1; i++) {
      const p = i + mx * (j + my * k);
      if (sd[p]) continue;
      let m = -1;
      for (const o of [1, -1, mx, -mx, mxy, -mxy]) if (sd[p + o] && src[p + o] > m) m = src[p + o];
      if (m >= 0) { F[p] = m; dom[p] = 1; }
    }
  }
  // the outermost layer stays empty so every surface closes inside the box
  const origin = [g.origin[0] - PAD * h, g.origin[1] - PAD * h, g.origin[2] - PAD * h];
  for (let k = 0; k < mz; k++) for (let j = 0; j < my; j++) for (let i = 0; i < mx; i++)
    if (i === 0 || j === 0 || k === 0 || i === mx - 1 || j === my - 1 || k === mz - 1) F[i + mx * (j + my * k)] = 0;
  let wasm = null;
  try { wasm = await loadManifold(); } catch { wasm = null; }
  const warnings = [];
  if (!wasm) {
    // no manifold-3d: surface nets of the field clipped to the voxelised original, smoothed
    const clip = new Float32Array(F.length);
    for (let c = 0; c < g.n; c++) { const i = at(c); clip[i] = Math.min(F[i], S.frac[c]); }
    const { verts, tris } = surfaceNets(clip, mx, my, mz, origin, h, 0.5);
    taubin(verts, tris, 4);
    return { positions: indexedToSoup(verts, tris), volume: Math.abs(volume(indexedToSoup(verts, tris))), pieces: 1, warnings, exact: false };
  }
  const { Manifold, Mesh } = wasm;
  const ox = origin[0] + 0.5 * h, oy = origin[1] + 0.5 * h, oz = origin[2] + 0.5 * h, iv = 1 / h;
  const Mx = mx - 1.000001, My = my - 1.000001, Mz = mz - 1.000001;
  const sdf = (p) => {
    let gx = (p[0] - ox) * iv, gy = (p[1] - oy) * iv, gz = (p[2] - oz) * iv;
    gx = gx < 0 ? 0 : gx > Mx ? Mx : gx; gy = gy < 0 ? 0 : gy > My ? My : gy; gz = gz < 0 ? 0 : gz > Mz ? Mz : gz;
    const i = gx | 0, j = gy | 0, k = gz | 0, fx = gx - i, fy = gy - j, fz = gz - k, b = i + mx * j + mxy * k;
    const c00 = F[b] + (F[b + 1] - F[b]) * fx, c10 = F[b + mx] + (F[b + mx + 1] - F[b + mx]) * fx;
    const c01 = F[b + mxy] + (F[b + mxy + 1] - F[b + mxy]) * fx, c11 = F[b + mxy + mx] + (F[b + mxy + mx + 1] - F[b + mxy + mx]) * fx;
    const c0 = c00 + (c10 - c00) * fy, c1 = c01 + (c11 - c01) * fy;
    return c0 + (c1 - c0) * fz - 0.5;
  };
  const lo = [ox, oy, oz], hi = [ox + (mx - 1) * h, oy + (my - 1) * h, oz + (mz - 1) * h];
  const raw = Manifold.levelSet(sdf, { min: lo, max: hi }, 0.8 * h, 0);
  // Taubin-smooth the design surface (its topology doesn't change, so it stays a closed manifold)
  let design = raw;
  try {
    const mesh = raw.getMesh(), np = mesh.numProp, nv = mesh.vertProperties.length / np;
    const verts = new Float64Array(nv * 3);
    for (let v = 0; v < nv; v++) for (let c = 0; c < 3; c++) verts[v * 3 + c] = mesh.vertProperties[v * np + c];
    const tris = Uint32Array.from(mesh.triVerts);
    taubin(verts, tris, 6);
    const sm = new Manifold(new Mesh({ numProp: 3, vertProperties: Float32Array.from(verts), triVerts: tris }));
    if (sm.status() === "NoError" && !sm.isEmpty()) { design = sm; raw.delete(); } else sm.delete();
  } catch { design = raw; }
  // clip to the original part (union of its shells)
  let solid = soupToManifold(S.positions), out = design, exact = false;
  if (solid && solid.status() === "NoError" && !solid.isEmpty()) {
    const parts = solid.decompose();
    if (parts.length > 1 && parts.every((p) => p.volume() > 0)) { const s = Manifold.union(parts); solid.delete(); solid = s; }
    for (const p of parts) p.delete();
    out = solid.intersect(design);
    design.delete();
    exact = true;
  } else {
    warnings.push("The model's surface isn't closed, so the new shape's outside is rebuilt from voxels and may be a little rounder.");
  }
  if (solid) solid.delete();
  // keep the piece(s) that touch a hold
  const pieces = out.decompose();
  let result = out, nPieces = pieces.length;
  if (pieces.length > 1) {
    const holds = S.regions.filter((r) => r.kind === "hold");
    const H = triHash(S.positions, holds.length ? S.fixed.flatMap((s) => triList(s)) : [], 1.5 * h);
    const touching = pieces.filter((p) => {
      if (!H) return true;
      const vp = p.getMesh().vertProperties, np = p.getMesh().numProp;
      for (let i = 0; i < vp.length; i += np) if (H.dist2(vp[i], vp[i + 1], vp[i + 2]) <= (1.5 * h) ** 2) return true;
      return false;
    });
    const total = out.volume();
    const kept = touching.length ? touching : pieces;
    const biggest = kept.reduce((a, p) => (p.volume() > a.volume() ? p : a), kept[0]);
    // crumbs (< 0.5 % of the part) that touch a hold too are dropped; real extra pieces are reported
    const keepList = kept.filter((p) => p === biggest || p.volume() > 0.005 * total);
    result = keepList.length > 1 ? Manifold.union(keepList) : biggest;
    nPieces = keepList.length;
    for (const p of pieces) if (!keepList.includes(p) || keepList.length > 1) p.delete();
    out.delete();
  } else pieces[0]?.delete();
  const simple = result.simplify(Math.min(0.02, 0.02 * h));
  result.delete();
  const positions = manifoldToSoup(simple), vol = simple.volume();
  simple.delete();
  return { positions, volume: vol, pieces: nPieces, warnings, exact };
}

// ---------------------------------------------------------------------------------------------- entry points

function summaryOf(r, massG) {
  return { safetyFactor: r.safetyFactor, limitSafetyFactor: r.limitSafetyFactor ?? r.safetyFactor, maxStress: r.maxStress,
    maxDisplacement: r.maxDisplacement, holds: !!(r.summary && r.summary.holds), words: r.summary ? r.summary.words : "",
    warnings: r.warnings || [], massG };
}

async function optimizeWith(S, opts, report) {
  const T0 = now();
  const material = S.material, rho = material.densityGcm3 || 1;
  const keepFraction = clampFraction(opts.keepFraction ?? 0.4);
  const originalMassG = (S.originalVolume * rho) / 1000;
  const warnings = [...S.warnings];
  const sim = runSIMP(S, keepFraction, opts, (f, preview) => report(0.05 + 0.75 * f, preview), !!opts.onProgress);
  warnings.push(...sim.warnings);
  const xP = sim.xP;
  const piece = makeOnePiece(S, xP, sim.field);
  if (piece.repaired > 0) warnings.push("A thin link was added so every hold and push stays joined in one piece; check it in the strength result.");
  if (!piece.joined) warnings.push("The new shape isn't one piece joining every push to a hold. Keep more material and try again.");
  const sealed = closedVoids(S, xP, sim.field, piece.keep, !!opts.fillClosedVoids);
  if (sealed > Math.max(8 * S.h ** 3, 0.002 * S.originalVolume)) warnings.push(opts.fillClosedVoids
    ? `A closed hollow inside (about ${(sealed / 1000).toFixed(1)} cm³) was filled in, so no liquid resin gets trapped.`
    : `It has a closed hollow inside (about ${(sealed / 1000).toFixed(1)} cm³). Filament printers are fine with that; a resin print would trap liquid inside.`);
  report(0.82);
  const T1 = now();
  const surf = await buildSurface(S, sim.field, piece.keep);
  warnings.push(...surf.warnings);
  if (surf.pieces > 1) warnings.push("The new shape came out in more than one piece. Keep more material and try again.");
  const msSurface = now() - T1;
  report(0.88);
  // check what would be printed, with the holds and loads carried over
  const tol = Math.max(0.75 * S.h, 0.3);
  const fixedNew = remapPicks(S.positions, S.fixed, surf.positions, { tolerance: tol });
  const loadTris = remapPicks(S.positions, S.loads.map((l) => l.triangles), surf.positions, { tolerance: tol });
  const loadsNew = S.loads.map((l, i) => ({ triangles: loadTris[i], force: l.force }));
  const T2 = now();
  const check = solveStrength(surf.positions, { material, fixed: fixedNew, loads: loadsNew, refine: !!opts.refine, energyTol: CHECK_ENERGY_TOL,
    onProgress: (f) => report(0.88 + 0.12 * f) });
  const msCheck = now() - T2;
  const massG = (surf.volume * rho) / 1000;
  // grid outputs
  const { g, P, ne } = S;
  const densities = new Float32Array(g.n), frozenGrid = new Uint8Array(g.n);
  for (let q = 0; q < ne; q++) { densities[P.cell0[q]] = piece.keep[q] ? xP[q] : Math.min(xP[q], 0.49); frozenGrid[P.cell0[q]] = S.frozen[q]; }
  const pct = Math.round((100 * surf.volume) / S.originalVolume);
  const words = `${pct} % of the plastic: ${fmtG(massG)} instead of ${fmtG(originalMassG)}. ` + (check.summary ? check.summary.words : "");
  return {
    positions: surf.positions,
    words,
    keepFraction,
    keptFraction: surf.volume / S.originalVolume,          // of the printed volume
    densityFraction: sim.densityFraction,                    // of the voxel density field (what the optimiser controls)
    massG, originalMassG,
    compliance: sim.compliance, complianceHistory: sim.history,
    iterations: sim.iterations,
    densities, frozen: frozenGrid,
    grid: { dims: [g.nx, g.ny, g.nz], origin: g.origin.slice(), h: S.h },
    fixed: fixedNew, loads: loadsNew,
    check,
    originalCheck: S.originalCheck || null,
    warnings: [...new Set(warnings)],
    stats: { voxels: ne, frozenVoxels: S.frozen.reduce((a, b) => a + b, 0), h: S.h, filterRadius: S.filter.R, greyFraction: sim.greyFraction,
      cgIterations: sim.cgIterations, msPrepare: S.stats.msPrepare, msOptimize: now() - T0 - msSurface - msCheck, msSolve: sim.msSolve,
      msPreview: sim.msPreview, msSurface, msCheck, closedVoidVolume: sealed, exactFaces: surf.exact, pieces: surf.pieces, repairedVolume: piece.repaired * S.h ** 3 },
    ms: now() - T0 + (S.stats.msPrepare || 0),
  };
}

function fmtG(g) { return g >= 100 ? `${Math.round(g)} g` : g >= 10 ? `${g.toFixed(1).replace(/\.0$/, "")} g` : `${g.toFixed(1)} g`; }

function originalCheckOf(S, opts, report) {
  const rho = S.material.densityGcm3 || 1, massG = (S.originalVolume * rho) / 1000;
  if (opts.originalCheck) return summaryOf(opts.originalCheck, massG);
  const r = solveStrength(S.positions, { material: S.material, fixed: S.fixed, loads: S.loads, energyTol: CHECK_ENERGY_TOL, onProgress: report });
  return summaryOf(r, massG);
}

function emptyOutcome(S, positions, opts) {
  return { positions: new Float32Array(0), keepFraction: clampFraction(opts.keepFraction ?? 0.4), keptFraction: 0, densityFraction: 0,
    massG: 0, originalMassG: (Math.abs(volume(positions)) * ((opts.material || MATERIALS[0]).densityGcm3 || 1)) / 1000,
    compliance: 0, complianceHistory: [], iterations: 0, densities: new Float32Array(0), frozen: new Uint8Array(0), grid: null,
    fixed: [], loads: [], check: null, originalCheck: null, words: S.words, warnings: S.warnings || [], stats: {}, ms: 0 };
}

function reporter(onProgress, lo, hi) {
  let shown = 0;
  const fn = (f, preview) => {
    const v = lo + (hi - lo) * Math.min(1, Math.max(0, f));
    if (v < shown && !preview) return;
    shown = Math.max(shown, v);
    if (onProgress) try { onProgress(shown, preview); } catch { /* the UI's problem */ }
  };
  return fn;
}

/**
 * "Make it lighter". positions: the part (triangle soup). opts: { material, fixed: [[tri…]…], loads: [{triangles,
 * force:[x,y,z]}], keepFraction = 0.4, minThickness = 2, maxIter = 60, voxelTarget = 30000, refine, originalCheck
 * (a solveStrength result of the original to reuse), onProgress(f, preview?) } → Promise of the outcome (see CONTRACTS.md).
 */
export async function optimizeShape(positions, opts = {}) {
  const T0 = now();
  const S = opts._prepared || prepare(positions, opts);
  if (S.empty) return emptyOutcome(S, positions, opts);
  const outer = reporter(opts.onProgress, 0, 1);
  if (!S.originalCheck) S.originalCheck = originalCheckOf(S, opts, (f) => outer(0.05 * f));
  const res = await optimizeWith(S, opts, (f, pv) => outer(0.05 + 0.95 * f, pv));
  res.ms = now() - T0;
  outer(1);
  return res;
}

/** Several outcomes (e.g. keep 30 %, 45 %, 60 %), one after another, sharing the set-up. onProgress(f, preview) with
 *  preview.outcome = the index of the outcome being worked on. */
export async function optimizeOptions(positions, opts = {}, fractions = [0.3, 0.45, 0.6]) {
  const S = prepare(positions, opts);
  if (S.empty) return fractions.map((k) => emptyOutcome(S, positions, { ...opts, keepFraction: k }));
  const n = fractions.length, outer = reporter(opts.onProgress, 0, 1);
  S.originalCheck = originalCheckOf(S, opts, (f) => outer((0.05 * f) / n));
  const out = [];
  for (let i = 0; i < n; i++) {
    const lo = 0.05 / n + (i * (1 - 0.05 / n)) / n, span = (1 - 0.05 / n) / n;
    const T = now();
    const r = await optimizeWith(S, { ...opts, keepFraction: fractions[i] }, (f, pv) => outer(lo + span * f, pv ? { ...pv, outcome: i } : undefined));
    r.ms = now() - T;
    r.outcome = i;
    out.push(r);
  }
  outer(1);
  return out;
}

export { prepare as _prepare, surfaceNets as _surfaceNets };
