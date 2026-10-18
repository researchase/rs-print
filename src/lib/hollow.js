// RS Print — hollowing + drain holes for resin (mSLA) printing. See CONTRACTS.md §2.
//
// How it works
//   1. Voxel grid around the part; inside/outside by winding number along rays (sdf.js).
//   2. Inner distance field (sub-voxel: exact closest points on the surface band + Euclidean feature transform).
//   3. The cavity is every point deeper than `wall`; separate pockets are found by flood fill, each one is turned into
//      a mesh with manifold-3d's Manifold.levelSet, and the part becomes original − cavities − hole cylinders.
//      The outer surface is never re-meshed: it comes out of the boolean exactly as it went in.
//   4. Holes (placeHoles): for each pocket, the drain goes through the wall where the pocket comes closest to the
//      build plate (the pocket's minimum along `up`), drilled along the shortest way out (towards the nearest surface
//      point); the vent goes far away at the other end. Each candidate is test-drilled with rays (8 around the rim +
//      the axis) and rejected if the rim would not fit inside the pocket, the exit is slanted / curved (it would gouge
//      a feature), or the drill would run on into another part of the model.

import Module from "manifold-3d";
import { bounds, volume } from "./mesh.js";
import { makeGrid, voxelize, distanceField, sampleGrid } from "./sdf.js";

let wasmPromise = null, wasm = null;
/** Load manifold-3d's WASM once (safe to call many times). `config` is passed to manifold-3d's Module() the first
 *  time, e.g. { locateFile: () => wasmUrl } if a bundler can't find manifold.wasm next to manifold.js. */
export function loadManifold(config) {
  if (!wasmPromise) wasmPromise = Module(config).then((m) => { m.setup(); wasm = m; return m; });
  return wasmPromise;
}
function M() {
  if (!wasm) throw new Error("hollow.js: call `await loadManifold()` first");
  return wasm;
}

const MAX_VOXELS = 8e6;   // ~200³; keeps memory (≈21 bytes/voxel) reasonable in a browser worker

// ---------------------------------------------------------------------------------------------- mesh conversion

/** Triangle soup → Manifold (welds identical vertices, drops degenerate triangles, then Mesh.merge() for near-misses). */
export function soupToManifold(pos) {
  const { Manifold, Mesh } = M();
  const nv = (pos.length / 3) | 0;
  let size = 1; while (size < nv * 2) size <<= 1;
  const table = new Int32Array(size).fill(-1), remap = new Uint32Array(nv), verts = new Float32Array(nv * 3);
  const u32 = new Uint32Array(pos.buffer, pos.byteOffset, pos.length);
  let count = 0;
  for (let i = 0; i < nv; i++) {
    const x = u32[i * 3], y = u32[i * 3 + 1], z = u32[i * 3 + 2];
    let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & (size - 1);
    for (;;) {
      const s = table[h];
      if (s < 0) { table[h] = count; verts.set([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]], count * 3); remap[i] = count++; break; }
      if (verts[s * 3] === pos[i * 3] && verts[s * 3 + 1] === pos[i * 3 + 1] && verts[s * 3 + 2] === pos[i * 3 + 2]) { remap[i] = s; break; }
      h = (h + 1) & (size - 1);
    }
  }
  const nt = (nv / 3) | 0, tri = new Uint32Array(nt * 3);
  let k = 0;
  for (let t = 0; t < nt; t++) {
    const a = remap[t * 3], b = remap[t * 3 + 1], c = remap[t * 3 + 2];
    if (a === b || b === c || a === c) continue;
    tri[k++] = a; tri[k++] = b; tri[k++] = c;
  }
  const mesh = new Mesh({ numProp: 3, vertProperties: verts.slice(0, count * 3), triVerts: tri.slice(0, k) });
  mesh.merge();
  try {
    return new Manifold(mesh);
  } catch {
    return null;                                   // not a closed surface (manifold-3d throws "Not manifold")
  }
}

/** Manifold → triangle soup. */
export function manifoldToSoup(man) {
  const mesh = man.getMesh(), np = mesh.numProp, vp = mesh.vertProperties, tv = mesh.triVerts;
  const out = new Float32Array(tv.length * 3);
  for (let i = 0; i < tv.length; i++) {
    const o = tv[i] * np;
    out[i * 3] = vp[o]; out[i * 3 + 1] = vp[o + 1]; out[i * 3 + 2] = vp[o + 2];
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- small vector helpers

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function basis(d) {
  const h = Math.abs(d[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = norm(cross(h, d));
  return [u, cross(d, u)];
}

// ---------------------------------------------------------------------------------------------- cavity analysis

/**
 * Voxelise the part and find its cavity pockets (everything deeper than `wall`).
 * Returns the analysis object that placeHoles() takes:
 *   { grid, inside, field, ft, cp, bandSlot, labels, comps:[{label, count, volume, depth, hmin, hmax, centroid,
 *     lo:[i,j,k], hi:[i,j,k]}], wall, up, voxel, badRays, droppedVolume }
 */
export function analyseCavity(positions, { wall = 2.0, voxel, up = [0, 0, 1], holeDiameter = 3.0 } = {}) {
  const b = bounds(positions);
  const longest = Math.max(...b.size);
  let v = voxel > 0 ? voxel : Math.min(Math.max(longest / 150, 0.25), 1.0, wall / 2);
  let coarsened = false;
  for (;;) {
    const n = [0, 1, 2].reduce((p, k) => p * (Math.ceil(b.size[k] / v) + 4), 1);
    if (n <= MAX_VOXELS) break;
    v *= 1.1; coarsened = true;
  }
  const grid = makeGrid(b.min, b.max, v, 2);
  const { inside, badRays } = voxelize(positions, grid);
  const { field, ft, cp, bandSlot } = distanceField(positions, grid, inside, [wall - 2.5 * v, wall + 2.5 * v]);
  const U = norm(up);

  // Flood-fill pockets (6-connected) among voxels deeper than the wall.
  const { nx, ny, nz, origin } = grid, sxy = nx * ny, N = grid.n;
  const labels = new Int32Array(N), queue = new Int32Array(N);
  const comps = [];
  for (let s = 0; s < N; s++) {
    if (labels[s] || !(field[s] > wall)) continue;
    const label = comps.length + 1;
    let qh = 0, qt = 0;
    queue[qt++] = s; labels[s] = label;
    const c = { label, count: 0, depth: 0, hmin: Infinity, hmax: -Infinity, sum: [0, 0, 0], lo: [nx, ny, nz], hi: [0, 0, 0] };
    while (qh < qt) {
      const i = queue[qh++], x = i % nx, y = ((i / nx) | 0) % ny, z = (i / sxy) | 0;
      const px = origin[0] + (x + 0.5) * v, py = origin[1] + (y + 0.5) * v, pz = origin[2] + (z + 0.5) * v;
      const h = px * U[0] + py * U[1] + pz * U[2];
      c.count++; c.depth = Math.max(c.depth, field[i]); c.hmin = Math.min(c.hmin, h); c.hmax = Math.max(c.hmax, h);
      c.sum[0] += px; c.sum[1] += py; c.sum[2] += pz;
      if (x < c.lo[0]) c.lo[0] = x; if (y < c.lo[1]) c.lo[1] = y; if (z < c.lo[2]) c.lo[2] = z;
      if (x > c.hi[0]) c.hi[0] = x; if (y > c.hi[1]) c.hi[1] = y; if (z > c.hi[2]) c.hi[2] = z;
      const nb = [x > 0 ? i - 1 : -1, x < nx - 1 ? i + 1 : -1, y > 0 ? i - nx : -1, y < ny - 1 ? i + nx : -1, z > 0 ? i - sxy : -1, z < nz - 1 ? i + sxy : -1];
      for (const j of nb) if (j >= 0 && !labels[j] && field[j] > wall) { labels[j] = label; queue[qt++] = j; }
    }
    c.volume = c.count * v * v * v;
    c.centroid = c.sum.map((t) => t / c.count);
    comps.push(c);
  }
  // Keep pockets that are roomy enough to drain (≥ ~2 mm across) and not crumbs.
  const minDepth = wall + Math.max(1.0, 0.375 * holeDiameter, v), minVol = Math.max(20, 2 * holeDiameter ** 3);
  const kept = [];
  let droppedVolume = 0;
  for (const c of comps) {
    if (c.depth >= minDepth && c.volume >= minVol) kept.push(c);
    else droppedVolume += c.volume;
  }
  return { grid, inside, field, ft, cp, bandSlot, labels, comps: kept, wall, up: U, voxel: v, coarsened, badRays, droppedVolume };
}

// ---------------------------------------------------------------------------------------------- hole placement

/**
 * Choose drain/vent holes for every pocket of an analyseCavity() result.
 * opts: { count = 2, diameter = 3, solid?: Manifold of the original (built from positions if missing) }
 * Returns [{ at, dir, diameter, why, from, length, cavity }]   at = where it comes out on the outer surface,
 *   dir = outward drilling direction, from = start point inside the pocket, length = drill length from `from`.
 *   A pocket with no safe spot gets no entry; its label is listed in `holes.unplaced`.
 */
export function placeHoles(positions, cavity, opts = {}) {
  const count = opts.count ?? 2, D = opts.diameter ?? 3.0, r = D / 2;
  const own = !opts.solid;
  const solid = opts.solid || soupToManifold(positions);
  const { grid, field, ft, cp, bandSlot, labels, comps, wall, up } = cavity;
  if (!solid) { const none = []; none.unplaced = comps.map((c) => c.label); return none; }
  const { nx, ny, v, origin } = grid, sxy = nx * ny;
  const holes = [];
  holes.unplaced = [];
  const center = (i) => [origin[0] + ((i % nx) + 0.5) * v, origin[1] + ((((i / nx) | 0) % ny) + 0.5) * v, origin[2] + (((i / sxy) | 0) + 0.5) * v];
  const fieldAt = (p) => sampleGrid(field, grid, p[0], p[1], p[2]);
  const margin = Math.max(0.6, v);
  const multi = comps.length > 1;

  // Test-drill: returns null if unsafe, else { score parts, at, dir, from, length }.
  function drill(i, relax) {
    const c = center(i), s = ft[i];
    if (s < 0) return null;
    const o = bandSlot[s] * 3, q = [cp[o], cp[o + 1], cp[o + 2]];
    const toOut = sub(q, c);
    if (len(toOut) < 1e-6) return null;
    const dir = norm(toOut);
    // Start inside the pocket, deep enough that the rim circle starts in open space.
    const from = add(q, dir, -(wall + r + v));
    const [u, w] = basis(dir);
    const rays = [[0, 0]];
    for (let k = 0; k < 8; k++) { const a = (k * Math.PI) / 4; rays.push([Math.cos(a) * r, Math.sin(a) * r]); }
    const L = 3 * wall + 2 * D + 2 * v + r;
    let tmin = Infinity, tmax = -Infinity, cosN = 1, tc = 0;
    for (let k = 0; k < rays.length; k++) {
      const st = add(add(from, u, rays[k][0]), w, rays[k][1]);
      if (!relax && fieldAt(st) < wall - 0.5 * v) return null;          // rim would gouge the wall from inside
      const hits = solid.rayCast(st, add(st, dir, L));
      if (!hits.length) return null;                                     // never gets out: wall too thick here
      const t = hits[0].distance * L;
      if (hits.length > 1 && hits[1].distance * L < t + margin + (relax ? 0 : r)) return null;   // runs into more model
      if (dot(hits[0].normal, dir) < 0) return null;                     // first surface is an entry, not the exit
      if (k === 0) { tc = t; cosN = dot(norm(hits[0].normal), dir); }
      tmin = Math.min(tmin, t); tmax = Math.max(tmax, t);
    }
    const spread = tmax - tmin;
    if (!relax && (spread > Math.max(0.6 * D, 0.75 * wall) || cosN < 0.6)) return null;   // slanted/curvy exit
    const wallLen = tc - (wall > 0 ? (r + v) : 0);                        // material actually drilled ≈ tc − pocket part
    if (!relax && wallLen < 0.5 * wall) return null;                      // too thin to drill cleanly
    return { c, dir, from, at: add(from, dir, tc), length: tmax + margin, spread, cosN, wallLen };
  }

  for (const comp of comps) {
    // Pocket boundary voxels (pocket voxels touching non-pocket).
    const bnd = [];
    for (let z = comp.lo[2]; z <= comp.hi[2]; z++) for (let y = comp.lo[1]; y <= comp.hi[1]; y++) for (let x = comp.lo[0]; x <= comp.hi[0]; x++) {
      const i = x + nx * (y + ny * z);
      if (labels[i] !== comp.label) continue;
      if (labels[i - 1] !== comp.label || labels[i + 1] !== comp.label || labels[i - nx] !== comp.label ||
          labels[i + nx] !== comp.label || labels[i - sxy] !== comp.label || labels[i + sxy] !== comp.label) bnd.push(i);
    }
    const ext = Math.max(comp.hmax - comp.hmin, v);
    const span = Math.max(v, len(sub(center(comp.hi[0] + nx * (comp.hi[1] + ny * comp.hi[2])), center(comp.lo[0] + nx * (comp.lo[1] + ny * comp.lo[2])))));
    const H = bnd.map((i) => dot(center(i), up));
    const lateral = (p) => { const d = sub(p, comp.centroid); const a = dot(d, up); return len(add(d, up, -a)); };
    const mine = [];

    for (let n = 0; n < count; n++) {
      const first = n === 0;
      let best = null;
      for (const relax of [false, true]) {
        for (const bandMul of first ? [1, 3, 1e9] : [1e9]) {
          const band = Math.max(D, 2 * v, 0.05 * ext) * bandMul;
          // Cheap pre-score, then test-drill the most promising few.
          const pool = [];
          for (let k = 0; k < bnd.length; k++) {
            const lowness = H[k] - comp.hmin;
            if (lowness > band) continue;
            const p = center(bnd[k]);
            let far = Infinity;
            for (const h of mine) far = Math.min(far, len(sub(p, h.from)));
            if (mine.length && far < 2 * D) continue;
            const pre = first ? lowness / Math.max(D, v) + 0.1 * lateral(p) / span
                              : -3 * (far / span) + 0.3 * lowness / ext;
            pool.push([pre, k]);
          }
          if (!pool.length) continue;
          pool.sort((a, b) => a[0] - b[0]);
          // Thin the pool so ties (a flat floor) don't all get drilled.
          const tries = [], stride = Math.max(1, Math.floor(pool.length / 400));
          for (let k = 0; k < pool.length && tries.length < 48; k += k < 24 ? 1 : stride) tries.push(pool[k]);
          for (const [pre, k] of tries) {
            const d = drill(bnd[k], relax);
            if (!d) continue;
            const quality = 0.5 * Math.max(0, d.wallLen / wall - 1) + 0.3 * d.spread / D + 0.5 * (1 - d.cosN) + (relax ? 5 : 0);
            const score = pre + quality;
            if (!best || score < best.score) best = { ...d, score };
          }
          if (best) break;
        }
        if (best) break;
      }
      if (!best) { if (first) holes.unplaced.push(comp.label); break; }
      let why;
      if (first) why = "Lets resin drain out near the build plate, through a thin part of the wall";
      else if (n === 1) why = "Lets air in at the other end, so the hollow doesn't act like a suction cup";
      else why = "An extra hole so resin drains out faster";
      if (multi && first) why += " (this hollow is sealed off from the others, so it gets its own holes)";
      const hole = { at: best.at, dir: best.dir, diameter: D, why, from: best.from, length: best.length, cavity: comp.label };
      mine.push(hole); holes.push(hole);
    }
  }
  if (own) solid.delete();
  return holes;
}

function holeCylinder(h, segments = 24) {
  const { Manifold } = M();
  const [u, w] = basis(h.dir);
  const m = [u[0], u[1], u[2], 0, w[0], w[1], w[2], 0, h.dir[0], h.dir[1], h.dir[2], 0, h.from[0], h.from[1], h.from[2], 1];
  return Manifold.cylinder(h.length, h.diameter / 2, h.diameter / 2, segments, false).transform(m);
}

// ---------------------------------------------------------------------------------------------- main entry

/**
 * Hollow a part for resin printing. positions are already in print orientation; `up` is the print direction
 * (layers grow along +up, the build plate is on the −up side).
 */
export async function hollow(positions, {
  wall = 2.0,
  voxel,
  holes = { count: 2, diameter: 3.0, auto: true },
  up = [0, 0, 1],
} = {}) {
  const { Manifold } = await loadManifold();
  const warnings = [], stats = {}, now = () => (globalThis.performance ? performance.now() : Date.now());
  let tick = now();
  const lap = (k) => { const t = now(); stats[k] = Math.round(t - tick); tick = t; };
  const hc = { count: 2, diameter: 3.0, auto: true, ...(holes || {}) };
  const outerVolume = Math.abs(volume(positions));
  const unchanged = (msg) => {
    if (msg) warnings.push(msg);
    return { positions, cavityVolume: 0, solidVolume: outerVolume, outerVolume, holes: [], warnings, stats };
  };
  if (!(positions && positions.length >= 36) || !(outerVolume > 0)) return unchanged("This doesn't look like a closed solid, so it can't be hollowed.");
  if (!(wall > 0)) return unchanged("The wall thickness must be more than 0 mm.");

  // The original as a manifold. Several overlapping shells (common in figurines) are unioned first.
  let solid = soupToManifold(positions), booleanOk = true;
  if (!solid || solid.status() !== "NoError" || solid.isEmpty()) {
    booleanOk = false;
    if (solid) solid.delete();
    solid = null;
  } else {
    const parts = solid.decompose();
    // (If any shell is inside-out — the model already has a hollow — leave the shells as they are.)
    if (parts.length > 1 && parts.every((p) => p.volume() > 0)) {
      const s = Manifold.union(parts);
      solid.delete(); solid = s;
    }
    for (const p of parts) p.delete();
  }

  lap("manifold");
  if (!booleanOk) {
    // Without a closed surface we can't drill holes or do booleans; a hollow without holes traps resin, so stay solid.
    return unchanged("The model's surface isn't closed (it has gaps), so I can't hollow it safely. It will print solid — repair the model and try again to hollow it.");
  }
  const cav = analyseCavity(positions, { wall, voxel, up, holeDiameter: hc.diameter });
  lap("voxels"); stats.voxel = cav.voxel; stats.grid = [cav.grid.nx, cav.grid.ny, cav.grid.nz];
  if (cav.badRays > 0) warnings.push("The model's surface has small gaps; I worked around them, but check the result looks right.");
  if (cav.coarsened) warnings.push(`This part is big, so the wall is measured in ${cav.voxel.toFixed(1)} mm steps and may be a little uneven.`);
  if (!cav.comps.length) {
    if (solid) solid.delete();
    return unchanged(`Too thin to hollow: with ${wall} mm walls the inside walls would touch. It will print solid, which is fine for a part this thin.`);
  }

  // Holes first: a pocket that can't get a hole stays solid (a sealed hollow traps resin and can burst).
  let holeList = [];
  if (hc.auto !== false && hc.count > 0) {
    holeList = placeHoles(positions, cav, { count: hc.count, diameter: hc.diameter, solid });
    if (holeList.unplaced.length) {
      cav.comps = cav.comps.filter((c) => !holeList.unplaced.includes(c.label));
      warnings.push(!cav.comps.length
        ? "I couldn't find a safe spot for a drain hole, so the part stays solid."
        : "Part of the hollow had no safe spot for a drain hole, so I left that part solid.");
    }
  } else if (Array.isArray(hc.manual) && hc.manual.length) {
    holeList = hc.manual.map((h) => {
      const dir = norm(h.dir), from = add(h.at, dir, -(wall + hc.diameter + 2 * cav.voxel));
      return { at: h.at, dir, diameter: h.diameter ?? hc.diameter, why: h.why ?? "A hole you placed", from, length: wall + 2 * hc.diameter + 3 * cav.voxel };
    });
  } else {
    warnings.push("No drain holes: resin will be trapped inside the hollow. Add at least two holes.");
  }
  if (!cav.comps.length) { solid.delete(); return { ...unchanged(), warnings }; }
  if (hc.diameter < 2) warnings.push("Holes smaller than 2 mm can clog with thick resin.");

  lap("holes");
  // Cavity meshes: one level set per pocket, masked so neighbouring pockets can't merge.
  const { grid, field, labels } = cav, v = grid.v, { nx, ny, nz } = grid;
  const cavities = [];
  let cavityVolume = 0;
  const longest = Math.max(nx, ny, nz) * v;
  const edge = Math.min(2 * v, Math.max(v, longest / 100));   // the inside surface needn't be finer than ~1% of the part
  const hollowed = new Set();
  for (const comp of cav.comps) {
    // Masked copy of the field around this pocket (other pockets pushed below the level so they can't merge in).
    const L = comp.label, i0 = Math.max(0, comp.lo[0] - 3), j0 = Math.max(0, comp.lo[1] - 3), k0 = Math.max(0, comp.lo[2] - 3);
    const sx = Math.min(nx - 1, comp.hi[0] + 3) - i0 + 1, sy = Math.min(ny - 1, comp.hi[1] + 3) - j0 + 1, sz = Math.min(nz - 1, comp.hi[2] + 3) - k0 + 1;
    const box = new Float32Array(sx * sy * sz);
    for (let k = 0; k < sz; k++) for (let j = 0; j < sy; j++) {
      const row = i0 + nx * (j0 + j + ny * (k0 + k)), o = sx * (j + sy * k);
      for (let i = 0; i < sx; i++) { const f = field[row + i]; box[o + i] = f > wall && labels[row + i] !== L ? -v : f - wall; }
    }
    const ox = grid.origin[0] + (i0 + 0.5) * v, oy = grid.origin[1] + (j0 + 0.5) * v, oz = grid.origin[2] + (k0 + 0.5) * v;
    const mx = sx - 1.000001, my = sy - 1.000001, mz = sz - 1.000001, SY = sx, SZ = sx * sy, iv = 1 / v;
    const sdf = (p) => {
      let gx = (p[0] - ox) * iv, gy = (p[1] - oy) * iv, gz = (p[2] - oz) * iv;
      gx = gx < 0 ? 0 : gx > mx ? mx : gx; gy = gy < 0 ? 0 : gy > my ? my : gy; gz = gz < 0 ? 0 : gz > mz ? mz : gz;
      const i = gx | 0, j = gy | 0, k = gz | 0, fx = gx - i, fy = gy - j, fz = gz - k, b = i + SY * j + SZ * k;
      const a0 = box[b], a1 = box[b + 1], a2 = box[b + SY], a3 = box[b + SY + 1];
      const a4 = box[b + SZ], a5 = box[b + SZ + 1], a6 = box[b + SZ + SY], a7 = box[b + SZ + SY + 1];
      const c00 = a0 + (a1 - a0) * fx, c10 = a2 + (a3 - a2) * fx, c01 = a4 + (a5 - a4) * fx, c11 = a6 + (a7 - a6) * fx;
      const c0 = c00 + (c10 - c00) * fy, c1 = c01 + (c11 - c01) * fy;
      return c0 + (c1 - c0) * fz;
    };
    const lo = [0, 1, 2].map((a) => grid.origin[a] + (comp.lo[a] + 0.5 - 1.5) * v);
    const hi = [0, 1, 2].map((a) => grid.origin[a] + (comp.hi[a] + 0.5 + 1.5) * v);
    let m = Manifold.levelSet(sdf, { min: lo, max: hi }, edge, 0);
    // A pinch can split one pocket; keep only pieces that a hole opens into (others stay solid).
    const pieces = m.decompose();
    if (pieces.length > 1) {
      const mine = holeList.filter((h) => h.cavity === L);
      const keep = pieces.filter((p) => p.volume() > 1e-6 && mine.some((h) => touches(p, h)));
      m.delete();
      m = keep.length ? Manifold.union(keep) : null;
      for (const p of pieces) if (!keep.includes(p)) p.delete();
    } else pieces[0]?.delete();
    if (!m || m.isEmpty()) continue;
    const ms = m.simplify(Math.min(0.03, 0.02 * wall));   // flat stretches → fewer triangles, < 0.03 mm change
    m.delete();
    cavityVolume += ms.volume();
    cavities.push(ms);
    hollowed.add(L);
  }
  if (!cavities.length) { solid.delete(); return unchanged("Too thin to hollow, so it will print solid."); }
  // Holes into a pocket that didn't survive meshing would just be blind holes in the wall: drop them.
  if (hc.auto !== false) holeList = holeList.filter((h) => hollowed.has(h.cavity));

  lap("levelSet");
  const cutters = [...cavities, ...holeList.map((h) => holeCylinder(h))];
  const cut = Manifold.union(cutters);
  const result = solid.subtract(cut);
  const out = manifoldToSoup(result);
  const solidVolume = result.volume();
  for (const c of cutters) c.delete();
  cut.delete(); result.delete(); solid.delete();
  lap("boolean");

  const saved = 1 - solidVolume / outerVolume;
  if (saved < 0.15) warnings.push(`Hollowing only saves ${Math.round(saved * 100)}% of the resin here — printing it solid is fine too.`);
  if (cav.droppedVolume > 0.05 * cavityVolume && cav.droppedVolume > 50) warnings.push("Some thin parts were too narrow to hollow, so they stay solid.");
  const holesOut = holeList.map(({ at, dir, diameter, why, from, length, cavity }) => ({ at, dir, diameter, why, from, length, cavity }));
  return { positions: out, cavityVolume, solidVolume, outerVolume, holes: holesOut, warnings, stats };
}

// Does hole h open into piece p? (a piece vertex lies near the hole's axis inside the pocket)
function touches(p, h) {
  const mesh = p.getMesh(), vp = mesh.vertProperties, np = mesh.numProp, r = h.diameter / 2 + 1;
  for (let i = 0; i < vp.length; i += np) {
    const d = [vp[i] - h.from[0], vp[i + 1] - h.from[1], vp[i + 2] - h.from[2]];
    const a = dot(d, h.dir);
    if (a < -r || a > h.length) continue;
    if (len(add(d, h.dir, -a)) < r) return true;
  }
  return false;
}
