/**
 * Mobiliario de calle generado a partir de las vías ya niveladas:
 *  · Farolas (Europa: sobre la acera cada ~24 m, alternadas) y postes de servicio con travesaños, aisladores,
 *    transformadores y CABLES a la vista entre postes y hacia las casas (Latinoamérica).
 *  · Coches estacionados junto al bordillo (carrocerías por región; furgonetas), inclinados con la pendiente.
 * Todo se funde en pocas mallas (cables, postes) o se instancia (coches). Nada se coloca dentro de edificios ni
 * en cruces.
 */
import * as THREE from "three";
import type { BuildingFeature } from "../core/types";
import type { Region } from "../core/region";
import type { RoadProfile } from "../terrain/flatten";
import { CURB_H, isCarriageway, rankBias, roadSpec, type RGB } from "../roads/road-spec";

type Extent = { minX: number; maxX: number; minZ: number; maxZ: number };
type V3 = [number, number, number];

const h01 = (n: number) => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };

// ---------------------------------------------------------------------------------------------------------------
// Malla "sopa de triángulos" con orientación automática (la cara apunta hacia `out`)
// ---------------------------------------------------------------------------------------------------------------
class Mesher {
  pos: number[] = [];
  col: number[] = [];
  private tri(a: V3, b: V3, c: V3, color: RGB, out: V3): void {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const flip = nx * out[0] + ny * out[1] + nz * out[2] < 0;
    for (const p of flip ? [a, c, b] : [a, b, c]) { this.pos.push(p[0], p[1], p[2]); this.col.push(color[0], color[1], color[2]); }
  }
  quad(a: V3, b: V3, c: V3, d: V3, color: RGB, out: V3): void { this.tri(a, b, c, color, out); this.tri(a, c, d, color, out); }
  /** caja con base en (cx, y0, cz) y ejes u (unitario en XZ) y v = perpendicular */
  box(cx: number, y0: number, cz: number, ux: number, uz: number, su: number, sh: number, sv: number, color: RGB): void {
    const vx = -uz, vz = ux, hu = su / 2, hv = sv / 2;
    const P = (a: number, b: number, y: number): V3 => [cx + ux * a + vx * b, y0 + y, cz + uz * a + vz * b];
    const y1 = sh;
    this.quad(P(-hu, -hv, 0), P(hu, -hv, 0), P(hu, -hv, y1), P(-hu, -hv, y1), color, [-vx, 0, -vz]);
    this.quad(P(-hu, hv, 0), P(hu, hv, 0), P(hu, hv, y1), P(-hu, hv, y1), color, [vx, 0, vz]);
    this.quad(P(-hu, -hv, 0), P(-hu, hv, 0), P(-hu, hv, y1), P(-hu, -hv, y1), color, [-ux, 0, -uz]);
    this.quad(P(hu, -hv, 0), P(hu, hv, 0), P(hu, hv, y1), P(hu, -hv, y1), color, [ux, 0, uz]);
    this.quad(P(-hu, -hv, y1), P(hu, -hv, y1), P(hu, hv, y1), P(-hu, hv, y1), color, [0, 1, 0]);
  }
  /** prisma vertical de `sides` lados (poste); r0 abajo, r1 arriba */
  prism(cx: number, y0: number, cz: number, r0: number, r1: number, h: number, sides: number, color: RGB): void {
    for (let k = 0; k < sides; k++) {
      const a0 = (k / sides) * Math.PI * 2, a1 = ((k + 1) / sides) * Math.PI * 2;
      const am = (a0 + a1) / 2;
      const p = (a: number, r: number, y: number): V3 => [cx + Math.cos(a) * r, y0 + y, cz + Math.sin(a) * r];
      this.quad(p(a0, r0, 0), p(a1, r0, 0), p(a1, r1, h), p(a0, r1, h), color, [Math.cos(am), 0, Math.sin(am)]);
      this.tri(p(a0, r1, h), p(a1, r1, h), [cx, y0 + h, cz], color, [0, 1, 0]);
    }
  }
  /** cinta de cable: dos láminas cruzadas (vertical y horizontal) para verse desde cualquier ángulo */
  wire(a: V3, b: V3, sag: number, segs: number, w: number, color: RGB): void {
    const dx = b[0] - a[0], dz = b[2] - a[2], l = Math.hypot(dx, dz) || 1;
    const px = -dz / l, pz = dx / l;
    const pt = (t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t - sag * 4 * t * (1 - t), a[2] + (b[2] - a[2]) * t];
    for (let i = 0; i < segs; i++) {
      const p = pt(i / segs), q = pt((i + 1) / segs);
      this.quad([p[0], p[1] - w, p[2]], [q[0], q[1] - w, q[2]], [q[0], q[1] + w, q[2]], [p[0], p[1] + w, p[2]], color, [px, 0, pz]);
      this.quad([p[0] - px * w, p[1], p[2] - pz * w], [q[0] - px * w, q[1], q[2] - pz * w], [q[0] + px * w, q[1], q[2] + pz * w], [p[0] + px * w, p[1], p[2] + pz * w], color, [0, 1, 0]);
    }
  }
  mesh(name: string, mat: THREE.Material): THREE.Mesh | null {
    if (!this.pos.length) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(this.col, 3));
    geo.computeVertexNormals();
    const m = new THREE.Mesh(geo, mat);
    m.name = name;
    m.castShadow = true;
    return m;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Índices espaciales
// ---------------------------------------------------------------------------------------------------------------
const CELL = 32;
const cellKey = (i: number, j: number) => `${i},${j}`;

function inRing(ring: [number, number][], x: number, z: number): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  return c;
}

function buildingIndex(buildings: BuildingFeature[]) {
  const grid = new Map<string, number[]>();
  const box: [number, number, number, number][] = [];
  buildings.forEach((b, bi) => {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const [x, z] of b.ring) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z; }
    box.push([x0, x1, z0, z1]);
    for (let i = Math.floor(x0 / CELL); i <= Math.floor(x1 / CELL); i++) for (let j = Math.floor(z0 / CELL); j <= Math.floor(z1 / CELL); j++) {
      const k = cellKey(i, j), a = grid.get(k);
      if (a) a.push(bi); else grid.set(k, [bi]);
    }
  });
  const near = (x: number, z: number) => grid.get(cellKey(Math.floor(x / CELL), Math.floor(z / CELL))) ?? [];
  /** ¿(x,z) cae dentro de un edificio o a menos de `m` metros de su contorno? */
  const blocked = (x: number, z: number, m = 0.4): boolean => {
    for (const bi of near(x, z)) {
      const bb = box[bi];
      if (x < bb[0] - m || x > bb[1] + m || z < bb[2] - m || z > bb[3] + m) continue;
      const ring = buildings[bi].ring;
      if (inRing(ring, x, z)) return true;
      if (m > 0) for (const [dx, dz] of [[m, 0], [-m, 0], [0, m], [0, -m]]) if (inRing(ring, x + dx, z + dz)) return true;
    }
    return false;
  };
  /** vértice de edificio más cercano (para las acometidas de cables) */
  const nearestCorner = (x: number, z: number, maxD: number): [number, number] | null => {
    let best: [number, number] | null = null, bd = maxD;
    const ci = Math.floor(x / CELL), cj = Math.floor(z / CELL);
    for (let i = ci - 1; i <= ci + 1; i++) for (let j = cj - 1; j <= cj + 1; j++) for (const bi of grid.get(cellKey(i, j)) ?? []) {
      for (const [vx, vz] of buildings[bi].ring) {
        const d = Math.hypot(vx - x, vz - z);
        if (d < bd) { bd = d; best = [vx, vz]; }
      }
    }
    return best;
  };
  return { blocked, nearestCorner };
}

// ---------------------------------------------------------------------------------------------------------------
// Coche de baja poligonación (origen en el suelo, centro del coche, largo sobre +X)
// ---------------------------------------------------------------------------------------------------------------
function carGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const paint = (g0: THREE.BufferGeometry, c: RGB) => {
    const g = g0.index ? g0.toNonIndexed() : g0;
    g.deleteAttribute("uv");
    const n = g.getAttribute("position").count, col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2]; }
    g.setAttribute("color", new THREE.BufferAttribute(col, 3));
    parts.push(g);
  };
  const extrude = (pts: [number, number][], depth: number): THREE.BufferGeometry => {
    const shape = new THREE.Shape(pts.map(([x, y]) => new THREE.Vector2(x, y)));
    const g = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false });
    g.translate(0, 0, -depth / 2);
    g.computeVertexNormals();
    return g;
  };
  // carrocería (silueta lateral tipo hatchback)
  paint(extrude([[-2.05, 0.3], [2.05, 0.3], [2.1, 0.7], [1.4, 0.86], [0.62, 1.3], [-0.95, 1.32], [-1.85, 0.95], [-2.1, 0.7]], 1.74), [1, 1, 1]);
  // cristales: un poco más anchos que la carrocería
  paint(extrude([[1.3, 0.9], [0.66, 1.26], [-0.9, 1.28], [-1.62, 0.96]], 1.76), [0.07, 0.08, 0.1]);
  // faldón oscuro inferior
  const sk = new THREE.BoxGeometry(4.1, 0.2, 1.76);
  sk.translate(0, 0.34, 0);
  paint(sk, [0.08, 0.08, 0.09]);
  for (const x of [-1.3, 1.3]) for (const z of [-0.78, 0.78]) {
    const w = new THREE.CylinderGeometry(0.31, 0.31, 0.22, 10);
    w.rotateX(Math.PI / 2);
    w.translate(x, 0.31, z);
    paint(w, [0.05, 0.05, 0.05]);
  }
  let total = 0;
  for (const p of parts) total += p.getAttribute("position").count;
  const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3), col = new Float32Array(total * 3);
  let o = 0;
  for (const p of parts) {
    if (!p.getAttribute("normal")) p.computeVertexNormals();
    pos.set(p.getAttribute("position").array as Float32Array, o * 3);
    nor.set(p.getAttribute("normal").array as Float32Array, o * 3);
    col.set(p.getAttribute("color").array as Float32Array, o * 3);
    o += p.getAttribute("position").count;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
  return geo;
}

// ---------------------------------------------------------------------------------------------------------------
// Muestreo a lo largo de una polilínea con cotas
// ---------------------------------------------------------------------------------------------------------------
type Path = { x: number[]; z: number[]; y: number[]; s: number[]; L: number };
function pathOf(pr: RoadProfile, bias: number): Path {
  const x: number[] = [], z: number[] = [], y: number[] = [], s: number[] = [];
  let acc = 0;
  pr.pts.forEach((p, i) => {
    if (i) acc += Math.hypot(p[0] - pr.pts[i - 1][0], p[1] - pr.pts[i - 1][1]);
    x.push(p[0]); z.push(p[1]); y.push(pr.y[i] + bias); s.push(acc);
  });
  return { x, z, y, s, L: acc };
}
function sample(P: Path, d: number): { x: number; z: number; y: number; tx: number; tz: number } {
  let i = 0;
  while (i < P.s.length - 2 && P.s[i + 1] < d) i++;
  const l = P.s[i + 1] - P.s[i] || 1, t = Math.min(1, Math.max(0, (d - P.s[i]) / l));
  const dx = P.x[i + 1] - P.x[i], dz = P.z[i + 1] - P.z[i], dl = Math.hypot(dx, dz) || 1;
  return { x: P.x[i] + dx * t, z: P.z[i] + dz * t, y: P.y[i] + (P.y[i + 1] - P.y[i]) * t, tx: dx / dl, tz: dz / dl };
}

// ---------------------------------------------------------------------------------------------------------------
export type StreetProps = { group: THREE.Group; stats: { lamps: number; poles: number; cars: number; wires: number } };

export function buildStreetProps(profiles: RoadProfile[], buildings: BuildingFeature[], extent: Extent, region: Region): StreetProps | null {
  const bi = buildingIndex(buildings);
  const inside = (x: number, z: number) => x < extent.minX + 2 || x > extent.maxX - 2 || z < extent.minZ + 2 || z > extent.maxZ - 2;

  // extremos de todas las vías: los cruces (no se estaciona ni se pone un poste encima)
  const ends = new Map<string, { x: number; z: number; pi: number }[]>();
  profiles.forEach((pr, pi) => {
    for (const p of [pr.pts[0], pr.pts[pr.pts.length - 1]]) {
      const k = cellKey(Math.floor(p[0] / CELL), Math.floor(p[1] / CELL)), a = ends.get(k);
      const e = { x: p[0], z: p[1], pi };
      if (a) a.push(e); else ends.set(k, [e]);
    }
  });
  const nearJunction = (x: number, z: number, r: number, pi: number): boolean => {
    const ci = Math.floor(x / CELL), cj = Math.floor(z / CELL);
    for (let i = ci - 1; i <= ci + 1; i++) for (let j = cj - 1; j <= cj + 1; j++) for (const e of ends.get(cellKey(i, j)) ?? []) {
      if (e.pi !== pi && Math.hypot(e.x - x, e.z - z) < r) return true;
    }
    return false;
  };

  const metal = new Mesher();   // farolas, postes, travesaños, transformadores
  const wires = new Mesher();   // cables
  const STEEL: RGB = [0.32, 0.34, 0.36], CONCRETE: RGB = [0.62, 0.61, 0.58], WOOD: RGB = [0.36, 0.28, 0.2];
  const LAMPHEAD: RGB = [0.82, 0.82, 0.74], TRANSFORMER: RGB = [0.45, 0.47, 0.46], INSULATOR: RGB = [0.7, 0.72, 0.7];
  const WIRE: RGB = [0.04, 0.04, 0.045];
  let lamps = 0, poles = 0, wireSpans = 0;

  type Pole = { x: number; z: number; y: number; ux: number; uz: number; nx: number; nz: number };
  const cars: { x: number; y: number; z: number; yaw: number; pitch: number; color: RGB; van: boolean }[] = [];
  const CAR_CAP = 700;

  profiles.forEach((pr, pi) => {
    if (pr.pts.length < 2 || pr.cls === "rail" || !isCarriageway(pr.cls)) return;
    const spec = roadSpec(pr.cls, pr.sub, pr.surface, pr.width);
    if (spec.rank < 1 || pr.sub === "link") return; // sin vías de servicio/rampas
    const P = pathOf(pr, rankBias(spec.rank) + 0.003);
    if (P.L < 14) return;
    const half = pr.width / 2;
    const walk = spec.sidewalk;
    const off = half + (walk > 0 ? Math.min(walk * 0.75, walk - 0.25) : 0.65);
    const yAdd = walk > 0 ? CURB_H : 0.04;

    // ---------- farolas / postes ----------
    const sideA = h01(pi * 5.1) < 0.5 ? -1 : 1;
    const spacing = (spec.rank >= 3 ? 0.85 : 1) * (region.poles ? 31 : region.lampSpacing);
    const placedPoles: { side: number; pole: Pole; idx: number }[] = [];
    let k = 0;
    for (let d = 7 + h01(pi * 1.3) * spacing * 0.5; d < P.L - 7; d += spacing * (0.9 + h01(pi * 7 + k) * 0.2), k++) {
      const side = region.poles ? sideA : k % 2 ? -1 : 1;
      const s = sample(P, d);
      const nx = -s.tz * side, nz = s.tx * side; // normal hacia el lado de la acera
      const x = s.x + nx * off, z = s.z + nz * off, y = s.y + yAdd;
      if (inside(x, z) || bi.blocked(x, z, 0.6) || nearJunction(x, z, 5, pi)) continue;
      const pole: Pole = { x, z, y, ux: s.tx, uz: s.tz, nx: -nx, nz: -nz }; // n apunta hacia la calzada
      if (region.poles) {
        // poste de hormigón/madera con travesaño, aisladores y a veces transformador
        const conc = h01(pi * 3 + k) < 0.6;
        const col = conc ? CONCRETE : WOOD;
        metal.prism(x, y, z, 0.17, 0.12, 9.2, 6, col);
        const ax = pole.nx, az = pole.nz; // travesaño perpendicular a la calle (hacia la calzada)
        metal.box(x, y + 8.5, z, s.tx, s.tz, 0.1, 0.1, 1.9, col); // travesaño largo
        metal.box(x, y + 7.5, z, s.tx, s.tz, 0.1, 0.1, 1.3, col);
        for (const o of [-0.8, 0, 0.8]) metal.prism(x + ax * o, y + 8.6, z + az * o, 0.04, 0.03, 0.2, 5, INSULATOR);
        if (h01(pi * 11 + k) < 0.3) metal.box(x - ax * 0.35, y + 6.2, z - az * 0.35, ax, az, 0.9, 1.0, 0.7, TRANSFORMER);
        if (k % 2 === 0) { // brazo con luminaria hacia la calle
          metal.box(x + ax * 0.9, y + 8.1, z + az * 0.9, ax, az, 1.8, 0.07, 0.07, STEEL);
          metal.box(x + ax * 1.8, y + 7.95, z + az * 1.8, ax, az, 0.7, 0.16, 0.3, LAMPHEAD);
          lamps++;
        }
        placedPoles.push({ side, pole, idx: k });
        poles++;
      } else {
        // farola de fundición: fuste ligeramente cónico, brazo curvo y cabezal
        const hgt = region.id === "europe" ? 6.4 : 8;
        metal.prism(x, y, z, 0.1, 0.06, hgt, 6, STEEL);
        metal.prism(x, y, z, 0.16, 0.12, 0.6, 6, STEEL);
        metal.box(x + pole.nx * 0.55, y + hgt - 0.05, z + pole.nz * 0.55, pole.nx, pole.nz, 1.2, 0.06, 0.06, STEEL);
        metal.box(x + pole.nx * 1.1, y + hgt - 0.12, z + pole.nz * 1.1, pole.nx, pole.nz, 0.6, 0.14, 0.26, LAMPHEAD);
        lamps++;
      }
    }

    // ---------- cables entre postes de la misma calle y acometidas a las casas ----------
    if (region.poles) {
      placedPoles.sort((a, b) => a.idx - b.idx);
      for (let i = 0; i < placedPoles.length; i++) {
        const A = placedPoles[i].pole;
        const nxt = placedPoles[i + 1];
        if (nxt && nxt.idx === placedPoles[i].idx + 1) {
          const B = nxt.pole;
          const span = Math.hypot(B.x - A.x, B.z - A.z);
          if (span < 48) {
            const sag = Math.max(0.15, span * 0.012);
            const segs = Math.max(4, Math.round(span / 3.5));
            for (const o of [-0.8, 0, 0.8]) wires.wire([A.x + A.nx * o, A.y + 8.7, A.z + A.nz * o], [B.x + B.nx * o, B.y + 8.7, B.z + B.nz * o], sag, segs, 0.025, WIRE);
            // haz de comunicaciones (más grueso y más caído) con 2 cables paralelos
            for (const o of [-0.25, 0.25]) wires.wire([A.x + A.nx * o, A.y + 7.6, A.z + A.nz * o], [B.x + B.nx * o, B.y + 7.6, B.z + B.nz * o], sag * 1.5, segs, 0.04, WIRE);
            wireSpans++;
          }
        }
        // acometidas a la esquina de edificio más cercana (cuelgan en curva)
        const c = h01(pi * 13 + placedPoles[i].idx) < 0.7 ? bi.nearestCorner(A.x, A.z, 26) : null;
        if (c) {
          const d = Math.hypot(c[0] - A.x, c[1] - A.z);
          if (d > 4) {
            wires.wire([A.x, A.y + 7.6, A.z], [c[0], A.y + 4.6 + h01(i * 3.3) * 2.2, c[1]], Math.max(0.25, d * 0.03), Math.max(3, Math.round(d / 3)), 0.03, WIRE);
            wires.wire([A.x, A.y + 7.5, A.z], [c[0], A.y + 4.2 + h01(i * 5.9) * 2.2, c[1]], Math.max(0.3, d * 0.035), Math.max(3, Math.round(d / 3)), 0.03, WIRE);
          }
        }
      }
    }

    // ---------- coches estacionados ----------
    if (spec.rank <= 3 && pr.width >= 5 && cars.length < CAR_CAP && region.parkedCars > 0) {
      const sides = pr.width >= 6.6 ? [-1, 1] : [h01(pi * 17) < 0.5 ? -1 : 1];
      const SLOT = 5.7;
      for (const side of sides) {
        let n = 0;
        for (let d = 9; d < P.L - 9 && cars.length < CAR_CAP; d += SLOT, n++) {
          const r = h01(pi * 31 + side * 7 + n * 1.7);
          if (r > region.parkedCars) continue;
          const s = sample(P, d + (h01(pi * 3 + n) - 0.5) * 0.9);
          const nx = -s.tz * side, nz = s.tx * side;
          const lat = half - 1.0 - h01(pi + n * 0.37) * 0.15; // pegado al bordillo
          const x = s.x + nx * lat, z = s.z + nz * lat;
          if (inside(x, z) || nearJunction(x, z, 9, pi) || bi.blocked(x, z, 0.1)) continue;
          // pendiente local
          const a = sample(P, Math.max(0, d - 2.6)), b = sample(P, Math.min(P.L, d + 2.6));
          const pitch = Math.atan2(b.y - a.y, Math.hypot(b.x - a.x, b.z - a.z) || 1);
          const dir = side > 0 ? 1 : -1; // el sentido de la marcha del lado de estacionamiento
          const yaw = Math.atan2(-s.tz * dir, s.tx * dir);
          const pal = region.carColors;
          const color = pal[Math.floor(h01(pi * 5 + n * 2.9) * pal.length) % pal.length];
          cars.push({ x, y: s.y, z, yaw, pitch: pitch * dir, color, van: h01(pi * 9 + n * 4.1) < (region.id === "latam" ? 0.22 : 0.1) });
        }
      }
    }
  });

  const group = new THREE.Group();
  group.name = "street_props";
  const mm = metal.mesh("street_poles", new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.25, flatShading: true }));
  if (mm) group.add(mm);
  const wm = wires.mesh("street_wires", new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0, side: THREE.DoubleSide }));
  if (wm) { wm.castShadow = false; group.add(wm); }
  if (cars.length) {
    const geo = carGeometry();
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.38, metalness: 0.35, flatShading: true });
    const inst = new THREE.InstancedMesh(geo, mat, cars.length);
    inst.name = "parked_cars";
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), sc = new THREE.Vector3(), pos = new THREE.Vector3();
    cars.forEach((c, i) => {
      e.set(0, c.yaw, c.pitch, "YZX");
      q.setFromEuler(e);
      sc.set(c.van ? 1.12 : 1, c.van ? 1.32 : 1, c.van ? 1.02 : 1);
      pos.set(c.x, c.y + 0.02, c.z);
      m4.compose(pos, q, sc);
      inst.setMatrixAt(i, m4);
      inst.setColorAt(i, new THREE.Color(c.color[0], c.color[1], c.color[2]));
    });
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    inst.computeBoundingSphere();
    inst.castShadow = true;
    inst.receiveShadow = true;
    group.add(inst);
  }
  if (!group.children.length) return null;
  return { group, stats: { lamps, poles, cars: cars.length, wires: wireSpans } };
}
