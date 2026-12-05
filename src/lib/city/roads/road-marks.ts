/**
 * Marcas viales como geometría: líneas continuas/discontinuas/dobles a lo largo de la polilínea, siguiendo curvas.
 * Funciona sobre cualquier recorrido con alturas (calzadas niveladas, tableros de puente, suelo de túnel).
 */
import { getRegion } from "../core/region";
import type { RoadSpec, RGB } from "./road-spec";

export type V3 = [number, number, number];
export type QuadSink = (a: V3, b: V3, c: V3, d: V3, color: RGB) => void;

export const WHITE: RGB = [0.92, 0.92, 0.9];
export const YELLOW: RGB = [0.95, 0.74, 0.12];

type Frame = { x: number; z: number; y: number; nx: number; nz: number; s: number };

/** Normales con empalme en inglete (miter): las curvas no se pellizcan ni se abren en las esquinas. */
export function frames(P: [number, number][], y: (i: number) => number): Frame[] {
  const n = P.length;
  const out: Frame[] = [];
  let s = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) s += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
    const a = P[Math.max(0, i - 1)], c = P[i], b = P[Math.min(n - 1, i + 1)];
    const segN = (p: [number, number], q: [number, number]): [number, number] => {
      const dx = q[0] - p[0], dz = q[1] - p[1], l = Math.hypot(dx, dz);
      return l < 1e-9 ? [0, 0] : [-dz / l, dx / l];
    };
    const n1 = segN(a, c), n2 = segN(c, b);
    let nx = n1[0] + n2[0], nz = n1[1] + n2[1];
    let l = Math.hypot(nx, nz);
    if (l < 1e-6) { nx = n1[0] || n2[0]; nz = n1[1] || n2[1]; l = Math.hypot(nx, nz) || 1; }
    nx /= l; nz /= l;
    out.push({ x: c[0], z: c[1], y: y(i), nx, nz, s });
  }
  return out;
}

/** Factor de inglete para un desfase lateral: 1/cos(medio ángulo), acotado. */
export function miterScale(P: [number, number][], i: number): number {
  const n = P.length;
  if (i === 0 || i === n - 1) return 1;
  const a = P[i - 1], c = P[i], b = P[i + 1];
  const d1x = c[0] - a[0], d1z = c[1] - a[1], d2x = b[0] - c[0], d2z = b[1] - c[1];
  const l1 = Math.hypot(d1x, d1z), l2 = Math.hypot(d2x, d2z);
  if (l1 < 1e-9 || l2 < 1e-9) return 1;
  const cos = (d1x * d2x + d1z * d2z) / (l1 * l2); // ángulo entre tramos
  const half = Math.sqrt(Math.max(0.0001, (1 + cos) / 2)); // cos(medio giro)
  return Math.min(1.7, 1 / Math.max(0.55, half));
}

/**
 * Una línea paralela al eje.
 * @param off desfase lateral del CENTRO de la línea (m, + hacia la normal)
 * @param w ancho de la línea (m)
 * @param dash [trazo, hueco] en m, o null para continua
 */
function line(F: Frame[], P: [number, number][], off: number, w: number, dash: [number, number] | null, lift: number, color: RGB, quad: QuadSink, lo = 0, hi = Infinity): void {
  const at = (i: number, t: number, j: number, o: number): V3 => {
    // punto interpolado entre F[i] y F[j] (t 0..1) con desfase lateral o
    const A = F[i], B = F[j];
    const x = A.x + (B.x - A.x) * t, z = A.z + (B.z - A.z) * t, y = A.y + (B.y - A.y) * t;
    let nx = A.nx + (B.nx - A.nx) * t, nz = A.nz + (B.nz - A.nz) * t;
    const l = Math.hypot(nx, nz) || 1; nx /= l; nz /= l;
    const m = 1 + (miterScale(P, i) * (1 - t) + miterScale(P, j) * t - 1);
    return [x + nx * o * m, y + lift, z + nz * o * m];
  };
  const emit = (i: number, t0: number, t1: number) => {
    const j = i + 1;
    if (t1 - t0 < 1e-4) return;
    quad(at(i, t0, j, off - w / 2), at(i, t0, j, off + w / 2), at(i, t1, j, off + w / 2), at(i, t1, j, off - w / 2), color);
  };
  for (let i = 0; i < F.length - 1; i++) {
    const s0 = F[i].s, s1 = F[i + 1].s, L = s1 - s0;
    if (L < 1e-6) continue;
    if (!dash) { const a = Math.max(s0, lo), b = Math.min(s1, hi); if (b > a) emit(i, (a - s0) / L, (b - s0) / L); continue; }
    const period = dash[0] + dash[1];
    for (let k = Math.floor(s0 / period); k * period < s1; k++) {
      const a = Math.max(s0, k * period, lo), b = Math.min(s1, k * period + dash[0], hi);
      if (b > a) emit(i, (a - s0) / L, (b - s0) / L);
    }
  }
}

export type MarkOpts = {
  /** semiancho de la calzada */
  half: number;
  /** altura sobre la superficie (m) */
  lift: number;
  /** metros sin pintar al inicio / final (cruces: las marcas no atraviesan la intersección) */
  trimStart?: number;
  trimEnd?: number;
};

/** Pinta eje, divisiones de carril y bordes según la especificación de la vía. */
export function paintRoad(P: [number, number][], y: (i: number) => number, spec: RoadSpec, opts: MarkOpts, quad: QuadSink): void {
  if (!spec.marked || P.length < 2) return;
  const F = frames(P, y);
  const { half, lift } = opts;
  const lo = opts.trimStart ?? 0, hi = F[F.length - 1].s - (opts.trimEnd ?? 0);
  if (hi - lo < 2) return;
  const ln = (off: number, w: number, dash: [number, number] | null, color: RGB) => line(F, P, off, w, dash, lift, color, quad, lo, hi);
  const lw = spec.laneW, totalW = spec.lanes * lw;
  const edgeW = spec.rank >= 5 ? 0.2 : 0.14;

  if (spec.edgeLines) {
    const e = Math.min(totalW / 2, half - 0.28);
    for (const sd of [-1, 1]) ln(sd * e, edgeW, null, WHITE);
  }
  if (spec.laneLines) {
    if (spec.oneway) {
      for (let k = 1; k < spec.lanes; k++) ln((k - spec.lanes / 2) * lw, 0.12, [3, 9], WHITE);
    } else {
      const perDir = Math.floor(spec.lanes / 2);
      for (let k = 1; k < perDir; k++) for (const sd of [-1, 1]) ln(sd * k * lw, 0.12, [3, 9], WHITE);
    }
  }
  if (!spec.oneway) {
    const region = getRegion();
    const cc = region.centerColor;
    if (spec.center === "double" && !region.singleCenter) { ln(-0.13, 0.1, null, cc); ln(0.13, 0.1, null, cc); }
    else if (spec.center === "double" || spec.center === "solid") ln(0, 0.12, null, cc);
    else if (spec.center === "dashed") ln(0, 0.12, region.singleCenter ? [3, 10] : [3, 6], cc);
  }
}

/** Cebra (paso peatonal): barras paralelas al tráfico, espaciadas a lo largo de la línea de cruce. */
export function zebra(a: [number, number], b: [number, number], yAt: (x: number, z: number) => number | null, width: number, lift: number, quad: QuadSink): void {
  const dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz);
  if (L < 1.5) return;
  const ux = dx / L, uz = dz / L; // dirección del cruce
  const BAR = 0.5, GAP = 0.5, bars = Math.floor((L + GAP) / (BAR + GAP));
  const start = (L - (bars * (BAR + GAP) - GAP)) / 2;
  const hw = width / 2; // las barras se extienden a lo largo del tráfico (perpendicular al cruce)
  for (let k = 0; k < bars; k++) {
    const t0 = start + k * (BAR + GAP), t1 = t0 + BAR;
    const p = (t: number, s: number): V3 | null => {
      const x = a[0] + ux * t + -uz * s, z = a[1] + uz * t + ux * s;
      const y = yAt(x, z);
      return y === null ? null : [x, y + lift, z];
    };
    const q = [p(t0, -hw), p(t0, hw), p(t1, hw), p(t1, -hw)];
    if (q.some((v) => !v)) continue; // fuera de la calzada
    quad(q[0]!, q[1]!, q[2]!, q[3]!, WHITE);
  }
}
