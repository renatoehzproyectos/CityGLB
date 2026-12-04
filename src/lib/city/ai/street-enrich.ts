/**
 * Color real de fachadas desde fotos de calle (Mapillary, CC BY-SA).
 * Solo completa edificios sin color de fachada conocido (b.facade).
 */
import { fetchStreetThumbsFn, listStreetImagesFn } from "../data/mapillary";
import type { BBox } from "../core/types";
import { project } from "../core/geo";
import { colorFromCrop } from "./street-color";
import { loadFacadeNet, predictFacadeMaterials, resizeCropRGB, writeTensor } from "./facade-net";
import { selectViews, type LocalImage } from "./street-select";
import type { BuildingFeature, CityData } from "../core/types";
import { ringArea } from "../core/geo";

export type StreetResult = {
  applied: number;
  /** Edificios cuyo material salió del modelo propio de fachadas. */
  materials?: number;
  candidates: number;
  notConfigured?: boolean;
  warning?: string;
};

const MAX_BUILDINGS = 600;
const BATCH = 30;
const CONCURRENCY = 3;

async function decode(b64: string): Promise<{ data: Uint8ClampedArray; w: number; h: number } | null> {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0);
    bmp.close?.();
    return { data: ctx.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height };
  } catch {
    return null;
  }
}

/** Lista de fotos de calle del bbox. Se puede lanzar antes de tener los edificios (solo depende del bbox). */
export function prefetchStreetList(bbox: BBox) {
  return listStreetImagesFn({ data: bbox }).catch(
    (e) => ({ ok: false as const, reason: "failed" as const, message: e instanceof Error ? e.message : String(e) }),
  );
}

/** Resultado acumulado de un pase de fotos de calle. */
type Acc = { applied: number; materials: number; notConfigured: boolean; warning?: string; attempted: number };

/**
 * Núcleo: dado un conjunto de edificios y las fotos del bbox, elige vistas, descarga las miniaturas
 * necesarias y escribe color/material de fachada en los edificios.
 */
async function processOrder(
  buildings: BuildingFeature[],
  images: LocalImage[],
  order: number[],
  net: Awaited<ReturnType<typeof loadFacadeNet>>,
  acc: Acc,
  onBatch?: () => void,
): Promise<void> {
  const picks = selectViews(buildings, images, order);
  if (!picks.length) return;

  // Una descarga por imagen (varias fachadas pueden salir de la misma foto)
  const ids = [...new Set(picks.map((p) => p.imageId))];
  const byImage = new Map<string, typeof picks>();
  for (const p of picks) (byImage.get(p.imageId) ?? byImage.set(p.imageId, []).get(p.imageId)!).push(p);

  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += BATCH) batches.push(ids.slice(i, i + BATCH));

  const S = net?.size ?? 112;
  let next = 0;
  const worker = async () => {
    while (!acc.notConfigured) {
      const bi = next++;
      if (bi >= batches.length) return;
      try {
        const res = await fetchStreetThumbsFn({ data: { ids: batches[bi] } });
        if (!res.ok) {
          if (res.reason === "not_configured") acc.notConfigured = true;
          acc.warning ??= res.message;
        } else {
          const pend: { bi: number; rgb: Uint8ClampedArray }[] = [];
          for (const t of res.thumbs) {
            const img = await decode(t.data);
            if (!img) continue;
            for (const p of byImage.get(t.id) ?? []) {
              const b = buildings[p.bi];
              if (b.facade) continue;
              const col = colorFromCrop(img.data, img.w, img.h, {
                x0: p.crop.u0 * img.w, x1: p.crop.u1 * img.w, y0: p.crop.v0 * img.h, y1: p.crop.v1 * img.h,
              });
              if (!col) continue;
              b.facade = [Math.min(1, col.color[0] * 1.06), Math.min(1, col.color[1] * 1.06), Math.min(1, col.color[2] * 1.06)];
              b.street = true;
              acc.applied++;
              if (net && !b.streetMaterial) {
                const box: [number, number, number, number] = [p.crop.u0 * img.w, p.crop.v0 * img.h, p.crop.u1 * img.w, p.crop.v1 * img.h];
                pend.push({ bi: p.bi, rgb: resizeCropRGB(img.data, img.w, img.h, box, S) });
              }
            }
          }
          if (net && pend.length) {
            try {
              const input = new Float32Array(pend.length * 3 * S * S);
              pend.forEach((q, n) => writeTensor(q.rgb, S, input, n));
              const preds = await predictFacadeMaterials(net, input, pend.length);
              preds.forEach((pr, n) => {
                const b = buildings[pend[n].bi];
                if (pr.p >= 0.5 && !b.streetMaterial) {
                  b.material = pr.cls;
                  b.streetMaterial = true;
                  acc.materials++;
                }
              });
            } catch (e) {
              console.warn("[street] modelo de fachadas falló", e);
            }
          }
        }
      } catch (e) {
        acc.warning ??= e instanceof Error ? e.message : String(e);
      }
      onBatch?.();
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
}

const candidateOrder = (buildings: BuildingFeature[], max: number, exclude?: Set<BuildingFeature>) =>
  buildings
    .map((b, i) => ({ i, b, a: ringArea(b.ring) }))
    .filter((x) => !x.b.facade && x.a >= 30 && !exclude?.has(x.b))
    .sort((p, q) => q.a - p.a)
    .slice(0, max)
    .map((x) => x.i);

export async function enrichFacadeColorsFromStreet(
  data: CityData,
  onProgress?: (done: number, total: number) => void,
  prefetched?: ReturnType<typeof prefetchStreetList>,
): Promise<StreetResult> {
  const list = await (prefetched ?? prefetchStreetList(data.bbox));
  if (!list.ok) {
    return { applied: 0, candidates: 0, notConfigured: list.reason === "not_configured", warning: list.message };
  }
  const { lon: oLon, lat: oLat } = data.origin;
  const images: LocalImage[] = list.images.map((im) => {
    const [x, z] = project(im.lon, im.lat, oLon, oLat);
    return { id: im.id, x, z, h: im.h, t: im.t };
  });
  const order = candidateOrder(data.buildings, MAX_BUILDINGS);
  const net = await loadFacadeNet();
  const acc: Acc = { applied: 0, materials: 0, notConfigured: false, attempted: order.length };
  await processOrder(data.buildings, images, order, net, acc, () => onProgress?.(1, 1));
  return { applied: acc.applied, materials: acc.materials, candidates: order.length, notConfigured: acc.notConfigured, warning: acc.warning };
}

/**
 * Fotos de calle por teselas: cada tesela se procesa en cuanto llega (solo depende de la lista de
 * fotos del bbox, que se pide al inicio). `finish` completa hasta el presupuesto con los mayores
 * edificios que no se intentaron.
 */
export function createTileStreetEnricher(prefetched: ReturnType<typeof prefetchStreetList>, budget = MAX_BUILDINGS) {
  const tried = new Set<BuildingFeature>();
  const acc: Acc = { applied: 0, materials: 0, notConfigured: false, attempted: 0 };
  let chain: Promise<void> = Promise.resolve();
  let reserved = 0;
  let images: LocalImage[] | null = null;
  let listFailed: { notConfigured: boolean; warning?: string } | null = null;
  let netP: ReturnType<typeof loadFacadeNet> | null = null;

  const ensureImages = async (origin: { lon: number; lat: number }) => {
    if (images || listFailed) return;
    const list = await prefetched;
    if (!list.ok) {
      listFailed = { notConfigured: list.reason === "not_configured", warning: list.message };
      return;
    }
    images = list.images.map((im) => {
      const [x, z] = project(im.lon, im.lat, origin.lon, origin.lat);
      return { id: im.id, x, z, h: im.h, t: im.t };
    });
  };

  const run = async (part: CityData, order: number[]) => {
    await ensureImages(part.origin);
    if (listFailed || !images || !order.length) return;
    netP ??= loadFacadeNet();
    const net = await netP;
    for (const i of order) tried.add(part.buildings[i]);
    acc.attempted += order.length;
    await processOrder(part.buildings, images, order, net, acc);
  };

  return {
    addTile(part: CityData, tilesTotal: number) {
      const cap = Math.min(budget - reserved, Math.ceil((budget / Math.max(1, tilesTotal)) * 1.4));
      if (cap <= 0) return;
      const order = candidateOrder(part.buildings, cap);
      reserved += order.length;
      chain = chain.then(() => run(part, order)).catch((e) => { acc.warning ??= e instanceof Error ? e.message : String(e); });
    },
    async finish(all: CityData): Promise<StreetResult> {
      await chain;
      if (!listFailed && acc.attempted < budget) {
        const order = candidateOrder(all.buildings, budget - acc.attempted, tried);
        try { await run(all, order); } catch (e) { acc.warning ??= e instanceof Error ? e.message : String(e); }
      }
      if (listFailed) return { applied: 0, candidates: 0, notConfigured: listFailed.notConfigured, warning: listFailed.warning };
      return { applied: acc.applied, materials: acc.materials, candidates: acc.attempted, notConfigured: acc.notConfigured, warning: acc.warning };
    },
  };
}
