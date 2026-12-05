/** Geometría de edificios: extrusión de huellas, techos, color y asentamiento sobre el terreno. */
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { BUILDING_TINTS, FACADE_PALETTES, ROOF_TINTS, cfg } from "../core/config";
import { ringArea } from "../core/geo";
import type { BuildingFeature } from "../core/types";
import { type HeightGrid } from "../terrain/elevation";
import { MATERIAL_TINT } from "./facade-materials";
import { computeOBB, fanRoof, isConvex, ridgeRoof, type OBB, type RoofSampler } from "./roofs";
import type { RGB, RoofShape } from "./roof-data";
import { heightAtFeature } from "../terrain/terrain-geometry";
import { getRegion } from "../core/region";
import { STYLES, facadeMeasures, fitWallUV, pickFacadeStyle, styleKey } from "./facade-styles";
import { chimneyGeometry, mansardRoof, parapetGeometry } from "./roof-details";

export function closedRing(ring: [number, number][]): [number, number][] {
  if (ring.length < 3) return ring;
  const a = ring[0];
  const b = ring[ring.length - 1];
  if (a[0] === b[0] && a[1] === b[1]) return ring.slice(0, -1);
  return ring;
}

export function toShape(ring: [number, number][], holes: [number, number][][] = []): THREE.Shape | null {
  const outer = closedRing(ring);
  if (outer.length < 3) return null;
  const shape = new THREE.Shape();
  shape.moveTo(outer[0][0], -outer[0][1]);
  for (let i = 1; i < outer.length; i++) {
    shape.lineTo(outer[i][0], -outer[i][1]);
  }
  shape.closePath();

  for (const hole of holes) {
    const h = closedRing(hole);
    if (h.length < 3) continue;
    const path = new THREE.Path();
    path.moveTo(h[0][0], -h[0][1]);
    for (let i = 1; i < h.length; i++) path.lineTo(h[i][0], -h[i][1]);
    path.closePath();
    shape.holes.push(path);
  }
  return shape;
}

export function extrudeShape(shape: THREE.Shape, depth: number): THREE.BufferGeometry | null {
  try {
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth,
      bevelEnabled: false,
      steps: 1,
    });
    geo.rotateX(-Math.PI / 2);
    geo.computeVertexNormals();
    return geo;
  } catch {
    return null;
  }
}

export function paintGeometry(geo: THREE.BufferGeometry, color: [number, number, number]): void {
  const count = geo.getAttribute("position").count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = color[0];
    colors[i * 3 + 1] = color[1];
    colors[i * 3 + 2] = color[2];
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
}

/** Pinta cada muro con el color observado de su fachada (el más cercano, con la misma orientación). */
function paintFaces(geo: THREE.BufferGeometry, faces: NonNullable<BuildingFeature["faces"]>): void {
  const pos = geo.getAttribute("position"), nrm = geo.getAttribute("normal"), col = geo.getAttribute("color");
  for (let i = 0; i < pos.count; i++) {
    if (Math.abs(nrm.getY(i)) > 0.5) continue;
    const x = pos.getX(i), z = pos.getZ(i);
    let best = -1, bd = 0.6; // solo vértices pegados a una fachada fotografiada
    for (let f = 0; f < faces.length; f++) {
      const { p, q } = faces[f];
      const ex = q[0] - p[0], ez = q[1] - p[1], l2 = ex * ex + ez * ez || 1;
      const t = Math.max(0, Math.min(1, ((x - p[0]) * ex + (z - p[1]) * ez) / l2));
      const d = Math.hypot(x - (p[0] + ex * t), z - (p[1] + ez * t));
      const l = Math.sqrt(l2);
      const align = Math.abs(nrm.getX(i) * (ez / l) - nrm.getZ(i) * (ex / l)); // la normal del muro ⟂ a la arista
      if (d < bd && align > 0.7) { bd = d; best = f; }
    }
    if (best >= 0) col.setXYZ(i, ...faces[best].color);
  }
}

/** Ajusta la rejilla de ventanas a la separación y altura de planta medidas (textura base: 4 col × 5 filas por tesela). */
function scaleWallUV(geo: THREE.BufferGeometry, b: BuildingFeature): void {
  if (b.material && !["concrete", "stucco", "glass"].includes(b.material)) return;
  const uv = geo.getAttribute("uv"), nrm = geo.getAttribute("normal");
  if (!uv || !nrm) return;
  const tile = cfg.FACADE_METERS_PER_TILE;
  const su = b.winSpacing ? Math.min(2, Math.max(0.5, tile / 4 / b.winSpacing)) : 1;
  const sv = b.floorH ? Math.min(2, Math.max(0.5, tile / 5 / b.floorH)) : 1;
  for (let i = 0; i < uv.count; i++) {
    if (Math.abs(nrm.getY(i)) > 0.5) continue;
    uv.setXY(i, uv.getX(i) * su, uv.getY(i) * sv);
  }
  uv.needsUpdate = true;
}

/** Stable 0..1 hash from a building footprint so the same building always
 * gets the same facade/roof variant (no flicker on rebuilds). */
export function buildingHash(b: BuildingFeature): number {
  let h = 0x811c9dc5;
  for (const [x, z] of b.ring) {
    h ^= Math.round(x * 37) | 0;
    h = Math.imul(h, 16777619);
    h ^= Math.round(z * 37) | 0;
    h = Math.imul(h, 16777619);
  }
  h ^= Math.round(b.height * 97) | 0;
  h = Math.imul(h, 16777619);
  return ((h >>> 0) % 100000) / 100000;
}

export function pickVariant<T>(list: T[], t: number): T {
  const i = Math.min(list.length - 1, Math.floor(t * list.length));
  return list[i];
}

/** Individualized facade color: palette variant per kind, shaded slightly by height. */
export function buildingColor(b: BuildingFeature): [number, number, number] {
  if (b.facade) return b.facade;
  if (b.material) {
    const m = MATERIAL_TINT[b.material];
    const j = 0.93 + buildingHash(b) * 0.14;
    return [Math.min(1, m[0] * j), Math.min(1, m[1] * j), Math.min(1, m[2] * j)];
  }
  const palette = FACADE_PALETTES[b.kind] ?? FACADE_PALETTES.default;
  const t = buildingHash(b);
  const base = pickVariant(palette, t) ?? BUILDING_TINTS[b.kind] ?? cfg.BUILDING_COLOR;
  const th = Math.min(1, Math.max(0, (b.height - 8) / 80));
  return [
    base[0] * (1 - th * 0.12),
    base[1] * (1 - th * 0.08),
    base[2] * (1 - th * 0.02) + th * 0.04,
  ];
}

/** Roof tint variant per building, following the same stable hash as the facade. */
export function roofColor(b: BuildingFeature): [number, number, number] {
  const palette = ROOF_TINTS[b.kind] ?? ROOF_TINTS.default;
  const t = 1 - buildingHash(b); // decorrelate from facade pick
  return pickVariant(palette, t < 0 ? 0 : t > 1 ? 1 : t);
}

export function bufferPolyline(pts: [number, number][], half: number): [number, number][] | null {
  if (pts.length < 2) return null;
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    let tx = next[0] - prev[0];
    let tz = next[1] - prev[1];
    const len = Math.hypot(tx, tz) || 1;
    tx /= len;
    tz /= len;
    const nx = -tz;
    const nz = tx;
    left.push([pts[i][0] + nx * half, pts[i][1] + nz * half]);
    right.push([pts[i][0] - nx * half, pts[i][1] - nz * half]);
  }
  const ring = left.concat(right.reverse());
  ring.push([ring[0][0], ring[0][1]]);
  return ring;
}

export function mergeOrEmpty(geos: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  if (!geos.length) return null;
  let merged: THREE.BufferGeometry | null = null;
  try {
    merged = mergeGeometries(geos, false);
  } catch (e) {
    console.warn("mergeGeometries failed (mismatched attributes?)", e);
    merged = null;
  }
  if (!merged) {
    // Attribute sets didn't line up across the batch (e.g. one geometry has
    // uv/color and another doesn't) — three.js merges nothing in that case
    // instead of throwing, so fall back to keeping just the first geometry
    // rather than silently losing the whole batch or propagating a null.
    console.warn(`mergeGeometries returned null for ${geos.length} geometries; keeping first only`);
    merged = geos[0] ?? null;
    for (const g of geos.slice(1)) g.dispose();
    return merged;
  }
  for (const g of geos) g.dispose();
  return merged;
}

export function centroid(ring: [number, number][]): [number, number] {
  let sx = 0, sz = 0;
  for (const p of ring) {
    sx += p[0];
    sz += p[1];
  }
  const n = ring.length || 1;
  return [sx / n, sz / n];
}

/** Min height under a footprint so the object sits on the ground (no floating). */
export function footprintMinHeight(grid: HeightGrid, pts: [number, number][]): number {
  let minH = Infinity;
  for (const [x, z] of pts) {
    const h = heightAtFeature(grid, x, z);
    if (h < minH) minH = h;
  }
  if (pts.length >= 3) {
    const [cx, cz] = centroid(pts);
    const hc = heightAtFeature(grid, cx, cz);
    if (hc < minH) minH = hc;
  }
  return Number.isFinite(minH) ? minH : 0;
}

/**
 * Drape extruded geometry onto terrain: each vertex keeps its relative
 * extrusion height and is lifted so its base follows the DEM at (x, z).
 * After extrudeShape, positions are (x, yExtrude, zFeat) matching terrain Z.
 */
export function drapeOntoTerrain(
  geo: THREE.BufferGeometry,
  grid: HeightGrid,
  yBias = 0
): void {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const ground = heightAtFeature(grid, x, z);
    pos.setY(i, ground + y + yBias);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
}

/**
 * Pyramid/hip roof for a building footprint: eave ring (slightly overhanging
 * the walls) lofted up to an apex above the centroid. Cheap to compute for
 * arbitrary polygons (no straight-skeleton needed) and reads as a proper
 * pitched roof from any angle, unlike a flat extrusion cap.
 */
const isTerracotta = (c: RGB) => c[0] > c[1] * 1.18 && c[0] > c[2] * 1.35;

/** Color de techo observado en el satélite bajo la huella (evita sombras y copas de árboles). */
export function sampleRoofColor(o: OBB, sampler: RoofSampler): RGB | null {
  const vx = -o.uz, vz = o.ux;
  const offs: [number, number][] = [[0, 0], [0.45, 0], [-0.45, 0], [0, 0.45], [0, -0.45]];
  let best: RGB | null = null, bestL = -1;
  for (const [fu, fv] of offs) {
    const u = fu * o.a, v = fv * o.c;
    const c = sampler(o.cx + u * o.ux + v * vx, o.cz + u * o.uz + v * vz);
    if (!c) continue;
    if (c[1] > c[0] * 1.04 && c[1] > c[2]) continue; // vegetación sobre la huella
    const l = c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11;
    if (l > bestL) { bestL = l; best = c; }
  }
  return best;
}

export function resolveRoofColor(b: BuildingFeature, sat: RGB | null): RGB {
  if (b.roof?.color) return b.roof.color;
  const pal = roofColor(b);
  if (!sat) return pal;
  // La imagen ya trae luz y sombra: se aclara un poco y se mezcla con la paleta.
  const k = 1.18;
  return [
    Math.min(1, sat[0] * k) * 0.8 + pal[0] * 0.2,
    Math.min(1, sat[1] * k) * 0.8 + pal[1] * 0.2,
    Math.min(1, sat[2] * k) * 0.8 + pal[2] * 0.2,
  ];
}

export function planRoof(b: BuildingFeature, o: OBB, sat: RGB | null): { shape: RoofShape; rise: number } {
  const area = ringArea(b.ring);
  const rectLike = o.fill >= 0.8 && !b.holes.length;
  const convex = !b.holes.length && isConvex(b.ring);
  const r = Math.sqrt(area / Math.PI);
  let shape: RoofShape = "flat";
  const explicit = b.roof?.shape;
  if (explicit) {
    shape = explicit;
    if ((shape === "gabled" || shape === "hipped") && !rectLike) shape = convex ? "pyramidal" : "flat";
    if ((shape === "pyramidal" || shape === "dome") && !convex) shape = "flat";
  } else if (b.height <= 26 && area >= 20 && !b.holes.length) {
    const prob = sat ? (isTerracotta(sat) ? 1 : 0.12) : 0.45;
    if (buildingHash(b) < prob) {
      if (rectLike) shape = area < 260 ? "gabled" : "hipped";
      else if (convex) shape = "pyramidal";
    }
  }
  let rise = b.roof?.height;
  if (rise == null) {
    rise = shape === "dome" ? Math.min(14, Math.max(2, r * 0.7))
      : shape === "pyramidal" ? Math.min(5, Math.max(1.2, r * 0.35))
      : Math.min(5.5, Math.max(1.4, o.c * 0.5));
  }
  return { shape, rise };
}

/**
 * Small rooftop clutter (AC units / mechanical boxes) for flat/tall roofs
 * that don't get a pitched roof — cheap microdetail that reads at close range
 * without needing real MEP modeling.
 */
export function roofClutterGeometry(b: BuildingFeature): THREE.BufferGeometry | null {
  const area = ringArea(b.ring);
  if (area < 120) return null;
  const [cx, cz] = centroid(b.ring);
  const r = Math.sqrt(area / Math.PI);
  const seed = buildingHash(b);
  const count = Math.min(4, Math.max(1, Math.floor(area / 260)));
  const geos: THREE.BufferGeometry[] = [];
  for (let i = 0; i < count; i++) {
    const t1 = (seed * 97 + i * 53.7) % 1;
    const t2 = (seed * 193 + i * 29.3) % 1;
    const t3 = (seed * 311 + i * 71.1) % 1;
    const ang = t1 * Math.PI * 2;
    const dist = t2 * r * 0.45;
    const w = 1.1 + t3 * 1.3;
    const d = 1.1 + ((t2 + t3) % 1) * 1.3;
    const h = 0.7 + ((t1 + t3) % 1) * 0.9;
    const box = new THREE.BoxGeometry(w, h, d);
    box.deleteAttribute("uv"); // keep attribute set identical to pyramid roofs (position/normal/color only)
    box.translate(cx + Math.cos(ang) * dist, h / 2, cz + Math.sin(ang) * dist);
    geos.push(box);
  }
  const merged = mergeOrEmpty(geos);
  if (merged) paintGeometry(merged, [0.52, 0.53, 0.55]);
  return merged;
}

export function buildingsGeometry(
  features: BuildingFeature[],
  grid: HeightGrid | null,
  sampler: RoofSampler | null = null
): { walls: Map<string, THREE.BufferGeometry>; roofs: THREE.BufferGeometry | null } {
  const wallGeos = new Map<string, THREE.BufferGeometry[]>();
  const roofGeos: THREE.BufferGeometry[] = [];
  for (const b of features) {
    if (b.height < cfg.MIN_BUILDING_HEIGHT) continue;
    if (ringArea(b.ring) < cfg.MIN_BUILDING_AREA) continue;
    const shape = toShape(b.ring, b.holes);
    if (!shape) continue;
    const geo = extrudeShape(shape, b.height);
    if (!geo) continue;

    const baseY = grid ? footprintMinHeight(grid, b.ring) : 0;
    geo.translate(0, baseY, 0);
    const region = getRegion();
    // Estilo de fachada con ventanas a escala real (solo si el edificio no trae material propio de Street View / IA).
    const fs = cfg.ENABLE_WINDOWS ? pickFacadeStyle(b) : null;
    const fst = fs ? STYLES[fs.id] : null;
    if (fst) {
      const j = 0.95 + buildingHash(b) * 0.07;
      paintGeometry(geo, fst.tinted ? buildingColor(b) : [j, j, j]);
      const m = facadeMeasures(b, fst);
      fitWallUV(geo, baseY, b.height, fst, m.floorH, m.bayW);
    } else {
      paintGeometry(geo, buildingColor(b));
      if (b.faces?.length) paintFaces(geo, b.faces);
      if (b.floorH || b.winSpacing) scaleWallUV(geo, b);
    }
    // AO barato: base de los muros más oscura (contacto con la calle) → volumen y profundidad.
    {
      const pos = geo.getAttribute("position");
      const nrm0 = geo.getAttribute("normal");
      const col0 = geo.getAttribute("color");
      for (let i = 0; i < pos.count; i++) {
        if (Math.abs(nrm0.getY(i)) > 0.5) continue;
        const t = Math.min(1, Math.max(0, (pos.getY(i) - baseY) / 6));
        const f = 0.7 + 0.3 * (t * t * (3 - 2 * t));
        col0.setXYZ(i, col0.getX(i) * f, col0.getY(i) * f, col0.getZ(i) * f);
      }
    }
    // Techo: forma/color reales (Overture/OSM) o inferidos del satélite y de la huella.
    const ob = computeOBB(b.ring, b.roof?.dir);
    const sat = ob && sampler ? sampleRoofColor(ob, sampler) : null;
    const roofCol = resolveRoofColor(b, sat);
    let rGeo: THREE.BufferGeometry | null = null;
    let keepRoofColor = false;
    const wantMansard = region.mansard && fs?.id === "haussmann" && !b.roof?.shape && b.height >= 11 && b.height <= 34 && !b.holes.length;
    if (cfg.ENABLE_ROOFS && wantMansard) {
      const j = 0.92 + ((buildingHash(b) * 5.3) % 1) * 0.14;
      const rise = 2.8 + ((buildingHash(b) * 3.1) % 1) * 0.6;
      rGeo = mansardRoof(b.ring, rise, 1.7, [0.34 * j, 0.36 * j, 0.4 * j]);
      keepRoofColor = !!rGeo;
    }
    if (cfg.ENABLE_ROOFS && ob && !rGeo) {
      const plan = planRoof(b, ob, sat);
      if (plan.shape === "gabled" || plan.shape === "hipped") rGeo = ridgeRoof(plan.shape, ob, plan.rise, 0.5);
      else if (plan.shape === "pyramidal") rGeo = fanRoof(b.ring, plan.rise, false, 0.5);
      else if (plan.shape === "dome") rGeo = fanRoof(b.ring, plan.rise, true, 0);
    }

    // Las tapas (normal ±Y) heredaban UV en metros y mostraban la rejilla de ventanas
    // sobre los techos. Las apuntamos a una zona lisa de la textura y, si el techo es
    // plano, las pintamos con el color real/observado de la azotea.
    {
      const nrm = geo.getAttribute("normal");
      const uv = geo.getAttribute("uv");
      const col = geo.getAttribute("color");
      if (nrm && uv) {
        const flat: RGB | null = rGeo ? null : sat || b.roof?.color ? roofCol : null;
        for (let i = 0; i < nrm.count; i++) {
          if (Math.abs(nrm.getY(i)) > 0.9) {
            uv.setXY(i, 0.03, 0.03);
            if (flat && col) col.setXYZ(i, flat[0], flat[1], flat[2]);
          }
        }
        uv.needsUpdate = true;
        if (col) col.needsUpdate = true;
      }
    }
    {
      const k = fs ? styleKey(fs.id, fs.variant) : b.material ?? "default";
      const list = wallGeos.get(k);
      if (list) list.push(geo);
      else wallGeos.set(k, [geo]);
    }

    if (rGeo) {
      rGeo.translate(0, baseY + b.height, 0);
      const j = 0.94 + ((buildingHash(b) * 7.7) % 1) * 0.12; // variación tejado a tejado
      if (!keepRoofColor) paintGeometry(rGeo, [roofCol[0] * j, roofCol[1] * j, roofCol[2] * j]);
      roofGeos.push(rGeo);
      if (keepRoofColor && ob) {
        // chimeneas de ladrillo sobre la mansarda
        const n = ob.a > 8 ? 2 : 1;
        for (let k = 0; k < n; k++) {
          const f = n === 1 ? 0.2 : k ? 0.45 : -0.45;
          const cx = ob.cx + ob.ux * ob.a * f, cz = ob.cz + ob.uz * ob.a * f;
          roofGeos.push(chimneyGeometry(cx, baseY + b.height + 2.6, cz, 1.3 + (((buildingHash(b) * 9) + k) % 1) * 0.5, [0.62, 0.5, 0.42]));
        }
      }
    } else {
      // Parapeto corrido en azoteas planas (cornisa de piedra / pretil de hormigón).
      if (region.parapet && b.height >= 6 && !b.holes.length) {
        const base = fs?.id === "brickblock" ? [0.88, 0.85, 0.78] as [number, number, number] : buildingColor(b);
        const pc: [number, number, number] = [Math.min(1, base[0] * 1.06), Math.min(1, base[1] * 1.06), Math.min(1, base[2] * 1.06)];
        const par = parapetGeometry(b.ring, region.id === "europe" ? 0.55 : 0.8, pc, region.id === "europe" ? 0.3 : 0.22);
        if (par) { par.translate(0, baseY + b.height, 0); roofGeos.push(par); }
      }
      // Azotea plana: pequeños equipos en el techo.
      const clutter = roofClutterGeometry(b);
      if (clutter) {
        clutter.translate(0, baseY + b.height, 0);
        roofGeos.push(clutter);
      }
    }
  }
  const walls = new Map<string, THREE.BufferGeometry>();
  for (const [k, list] of wallGeos) {
    const g = mergeOrEmpty(list);
    if (g) walls.set(k, g);
  }
  return { walls, roofs: mergeOrEmpty(roofGeos) };
}
