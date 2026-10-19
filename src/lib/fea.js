// RS Print — "Will it hold?" A linear static strength check of a part on a voxel grid.
// Plain ES module, no DOM: runs in a Web Worker and in Node. Units: mm, N, MPa (= N/mm²). Soups: 9 floats / triangle.
//
// How it works
//   1. Voxels with partial fill. The part is cut into cubes of side h. Each cube's fill fraction (0…1) is measured
//      with 8×8 rays per voxel column along z (exact length along the ray, winding-number inside test). Cubes with
//      fill ≥ 0.1 become elements; their stiffness is scaled by the fill, so a 10 mm wall that is 17.1 voxels thick
//      really behaves like 10 mm, not 9 or 11 (bending goes with thickness³). Columns whose rays don't balance (small
//      holes in the mesh) fall back on sdf.js's 3-axis vote.
//   2. Element: 8-node hexahedron with Wilson–Taylor incompatible modes (the 9 bubble modes 1−ξ², 1−η², 1−ζ² per
//      displacement component, condensed out), so a single element bends correctly instead of "locking" like a plain
//      trilinear brick. On a regular grid every element is the same cube, so ONE 24×24 matrix serves them all
//      (K_e = E·h·fill·K̂). Stress is recovered with the condensed bubble amplitudes.
//   3. Pieces: elements are grouped into face-connected pieces; pieces that touch nothing held still would just fall
//      off, so they are left out (and the student is told).
//   4. Supports and loads: grid nodes within 0.6 h of the "held still" triangles get zero displacement; each load's
//      force is spread evenly over the surface nodes within 0.6 h of its triangles. Optional self-weight.
//   5. Solve K u = f by conjugate gradients (Float64) preconditioned by a geometric multigrid V-cycle: Galerkin
//      coarse grids (P^T K P, built element by element because each fine cube sits inside one coarse cube), damped
//      Jacobi smoothing, dense Cholesky on the coarsest grid. Typically 15–40 iterations, independent of size.
//   6. Von Mises stress per voxel (the larger of its centre value and its 8 Gauss-point values), the weakest spot
//      (ignoring the voxels clamped by the support itself, where an idealised "perfectly rigid wall" makes the
//      numbers meaningless), safety factor, per-vertex stress and displacement of the student's own mesh, and words.

import { makeGrid, voxelize, closestPointOnTriangle } from "./sdf.js";
import { bounds, volume } from "./mesh.js";

// ---------------------------------------------------------------------------------------------- materials
// Typical values for 100 % solid parts. Real prints vary a lot (brand, colour, temperature, infill, walls) — these are
// honest middles, not guarantees. E and yieldMPa in MPa, density g/cm³. For brittle resins "yield" is the tensile
// strength (they snap rather than bend). fdmLayerFactor: FDM parts pulled ACROSS their layers (along the print's z)
// typically reach only 40–70 % of their in-layer strength, because layers are fused, not continuous.
export const MATERIALS = [
  { id: "pla", name: "PLA (FDM)", E: 3000, nu: 0.36, yieldMPa: 50, densityGcm3: 1.24, fdm: true, fdmLayerFactor: 0.5,
    source: "Ultimaker PLA TDS (printed, XY): E 2.35 GPa, yield 49.5 MPa; NatureWorks Ingeo 4043D / MatWeb bulk PLA: E ≈ 3.5 GPa, 50–60 MPa. Middle used." },
  { id: "petg", name: "PETG (FDM)", E: 2000, nu: 0.38, yieldMPa: 45, densityGcm3: 1.27, fdm: true, fdmLayerFactor: 0.6,
    source: "Eastman Eastar 6763 bulk PETG: E 2.0–2.1 GPa, yield ≈ 50 MPa; printed filament TDSs (Prusament, Ultimaker) 1.5–2.1 GPa, 45–50 MPa." },
  { id: "abs", name: "ABS (FDM)", E: 2000, nu: 0.35, yieldMPa: 38, densityGcm3: 1.04, fdm: true, fdmLayerFactor: 0.5,
    source: "MatWeb bulk ABS: E 2.0–2.4 GPa, yield 40–45 MPa; Ultimaker ABS TDS (printed): ≈ 1.6–2.0 GPa, ≈ 39 MPa." },
  { id: "tpu", name: "TPU 95A (flexible)", E: 26, nu: 0.45, yieldMPa: 8.6, densityGcm3: 1.22, fdm: true, fdmLayerFactor: 0.8, flexible: true,
    source: "Ultimaker TPU 95A TDS: tensile modulus 26 MPa, stress at yield 8.6 MPa (it stretches > 500 % before breaking)." },
  { id: "resin", name: "Standard resin", E: 2000, nu: 0.35, yieldMPa: 45, densityGcm3: 1.15, brittle: true,
    source: "Anycubic / Elegoo standard resin TDSs: tensile 36–55 MPa, modulus ≈ 1.5–2.5 GPa; Formlabs Grey V4 (post-cured): 65 MPa, 2.8 GPa." },
  { id: "tough-resin", name: "Tough resin", E: 2000, nu: 0.38, yieldMPa: 40, densityGcm3: 1.15,
    source: "Formlabs Tough 2000 TDS (post-cured): 46 MPa, 2.2 GPa; Tough 1500: 33 MPa, 1.5 GPa. Middle used." },
  { id: "aluminium", name: "Aluminium 6061-T6 (for comparison)", E: 68900, nu: 0.33, yieldMPa: 276, densityGcm3: 2.70,
    source: "ASM Aerospace Specification Metals / MatWeb, 6061-T6: E 68.9 GPa, yield 276 MPa, 2.70 g/cm³." },
];

const SUB = 8;              // rays per voxel side for the fill fraction
export const FILL_MIN = 0.1;   // voxels emptier than this are left out
const TARGET_VOXELS = 50000, MAX_VOXELS = 150000, MAX_NODES_GRID = 12e6;

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

// ---------------------------------------------------------------------------------------------- the element

// Voigt rows [xx, yy, zz, xy, yz, zx] (engineering shear) for d(u_c)/d(x_k).
const VOIGT = [[0, 3, 5], [3, 1, 4], [5, 4, 2]];

function dMatrix(nu) {        // E = 1
  const l = nu / ((1 + nu) * (1 - 2 * nu)), m = 1 / (2 * (1 + nu)), D = new Float64Array(36);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) D[i * 6 + j] = l + (i === j ? 2 * m : 0);
  for (let i = 3; i < 6; i++) D[i * 6 + i] = m;
  return D;
}

/** Strain-displacement matrices of the unit cube at natural point (ξ, η, ζ): compatible 6×24 and bubble 6×9. */
function bAt(xi, eta, zeta) {
  const Bc = new Float64Array(6 * 24), Bi = new Float64Array(6 * 9), p = [xi, eta, zeta];
  for (let a = 0; a < 8; a++) {
    const s = [(a & 1) ? 1 : -1, (a & 2) ? 1 : -1, (a & 4) ? 1 : -1];
    // x = (ξ + 1)/2 on the unit cube → d/dx = 2 d/dξ; N = ⅛ Π(1 + s ξ)
    const g = [0.25 * s[0] * (1 + s[1] * eta) * (1 + s[2] * zeta), 0.25 * s[1] * (1 + s[0] * xi) * (1 + s[2] * zeta),
      0.25 * s[2] * (1 + s[0] * xi) * (1 + s[1] * eta)];
    for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) Bc[VOIGT[c][k] * 24 + a * 3 + c] += g[k];
  }
  for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) Bi[VOIGT[c][k] * 9 + c * 3 + k] += -4 * p[k];   // d(1−ξ_k²)/dx_k
  return { Bc, Bi };
}

function invert(A, n) {       // small dense SPD inverse (Gauss–Jordan)
  const M = new Float64Array(n * 2 * n);
  for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) M[i * 2 * n + j] = A[i * n + j]; M[i * 2 * n + n + i] = 1; }
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r * 2 * n + c]) > Math.abs(M[piv * 2 * n + c])) piv = r;
    if (piv !== c) for (let j = 0; j < 2 * n; j++) { const t = M[c * 2 * n + j]; M[c * 2 * n + j] = M[piv * 2 * n + j]; M[piv * 2 * n + j] = t; }
    const d = M[c * 2 * n + c];
    for (let j = 0; j < 2 * n; j++) M[c * 2 * n + j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r * 2 * n + c];
      if (f) for (let j = 0; j < 2 * n; j++) M[r * 2 * n + j] -= f * M[c * 2 * n + j];
    }
  }
  const out = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) out[i * n + j] = M[i * 2 * n + n + j];
  return out;
}

const elementCache = new Map();
/**
 * The incompatible-mode hexahedron for a unit cube with E = 1 (node a at corner (a&1, a>>1&1, a>>2&1), dofs 3a+c).
 * Returns K (24×24, condensed), Sc (6×24 centre stress) and Sg (8 × 6×24 Gauss-point stresses). For a cube of side
 * h and modulus E: K_e = E h K, σ = (E / h) S u_e.
 */
export function hexElement(nu) {
  if (elementCache.has(nu)) return elementCache.get(nu);
  const D = dMatrix(nu), G = 1 / Math.sqrt(3);
  const Kcc = new Float64Array(576), Kci = new Float64Array(24 * 9), Kii = new Float64Array(81);
  const pts = [];
  for (let g = 0; g < 8; g++) pts.push([(g & 1) ? G : -G, (g & 2) ? G : -G, (g & 4) ? G : -G]);
  const DB = new Float64Array(6 * 24), DBi = new Float64Array(6 * 9);
  for (const [x, y, z] of pts) {
    const { Bc, Bi } = bAt(x, y, z);
    DB.fill(0); DBi.fill(0);
    for (let i = 0; i < 6; i++) for (let k = 0; k < 6; k++) {
      const d = D[i * 6 + k]; if (!d) continue;
      for (let j = 0; j < 24; j++) DB[i * 24 + j] += d * Bc[k * 24 + j];
      for (let j = 0; j < 9; j++) DBi[i * 9 + j] += d * Bi[k * 9 + j];
    }
    const wv = 1 / 8;   // Gauss weight 1 × det J (½)³
    for (let i = 0; i < 6; i++) {
      for (let a = 0; a < 24; a++) {
        const b = Bc[i * 24 + a]; if (!b) continue;
        for (let j = 0; j < 24; j++) Kcc[a * 24 + j] += wv * b * DB[i * 24 + j];
        for (let j = 0; j < 9; j++) Kci[a * 9 + j] += wv * b * DBi[i * 9 + j];
      }
      for (let a = 0; a < 9; a++) {
        const b = Bi[i * 9 + a]; if (!b) continue;
        for (let j = 0; j < 9; j++) Kii[a * 9 + j] += wv * b * DBi[i * 9 + j];
      }
    }
  }
  const Kinv = invert(Kii, 9);
  // Q = −Kii⁻¹ Kic  (9×24): bubble amplitudes from nodal displacements
  const Q = new Float64Array(9 * 24);
  for (let i = 0; i < 9; i++) for (let j = 0; j < 24; j++) {
    let s = 0; for (let k = 0; k < 9; k++) s += Kinv[i * 9 + k] * Kci[j * 9 + k];
    Q[i * 24 + j] = -s;
  }
  const K = new Float64Array(576);
  for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) {
    let s = Kcc[i * 24 + j]; for (let k = 0; k < 9; k++) s += Kci[i * 9 + k] * Q[k * 24 + j];
    K[i * 24 + j] = s;
  }
  for (let i = 0; i < 24; i++) for (let j = 0; j < i; j++) { const m = 0.5 * (K[i * 24 + j] + K[j * 24 + i]); K[i * 24 + j] = m; K[j * 24 + i] = m; }
  const stressAt = (x, y, z) => {
    const { Bc, Bi } = bAt(x, y, z), E = new Float64Array(6 * 24), S = new Float64Array(6 * 24);
    for (let i = 0; i < 6; i++) for (let j = 0; j < 24; j++) {
      let s = Bc[i * 24 + j]; for (let k = 0; k < 9; k++) s += Bi[i * 9 + k] * Q[k * 24 + j];
      E[i * 24 + j] = s;
    }
    for (let i = 0; i < 6; i++) for (let k = 0; k < 6; k++) { const d = D[i * 6 + k]; if (d) for (let j = 0; j < 24; j++) S[i * 24 + j] += d * E[k * 24 + j]; }
    return S;
  };
  const Sc = stressAt(0, 0, 0), Sg = new Float64Array(8 * 144);
  pts.forEach((p, g) => Sg.set(stressAt(p[0], p[1], p[2]), g * 144));
  const el = { K, Sc, Sg };
  elementCache.set(nu, el);
  return el;
}

// Local trilinear prolongation of child octant o of a coarse cube: Pn[o][a*8+b] = weight of coarse corner b at the
// child's corner a.
const PN = (() => {
  const out = [];
  for (let o = 0; o < 8; o++) {
    const P = new Float64Array(64);
    for (let a = 0; a < 8; a++) {
      const p = [(o & 1) + (a & 1), ((o >> 1) & 1) + ((a >> 1) & 1), ((o >> 2) & 1) + ((a >> 2) & 1)];
      for (let b = 0; b < 8; b++) {
        let w = 1;
        for (let d = 0; d < 3; d++) w *= ((b >> d) & 1) ? p[d] / 2 : 1 - p[d] / 2;
        P[a * 8 + b] = w;
      }
    }
    out.push(P);
  }
  return out;
})();

// The nonzeros of each Pn column b (27 of the 64 weights), in increasing a — same sums, same order, less looping.
const PNZ = new WeakMap();
function pnColumns(Pn) {
  let z = PNZ.get(Pn);
  if (!z) {
    z = [];
    for (let b = 0; b < 8; b++) { const as = [], ws = []; for (let a = 0; a < 8; a++) if (Pn[a * 8 + b]) { as.push(a); ws.push(Pn[a * 8 + b]); } z.push([as, ws]); }
    PNZ.set(Pn, z);
  }
  return z;
}

/** acc += Pᵀ K P for a 24×24 K and P = Pn ⊗ I3. tmp: Float64Array(576). */
function addGalerkin(acc, K, ko, Pn, tmp) {
  const cols = pnColumns(Pn);
  // tmp = K P
  for (let i = 0; i < 24; i++) for (let b = 0; b < 8; b++) {
    const [as, ws] = cols[b], n = as.length;
    for (let c = 0; c < 3; c++) {
      let s = 0;
      for (let t = 0; t < n; t++) s += K[ko + i * 24 + as[t] * 3 + c] * ws[t];
      tmp[i * 24 + b * 3 + c] = s;
    }
  }
  for (let b = 0; b < 8; b++) {
    const [as, ws] = cols[b], n = as.length;
    for (let c = 0; c < 3; c++) {
      const row = (b * 3 + c) * 24;
      for (let t = 0; t < n; t++) {
        const w = ws[t], tr = (as[t] * 3 + c) * 24;
        for (let j = 0; j < 24; j++) acc[row + j] += w * tmp[tr + j];
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------- voxels with fill

const AXES_Z = [0, 1, 2];
/** Fill fraction of every voxel: SUB×SUB rays along z per voxel column, exact covered length along each ray. */
function fillFractions(pos, g, fallbackInside) {
  const { nx, ny, nz, v, origin } = g, [ox, oy, oz] = origin, sxy = nx * ny;
  const nrx = nx * SUB, nry = ny * SUB, dr = v / SUB, offA = dr * 0.000137911, offB = dr * 0.000271433;
  let cap = 1 << 16, hr = new Int32Array(cap), hz = new Float64Array(cap), hs = new Int8Array(cap), nh = 0;
  const nt = (pos.length / 9) | 0;
  const [a, b, c] = AXES_Z;
  for (let t = 0; t < nt; t++) {
    const p = t * 9;
    const a0 = pos[p + a], b0 = pos[p + b], c0 = pos[p + c], a1 = pos[p + 3 + a], b1 = pos[p + 3 + b], c1 = pos[p + 3 + c];
    const a2 = pos[p + 6 + a], b2 = pos[p + 6 + b], c2 = pos[p + 6 + c];
    const s = (a1 - a0) * (b2 - b0) - (b1 - b0) * (a2 - a0);
    if (!(Math.abs(s) > 1e-12)) continue;
    const sg = s > 0 ? 1 : -1;
    const ia0 = Math.max(0, Math.ceil((Math.min(a0, a1, a2) - ox - offA) / dr - 0.5));
    const ia1 = Math.min(nrx - 1, Math.floor((Math.max(a0, a1, a2) - ox - offA) / dr - 0.5));
    const ib0 = Math.max(0, Math.ceil((Math.min(b0, b1, b2) - oy - offB) / dr - 0.5));
    const ib1 = Math.min(nry - 1, Math.floor((Math.max(b0, b1, b2) - oy - offB) / dr - 0.5));
    for (let ib = ib0; ib <= ib1; ib++) {
      const y = oy + (ib + 0.5) * dr + offB;
      for (let ia = ia0; ia <= ia1; ia++) {
        const x = ox + (ia + 0.5) * dr + offA;
        const w0 = ((a1 - x) * (b2 - y) - (b1 - y) * (a2 - x)) * sg;
        const w1 = ((a2 - x) * (b0 - y) - (b2 - y) * (a0 - x)) * sg;
        const w2 = ((a0 - x) * (b1 - y) - (b0 - y) * (a1 - x)) * sg;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const sum = w0 + w1 + w2;
        if (!(sum > 0)) continue;
        if (nh === cap) {
          cap *= 2;
          const r2 = new Int32Array(cap); r2.set(hr); hr = r2;
          const z2 = new Float64Array(cap); z2.set(hz); hz = z2;
          const s2 = new Int8Array(cap); s2.set(hs); hs = s2;
        }
        hr[nh] = ia + nrx * ib; hz[nh] = (w0 * c0 + w1 * c1 + w2 * c2) / sum; hs[nh] = sg; nh++;
      }
    }
  }
  const nray = nrx * nry, start = new Int32Array(nray + 1);
  for (let i = 0; i < nh; i++) start[hr[i] + 1]++;
  for (let i = 0; i < nray; i++) start[i + 1] += start[i];
  const fillp = start.slice(0, nray), ord = new Int32Array(nh);
  for (let i = 0; i < nh; i++) ord[fillp[hr[i]]++] = i;
  const frac = new Float32Array(g.n), share = 1 / (SUB * SUB);
  let bad = 0;
  const idx = [];
  for (let r = 0; r < nray; r++) {
    const s0 = start[r], s1 = start[r + 1];
    if (s0 === s1) continue;
    const ix = ((r % nrx) / SUB) | 0, iy = (((r / nrx) | 0) / SUB) | 0, base = ix + nx * iy;
    idx.length = 0;
    for (let h = s0; h < s1; h++) idx.push(ord[h]);
    idx.sort((p, q) => hz[p] - hz[q] || p - q);
    let total = 0;
    for (const h of idx) total -= hs[h];
    if (total !== 0) {                      // open mesh along this ray: use the robust 3-axis vote instead
      bad++;
      for (let k = 0; k < nz; k++) if (fallbackInside[base + k * sxy]) frac[base + k * sxy] += share;
      continue;
    }
    let wind = 0, zin = 0;
    for (const h of idx) {
      const before = wind; wind -= hs[h];
      if (before <= 0 && wind > 0) zin = hz[h];
      else if (before > 0 && wind <= 0) {
        const z0 = (zin - oz) / v, z1 = (hz[h] - oz) / v;
        const k0 = Math.max(0, Math.floor(z0)), k1 = Math.min(nz - 1, Math.floor(z1));
        for (let k = k0; k <= k1; k++) {
          const len = Math.min(z1, k + 1) - Math.max(z0, k);
          if (len > 0) frac[base + k * sxy] += len * share;
        }
      }
    }
  }
  for (let i = 0; i < g.n; i++) if (frac[i] > 1) frac[i] = 1;
  return { frac, badRays: bad };
}

export function buildVoxels(pos, h) {
  const bb = bounds(pos);
  const g = makeGrid(bb.min, bb.max, h, 1);
  const { inside, badRays } = voxelize(pos, g);
  const { frac, badRays: badSub } = fillFractions(pos, g, inside);
  let count = 0;
  for (let i = 0; i < g.n; i++) if (frac[i] >= FILL_MIN) count++;
  return { g, frac, count, badRays: badRays + badSub };
}

// ---------------------------------------------------------------------------------------------- multigrid levels

// A level: cells (cx, cy, cz), ne elements (cell index), conn (8 compact node ids each), nn nodes (grid index in the
// (cx+1)(cy+1)(cz+1) node grid), operator (level 0: w·K̂; coarse: explicit Float32 24×24 per element), fixed dofs,
// diagonal, Jacobi weight, and the prolongation from the next coarser level.

/**
 * Fine-level fast path. A free node whose 8 surrounding cubes are all completely full sees the same 27-point stencil
 * (3×3 blocks, 243 multiply-adds) instead of 8 element products (576); the other free nodes add up their own 3 rows
 * of each element around them. Fixed nodes stay zero. Input vectors always carry zeros on fixed dofs.
 */
function buildStencil(L, NX, NY) {
  const K = L.K, S = new Float64Array(27 * 9);
  for (let a = 0; a < 8; a++) for (let b = 0; b < 8; b++) {
    const d = (((b & 1) - (a & 1)) + 1) + 3 * ((((b >> 1) & 1) - ((a >> 1) & 1)) + 1) + 9 * (((b >> 2) - (a >> 2)) + 1);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) S[d * 9 + r * 3 + c] += K[(a * 3 + r) * 24 + b * 3 + c];
  }
  const nn = L.nn, full = new Uint8Array(nn).fill(1), inc = new Uint8Array(nn);
  for (let e = 0; e < L.ne; e++) for (let a = 0; a < 8; a++) { const n = L.conn[e * 8 + a]; inc[n]++; if (L.w[e] !== 1) full[n] = 0; }
  let nFull = 0;
  for (let n = 0; n < nn; n++) {
    if (L.fixed[n * 3] || inc[n] < 8) full[n] = 0;
    if (full[n]) nFull++;
  }
  // neighbour dof bases of full nodes (all 27 exist because all 8 cubes around exist)
  const lookup = new Int32Array(NX * NY * (L.cz + 1)).fill(-1);
  for (let n = 0; n < nn; n++) lookup[L.nodeGrid[n]] = n;
  const fullIds = new Int32Array(nFull), nbr = new Int32Array(nFull * 27);
  let q = 0;
  for (let n = 0; n < nn; n++) {
    if (!full[n]) continue;
    fullIds[q] = n * 3;
    const gi = L.nodeGrid[n];
    for (let dz = -1, d = 0; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++, d++)
      nbr[q * 27 + d] = lookup[gi + dx + NX * (dy + NY * dz)] * 3;
    q++;
  }
  // elements with at least one free, non-full corner, and which corners those are (bit mask)
  const pe = [], pm = [];
  for (let e = 0; e < L.ne; e++) {
    let m = 0;
    for (let a = 0; a < 8; a++) { const n = L.conn[e * 8 + a]; if (!full[n] && !L.fixed[n * 3]) m |= 1 << a; }
    if (m) { pe.push(e); pm.push(m); }
  }
  L.st = { S, fullIds, nbr, pe: Int32Array.from(pe), pm: Uint8Array.from(pm) };
}

function applyStencil(L, x, y) {
  y.fill(0);
  const { S, fullIds, nbr, pe, pm } = L.st, K = L.K, w = L.w, conn = L.conn;
  const ue = L.ue || (L.ue = new Float64Array(24));
  for (let q = 0, nf = fullIds.length; q < nf; q++) {
    let y0 = 0, y1 = 0, y2 = 0;
    for (let d = 0, o = q * 27; d < 27; d++) {
      const m = nbr[o + d], u0 = x[m], u1 = x[m + 1], u2 = x[m + 2], s = d * 9;
      y0 += S[s] * u0 + S[s + 1] * u1 + S[s + 2] * u2;
      y1 += S[s + 3] * u0 + S[s + 4] * u1 + S[s + 5] * u2;
      y2 += S[s + 6] * u0 + S[s + 7] * u1 + S[s + 8] * u2;
    }
    const b = fullIds[q];
    y[b] = y0; y[b + 1] = y1; y[b + 2] = y2;
  }
  for (let p = 0, np = pe.length; p < np; p++) {
    const e = pe[p], o = e * 8, we = w[e];
    for (let a = 0; a < 8; a++) { const b = conn[o + a] * 3; ue[a * 3] = x[b]; ue[a * 3 + 1] = x[b + 1]; ue[a * 3 + 2] = x[b + 2]; }
    for (let a = 0, m = pm[p]; m; a++, m >>= 1) {
      if (!(m & 1)) continue;
      const r = a * 72;
      let s0 = 0, s1 = 0, s2 = 0;
      for (let j = 0; j < 24; j++) { const u = ue[j]; s0 += K[r + j] * u; s1 += K[r + 24 + j] * u; s2 += K[r + 48 + j] * u; }
      const b = conn[o + a] * 3;
      y[b] += we * s0; y[b + 1] += we * s1; y[b + 2] += we * s2;
    }
  }
}

/**
 * Assembled level 0 for a stiffness that changes from solve to solve (shape optimisation): every node keeps its 27
 * neighbours' 3×3 blocks (Float32), refilled from w·K̂ by assembleLevel0 — 243 multiply-adds per node per product
 * instead of 576 per element. Call buildAssembled once (layout), assembleLevel0 after every change of L.w.
 */
export function buildAssembled(L, NX, NY) {
  const nn = L.nn, lookup = new Int32Array(NX * NY * (L.cz + 1)).fill(-1);
  for (let n = 0; n < nn; n++) lookup[L.nodeGrid[n]] = n;
  const nbr = new Int32Array(nn * 27);
  for (let n = 0; n < nn; n++) {
    const gi = L.nodeGrid[n], i = gi % NX, j = ((gi / NX) | 0) % NY, k = (gi / (NX * NY)) | 0;
    for (let dz = -1, d = 0; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++, d++) {
      const ii = i + dx, jj = j + dy, kk = k + dz;
      const m = ii < 0 || jj < 0 || kk < 0 || ii >= NX || jj >= NY || kk > L.cz ? -1 : lookup[ii + NX * (jj + NY * kk)];
      nbr[n * 27 + d] = (m < 0 ? n : m) * 3;            // a missing neighbour points at the node itself, coefficient 0
    }
  }
  const dIdx = new Int32Array(64);
  for (let a = 0; a < 8; a++) for (let b = 0; b < 8; b++)
    dIdx[a * 8 + b] = (((b & 1) - (a & 1)) + 1) + 3 * ((((b >> 1) & 1) - ((a >> 1) & 1)) + 1) + 9 * (((b >> 2) - (a >> 2)) + 1);
  L.asm = { nbr, dIdx, coef: new Float32Array(nn * 243) };
}

export function assembleLevel0(L) {
  const { coef, dIdx } = L.asm, K = L.K, w = L.w, conn = L.conn, skip = L.skip;
  coef.fill(0);
  for (let e = 0, ne = L.ne; e < ne; e++) {
    const we = w[e], o = e * 8;
    if (skip && skip[e]) continue;     // left out (empty): a node with nothing else around is then held at zero
    for (let a = 0; a < 8; a++) {
      const base = conn[o + a] * 243;
      for (let b = 0; b < 8; b++) {
        const q = base + dIdx[a * 8 + b] * 9;
        for (let r = 0; r < 3; r++) {
          const kr = (a * 3 + r) * 24 + b * 3, qr = q + r * 3;
          coef[qr] += we * K[kr]; coef[qr + 1] += we * K[kr + 1]; coef[qr + 2] += we * K[kr + 2];
        }
      }
    }
  }
}

function applyAssembled(L, x, y) {
  const { coef, nbr } = L.asm, nn = L.nn;
  for (let n = 0; n < nn; n++) {
    let y0 = 0, y1 = 0, y2 = 0;
    for (let d = 0, o = n * 27, s = n * 243; d < 27; d++, s += 9) {
      const m = nbr[o + d], u0 = x[m], u1 = x[m + 1], u2 = x[m + 2];
      y0 += coef[s] * u0 + coef[s + 1] * u1 + coef[s + 2] * u2;
      y1 += coef[s + 3] * u0 + coef[s + 4] * u1 + coef[s + 5] * u2;
      y2 += coef[s + 6] * u0 + coef[s + 7] * u1 + coef[s + 8] * u2;
    }
    const b = n * 3;
    y[b] = y0; y[b + 1] = y1; y[b + 2] = y2;
  }
  const fx = L.fixed;
  for (let i = 0; i < y.length; i++) if (fx[i]) y[i] = 0;
}

export function applyOp(L, x, y) {
  if (L.asm) { applyAssembled(L, x, y); return; }
  if (L.st) { applyStencil(L, x, y); return; }
  y.fill(0);
  const ue = L.ue, ye = L.ye, conn = L.conn, ne = L.ne;
  if (L.w) {
    const K = L.K, w = L.w;
    for (let e = 0; e < ne; e++) {
      const o = e * 8;
      for (let a = 0; a < 8; a++) { const b = conn[o + a] * 3; ue[a * 3] = x[b]; ue[a * 3 + 1] = x[b + 1]; ue[a * 3 + 2] = x[b + 2]; }
      const we = w[e];
      for (let i = 0, r = 0; i < 24; i++, r += 24) {
        let s = 0;
        for (let j = 0; j < 24; j++) s += K[r + j] * ue[j];
        ye[i] = s * we;
      }
      for (let a = 0; a < 8; a++) { const b = conn[o + a] * 3; y[b] += ye[a * 3]; y[b + 1] += ye[a * 3 + 1]; y[b + 2] += ye[a * 3 + 2]; }
    }
  } else {
    const Ke = L.Ke;
    for (let e = 0; e < ne; e++) {
      const o = e * 8, ko = e * 576;
      for (let a = 0; a < 8; a++) { const b = conn[o + a] * 3; ue[a * 3] = x[b]; ue[a * 3 + 1] = x[b + 1]; ue[a * 3 + 2] = x[b + 2]; }
      for (let i = 0, r = ko; i < 24; i++, r += 24) {
        let s = 0;
        for (let j = 0; j < 24; j++) s += Ke[r + j] * ue[j];
        ye[i] = s;
      }
      for (let a = 0; a < 8; a++) { const b = conn[o + a] * 3; y[b] += ye[a * 3]; y[b + 1] += ye[a * 3 + 1]; y[b + 2] += ye[a * 3 + 2]; }
    }
  }
  const fx = L.fixed;
  for (let i = 0; i < y.length; i++) if (fx[i]) y[i] = 0;
}

/** Diagonal, Jacobi weight (from `omega` if given — for a stiffness that is Σ w K̂ the weight hardly depends on w, so
 *  shape optimisation measures it once and reuses it), work vectors. */
function finishLevel(L, omega) {
  const nd = L.nn * 3;
  L.ue = new Float64Array(24); L.ye = new Float64Array(24);
  L.diag = new Float64Array(nd);
  for (let e = 0; e < L.ne; e++) for (let a = 0; a < 24; a++) {
    if (L.skip && L.skip[e]) break;
    const v = L.w ? L.w[e] * L.K[a * 25] : L.Ke[e * 576 + a * 25];
    L.diag[L.conn[e * 8 + (a / 3 | 0)] * 3 + a % 3] += v;
  }
  if (!L.fixed) L.fixed = new Uint8Array(nd);
  let mean = 0, cnt = 0;
  for (let i = 0; i < nd; i++) if (!L.fixed[i] && L.diag[i] > 0) { mean += L.diag[i]; cnt++; }
  mean = cnt ? mean / cnt : 1;
  L.free = 0;
  for (let i = 0; i < nd; i++) {
    if (!(L.diag[i] > 1e-9 * mean)) L.fixed[i] = 1;     // a coarse dof that only touches clamped fine dofs
    if (L.fixed[i]) L.diag[i] = 1; else L.free++;
  }
  L.invDiag = new Float64Array(nd);
  for (let i = 0; i < nd; i++) L.invDiag[i] = L.fixed[i] ? 0 : 1 / L.diag[i];
  L.r = new Float64Array(nd); L.t = new Float64Array(nd);
  if (omega > 0) { L.omega = omega; return; }
  // Largest eigenvalue of D⁻¹A by a few power iterations (deterministic start) → Jacobi weight 4 / (3 λ).
  const x = new Float64Array(nd), y = new Float64Array(nd);
  let seed = 12345;
  for (let i = 0; i < nd; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; x[i] = L.fixed[i] ? 0 : seed / 0x7fffffff - 0.5; }
  let lam = 1;
  for (let it = 0, nit = L.w ? 8 : 12; it < nit; it++) {
    applyOp(L, x, y);
    let num = 0, den = 0;
    for (let i = 0; i < nd; i++) { y[i] *= L.invDiag[i]; num += y[i] * y[i]; den += x[i] * x[i]; }
    lam = Math.sqrt(num / (den || 1));
    const s = 1 / (Math.sqrt(num) || 1);
    for (let i = 0; i < nd; i++) x[i] = y[i] * s;
  }
  L.omega = 4 / (3 * lam * 1.05);
}

function coarsen(F, el, omega) {
  const cx = (F.cx + 1) >> 1, cy = (F.cy + 1) >> 1, cz = (F.cz + 1) >> 1;
  const FNX = F.cx + 1, FNY = F.cy + 1, NX = cx + 1, NY = cy + 1, NZ = cz + 1;
  const cellMap = new Int32Array(cx * cy * cz).fill(-1), cells = [], child = [];
  for (let e = 0; e < F.ne; e++) {
    const c = F.cell[e], i = c % F.cx, j = ((c / F.cx) | 0) % F.cy, k = (c / (F.cx * F.cy)) | 0;
    const C = (i >> 1) + cx * ((j >> 1) + cy * (k >> 1));
    let id = cellMap[C];
    if (id < 0) { id = cellMap[C] = cells.length; cells.push(C); for (let o = 0; o < 8; o++) child.push(-1); }
    child[id * 8 + (i & 1) + 2 * (j & 1) + 4 * (k & 1)] = e;
  }
  const ne = cells.length, nodeMap = new Int32Array(NX * NY * NZ).fill(-1), conn = new Int32Array(ne * 8), nodeGrid = [];
  for (let e = 0; e < ne; e++) {
    const C = cells[e], i = C % cx, j = ((C / cx) | 0) % cy, k = (C / (cx * cy)) | 0;
    for (let a = 0; a < 8; a++) {
      const gi = (i + (a & 1)) + NX * ((j + ((a >> 1) & 1)) + NY * (k + (a >> 2)));
      if (nodeMap[gi] < 0) { nodeMap[gi] = nodeGrid.length; nodeGrid.push(gi); }
      conn[e * 8 + a] = nodeMap[gi];
    }
  }
  // Prolongation: each fine node from ≤ 8 coarse nodes.
  const pIdx = new Int32Array(F.nn * 8).fill(-1), pW = new Float64Array(F.nn * 8);
  for (let n = 0; n < F.nn; n++) {
    const gi = F.nodeGrid[n], i = gi % FNX, j = ((gi / FNX) | 0) % FNY, k = (gi / (FNX * FNY)) | 0;
    const ni = 1 + (i & 1), nj = 1 + (j & 1), nk = 1 + (k & 1), wi = 1 / ni, wj = 1 / nj, wk = 1 / nk;
    let m = 0;
    for (let c = 0; c < nk; c++) for (let b = 0; b < nj; b++) for (let a = 0; a < ni; a++) {
      const cn = nodeMap[((i >> 1) + a) + NX * (((j >> 1) + b) + NY * ((k >> 1) + c))];
      if (cn < 0) throw new Error("fea: prolongation hit an inactive coarse node");
      pIdx[n * 8 + m] = cn; pW[n * 8 + m] = wi * wj * wk; m++;
    }
  }
  // Galerkin element matrices: K_C = Σ_children Pᵀ K_child P (fixed fine dofs masked out of the child first).
  const Ke = new Float32Array(ne * 576), acc = new Float64Array(576), tmp = new Float64Array(576), kc = new Float64Array(576);
  const skip = F.w ? F.skip : null;
  for (let e = 0; e < ne; e++) {
    acc.fill(0);
    for (let o = 0; o < 8; o++) {
      const fe = child[e * 8 + o];
      if (fe < 0 || (skip && skip[fe])) continue;
      let masked = false;
      for (let a = 0; a < 8 && !masked; a++) { const b = F.conn[fe * 8 + a] * 3; if (F.fixed[b] || F.fixed[b + 1] || F.fixed[b + 2]) masked = true; }
      if (F.w && !masked) {
        const w = F.w[fe], M = el.M[o];
        for (let q = 0; q < 576; q++) acc[q] += w * M[q];
        continue;
      }
      for (let q = 0; q < 576; q++) kc[q] = F.w ? F.w[fe] * F.K[q] : F.Ke[fe * 576 + q];
      if (masked) for (let a = 0; a < 24; a++) {
        if (!F.fixed[F.conn[fe * 8 + (a / 3 | 0)] * 3 + a % 3]) continue;
        for (let q = 0; q < 24; q++) { kc[a * 24 + q] = 0; kc[q * 24 + a] = 0; }
      }
      addGalerkin(acc, kc, 0, PN[o], tmp);
    }
    for (let i = 0; i < 24; i++) for (let j = i; j < 24; j++) {
      const m = 0.5 * (acc[i * 24 + j] + acc[j * 24 + i]);
      Ke[e * 576 + i * 24 + j] = m; Ke[e * 576 + j * 24 + i] = m;
    }
  }
  const L = { cx, cy, cz, ne, cell: Int32Array.from(cells), conn, nn: nodeGrid.length, nodeGrid: Int32Array.from(nodeGrid), Ke, pIdx, pW };
  finishLevel(L, omega);
  return L;
}

function denseFactor(L) {
  const nd = L.nn * 3, map = new Int32Array(nd).fill(-1);
  let m = 0;
  for (let i = 0; i < nd; i++) if (!L.fixed[i]) map[i] = m++;
  const A = new Float64Array(m * m);
  for (let e = 0; e < L.ne; e++) for (let a = 0; a < 24; a++) {
    const I = map[L.conn[e * 8 + (a / 3 | 0)] * 3 + a % 3]; if (I < 0) continue;
    for (let b = 0; b < 24; b++) {
      const J = map[L.conn[e * 8 + (b / 3 | 0)] * 3 + b % 3]; if (J < 0) continue;
      A[I * m + J] += L.Ke[e * 576 + a * 24 + b];
    }
  }
  let maxd = 0;
  for (let i = 0; i < m; i++) maxd = Math.max(maxd, A[i * m + i]);
  for (let j = 0; j < m; j++) {           // Cholesky, lower triangle in place
    let d = A[j * m + j];
    for (let k = 0; k < j; k++) d -= A[j * m + k] * A[j * m + k];
    if (!(d > 1e-12 * maxd)) { d = maxd; }  // a floppy coarse mode: pin it (only a preconditioner)
    const ljj = Math.sqrt(d);
    A[j * m + j] = ljj;
    for (let i = j + 1; i < m; i++) {
      let s = A[i * m + j];
      for (let k = 0; k < j; k++) s -= A[i * m + k] * A[j * m + k];
      A[i * m + j] = s / ljj;
    }
  }
  L.chol = { A, m, map, y: new Float64Array(m) };
}

function denseSolve(L, b, x) {
  const { A, m, map, y } = L.chol;
  x.fill(0);
  for (let i = 0; i < b.length; i++) if (map[i] >= 0) y[map[i]] = b[i];
  for (let i = 0; i < m; i++) { let s = y[i]; for (let k = 0; k < i; k++) s -= A[i * m + k] * y[k]; y[i] = s / A[i * m + i]; }
  for (let i = m - 1; i >= 0; i--) { let s = y[i]; for (let k = i + 1; k < m; k++) s -= A[k * m + i] * y[k]; y[i] = s / A[i * m + i]; }
  for (let i = 0; i < b.length; i++) if (map[i] >= 0) x[i] = y[map[i]];
}

const NU_SMOOTH = 2;         // Jacobi sweeps before and after each coarse correction
function vcycle(levels, l, b, x) {
  const L = levels[l];
  if (L.chol) { denseSolve(L, b, x); return; }
  const n = b.length, r = L.r, t = L.t, inv = L.invDiag, om = L.omega, nus = L.nu || NU_SMOOTH;
  for (let i = 0; i < n; i++) x[i] = om * inv[i] * b[i];
  for (let s = 1; s < nus; s++) { applyOp(L, x, t); for (let i = 0; i < n; i++) x[i] += om * inv[i] * (b[i] - t[i]); }
  applyOp(L, x, t);
  for (let i = 0; i < n; i++) r[i] = b[i] - t[i];
  const C = levels[l + 1], bc = C.b || (C.b = new Float64Array(C.nn * 3)), xc = C.x || (C.x = new Float64Array(C.nn * 3));
  bc.fill(0);
  for (let f = 0; f < L.nn; f++) for (let m = 0; m < 8; m++) {
    const cn = C.pIdx[f * 8 + m]; if (cn < 0) break;
    const w = C.pW[f * 8 + m];
    bc[cn * 3] += w * r[f * 3]; bc[cn * 3 + 1] += w * r[f * 3 + 1]; bc[cn * 3 + 2] += w * r[f * 3 + 2];
  }
  for (let i = 0; i < bc.length; i++) if (C.fixed[i]) bc[i] = 0;
  vcycle(levels, l + 1, bc, xc);
  for (let f = 0; f < L.nn; f++) for (let m = 0; m < 8; m++) {
    const cn = C.pIdx[f * 8 + m]; if (cn < 0) break;
    const w = C.pW[f * 8 + m];
    x[f * 3] += w * xc[cn * 3]; x[f * 3 + 1] += w * xc[cn * 3 + 1]; x[f * 3 + 2] += w * xc[cn * 3 + 2];
  }
  for (let i = 0; i < n; i++) if (L.fixed[i]) x[i] = 0;
  for (let s = 0; s < nus; s++) { applyOp(L, x, t); for (let i = 0; i < n; i++) x[i] += om * inv[i] * (b[i] - t[i]); }
}

// ---------------------------------------------------------------------------------------------- helpers

export function triList(t) { return t == null ? [] : typeof t === "number" ? [t] : Array.from(t); }

/** Compact node ids (filtered by `ok`) within `radius` of any of the triangles. */
export function nodesNear(pos, tris, g, nodeMap, radius, ok) {
  const { nx, ny, nz, v, origin } = g, NX = nx + 1, NY = ny + 1, NZ = nz + 1, nt = (pos.length / 9) | 0;
  const hit = new Set(), q = [0, 0, 0], r2 = radius * radius;
  for (const t of tris) {
    if (!(t >= 0 && t < nt)) continue;
    const p = t * 9, lo = [0, 0, 0], hi = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const mn = Math.min(pos[p + k], pos[p + 3 + k], pos[p + 6 + k]) - radius, mx = Math.max(pos[p + k], pos[p + 3 + k], pos[p + 6 + k]) + radius;
      const N = k === 0 ? NX : k === 1 ? NY : NZ;
      lo[k] = Math.max(0, Math.ceil((mn - origin[k]) / v)); hi[k] = Math.min(N - 1, Math.floor((mx - origin[k]) / v));
    }
    for (let k = lo[2]; k <= hi[2]; k++) for (let j = lo[1]; j <= hi[1]; j++) for (let i = lo[0]; i <= hi[0]; i++) {
      const cn = nodeMap[i + NX * (j + NY * k)];
      if (cn < 0 || hit.has(cn) || (ok && !ok(cn))) continue;
      const x = origin[0] + i * v, y = origin[1] + j * v, z = origin[2] + k * v;
      closestPointOnTriangle(x, y, z, pos, p, q);
      if ((q[0] - x) ** 2 + (q[1] - y) ** 2 + (q[2] - z) ** 2 <= r2) hit.add(cn);
    }
  }
  return Int32Array.from(hit).sort();
}

function vonMises(s) {
  const a = s[0] - s[1], b = s[1] - s[2], c = s[2] - s[0];
  return Math.sqrt(0.5 * (a * a + b * b + c * c) + 3 * (s[3] * s[3] + s[4] * s[4] + s[5] * s[5]));
}

function times(x) {
  if (x >= 10) return "more than 10×";
  if (x >= 3) return `about ${Math.round(x)}×`;
  return `about ${x.toFixed(1)}×`;
}
function mm(x) {
  if (x < 0.05) return "less than 0.1 mm";
  if (x < 10) return `about ${x.toFixed(1)} mm`;
  return `about ${Math.round(x)} mm`;
}

function emptyResult(g, frac, words, warnings, stats, nv) {
  const solid = new Uint8Array(g ? g.n : 0);
  if (g) for (let i = 0; i < g.n; i++) solid[i] = frac[i] >= FILL_MIN ? 1 : 0;
  let ns = 0; for (let i = 0; i < solid.length; i++) ns += solid[i];
  return {
    grid: g ? { dims: [g.nx, g.ny, g.nz], origin: g.origin.slice(), h: g.v, solid, fill: frac } : null,
    voxelIndex: new Int32Array(0), vonMises: new Float32Array(ns),
    displacement: new Float32Array(g ? (g.nx + 1) * (g.ny + 1) * (g.nz + 1) * 3 : 0),
    maxStress: 0, maxDisplacement: 0, safetyFactor: Infinity, layerSafetyFactor: Infinity, weakest: null,
    vertexStress: new Float32Array(nv), vertexDisplacement: new Float32Array(nv * 3),
    // empty: no test ran (nothing held, nothing pushed, or the push sits on the held part), so there are no numbers to show
    summary: { holds: false, words }, warnings, stats, empty: true,
  };
}

// ---------------------------------------------------------------------------------------------- reusable steps
// solveStrength is built from these; topo.js (shape optimisation) reuses them with a stiffness that changes per solve.

/** The element for Poisson's ratio nu plus its 8 child-octant Galerkin blocks (for coarsening a w·K̂ level). */
export function elementWithGalerkin(nu) {
  const el = hexElement(nu);
  if (!el.M) el.M = PN.map((P) => { const m = new Float64Array(576), t = new Float64Array(576); addGalerkin(m, el.K, 0, P, t); return m; });
  return el;
}

/**
 * Steps 2–4 of the check on a voxelised part: elements, face-connected pieces (those not touching a hold are left out,
 * with a warning), level-0 mesh, supports and the load vector f (N). Returns the problem, or { empty: true, words,
 * warnings } when there is nothing to solve (warnings: the list to report, which is sometimes a fresh one).
 */
export function setupProblem(positions, g, frac, h, { fixed = [], loads = [], gravity = false, material = MATERIALS[0] } = {}, warnings = [], stats = {}) {
  const nu = material.nu ?? 0.35;
  const { nx, ny, nz } = g, N = g.n, sxy = nx * ny, NX = nx + 1, NY = ny + 1, NN = NX * NY * (nz + 1);

  // 2. elements and pieces (face-connected)
  const elemOf = new Int32Array(N).fill(-1), cells = [];
  for (let i = 0; i < N; i++) if (frac[i] >= FILL_MIN) { elemOf[i] = cells.length; cells.push(i); }
  const nAll = cells.length;
  stats.voxels = nAll;
  if (nAll === 0)
    return { empty: true, words: "There's nothing solid to check: the part is too thin or not closed.",
      warnings: ["The part came out empty: it may be thinner than the voxels or not a closed shape."] };
  const comp = new Int32Array(nAll).fill(-1), stack = [];
  let ncomp = 0;
  for (let s = 0; s < nAll; s++) {
    if (comp[s] >= 0) continue;
    comp[s] = ncomp; stack.push(s);
    while (stack.length) {
      const e = stack.pop(), c = cells[e], i = c % nx, j = ((c / nx) | 0) % ny, k = (c / sxy) | 0;
      const nb = [i > 0 ? c - 1 : -1, i < nx - 1 ? c + 1 : -1, j > 0 ? c - nx : -1, j < ny - 1 ? c + nx : -1, k > 0 ? c - sxy : -1, k < nz - 1 ? c + sxy : -1];
      for (const d of nb) { if (d < 0) continue; const f = elemOf[d]; if (f >= 0 && comp[f] < 0) { comp[f] = ncomp; stack.push(f); } }
    }
    ncomp++;
  }
  // all-element node map (grid node → index) to find supports before pieces are chosen
  const gridNode = (c, a) => (c % nx + (a & 1)) + NX * ((((c / nx) | 0) % ny + ((a >> 1) & 1)) + NY * (((c / sxy) | 0) + (a >> 2)));
  const allNode = new Int32Array(NN).fill(-1), allNodeGrid = [];
  for (let e = 0; e < nAll; e++) for (let a = 0; a < 8; a++) {
    const gi = gridNode(cells[e], a);
    if (allNode[gi] < 0) { allNode[gi] = allNodeGrid.length; allNodeGrid.push(gi); }
  }
  const fixedTris = fixed.flatMap((s) => triList(s));
  let fixedNodes = nodesNear(positions, fixedTris, g, allNode, 0.6 * h);
  if (fixedTris.length && fixedNodes.length === 0) fixedNodes = nodesNear(positions, fixedTris, g, allNode, 1.0 * h);
  if (fixedNodes.length === 0)
    return { empty: true, words: "It needs something to hold it still: tap the faces that are screwed, glued or resting on something.",
      warnings: [fixedTris.length ? "The held-still faces you picked don't touch the solid part." : "Nothing is held still yet, so the part would just fly away."] };
  const isFixedAll = new Uint8Array(allNodeGrid.length);
  for (const n of fixedNodes) isFixedAll[n] = 1;
  const compFixed = new Uint8Array(ncomp);
  for (let e = 0; e < nAll; e++) {
    if (compFixed[comp[e]]) continue;
    for (let a = 0; a < 8; a++) if (isFixedAll[allNode[gridNode(cells[e], a)]]) { compFixed[comp[e]] = 1; break; }
  }
  let floating = 0;
  for (let c = 0; c < ncomp; c++) if (!compFixed[c]) floating++;
  if (floating > 0) warnings.push(floating === 1
    ? "One piece isn't joined to the part that is held still, so it would fall off. It was left out of the check."
    : `${floating} pieces aren't joined to the part that is held still, so they would fall off. They were left out of the check.`);

  // 3. level 0 (solved elements only)
  const sel = [];
  for (let e = 0; e < nAll; e++) if (compFixed[comp[e]]) sel.push(e);
  const ne = sel.length, nodeMap = new Int32Array(NN).fill(-1), nodeGrid = [], conn = new Int32Array(ne * 8);
  const w = new Float64Array(ne), cell0 = new Int32Array(ne);
  const incident = [];
  for (let q = 0; q < ne; q++) {
    const c = cells[sel[q]];
    cell0[q] = c; w[q] = frac[c];
    for (let a = 0; a < 8; a++) {
      const gi = gridNode(c, a);
      if (nodeMap[gi] < 0) { nodeMap[gi] = nodeGrid.length; nodeGrid.push(gi); incident.push(0); }
      conn[q * 8 + a] = nodeMap[gi]; incident[nodeMap[gi]]++;
    }
  }
  const nn = nodeGrid.length, ndof = nn * 3;
  const el = elementWithGalerkin(nu);
  const fixedDof = new Uint8Array(ndof);
  let nFixedNodes = 0;
  for (const n of fixedNodes) {
    const m = nodeMap[allNodeGrid[n]];
    if (m >= 0) { fixedDof[m * 3] = fixedDof[m * 3 + 1] = fixedDof[m * 3 + 2] = 1; nFixedNodes++; }
  }

  // 4. loads (N, spread evenly over the surface nodes near each load's triangles)
  const f = new Float64Array(ndof);
  const surface = (m) => incident[m] < 8;
  const nodeFill = new Float64Array(nn);
  for (let q = 0; q < ne; q++) for (let a = 0; a < 8; a++) nodeFill[conn[q * 8 + a]] += w[q];
  let totalLoad = 0, lostLoad = 0, clampedLoad = 0;
  const loadNodes = [];
  for (const ld of loads) {
    const F = ld.force || [0, 0, 0], mag = Math.hypot(F[0], F[1], F[2]);
    loadNodes.push(null);
    if (!(mag > 0)) continue;
    totalLoad += mag;
    const tris = triList(ld.triangles);
    let nodes = nodesNear(positions, tris, g, nodeMap, 0.6 * h, surface);
    if (nodes.length === 0) nodes = nodesNear(positions, tris, g, nodeMap, 1.2 * h, surface);
    if (nodes.length === 0) {
      // On a piece that was left out, or not touching the part at all.
      const anyNode = nodesNear(positions, tris, g, allNode, 1.2 * h);
      lostLoad += mag;
      warnings.push(anyNode.length ? "A load sits on a piece that isn't held still, so it was left out."
        : "One load isn't touching the part, so it was left out.");
      continue;
    }
    loadNodes[loadNodes.length - 1] = nodes;
    // Each node carries the share of the surface it stands for: on a flat face that is ¼ of each of its (up to 4)
    // cube faces, so weighting by the filled cubes around it gives the textbook "consistent" nodal loads and no fake
    // hot spots at the edges of the loaded patch.
    let wsum = 0, onFixed = 0;
    for (const m of nodes) wsum += nodeFill[m];
    for (const m of nodes) {
      const s = nodeFill[m] / wsum;
      if (fixedDof[m * 3]) { onFixed += s; continue; }
      for (let c = 0; c < 3; c++) f[m * 3 + c] += F[c] * s;
    }
    clampedLoad += mag * onFixed;
  }
  if (totalLoad > 0 && clampedLoad > 0.5 * totalLoad)
    warnings.push("A load presses right where the part is held still, so it can hardly bend anything there.");
  const gvec = gravity === true ? [0, 0, -9.81] : Array.isArray(gravity) ? gravity : null;
  if (gvec) {
    const rho = (material.densityGcm3 || 1) * 1e-6;          // kg/mm³
    for (let q = 0; q < ne; q++) {
      const m = rho * h * h * h * w[q] / 8;
      for (let a = 0; a < 8; a++) { const b = conn[q * 8 + a] * 3; f[b] += m * gvec[0]; f[b + 1] += m * gvec[1]; f[b + 2] += m * gvec[2]; }
    }
  }
  for (let i = 0; i < ndof; i++) if (fixedDof[i]) f[i] = 0;
  let fnorm = 0;
  for (let i = 0; i < ndof; i++) fnorm += f[i] * f[i];
  fnorm = Math.sqrt(fnorm);
  stats.dofs = ndof - nFixedNodes * 3;
  if (!(fnorm > 0))
    return { empty: true, warnings, words: totalLoad > 0 && lostLoad < totalLoad ? "The load sits right on the held-still part, so nothing bends."
      : "Nothing is pushing or pulling on it yet: add a load (a 1 kg weight is about 10 N)." };
  return { nx, ny, nz, N, sxy, NX, NY, NN, cells, nAll, sel, ne, nodeMap, nodeGrid: Int32Array.from(nodeGrid), conn, w, cell0,
    incident, nn, ndof, el, fixedDof, fixedNodes, allNode, allNodeGrid, f, loadNodes, totalLoad, lostLoad };
}

/** Step 5a: the multigrid hierarchy over level 0. omegas: Jacobi weights to reuse per level (skips power iteration). */
export function buildLevels(L0, el, { NX, NY, stencil = true, coarseFree = 700, omegas = null, smooth = null, reuse = null } = {}) {
  if (stencil && !L0.asm) buildStencil(L0, NX, NY);
  finishLevel(L0, omegas ? omegas[0] : undefined);
  if (reuse && reuse.levels.length > 1 && reuse.levels[0] === L0) {
    // keep the coarse levels of an earlier, similar stiffness: still a symmetric positive preconditioner, just a
    // slightly less exact one, for a fraction of the set-up
    if (smooth) L0.nu = Array.isArray(smooth) ? smooth[0] : smooth;
    return { levels: reuse.levels, top: reuse.top, omegas: reuse.omegas };
  }
  const levels = [L0];
  while (levels[levels.length - 1].free > coarseFree && levels.length < 12) {
    const F = levels[levels.length - 1];
    if (F.cx === 1 && F.cy === 1 && F.cz === 1) break;
    levels.push(coarsen(F, el, omegas ? omegas[levels.length] : undefined));
  }
  let top = levels[levels.length - 1];
  if (levels.length === 1) {           // tiny problem: make a dense level of it
    const Ke = new Float32Array(L0.ne * 576);
    for (let q = 0; q < L0.ne; q++) for (let k = 0; k < 576; k++) Ke[q * 576 + k] = L0.w[q] * el.K[k];
    top = { ...L0, w: null, Ke };
  }
  denseFactor(top);
  if (smooth) levels.forEach((L, l) => { L.nu = Array.isArray(smooth) ? smooth[Math.min(l, smooth.length - 1)] : smooth; });
  return { levels, top, omegas: levels.map((L) => L.omega) };
}

/**
 * Step 5b: conjugate gradients on levels[0] preconditioned by one V-cycle, from the start u (warm start: pass the
 * previous answer; it is zeroed on fixed dofs). Stops when |r| < tol |b|. onIter(rel, it) after every step.
 */
export function pcgSolve(levels, top, b, u, { tol = 1e-6, maxIter = 3000, onIter, energyTol = 0 } = {}) {
  const L0 = levels[0], ndof = b.length;
  const r = Float64Array.from(b), z = new Float64Array(ndof), p = new Float64Array(ndof), Ap = new Float64Array(ndof);
  let warm = false;
  for (let i = 0; i < ndof; i++) { if (L0.fixed[i]) u[i] = 0; else if (u[i] !== 0) warm = true; }
  let bnorm = 0;
  for (let i = 0; i < ndof; i++) bnorm += b[i] * b[i];
  bnorm = Math.sqrt(bnorm);
  if (warm) {
    applyOp(L0, u, Ap);
    let rr = 0;
    for (let i = 0; i < ndof; i++) { r[i] = b[i] - Ap[i]; rr += r[i] * r[i]; }
    const rel0 = Math.sqrt(rr) / bnorm;
    if (rel0 < tol) return { it: 0, rel: rel0, converged: true, broke: false };
  }
  const precond = levels.length === 1 ? (rr, zz) => denseSolve(top, rr, zz) : (rr, zz) => vcycle(levels, 0, rr, zz);
  precond(r, z);
  p.set(z);
  let rz = 0;
  for (let i = 0; i < ndof; i++) rz += r[i] * z[i];
  let it = 0, rel = 1, converged = false, broke = false;
  // energyTol > 0: stop instead when a step changes the energy bᵀu by less than energyTol of it (each CG step lowers
  // the energy error by alpha·rᵀz, so this tracks the compliance — what shape optimisation needs — not the residual,
  // which stiff patches next to soft ones keep large long after the displacements have settled)
  let bu = 0;
  if (energyTol > 0) for (let i = 0; i < ndof; i++) bu += b[i] * u[i];
  for (it = 0; it < maxIter; it++) {
    applyOp(L0, p, Ap);
    let pAp = 0;
    for (let i = 0; i < ndof; i++) pAp += p[i] * Ap[i];
    if (!(pAp > 0)) { broke = true; break; }
    const alpha = rz / pAp;
    let rr = 0;
    for (let i = 0; i < ndof; i++) { u[i] += alpha * p[i]; r[i] -= alpha * Ap[i]; rr += r[i] * r[i]; }
    rel = Math.sqrt(rr) / bnorm;
    if (onIter) onIter(rel, it);
    if (energyTol > 0) {
      let bp = 0;
      for (let i = 0; i < ndof; i++) bp += b[i] * p[i];
      bu += alpha * bp;
      if (alpha * rz < energyTol * Math.abs(bu)) { converged = true; it++; break; }
    } else if (rel < tol) { converged = true; it++; break; }
    precond(r, z);
    let rzNew = 0;
    for (let i = 0; i < ndof; i++) rzNew += r[i] * z[i];
    const beta = rzNew / rz;
    rz = rzNew;
    for (let i = 0; i < ndof; i++) p[i] = z[i] + beta * p[i];
  }
  return { it, rel, converged, broke };
}

// ---------------------------------------------------------------------------------------------- the check

/** See CONTRACTS-style description at the top of this file. */
/** Split each triangle into 4^k smaller ones (midpoints) until its longest edge is under `maxEdge`, at most
 *  `maxTris` triangles in all (the split level is lowered until it fits). For display only: neighbours split to
 *  different levels leave T-junctions, harmless on the flat faces of the undeformed part. */
export function refineMesh(pos, maxEdge, maxTris = 300000) {
  const n = (pos.length / 9) | 0, lv = new Uint8Array(n);
  let total = 0;
  for (let t = 0; t < n; t++) {
    const p = t * 9;
    const e = Math.max(Math.hypot(pos[p + 3] - pos[p], pos[p + 4] - pos[p + 1], pos[p + 5] - pos[p + 2]),
      Math.hypot(pos[p + 6] - pos[p + 3], pos[p + 7] - pos[p + 4], pos[p + 8] - pos[p + 5]),
      Math.hypot(pos[p] - pos[p + 6], pos[p + 1] - pos[p + 7], pos[p + 2] - pos[p + 8]));
    lv[t] = Math.min(6, Math.max(0, Math.ceil(Math.log2(e / maxEdge))));
    total += 4 ** lv[t];
  }
  while (total > maxTris) {
    let top = 0; for (let t = 0; t < n; t++) top = Math.max(top, lv[t]);
    if (!top) break;
    total = 0;
    for (let t = 0; t < n; t++) { if (lv[t] === top) lv[t]--; total += 4 ** lv[t]; }
  }
  const out = new Float32Array(total * 9);
  let o = 0;
  const put = (a, b, c, k) => {
    if (k === 0) { out.set(a, o); out.set(b, o + 3); out.set(c, o + 6); o += 9; return; }
    const ab = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], bc = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2, (b[2] + c[2]) / 2],
      ca = [(c[0] + a[0]) / 2, (c[1] + a[1]) / 2, (c[2] + a[2]) / 2];
    put(a, ab, ca, k - 1); put(ab, b, bc, k - 1); put(ca, bc, c, k - 1); put(ab, bc, ca, k - 1);
  };
  for (let t = 0; t < n; t++) {
    const p = t * 9;
    put([pos[p], pos[p + 1], pos[p + 2]], [pos[p + 3], pos[p + 4], pos[p + 5]], [pos[p + 6], pos[p + 7], pos[p + 8]], lv[t]);
  }
  return out;
}

export function solveStrength(positions, opts = {}) {
  const T0 = now();
  const material = opts.material || MATERIALS[0];
  const { fixed = [], loads = [], gravity = false, maxIter = 3000, tol = 1e-6, onProgress } = opts;
  let shown = 0;
  const progress = (f) => {         // monotone 0 → 1
    f = Math.min(1, Math.max(shown, f));
    if (f === shown && f !== 1 && f !== 0) return;
    shown = f;
    if (onProgress) try { onProgress(f); } catch { /* the UI's problem, not the solver's */ }
  };
  const warnings = [], E = material.E;
  const nv = (positions.length / 3) | 0;
  const stats = { voxels: 0, dofs: 0, iterations: 0, ms: 0, levels: 0, h: 0, msVoxels: 0, msSetup: 0, msSolve: 0, msPost: 0 };

  // 1. voxel size and grid
  if (!(positions && positions.length >= 9))
    return emptyResult(null, null, "There's no part to check yet.", ["The part is empty."], stats, nv);
  const bb = bounds(positions);
  const bboxVol = bb.size[0] * bb.size[1] * bb.size[2];
  let V = Math.abs(volume(positions));
  if (!(V > 0) || V > bboxVol * 1.01) V = bboxVol * 0.3;
  let h = opts.voxel > 0 ? opts.voxel : Math.cbrt(V / TARGET_VOXELS);
  const minH = Math.cbrt(((bb.size[0] + 1e-9) * (bb.size[1] + 1e-9) * (bb.size[2] + 1e-9)) / MAX_NODES_GRID);
  if (h < minH) h = minH;
  let vox = buildVoxels(positions, h);
  if (!(opts.voxel > 0) && vox.count > 0 && (vox.count < 0.5 * TARGET_VOXELS || vox.count > 2 * TARGET_VOXELS)) {
    h = Math.max(minH, h * Math.cbrt(vox.count / TARGET_VOXELS));
    vox = buildVoxels(positions, h);
  }
  let guard = 0;
  while (vox.count > MAX_VOXELS && guard++ < 4) {
    h *= Math.cbrt(vox.count / (0.9 * MAX_VOXELS));
    vox = buildVoxels(positions, h);
    if (opts.voxel > 0 && guard === 1) warnings.push("Used bigger voxels to keep it quick, so tiny details are smoothed over.");
  }
  const { g, frac } = vox;
  stats.h = h;
  if (vox.badRays > 0) warnings.push("The model has small gaps in its surface; they were patched over for this check.");
  stats.msVoxels = now() - T0;
  progress(0.1);
  const P = setupProblem(positions, g, frac, h, { fixed, loads, gravity, material }, warnings, stats);
  if (P.empty) { stats.ms = now() - T0; return emptyResult(g, frac, P.words, P.warnings, stats, nv); }
  const { nx, ny, nz, N, sxy, NX, NY, NN, cells, nAll, sel, ne, nodeMap, nodeGrid, conn, w, cell0, nn, ndof, el, fixedDof, f } = P;

  // 5. multigrid hierarchy + PCG.  Solve A u = f / (E h) with A = Σ w K̂ (dimensionless).
  const T1 = now();
  const L0 = { cx: nx, cy: ny, cz: nz, ne, cell: cell0, conn, nn, nodeGrid, K: el.K, w, fixed: fixedDof };
  const { levels, top } = buildLevels(L0, el, { NX, NY, stencil: !opts._noStencil });
  stats.levels = levels.length;
  stats.msSetup = now() - T1;
  progress(0.2);

  const T2 = now();
  const scale = 1 / (E * h);
  const b = new Float64Array(ndof);
  for (let i = 0; i < ndof; i++) b[i] = f[i] * scale;
  const u = new Float64Array(ndof);
  const logTol = Math.log(tol);
  const sol = pcgSolve(levels, top, b, u, { tol, maxIter, energyTol: opts.energyTol > 0 ? opts.energyTol : 0,
    onIter: (rel) => progress(0.2 + 0.75 * Math.min(1, Math.log(Math.max(rel, 1e-300)) / logTol)) });
  const { it, rel, converged, broke } = sol;
  stats.iterations = it;
  stats.residual = rel;
  stats.msSolve = now() - T2;
  if (!converged && (broke || rel > 1e-3)) warnings.push("The maths didn't settle, so these numbers can't be trusted. Hold it still in more places, or try again.");
  else if (!converged) warnings.push("The maths didn't fully settle, so treat the numbers as rough.");

  // 6. stresses
  const T3 = now();
  const sScale = E / h;
  const vmEl = new Float64Array(ne), szEl = new Float64Array(ne), ue = new Float64Array(24), sg = new Float64Array(6);
  const touchesFixed = new Uint8Array(ne);
  for (let q = 0; q < ne; q++) {
    for (let a = 0; a < 8; a++) {
      const bb3 = conn[q * 8 + a] * 3;
      ue[a * 3] = u[bb3]; ue[a * 3 + 1] = u[bb3 + 1]; ue[a * 3 + 2] = u[bb3 + 2];
      if (fixedDof[bb3]) touchesFixed[q] = 1;
    }
    let vm = 0, sz = -Infinity;
    for (let gp = 0; gp < 9; gp++) {
      const S = gp === 8 ? el.Sc : el.Sg, so = gp === 8 ? 0 : gp * 144;
      for (let i = 0; i < 6; i++) { let s = 0; for (let j = 0; j < 24; j++) s += S[so + i * 24 + j] * ue[j]; sg[i] = s * sScale; }
      vm = Math.max(vm, vonMises(sg)); sz = Math.max(sz, sg[2]);
    }
    vmEl[q] = vm; szEl[q] = sz;
  }
  // Weakest spot: ignore voxels clamped by the support itself (an ideal rigid wall makes a fake hot spot there).
  let wq = -1, wqz = -1;
  for (let pass = 0; pass < 2 && wq < 0; pass++) for (let q = 0; q < ne; q++) {
    if (pass === 0 && touchesFixed[q]) continue;
    if (wq < 0 || vmEl[q] > vmEl[wq]) wq = q;
    if (wqz < 0 || szEl[q] > szEl[wqz]) wqz = q;
  }
  const maxStress = vmEl[wq];
  const centre = (c) => [g.origin[0] + (c % nx + 0.5) * h, g.origin[1] + (((c / nx) | 0) % ny + 0.5) * h, g.origin[2] + (((c / sxy) | 0) + 0.5) * h];
  const weakest = { at: centre(cell0[wq]), stress: maxStress };
  const Y = material.yieldMPa;
  const safetyFactor = maxStress > 0 ? Y / maxStress : Infinity;
  let layerSafetyFactor = Infinity;
  if (material.fdm && material.fdmLayerFactor && szEl[wqz] > 0) layerSafetyFactor = (Y * material.fdmLayerFactor) / szEl[wqz];
  const limitSF = Math.min(safetyFactor, layerSafetyFactor);
  // only when the layers are what limits it (the number the words use) — otherwise the warning confuses
  if (material.fdm && material.fdmLayerFactor && layerSafetyFactor < safetyFactor && szEl[wqz] > 0.25 * maxStress)
    warnings.push(`Here the load pulls the printed layers apart. FDM prints are weaker between layers (about ${Math.round(material.fdmLayerFactor * 100)} % as strong), so this was counted. Printing it lying another way could make it stronger.`);

  // outputs on the grid
  const solid = new Uint8Array(N), voxelIndex = Int32Array.from(cells), vonMisesOut = new Float32Array(nAll);
  const vmGridIdx = new Int32Array(N).fill(-1);
  for (let e = 0; e < nAll; e++) solid[cells[e]] = 1;
  for (let q = 0; q < ne; q++) { vonMisesOut[sel[q]] = vmEl[q]; vmGridIdx[cell0[q]] = q; }
  const displacement = new Float32Array(NN * 3);
  let maxDisp = 0;
  for (let m = 0; m < nn; m++) {
    const gi = nodeGrid[m];
    displacement[gi * 3] = u[m * 3]; displacement[gi * 3 + 1] = u[m * 3 + 1]; displacement[gi * 3 + 2] = u[m * 3 + 2];
    const d = Math.hypot(u[m * 3], u[m * 3 + 1], u[m * 3 + 2]);
    if (d > maxDisp) maxDisp = d;
  }

  // per input vertex: stress from the voxels around it, displacement from the nodes around it
  const sampleVertices = (P) => {
  const nv = (P.length / 3) | 0;
  const vertexStress = new Float32Array(nv), vertexDisplacement = new Float32Array(nv * 3);
  for (let vi = 0; vi < nv; vi++) {
    const x = P[vi * 3], y = P[vi * 3 + 1], zz = P[vi * 3 + 2];
    // voxel-centred trilinear over solved voxels
    const gx = (x - g.origin[0]) / h - 0.5, gy = (y - g.origin[1]) / h - 0.5, gz = (zz - g.origin[2]) / h - 0.5;
    const i0 = Math.floor(gx), j0 = Math.floor(gy), k0 = Math.floor(gz), fx = gx - i0, fy = gy - j0, fz = gz - k0;
    let sw = 0, sv = 0;
    for (let a = 0; a < 8; a++) {
      const i = i0 + (a & 1), j = j0 + ((a >> 1) & 1), k = k0 + (a >> 2);
      if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) continue;
      const q = vmGridIdx[i + nx * (j + ny * k)]; if (q < 0) continue;
      const wt = ((a & 1) ? fx : 1 - fx) * (((a >> 1) & 1) ? fy : 1 - fy) * ((a >> 2) ? fz : 1 - fz) + 1e-6;
      sw += wt; sv += wt * vmEl[q];
    }
    if (sw === 0) {     // nearest solved voxel within two voxels
      let best = Infinity;
      const ci = Math.round(gx), cj = Math.round(gy), ck = Math.round(gz);
      for (let k = ck - 2; k <= ck + 2; k++) for (let j = cj - 2; j <= cj + 2; j++) for (let i = ci - 2; i <= ci + 2; i++) {
        if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) continue;
        const q = vmGridIdx[i + nx * (j + ny * k)]; if (q < 0) continue;
        const d = (i - gx) ** 2 + (j - gy) ** 2 + (k - gz) ** 2;
        if (d < best) { best = d; sv = vmEl[q]; sw = 1; }
      }
    }
    vertexStress[vi] = sw > 0 ? sv / sw : 0;
    // node trilinear over solved nodes
    const nxf = (x - g.origin[0]) / h, nyf = (y - g.origin[1]) / h, nzf = (zz - g.origin[2]) / h;
    const a0 = Math.floor(nxf), b0 = Math.floor(nyf), c0 = Math.floor(nzf), ax = nxf - a0, ay = nyf - b0, az = nzf - c0;
    let tw = 0, dx = 0, dy = 0, dz = 0;
    for (let a = 0; a < 8; a++) {
      const i = a0 + (a & 1), j = b0 + ((a >> 1) & 1), k = c0 + (a >> 2);
      if (i < 0 || j < 0 || k < 0 || i > nx || j > ny || k > nz) continue;
      const m = nodeMap[i + NX * (j + NY * k)]; if (m < 0) continue;
      const wt = ((a & 1) ? ax : 1 - ax) * (((a >> 1) & 1) ? ay : 1 - ay) * ((a >> 2) ? az : 1 - az) + 1e-6;
      tw += wt; dx += wt * u[m * 3]; dy += wt * u[m * 3 + 1]; dz += wt * u[m * 3 + 2];
    }
    if (tw === 0) {
      let best = Infinity;
      const ci = Math.round(nxf), cj = Math.round(nyf), ck = Math.round(nzf);
      for (let k = ck - 2; k <= ck + 2; k++) for (let j = cj - 2; j <= cj + 2; j++) for (let i = ci - 2; i <= ci + 2; i++) {
        if (i < 0 || j < 0 || k < 0 || i > nx || j > ny || k > nz) continue;
        const m = nodeMap[i + NX * (j + NY * k)]; if (m < 0) continue;
        const d = (i - nxf) ** 2 + (j - nyf) ** 2 + (k - nzf) ** 2;
        if (d < best) { best = d; dx = u[m * 3]; dy = u[m * 3 + 1]; dz = u[m * 3 + 2]; tw = 1; }
      }
    }
    if (tw > 0) { vertexDisplacement[vi * 3] = dx / tw; vertexDisplacement[vi * 3 + 1] = dy / tw; vertexDisplacement[vi * 3 + 2] = dz / tw; }
  }
  return { vertexStress, vertexDisplacement };
  };
  const { vertexStress, vertexDisplacement } = sampleVertices(positions);
  // A finer copy of the mesh for showing the colours: a part made of a few big triangles (a plain L is 20) only
  // gets colours at its corners, so the stress gathering at an inside corner never shows.
  let display = null;
  if (opts.refine) {
    const D = refineMesh(positions, 1.5 * h, opts.refineMaxTriangles || 300000);
    const sm = sampleVertices(D);
    display = { positions: D, stress: sm.vertexStress, displacement: sm.vertexDisplacement };
  }

  // 7. words
  const size = Math.max(...bb.size);
  // A support that leaves a free swing/twist makes the linear system (nearly) singular: the answer comes out absurd
  // (thousands of part sizes) or CG breaks down. A real but overloaded part can bend a lot and still be "not floppy".
  const floppy = maxDisp > 20 * size || (broke && maxDisp > 0.05 * size);
  if (floppy) warnings.push("It can swing or twist almost freely: hold it still in more places (two screws, not one).");
  else if (maxDisp > 0.05 * size) warnings.push(`It bends a lot (${mm(maxDisp)}). Parts that bend this much behave differently, so the numbers are only a rough guide.`);
  if (material.brittle && limitSF < 2) warnings.push("Resin is brittle: it snaps rather than bends, so give it extra room.");
  const holds = limitSF >= 1.5 && !floppy;
  let words;
  if (limitSF >= 3) words = `Holds with room to spare: ${times(limitSF)} stronger than it needs to be.`;
  else if (limitSF >= 1.5) words = `Holds: ${times(limitSF)} stronger than it needs to be.`;
  else if (limitSF >= 1) words = `Too close to call: only ${times(limitSF)} as strong as it needs to be. Make it thicker near the red spot.`;
  else words = `Likely to break near the red spot: it needs to be ${times(1 / limitSF)} stronger.`;
  words += ` It bends ${mm(maxDisp)}.`;
  if (floppy) words = "It isn't held still enough: it could swing or twist. Hold it in more places (two screws, not one).";

  stats.msPost = now() - T3;
  stats.ms = now() - T0;
  progress(1);
  return {
    grid: { dims: [nx, ny, nz], origin: g.origin.slice(), h, solid, fill: frac },
    voxelIndex, vonMises: vonMisesOut, displacement,
    maxStress, maxDisplacement: maxDisp, safetyFactor, layerSafetyFactor, limitSafetyFactor: limitSF, weakest,
    vertexStress, vertexDisplacement, display,
    summary: { holds, words },
    warnings,
    stats,
  };
}
