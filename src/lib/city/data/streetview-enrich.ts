/**
 * Color real de fachadas desde Google Street View (Static API, clave GOOGLESV_KEY en el servidor).
 * Solo completa edificios sin color de fachada conocido. No se guarda ninguna imagen: se lee el color y se descarta.
 */
import { unproject, ringArea } from "../core/geo";
import type { CityData } from "../core/types";
import { fetchFacadeShotsFn } from "./streetview";

export type StreetViewResult = { applied: number; attempted: number; notConfigured?: boolean; warning?: string };

const MAX_BUILDINGS = 300; // tope de coste (~2 USD por pasada)
const BATCH = 12;
const CONCURRENCY = 3;
const OFFSET_M = 18; // la cámara se busca a esta distancia frente a la fachada

/** Mediana de color descartando cielo, vegetación, sombras y brillos (null si casi nada es fachada). */
function colorFromCrop(rgba: Uint8ClampedArray, w: number, h: number, x0: number, y0: number, x1: number, y1: number): [number, number, number] | null {
  const R: number[] = [], G: number[] = [], B: number[] = [];
  let total = 0;
  for (let y = Math.floor(y0); y < Math.ceil(y1); y++) {
    for (let x = Math.floor(x0); x < Math.ceil(x1); x++) {
      total++;
      const i = (y * w + x) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const s = r + g + b, lum = s / 765;
      if (lum < 0.1 || lum > 0.93) continue;
      if (b > r + 14 && b > g && lum > 0.55) continue;
      if ((2 * g - r - b) / s > 0.07) continue;
      R.push(r); G.push(g); B.push(b);
    }
  }
  if (!total || R.length / total < 0.3 || R.length < 12) return null;
  const med = (a: number[]) => (a.sort((p, q) => p - q), a[a.length >> 1] / 255);
  return [med(R), med(G), med(B)];
}

async function decode(b64: string): Promise<{ data: Uint8ClampedArray; w: number; h: number } | null> {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
    const c = document.createElement("canvas");
    c.width = bmp.width; c.height = bmp.height;
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0);
    bmp.close?.();
    return { data: ctx.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height };
  } catch {
    return null;
  }
}

/** Punto frente a la fachada más larga (normal exterior) y el centro de esa fachada, en metros locales. */
function facadeTarget(ring: [number, number][]): { cam: [number, number]; mid: [number, number] } | null {
  let sa = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) sa += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  const sgn = sa >= 0 ? 1 : -1;
  let best: { len: number; cam: [number, number]; mid: [number, number] } | null = null;
  for (let i = 0; i < ring.length - 1; i++) {
    const p = ring[i], q = ring[i + 1];
    const ex = q[0] - p[0], ez = q[1] - p[1], len = Math.hypot(ex, ez);
    if (len < 6 || (best && len <= best.len)) continue;
    const nx = (ez / len) * sgn, nz = (-ex / len) * sgn;
    const mid: [number, number] = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    best = { len, mid, cam: [mid[0] + nx * OFFSET_M, mid[1] + nz * OFFSET_M] };
  }
  return best;
}

export async function enrichFacadesWithStreetView(
  data: CityData,
  onProgress?: (done: number, total: number) => void,
): Promise<StreetViewResult> {
  const { lon: oLon, lat: oLat } = data.origin;
  const cand = data.buildings
    .map((b, i) => ({ b, i, a: ringArea(b.ring) }))
    .filter((x) => !x.b.facade && x.a >= 40)
    .sort((p, q) => q.a - p.a)
    .slice(0, MAX_BUILDINGS);

  const reqs = cand.flatMap(({ b, i }) => {
    const t = facadeTarget(b.ring);
    if (!t) return [];
    const [lon, lat] = unproject(t.cam[0], t.cam[1], oLon, oLat);
    const [tlon, tlat] = unproject(t.mid[0], t.mid[1], oLon, oLat);
    const r = (n: number) => Math.round(n * 1e6) / 1e6;
    return [{ id: i, lat: r(lat), lon: r(lon), tlat: r(tlat), tlon: r(tlon) }];
  });

  const batches: (typeof reqs)[] = [];
  for (let i = 0; i < reqs.length; i += BATCH) batches.push(reqs.slice(i, i + BATCH));
  const res: StreetViewResult = { applied: 0, attempted: reqs.length };
  let next = 0, done = 0, stop = false;
  const worker = async () => {
    while (!stop) {
      const bi = next++;
      if (bi >= batches.length) return;
      try {
        const r = await fetchFacadeShotsFn({ data: { reqs: batches[bi] } });
        if (!r.ok) {
          if (r.reason === "not_configured") res.notConfigured = true;
          res.warning ??= r.message;
          stop = true;
          return;
        }
        if (r.denied) { res.warning ??= r.denied; stop = true; return; }
        for (const s of r.shots) {
          const img = await decode(s.data);
          const b = data.buildings[s.id];
          if (!img || b.facade) continue;
          // banda central de la foto: la cámara apunta al centro de la fachada
          const c = colorFromCrop(img.data, img.w, img.h, img.w * 0.32, img.h * 0.3, img.w * 0.68, img.h * 0.66);
          if (!c) continue;
          b.facade = [Math.min(1, c[0] * 1.06), Math.min(1, c[1] * 1.06), Math.min(1, c[2] * 1.06)];
          res.applied++;
        }
      } catch (e) {
        res.warning ??= e instanceof Error ? e.message : String(e);
      }
      onProgress?.(++done, batches.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
  return res;
}
