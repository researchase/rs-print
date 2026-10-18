import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// RS Print is served at /learn/print/ — relative paths so any sub-path works.
// three-slicer needs ES-module workers and top-level await (its README "Bundler notes").
export default defineConfig({
  base: "./",
  plugins: [react()],
  worker: { format: "es" },
  build: { target: "es2022", chunkSizeWarningLimit: 8000 },
  test: { environment: "node", testTimeout: 120000 },
});
