/**
 * Asocia a los datos (`core/attachments`) la clasificación de vegetación de VegNet. La consume `nature/vegetation.ts`
 * (copas, radio y altura de cada árbol, césped) al construir la escena.
 */
import { setVegMask } from "../core/attachments";
import { predictVegetation } from "./veg-net";
import type { CityData } from "../core/types";

export type VegAiResult = {
  tiles: number;
  skippedTiles: number;
  /** El modelo no está desplegado en /models (hay que entrenarlo y copiarlo). */
  noModel?: boolean;
  warning?: string;
  ms: number;
};

export async function enrichVegetationWithAI(
  data: CityData,
  sat: HTMLCanvasElement,
  opts: { maxTiles?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<VegAiResult> {
  const t0 = performance.now();
  const pred = await predictVegetation(sat, data, opts);
  if (!pred) return { tiles: 0, skippedTiles: 0, noModel: true, ms: performance.now() - t0 };
  setVegMask(data, pred.mask);
  return {
    tiles: pred.tiles,
    skippedTiles: pred.skippedTiles,
    ...(pred.skippedTiles ? { warning: `${pred.skippedTiles} celdas sin analizar (límite de tiempo); ahí se usa el detector por color.` } : {}),
    ms: performance.now() - t0,
  };
}
