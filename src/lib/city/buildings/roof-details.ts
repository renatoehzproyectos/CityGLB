/**
 * Detalles de azotea que se ven desde la calle:
 *  · Mansarda de zinc (techo quebrado: faldón empinado + cubierta casi plana) con buhardillas — Europa occidental.
 *  · Parapeto / cornisa corrida en azoteas planas.
 *  · Chimeneas de ladrillo.
 * Todo con geometría simple y atributos position/normal/color (igual que el resto de techos, para poder fusionarlos).
 */
import * as THREE from "three";
import type { RGB } from "./roof-data";

type Pt = [number, number];

const signedArea = (r: Pt[]): number => {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += r[j][0] * r[i][1] - r[i][0] * r[j][1];
  return a / 2;
};

export function openRing(ring: Pt[]): Pt[] {
  if (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) return ring.slice(0, -1);
  return ring;
}

/** Desplaza el contorno `d` metros hacia afuera (d < 0: hacia adentro) con empalme en inglete acotado. */
export function offsetRing(ringIn: Pt[], d: number): Pt[] {
  const ring = openRing(ringIn);
  const n = ring.length;
  const ccw = signedArea(ring) > 0;
  const out: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const a = ring[(i + n - 1) % n], b = ring[i], c = ring[(i + 1) % n];
    const e1x = b[0] - a[0], e1z = b[1] - a[1], e2x = c[0] - b[0], e2z = c[1] - b[1];
    const l1 = Math.hypot(e1x, e1z) || 1, l2 = Math.hypot(e2x, e2z) || 1;
    // normal exterior de cada arista según la orientación
    const n1: Pt = ccw ? [e1z / l1, -e1x / l1] : [-e1z / l1, e1x / l1];
    const n2: Pt = ccw ? [e2z / l2, -e2x / l2] : [-e2z / l2, e2x / l2];
    const dot = n1[0] * n2[0] + n1[1] * n2[1];
    const k = d / Math.max(0.35, 1 + dot);
    out.push([b[0] + (n1[0] + n2[0]) * k, b[1] + (n1[1] + n2[1]) * k]);
  }
  return out;
}

class Soup {
  pos: number[] = [];
  col: number[] = [];
  tri(a: number[], b: number[], c: number[], color: RGB, flip = false): void {
    const v = flip ? [a, c, b] : [a, b, c];
    for (const p of v) { this.pos.push(p[0], p[1], p[2]); this.col.push(color[0], color[1], color[2]); }
  }
  quad(a: number[], b: number[], c: number[], d: number[], color: RGB, flip = false): void {
    this.tri(a, b, c, color, flip);
    this.tri(a, c, d, color, flip);
  }
  geometry(): THREE.BufferGeometry | null {
    if (!this.pos.length) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(this.col, 3));
    geo.computeVertexNormals();
    // Los demás techos (ridgeRoof/fanRoof/equipos) son indexados: mergeGeometries exige que todos lo sean.
    geo.setIndex(Array.from({ length: this.pos.length / 3 }, (_, i) => i));
    return geo;
  }
}

const shade = (c: RGB, k: number): RGB => [Math.min(1, c[0] * k), Math.min(1, c[1] * k), Math.min(1, c[2] * k)];

/**
 * Mansarda: alero → faldón empinado (sube `rise` m metiéndose `inset` m) → cubierta plana. Origen en y = 0 (la base
 * de la azotea). Buhardillas cada ~`dormerEvery` m sobre los lados largos.
 */
export function mansardRoof(ringIn: Pt[], rise: number, inset: number, color: RGB, dormerEvery = 7): THREE.BufferGeometry | null {
  const ring = openRing(ringIn);
  const n = ring.length;
  if (n < 3 || n > 80) return null;
  const outer = offsetRing(ring, 0.18);
  const inner = offsetRing(ring, -inset);
  if (Math.abs(signedArea(inner)) < 3 || Math.abs(signedArea(inner)) < Math.abs(signedArea(ring)) * 0.25) return null;
  const ccw = signedArea(ring) > 0;
  const soup = new Soup();
  const zinc = color;
  const dark = shade(color, 0.7);
  const glass: RGB = [0.1, 0.12, 0.16];

  // faldón (cuadriláteros alero → cresta)
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a: number[] = [outer[i][0], 0, outer[i][1]], b: number[] = [outer[j][0], 0, outer[j][1]];
    const c: number[] = [inner[j][0], rise, inner[j][1]], d: number[] = [inner[i][0], rise, inner[i][1]];
    soup.quad(a, b, c, d, zinc, ccw);
  }
  // cubierta superior (triangulada con earcut para contornos no convexos)
  const tris = THREE.ShapeUtils.triangulateShape(inner.map(([x, z]) => new THREE.Vector2(x, z)), []);
  for (const t of tris) {
    const [p, q, r] = t.map((k) => inner[k]);
    const y = rise + 0.02;
    // normal hacia arriba: ordena según el área con signo del triángulo en XZ
    const ar = (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    soup.tri([p[0], y, p[1]], [q[0], y, q[1]], [r[0], y, r[1]], shade(zinc, 1.05), ar > 0);
  }

  // buhardillas: caja con frente vidriado sobre el faldón, en los lados largos
  let placed = 0;
  for (let i = 0; i < n && placed < 16; i++) {
    const j = (i + 1) % n;
    const ex = ring[j][0] - ring[i][0], ez = ring[j][1] - ring[i][1], len = Math.hypot(ex, ez);
    if (len < 5) continue;
    const ux = ex / len, uz = ez / len;
    const nx = ccw ? uz : -uz, nz = ccw ? -ux : ux; // normal exterior
    const count = Math.max(1, Math.floor(len / dormerEvery));
    for (let k = 0; k < count && placed < 16; k++) {
      const t = ((k + 0.5) / count) * len;
      const w = 0.55, h = 1.05, dep = inset * 0.5;
      // el centro de la buhardilla está sobre el faldón a media altura
      const f = 0.45;
      const px = ring[i][0] + ux * t + nx * (0.18 - (0.18 + inset) * f);
      const pz = ring[i][1] + uz * t + nz * (0.18 - (0.18 + inset) * f);
      const y0 = rise * f - 0.1;
      const A = (s: number, y: number, o: number): number[] => [px + ux * s + nx * o, y0 + y, pz + uz * s + nz * o];
      const front = dep; // salida hacia afuera
      // frente
      soup.quad(A(-w, 0, front), A(w, 0, front), A(w, h, front), A(-w, h, front), glass, ccw);
      // marco blanco alrededor del vidrio (pieza superior)
      soup.quad(A(-w - 0.08, h, front + 0.01), A(w + 0.08, h, front + 0.01), A(w + 0.08, h + 0.12, front + 0.01), A(-w - 0.08, h + 0.12, front + 0.01), [0.9, 0.88, 0.82], ccw);
      // cheeks
      soup.quad(A(-w, 0, 0), A(-w, 0, front), A(-w, h, front), A(-w, h, 0), dark, ccw);
      soup.quad(A(w, 0, front), A(w, 0, 0), A(w, h, 0), A(w, h, front), dark, ccw);
      // tejadillo a dos aguas simplificado: cubierta plana inclinada
      soup.quad(A(-w - 0.08, h + 0.12, front + 0.05), A(w + 0.08, h + 0.12, front + 0.05), A(w + 0.08, h + 0.35, -0.05), A(-w - 0.08, h + 0.35, -0.05), shade(zinc, 0.9), ccw);
      placed++;
    }
  }
  return soup.geometry();
}

/** Parapeto corrido: anillo de `h` m de alto entre el contorno ensanchado y uno hundido. Origen y = 0. */
export function parapetGeometry(ringIn: Pt[], h: number, color: RGB, thick = 0.24): THREE.BufferGeometry | null {
  const ring = openRing(ringIn);
  if (ring.length < 3 || ring.length > 80) return null;
  const out = offsetRing(ring, 0.1);
  const inn = offsetRing(ring, -(thick - 0.1));
  const aO = Math.abs(signedArea(out)), aI = Math.abs(signedArea(inn));
  if (aI < 2 || aI > aO || aI < aO * 0.35) return null;
  const n = out.length;
  const ccw = signedArea(ring) > 0;
  const soup = new Soup();
  const top = shade(color, 1.08);
  const ins = shade(color, 0.85);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    // cara exterior
    soup.quad([out[i][0], 0, out[i][1]], [out[j][0], 0, out[j][1]], [out[j][0], h, out[j][1]], [out[i][0], h, out[i][1]], color, ccw);
    // cara interior (mira hacia adentro)
    soup.quad([inn[j][0], 0, inn[j][1]], [inn[i][0], 0, inn[i][1]], [inn[i][0], h, inn[i][1]], [inn[j][0], h, inn[j][1]], ins, ccw);
    // coronación
    soup.quad([out[i][0], h, out[i][1]], [out[j][0], h, out[j][1]], [inn[j][0], h, inn[j][1]], [inn[i][0], h, inn[i][1]], top, ccw);
  }
  return soup.geometry();
}

/** Chimenea de ladrillo con remate: caja + tapa. Base en (x, y0, z). */
export function chimneyGeometry(x: number, y0: number, z: number, h: number, color: RGB): THREE.BufferGeometry {
  const body = new THREE.BoxGeometry(0.7, h, 0.5);
  body.translate(x, y0 + h / 2, z);
  const cap = new THREE.BoxGeometry(0.86, 0.12, 0.66);
  cap.translate(x, y0 + h + 0.06, z);
  const pot = new THREE.CylinderGeometry(0.16, 0.18, 0.4, 8);
  pot.translate(x, y0 + h + 0.32, z);
  const parts: THREE.BufferGeometry[] = [];
  const paint = (g: THREE.BufferGeometry, c: RGB) => {
    const ng = g.index ? g.toNonIndexed() : g;
    ng.deleteAttribute("uv");
    const count = ng.getAttribute("position").count;
    const col = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) { col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2]; }
    ng.setAttribute("color", new THREE.BufferAttribute(col, 3));
    parts.push(ng);
  };
  paint(body, color);
  paint(cap, shade(color, 1.25));
  paint(pot, [0.55, 0.28, 0.2]);
  // fusión simple sin depender de utilidades (todas no indexadas con los mismos atributos)
  let total = 0;
  for (const p of parts) total += p.getAttribute("position").count;
  const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3), col = new Float32Array(total * 3);
  let o = 0;
  for (const p of parts) {
    pos.set(p.getAttribute("position").array as Float32Array, o * 3);
    nor.set(p.getAttribute("normal").array as Float32Array, o * 3);
    col.set(p.getAttribute("color").array as Float32Array, o * 3);
    o += p.getAttribute("position").count;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
  geo.setIndex(Array.from({ length: total }, (_, i) => i));
  return geo;
}
