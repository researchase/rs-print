// RS Workshop's Strength test (Reasoning School, 18 Oct 2026): RS Print's "Will it hold?" as a panel over the
// workshop itself (MAKE › Strength test). The student taps the faces that are held still and the faces that are
// pushed, picks which way each push points, sets the weight, and tests; the part comes back coloured by stress.
// "Make it stronger" hands the result to Violet in the same page; after she changes the design, "Test again" finds
// the same faces on the new shape and shows before → after. Nothing leaves the student's device but Violet's question.
import { useEffect, useMemo, useRef, useState } from "react";
import TestView, { adjacency, regionFrom } from "../TestView.jsx";
import { MATERIALS } from "../lib/fea.js";
import { toStl } from "../lib/mesh.js";
import { setupFromReport, sameMesh, matchTriangle } from "../lib/retest.js";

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
// the face tapped at pk = {at, n}, on a changed design: facing the same way and through (nearly) the same point, or null
// (RP-14: no longer "any face that faces the same way")
export function findFace(P, nb, total, pk) {
  const t = matchTriangle(P, pk);
  return t >= 0 ? regionFrom(P, nb, t, total) : null;
}

// which way a push points
const DIRS = [
  { id: "into", label: "Into the face", hint: "straight in, like a finger pressing" },
  { id: "-z", label: "Down ↓", v: [0, 0, -1] }, { id: "+z", label: "Up ↑", v: [0, 0, 1] },
  { id: "+x", label: "→ +X", v: [1, 0, 0] }, { id: "-x", label: "← −X", v: [-1, 0, 0] },
  { id: "+y", label: "↗ +Y", v: [0, 1, 0] }, { id: "-y", label: "↙ −Y", v: [0, -1, 0] },
];
const unitFor = (dir, faceN) => (dir === "into" ? faceN.map((v) => -v) : (DIRS.find((d) => d.id === dir) || DIRS[1]).v);
// a push handed over as a direction (a report): this panel's chip for it
const dirOf = (unit, faceN) => {
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  if (dot(unit, faceN) < -0.99) return "into";
  const d = DIRS.find((x) => x.v && dot(x.v, unit) > 0.99);
  return d ? d.id : null;
};

export default function StrengthPanel({ getMesh, onAskViolet, onClose, onPrint, allowDownload, retestToken, retestReport, reloadToken, lighterToken }) {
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
  const reopened = useRef(null);                      // reopened after a change: that last test, for the next Test it to compare with
  const resultRef = useRef(null), lighterRef = useRef(null);
  // "Make it lighter" (topo.js): previews while carving, then a few outcomes to choose from
  const [carving, setCarving] = useState(null);      // {f, positions, outcome}
  const [outcomes, setOutcomes] = useState(null);    // [outcome…]
  const [shown, setShown] = useState(-1);            // which outcome is on screen (-1 = the student's design)
  const [xray, setXray] = useState(false);
  // the settings column folds away for a bigger model (SP-03); remembered on this device
  const [folded, setFolded] = useState(() => { try { return localStorage.getItem("rs-strength-folded") === "1"; } catch (e) { return false; } });
  const fold = (f) => { setFolded(f); try { localStorage.setItem("rs-strength-folded", f ? "1" : "0"); } catch (e) { /* private mode */ } };

  const read = async () => {
    setErr(""); setBusy("Reading your design…");
    try { const m = await getMesh(); if (!m || !m.positions || m.positions.length < 9) throw new Error("Make a solid part first, then test it."); return m; }
    catch (e) { setErr(String(e.message || e)); return null; }
    finally { setBusy(""); }
  };
  const load = async () => { const m = await read(); if (m) setPart(m); return m; };
  useEffect(() => { load(); }, []);

  const pushesNow = useMemo(() => pushes.map((p) => {
    const u = unitFor(p.dir, p.n);
    return { triangles: p.triangles, at: p.at, n: p.n, dir: p.dir, unit: u, force: u.map((v) => v * kg * 9.81) };
  }), [pushes, kg]);

  const onPick = useMemo(() => (tris, at) => {
    if (!part) return;
    setResult(null); setBefore(null); reopened.current = null;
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
      // a test that ran (not one with nothing to answer) is what a later "before → after" compares with
      if (!r.empty) last.current = { matId: mat.id, kg: kgv, holds: hs.map((h) => ({ at: h.at, n: h.n })), pushes: ps.map((p) => ({ at: p.at, n: p.n, dir: p.dir || "into" })),
        summary: { sf: r.limitSafetyFactor ?? r.safetyFactor, bend: r.maxDisplacement, stress: r.maxStress } };
      return r;
    } catch (e) { setErr("Couldn't test it: " + e.message); return null; }
    finally { setBusy(""); }
  };

  // Test it: after a reopen (the design may have changed) with the same material and weight, also show before → after
  const testIt = async () => {
    const prev = reopened.current;
    reopened.current = null; setBefore(null);
    const r = await test();
    if (r && !r.empty && prev && prev.matId === material.id && prev.kg === kg) setBefore(prev.summary);
  };

  // "Test again" after the design changed: the same faces, found on the new shape. Violet's "🧪 Test it again" hands
  // over the report she was asked about, so exactly that test is repeated and compared with (C-TT-04, 21 Oct 2026).
  const retest = async (report) => {
    let prev = last.current;
    if (report) {
      const s = setupFromReport(report, MATERIALS);
      const pushes = s && s.loads.map((p) => ({ at: p.at, n: p.n, dir: DIRS.some((d) => d.id === p.dir) ? p.dir : dirOf(p.unit, p.n) }));
      if (!s || pushes.some((p) => !p.dir)) { setErr("I couldn't set up the same test again. Tap where it is held and pushed, then Test it."); return; }
      prev = { matId: s.matId, kg: s.kg, holds: s.fixed, pushes, summary: { sf: s.result.sf, bend: s.result.bend, stress: s.result.maxStress } };
    }
    const m = await load();
    if (!m || !prev) return;
    const P = m.positions, nb = adjacency(P);
    let total = 0; for (let t = 0; t < P.length / 9; t++) total += triArea(P, t);
    const hs = prev.holds.map((h) => { const r = findFace(P, nb, total, h); return r ? { triangles: r, at: h.at, n: h.n } : null; }).filter(Boolean);
    const psRaw = prev.pushes.map((p) => { const r = findFace(P, nb, total, p); return r ? { triangles: r, at: p.at, n: p.n, dir: p.dir } : null; }).filter(Boolean);
    setHolds(hs); setPushes(psRaw); setMatId(prev.matId); setKg(prev.kg);
    if (hs.length !== prev.holds.length || psRaw.length !== prev.pushes.length) { setErr("I couldn't find the same faces on the new design, so I can't compare it with the test before. Tap where it is held and pushed again, then Test it."); return; }
    const mat = MATERIALS.find((x) => x.id === prev.matId) || material;
    const ps = psRaw.map((p) => ({ ...p, unit: unitFor(p.dir, p.n) }));
    const r = await test(P, hs, ps, mat, prev.kg);
    if (r) setBefore(prev.summary);
  };
  useEffect(() => { if (retestToken) retest(retestReport); }, [retestToken]);
  // reopened: read the design again. Unchanged (closed and reopened, signed in meanwhile…): the test and its answer
  // still stand, with "Ask Violet" (C-SI-03). Changed: find the same faces on it, clear the old answer, and the next
  // Test it shows before → after.
  const reload = async () => {
    const m = await read();
    if (!m) return;
    if (part && sameMesh(m.positions, part.positions)) return;
    setResult(null); setBefore(null); setOutcomes(null); setShown(-1); setCarving(null);
    reopened.current = last.current;
    setPart(m);
    if (!holds.length && !pushes.length) return;
    const P = m.positions, nb = adjacency(P);
    let total = 0; for (let t = 0; t < P.length / 9; t++) total += triArea(P, t);
    const hs = holds.map((h) => { const r = findFace(P, nb, total, h); return r ? { ...h, triangles: r } : null; }).filter(Boolean);
    const ps = pushes.map((q) => { const r = findFace(P, nb, total, q); return r ? { ...q, triangles: r } : null; }).filter(Boolean);
    setHolds(hs); setPushes(ps);
    // a face that isn't there any more changes the test: no before → after for it
    if (hs.length !== holds.length || ps.length !== pushes.length) {
      reopened.current = null;
      setErr("Your design changed and some faces you tapped aren't there any more. Check the green and orange faces, then Test it.");
    }
  };
  useEffect(() => { if (reloadToken) reload(); }, [reloadToken]);
  useEffect(() => { if (lighterToken && lighterRef.current) lighterRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" }); }, [lighterToken, result]);
  // on a phone the answer appears below the button: bring it into view
  useEffect(() => { if (result && resultRef.current && window.innerWidth < 720) resultRef.current.scrollIntoView({ behavior: "smooth", block: "start" }); }, [result]);

  const lighter = async () => {
    if (!part || !holds.length || !pushes.length) return;
    setOutcomes(null); setShown(-1); setErr("");
    setCarving({ f: 0, positions: null });
    try {
      const out = await job("optimize", part.positions, {
        material, fixed: holds.map((h) => h.triangles), loads: pushesNow.map((p) => ({ triangles: p.triangles, force: p.force })),
        fractions: [0.3, 0.45, 0.6], refine: true, fillClosedVoids: /resin/i.test(material.id),
      }, (f, preview) => setCarving((c) => ({ f, positions: preview && preview.positions ? preview.positions : c && c.positions, outcome: preview && preview.outcome })));
      const list = (Array.isArray(out) ? out : [out]).filter((o) => o && o.positions && o.positions.length);
      setOutcomes(list);
      setShown(list.length ? list.length - 1 : -1);
      if (!list.length) setErr("It couldn't find a lighter shape for this part. Check that it is held still and pushed.");
    } catch (e) { setErr("Couldn't make it lighter: " + e.message); }
    finally { setCarving(null); }
  };
  const sendToPrint = (o) => {
    const blob = new Blob([toStl(o.positions, part.name + " (lighter)")], { type: "model/stl" });
    if (onPrint) onPrint(blob, part.name + " (lighter)");
  };
  const download = (o) => {
    const name = (part.name || "part").replace(/[^\w -]+/g, "") + " - lighter " + Math.round((o.keepFraction || 0) * 100) + "%.stl";
    // the workshop's download gate (a paid plan or a Violet top-up): it explains itself when the answer is no
    const gate = allowDownload || window.rsAllowDownload;
    if (gate && !gate(name)) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([toStl(o.positions, part.name + " (lighter)")], { type: "model/stl" }));
    a.download = name;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };

  const askViolet = () => {
    if (!result || !part) return;
    onAskViolet({
      type: "rs-strength", name: part.name, material: material.name, matId: material.id, yieldMPa: material.yieldMPa, kg,
      words: result.summary && result.summary.words, safetyFactor: result.limitSafetyFactor ?? result.safetyFactor,
      maxStress: result.maxStress, bend: result.maxDisplacement, weakest: result.weakest && result.weakest.at, warnings: result.warnings || [],
      holds: holds.map((h) => ({ at: h.at, n: h.n })),
      pushes: pushesNow.map((p) => ({ at: p.at, n: p.n, towards: p.unit.map((u) => Math.round(u * 100) / 100), unit: p.unit, dir: p.dir })),
    });
  };

  const sf = result ? (result.limitSafetyFactor ?? result.safetyFactor ?? 0) : 0;
  return (
    <div className={"rss-panel" + (folded ? " folded" : "")} role="dialog" aria-label="Strength test">
      <header>
        <b>Strength test</b><small>{part ? part.name : ""}</small>
        <button className="rss-fold" onClick={() => fold(!folded)} aria-expanded={!folded}>{folded ? "⇤ Show settings" : "Hide settings ⇥"}</button>
        <button className="rss-x" onClick={onClose} aria-label="Close">×</button>
      </header>
      <div className="rss-body">
        <div className="rss-view">
          {part && (carving && carving.positions
            ? <TestView positions={carving.positions} frameKey={part.positions} mode={null} />
            : outcomes && shown >= 0 && outcomes[shown]
              ? <TestView positions={outcomes[shown].positions} frameKey={part.positions} fixed={outcomes[shown].fixed || []}
                  loads={(outcomes[shown].loads || []).map((l, i) => ({ ...l, at: (pushesNow[i] || {}).at }))} mode={null}
                  result={outcomes[shown].check} bend={bend} yieldMPa={material.yieldMPa} relative={rel} xray={xray} />
              : <TestView positions={part.positions} fixed={holds.map((h) => h.triangles)} loads={pushesNow} mode={step === "hold" ? "fix" : "load"}
                  onPick={onPick} result={result} bend={bend} yieldMPa={material.yieldMPa} relative={rel} xray={xray && !!outcomes} />)}
          <div className="rss-tip">{carving ? `Carving away plastic that carries no load… ${Math.round((carving.f || 0) * 100)}%`
            : outcomes && shown >= 0 ? `Lighter shape: keeps ${Math.round((outcomes[shown].keptFraction || outcomes[shown].keepFraction || 0) * 100)} % of the plastic. Colours show its stress.`
            : result ? "Colours show the stress: blue is relaxed, red is near breaking. Tap faces to change the test."
            : step === "hold" ? "Tap the faces that are screwed or clamped — they turn green" : "Tap the face that is pushed — it turns orange, with an arrow"}</div>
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
          <button className="rss-go" disabled={!holds.length || !pushes.length || !!busy} onClick={testIt}>Test it</button>
          {!holds.length && <p className="rss-hint">First tap where it is held (step 1), then where it is pushed (step 2).</p>}
          {busy && <p className="rss-busy">{busy}</p>}
          {err && <p className="rss-err">{err}</p>}
          {result && <div ref={resultRef} className={"rss-result " + (result.summary && result.summary.holds ? "ok" : "bad")}>
            <p className="rss-words">{result.summary && result.summary.words}</p>
            {before && !result.empty && <p className="rss-compare">Before: safety factor <b>{(before.sf || 0).toFixed(1)}</b>, bent <b>{(before.bend || 0).toFixed(2)} mm</b> → now <b>{sf.toFixed(1)}</b>, <b>{(result.maxDisplacement || 0).toFixed(2)} mm</b>
              {sf > (before.sf || 0) * 1.05 ? " — stronger." : sf < (before.sf || 0) * 0.95 ? " — weaker." : " — about the same."}</p>}
            {!result.empty && <p>Safety factor <b>{sf.toFixed(1)}</b> · biggest stress <b>{(result.maxStress || 0).toFixed(1)} MPa</b> of {material.yieldMPa} · bends <b>{(result.maxDisplacement || 0).toFixed(2)} mm</b></p>}
            {(result.warnings || []).map((w, i) => <p key={i} className="rss-warn">{w}</p>)}
            {!result.empty && <>
            <div className="rss-chips">
              <button className={bend ? "on" : ""} onClick={() => setBend(!bend)}>Show the bend</button>
              <button className={!rel ? "on" : ""} onClick={() => setRel(false)}>How near breaking</button>
              <button className={rel ? "on" : ""} onClick={() => setRel(true)}>Where it's highest</button>
            </div>
            <div className="rss-legend"><span>{rel ? "least" : "relaxed"}</span><i /><span>{rel ? "most" : "near breaking"}</span></div>
            <button className="rss-violet" onClick={askViolet}>✨ Ask Violet to make it stronger</button>
            <button className="rss-again" onClick={() => retest()}>↻ Test again (after a change)</button>
            <p className="rss-hint">Treats the part as solid plastic; a slicer's usual 15–20 % infill is weaker.</p>
            </>}
          </div>}
          {holds.length > 0 && pushes.length > 0 && <div ref={lighterRef} className="rss-lighter">
            <p className="rss-l">✂ Make it lighter</p>
            <p className="rss-hint" style={{ marginTop: 0 }}>Carves away plastic that carries no load, keeping where it is held and pushed. You get three shapes to choose from (keep 30 %, 45 %, 60 % of the plastic). About a minute; longer on a phone.</p>
            <button className="rss-go" disabled={!!carving || !!busy} onClick={lighter}>{carving ? `Carving… ${Math.round((carving.f || 0) * 100)}%` : outcomes ? "Find lighter shapes again" : "Find lighter shapes"}</button>
            {outcomes && outcomes.length > 0 && <>
              <div className="rss-outs">
                <button className={"rss-out" + (shown === -1 ? " on" : "")} onClick={() => setShown(-1)}>
                  <b>Your design</b><span>{result && result.stats && result.stats.massG ? Math.round(result.stats.massG) + " g" : outcomes[0].originalMassG ? Math.round(outcomes[0].originalMassG * 10) / 10 + " g" : ""}</span>
                  <span>safety {((outcomes[0].originalCheck && (outcomes[0].originalCheck.limitSafetyFactor ?? outcomes[0].originalCheck.safetyFactor)) || 0).toFixed(1)}</span>
                </button>
                {outcomes.map((o, i) => {
                  const sfo = o.check ? (o.check.limitSafetyFactor ?? o.check.safetyFactor ?? 0) : 0;
                  return <button key={i} className={"rss-out" + (shown === i ? " on" : "")} onClick={() => setShown(i)}>
                    <b>Keep {Math.round((o.keepFraction || 0) * 100)} %</b><span>{Math.round((o.massG || 0) * 10) / 10} g</span>
                    <span className={sfo >= 1.5 ? "ok" : "bad"}>safety {sfo.toFixed(1)}</span>
                    <span>bends {((o.check && o.check.maxDisplacement) || 0).toFixed(2)} mm</span>
                  </button>;
                })}
              </div>
              {shown >= 0 && outcomes[shown] && <>
                <p className="rss-words">{outcomes[shown].words}</p>
                {(outcomes[shown].warnings || []).map((w, i) => <p key={i} className="rss-warn">{w}</p>)}
                <p className="rss-hint">Much of the plastic comes out inside and on the sides you can't see: turn it, or look inside.</p>
                <div className="rss-chips">
                  <button className={xray ? "on" : ""} onClick={() => setXray(!xray)}>👁 See inside</button>
                  <button onClick={() => sendToPrint(outcomes[shown])}>🖨 3D print this</button>
                  <button onClick={() => download(outcomes[shown])}>⬇ Download STL</button>
                </div>
                <p className="rss-hint">It only removes plastic. If no shape is strong enough, make the part thicker, round its inside corner, or ask Violet.</p>
              </>}
            </>}
          </div>}
        </div>
      </div>
    </div>
  );
}
