// "Will it hold?" — the part to test: tap faces to hold still (green) or push on (orange); after the test, the part
// coloured by stress (blue → red near breaking), optionally bent (exaggerated), with the weakest point marked.
import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { bounds } from "./lib/mesh.js";

/** Neighbouring triangles (sharing an edge), from welded vertices. */
export function adjacency(pos) {
  const n = pos.length / 9, key = (i) => Math.round(pos[i] * 1e3) + "," + Math.round(pos[i + 1] * 1e3) + "," + Math.round(pos[i + 2] * 1e3);
  const vid = new Map(), tv = new Int32Array(n * 3);
  for (let t = 0; t < n; t++) for (let k = 0; k < 3; k++) {
    const kk = key(t * 9 + k * 3);
    if (!vid.has(kk)) vid.set(kk, vid.size);
    tv[t * 3 + k] = vid.get(kk);
  }
  const edges = new Map(), nb = Array.from({ length: n }, () => []);
  for (let t = 0; t < n; t++) for (let k = 0; k < 3; k++) {
    const a = tv[t * 3 + k], b = tv[t * 3 + (k + 1) % 3], e = a < b ? a + ":" + b : b + ":" + a;
    const o = edges.get(e);
    if (o === undefined) edges.set(e, t); else { nb[t].push(o); nb[o].push(t); }
  }
  return nb;
}

function normalOf(pos, t) {
  const p = t * 9;
  const ux = pos[p + 3] - pos[p], uy = pos[p + 4] - pos[p + 1], uz = pos[p + 5] - pos[p + 2];
  const vx = pos[p + 6] - pos[p], vy = pos[p + 7] - pos[p + 1], vz = pos[p + 8] - pos[p + 2];
  const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx], l = Math.hypot(...n) || 1;
  return [n[0] / l, n[1] / l, n[2] / l];
}

function areaOf(pos, t) {
  const p = t * 9;
  const ux = pos[p + 3] - pos[p], uy = pos[p + 4] - pos[p + 1], uz = pos[p + 5] - pos[p + 2];
  const vx = pos[p + 6] - pos[p], vy = pos[p + 7] - pos[p + 1], vz = pos[p + 8] - pos[p + 2];
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
}

/** The face region around triangle t. A tap on a real flat face picks just that flat face (the triangles lying in its
 *  plane, joined to it) — so it doesn't run on over a fillet into the next face. A tap on a curved surface (a facet of
 *  a hole, a boss, a fillet) picks the smooth surface: neighbours whose normals bend less than ~12° from the one
 *  before them. At most 20k triangles. */
export function regionFrom(pos, nb, t, totalArea) {
  const n0 = normalOf(pos, t);
  const flat = [t], fseen = new Set([t]), fq = [t];
  let flatArea = areaOf(pos, t);
  while (fq.length && flat.length < 20000) {
    const a = fq.shift();
    for (const b of nb[a]) {
      if (fseen.has(b)) continue;
      const nn = normalOf(pos, b);
      if (n0[0] * nn[0] + n0[1] * nn[1] + n0[2] * nn[2] > 0.9995) { fseen.add(b); flat.push(b); fq.push(b); flatArea += areaOf(pos, b); }
    }
  }
  // a real face: more than one quad's worth of triangles, or a good share of the part's surface (a facet strip of a
  // curved surface is one long thin quad: 2 triangles, a tiny share)
  if (flat.length > 2 || (totalArea > 0 && flatArea > 0.03 * totalArea)) return flat;
  const seen = new Set([t]), out = [t], q = [t];
  while (q.length && out.length < 20000) {
    const a = q.shift(), na = normalOf(pos, a);
    for (const b of nb[a]) {
      if (seen.has(b)) continue;
      const nn = normalOf(pos, b);
      if (na[0] * nn[0] + na[1] * nn[1] + na[2] * nn[2] > 0.978) { seen.add(b); out.push(b); q.push(b); }
    }
  }
  return out;
}

function stressColour(s, yieldMPa) {
  // 0 → blue, half of yield → green/yellow, yield → red
  const f = Math.max(0, Math.min(1, s / Math.max(1e-6, yieldMPa)));
  const c = new THREE.Color();
  c.setHSL((1 - f) * 0.62, 0.85, 0.5);
  return c;
}

export default function TestView({ positions, fixed = [], loads = [], mode, onPick, result, bend = false, yieldMPa = 50, relative = false, frameKey = null, xray = false }) {
  const host = useRef(null), view = useRef(null), nbRef = useRef(null);

  useEffect(() => {
    const el = host.current;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40, 1, 0.5, 5000);
    camera.up.set(0, 0, 1);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    scene.add(new THREE.HemisphereLight(0xfff6e8, 0x8a7a66, 1.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4); sun.position.set(80, -120, 200); scene.add(sun);
    const group = new THREE.Group(); scene.add(group);
    const resize = () => { const w = el.clientWidth || 300, h = el.clientHeight || 300; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); };
    const ro = new ResizeObserver(resize); ro.observe(el); resize();
    let raf = 0; const loop = () => { controls.update(); renderer.render(scene, camera); raf = requestAnimationFrame(loop); }; loop();
    // a tap (not a drag) picks the face under the finger
    let down = null;
    const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
    renderer.domElement.addEventListener("pointerdown", (e) => { down = [e.clientX, e.clientY]; });
    renderer.domElement.addEventListener("pointerup", (e) => {
      if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return;
      const v = view.current; if (!v || !v.mesh || !v.onPick || !v.mode) return;
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = ray.intersectObject(v.mesh)[0];
      if (hit && hit.faceIndex != null) v.onPick(regionFrom(v.positions, nbRef.current, hit.faceIndex, nbRef.total), [hit.point.x, hit.point.y, hit.point.z]);
    });
    view.current = { scene, camera, controls, group, renderer };
    return () => { cancelAnimationFrame(raf); ro.disconnect(); controls.dispose(); renderer.dispose(); el.removeChild(renderer.domElement); };
  }, []);

  useEffect(() => {
    if (!positions) return;
    nbRef.current = adjacency(positions);
    let A = 0; for (let t = 0; t < positions.length / 9; t++) A += areaOf(positions, t);
    nbRef.total = A;
  }, [positions]);

  useEffect(() => {
    const v = view.current;
    if (!v || !positions) return;
    v.onPick = onPick; v.mode = mode; v.positions = positions;
    v.group.clear();
    // after a test, the solver's finer copy of the mesh carries the colours (and the bend)
    const disp = result && result.display && result.display.positions && result.display.positions.length ? result.display : null;
    const src = disp ? disp.positions : positions;
    const vStress = disp ? disp.stress : result && result.vertexStress;
    const vDisp = disp ? disp.displacement : result && result.vertexDisplacement;
    const n = src.length / 9;
    const pos = new Float32Array(src);
    // bent preview: displacement exaggerated so the biggest bend shows as ~8% of the part's size
    const b = bounds(positions), size = Math.max(...b.size);
    if (bend && result && vDisp && result.maxDisplacement > 0) {
      const k = (size * 0.08) / result.maxDisplacement;
      for (let i = 0; i < pos.length; i++) pos[i] += vDisp[i] * k;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    // "where it's highest": the most stressed spot on the surface shows red
    let scale = yieldMPa;
    // (the 98th percentile, not the very top: the edge of a held face carries a few sharp spikes that would leave
    // everything else blue)
    if (relative && vStress && vStress.length) {
      const sorted = Float32Array.from(vStress).sort();
      scale = Math.max(1e-6, sorted[Math.floor(0.98 * (sorted.length - 1))]);
    }
    const col = new Float32Array(n * 9);
    const tag = new Uint8Array(n);
    if (!disp) {     // the picked faces index the original triangles
      fixed.forEach((set) => set.forEach((t) => (tag[t] = 1)));
      loads.forEach((l) => l.triangles.forEach((t) => (tag[t] = 2)));
    }
    const base = new THREE.Color(0xc7b79f), green = new THREE.Color(0x3fa34d), orange = new THREE.Color(0xe08a1e);
    for (let t = 0; t < n; t++) for (let k = 0; k < 3; k++) {
      let c = base;
      if (vStress) c = stressColour(vStress[t * 3 + k], scale);
      else if (tag[t] === 1) c = green; else if (tag[t] === 2) c = orange;   // after a test the stress colours show everywhere
      col[t * 9 + k * 3] = c.r; col[t * 9 + k * 3 + 1] = c.g; col[t * 9 + k * 3 + 2] = c.b;
    }
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    geo.computeVertexNormals();
    // "See inside": see-through, so the plastic carved out of a lighter shape shows
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, side: THREE.DoubleSide,
      transparent: xray, opacity: xray ? 0.42 : 1, depthWrite: !xray }));
    v.group.add(mesh); v.mesh = mesh;
    if (disp) {     // taps still pick faces of the original mesh: an invisible copy of it for the raycast
      const pg = new THREE.BufferGeometry();
      pg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(positions), 3));
      const pm = new THREE.Mesh(pg, new THREE.MeshBasicMaterial({ visible: false, side: THREE.DoubleSide }));
      v.group.add(pm); v.mesh = pm;
    }
    // force arrows at each load region's centre
    loads.forEach((l) => {
      if (!l.at) return;
      const f = new THREE.Vector3(...l.force), len = size * 0.35;
      if (f.length() < 1e-9) return;
      const dir = f.clone().normalize();
      const from = new THREE.Vector3(...l.at).sub(dir.clone().multiplyScalar(len));
      v.group.add(new THREE.ArrowHelper(dir, from, len, 0xe08a1e, len * 0.25, len * 0.14));
    });
    if (result && result.weakest && result.weakest.at) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(size * 0.025, 16, 12), new THREE.MeshBasicMaterial({ color: 0xd11f1f }));
      m.position.set(...result.weakest.at); v.group.add(m);
    }
    if (v.framed !== (frameKey || positions)) {     // fit the whole part (its bounding sphere) in view, whatever the screen's shape
      const c = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
      const r = 0.5 * Math.hypot(...b.size) || 10;
      const vf = (v.camera.fov * Math.PI) / 180, hf = 2 * Math.atan(Math.tan(vf / 2) * v.camera.aspect);
      const dist = (r / Math.sin(Math.min(vf, hf) / 2)) * 1.1;
      const d = [1.2, -1.5, 1.0], l = Math.hypot(...d);
      v.controls.target.set(...c);
      v.camera.position.set(c[0] + (d[0] / l) * dist, c[1] + (d[1] / l) * dist, c[2] + (d[2] / l) * dist);
      v.camera.near = Math.max(0.05, dist / 200); v.camera.far = dist * 20; v.camera.updateProjectionMatrix();
      v.framed = frameKey || positions;
    }
  }, [positions, fixed, loads, mode, onPick, result, bend, yieldMPa, relative, frameKey, xray]);

  return <div className="preview3d" ref={host} />;
}
