// RS Print's preparation worker: orientation and hollowing run here so the page stays responsive on a phone.
// Messages: {id, type: "orient" | "hollow" | "anycubic" | "sl1" | "strength" | "optimize", positions: Float32Array, opts}
//   → {id, progress, preview?} while working, then {id, ok, result} | {id, ok: false, error}. See CONTRACTS.md.
import { bestOrientations } from "./orient.js";
import { hollow } from "./hollow.js";
import { sl1ToAnycubic, ANYCUBIC_PRINTERS } from "./anycubic.js";
import { repairSl1 } from "./redraw.js";
import { solveStrength } from "./fea.js";
import { optimizeShape, optimizeOptions } from "./topo.js";

/** The ArrayBuffers of every whole-buffer typed array inside a result (each once), to hand over instead of copying. */
function transferables(obj, out = new Set(), depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 6) return out;
  if (ArrayBuffer.isView(obj)) { if (obj.byteOffset === 0 && obj.byteLength === obj.buffer.byteLength) out.add(obj.buffer); return out; }
  for (const v of Array.isArray(obj) ? obj : Object.values(obj)) transferables(v, out, depth + 1);
  return out;
}

self.onmessage = async (e) => {
  const { id, type, positions, opts } = e.data;
  try {
    if (type === "orient") {
      const result = bestOrientations(positions, opts);
      self.postMessage({ id, ok: true, result });
    } else if (type === "hollow") {
      const result = await hollow(positions, opts);
      self.postMessage({ id, ok: true, result }, [result.positions.buffer]);
    } else if (type === "anycubic") {
      // the resin slice (.sl1) → an Anycubic Photon file, off the page's thread (a thousand 10-megapixel masks)
      const printer = ANYCUBIC_PRINTERS.find((p) => p.id === opts.printer);
      const out = sl1ToAnycubic(positions, printer, { name: opts.name, display: opts.display, onProgress: (done, total) => self.postMessage({ id, progress: done / total }) });
      self.postMessage({ id, ok: true, result: out }, [out.bytes.buffer]);
    } else if (type === "sl1") {
      // printers that read .sl1 themselves: the same file with wrongly drawn layers put right
      const out = repairSl1(positions, opts.display, { onProgress: (done, total) => self.postMessage({ id, progress: done / total }) });
      self.postMessage({ id, ok: true, result: out }, [out.bytes.buffer]);
    } else if (type === "strength") {
      // "Will it hold?": linear static FEA on a voxel grid (fea.js)
      const result = solveStrength(positions, { refine: true, ...opts, onProgress: (f) => self.postMessage({ id, progress: f }) });
      self.postMessage({ id, ok: true, result });
    } else if (type === "optimize") {
      // "Make it lighter": shape optimisation (topo.js). opts.fractions → several outcomes (an array), else one.
      const { fractions, ...o } = opts || {};
      const onProgress = (f, preview) => {
        if (preview && preview.positions) self.postMessage({ id, progress: f, preview }, [preview.positions.buffer]);
        else self.postMessage({ id, progress: f });
      };
      const result = Array.isArray(fractions) && fractions.length
        ? await optimizeOptions(positions, { ...o, onProgress }, fractions)
        : await optimizeShape(positions, { ...o, onProgress });
      self.postMessage({ id, ok: true, result }, [...transferables(result)]);
    } else {
      self.postMessage({ id, ok: false, error: "unknown job " + type });
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
};
