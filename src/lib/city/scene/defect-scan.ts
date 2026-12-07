/**
 * Inspector de defectos: recorre lo que REALMENTE se generó y lista cada imperfección medible con su posición
 * (x, y, z de la escena = ejes del .glb). La misma función alimenta las balizas 3D del visor, el informe para
 * copiar y la sección «DEFECTOS» del volcado TXT, así que cualquier defecto nuevo que se añada aquí aparece
 * en los tres sitios y en TODAS las generaciones.
 */
import * as THREE from "three";
import type { CityData } from "../core/types";
import type { CityMeshes } from "./scene-types";
import { heightAtFeature } from "../terrain/terrain-geometry";
import { auditRoads } from "../roads/road-audit";

export type DefectType =
  | "talud-sobre-calzada"
  | "cruce-escalon"
  | "pendiente-excesiva"
  | "calzada-enterrada"
  | "calzada-separada"
  | "puente-escalon"
  | "calzada-sin-superficie"
  | "calzada-tapada"
  | "puente-en-el-aire"
  | "terreno-estirado"
  | "edificio-ladera"
  | "geometria-invalida"
  | "manual";

export type Defect = {
  type: DefectType;
  /** 1 leve · 2 visible · 3 grave */
  sev: 1 | 2 | 3;
  x: number;
  y: number;
  z: number;
  detail: string;
};

export const DEFECT_INFO: Record<DefectType, { label: string; color: number; hint: string }> = {
  "talud-sobre-calzada": { label: "Talud sobre calzada", color: 0xff3b30, hint: "Faldón de tierra visible encima del asfalto de otra calle" },
  "cruce-escalon": { label: "Cruce con escalón", color: 0xff9500, hint: "Dos calles que se encuentran a cotas distintas" },
  "pendiente-excesiva": { label: "Pendiente excesiva", color: 0xffcc00, hint: "Calzada más empinada que el límite de su clase" },
  "calzada-enterrada": { label: "Calzada enterrada", color: 0xaf52de, hint: "El terreno queda por encima del eje de la calzada" },
  "calzada-separada": { label: "Calzada separada del suelo", color: 0x5ac8fa, hint: "Calzada a más de 1,2 m del terreno (relleno o corte alto)" },
  "puente-escalon": { label: "Puente con escalón/pendiente", color: 0xff6b00, hint: "Tablero con un tramo de más de 15 % de pendiente (escalón en un estribo o rampa irreal)" },
  "puente-en-el-aire": { label: "Puente que termina en el aire", color: 0xffffff, hint: "Extremo del tablero a más de 1,2 m sobre el suelo y sin calle que lo continúe" },
  "calzada-sin-superficie": { label: "Calle SIN superficie (invisible)", color: 0xff00ff, hint: "Medido en la GPU: en este punto de la calle no se dibuja ningún asfalto/pavimento" },
  "calzada-tapada": { label: "Calle tapada por otro objeto", color: 0x00ffff, hint: "Medido en la GPU: sobre la calle se dibuja otra cosa (terreno, talud, edificio…)" },
  "terreno-estirado": { label: "Terreno estirado", color: 0x34c759, hint: "Ladera de más de 50°: la foto satelital se estira" },
  "edificio-ladera": { label: "Edificio en ladera", color: 0xff2d92, hint: "Huella sobre un desnivel grande: puede quedar hundido/volando" },
  "geometria-invalida": { label: "Geometría inválida", color: 0xffffff, hint: "Vértices NaN/infinitos" },
  manual: { label: "Marcado a mano", color: 0x0a84ff, hint: "Defecto marcado por ti con la mira" },
};

const MAX_PER_TYPE = 200;

type Seg = { ax: number; az: number; ay: number; bx: number; bz: number; by: number; half: number; pi: number };
const CELL = 24;

export function buildSegIndex(profiles: { pts: [number, number][]; y: number[]; width: number }[]) {
  const idx = new Map<string, Seg[]>();
  profiles.forEach((p, pi) => {
    const half = p.width / 2;
    for (let i = 0; i < p.pts.length - 1; i++) {
      const s: Seg = { ax: p.pts[i][0], az: p.pts[i][1], ay: p.y[i], bx: p.pts[i + 1][0], bz: p.pts[i + 1][1], by: p.y[i + 1], half, pi };
      const pad = half + 1;
      const i0 = Math.floor((Math.min(s.ax, s.bx) - pad) / CELL), i1 = Math.floor((Math.max(s.ax, s.bx) + pad) / CELL);
      const j0 = Math.floor((Math.min(s.az, s.bz) - pad) / CELL), j1 = Math.floor((Math.max(s.az, s.bz) + pad) / CELL);
      for (let a = i0; a <= i1; a++) for (let b = j0; b <= j1; b++) {
        const k = `${a},${b}`, l = idx.get(k);
        if (l) l.push(s); else idx.set(k, [s]);
      }
    }
  });
  /** calzadas que contienen el punto (distancia al eje < half + margin) */
  return (x: number, z: number, margin: number) => {
    const out: { pi: number; dist: number; half: number; y: number }[] = [];
    for (const s of idx.get(`${Math.floor(x / CELL)},${Math.floor(z / CELL)}`) ?? []) {
      const dx = s.bx - s.ax, dz = s.bz - s.az, l2 = dx * dx + dz * dz;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / l2)) : 0;
      const d = Math.hypot(x - (s.ax + dx * t), z - (s.az + dz * t));
      if (d <= s.half + margin) out.push({ pi: s.pi, dist: d, half: s.half, y: s.ay + (s.by - s.ay) * t });
    }
    return out;
  };
}

export function scanDefects(city: CityData, meshes: CityMeshes): Defect[] {
  const out: Defect[] = [];
  const counts: Partial<Record<DefectType, number>> = {};
  const push = (d: Defect) => {
    counts[d.type] = (counts[d.type] ?? 0) + 1;
    if ((counts[d.type] ?? 0) <= MAX_PER_TYPE * 4) out.push(d);
  };
  const f2 = (n: number) => Math.round(n * 100) / 100;
  const grid = meshes.heightGrid ?? null;
  const profiles = meshes.debug?.roadProfiles ?? [];
  const ground = (x: number, z: number) => (grid ? heightAtFeature(grid, x, z) : 0);

  // ---------- calzadas: pendiente, cruces, enterradas, separadas ----------
  if (profiles.length) {
    const au = auditRoads(profiles, grid ? ground : null, { extent: city.extent, floatM: 1.2 });
    for (const v of au.gradeViolations) push({ type: "pendiente-excesiva", sev: v.pct > v.limitPct * 1.5 ? 3 : 2, x: v.x, z: v.z, y: ground(v.x, v.z), detail: `${v.cls} #${v.i}: ${v.pct}% (límite ${v.limitPct}%)` });
    for (const v of au.junctionMismatch) push({ type: "cruce-escalon", sev: v.dy > 0.3 ? 3 : 2, x: v.x, z: v.z, y: ground(v.x, v.z), detail: `escalón de ${v.dy} m entre calles que se tocan` });
    for (const v of au.buried) push({ type: "calzada-enterrada", sev: v.dy > 0.3 ? 3 : 2, x: v.x, z: v.z, y: ground(v.x, v.z), detail: `${v.cls} #${v.i}: terreno ${v.dy} m sobre el eje` });
    for (const v of au.floating) push({ type: "calzada-separada", sev: v.dy > 6 ? 3 : v.dy > 3 ? 2 : 1, x: v.x, z: v.z, y: ground(v.x, v.z), detail: `${v.cls} #${v.i}: ${v.dy} m sobre el terreno` });
  }

  // ---------- puentes: tramos del tablero demasiado empinados (escalones en estribos, rampas irreales) ----------
  const at = buildSegIndex(profiles);
  const bprof = ((meshes.bridges as THREE.Group | undefined)?.children?.[0]?.userData?.profiles ?? []) as { idx: number; cls: string; P: [number, number][]; deck: number[] }[];
  for (const b of bprof) {
    let worst = 0, wi = -1;
    for (let i = 0; i < b.P.length - 1; i++) {
      const s = Math.hypot(b.P[i + 1][0] - b.P[i][0], b.P[i + 1][1] - b.P[i][1]);
      if (s < 0.3) continue;
      const g = Math.abs(b.deck[i + 1] - b.deck[i]) / s;
      if (g > worst) { worst = g; wi = i; }
    }
    const n = b.P.length;
    for (const e of [0, n - 1]) {
      const gap = b.deck[e] - (b as unknown as { ground: number[] }).ground[e];
      const [ex, ez] = b.P[e];
      if (gap > 1.2 && !at(ex, ez, 6).length) push({ type: "puente-en-el-aire", sev: gap > 3 ? 3 : 2, x: ex, y: b.deck[e], z: ez, detail: `puente #${b.idx} ${b.cls}: el extremo ${e ? "final" : "inicial"} queda ${gap.toFixed(1)} m sobre el suelo sin calle que lo continúe` });
    }
    if (worst > 0.15) push({ type: "puente-escalon", sev: worst > 0.4 ? 3 : worst > 0.25 ? 2 : 1, x: b.P[wi][0], y: b.deck[wi], z: b.P[wi][1], detail: `puente #${b.idx} ${b.cls}: tramo de ${Math.round(worst * 100)}% (${Math.abs(b.deck[wi + 1] - b.deck[wi]).toFixed(1)} m de desnivel)` });
  }

  // ---------- taludes (faldones) que quedan encima de la calzada de otra calle ----------
  const skirts = meshes.group.getObjectByName("road_skirts") as THREE.Mesh | undefined;
  if (skirts?.geometry && profiles.length) {
    const pos = skirts.geometry.getAttribute("position");
    const ix = skirts.geometry.getIndex();
    const tri = ix ? ix.count / 3 : 0;
    const seen = new Set<string>();
    for (let t = 0; t < tri; t++) {
      const a = ix!.getX(t * 3), b = ix!.getX(t * 3 + 1), c = ix!.getX(t * 3 + 2);
      const cx = (pos.getX(a) + pos.getX(b) + pos.getX(c)) / 3;
      const cy = (pos.getY(a) + pos.getY(b) + pos.getY(c)) / 3;
      const cz = (pos.getZ(a) + pos.getZ(b) + pos.getZ(c)) / 3;
      const hit = at(cx, cz, -0.3).find((r) => r.dist < r.half - 0.3 && cy > r.y - 0.02);
      if (!hit) continue;
      const key = `${Math.round(cx / 4)},${Math.round(cz / 4)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      push({ type: "talud-sobre-calzada", sev: 3, x: cx, y: cy, z: cz, detail: `faldón ${f2(cy - hit.y)} m sobre la calzada #${hit.pi}` });
    }
  }

  // ---------- terreno muy empinado (la textura satelital se estira) ----------
  if (grid) {
    const { width: w, height: h, data, xs, zs } = grid;
    const cellAgg = new Map<string, { n: number; max: number; x: number; z: number; y: number }>();
    for (let j = 1; j < h - 1; j++) for (let i = 1; i < w - 1; i++) {
      const dx = (data[j * w + i + 1] - data[j * w + i - 1]) / Math.abs(xs[i + 1] - xs[i - 1] || 1);
      const dz = (data[(j + 1) * w + i] - data[(j - 1) * w + i]) / Math.abs(zs[j + 1] - zs[j - 1] || 1);
      const deg = (Math.atan(Math.hypot(dx, dz)) * 180) / Math.PI;
      if (deg < 50) continue;
      const k = `${Math.floor(xs[i] / 30)},${Math.floor(-zs[j] / 30)}`;
      const e = cellAgg.get(k);
      if (!e) cellAgg.set(k, { n: 1, max: deg, x: xs[i], z: -zs[j], y: data[j * w + i] });
      else { e.n++; if (deg > e.max) { e.max = deg; e.x = xs[i]; e.z = -zs[j]; e.y = data[j * w + i]; } }
    }
    for (const e of cellAgg.values()) if (e.n >= 3) push({ type: "terreno-estirado", sev: e.max > 65 ? 3 : e.max > 58 ? 2 : 1, x: e.x, z: e.z, y: e.y, detail: `${e.n} celdas ≥50°, máx ${Math.round(e.max)}°` });
  }

  // ---------- edificios sobre un desnivel grande ----------
  if (grid) {
    city.buildings.forEach((b, i) => {
      let lo = Infinity, hi = -Infinity, mx = 0, mz = 0;
      for (const [x, z] of b.ring) { const g = ground(x, z); if (g < lo) lo = g; if (g > hi) hi = g; mx += x; mz += z; }
      const r = hi - lo;
      if (r > 4) push({ type: "edificio-ladera", sev: r > 10 ? 3 : r > 7 ? 2 : 1, x: mx / b.ring.length, z: mz / b.ring.length, y: hi, detail: `edificio #${i}: lado alto enterrado hasta ${f2(r)} m (la base se asienta en el punto más bajo)` });
    });
  }

  // ---------- vértices inválidos ----------
  meshes.group.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    const p = m.geometry.getAttribute("position");
    if (!p) return;
    for (let i = 0; i < p.array.length; i++) if (!Number.isFinite(p.array[i])) { push({ type: "geometria-invalida", sev: 3, x: 0, y: 0, z: 0, detail: `malla «${m.name || m.type}» con vértices no finitos` }); break; }
  });

  // se conservan los más graves de cada tipo
  const byType = new Map<DefectType, Defect[]>();
  for (const d of out) (byType.get(d.type) ?? byType.set(d.type, []).get(d.type)!).push(d);
  const res: Defect[] = [];
  for (const [, list] of byType) res.push(...list.sort((a, b) => b.sev - a.sev).slice(0, MAX_PER_TYPE));
  (res as Defect[] & { totals?: typeof counts }).totals = counts;
  return res;
}

export function defectTotals(d: Defect[]): Partial<Record<DefectType, number>> {
  return (d as Defect[] & { totals?: Partial<Record<DefectType, number>> }).totals ?? d.reduce((a, x) => ((a[x.type] = (a[x.type] ?? 0) + 1), a), {} as Partial<Record<DefectType, number>>);
}

/** Líneas de texto para el informe copiado y para el volcado TXT. */
export function defectReportLines(defects: Defect[], cam?: { pos: [number, number, number]; target: [number, number, number] }): string[] {
  const L: string[] = [];
  const tot = defectTotals(defects);
  const n = Object.values(tot).reduce((a, b) => a + (b ?? 0), 0);
  L.push(`total de defectos detectados: ${n}  (se listan hasta ${MAX_PER_TYPE} por tipo, los más graves primero)`);
  for (const [t, c] of Object.entries(tot)) L.push(`  ${DEFECT_INFO[t as DefectType]?.label ?? t}: ${c}`);
  if (cam) L.push(`cámara: pos=${cam.pos.map((v) => v.toFixed(1)).join(",")} mira=${cam.target.map((v) => v.toFixed(1)).join(",")}`);
  L.push("formato: [tipo] gravedad(1-3) x y z · detalle   (x = este, y = arriba, z = sur, en metros, igual que el .glb)");
  for (const d of defects) L.push(`[${d.type}] ${d.sev} ${d.x.toFixed(1)} ${d.y.toFixed(1)} ${d.z.toFixed(1)} · ${d.detail}`);
  return L;
}
