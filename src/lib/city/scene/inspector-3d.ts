/** Parte 3D del inspector de defectos: balizas, salto de cámara y marcado manual con la mira. */
import type * as ThreeNS from "three";
import type { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { CityData } from "../core/types";
import type { CityMeshes } from "./scene-types";
import { buildSegIndex, DEFECT_INFO, scanDefects, type Defect, type DefectType } from "./defect-scan";
import { heightAtFeature } from "../terrain/terrain-geometry";

export type Inspector3D = {
  scan: () => Defect[];
  /** muestra balizas de estos defectos (lista vacía = oculta) */
  show: (defects: Defect[]) => void;
  flyTo: (d: Defect) => void;
  /** marca a mano lo que hay bajo la mira (centro de pantalla) */
  markCenter: () => Defect | null;
  /** fotografía cada defecto desde 2 ángulos y devuelve UNA imagen (PNG) con etiquetas */
  captureSheet: (list: Defect[], title: string) => Promise<Blob | null>;
  /** mide EN LA GPU si cada calle se ve: foto cenital con toda la escena vs. solo las calles sobre fondo magenta */
  auditRoadVisibility: (n: number, onProgress?: (done: number, total: number) => void) => Promise<Defect[]>;
  /** puntos al azar sobre calzadas (para revisar zonas que ningún chequeo automático marca) */
  randomRoadPoints: (n: number) => Defect[];
  camera: () => { pos: [number, number, number]; target: [number, number, number] };
  dispose: () => void;
};

export function createInspector3D(
  THREE: typeof ThreeNS,
  scene: ThreeNS.Scene,
  camera: ThreeNS.PerspectiveCamera,
  orbit: OrbitControls,
  meshes: CityMeshes,
  city: CityData,
  renderer: ThreeNS.WebGLRenderer,
): Inspector3D {
  let inst: ThreeNS.InstancedMesh | null = null;
  const geo = new THREE.CylinderGeometry(0.5, 0.5, 40, 6);
  const mat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.85, depthTest: false });
  const grid = meshes.heightGrid ?? null;
  const profiles = meshes.debug?.roadProfiles ?? [];
  const at = buildSegIndex(profiles);

  const clear = () => {
    if (inst) { scene.remove(inst); inst.dispose(); inst = null; }
  };

  const show = (defects: Defect[]) => {
    clear();
    if (!defects.length) return;
    inst = new THREE.InstancedMesh(geo, mat, defects.length);
    inst.renderOrder = 999;
    inst.frustumCulled = false;
    const m = new THREE.Matrix4(), c = new THREE.Color();
    defects.forEach((d, i) => {
      const s = 0.8 + d.sev * 0.5;
      m.compose(new THREE.Vector3(d.x, d.y + 20, d.z), new THREE.Quaternion(), new THREE.Vector3(s, 1, s));
      inst!.setMatrixAt(i, m);
      inst!.setColorAt(i, c.setHex(DEFECT_INFO[d.type].color));
    });
    scene.add(inst);
  };

  const flyTo = (d: Defect) => {
    const t = new THREE.Vector3(d.x, d.y, d.z);
    const dir = camera.position.clone().sub(orbit.target);
    dir.y = Math.max(Math.abs(dir.y), 0.4 * dir.length());
    dir.setLength(Math.max(35, orbit.minDistance + 15));
    orbit.target.copy(t);
    camera.position.copy(t).add(dir);
    orbit.update();
  };

  const ray = new THREE.Raycaster();
  const markCenter = (): Defect | null => {
    ray.setFromCamera(new THREE.Vector2(0, 0), camera);
    const hits = ray.intersectObject(meshes.group, true).filter((h) => (h.object as ThreeNS.Mesh).isMesh && h.object.visible);
    if (!hits.length) return null;
    const h = hits[0], p = h.point;
    const names: string[] = [];
    for (let o: ThreeNS.Object3D | null = h.object; o && names.length < 3; o = o.parent) if (o.name) names.push(o.name);
    const road = at(p.x, p.z, 4).sort((a, b) => a.dist - b.dist)[0];
    const g = grid ? heightAtFeature(grid, p.x, p.z) : NaN;
    const parts = [`objeto bajo la mira: «${names.join(" ‹ ") || h.object.type}»`, `suelo en el punto: ${g.toFixed(2)} m (el punto está a ${(p.y - g).toFixed(2)} m de él)`];
    if (road) {
      const pr = profiles[road.pi];
      parts.push(`calzada cercana #${road.pi} ${pr.cls} ancho=${pr.width} cota=${road.y.toFixed(2)} a ${road.dist.toFixed(1)} m del eje (semiancho ${road.half})`);
    } else parts.push("sin calzada a menos de 4 m");
    let best = -1, bd = 12;
    city.buildings.forEach((b, i) => {
      const cx = b.ring.reduce((a, q) => a + q[0], 0) / b.ring.length, cz = b.ring.reduce((a, q) => a + q[1], 0) / b.ring.length;
      const d = Math.hypot(cx - p.x, cz - p.z);
      if (d < bd) { bd = d; best = i; }
    });
    if (best >= 0) parts.push(`edificio más cercano #${best} a ${bd.toFixed(1)} m`);
    return { type: "manual", sev: 2, x: p.x, y: p.y, z: p.z, detail: parts.join(" · ") };
  };

  const captureSheet = async (list: Defect[], title: string): Promise<Blob | null> => {
    if (!list.length) return null;
    const W = 560, H = 350, HEAD = 26;
    const el = renderer.domElement;
    if (!el.width || !el.height) return null;
    const cv = document.createElement("canvas");
    cv.width = W * 2;
    cv.height = (H + HEAD) * list.length + 30;
    const ctx = cv.getContext("2d")!;
    ctx.fillStyle = "#111"; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.fillStyle = "#fff"; ctx.font = "bold 16px sans-serif"; ctx.fillText(title, 10, 20);
    const cam = new THREE.PerspectiveCamera(58, el.width / el.height, 0.3, 4000);
    const wasVisible = inst?.visible ?? false;
    if (inst) inst.visible = false;
    // recorte centrado con la proporción de cada tesela
    let sw = el.width, sh = (sw * H) / W;
    if (sh > el.height) { sh = el.height; sw = (sh * W) / H; }
    const sx = (el.width - sw) / 2, sy = (el.height - sh) / 2;
    for (let r = 0; r < list.length; r++) {
      const d = list[r];
      const road = at(d.x, d.z, 8).sort((a, b) => a.dist - b.dist)[0];
      let tx = 0, tz = 1;
      if (road) {
        const pr = profiles[road.pi];
        let bi = 0, bd = Infinity;
        for (let i = 0; i < pr.pts.length - 1; i++) {
          const dd = Math.hypot(pr.pts[i][0] - d.x, pr.pts[i][1] - d.z);
          if (dd < bd) { bd = dd; bi = i; }
        }
        const dx = pr.pts[bi + 1][0] - pr.pts[bi][0], dz = pr.pts[bi + 1][1] - pr.pts[bi][1], l = Math.hypot(dx, dz) || 1;
        tx = dx / l; tz = dz / l;
      }
      const y0 = r * (H + HEAD) + 30;
      ctx.fillStyle = "#fff"; ctx.font = "13px sans-serif";
      const label = `#${r + 1} [${d.type}] sev ${d.sev} · x=${d.x.toFixed(0)} z=${d.z.toFixed(0)} y=${d.y.toFixed(0)} · ${d.detail}`;
      ctx.fillText(label.length > 150 ? label.slice(0, 147) + "…" : label, 10, y0 - 8);
      for (let v = 0; v < 2; v++) {
        if (v === 0) cam.position.set(d.x - tx * 24, d.y + 14, d.z - tz * 24); // a pie de calle, mirando a lo largo
        else cam.position.set(d.x, d.y + 50, d.z + 0.01);                       // cenital
        cam.up.set(0, 1, 0);
        cam.lookAt(d.x, d.y, d.z);
        cam.updateMatrixWorld();
        renderer.render(scene, cam);
        ctx.drawImage(el, sx, sy, sw, sh, v * W, y0, W, H);
        ctx.strokeStyle = "rgba(255,255,0,0.9)"; ctx.lineWidth = 1;   // cruz amarilla = el punto exacto
        ctx.beginPath(); ctx.moveTo(v * W + W / 2 - 8, y0 + H / 2); ctx.lineTo(v * W + W / 2 + 8, y0 + H / 2);
        ctx.moveTo(v * W + W / 2, y0 + H / 2 - 8); ctx.lineTo(v * W + W / 2, y0 + H / 2 + 8); ctx.stroke();
      }
      await new Promise((res) => setTimeout(res, 0)); // no congelar la interfaz
    }
    if (inst) inst.visible = wasVisible;
    return new Promise((res) => cv.toBlob((b) => res(b), "image/jpeg", 0.88));
  };

  const auditRoadVisibility = async (n: number, onProgress?: (d: number, t: number) => void): Promise<Defect[]> => {
    const out: Defect[] = [];
    if (!profiles.length) return out;
    const RT = 16;
    const rt = new THREE.WebGLRenderTarget(RT, RT);
    const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 400);
    cam.up.set(0, 0, -1);
    const buf = new Uint8Array(RT * RT * 4);
    const keep = new Set<ThreeNS.Object3D>();
    for (const o of meshes.group.children) {
      if (o.name === "road_ribbons" || o.name === "bridges") keep.add(o);
    }
    const read = () => {
      renderer.readRenderTargetPixels(rt, 0, 0, RT, RT, buf);
      let r = 0, g = 0, b = 0;
      for (const dx of [-1, 0]) for (const dy of [-1, 0]) { const k = ((RT / 2 + dy) * RT + (RT / 2 + dx)) * 4; r += buf[k]; g += buf[k + 1]; b += buf[k + 2]; }
      return [r / 4, g / 4, b / 4] as const;
    };
    const wasInst = inst?.visible ?? false;
    const prevBg = scene.background, prevFog = scene.fog;
    const total = Math.min(n, 400);
    try {
      for (let s = 0; s < total; s++) {
        const pr = profiles[Math.floor(Math.random() * profiles.length)];
        if (pr.pts.length < 2 || pr.width < 3) continue;
        const k = Math.floor(Math.random() * (pr.pts.length - 1));
        const t = Math.random();
        const ax = pr.pts[k][0], az = pr.pts[k][1], bx = pr.pts[k + 1][0], bz = pr.pts[k + 1][1];
        const l = Math.hypot(bx - ax, bz - az) || 1, nx = -(bz - az) / l, nz = (bx - ax) / l;
        const off = (Math.random() * 1.6 - 0.8) * (pr.width / 2);
        const x = ax + (bx - ax) * t + nx * off, z = az + (bz - az) * t + nz * off;
        const y = pr.y[k] + (pr.y[k + 1] - pr.y[k]) * t;
        cam.position.set(x, y + 60, z);
        cam.lookAt(x, y, z);
        cam.updateMatrixWorld();
        if (inst) inst.visible = false;
        renderer.setRenderTarget(rt);
        renderer.render(scene, cam);
        const A = read();
        // pasada B: solo las calles, fondo magenta
        const hidden: ThreeNS.Object3D[] = [];
        for (const o of scene.children) if (o.visible && !keep.has(o) && o !== meshes.group && !(o as ThreeNS.Light).isLight) { o.visible = false; hidden.push(o); }
        const hiddenIn: ThreeNS.Object3D[] = [];
        for (const o of meshes.group.children) if (o.visible && !keep.has(o)) { o.visible = false; hiddenIn.push(o); }
        scene.background = new THREE.Color(1, 0, 1); scene.fog = null;
        renderer.render(scene, cam);
        const B = read();
        for (const o of hidden) o.visible = true;
        for (const o of hiddenIn) o.visible = true;
        scene.background = prevBg; scene.fog = prevFog;
        const gap = B[0] > 200 && B[1] < 70 && B[2] > 200;
        const diff = Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]);
        const label = `${pr.cls} ancho=${pr.width.toFixed(1)} · con escena RGB(${A.map(Math.round)}) · solo calles RGB(${B.map(Math.round)})`;
        if (gap) out.push({ type: "calzada-sin-superficie", sev: 3, x, y, z, detail: `sin geometría de calzada en este punto · ${label}` });
        else if (diff > 100) out.push({ type: "calzada-tapada", sev: 3, x, y, z, detail: `otro objeto cubre la calle · ${label}` });
        if (s % 12 === 0) { onProgress?.(s, total); await new Promise((res) => setTimeout(res, 0)); }
      }
    } finally {
      renderer.setRenderTarget(null);
      rt.dispose();
      scene.background = prevBg; scene.fog = prevFog;
      if (inst) inst.visible = wasInst;
    }
    return out;
  };

  const randomRoadPoints = (n: number): Defect[] => {
    const out: Defect[] = [];
    const roads = profiles.filter((p) => p.width >= 5 && p.pts.length > 1);
    if (!roads.length) return out;
    for (let k = 0; k < n; k++) {
      const pr = roads[Math.floor(Math.random() * roads.length)];
      const i = Math.floor(Math.random() * pr.pts.length);
      out.push({ type: "manual", sev: 1, x: pr.pts[i][0], z: pr.pts[i][1], y: pr.y[i], detail: `barrido aleatorio · ${pr.cls} ancho=${pr.width}` });
    }
    return out;
  };

  return {
    captureSheet,
    auditRoadVisibility,
    randomRoadPoints,
    scan: () => scanDefects(city, meshes),
    show,
    flyTo,
    markCenter,
    camera: () => ({ pos: [camera.position.x, camera.position.y, camera.position.z], target: [orbit.target.x, orbit.target.y, orbit.target.z] }),
    dispose: () => { clear(); geo.dispose(); mat.dispose(); },
  };
}

export type { DefectType };
