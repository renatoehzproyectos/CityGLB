/**
 * Enriquecimiento de edificios con el modelo propio (ONNX en el navegador).
 * Solo completa lo que los datos reales no traen: nunca pisa altura, techo o fachada conocidos.
 *
 * Se puede ejecutar de dos formas:
 *  · enrichBuildingsWithAI: de una vez sobre la ciudad completa.
 *  · createTileAiEnricher: teselas a medida que llegan del servidor (la IA trabaja mientras se
 *    espera a las teselas lentas), con un «top-up» final con los mayores edificios que falten.
 */
import { cfg } from "../core/config";
import { clampHeight } from "../core/height";
import { pickCandidates, predictBuildings, type Prediction } from "./building-net";
import type { BuildingFeature, CityData } from "../core/types";

export type AiEnrichResult = {
  enriched: number;
  analyzed: number;
  /** El modelo no está desplegado en /models (hay que entrenarlo y copiarlo). */
  noModel?: boolean;
  warning?: string;
};

const MAX_BUILDINGS = 3000;
const MIN_AREA_M2 = 40;

function applyPredictions(data: CityData, preds: Map<number, Prediction>): number {
  let enriched = 0;
  for (const [i, p] of preds) {
    const b = data.buildings[i];
    let touched = false;

    // Altura: confianza = 1 − sigma/0.5 (sigma en log-altura; 0.25 ≈ ±28 %). Mezcla con la estimación previa.
    const conf = Math.min(1, Math.max(0, 1 - p.sigma / 0.5));
    if (!b.heightKnown && conf >= 0.25) {
      b.height = clampHeight(b.height * (1 - conf) + p.height * conf);
      touched = true;
    }
    if (!b.roof?.shape && p.roof.p >= 0.5) {
      b.roof = { ...b.roof, shape: p.roof.cls };
      touched = true;
    }
    if (!b.streetMaterial && p.material.p >= 0.3) {
      b.material = p.material.cls;
      touched = true;
    }
    if (touched) {
      b.ai = true;
      enriched++;
    }
  }
  return enriched;
}

export async function enrichBuildingsWithAI(
  data: CityData,
  sat: HTMLCanvasElement,
  opts: { onProgress?: (done: number, total: number) => void } = {},
): Promise<AiEnrichResult> {
  const idx = pickCandidates(data, MIN_AREA_M2, MAX_BUILDINGS).filter((i) => data.buildings[i].height >= cfg.MIN_BUILDING_HEIGHT);
  if (!idx.length) return { enriched: 0, analyzed: 0 };

  let preds;
  try {
    preds = await predictBuildings(sat, data, idx, opts.onProgress);
  } catch (e) {
    return { enriched: 0, analyzed: 0, warning: e instanceof Error ? e.message : String(e) };
  }
  if (!preds) return { enriched: 0, analyzed: 0, noModel: true };
  return { enriched: applyPredictions(data, preds), analyzed: preds.size };
}

/**
 * IA por teselas. `addTile` encola el análisis de una tesela recién llegada (se procesan de una en una,
 * en orden); `finish` espera la cola y completa hasta el presupuesto con los mayores edificios sin analizar.
 * Las teselas comparten el mismo origen/extent (proyectadas contra la caja global), así que el parche
 * satelital de cada edificio es el mismo que en el modo de una sola pasada.
 */
export function createTileAiEnricher(sat: HTMLCanvasElement, budget = MAX_BUILDINGS) {
  const seen = new Set<BuildingFeature>();
  let chain: Promise<void> = Promise.resolve();
  let enriched = 0, analyzed = 0, reserved = 0;
  let noModel = false, warning: string | undefined;

  const run = async (data: CityData, idx: number[]) => {
    if (noModel || !idx.length) return;
    try {
      const preds = await predictBuildings(sat, data, idx);
      if (!preds) { noModel = true; return; }
      enriched += applyPredictions(data, preds);
      analyzed += preds.size;
      for (const i of idx) seen.add(data.buildings[i]);
    } catch (e) {
      warning ??= e instanceof Error ? e.message : String(e);
    }
  };

  return {
    addTile(part: CityData, tilesTotal: number) {
      // Reparto con holgura (x1,4): las teselas densas ceden al final el resto vía top-up.
      const cap = Math.min(budget - reserved, Math.ceil((budget / Math.max(1, tilesTotal)) * 1.4));
      if (cap <= 0) return;
      const idx = pickCandidates(part, MIN_AREA_M2, cap).filter((i) => part.buildings[i].height >= cfg.MIN_BUILDING_HEIGHT);
      reserved += idx.length;
      chain = chain.then(() => run(part, idx));
    },
    async finish(all: CityData): Promise<AiEnrichResult> {
      await chain;
      const remaining = budget - analyzed;
      if (remaining > 0 && !noModel) {
        const idx = pickCandidates(all, MIN_AREA_M2, all.buildings.length)
          .filter((i) => !seen.has(all.buildings[i]) && all.buildings[i].height >= cfg.MIN_BUILDING_HEIGHT)
          .slice(0, remaining);
        await run(all, idx);
      }
      return { enriched, analyzed, noModel, warning };
    },
  };
}
