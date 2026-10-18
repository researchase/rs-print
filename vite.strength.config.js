// The Strength test panel for RS Workshop: one ES module + its worker, built into dist/strength/ (deploy.sh runs it
// after the main build). The workshop imports /learn/print/strength/strength.js when MAKE › Strength test is tapped.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  plugins: [react()],
  define: { "process.env.NODE_ENV": '"production"' },
  worker: { format: "es" },
  build: {
    target: "es2022", outDir: "dist/strength", emptyOutDir: true, chunkSizeWarningLimit: 8000,
    lib: { entry: "src/strength/entry.jsx", formats: ["es"], fileName: () => "strength.js" },
  },
});
