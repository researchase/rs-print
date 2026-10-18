// Voxel inside/outside grid + sub-voxel inner distance field for RS Print's hollowing (hollow.js).
// Plain JS, no DOM: runs in a Web Worker and in Node. Units are mm. Positions are triangle soups (9 floats / triangle).
//
//   voxelize(pos, grid)        → { inside: Uint8Array, badRays }   winding-number fill along rays (robust to overlaps
//                                                                   and small holes: falls back to a 3-axis vote)
//   distanceField(pos, grid, inside) → { field: Float32Array, ft: Int32Array, cp: Float32Array, bandSlot: Int32Array }
//        field = distance (mm) from each voxel centre to the true mesh surface, + inside / − outside.
//        Computed as: exact closest points for the voxels on the inside/outside boundary ("band"), then a Euclidean
//        feature transform (Felzenszwalb & Huttenlocher, with argmin) carries each voxel's nearest band voxel, and the
//        distance is measured to THAT band voxel's exact closest point → sub-voxel accurate walls.

/** Make a grid description around the soup's bounds. */
export function makeGrid(min, max, voxel, pad = 2) {
  const v = voxel;
  const n = [0, 1, 2].map((k) => Math.max(1, Math.ceil((max[k] - min[k]) / v)) + 2 * pad);
  const origin = [0, 1, 2].map((k) => {
    const span = n[k] * v, mid = (min[k] + max[k]) / 2;
    return mid - span / 2;
  });
  return { nx: n[0], ny: n[1], nz: n[2], n: n[0] * n[1] * n[2], v, origin };
}

// Cyclic axis triples (a, b, ray axis c) keep the projected-area sign equal to the normal's c component.
const AXES = { 2: [0, 1, 2], 0: [1, 2, 0], 1: [2, 0, 1] };

function rayPass(pos, g, axis, votes) {
  const [a, b, c] = AXES[axis];
  const dims = [g.nx, g.ny, g.nz], strides = [1, g.nx, g.nx * g.ny];
  const na = dims[a], nb = dims[b], nc = dims[c];
  const v = g.v, oa = g.origin[a], ob = g.origin[b], oc = g.origin[c];
  // A tiny, irrational-looking offset of the ray positions keeps rays off edges/vertices of axis-aligned meshes.
  const offA = v * 0.000137911, offB = v * 0.000271433;
  let cap = 1 << 16, hc = new Int32Array(cap), hv = new Float32Array(cap), hs = new Int8Array(cap), nh = 0;
  const nt = (pos.length / 9) | 0;
  for (let t = 0; t < nt; t++) {
    const p = t * 9;
    const a0 = pos[p + a], b0 = pos[p + b], c0 = pos[p + c];
    const a1 = pos[p + 3 + a], b1 = pos[p + 3 + b], c1 = pos[p + 3 + c];
    const a2 = pos[p + 6 + a], b2 = pos[p + 6 + b], c2 = pos[p + 6 + c];
    const s = (a1 - a0) * (b2 - b0) - (b1 - b0) * (a2 - a0);
    if (!(Math.abs(s) > 1e-12)) continue;            // edge-on (or NaN): rays never cross it
    const sg = s > 0 ? 1 : -1;
    const ia0 = Math.max(0, Math.ceil((Math.min(a0, a1, a2) - oa - offA) / v - 0.5));
    const ia1 = Math.min(na - 1, Math.floor((Math.max(a0, a1, a2) - oa - offA) / v - 0.5));
    const ib0 = Math.max(0, Math.ceil((Math.min(b0, b1, b2) - ob - offB) / v - 0.5));
    const ib1 = Math.min(nb - 1, Math.floor((Math.max(b0, b1, b2) - ob - offB) / v - 0.5));
    for (let ib = ib0; ib <= ib1; ib++) {
      const y = ob + (ib + 0.5) * v + offB;
      for (let ia = ia0; ia <= ia1; ia++) {
        const x = oa + (ia + 0.5) * v + offA;
        // Edge functions, normalised by the triangle's orientation.
        const w0 = ((a1 - x) * (b2 - y) - (b1 - y) * (a2 - x)) * sg;
        const w1 = ((a2 - x) * (b0 - y) - (b2 - y) * (a0 - x)) * sg;
        const w2 = ((a0 - x) * (b1 - y) - (b0 - y) * (a1 - x)) * sg;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const sum = w0 + w1 + w2;
        if (!(sum > 0)) continue;
        if (nh === cap) {
          cap *= 2;
          const c2_ = new Int32Array(cap); c2_.set(hc); hc = c2_;
          const v2_ = new Float32Array(cap); v2_.set(hv); hv = v2_;
          const s2_ = new Int8Array(cap); s2_.set(hs); hs = s2_;
        }
        hc[nh] = ia + na * ib;
        hv[nh] = (w0 * c0 + w1 * c1 + w2 * c2) / sum;
        hs[nh] = sg;
        nh++;
      }
    }
  }
  // Counting sort of hits by column.
  const ncol = na * nb, start = new Int32Array(ncol + 1);
  for (let i = 0; i < nh; i++) start[hc[i] + 1]++;
  for (let i = 0; i < ncol; i++) start[i + 1] += start[i];
  const fill = start.slice(0, ncol), ord = new Int32Array(nh);
  for (let i = 0; i < nh; i++) ord[fill[hc[i]]++] = i;
  let bad = 0;
  const vals = [], sgs = [];
  for (let col = 0; col < ncol; col++) {
    const s0 = start[col], s1 = start[col + 1];
    const ia = col % na, ib = (col / na) | 0;
    const base = ia * strides[a] + ib * strides[b], sc = strides[c];
    if (s0 === s1) { for (let k = 0; k < nc; k++) votes[base + k * sc] -= 1; continue; }
    vals.length = 0; sgs.length = 0;
    const idx = [];
    for (let h = s0; h < s1; h++) idx.push(ord[h]);
    idx.sort((p, q) => hv[p] - hv[q]);
    let total = 0;
    for (const h of idx) { vals.push(hv[h]); sgs.push(hs[h]); total -= hs[h]; }
    if (total !== 0) { bad++; continue; }               // unbalanced: an open mesh along this ray → no vote
    let wind = 0, h = 0;
    for (let k = 0; k < nc; k++) {
      const z = oc + (k + 0.5) * v;
      while (h < vals.length && vals[h] < z) { wind -= sgs[h]; h++; }
      votes[base + k * sc] += wind > 0 ? 1 : -1;
    }
  }
  return bad;
}

/** Inside/outside voxels by winding number along +z rays; if any ray is unbalanced (gaps), vote over x, y, z. */
export function voxelize(pos, g) {
  const votes = new Int8Array(g.n);
  let badRays = rayPass(pos, g, 2, votes);
  if (badRays > 0) {
    badRays += rayPass(pos, g, 0, votes);
    badRays += rayPass(pos, g, 1, votes);
  }
  const inside = new Uint8Array(g.n);
  for (let i = 0; i < g.n; i++) inside[i] = votes[i] > 0 ? 1 : 0;
  return { inside, badRays };
}

/** Closest point on triangle (a, b, c) to p (Ericson, Real-Time Collision Detection 5.1.5). Writes into out. */
export function closestPointOnTriangle(px, py, pz, T, o, out) {
  const ax = T[o], ay = T[o + 1], az = T[o + 2], bx = T[o + 3], by = T[o + 4], bz = T[o + 5], cx = T[o + 6], cy = T[o + 7], cz = T[o + 8];
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) { out[0] = ax; out[1] = ay; out[2] = az; return; }
  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) { out[0] = bx; out[1] = by; out[2] = bz; return; }
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const w = d1 / (d1 - d3); out[0] = ax + w * abx; out[1] = ay + w * aby; out[2] = az + w * abz; return;
  }
  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) { out[0] = cx; out[1] = cy; out[2] = cz; return; }
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6); out[0] = ax + w * acx; out[1] = ay + w * acy; out[2] = az + w * acz; return;
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    out[0] = bx + w * (cx - bx); out[1] = by + w * (cy - by); out[2] = bz + w * (cz - bz); return;
  }
  const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
  out[0] = ax + abx * v + acx * w; out[1] = ay + aby * v + acy * w; out[2] = az + abz * v + acz * w;
}

/** Bin triangles into grid cells (cell = one voxel) by their bounding boxes. CSR {start, tris}. */
function binTriangles(pos, g) {
  const nt = (pos.length / 9) | 0, { nx, ny, nz, v, origin } = g;
  const range = new Int32Array(nt * 6);
  const count = new Uint32Array(g.n + 1);
  const cl = (x, n) => (x < 0 ? 0 : x >= n ? n - 1 : x);
  for (let t = 0; t < nt; t++) {
    const p = t * 9, r = t * 6;
    for (let k = 0; k < 3; k++) {
      const lo = Math.min(pos[p + k], pos[p + 3 + k], pos[p + 6 + k]), hi = Math.max(pos[p + k], pos[p + 3 + k], pos[p + 6 + k]);
      const n = k === 0 ? nx : k === 1 ? ny : nz;
      range[r + k] = cl(Math.floor((lo - origin[k]) / v), n);
      range[r + 3 + k] = cl(Math.floor((hi - origin[k]) / v), n);
    }
    for (let z = range[r + 2]; z <= range[r + 5]; z++)
      for (let y = range[r + 1]; y <= range[r + 4]; y++)
        for (let x = range[r]; x <= range[r + 3]; x++) count[x + nx * (y + ny * z) + 1]++;
  }
  for (let i = 0; i < g.n; i++) count[i + 1] += count[i];
  const tris = new Int32Array(count[g.n]), fill = count.slice(0, g.n);
  for (let t = 0; t < nt; t++) {
    const r = t * 6;
    for (let z = range[r + 2]; z <= range[r + 5]; z++)
      for (let y = range[r + 1]; y <= range[r + 4]; y++)
        for (let x = range[r]; x <= range[r + 3]; x++) tris[fill[x + nx * (y + ny * z)]++] = t;
  }
  return { start: count, tris };
}

// 1D lower envelope of parabolas (Felzenszwalb & Huttenlocher 2012) with argmin carried along.
function dt1d(f, fi, n, d, di, vv, zz) {
  let k = -1;
  for (let q = 0; q < n; q++) {
    if (f[q] === Infinity) continue;
    if (k < 0) { k = 0; vv[0] = q; zz[0] = -Infinity; zz[1] = Infinity; continue; }
    let s;
    for (;;) {                                         // zz[0] = −∞ stops the pop at k = 0
      const r = vv[k];
      s = ((f[q] + q * q) - (f[r] + r * r)) / (2 * (q - r));
      if (s <= zz[k]) k--; else break;
    }
    k++; vv[k] = q; zz[k] = s; zz[k + 1] = Infinity;
  }
  if (k < 0) { for (let q = 0; q < n; q++) { d[q] = Infinity; di[q] = -1; } return; }
  let j = 0;
  for (let q = 0; q < n; q++) {
    while (zz[j + 1] < q) j++;
    const r = vv[j];
    d[q] = (q - r) * (q - r) + f[r]; di[q] = fi[r];
  }
}

/** Euclidean feature transform: for every voxel, the index of the nearest seed voxel (by centre). */
function featureTransform(seed, g) {
  const { nx, ny, nz } = g, N = g.n;
  const D = new Float32Array(N), F = new Int32Array(N);
  for (let i = 0; i < N; i++) { if (seed[i]) { D[i] = 0; F[i] = i; } else { D[i] = Infinity; F[i] = -1; } }
  const m = Math.max(nx, ny, nz);
  const f = new Float64Array(m), fi = new Int32Array(m), d = new Float64Array(m), di = new Int32Array(m);
  const vv = new Int32Array(m), zz = new Float64Array(m + 1);
  const pass = (len, stride, lines) => {
    for (const base of lines()) {
      for (let q = 0, i = base; q < len; q++, i += stride) { f[q] = D[i]; fi[q] = F[i]; }
      dt1d(f, fi, len, d, di, vv, zz);
      for (let q = 0, i = base; q < len; q++, i += stride) { D[i] = d[q]; F[i] = di[q]; }
    }
  };
  pass(nx, 1, function* () { for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) yield nx * (y + ny * z); });
  pass(ny, nx, function* () { for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) yield x + nx * ny * z; });
  pass(nz, nx * ny, function* () { for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) yield x + nx * y; });
  return F;
}

/**
 * Signed distance (mm, + inside) from every voxel centre to the mesh surface, sub-voxel accurate.
 * refine = [lo, hi]: distances in this range get an extra-careful pass (use the wall level ± a couple of voxels).
 * Also returns ft (nearest band voxel per voxel), and the exact closest surface point of every band voxel (cp, via
 * bandSlot) so callers can find "the shortest way out" from any voxel.
 */
export function distanceField(pos, g, inside, refine = [0, 0]) {
  const { nx, ny, nz, v, origin } = g, N = g.n, sxy = nx * ny;
  const band = new Uint8Array(N);
  let nb = 0;
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const i = x + nx * (y + ny * z), s = inside[i];
    if ((x > 0 && inside[i - 1] !== s) || (x < nx - 1 && inside[i + 1] !== s) ||
        (y > 0 && inside[i - nx] !== s) || (y < ny - 1 && inside[i + nx] !== s) ||
        (z > 0 && inside[i - sxy] !== s) || (z < nz - 1 && inside[i + sxy] !== s)) { band[i] = 1; nb++; }
  }
  const bandSlot = new Int32Array(N).fill(-1), cp = new Float32Array(nb * 3);
  if (nb > 0) {
    const bins = binTriangles(pos, g), stamp = new Int32Array((pos.length / 9) | 0).fill(-1), q = [0, 0, 0];
    let slot = 0;
    for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
      const i = x + nx * (y + ny * z);
      if (!band[i]) continue;
      const px = origin[0] + (x + 0.5) * v, py = origin[1] + (y + 0.5) * v, pz = origin[2] + (z + 0.5) * v;
      let best = Infinity, bx = px, by = py, bz = pz;
      for (let R = 1; R <= 3 && best === Infinity; R += 2) {   // radius 1 cell, widen once if nothing nearby
        for (let dz = -R; dz <= R; dz++) { const cz = z + dz; if (cz < 0 || cz >= nz) continue;
          for (let dy = -R; dy <= R; dy++) { const cy = y + dy; if (cy < 0 || cy >= ny) continue;
            for (let dx = -R; dx <= R; dx++) { const cx = x + dx; if (cx < 0 || cx >= nx) continue;
              const c = cx + nx * (cy + ny * cz);
              for (let k = bins.start[c], e = bins.start[c + 1]; k < e; k++) {
                const t = bins.tris[k];
                if (stamp[t] === i) continue;
                stamp[t] = i;
                closestPointOnTriangle(px, py, pz, pos, t * 9, q);
                const dd = (q[0] - px) ** 2 + (q[1] - py) ** 2 + (q[2] - pz) ** 2;
                if (dd < best) { best = dd; bx = q[0]; by = q[1]; bz = q[2]; }
              }
            }
          }
        }
      }
      bandSlot[i] = slot; cp[slot * 3] = bx; cp[slot * 3 + 1] = by; cp[slot * 3 + 2] = bz; slot++;
    }
  }
  const ft = nb > 0 ? featureTransform(band, g) : new Int32Array(N).fill(-1);
  // Every |p − cp| is ≥ the true distance (cp lies on the surface), so the min over the voxel's own nearest band
  // voxel and its neighbours' can only get closer to the truth — this removes most of the feature transform's bias.
  const field = new Float32Array(N);
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const i = x + nx * (y + ny * z);
    const px = origin[0] + (x + 0.5) * v, py = origin[1] + (y + 0.5) * v, pz = origin[2] + (z + 0.5) * v;
    let best = Infinity;
    for (let k = 0; k < 7; k++) {
      const j = k === 0 ? i : k === 1 ? (x > 0 ? i - 1 : i) : k === 2 ? (x < nx - 1 ? i + 1 : i) : k === 3 ? (y > 0 ? i - nx : i)
        : k === 4 ? (y < ny - 1 ? i + nx : i) : k === 5 ? (z > 0 ? i - sxy : i) : (z < nz - 1 ? i + sxy : i);
      const s = ft[j];
      if (s < 0) continue;
      const o = bandSlot[s] * 3;
      const dd = (px - cp[o]) ** 2 + (py - cp[o + 1]) ** 2 + (pz - cp[o + 2]) ** 2;
      if (dd < best) best = dd;
    }
    let d = best === Infinity ? 1e9 : Math.sqrt(best);
    if (d >= refine[0] && d <= refine[1]) {
      // Near the level that matters: also try the closest points of the 26 band voxels around the seed. They sample
      // the surface every ~voxel around the first guess, so the overestimate drops to ~(v/2)²/2d.
      const s = ft[i], sx = s % nx, sy = ((s / nx) | 0) % ny, sz = (s / sxy) | 0;
      for (let dz = -1; dz <= 1; dz++) { const cz = sz + dz; if (cz < 0 || cz >= nz) continue;
        for (let dy = -1; dy <= 1; dy++) { const cy = sy + dy; if (cy < 0 || cy >= ny) continue;
          for (let dx = -1; dx <= 1; dx++) { const cx = sx + dx; if (cx < 0 || cx >= nx) continue;
            const sl = bandSlot[cx + nx * (cy + ny * cz)];
            if (sl < 0) continue;
            const o = sl * 3, dd = (px - cp[o]) ** 2 + (py - cp[o + 1]) ** 2 + (pz - cp[o + 2]) ** 2;
            if (dd < best) best = dd;
          }
        }
      }
      d = Math.sqrt(best);
    }
    field[i] = inside[i] ? d : -d;
  }
  return { field, ft, cp, bandSlot };
}

/** Trilinear sample of a voxel-centred scalar grid at a world point (clamped to the grid). */
export function sampleGrid(arr, g, x, y, z) {
  const { nx, ny, nz, v, origin } = g;
  let gx = (x - origin[0]) / v - 0.5, gy = (y - origin[1]) / v - 0.5, gz = (z - origin[2]) / v - 0.5;
  gx = Math.min(Math.max(gx, 0), nx - 1.000001); gy = Math.min(Math.max(gy, 0), ny - 1.000001); gz = Math.min(Math.max(gz, 0), nz - 1.000001);
  const i = Math.floor(gx), j = Math.floor(gy), k = Math.floor(gz), fx = gx - i, fy = gy - j, fz = gz - k;
  const i1 = Math.min(i + 1, nx - 1) - i, j1 = (Math.min(j + 1, ny - 1) - j) * nx, k1 = (Math.min(k + 1, nz - 1) - k) * nx * ny;
  const b = i + nx * (j + ny * k);
  const c00 = arr[b] + (arr[b + i1] - arr[b]) * fx, c10 = arr[b + j1] + (arr[b + j1 + i1] - arr[b + j1]) * fx;
  const c01 = arr[b + k1] + (arr[b + k1 + i1] - arr[b + k1]) * fx, c11 = arr[b + j1 + k1] + (arr[b + j1 + k1 + i1] - arr[b + j1 + k1]) * fx;
  const c0 = c00 + (c10 - c00) * fy, c1 = c01 + (c11 - c01) * fy;
  return c0 + (c1 - c0) * fz;
}
