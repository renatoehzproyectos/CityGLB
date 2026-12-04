import type { BuildingFeature, CityData } from "../core/types";
import { cfg } from "../core/config";
import { ringArea } from "../core/geo";
import { dlog } from "@/lib/debug-log";

export type Tile = { u0: number; u1: number; w0: number; w1: number; depth: number };

/** Rejilla inicial: ~1,5 km por lado (una sola tesela en zonas pequeñas). */
export function planTiles(spanMeters: number): Tile[] {
  const n = Math.max(1, Math.ceil(spanMeters / 1500));
  const out: Tile[] = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) out.push({ u0: i / n, u1: (i + 1) / n, w0: j / n, w1: (j + 1) / n, depth: 0 });
  return out;
}

function split(t: Tile): Tile[] {
  const um = (t.u0 + t.u1) / 2, wm = (t.w0 + t.w1) / 2, d = t.depth + 1;
  return [
    { u0: t.u0, u1: um, w0: t.w0, w1: wm, depth: d }, { u0: um, u1: t.u1, w0: t.w0, w1: wm, depth: d },
    { u0: t.u0, u1: um, w0: wm, w1: t.w1, depth: d }, { u0: um, u1: t.u1, w0: wm, w1: t.w1, depth: d },
  ];
}

const errMsg = (e: unknown) =>
  e instanceof Error ? e.message : typeof e === "string" ? e : (() => { try { return JSON.stringify(e); } catch { return String(e); } })();

export type TileFetchOpts = {
  concurrency?: number;
  /** Se llama con cada tesela en cuanto llega (en orden de llegada), antes de que terminen las demás. */
  onTile?: (part: CityData, progress: { done: number; total: number }) => void;
  /** Espera mínima/máxima (ms) antes de lanzar una petición duplicada para una tesela lenta. */
  hedgeMinMs?: number;
  hedgeMaxMs?: number;
  /** Si ninguna de las peticiones de una tesela responde en este tiempo, se da por fallida (y se reintenta). */
  hardTimeoutMs?: number;
};

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/**
 * Pide la ciudad por teselas: cada respuesta es pequeña (límite de serialización y de 4,5 MB
 * por respuesta en funciones serverless). Si una tesela es demasiado densa, el servidor
 * responde TILE_TOO_BIG y se divide en 4 automáticamente.
 *
 * Cola larga: una sola tesela lenta (p. ej. 55 s cuando el resto tarda 2-5 s) bloqueaba toda la etapa.
 * Ahora, si una tesela tarda mucho más que la mediana de las ya completadas, se lanza UNA petición
 * duplicada («hedging») y se usa la primera que responda. Además cada tesela tiene un tope de tiempo.
 */
export async function fetchCityTiled(
  fetchTile: (t: Tile) => Promise<CityData>,
  spanMeters: number,
  onProgress?: (done: number, total: number) => void,
  concurrency = 4,
  opts: TileFetchOpts = {},
): Promise<CityData> {
  const conc = opts.concurrency ?? concurrency;
  const hedgeMin = opts.hedgeMinMs ?? 6000;
  const hedgeMax = opts.hedgeMaxMs ?? 15000;
  const hardTimeout = opts.hardTimeoutMs ?? 40000;

  const queue = planTiles(spanMeters);
  const parts: CityData[] = [];
  const durations: number[] = [];
  let total = queue.length, done = 0, active = 0, failure: unknown = null;

  const hedgeDelay = () => (durations.length >= 3 ? Math.min(hedgeMax, Math.max(hedgeMin, median(durations) * 2.5)) : Math.min(hedgeMax, 10000));

  /** Una tesela: petición + (si tarda demasiado) un duplicado; gana la primera que responda. */
  const hedged = (t: Tile) =>
    new Promise<CityData>((resolve, reject) => {
      const start = Date.now();
      let settled = false, pending = 0, hedgedOnce = false;
      let hedgeTimer: ReturnType<typeof setTimeout> | undefined, hardTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(hedgeTimer);
        clearTimeout(hardTimer);
        fn();
      };
      const launch = () => {
        pending++;
        fetchTile(t).then(
          (v) => finish(() => { durations.push(Date.now() - start); resolve(v); }),
          (e) => {
            pending--;
            // TILE_TOO_BIG es determinista: no sirve esperar al duplicado.
            if (errMsg(e).includes("TILE_TOO_BIG") || pending === 0) finish(() => reject(e));
          },
        );
      };
      const armHedge = () => {
        const wait = hedgeDelay() - (Date.now() - start);
        hedgeTimer = setTimeout(() => {
          if (settled || hedgedOnce) return;
          if (hedgeDelay() - (Date.now() - start) > 250) return armHedge(); // la mediana subió: espera algo más
          hedgedOnce = true;
          dlog.info(`[tiles] tesela lenta (${((Date.now() - start) / 1000).toFixed(1)} s): lanzo petición duplicada`);
          launch();
        }, Math.max(0, wait));
      };
      launch();
      armHedge();
      hardTimer = setTimeout(() => finish(() => reject(new Error("TILE_TIMEOUT"))), hardTimeout);
    });

  await new Promise<void>((resolve, reject) => {
    const pump = () => {
      if (failure) return;
      if (queue.length === 0 && active === 0) return resolve();
      while (active < conc && queue.length) {
        const t = queue.shift()!;
        active++;
        (async () => {
          let lastErr: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const part = await hedged(t);
              parts.push(part);
              done++;
              onProgress?.(done, total);
              try { opts.onTile?.(part, { done, total }); } catch (e) { console.warn("[tiles] onTile falló", e); }
              return;
            } catch (e) {
              lastErr = e;
              if (errMsg(e).includes("TILE_TOO_BIG") && t.depth < 4) {
                const kids = split(t);
                total += kids.length - 1;
                queue.push(...kids);
                return;
              }
              if (attempt < 2) dlog.warn(`[tiles] reintento ${attempt + 1} de una tesela: ${errMsg(e)}`);
            }
          }
          throw lastErr;
        })()
          .catch((e) => { failure = e; reject(new Error(errMsg(e))); })
          .finally(() => { active--; pump(); });
      }
    };
    pump();
  });

  const base = parts[0];
  let buildings: BuildingFeature[] = parts.flatMap((p) => p.buildings);
  if (buildings.length > cfg.MAX_BUILDINGS) {
    buildings = buildings.sort((a, b) => ringArea(b.ring) - ringArea(a.ring)).slice(0, cfg.MAX_BUILDINGS);
  }
  return {
    ...base,
    buildings,
  };
}
