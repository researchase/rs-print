// RS Print — Reasoning School's slicer for 3D printing (filament and resin), in the browser.
// Prepare (ours): load the part (from RS Workshop or a file) → pick a printer or type a bed → best orientation →
// resin: hollow + drain holes. Slice (three-slicer, OrcaSlicer/PrusaSlicer's engine): supports, slicing, layer preview,
// export — G-code, .sl1, or an Anycubic Photon file. AGPL-3.0: source at github.com/researchase/rs-print.
import { useEffect, useMemo, useRef, useState } from "react";
import Viewport from "three-slicer/viewer";
import { printerSettings, printerKeys, applyPreset, filamentPresets, resinCatalog } from "three-slicer/settings";
import Preview3D from "./Preview3D.jsx";
import TestView, { adjacency, regionFrom } from "./TestView.jsx";
import { setupFromReport, pickRetest, matchTriangle } from "./lib/retest.js";
import { MATERIALS } from "./lib/fea.js";
import { PRINTERS, bedOf, bedGcode, clampBed, BED_MIN, BED_MAX } from "./printers.js";
import { parseStl, toStl, bounds, applyMatrix, volume } from "./lib/mesh.js";
import * as anycubic from "./lib/anycubic.js";

const HANDOFF = "rs-print.stl";
window.__rsPrintTools = { parseAnycubic: anycubic.parseAnycubic };   // RS Workshop saves the part here (the browser's private storage, same site)

// one worker for orientation and hollowing
let worker = null, seq = 0;
const waiting = new Map();
function job(type, positions, opts, onProgress) {
  if (!worker) {
    worker = new Worker(new URL("./lib/prep.worker.js", import.meta.url), { type: "module" });
    worker.onmessage = (e) => {
      const w = waiting.get(e.data.id);
      if (!w) return;
      if (e.data.progress != null) { if (w.onProgress) w.onProgress(e.data.progress); return; }
      waiting.delete(e.data.id);
      e.data.ok ? w.resolve(e.data.result) : w.reject(new Error(e.data.error));
    };
  }
  const id = ++seq;
  return new Promise((resolve, reject) => { waiting.set(id, { resolve, reject, onProgress }); worker.postMessage({ id, type, positions: positions.slice(), opts }); });
}

// the screen the slice was made for, and what to say when some of its layers had to be drawn again
const displayOf = (s) => Object.fromEntries(Object.entries(s || {}).filter(([k]) => k.startsWith("display_")));
const redrawnNote = (list) => (list && list.length ? ` ${list.length} layer${list.length === 1 ? " that came out wrong was" : "s that came out wrong were"} put right.` : "");

function settingsFor(p, custom) {
  let s = applyPreset({}, printerSettings(p.base) || {}, printerKeys);
  s = { ...s, ...(p.override || {}) };
  if (p.tech === "sla") {
    s.printer_technology = "SLA";
    const ap = p.anycubic && anycubic.ANYCUBIC_PRINTERS && anycubic.ANYCUBIC_PRINTERS.find((a) => a.id === p.anycubic);
    if (ap && anycubic.slicerSettings) s = { ...s, ...anycubic.slicerSettings(ap) };
    if (p.custom) {
      const px = 0.05;   // a typical 50 µm pixel when the student only knows the bed
      Object.assign(s, { display_width: custom.w, display_height: custom.d, max_print_height: custom.h,
        display_pixels_x: Math.round(custom.w / px), display_pixels_y: Math.round(custom.d / px) });
    }
    Object.assign(s, { supports_enable: true, pad_enable: true });
  } else {
    s.printer_technology = "FFF";
    if (p.custom) {
      s.printable_area = [[0, 0], [custom.w, 0], [custom.w, custom.d], [0, custom.d]]; s.printable_height = custom.h;
      Object.assign(s, bedGcode(custom.w, custom.d));
    }
    // organic tree supports: they grow around the part like branches and snap off cleanly
    Object.assign(s, { enable_support: true, support_type: "tree(auto)", support_style: "organic" });
  }
  return s;
}

function download(bytes, filename, type = "application/octet-stream") {
  const url = URL.createObjectURL(bytes instanceof Blob ? bytes : new Blob([bytes], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// which way a push acts: "down" hangs toward the floor (−z); "push" goes straight into the tapped face, against its outward
// normal averaged over the picked region
function unitFor(P, tris, dir) {
  if (dir !== "push") return [0, 0, -1];
  let nx = 0, ny = 0, nz = 0;
  for (const t of tris) { const q = t * 9;
    const ux = P[q + 3] - P[q], uy = P[q + 4] - P[q + 1], uz = P[q + 5] - P[q + 2], vx = P[q + 6] - P[q], vy = P[q + 7] - P[q + 1], vz = P[q + 8] - P[q + 2];
    nx += uy * vz - uz * vy; ny += uz * vx - ux * vz; nz += ux * vy - uy * vx; }
  const l = Math.hypot(nx, ny, nz) || 1;
  return [-nx / l, -ny / l, -nz / l];
}

// a bed size field: typed freely, taken (and kept within 20–1000 mm) when the student leaves it or presses Enter
function BedInput({ value, onCommit }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const commit = () => { const v = clampBed(text, value); setText(String(v)); if (v !== value) onCommit(v); };
  return <input type="number" inputMode="decimal" min={BED_MIN} max={BED_MAX} value={text} onChange={(e) => setText(e.target.value)}
    onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } }} />;
}

// the slicer viewer on a phone (see slicerRef below)
const VIEWER_PHONE_CSS = `@media (max-width: 720px) {
  .app-body { flex-direction: column; }
  .viewport-col { flex: 1 1 0; min-height: 180px; width: 100%; }
  .sidebar { flex: 0 1 auto; width: 100%; max-height: 48%; border-left: 0; border-top: 1px solid var(--_light-border); }
  .topbar { overflow-x: auto; overflow-y: hidden; scrollbar-width: none; }
  .topbar > * { flex-shrink: 0; }
  .side-bottom .slice-btn, .side-bottom .export-btn, .side-bottom button { min-height: 40px; }
  .stats-card { bottom: 8px; left: 8px; font-size: 12px; line-height: 1.5; padding: 6px 10px; }
}`;

export default function App() {
  const [part, setPart] = useState(null);              // {name, positions}
  const [printerId, setPrinterId] = useState(() => {
    const q = (location.search.match(/[?&]tech=(fdm|sla|filament|resin)/) || [])[1];
    if (q) return /fdm|filament/.test(q) ? "rs-diy" : "photon-mono-2";
    try { const last = localStorage.getItem("rs-print-printer"); if (last && PRINTERS.some((x) => x.id === last)) return last; } catch (e) { /* private mode */ }
    return "photon-mono-2";
  });
  useEffect(() => { try { localStorage.setItem("rs-print-printer", printerId); } catch (e) { /* private mode */ } }, [printerId]);
  // the viewer's export button (vite.config.js rsViewerLabels): the file this printer really takes
  {
    const pr = PRINTERS.find((x) => x.id === printerId);
    const ext = pr && pr.anycubic && anycubic.ANYCUBIC_PRINTERS ? (anycubic.ANYCUBIC_PRINTERS.find((a) => a.id === pr.anycubic) || {}).ext : null;
    globalThis.__rsSl1Label = ext ? "Export ." + ext : "Export .sl1";
    globalThis.__rsSl1Save = ext ? "Save ." + ext : "Save .sl1";
    globalThis.__rsPlainGcode = !(pr && /bambu/i.test(pr.base || ""));
  }
  const [custom, setCustom] = useState({ w: 200, d: 200, h: 200 });
  const [settings, setSettings] = useState(() => settingsFor(PRINTERS.find((p) => p.id === "photon-mono-2"), { w: 200, d: 200, h: 200 }));
  const [options, setOptions] = useState(null);        // orientation choices
  const [pick, setPick] = useState(0);
  const [busy, setBusy] = useState("");
  const [hollowOn, setHollowOn] = useState(false);
  const [wall, setWall] = useState(2);
  const [holeCount, setHoleCount] = useState(2);
  const [holeD, setHoleD] = useState(3);
  const [hollowed, setHollowed] = useState(null);       // result of hollow()
  const [stage, setStage] = useState(() => (/[?&]test=1/.test(location.search) ? "test" : "prepare"));
  // "Will it hold?" — the strength check
  const [matId, setMatId] = useState("pla");
  const [tool, setTool] = useState("fix");                 // "fix" | "load"
  const [fixedSets, setFixedSets] = useState([]);          // [[triangle indices]]
  const [loadSets, setLoadSets] = useState([]);            // [{triangles, force, at}]
  const [kg, setKg] = useState(1);
  const [dir, setDir] = useState("down");                  // "down" (a hanging weight) | "push" (into the face)
  const [strength, setStrength] = useState(null);
  const [showBend, setShowBend] = useState(false);
  const [relColours, setRelColours] = useState(false);
  const viewRef = useRef(null);
  // on a phone the part sits above the steps: after choosing what a tap does, bring the part back into view
  const chooseTool = (t) => { setTool(t); if (window.innerWidth < 720 && viewRef.current) viewRef.current.scrollIntoView({ behavior: "smooth", block: "start" }); };
  const [sliced, setSliced] = useState(null);
  const [layers, setLayers] = useState(0);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [handoff, setHandoff] = useState(null);
  // One slice per part/settings, asked for by us: the viewer's auto-slice kept re-slicing resin parts in a loop (18 Oct).
  const [sliceTok, setSliceTok] = useState(0);
  const fileInput = useRef(null);

  const printer = PRINTERS.find((p) => p.id === printerId);
  const tech = printer.tech;
  const bed = useMemo(() => bedOf(settings), [settings]);

  // a new printer: its settings, and a sensible default material
  useEffect(() => {
    setSettings(settingsFor(printer, custom));
    let live = true;
    if (tech === "fdm") {
      filamentPresets().then((f) => {
        // plain PLA first: the friendliest material, and the only one an unheated bed (our DIY printer) holds
        const all = [...(f.recommendedFor(printer.base) || []), ...(f.listFor(printer.base) || [])];
        const nm = (x) => x.name || x;
        const pla = all.find((x) => /generic pla @|generic pla$/i.test(nm(x))) || all.find((x) => /\bPLA\b/i.test(nm(x)) && !/silk|matte|high speed|cf|wood/i.test(nm(x))) || all.find((x) => /PLA/i.test(nm(x)));
        if (live && pla) setSettings((cur) => {
          let s = applyPreset(cur, f.settingsFor(nm(pla)), f.keys);
          s = { ...s, filament_settings_id: [nm(pla)], filament_type: ["PLA"] };
          if (printer.id === "rs-diy") for (const k of ["cool_plate_temp", "eng_plate_temp", "hot_plate_temp", "textured_plate_temp",
            "cool_plate_temp_initial_layer", "eng_plate_temp_initial_layer", "hot_plate_temp_initial_layer", "textured_plate_temp_initial_layer"]) s[k] = [0];
          return s;
        });
      }).catch(() => {});
    } else {
      const resins = Array.isArray(resinCatalog) ? resinCatalog : [];
      const bundle = /prusa/i.test(printer.base) ? "PrusaResearchSLA" : "AnycubicSLA";
      const r = resins.find((x) => x.bundle === bundle && /grey|gray/i.test(x.name)) || resins.find((x) => x.bundle === bundle && /standard/i.test(x.name))
        || resins.find((x) => x.bundle === bundle);
      if (r) setSettings((cur) => ({ ...cur, sla_material_settings_id: r.name, exposure_time: r.exposure_time, initial_exposure_time: r.initial_exposure_time, layer_height: r.layerHeight || 0.05 }));
    }
    setOptions(null); setHollowed(null);
    return () => { live = false; };
  }, [printerId, custom.w, custom.d, custom.h]);

  // the part handed over from RS Workshop, if there is one
  useEffect(() => {
    (async () => {
      try {
        const root = await navigator.storage.getDirectory();
        const f = await (await root.getFileHandle(HANDOFF)).getFile();
        if (!f.size) return;
        let name = "My part";
        try { name = localStorage.getItem("rs-print-name") || name; } catch (e) { /* private mode */ }
        setPart({ name, positions: parseStl(await f.arrayBuffer()), fromWorkshop: true });
      } catch (e) { /* nothing handed over: the student opens a file */ }
    })();
  }, []);

  const openFile = async (f) => {
    if (!f) return;
    setError("");
    try {
      const pos = parseStl(await f.arrayBuffer());
      if (!pos.length) throw new Error("empty");
      setPart({ name: f.name.replace(/\.stl$/i, ""), positions: pos });
      setOptions(null); setHollowed(null); setStage((st) => (st === "test" ? "test" : "prepare"));
    } catch (e) { setError("That file didn't open. RS Print reads STL files: in RS Workshop, use File › Save as mesh…"); }
  };

  // a new part starts a fresh strength test
  useEffect(() => { setFixedSets([]); setLoadSets([]); setStrength(null); setShowBend(false); }, [part]);

  // orientation choices, whenever the part or the printer changes
  useEffect(() => {
    if (!part) return;
    let live = true;
    setBusy("Finding the best way up…");
    // filament: keep 3 mm clear each side for the skirt and the slicer's margin, or the slicer refuses the G-code
    const fitBed = tech === "fdm" ? { ...bed, w: Math.max(10, bed.w - 6), d: Math.max(10, bed.d - 6) } : bed;
    job("orient", part.positions, { tech, bed: fitBed, count: 3 })
      .then((r) => { if (live) { setOptions(r); setPick(0); setHollowed(null); } })
      .catch((e) => live && setError("Couldn't work out the orientation: " + e.message))
      .finally(() => live && setBusy(""));
    return () => { live = false; };
  }, [part, tech, bed.w, bed.d, bed.h]);

  const oriented = useMemo(() => {
    if (!part) return null;
    const o = options && options[pick];
    return o ? applyMatrix(part.positions, o.matrix) : part.positions;
  }, [part, options, pick]);

  const runHollow = async () => {
    if (!oriented) return;
    setBusy("Hollowing and placing drain holes…"); setError("");
    try {
      const r = await job("hollow", oriented, { wall, holes: { count: holeCount, diameter: holeD, auto: true }, up: [0, 0, 1] });
      setHollowed(r);
    } catch (e) { setError("Couldn't hollow this part: " + e.message); }
    setBusy("");
  };
  useEffect(() => { setHollowed(null); }, [oriented, wall, holeCount, holeD]);

  const prepared = (tech === "sla" && hollowOn && hollowed) ? hollowed.positions : oriented;

  // into the slicer, origin-centred (the engine seats the part on the bed itself)
  const toSlicer = () => {
    const b = bounds(prepared);
    const cx = (b.min[0] + b.max[0]) / 2, cy = (b.min[1] + b.max[1]) / 2;
    const m = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -cx, -cy, -b.min[2], 1]);
    const file = new File([toStl(applyMatrix(prepared, m), part.name)], (part.name || "part") + ".stl", { type: "model/stl" });
    setHandoff({ key: Date.now(), files: [file] });
    setSliced(null); setLayers(0); setStage("slice");
  };

  // Anycubic printers: the resin slice (.sl1) becomes a Photon file the printer reads. Every resin file also has the
  // layers the slicer drew wrongly put right on the way out (lib/redraw.js).
  // RS Workshop's rule (Ashwin, 19 Oct 2026): during the free trial a design's 3D file doesn't leave for the device —
  // that comes with a paid plan or a Violet top-up (/api/enroll/me → can_export). Printing is free, so G-code and
  // resin files always save; the viewer's "Save as 3mf" / "STL" of a part handed over from RS Workshop wait (gate gap A).
  const [canExport, setCanExport] = useState(null);
  useEffect(() => {
    let t = "";
    try { t = localStorage.getItem("violet_token") || ""; } catch (e) { /* private mode */ }
    if (t.split(".").length !== 3) { setCanExport(false); return; }
    fetch("/api/enroll/me", { headers: { Authorization: "Bearer " + t } }).then((r) => (r.ok ? r.json() : null))
      .then((j) => setCanExport(!!(j && j.can_export)), () => setCanExport(false));
  }, []);
  const isDesignFile = (name) => /\.stl$/i.test(name) || (/\.3mf$/i.test(name) && !/\.gcode\.3mf$/i.test(name));
  const onExport = (file, filename) => {
    if (isDesignFile(filename) && part && part.fromWorkshop && canExport !== true) {
      setNote("Downloading the 3D file of your RS Workshop design comes with a paid plan or a Violet credit top-up. Printing it is free: slice it and use Export.");
      return true;
    }
    if (/\.sl1$/i.test(filename) && printer.anycubic) {
      (async () => {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          setNote("Making the Anycubic file… 0%");
          const out = await job("anycubic", bytes, { printer: printer.anycubic, name: part && part.name, display: displayOf(settings) },
            (f) => setNote("Making the Anycubic file… " + Math.round(f * 100) + "%"));
          window.__rsPrintLast = { sl1: bytes, out };   // for checking a file by hand (parseAnycubic below)
          download(out.bytes, out.filename);
          setNote("Saved " + out.filename + ". Copy it to the printer's USB stick and print." + redrawnNote(out.redrawn));
        } catch (e) { setError("Couldn't make the Anycubic file (" + e.message + "). Saved the .sl1 instead."); download(file, filename); }
      })();
      return true;
    }
    // G-code is named after the part, like the resin files (the viewer would call it plate_1.gcode)
    if (/\.gcode$/i.test(filename)) { download(file, (part && part.name || "part") + ".gcode"); return true; }
    if (/\.sl1$/i.test(filename)) {
      (async () => {
        try {
          setNote("Checking the layers… 0%");
          const out = await job("sl1", new Uint8Array(await file.arrayBuffer()), { display: displayOf(settings) },
            (f) => setNote("Checking the layers… " + Math.round(f * 100) + "%"));
          download(out.bytes, filename);
          setNote("Saved " + filename + "." + redrawnNote(out.redrawn));
        } catch (e) { setError("Couldn't check the layers (" + e.message + "). Saved the file as the slicer made it."); download(file, filename); }
      })();
      return true;
    }
    return false;
  };

  // watch it build: from the first layer up, one at a time (the viewer's own ↑ / ↓ keys)
  const watch = () => {
    if (!layers) return;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    const key = (k, shift) => window.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: k, shiftKey: !!shift, bubbles: true }));
    for (let i = 0; i < Math.ceil(layers / 10) + 2; i++) key("ArrowDown", true);
    let i = 0;
    const step = Math.max(12, Math.min(60, 6000 / layers));
    const t = setInterval(() => { key("ArrowUp"); if (++i >= layers) clearInterval(t); }, step);
  };

  // the viewer's own settings changes
  const vpSet = (u) => setSettings((prev) => (typeof u === "function" ? u(prev) : u));
  // The viewer gets stable props: a re-render with new callbacks made it slice again and again (18 Oct).
  const cb = useRef({});
  cb.current = { onExport, setSliced, setLayers, setError };
  const viewer = useMemo(() => handoff && (
    <Viewport key={handoff.key} files={handoff.files} settings={settings} setSettings={vpSet} sliceRequest={sliceTok} versionBadge={false}
      onExport={(f, n) => cb.current.onExport(f, n)}
      onSliced={(r) => cb.current.setSliced(r)}
      onEvent={(ev) => { if (ev.type === "layerCount") cb.current.setLayers(ev.value || 0); if (ev.type === "error" && ev.value) cb.current.setError(String(ev.value.message || ev.value)); }} />
  ), [handoff, settings, sliceTok]);
  useEffect(() => {
    if (!handoff) return;
    const t = setTimeout(() => setSliceTok((n) => n + 1), 600);   // after mount: the mount value is inert
    return () => clearTimeout(t);
  }, [handoff, settings]);
  // The viewer lays out for a desktop (a 384 px settings column beside the 3D view): on a portrait phone that made the
  // page 801 px wide and the 3D view covered "Export G-code" (C-PH-04). Its chrome lives in a shadow root, so our
  // phone layout goes in there: the 3D view on top, the settings and Slice / Export below, every button tappable.
  const slicerRef = useRef(null);
  useEffect(() => {
    if (stage !== "slice" || !handoff) return;
    let tries = 0, t = 0;
    const put = () => {
      const host = slicerRef.current && [...slicerRef.current.querySelectorAll("*")].find((e) => e.shadowRoot);
      if (host && !host.shadowRoot.getElementById("rs-phone")) {
        const st = document.createElement("style");
        st.id = "rs-phone";
        st.textContent = VIEWER_PHONE_CSS;
        host.shadowRoot.appendChild(st);
      }
      if (!host && ++tries < 100) t = setTimeout(put, 100);
    };
    put();
    return () => clearTimeout(t);
  }, [stage, handoff]);
  const material = MATERIALS.find((m) => m.id === matId) || MATERIALS[0];
  // Tapping a face that is already held / pushed takes it off again (no doubled loads). Each push keeps its own
  // direction; the weight slider sets every push's weight, so moving it after tapping still counts.
  const onTestPick = useMemo(() => (tris, at) => {
    setStrength(null);
    const same = (set) => set.length && tris.length && set.includes(tris[0]);
    if (tool === "fix") {
      tapAt.current.set(tris, at);
      setFixedSets((cur) => (cur.some(same) ? cur.filter((x) => !same(x)) : [...cur, tris]));
      return;
    }
    const unit = unitFor(part.positions, tris, dir);
    setLoadSets((cur) => (cur.some((l) => same(l.triangles)) ? cur.filter((l) => !same(l.triangles)) : [...cur, { triangles: tris, unit, at, dir }]));
  }, [tool, dir, part]);
  // "Hangs down" / "Pushes on the face" turns the push placed last too, like the workshop's panel (RP-13: the choice only
  // applied to pushes tapped afterwards, so Test it gave the same answer)
  const chooseDir = (d) => {
    setDir(d);
    setLoadSets((cur) => {
      if (!cur.length || !part) return cur;
      const l = cur[cur.length - 1];
      return l.dir === d ? cur : [...cur.slice(0, -1), { ...l, dir: d, unit: unitFor(part.positions, l.triangles, d) }];
    });
    setStrength(null);
  };
  const loadsNow = useMemo(() => loadSets.map((l) => ({ ...l, force: l.unit.map((u) => u * kg * 9.81) })), [loadSets, kg]);
  // ---- the test, and testing again after Violet (or the student) changed the design ----
  const tapAt = useRef(new Map());                       // a held face's triangles → where it was tapped
  const [before, setBefore] = useState(null);            // the last test of the earlier design, for "before → after"
  const [violetNote, setVioletNote] = useState("");
  const normalAt = (P, t) => {
    const q = t * 9, ux = P[q + 3] - P[q], uy = P[q + 4] - P[q + 1], uz = P[q + 5] - P[q + 2], vx = P[q + 6] - P[q], vy = P[q + 7] - P[q + 1], vz = P[q + 8] - P[q + 2];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx], l = Math.hypot(...n) || 1;
    return [n[0] / l, n[1] / l, n[2] / l];
  };
  const centroid = (P, tris) => { const c = [0, 0, 0]; let n = 0; for (const t of tris) for (let k = 0; k < 9; k++) { c[k % 3] += P[t * 9 + k]; if (k % 3 === 0) n++; } return c.map((v) => v / Math.max(1, n)); };
  const pickOf = (P, tris, at) => ({ at: at || centroid(P, tris), n: normalAt(P, tris[0]) });
  // the same face on a changed design: facing the same way and through (nearly) the old tap point, grown to its face;
  // null when there is none (RP-14: a turned part used to match a different face and report a meaningless number)
  const findFace = (P, nb, total, pk) => {
    const t = matchTriangle(P, pk);
    return t >= 0 ? regionFrom(P, nb, t, total) : null;
  };
  const testWith = async (fs, ls, mat, kgv) => {
    if (!part) return null;
    setBusy("Testing… 0%"); setError(""); setStrength(null);
    let r = null;
    try {
      r = await job("strength", part.positions, { material: mat, fixed: fs, loads: ls.map((l) => ({ triangles: l.triangles, force: l.unit.map((u) => u * kgv * 9.81) })) },
        (f) => setBusy("Testing… " + Math.round(f * 100) + "%"));
      setStrength(r);
      // remembered in this tab, so "Test it again" after a change can set the same test up on the new design
      const P = part.positions;
      try {
        sessionStorage.setItem("rs-strength-last", JSON.stringify({
          matId: mat.id, kg: kgv,
          fixed: fs.map((t) => pickOf(P, t, tapAt.current.get(t))),
          loads: ls.map((l) => ({ ...pickOf(P, l.triangles, l.at), unit: l.unit, dir: l.dir })),
          result: { words: r.summary && r.summary.words, sf: r.limitSafetyFactor ?? r.safetyFactor, maxStress: r.maxStress, bend: r.maxDisplacement, massG: r.stats && r.stats.massG },
        }));
      } catch (e) { /* private mode: no "before" */ }
    } catch (e) { setError("Couldn't test it: " + e.message); }
    setBusy("");
    return r;
  };
  const runTest = () => { setBefore(null); setVioletNote(""); return testWith(fixedSets, loadSets, material, kg); };
  // ?retest=<id>: RS Workshop changed the design and sent it back — set the SAME test up on it (the one Violet was asked
  // about: RS Workshop hands its report over in localStorage "rs-strength-retest" with this id) and test again.
  // A reload of this page repeats that same retest with the same "before" (not the retest's own result).
  const retested = useRef(false);
  useEffect(() => {
    const q = location.search.match(/[?&]retest=([^&#]+)/);
    if (!part || retested.current || !q) return;
    retested.current = true;
    const id = decodeURIComponent(q[1]);
    const read = (st, k) => { try { return JSON.parse(st.getItem(k) || "null"); } catch (e) { return null; } };
    let handed = null;
    try { const h = read(localStorage, "rs-strength-retest"); if (h && h.report) handed = { id: h.id, setup: setupFromReport(h.report, MATERIALS) }; } catch (e) { /* private mode */ }
    let navType = "navigate";
    try { navType = (performance.getEntriesByType("navigation")[0] || {}).type || "navigate"; } catch (e) { /* old browser */ }
    const last = pickRetest({ id, handed, memo: read(sessionStorage, "rs-strength-retest-of"), tabLast: read(sessionStorage, "rs-strength-last"), navType });
    if (!last) return;
    try { sessionStorage.setItem("rs-strength-retest-of", JSON.stringify({ id, last })); } catch (e) { /* private mode */ }
    const P = part.positions, nb = adjacency(P);
    let total = 0; for (let t = 0; t < P.length / 9; t++) { const q = t * 9;
      const ux = P[q + 3] - P[q], uy = P[q + 4] - P[q + 1], uz = P[q + 5] - P[q + 2], vx = P[q + 6] - P[q], vy = P[q + 7] - P[q + 1], vz = P[q + 8] - P[q + 2];
      total += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2; }
    const fs = last.fixed.map((pk) => { const r = findFace(P, nb, total, pk); if (r) tapAt.current.set(r, pk.at); return r; }).filter(Boolean);
    const ls = last.loads.map((pk) => { const r = findFace(P, nb, total, pk); return r ? { triangles: r, unit: pk.unit, at: pk.at, dir: pk.dir === "push" ? "push" : "down" } : null; }).filter(Boolean);
    const mat = MATERIALS.find((m) => m.id === last.matId) || MATERIALS[0];
    setMatId(mat.id); setKg(last.kg); setFixedSets(fs); setLoadSets(ls); setStage("test");
    if (fs.length !== last.fixed.length || ls.length !== last.loads.length) { setError("I couldn't find the same faces on the changed design, so I can't compare it with the test before. Tap where it is held and pushed again, then Test it."); return; }
    setTimeout(() => { testWith(fs, ls, mat, last.kg).then((r) => { if (r) setBefore(last.result); }); }, 50);
  }, [part]);
  // "Ask Violet to make it stronger": the report goes to the RS Workshop tab that opened this one
  const askViolet = () => {
    const w = window.opener;
    if (!w || w.closed || !strength) { setVioletNote("Open your design in RS Workshop and press 🧪 Test there, so Violet can change it."); return; }
    const P = part.positions;
    const report = {
      type: "rs-strength", name: part.name, material: material.name, matId: material.id, yieldMPa: material.yieldMPa, kg,
      words: strength.summary && strength.summary.words, safetyFactor: strength.limitSafetyFactor ?? strength.safetyFactor,
      maxStress: strength.maxStress, bend: strength.maxDisplacement, weakest: strength.weakest && strength.weakest.at,
      warnings: strength.warnings || [],
      holds: fixedSets.map((t) => pickOf(P, t, tapAt.current.get(t))),
      pushes: loadSets.map((l) => ({ ...pickOf(P, l.triangles, l.at), towards: l.unit.map((u) => Math.round(u * 100) / 100), unit: l.unit, dir: l.dir })),
    };
    try { w.postMessage(report, location.origin); w.focus(); } catch (e) { /* closed meanwhile */ }
    setVioletNote("Sent to Violet — she is answering in the RS Workshop tab. After she builds the change, press 🧪 Test it again there.");
  };
  const o = options && options[pick];
  const saved = hollowed && hollowed.cavityVolume ? Math.round(hollowed.cavityVolume / 100) / 10 : 0;

  return (
    <div className={"rsp " + stage}>
      <header className="rsp-bar">
        <a className="brand" href="/learn/workshop/" title="Back to RS Workshop"><i className="tri" /><b>RS</b> Print</a>
        {stage === "slice" && <button onClick={() => setStage("prepare")}>← Prepare</button>}
        {stage === "slice" && sliced && <button className="gold" onClick={watch}>▶ Watch it build</button>}
        {stage === "prepare" && part && <button onClick={() => setStage("test")}>🧪 Will it hold?</button>}
        {stage === "test" && <button onClick={() => setStage("prepare")}>← Print it</button>}
        <span className="grow" />
        <span className="who">{printer.name}</span>
      </header>

      {stage === "prepare" && (
        <main className="prep">
          <section className="panel">
            <h2>1 · Your part</h2>
            {part ? <p className="partname">{part.name} {part.fromWorkshop && <small>from RS Workshop</small>}</p>
                  : <p>Open an STL file, or in RS Workshop choose <b>MAKE › 3D print</b> to bring your design here.</p>}
            <button onClick={() => fileInput.current.click()}>{part ? "Open another file" : "Open an STL file"}</button>

            <h2>2 · Your printer</h2>
            <div className="techs">
              <button className={tech === "fdm" ? "on" : ""} onClick={() => setPrinterId("rs-diy")}>Filament</button>
              <button className={tech === "sla" ? "on" : ""} onClick={() => setPrinterId("photon-mono-2")}>Resin</button>
            </div>
            <select value={printerId} onChange={(e) => setPrinterId(e.target.value)}>
              {PRINTERS.filter((p) => p.tech === tech).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            {printer.note && <p className="hint">{printer.note}</p>}
            {printer.custom && (
              <div className="bedin">
                {["w", "d", "h"].map((k) => (
                  <label key={k}>{{ w: "Width", d: "Depth", h: "Height" }[k]}
                    <BedInput value={custom[k]} onCommit={(v) => setCustom((c) => ({ ...c, [k]: v }))} /> mm</label>
                ))}
              </div>
            )}
            <p className="hint">Bed {Math.round(bed.w)} × {Math.round(bed.d)} mm, up to {Math.round(bed.h)} mm tall.</p>

            {part && <>
              <h2>3 · Which way up?</h2>
              {busy.startsWith("Finding") && <p className="busy">{busy}</p>}
              {options && options.map((op, i) => (
                <button key={i} className={"choice" + (i === pick ? " on" : "") + (op.fits ? "" : " nofit")} onClick={() => setPick(i)}>
                  <b>{i === 0 ? "★ " : ""}{op.label}</b>
                  <span>{op.fits ? op.reasons.join(" · ") : "Doesn't fit this printer's bed"}</span>
                </button>
              ))}
              {tech === "sla" && <>
                <h2>4 · Hollow it? <small>saves resin</small></h2>
                <label className="row"><input type="checkbox" checked={hollowOn} onChange={(e) => setHollowOn(e.target.checked)} /> Hollow the part, with drain holes</label>
                {hollowOn && <>
                  <label className="row">Wall <input type="range" min="1" max="4" step="0.5" value={wall} onChange={(e) => setWall(+e.target.value)} /> {wall} mm</label>
                  <label className="row">Drain holes <input type="range" min="1" max="4" step="1" value={holeCount} onChange={(e) => setHoleCount(+e.target.value)} /> {holeCount}</label>
                  <label className="row">Hole size <input type="range" min="2" max="5" step="0.5" value={holeD} onChange={(e) => setHoleD(+e.target.value)} /> {holeD} mm</label>
                  <button onClick={runHollow} disabled={!!busy}>{hollowed ? "Hollow again" : "Hollow it"}</button>
                  {busy.startsWith("Hollow") && <p className="busy">{busy}</p>}
                  {hollowed && <div className="result">
                    {saved > 0 && <p>Saves about <b>{saved} ml</b> of resin.</p>}
                    {(hollowed.holes || []).map((h, i) => <p key={i} className="hint">● Hole {i + 1}: {h.why}</p>)}
                    {(hollowed.warnings || []).map((w, i) => <p key={"w" + i} className="warn">{w}</p>)}
                  </div>}
                </>}
              </>}
              {o && !o.fits && <p className="warn">This way up doesn't fit {printer.name}'s bed ({Math.round(bed.w)} × {Math.round(bed.d)} × {Math.round(bed.h)} mm). {options && options.some((x) => x.fits) ? "Choose a way up that fits." : "Make the part smaller in RS Workshop, or choose a printer with a bigger bed."}</p>}
              <button className="gold big" disabled={!prepared || !!busy || (tech === "sla" && hollowOn && !hollowed) || (o && !o.fits)} onClick={toSlicer}>
                Next: supports and slicing →</button>
            </>}
            {error && <p className="warn">{error}</p>}
          </section>
          <section className="view">
            <Preview3D positions={prepared} bed={bed} tech={tech} holes={tech === "sla" && hollowOn && hollowed ? hollowed.holes : []} />
            {o && <p className="caption">{o.label}{o.metrics && o.metrics.height ? " · " + Math.round(o.metrics.height) + " mm tall" : ""}{prepared ? " · " + Math.round(volume(prepared) / 100) / 10 + " cm³" : ""}</p>}
          </section>
        </main>
      )}

      <input ref={fileInput} type="file" accept=".stl,model/stl" hidden onChange={(e) => openFile(e.target.files[0])} />
      {stage === "test" && (
        <main className="prep">
          <section className="panel">
            <h2>Will it hold?</h2>
            {!part && <>
              <p>Open a part to test: in RS Workshop choose <b>MAKE › Strength test</b>, or open an STL file here.</p>
              <button className="gold" onClick={() => fileInput.current && fileInput.current.click()}>Open an STL…</button>
            </>}
            {part && <>
              <p className="hint">{part.name}, tested the way it was designed (z up). Tap faces on the part.</p>
              <h2>1 · What is it made of?</h2>
              <select value={matId} onChange={(e) => { setMatId(e.target.value); setStrength(null); }}>
                {MATERIALS.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
              <h2>2 · What holds it still?</h2>
              <button className={"choice" + (tool === "fix" ? " on" : "")} onClick={() => chooseTool("fix")}>
                <b>🟩 Hold still</b><span>Tap the faces that are screwed or clamped (screw holes, the back that sits on a wall).</span></button>
              <p className="hint">{fixedSets.length ? fixedSets.length + (fixedSets.length === 1 ? " face held." : " faces held.") + " Tap a face again to let it go." : "Nothing held yet."} {fixedSets.length > 0 && <a href="#" onClick={(e) => { e.preventDefault(); setFixedSets([]); setStrength(null); }}>Clear</a>}</p>
              <h2>3 · What pushes on it?</h2>
              <label className="row">Weight <input type="range" min="0.1" max="20" step="0.1" value={kg} onChange={(e) => { setKg(+e.target.value); setStrength(null); }} /> {kg} kg</label>
              <div className="techs">
                <button className={dir === "down" ? "on" : ""} onClick={() => chooseDir("down")}>Hangs down</button>
                <button className={dir === "push" ? "on" : ""} onClick={() => chooseDir("push")}>Pushes on the face</button>
              </div>
              <p className="hint">{dir === "down" ? "Hangs down pulls toward the workshop's floor (down the z axis). Drew your part lying on its side? Use Pushes on the face."
                : "Pushes straight into the face you tap, like a finger pressing on it."}</p>
              <button className={"choice" + (tool === "load" ? " on" : "")} onClick={() => chooseTool("load")}>
                <b>🟧 Push here</b><span>Tap where the weight or push acts ({Math.round(kg * 9.81 * 10) / 10} N).</span></button>
              <p className="hint">{loadSets.length ? loadSets.length + (loadSets.length === 1 ? " push of " : " pushes, each ") + kg + " kg. Tap a face again to take it off." : "No load yet."} {loadSets.length > 0 && <a href="#" onClick={(e) => { e.preventDefault(); setLoadSets([]); setStrength(null); }}>Clear</a>}</p>
              <button className="gold big" disabled={!fixedSets.length || !loadSets.length || !!busy} onClick={runTest}>Test it</button>
              {busy.startsWith("Testing") && <p className="busy">{busy}</p>}
              {strength && <div className={"result " + (strength.summary && strength.summary.holds ? "holds" : "breaks")}>
                <p className="big-words">{strength.summary ? strength.summary.words : ""}</p>
                {before && !strength.empty && <p className="compare">Before the change: safety factor <b>{(before.sf || 0).toFixed(1)}</b>, it bent <b>{(before.bend || 0).toFixed(2)} mm</b>.
                  Now: <b>{(strength.limitSafetyFactor ?? strength.safetyFactor ?? 0).toFixed(1)}</b> and <b>{(strength.maxDisplacement || 0).toFixed(2)} mm</b>
                  {((strength.limitSafetyFactor ?? strength.safetyFactor) || 0) > (before.sf || 0) * 1.05 ? " — stronger." : ((strength.limitSafetyFactor ?? strength.safetyFactor) || 0) < (before.sf || 0) * 0.95 ? " — weaker than before." : " — about the same."}</p>}
                {!strength.empty && <p>Safety factor <b>{(strength.limitSafetyFactor ?? strength.safetyFactor ?? 0).toFixed(1)}</b> · biggest stress <b>{(strength.maxStress || 0).toFixed(1)} MPa</b> of {material.yieldMPa} MPa it can take · it bends <b>{(strength.maxDisplacement || 0).toFixed(2)} mm</b></p>}
                {(strength.warnings || []).map((w, i) => <p key={i} className="warn">{w}</p>)}
                {!strength.empty && <>
                <label className="row"><input type="checkbox" checked={showBend} onChange={(e) => setShowBend(e.target.checked)} /> Show how it bends (made bigger so you can see it)</label>
                <div className="techs">
                  <button className={!relColours ? "on" : ""} onClick={() => setRelColours(false)}>Colour: how near breaking</button>
                  <button className={relColours ? "on" : ""} onClick={() => setRelColours(true)}>Colour: where it's highest</button>
                </div>
                <div className="legend"><span>{relColours ? "least" : "relaxed"}</span><i /><span>{relColours ? "most stress" : "near breaking"}</span></div>
                <button className="violet-btn" onClick={askViolet}>✨ Ask Violet to make it stronger</button>
                {violetNote && <p className="hint">{violetNote}</p>}
                </>}
                <p className="hint">This treats the part as solid plastic. A slicer's usual 15–20 % infill is weaker: for a part that must hold, print it with more walls and more infill.</p>
              </div>}
            </>}
            {error && <p className="warn">{error}</p>}
          </section>
          <section className="view" ref={viewRef}>
            {part && <TestView positions={part.positions} fixed={fixedSets} loads={loadsNow} mode={tool} onPick={onTestPick}
              result={strength} bend={showBend} yieldMPa={material.yieldMPa} relative={relColours} />}
          </section>
        </main>
      )}

      {stage === "slice" && handoff && (
        <main className="slicer" ref={slicerRef}>
          {viewer}
          {(note || error) && <p className="toast" onClick={() => { setNote(""); setError(""); }}>{note || error}</p>}
        </main>
      )}

      <footer className="rsp-foot">RS Print is free software (AGPL-3.0) · <a href="https://github.com/researchase/rs-print" target="_blank" rel="noopener">source</a> ·
        slicing by <a href="https://github.com/kimgh06/Three_Slicer" target="_blank" rel="noopener">three-slicer</a> (OrcaSlicer &amp; PrusaSlicer's engine)</footer>
    </div>
  );
}
