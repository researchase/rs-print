// The prepare-step view: the printer's bed, the part as it will sit on it, and (resin) its drain holes.
import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { bounds } from "./lib/mesh.js";

export default function Preview3D({ positions, bed, holes = [], tech = "fdm" }) {
  const host = useRef(null);
  const view = useRef(null);

  // the scene, made once
  useEffect(() => {
    const el = host.current;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 1, 1, 5000);
    camera.up.set(0, 0, 1);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    scene.add(new THREE.HemisphereLight(0xfff6e8, 0x8a7a66, 1.1));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(80, -120, 200);
    scene.add(sun);
    const group = new THREE.Group();
    scene.add(group);
    const resize = () => {
      const w = el.clientWidth || 300, h = el.clientHeight || 300;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    let raf = 0;
    const loop = () => { controls.update(); renderer.render(scene, camera); raf = requestAnimationFrame(loop); };
    loop();
    view.current = { scene, camera, controls, group, renderer };
    return () => { cancelAnimationFrame(raf); ro.disconnect(); controls.dispose(); renderer.dispose(); el.removeChild(renderer.domElement); };
  }, []);

  // the bed, the part and the holes
  useEffect(() => {
    const v = view.current;
    if (!v) return;
    v.group.clear();
    const { w, d } = bed;
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshStandardMaterial({
      color: tech === "sla" ? 0x2a2a30 : 0xe9e1d2, roughness: 0.9, transparent: true, opacity: 0.9 }));
    plate.position.set(w / 2, d / 2, -0.01);
    v.group.add(plate);
    const edge = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(w, d, 0.01)), new THREE.LineBasicMaterial({ color: 0xaf7100 }));
    edge.position.set(w / 2, d / 2, 0);
    v.group.add(edge);
    const grid = new THREE.GridHelper(Math.max(w, d), Math.round(Math.max(w, d) / 10), 0xcbbfa8, 0xd8cfbe);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(w / 2, d / 2, 0.01);
    grid.scale.set(w / Math.max(w, d), 1, d / Math.max(w, d));
    v.group.add(grid);
    let size = Math.max(w, d);
    if (positions && positions.length) {
      const b = bounds(positions);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geo.computeVertexNormals();
      const part = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: tech === "sla" ? 0x8fb4c9 : 0xc7b79f, roughness: 0.55, metalness: 0.05, side: THREE.DoubleSide }));
      // centred on the bed, sitting on it
      part.position.set(w / 2 - (b.min[0] + b.max[0]) / 2, d / 2 - (b.min[1] + b.max[1]) / 2, -b.min[2]);
      v.group.add(part);
      for (const hl of holes) {
        const r = (hl.diameter || 3) / 2;
        const len = Math.max(6, r * 6);
        const cyl = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 20), new THREE.MeshBasicMaterial({ color: 0x8a6bf0 }));
        const dir = new THREE.Vector3(...(hl.dir || [0, 0, -1])).normalize();
        cyl.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
        cyl.position.set(hl.at[0] + part.position.x, hl.at[1] + part.position.y, hl.at[2] + part.position.z);
        v.group.add(cyl);
      }
      size = Math.max(size, b.size[2] * 1.4);
    }
    v.controls.target.set(w / 2, d / 2, 0);
    v.camera.position.set(w / 2 + size * 0.9, d / 2 - size * 1.1, size * 0.9);
    v.camera.lookAt(w / 2, d / 2, 0);
  }, [positions, bed, holes, tech]);

  return <div className="preview3d" ref={host} />;
}
