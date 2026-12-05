/**
 * Análisis clásico (sin IA) de una foto de fachada de Street View: color, material, altura de planta,
 * separación de ventanas y, si se ve el cielo sobre el edificio, la altura real. Funciones puras sobre RGBA.
 */
import type { FacadeMaterial } from "../core/facade-material";

export type FacadeShot = { data: Uint8ClampedArray; w: number; h: number; dist: number };
export type FacadeInfo = {
  color: [number, number, number] | null;
  material?: FacadeMaterial;
  floorH?: number;
  winSpacing?: number;
  /** Altura estimada del edificio (m), solo si se ve su cornisa contra el cielo. */
  height?: number;
};

export const HFOV = 70, PITCH = 15, CAM_H = 2.6;

const lum = (r: number, g: number, b: number) => (r + g + b) / 765;
const isSky = (r: number, g: number, b: number) => {
  const l = lum(r, g, b);
  return (b > r + 8 && b >= g && l > 0.45) || (l > 0.82 && Math.max(r, g, b) - Math.min(r, g, b) < 24);
};
const isVeg = (r: number, g: number, b: number) => (2 * g - r - b) / (r + g + b + 1) > 0.07;

function median(a: number[]): number {
  a.sort((p, q) => p - q);
  return a[a.length >> 1];
}

function rgb2hsv(r: number, g: number, b: number): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d > 0) h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, mx ? d / mx : 0, mx];
}

/** Primer pico de la autocorrelación (lag en px) de un perfil, con su fuerza relativa. */
function period(prof: Float32Array, minLag: number, maxLag: number): { lag: number; strength: number } | null {
  const n = prof.length;
  if (n < minLag * 2.5) return null;
  let mean = 0;
  for (const v of prof) mean += v;
  mean /= n;
  const p = Float32Array.from(prof, (v) => v - mean);
  const ac = (k: number) => {
    let s = 0;
    for (let i = 0; i + k < n; i++) s += p[i] * p[i + k];
    return s / (n - k);
  };
  const a0 = ac(0);
  if (a0 < 1e-6) return null;
  maxLag = Math.min(maxLag, Math.floor(n / 2));
  let prev = ac(minLag - 1), cur = ac(minLag);
  for (let k = minLag; k < maxLag; k++) {
    const next = ac(k + 1);
    if (cur > prev && cur >= next && cur / a0 > 0.22) return { lag: k, strength: cur / a0 };
    prev = cur; cur = next;
  }
  return null;
}

function classify(color: [number, number, number], wwr: number, texVar: number): FacadeMaterial | undefined {
  const [h, s, v] = rgb2hsv(color[0] * 255, color[1] * 255, color[2] * 255);
  if (wwr > 0.5 && s < 0.3) return "glass";
  if (s >= 0.28 && (h <= 22 || h >= 345) && v > 0.25 && v < 0.75) return "brick";
  if (s >= 0.33 && h > 22 && h <= 45 && v < 0.55) return "wood";
  if (v > 0.62 && s < 0.22) return "stucco";
  if (s < 0.1 && texVar < 0.05 && v > 0.45) return "metal";
  if (s < 0.14 && v >= 0.25 && v <= 0.7) return "concrete";
  if (h > 25 && h < 65 && s >= 0.1 && s < 0.3 && v > 0.4) return "stone";
  return undefined;
}

export function analyzeFacade(shot: FacadeShot): FacadeInfo {
  const { data, w, h, dist } = shot;
  const out: FacadeInfo = { color: null };
  const mpp = (2 * dist * Math.tan((HFOV / 2) * Math.PI / 180)) / w; // m/píxel a la distancia de la fachada

  // ---- color: banda central, sin cielo, vegetación, sombra ni brillo
  const x0 = Math.floor(w * 0.3), x1 = Math.ceil(w * 0.7), y0 = Math.floor(h * 0.3), y1 = Math.ceil(h * 0.68);
  const R: number[] = [], G: number[] = [], B: number[] = [];
  let tot = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    tot++;
    const i = (y * w + x) * 4, r = data[i], g = data[i + 1], b = data[i + 2], l = lum(r, g, b);
    if (l < 0.1 || l > 0.93 || isSky(r, g, b) || isVeg(r, g, b)) continue;
    R.push(r); G.push(g); B.push(b);
  }
  if (tot && R.length / tot >= 0.3 && R.length >= 40) {
    out.color = [median(R) / 255, median(G) / 255, median(B) / 255];
  }

  // ---- ventanas: máscara de píxeles más oscuros que su entorno (vidrio/huecos)
  const bx0 = Math.floor(w * 0.2), bx1 = Math.ceil(w * 0.8), by0 = Math.floor(h * 0.12), by1 = Math.floor(h * 0.88);
  const bw = bx1 - bx0, bh = by1 - by0;
  const L = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) L[i] = lum(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
  // media local por imagen integral (ventana 15×15)
  const W1 = w + 1, I = new Float64Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) { row += L[y * w + x]; I[(y + 1) * W1 + x + 1] = I[y * W1 + x + 1] + row; }
  }
  const rowP = new Float32Array(bh), colP = new Float32Array(bw);
  let dark = 0, cnt = 0, texS = 0;
  const K = 7;
  for (let y = by0; y < by1; y++) for (let x = bx0; x < bx1; x++) {
    const xa = Math.max(0, x - K), xb = Math.min(w, x + K + 1), ya = Math.max(0, y - K), yb = Math.min(h, y + K + 1);
    const m = (I[yb * W1 + xb] - I[ya * W1 + xb] - I[yb * W1 + xa] + I[ya * W1 + xa]) / ((xb - xa) * (yb - ya));
    const d = L[y * w + x] < m * 0.82 && m - L[y * w + x] > 0.04 ? 1 : 0;
    rowP[y - by0] += d / bw; colP[x - bx0] += d / bh;
    dark += d; cnt++;
    texS += Math.abs(L[y * w + x] - m);
  }
  const wwr = cnt ? dark / cnt : 0;
  const texVar = cnt ? texS / cnt : 0;
  const rowPer = period(rowP, Math.max(4, Math.round(2.4 / mpp)), Math.round(5.2 / mpp));
  const colPer = period(colP, Math.max(4, Math.round(1.3 / mpp)), Math.round(9 / mpp));
  if (rowPer) { const f = rowPer.lag * mpp; if (f >= 2.4 && f <= 5.2) out.floorH = Math.round(f * 20) / 20; }
  if (colPer) { const s = colPer.lag * mpp; if (s >= 1.3 && s <= 9) out.winSpacing = Math.round(s * 20) / 20; }

  if (out.color) out.material = classify(out.color, wwr, texVar);

  // ---- cornisa contra el cielo (centro de la imagen): altura real si se ve
  const cx0 = Math.floor(w * 0.35), cx1 = Math.ceil(w * 0.65);
  const skyFrac = (y: number) => {
    let s = 0, v = 0;
    for (let x = cx0; x < cx1; x++) {
      const i = (y * w + x) * 4;
      if (isSky(data[i], data[i + 1], data[i + 2])) s++; else if (isVeg(data[i], data[i + 1], data[i + 2])) v++;
    }
    const n = cx1 - cx0;
    return { sky: s / n, veg: v / n };
  };
  let y = 0;
  while (y < h && skyFrac(y).sky >= 0.7) y++;
  if (y >= h * 0.08 && y < h * 0.8) {
    let solid = true, vegSum = 0;
    for (let k = y; k < Math.min(h, y + Math.round(h * 0.1)); k++) { const f = skyFrac(k); if (f.sky > 0.35) solid = false; vegSum += f.veg; }
    if (solid && vegSum / Math.round(h * 0.1) < 0.3) {
      const vfov = 2 * Math.atan(Math.tan((HFOV / 2) * Math.PI / 180) * (h / w));
      const ang = (PITCH * Math.PI) / 180 + (0.5 - y / h) * vfov;
      const hgt = CAM_H + dist * Math.tan(ang);
      if (hgt >= 4 && hgt <= 90) out.height = Math.round(hgt * 2) / 2;
    }
  }
  return out;
}
