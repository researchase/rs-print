// RS Print's preparation worker: orientation and hollowing run here so the page stays responsive on a phone.
// Messages: {id, type: "orient" | "hollow", positions: Float32Array, opts} → {id, ok, result} | {id, ok: false, error}
import { bestOrientations } from "./orient.js";
import { hollow } from "./hollow.js";
import { sl1ToAnycubic, ANYCUBIC_PRINTERS } from "./anycubic.js";
import { solveStrength } from "./fea.js";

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
      const out = sl1ToAnycubic(positions, printer, { name: opts.name, onProgress: (done, total) => self.postMessage({ id, progress: done / total }) });
      self.postMessage({ id, ok: true, result: out }, [out.bytes.buffer]);
    } else if (type === "strength") {
      // "Will it hold?": linear static FEA on a voxel grid (fea.js)
      const result = solveStrength(positions, { refine: true, ...opts, onProgress: (f) => self.postMessage({ id, progress: f }) });
      self.postMessage({ id, ok: true, result });
    } else {
      self.postMessage({ id, ok: false, error: "unknown job " + type });
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
};
