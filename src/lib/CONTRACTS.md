# RS Print — module contracts (18 Oct 2026)

RS Print is Reasoning School's browser slicer page (public, AGPL-3.0, repo researchase/rs-print). The app (src/App.jsx,
written by the orchestrator) loads a part (an STL handed over from RS Workshop through the browser's private storage,
or a file), lets the student pick a printer (filament FDM or resin mSLA) or type a bed size, runs the three modules
below, then hands the prepared part to three-slicer's `<Viewport/>` (supports, slicing, layer preview, export).

All three modules: plain ES modules in `src/lib/`, no DOM, no React, runnable in a Web Worker AND in Node (tests run with
`npx vitest run`). Units are millimetres. Meshes are **triangle soups**: `Float32Array` of xyz per vertex, 9 floats per
triangle, counter-clockwise outward (STL convention). Helpers every module may use live in `src/lib/mesh.js` (create it if
missing: `parseStl(ArrayBuffer) → Float32Array`, `toStl(Float32Array) → ArrayBuffer` binary, `bounds(pos)`,
`applyMatrix(pos, m4 column-major)`). Keep each module dependency-light: `manifold-3d` (installed, WASM, Apache-2.0) for
booleans/level sets, `fflate` (installed) for zip. No other downloads without a good reason.

Students are ~11+; every user-facing string a module returns is short, plain and kind ("Needs no supports" not "0 mm²
overhang"). Explain the WHY in the reasons, because the app shows them.

## 1. `orient.js` — best orientations
```js
export function bestOrientations(positions, {
  tech: "fdm" | "sla",
  bed: { w, d, h },             // mm (sla: the display area and Z height)
  criticalAngle = 45,           // deg from vertical: faces overhanging more than this need support
  count = 3,
}) → [{
  matrix: Float32Array(16),     // column-major rotation (+ translation so the part sits centred on the bed, z ≥ 0;
                                //   for sla, the lift for supports is the slicer's job: just z ≥ 0)
  score,                        // lower is better (internal)
  fits: boolean,                // footprint and height fit the bed
  label: "Flat on its largest face" | "Tilted 35°" | ...,
  reasons: [string],            // e.g. "Needs very little support", "Lies flat — strong first layer", "Shortest print"
  metrics: { supportArea, height, baseArea, maxSectionArea, ... }   // mm², mm — for a details view
}]
```
FDM: favour a large flat face on the bed, little overhang area (faces pointing down beyond the critical angle, weighted
by area; ignore faces touching the bed), low height, stability (centre of mass over the base), fitting the bed.
Resin (mSLA, prints upside-down hanging from the plate, layer by layer): favour a TILT (typically 20–45°) so no large
flat area is cured in one layer (suction/peel), small max cross-section per layer, few minimal-area "islands" that start
mid-air without support, shorter height (time ∝ height), and keep important/cosmetic flat faces off supports when
possible. Candidate rotations: the part's own face normals (largest flat faces), a Fibonacci sphere (~300), and for resin
tilts around those. Fast enough for ~200k triangles in under ~2 s in a worker (sample faces if needed).

## 2. `hollow.js` — hollowing and drain holes (resin)
```js
export async function hollow(positions, {
  wall = 2.0,                   // mm wall thickness kept
  voxel,                        // mm; default auto: clamp(longest side / 150, 0.25, 1.0)
  holes = { count: 2, diameter: 3.0, auto: true },   // drain/vent holes, resin practice 2–5 mm
  up = [0, 0, 1],               // print direction in the CURRENT frame (positions are already oriented for printing)
}) → {
  positions: Float32Array,      // the hollowed (and holed) part, manifold, outward normals
  cavityVolume, solidVolume,    // mm³ before/after (resin saved = the difference)
  holes: [{ at:[x,y,z], dir:[x,y,z], diameter, why }],   // why: "Lets resin drain near the build plate" …
  warnings: [string],           // e.g. "Too thin to hollow: the walls would touch"
}
export function placeHoles(positions, cavity, opts) → holes   // exported for tests
```
Approach (suggested): inside/outside voxel grid (ray parity per column, robust to small mesh defects) → Euclidean
distance transform (Felzenszwalb) → inner distance field → `Manifold.levelSet` at `wall` → cavity manifold →
`original.subtract(cavity)` → subtract hole cylinders. Keep the original OUTER surface exact (don't re-mesh it).
Drain holes for mSLA: a hollow part without vents forms a suction cup and traps resin. Place holes where the cavity is
closest to the BUILD PLATE side in print orientation (in mSLA the plate is at the top of the print and layers grow away
from it — so with `up` = the print direction, the plate side is the cavity's MIN along `up`), through the thinnest wall
there, roughly along the shortest path to the outside, not through very thin or cosmetic spots; the second hole far from
the first (opposite end of the cavity) for air. Several separate cavities each get their own holes.

## 3. `anycubic.js` — Anycubic Photon files from the resin slice
three-slicer exports an `.sl1` (Prusa SL1 zip: `config.ini`, `prusaslicer.ini`, `*.png` layer masks, thumbnails).
```js
export function sl1ToAnycubic(sl1Bytes: Uint8Array, printer: AnycubicPrinter, opts?) → { bytes: Uint8Array, filename }
export const ANYCUBIC_PRINTERS = [ { id: "photon-mono-2", name: "Anycubic Photon Mono 2", ext: "pm3n",
  resolution: [x, y], pixelUm, bed: { w, d, h }, ... }, ... ]   // Photon Mono 2 first; add common current models
export function parseAnycubic(bytes) → { header, layers: [{ z, exposure, pixels }], ... }      // for round-trip tests
```
Write Anycubic's Photon Workshop format family (`.pwmx`, `.pwma`, `.pm3n`, `.pm4n`, … — same container, version and
machine fields differ). Use the UVtools project (open source, AGPL — same licence family as ours) as the reference for
the layout: header, preview image, layer definition table, RLE-encoded layer images (PW0 encoding), machine/extra
sections and version numbers; get the details EXACTLY right (a wrong file can't be printed). The SL1 masks must already
be at the printer's resolution (the app sets the slicer's display pixels to the printer's); resample if not. Decode
PNGs without a DOM (fflate inflate + a small PNG decoder for 8-bit greyscale). Round-trip test: write → parse → same
layers. If any machine id/field is uncertain, say so in the report rather than guess.

## 3b. `redraw.js` — wrong resin layers put right
three-slicer returns a wrong outline for some layers of closed meshes (issue #1; 0.3.5 and 0.5.0). Its `.sl1` carries the
shapes it sliced (`Metadata/threeslicer_scene.bin`), so each layer is drawn again from the triangles and compared.
```js
export function repairSl1(sl1Bytes, settings /* display_* keys */, { onProgress }?) → { bytes, redrawn: [layer…] }
export function layerChecker({ files, count, width, height, layerHeight, settings, layer }) → { fix(i, mask), redrawn } | null
```
`sl1ToAnycubic` uses it too and returns `redrawn` (`redraw: false` turns it off). Only a layer that differs away from its
edges is replaced. It leaves a layer alone when the mesh is open there, and the whole file alone when there are no shapes
in it or they do not line up with the slice. The worker job is `"sl1"` for printers that read `.sl1` themselves.

## 4. `topo.js` — "Make it lighter" (shape / topology optimisation)
Runs after the "Will it hold?" picks (fea.js `solveStrength`): same `material`, `fixed`, `loads`.
```js
export async function optimizeShape(positions, {
  material, fixed: [[tri…]…], loads: [{ triangles, force: [x, y, z] }],   // exactly as solveStrength takes them
  keepFraction = 0.4,           // 0.15–0.9: share of the part's volume to keep
  minThickness = 2,             // mm; filter radius = max(1.5 h, minThickness / 2)
  maxIter = 60,                 // optimisation steps (stops a little earlier once it has settled)
  voxelTarget = 30000,          // design voxels; ~20–40 s per outcome in a worker on a desktop
  fillClosedVoids = false,      // true for resin: sealed hollows are filled in (they would trap liquid)
  originalCheck,                // optional: a solveStrength result of the original, so it isn't recomputed
  refine,                       // passed to the check (display mesh), as in the strength job
  onProgress(f, preview?),      // f 0…1 (monotone); preview = { positions: Float32Array, iteration, compliance }
}) → Promise<{
  positions: Float32Array,      // the lighter part: closed manifold soup, outward normals; outside, held and pushed
                                //   faces are exactly the original's (level set ∩ original); empty if nothing to do
  words,                        // "40 % of the plastic: 24 g instead of 59.5 g. Holds with room to spare: …"
  keepFraction,                 // as asked (clamped)
  keptFraction,                 // printed volume / original volume
  densityFraction,              // Σ fill·x̄ / Σ fill of the voxel field (hits keepFraction within 0.1 %)
  massG, originalMassG,         // g, from material.densityGcm3
  compliance, complianceHistory: [N·mm per step],   // fᵀu: lower = stiffer
  iterations,
  densities: Float32Array, frozen: Uint8Array,       // per voxel of grid (x̄ 0…1; 1 = kept solid because held/pushed)
  grid: { dims: [nx, ny, nz], origin: [x, y, z], h },  // voxel i,j,k centre = origin + (i+½, j+½, k+½)·h
  fixed: [[tri…]…], loads: [{ triangles, force }],  // the picks carried over to `positions` (remapPicks)
  check,                        // solveStrength(positions, same material + remapped picks): the real safety factor
                                //   (check.limitSafetyFactor), bend (check.maxDisplacement), vertexStress, words…
  originalCheck: { safetyFactor, limitSafetyFactor, maxStress, maxDisplacement, holds, words, warnings, massG },
  warnings: [string],           // e.g. sealed hollow inside, held/pushed areas too big for the asked lightness,
                                //   "isn't one piece" (rare; a thin link is added first)
  stats: { voxels, frozenVoxels, h, filterRadius, greyFraction, cgIterations, closedVoidVolume, pieces, exactFaces,
           repairedVolume, msPrepare, msOptimize, msSolve, msPreview, msSurface, msCheck },
  ms,
  outcome?,                     // index, from optimizeOptions
}>
export async function optimizeOptions(positions, opts, fractions = [0.3, 0.45, 0.6]) → Promise<[outcome…]>
  // sequential, sharing the voxels/set-up and the original's check; previews carry preview.outcome = index
export function remapPicks(oldPositions, picks: [[tri…]…], newPositions, { tolerance = 1 mm, minDot = 0.8 })
  → [[tri…]…]                   // new triangles whose centre is within tolerance of the region, normals agreeing
```
Method: SIMP (p = 3, Emin = 1e-9) on the part's own voxels, compliance minimisation with a volume constraint, density
filter, optimality-criteria updates (move 0.2, bisection on λ), Heaviside projection β = 2 → 4 → 8 in the last third.
Voxels within ~1.5 h of the held and pushed faces are frozen solid. fea.js does the solves (multigrid-preconditioned CG,
warm-started, stopping on the energy) — `setupProblem`, `buildLevels`, `pcgSolve`, `buildAssembled`/`assembleLevel0` are
exported for this; `solveStrength` takes an optional `energyTol` (topo.js uses 1e-8 for its checks: same numbers as the
1e-6 residual stop, ~3× fewer steps on thin shapes). The result is forced into one piece joining every hold and push.

### Worker job `"optimize"` (prep.worker.js)
```js
post:     { id, type: "optimize", positions: Float32Array, opts }      // opts as above minus onProgress;
                                                                         // opts.fractions: [k…] → several outcomes
progress: { id, progress: f }                                           // f 0…1
          { id, progress: f, preview: { positions: Float32Array, iteration, compliance, outcome? } }   // ~every 5 steps,
                                                                         //   positions' buffer transferred
done:     { id, ok: true, result }     // result = one outcome, or an array of outcomes when opts.fractions was given;
                                       //   every whole-buffer typed array in it is transferred, not copied
fail:     { id, ok: false, error }
```
