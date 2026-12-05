/**
 * Corrige ancho y posición de las vías con RoadNet (ver roads/road-refine.ts para las reglas de seguridad).
 * Se ejecuta con todos los datos ya reunidos y antes de construir la escena (el aplanado del terreno,
 * las marcas viales y los árboles usan el ancho/posición ya corregidos).
 */
import { predictRoadMask } from "./road-net";
import { refineRoads, type RefineStats } from "../roads/road-refine";
import type { CityData } from "../core/types";

export type RoadAiResult = Partial<RefineStats> & {
  tiles: number;
  skippedTiles: number;
  /** El modelo no está desplegado en /models (hay que entrenarlo y copiarlo). */
  noModel?: boolean;
  warning?: string;
  ms: number;
};

export async function enrichRoadsWithAI(
  data: CityData,
  sat: HTMLCanvasElement,
  opts: { maxTiles?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<RoadAiResult> {
  const t0 = performance.now();
  const empty = { tiles: 0, skippedTiles: 0 };
  if (!data.roads?.length) return { ...empty, ms: 0 };
  const pred = await predictRoadMask(sat, data, opts);
  if (!pred) return { ...empty, noModel: true, ms: performance.now() - t0 };
  const stats = refineRoads(data.roads, pred.mask, { threshold: pred.threshold });
  return {
    ...stats,
    tiles: pred.tiles,
    skippedTiles: pred.skippedTiles,
    ...(pred.skippedTiles ? { warning: `${pred.skippedTiles} celdas sin analizar (límite de tiempo); esas vías quedan con los datos de Overture.` } : {}),
    ms: performance.now() - t0,
  };
}
