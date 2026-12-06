/**
 * Fachadas reales desde Google Street View (Static API, clave GOOGLESV_KEY en el servidor), sin IA:
 * hasta 3 fachadas por edificio → color por fachada, material, altura de planta, separación de ventanas
 * y altura real cuando se ve la cornisa. No se guarda ninguna imagen: se lee y se descarta.
 */
import { unproject, ringArea } from "../core/geo";
import type { BuildingFeature, CityData } from "../core/types";
import type { FacadeMaterial } from "../core/facade-material";
import { analyzeFacade, type FacadeInfo } from "./facade-analysis";
import { fetchFacadeShotsFn } from "./streetview";

export type StreetViewResult = {
  applied: number;
  photos: number;
  materials: number;
  heights: number;
  attempted: number;
  notConfigured?: boolean;
  warning?: string;
};

const MAX_PHOTOS = 6000; // freno de seguridad (≈42 USD); sube/baja a gusto
const FACES_PER_BUILDING = 3;
const MIN_EDGE = 6;
const BATCH = 10;
const CONCURRENCY = 14; // lotes simultáneos (antes 4: ~165 s; el servidor ya paraleliza cada lote)
const OFFSET_M = 18; // la cámara se busca a esta distancia frente a la fachada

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

type Edge = { p: [number, number]; q: [number, number]; len: number; cam: [number, number]; mid: [number, number] };

/** Las fachadas más largas de una huella, con el punto de cámara frente a cada una (normal exterior). */
function facadeEdges(ring: [number, number][], max: number): Edge[] {
  let sa = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) sa += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  const sgn = sa >= 0 ? 1 : -1;
  const edges: Edge[] = [];
  for (let i = 0; i < ring.length - 1; i++) {
    const p = ring[i], q = ring[i + 1];
    const ex = q[0] - p[0], ez = q[1] - p[1], len = Math.hypot(ex, ez);
    if (len < MIN_EDGE) continue;
    const nx = (ez / len) * sgn, nz = (-ex / len) * sgn;
    const mid: [number, number] = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    edges.push({ p, q, len, mid, cam: [mid[0] + nx * OFFSET_M, mid[1] + nz * OFFSET_M] });
  }
  return edges.sort((a, b) => b.len - a.len).slice(0, max);
}

const med = (a: number[]) => (a.sort((x, y) => x - y), a[a.length >> 1]);

export async function enrichFacadesWithStreetView(
  data: CityData,
  onProgress?: (done: number, total: number) => void,
): Promise<StreetViewResult> {
  const { lon: oLon, lat: oLat } = data.origin;
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  const cand = data.buildings
    .map((b, i) => ({ b, i, a: ringArea(b.ring) }))
    .filter((x) => x.a >= 25)
    .sort((p, q) => q.a - p.a);

  const edgesOf = new Map<number, Edge[]>();
  const reqs: { id: number; lat: number; lon: number; tlat: number; tlon: number }[] = [];
  outer: for (const { b, i } of cand) {
    const es = facadeEdges(b.ring, FACES_PER_BUILDING);
    edgesOf.set(i, es);
    for (let k = 0; k < es.length; k++) {
      if (reqs.length >= MAX_PHOTOS) break outer;
      const [lon, lat] = unproject(es[k].cam[0], es[k].cam[1], oLon, oLat);
      const [tlon, tlat] = unproject(es[k].mid[0], es[k].mid[1], oLon, oLat);
      reqs.push({ id: i * 8 + k, lat: r6(lat), lon: r6(lon), tlat: r6(tlat), tlon: r6(tlon) });
    }
  }

  const infos = new Map<number, { e: Edge; info: FacadeInfo }[]>();
  const res: StreetViewResult = { applied: 0, photos: 0, materials: 0, heights: 0, attempted: reqs.length };
  const batches: (typeof reqs)[] = [];
  for (let i = 0; i < reqs.length; i += BATCH) batches.push(reqs.slice(i, i + BATCH));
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
          if (!img) continue;
          const b = Math.floor(s.id / 8), k = s.id % 8;
          const e = edgesOf.get(b)?.[k];
          if (!e) continue;
          res.photos++;
          const info = analyzeFacade({ ...img, dist: s.dist });
          (infos.get(b) ?? infos.set(b, []).get(b)!).push({ e, info });
        }
      } catch (e) {
        res.warning ??= e instanceof Error ? e.message : String(e);
      }
      onProgress?.(++done, batches.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));

  for (const [bi, list] of infos) {
    const b: BuildingFeature = data.buildings[bi];
    const withColor = list.filter((x) => x.info.color);
    if (withColor.length) {
      const tone = (c: [number, number, number]): [number, number, number] => [Math.min(1, c[0] * 1.06), Math.min(1, c[1] * 1.06), Math.min(1, c[2] * 1.06)];
      b.faces = withColor.map((x) => ({ p: x.e.p, q: x.e.q, color: tone(x.info.color!) }));
      // color del edificio = media ponderada por longitud de fachada (lo que no se fotografió)
      let sw = 0; const acc: [number, number, number] = [0, 0, 0];
      for (const f of withColor) { const wgt = f.e.len; sw += wgt; for (let c = 0; c < 3; c++) acc[c] += f.info.color![c] * wgt; }
      b.facade = tone([acc[0] / sw, acc[1] / sw, acc[2] / sw]);
      res.applied++;
    }
    // material: el más votado (ponderado por longitud)
    const votes = new Map<FacadeMaterial, number>();
    for (const x of list) if (x.info.material) votes.set(x.info.material, (votes.get(x.info.material) ?? 0) + x.e.len);
    const top = [...votes.entries()].sort((p, q) => q[1] - p[1])[0];
    if (top) { b.material = top[0]; res.materials++; }
    const fh = list.map((x) => x.info.floorH).filter((v): v is number => !!v);
    const ws = list.map((x) => x.info.winSpacing).filter((v): v is number => !!v);
    if (fh.length) b.floorH = med(fh);
    if (ws.length) b.winSpacing = med(ws);
    // altura real: solo si no era un dato y la cornisa se vio en al menos una foto
    const hs = list.map((x) => x.info.height).filter((v): v is number => !!v);
    if (hs.length && !b.heightKnown) { b.height = med(hs); b.heightKnown = true; res.heights++; }
  }
  return res;
}
