# RS Print

Reasoning School's slicer for 3D printing, in the browser — free software under the **GNU AGPL-3.0**.
Live at **https://reasoning.school/learn/print/** and opened straight from **RS Workshop** (Reasoning School's 3D design
app) with its **Print** button.

1. **Your part** — handed over from RS Workshop (through the browser's private storage; nothing is uploaded) or an STL.
2. **Your printer** — filament (FDM: our DIY 110 × 120 printer, Bambu A1 mini, Prusa CORE One, Ender-3 V3 SE, Kobra 3,
   or any bed size) or resin (mSLA: Anycubic Photon Mono 2 / Mono 4 / Mono X 6Ks / Mono M5s, Prusa SL1S, or any bed).
3. **Which way up?** — our own orientation search (`src/lib/orient.js`): flat and stable with little support for
   filament; tilted, small layer areas and short for resin — each suggestion with plain reasons.
4. **Hollow it?** (resin) — our own hollowing (`src/lib/hollow.js`, voxel distance field + manifold-3d level set, the
   outer surface kept exact) with automatic drain and vent holes placed near the build plate through the thinnest wall.
5. **Supports and slicing** — [three-slicer](https://github.com/kimgh06/Three_Slicer) (OrcaSlicer's and PrusaSlicer's
   engine compiled to WebAssembly): organic tree supports for filament, PrusaSlicer's support tree and pad for resin,
   a layer preview with **▶ Watch it build**, and export — G-code, `.sl1`, or an **Anycubic Photon file**
   (`src/lib/anycubic.js`: `.pm3n` checked byte-for-byte against real Chitubox files from a Photon Mono 2).
   three-slicer draws a few resin layers with the wrong outline (issue #1); every resin file has them put right on the
   way out (`src/lib/redraw.js`). The on-screen layer preview still shows the slicer's own layers.

## Build

    npm install
    npx vitest run          # the orientation, hollowing and Anycubic tests
    npx vite build          # dist/ — a static site that works under any sub-path
    ./deploy.sh             # Reasoning School's own deploy (needs its Pi)

## Credits and licences

- three-slicer / three-slicer-viewer — AGPL-3.0 / MIT, derived from OrcaSlicer (AGPL-3.0) and PrusaSlicer (AGPL-3.0).
- manifold-3d — Apache-2.0. fflate — MIT. three.js — MIT. React — MIT.
- The Anycubic Photon file layout follows the UVtools project's documentation of the format (AGPL-3.0).
- Everything in `src/` is © Reasoning School (OPC) Pvt Ltd, under the AGPL-3.0 (see LICENSE).
