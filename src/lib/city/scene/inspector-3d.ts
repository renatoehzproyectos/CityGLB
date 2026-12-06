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

  return {
    scan: () => scanDefects(city, meshes),
    show,
    flyTo,
    markCenter,
    camera: () => ({ pos: [camera.position.x, camera.position.y, camera.position.z], target: [orbit.target.x, orbit.target.y, orbit.target.z] }),
    dispose: () => { clear(); geo.dispose(); mat.dispose(); },
  };
}

export type { DefectType };
