// RS Workshop's Strength test (Reasoning School, 18 Oct 2026): RS Print's "Will it hold?" as a panel over the
// workshop itself (MAKE › Strength test). The student taps the faces that are held still and the faces that are
// pushed, picks which way each push points, sets the weight, and tests; the part comes back coloured by stress.
// "Make it stronger" hands the result to Violet in the same page; after she changes the design, "Test again" finds
// the same faces on the new shape and shows before → after. Nothing leaves the student's device but Violet's question.
import { useEffect, useMemo, useRef, useState } from "react";
import TestView, { adjacency, regionFrom } from "../TestView.jsx";
import { MATERIALS } from "../lib/fea.js";

let worker = null, seq = 0;
const waiting = new Map();
function job(type, positions, opts, onProgress) {
  if (!worker) {
    worker = new Worker(new URL("../lib/prep.worker.js", import.meta.url), { type: "module" });
    worker.onmessage = (e) => {
      const w = waiting.get(e.data.id);
      if (!w) return;
      if (e.data.progress != null) { if (w.onProgress) w.onProgress(e.data.progress, e.data.preview); return; }
      waiting.delete(e.data.id);
      e.data.ok ? w.resolve(e.data.result) : w.reject(new Error(e.data.error));
    };
  }
  const id = ++seq;
  return new Promise((resolve, reject) => { waiting.set(id, { resolve, reject, onProgress }); worker.postMessage({ id, type, positions: positions.slice(), opts }); });
}

// ---- faces: where they were tapped, and finding them again on a changed design ----
export function normalAt(P, t) {
  const q = t * 9, ux = P[q + 3] - P[q], uy = P[q + 4] - P[q + 1], uz = P[q + 5] - P[q + 2], vx = P[q + 6] - P[q], vy = P[q + 7] - P[q + 1], vz = P[q + 8] - P[q + 2];
  const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx], l = Math.hypot(...n) || 1;
  return [n[0] / l, n[1] / l, n[2] / l];
}
function triArea(P, t) {
  const q = t * 9, ux = P[q + 3] - P[q], uy = P[q + 4] - P[q + 1], uz = P[q + 5] - P[q + 2], vx = P[q + 6] - P[q], vy = P[q + 7] - P[q + 1], vz = P[q + 8] - P[q + 2];
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
}
function regionNormal(P, tris) {
  let n = [0, 0, 0];
  for (const t of tris) { const a = triArea(P, t), m = normalAt(P, t); n = [n[0] + m[0] * a, n[1] + m[1] * a, n[2] + m[2] * a]; }
  const l = Math.hypot(...n) || 1;
  return [n[0] / l, n[1] / l, n[2] / l];
}
export function findFace(P, nb, total, pk) {
  let best = -1, bd = Infinity;
  for (let t = 0; t < P.length / 9; t++) {
    const n = normalAt(P, t);
    if (n[0] * pk.n[0] + n[1] * pk.n[1] + n[2] * pk.n[2] < 0.9) continue;
    const q = t * 9, c = [(P[q] + P[q + 3] + P[q + 6]) / 3, (P[q + 1] + P[q + 4] + P[q + 7]) / 3, (P[q + 2] + P[q + 5] + P[q + 8]) / 3];
    const d = Math.hypot(c[0] - pk.at[0], c[1] - pk.at[1], c[2] - pk.at[2]);
    if (d < bd) { bd = d; best = t; }
  }
  return best >= 0 ? regionFrom(P, nb, best, total) : null;
}

// which way a push points
const DIRS = [
  { id: "into", label: "Into the face", hint: "straight in, like a finger pressing" },
  { id: "-z", label: "Down ↓", v: [0, 0, -1] }, { id: "+z", label: "Up ↑", v: [0, 0, 1] },
  { id: "+x", label: "→ +X", v: [1, 0, 0] }, { id: "-x", label: "← −X", v: [-1, 0, 0] },
  { id: "+y", label: "↗ +Y", v: [0, 1, 0] }, { id: "-y", label: "↙ −Y", v: [0, -1, 0] },
];
const unitFor = (dir, faceN) => (dir === "into" ? faceN.map((v) => -v) : (DIRS.find((d) => d.id === dir) || DIRS[1]).v);

export default function StrengthPanel({ getMesh, onAskViolet, onClose, retestToken }) {
  const [part, setPart] = useState(null);           // {name, positions}
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [matId, setMatId] = useState("pla");
  const [step, setStep] = useState("hold");          // "hold" | "push"
  const [dir, setDir] = useState("into");
  const [kg, setKg] = useState(1);
  const [holds, setHolds] = useState([]);            // [{triangles, at, n}]
  const [pushes, setPushes] = useState([]);          // [{triangles, at, n, dir}]
  const [result, setResult] = useState(null);
  const [before, setBefore] = useState(null);
  const [bend, setBend] = useState(false);
  const [rel, setRel] = useState(false);
  const material = MATERIALS.find((m) => m.id === matId) || MATERIALS[0];
  const last = useRef(null);                          // the last test: material, weight, faces (by tap point)

  const load = async () => {
    setErr(""); setBusy("Reading your design…");
    try { const m = await getMesh(); if (!m || !m.positions || m.positions.length < 9) throw new Error("Make a solid part first, then test it."); setPart(m); return m; }
    catch (e) { setErr(String(e.message || e)); return null; }
    finally { setBusy(""); }
  };
  useEffect(() => { load(); }, []);

  const pushesNow = useMemo(() => pushes.map((p) => {
    const u = unitFor(p.dir, p.n);
    return { triangles: p.triangles, at: p.at, n: p.n, dir: p.dir, unit: u, force: u.map((v) => v * kg * 9.81) };
  }), [pushes, kg]);

  const onPick = useMemo(() => (tris, at) => {
    if (!part) return;
    setResult(null); setBefore(null);
    const P = part.positions, n = regionNormal(P, tris), same = (x) => x.triangles.includes(tris[0]);
    if (step === "hold") setHolds((cur) => (cur.some(same) ? cur.filter((x) => !same(x)) : [...cur, { triangles: tris, at, n }]));
    else setPushes((cur) => (cur.some(same) ? cur.filter((x) => !same(x)) : [...cur, { triangles: tris, at, n, dir }]));
  }, [part, step, dir]);
  // a new direction applies to the push you just placed, too (the last one) — the arrow turns as you choose
  const chooseDir = (d) => { setDir(d); setResult(null); setPushes((cur) => (cur.length ? [...cur.slice(0, -1), { ...cur[cur.length - 1], dir: d }] : cur)); };

  const test = async (P = part && part.positions, hs = holds, ps = pushesNow, mat = material, kgv = kg) => {
    if (!P) return null;
    setBusy("Testing… 0%"); setErr(""); setResult(null);
    try {
      const r = await job("strength", P, { material: mat, fixed: hs.map((h) => h.triangles), loads: ps.map((p) => ({ triangles: p.triangles, force: p.unit.map((v) => v * kgv * 9.81) })) },
        (f) => setBusy("Testing… " + Math.round(f * 100) + "%"));
      setResult(r);
      last.current = { matId: mat.id, kg: kgv, holds: hs.map((h) => ({ at: h.at, n: h.n })), pushes: ps.map((p) => ({ at: p.at, n: p.n, dir: p.dir || "into" })),
        summary: { sf: r.limitSafetyFactor ?? r.safetyFactor, bend: r.maxDisplacement, stress: r.maxStress } };
      return r;
    } catch (e) { setErr("Couldn't test it: " + e.message); return null; }
    finally { setBusy(""); }
  };

  // "Test again" after the design changed: the same faces, found on the new shape
  const retest = async () => {
    const prev = last.current;
    const m = await load();
    if (!m || !prev) return;
    const P = m.positions, nb = adjacency(P);
    let total = 0; for (let t = 0; t < P.length / 9; t++) total += triArea(P, t);
    const hs = prev.holds.map((h) => { const r = findFace(P, nb, total, h); return r ? { triangles: r, at: h.at, n: h.n } : null; }).filter(Boolean);
    const psRaw = prev.pushes.map((p) => { const r = findFace(P, nb, total, p); return r ? { triangles: r, at: p.at, n: p.n, dir: p.dir } : null; }).filter(Boolean);
    setHolds(hs); setPushes(psRaw); setMatId(prev.matId); setKg(prev.kg);
    if (!hs.length || !psRaw.length) { setErr("I couldn't find the same faces on the new design. Tap them again, then Test it."); return; }
    const mat = MATERIALS.find((x) => x.id === prev.matId) || material;
    const ps = psRaw.map((p) => ({ ...p, unit: unitFor(p.dir, p.n) }));
    const r = await test(P, hs, ps, mat, prev.kg);
    if (r) setBefore(prev.summary);
  };
  useEffect(() => { if (retestToken) retest(); }, [retestToken]);

  const askViolet = () => {
    if (!result || !part) return;
    onAskViolet({
      type: "rs-strength", name: part.name, material: material.name, yieldMPa: material.yieldMPa, kg,
      words: result.summary && result.summary.words, safetyFactor: result.limitSafetyFactor ?? result.safetyFactor,
      maxStress: result.maxStress, bend: result.maxDisplacement, weakest: result.weakest && result.weakest.at, warnings: result.warnings || [],
      holds: holds.map((h) => ({ at: h.at, n: h.n })),
      pushes: pushesNow.map((p) => ({ at: p.at, n: p.n, towards: p.unit.map((u) => Math.round(u * 100) / 100) })),
    });
  };

  const sf = result ? (result.limitSafetyFactor ?? result.safetyFactor ?? 0) : 0;
  return (
    <div className="rss-panel" role="dialog" aria-label="Strength test">
      <header>
        <b>Strength test</b><small>{part ? part.name : ""}</small>
        <button className="rss-x" onClick={onClose} aria-label="Close">×</button>
      </header>
      <div className="rss-body">
        <div className="rss-view">
          {part && <TestView positions={part.positions} fixed={holds.map((h) => h.triangles)} loads={pushesNow} mode={step === "hold" ? "fix" : "load"}
            onPick={onPick} result={result} bend={bend} yieldMPa={material.yieldMPa} relative={rel} />}
          <div className="rss-tip">{step === "hold" ? "Tap the faces that are screwed or clamped — they turn green" : "Tap the face that is pushed — it turns orange, with an arrow"}</div>
        </div>
        <div className="rss-side">
          <div className="rss-steps">
            <button className={step === "hold" ? "on" : ""} onClick={() => setStep("hold")}>1 · Hold still <span>{holds.length || ""}</span></button>
            <button className={step === "push" ? "on" : ""} onClick={() => setStep("push")}>2 · Push <span>{pushes.length || ""}</span></button>
          </div>
          {step === "push" && <>
            <p className="rss-l">Which way does it push?</p>
            <div className="rss-chips">{DIRS.map((d) => <button key={d.id} className={dir === d.id ? "on" : ""} onClick={() => chooseDir(d.id)}>{d.label}</button>)}</div>
            <p className="rss-l">How hard? <b>{kg} kg</b> <small>(≈ {Math.round(kg * 9.81 * 10) / 10} N on each push)</small></p>
            <input type="range" min="0.1" max="20" step="0.1" value={kg} onChange={(e) => { setKg(+e.target.value); setResult(null); }} />
            <div className="rss-chips">{[[0.2, "a phone"], [1, "1 kg book"], [5, "5 kg"], [10, "10 kg"]].map(([v, l]) => <button key={l} className={kg === v ? "on" : ""} onClick={() => { setKg(v); setResult(null); }}>{l}</button>)}</div>
          </>}
          <p className="rss-l">Made of</p>
          <select value={matId} onChange={(e) => { setMatId(e.target.value); setResult(null); }}>{MATERIALS.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
          <button className="rss-go" disabled={!holds.length || !pushes.length || !!busy} onClick={() => { setBefore(null); test(); }}>Test it</button>
          {!holds.length && <p className="rss-hint">First tap where it is held (step 1), then where it is pushed (step 2).</p>}
          {busy && <p className="rss-busy">{busy}</p>}
          {err && <p className="rss-err">{err}</p>}
          {result && <div className={"rss-result " + (result.summary && result.summary.holds ? "ok" : "bad")}>
            <p className="rss-words">{result.summary && result.summary.words}</p>
            {before && <p className="rss-compare">Before: safety factor <b>{(before.sf || 0).toFixed(1)}</b>, bent <b>{(before.bend || 0).toFixed(2)} mm</b> → now <b>{sf.toFixed(1)}</b>, <b>{(result.maxDisplacement || 0).toFixed(2)} mm</b>
              {sf > (before.sf || 0) * 1.05 ? " — stronger." : sf < (before.sf || 0) * 0.95 ? " — weaker." : " — about the same."}</p>}
            <p>Safety factor <b>{sf.toFixed(1)}</b> · biggest stress <b>{(result.maxStress || 0).toFixed(1)} MPa</b> of {material.yieldMPa} · bends <b>{(result.maxDisplacement || 0).toFixed(2)} mm</b></p>
            {(result.warnings || []).map((w, i) => <p key={i} className="rss-warn">{w}</p>)}
            <div className="rss-chips">
              <button className={bend ? "on" : ""} onClick={() => setBend(!bend)}>Show the bend</button>
              <button className={!rel ? "on" : ""} onClick={() => setRel(false)}>How near breaking</button>
              <button className={rel ? "on" : ""} onClick={() => setRel(true)}>Where it's highest</button>
            </div>
            <div className="rss-legend"><span>{rel ? "least" : "relaxed"}</span><i /><span>{rel ? "most" : "near breaking"}</span></div>
            <button className="rss-violet" onClick={askViolet}>✨ Ask Violet to make it stronger</button>
            <button className="rss-again" onClick={retest}>↻ Test again (after a change)</button>
            <p className="rss-hint">Treats the part as solid plastic; a slicer's usual 15–20 % infill is weaker.</p>
          </div>}
        </div>
      </div>
    </div>
  );
}
