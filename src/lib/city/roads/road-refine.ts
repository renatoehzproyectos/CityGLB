/**
 * Corrige el ANCHO y el DESPLAZAMIENTO de cada vía con una máscara de calzada (salida de RoadNet).
 *
 * Principios (el modelo puede equivocarse; los datos reales mandan):
 *  · Solo vías de calzada, sin túnel ni puente (la imagen no muestra la calzada de un túnel).
 *  · Nunca pisa un ancho real (`realWidth`, Overture width_rules): en esas vías solo se corrige la posición.
 *  · Se mide en perfiles perpendiculares cada ~4 m, lejos de los cruces (el asfalto se ensancha ahí).
 *  · Un perfil es válido si existe una franja de calzada acotada y de tamaño plausible; los demás se descartan.
 *  · Solo se aplica si hay suficientes perfiles válidos y coherentes entre sí (mediana + dispersión).
 *  · El desplazamiento se desvanece hacia los extremos de la vía: los cruces no se abren.
 * Es una función pura sobre `RoadMask`: se prueba con máscaras sintéticas (npm run check:scenes).
 */
import { isCarriageway } from "./road-spec";
import type { RoadFeature } from "../core/types";

/** Probabilidad de calzada 0..1 en (x, z) metros locales; NaN = sin datos (fuera de lo analizado). */
export type RoadMask = { sample(x: number, z: number): number };

export type RefineOptions = {
  /** Umbral de probabilidad (viene del .json del modelo). */
  threshold?: number;
  /** Máximo desplazamiento lateral permitido (m). */
  maxOffset?: number;
};

export type RefineStats = {
  roads: number;
  refined: number;
  widthChanged: number;
  shifted: number;
  /** Vías evaluadas sin suficientes perfiles válidos. */
  inconclusive: number;
  meanAbsOffset: number;
  meanWidthChange: number;
};

const STEP = 4; // separación entre perfiles (m)
const DS = 0.5; // resolución del perfil (m) = resolución de la máscara
const END_SKIP = 8; // no medir cerca de los extremos (cruces)
const MIN_LEN = 3 * END_SKIP;
const FADE = 15; // m hasta aplicar el desplazamiento completo desde un extremo
const MIN_WIDTH_CHANGE = 0.75; // por debajo es ruido de discretización de la máscara (±0,5 m)
const GAP_CLOSE = 2; // muestras (1 m): cierra huecos por líneas pintadas, sombras o coches

export const isRefinable = (r: RoadFeature) =>
  isCarriageway(r.cls) && !r.tunnel && !r.bridge && r.pts.length >= 2 && !["track"].includes(r.cls);

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mad = (a: number[], m: number) => median(a.map((v) => Math.abs(v - m)));

type Probe = { w: number; o: number };

/** Franja de calzada del perfil que mejor corresponde a la vía: {ancho, desplazamiento del centro} o null. */
function measureProfile(mask: RoadMask, x: number, z: number, nx: number, nz: number, nominal: number, thr: number): Probe | null {
  const reach = nominal / 2 + 6;
  const n = Math.floor((2 * reach) / DS) + 1;
  const on: boolean[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const s = -reach + i * DS;
    const p = mask.sample(x + nx * s, z + nz * s);
    if (!Number.isFinite(p)) return null; // fuera de lo analizado
    on[i] = p >= thr;
  }
  // cierra huecos cortos (línea central, sombra, coche)
  for (let i = 1; i < n - 1; i++) {
    if (on[i]) continue;
    let l = -1, r = -1;
    for (let k = 1; k <= GAP_CLOSE; k++) { if (l < 0 && on[i - k]) l = k; if (r < 0 && i + k < n && on[i + k]) r = k; }
    if (l > 0 && r > 0 && l + r <= GAP_CLOSE + 1) on[i] = true;
  }
  // franjas contiguas; se elige la de mayor solape con la banda esperada (±nominal/2 + 2 m)
  const band = nominal / 2 + 2;
  let best: { a: number; b: number; score: number } | null = null;
  for (let i = 0; i < n; ) {
    if (!on[i]) { i++; continue; }
    let j = i;
    while (j + 1 < n && on[j + 1]) j++;
    const s0 = -reach + i * DS, s1 = -reach + j * DS;
    const overlap = Math.min(s1, band) - Math.max(s0, -band);
    const score = overlap - Math.abs((s0 + s1) / 2) * 0.1;
    if (overlap > 0 && (!best || score > best.score)) best = { a: i, b: j, score };
    i = j + 1;
  }
  if (!best) return null;
  if (best.a === 0 || best.b === n - 1) return null; // toca el borde del perfil: asfalto contiguo (plaza, aparcamiento…)
  const s0 = -reach + best.a * DS, s1 = -reach + best.b * DS;
  const w = s1 - s0 + DS;
  if (w < nominal * 0.45 || w > nominal * 2.2) return null; // no es plausible como esta calzada
  return { w, o: (s0 + s1) / 2 };
}

export function refineRoads(roads: RoadFeature[], mask: RoadMask, opts: RefineOptions = {}): RefineStats {
  const thr = opts.threshold ?? 0.5;
  const maxOff = opts.maxOffset ?? 4;
  const st: RefineStats = { roads: 0, refined: 0, widthChanged: 0, shifted: 0, inconclusive: 0, meanAbsOffset: 0, meanWidthChange: 0 };
  let sumOff = 0, sumDw = 0;

  for (const r of roads) {
    if (!isRefinable(r)) continue;
    st.roads++;
    const pts = r.pts;
    // longitudes acumuladas
    const L = [0];
    for (let i = 1; i < pts.length; i++) L.push(L[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const total = L[L.length - 1];
    if (total < MIN_LEN) { st.inconclusive++; continue; }

    const probes: Probe[] = [];
    let tried = 0, seg = 1;
    for (let d = END_SKIP; d <= total - END_SKIP; d += STEP) {
      while (seg < L.length - 1 && L[seg] < d) seg++;
      const len = L[seg] - L[seg - 1] || 1;
      const t = (d - L[seg - 1]) / len;
      const [ax, az] = pts[seg - 1], [bx, bz] = pts[seg];
      const x = ax + (bx - ax) * t, z = az + (bz - az) * t;
      const tx = (bx - ax) / len, tz = (bz - az) / len;
      tried++;
      const m = measureProfile(mask, x, z, -tz, tx, r.width, thr);
      if (m) probes.push(m);
    }
    const validFrac = tried ? probes.length / tried : 0;
    if (probes.length < 4 || validFrac < 0.5) { st.inconclusive++; continue; }

    const ws = probes.map((p) => p.w), os = probes.map((p) => p.o);
    const mw = median(ws), mo = median(os);
    const wSpread = mad(ws, mw), oSpread = mad(os, mo);
    let touched = false;

    // ancho: nunca sobre un dato real; hay que ver una franja coherente
    if (!r.realWidth && wSpread <= Math.max(0.6, mw * 0.2)) {
      const target = Math.min(r.width * 1.8, Math.max(r.width * 0.6, mw));
      const conf = Math.min(1, validFrac / 0.6);
      const next = Math.round((r.width + (target - r.width) * conf) * 10) / 10;
      if (Math.abs(next - r.width) >= MIN_WIDTH_CHANGE) {
        sumDw += Math.abs(next - r.width);
        r.width = next;
        st.widthChanged++;
        touched = true;
      }
    }

    // posición: desplazamiento lateral consistente de todo el tramo, con desvanecimiento en los extremos
    if (oSpread <= 1.0 && Math.abs(mo) >= 0.6) {
      const off = Math.max(-maxOff, Math.min(maxOff, mo));
      const moved = pts.map((p, i) => {
        const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
        const dx = b[0] - a[0], dz = b[1] - a[1];
        const l = Math.hypot(dx, dz) || 1;
        const w = Math.min(1, Math.min(L[i], total - L[i]) / FADE);
        return [p[0] + (-dz / l) * off * w, p[1] + (dx / l) * off * w] as [number, number];
      });
      for (let i = 0; i < pts.length; i++) pts[i] = moved[i];
      sumOff += Math.abs(off);
      st.shifted++;
      touched = true;
    }
    if (touched) { r.ai = true; st.refined++; }
  }
  st.meanAbsOffset = st.shifted ? sumOff / st.shifted : 0;
  st.meanWidthChange = st.widthChanged ? sumDw / st.widthChanged : 0;
  return st;
}

/** Máscara densa sobre una malla (para pruebas y para modelos que devuelvan un raster completo). */
export function gridMask(minX: number, minZ: number, mpp: number, w: number, h: number, data: ArrayLike<number>, scale = 1): RoadMask {
  return {
    sample(x, z) {
      const i = Math.floor((x - minX) / mpp), j = Math.floor((z - minZ) / mpp);
      if (i < 0 || j < 0 || i >= w || j >= h) return NaN;
      return data[j * w + i] * scale;
    },
  };
}
