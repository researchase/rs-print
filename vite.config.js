import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// RS Print's small changes to three-slicer-viewer's export button (AGPL — this file is the published change):
// the resin button names the file the printer really gets (".pm3n", not "SL1"), and printers that read plain
// G-code (everything but Bambu) get plain .gcode as the main button instead of .gcode.3mf. Set from App.jsx.
const rsViewerLabels = {
  name: "rs-viewer-labels",
  enforce: "pre",
  transform(code, id) {
    if (!/three-slicer-viewer[\\/]dist[\\/]index\.js$/.test(id)) return null;
    const out = code
      .replace('let y = "Export SL1";', 'let y = globalThis.__rsSl1Label || "Export SL1";')
      .replace('return o && (y = "Save SL1")', 'return o && (y = globalThis.__rsSl1Save || "Save SL1")')
      .replace("if (s && !n && c) {", "if (s && !n && c && !globalThis.__rsPlainGcode) {");
    if (out === code || (out.match(/globalThis\.__rs/g) || []).length !== 3) throw new Error("rs-viewer-labels: three-slicer-viewer changed, update vite.config.js");
    return { code: out, map: null };
  },
};

// RS Print is served at /learn/print/ — relative paths so any sub-path works.
// three-slicer needs ES-module workers and top-level await (its README "Bundler notes").
export default defineConfig({
  base: "./",
  plugins: [rsViewerLabels, react()],
  worker: { format: "es" },
  optimizeDeps: { exclude: ["three-slicer-viewer"] },
  build: { target: "es2022", chunkSizeWarningLimit: 8000 },
  test: { environment: "node", testTimeout: 120000 },
});
