// RS Print — Reasoning School's slicer for 3D printing (filament and resin), in the browser.
// Prepare (ours): load the part (from RS Workshop or a file) → pick a printer or type a bed → best orientation →
// resin: hollow + drain holes. Slice (three-slicer, OrcaSlicer/PrusaSlicer's engine): supports, slicing, layer preview,
// export — G-code, .sl1, or an Anycubic Photon file. AGPL-3.0: source at github.com/researchase/rs-print.
import { useEffect, useMemo, useRef, useState } from "react";
import Viewport from "three-slicer/viewer";
import { printerSettings, printerKeys, applyPreset, filamentPresets, resinCatalog } from "three-slicer/settings";
import Preview3D from "./Preview3D.jsx";
import { PRINTERS, bedOf } from "./printers.js";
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
    if (p.custom) { s.printable_area = [[0, 0], [custom.w, 0], [custom.w, custom.d], [0, custom.d]]; s.printable_height = custom.h; }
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

export default function App() {
  const [part, setPart] = useState(null);              // {name, positions}
  const [printerId, setPrinterId] = useState("photon-mono-2");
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
  const [stage, setStage] = useState("prepare");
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
      const r = resins.find((x) => x.bundle === bundle && /grey|gray|standard/i.test(x.name)) || resins.find((x) => x.bundle === bundle);
      if (r) setSettings((cur) => ({ ...cur, exposure_time: r.exposure_time, initial_exposure_time: r.initial_exposure_time, layer_height: r.layerHeight || 0.05 }));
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
      setOptions(null); setHollowed(null); setStage("prepare");
    } catch (e) { setError("That file didn't open. RS Print reads STL files: in RS Workshop, use File › Save as mesh…"); }
  };

  // orientation choices, whenever the part or the printer changes
  useEffect(() => {
    if (!part) return;
    let live = true;
    setBusy("Finding the best way up…");
    job("orient", part.positions, { tech, bed, count: 3 })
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

  // Anycubic printers: the resin slice (.sl1) becomes a Photon file the printer reads
  const onExport = (file, filename) => {
    if (/\.sl1$/i.test(filename) && printer.anycubic) {
      (async () => {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          setNote("Making the Anycubic file… 0%");
          const out = await job("anycubic", bytes, { printer: printer.anycubic, name: part && part.name },
            (f) => setNote("Making the Anycubic file… " + Math.round(f * 100) + "%"));
          window.__rsPrintLast = { sl1: bytes, out };   // for checking a file by hand (parseAnycubic below)
          download(out.bytes, out.filename);
          setNote("Saved " + out.filename + ". Copy it to the printer's USB stick and print.");
        } catch (e) { setError("Couldn't make the Anycubic file (" + e.message + "). Saved the .sl1 instead."); download(file, filename); }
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

  // the viewer's own settings changes (debug: what it changes, kept in window.__rsDiff)
  const vpSet = (u) => setSettings((prev) => {
    const next = typeof u === "function" ? u(prev) : u;
    try {
      const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
      const d = [...keys].filter((k) => JSON.stringify(prev[k]) !== JSON.stringify(next[k])).map((k) => k + ": " + JSON.stringify(prev[k]) + " → " + JSON.stringify(next[k]));
      (window.__rsDiff = window.__rsDiff || []).push(d.join("; ").slice(0, 400));
    } catch (e) { /* debugging only */ }
    return next;
  });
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
  const o = options && options[pick];
  const saved = hollowed && hollowed.cavityVolume ? Math.round(hollowed.cavityVolume / 100) / 10 : 0;

  return (
    <div className={"rsp " + stage}>
      <header className="rsp-bar">
        <a className="brand" href="/learn/workshop/" title="Back to RS Workshop"><i className="tri" /><b>RS</b> Print</a>
        {stage === "slice" && <button onClick={() => setStage("prepare")}>← Prepare</button>}
        {stage === "slice" && sliced && <button className="gold" onClick={watch}>▶ Watch it build</button>}
        <span className="grow" />
        <span className="who">{printer.name}</span>
      </header>

      {stage === "prepare" && (
        <main className="prep">
          <section className="panel">
            <h2>1 · Your part</h2>
            {part ? <p className="partname">{part.name} {part.fromWorkshop && <small>from RS Workshop</small>}</p>
                  : <p>Open an STL file, or press <b>Print</b> in RS Workshop to bring your design here.</p>}
            <button onClick={() => fileInput.current.click()}>{part ? "Open another file" : "Open an STL file"}</button>
            <input ref={fileInput} type="file" accept=".stl,model/stl" hidden onChange={(e) => openFile(e.target.files[0])} />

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
                    <input type="number" min="20" max="1000" value={custom[k]} onChange={(e) => setCustom({ ...custom, [k]: Math.max(20, +e.target.value || 0) })} /> mm</label>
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
              <button className="gold big" disabled={!prepared || !!busy || (tech === "sla" && hollowOn && !hollowed)} onClick={toSlicer}>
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

      {stage === "slice" && handoff && (
        <main className="slicer">
          {viewer}
          {(note || error) && <p className="toast" onClick={() => { setNote(""); setError(""); }}>{note || error}</p>}
        </main>
      )}

      <footer className="rsp-foot">RS Print is free software (AGPL-3.0) · <a href="https://github.com/researchase/rs-print" target="_blank" rel="noopener">source</a> ·
        slicing by <a href="https://github.com/kimgh06/Three_Slicer" target="_blank" rel="noopener">three-slicer</a> (OrcaSlicer &amp; PrusaSlicer's engine)</footer>
    </div>
  );
}
