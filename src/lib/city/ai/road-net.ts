/**
 * Inferencia en el navegador de RoadNet (ONNX, entrenado con ml/notebooks/roads.ipynb).
 * Entrada: ventanas de `input_size` px a `m_per_px` de la imagen aérea. Salida: probabilidad de calzada por píxel.
 *
 * Solo se analizan las celdas por las que pasa alguna vía y cada ventana aporta únicamente su centro
 * (los bordes, sin contexto, son menos fiables): así el coste crece con la red viaria, no con el área.
 * La máscara resultante es dispersa (solo celdas analizadas); fuera de ellas `sample()` devuelve NaN.
 */
import { createOrtModel, runOrtModel, type OrtModel } from "./ort-session";
import { isRefinable, type RoadMask } from "../roads/road-refine";
import { roadRank } from "../roads/road-spec";
import type { CityData } from "../core/types";

export const ROAD_MODEL_URL = "/models/road-net.onnx";
const META_URL = "/models/road-net.json";
const MARGIN_PX = 32;
const BATCH = 4;
const REACH_M = 12; // las mediciones se alejan hasta ~ancho/2 + 6 m de la vía

type Meta = { version: number; task: string; input_size: number; m_per_px: number; threshold: number };
type Loaded = { model: OrtModel; meta: Meta };
let loading: Promise<Loaded | null> | null = null;

/** null si el modelo no está desplegado (o es incompatible). Se carga una sola vez. */
export function loadRoadNet(): Promise<Loaded | null> {
  loading ??= (async () => {
    try {
      const res = await fetch(META_URL, { cache: "no-cache" });
      if (!res.ok) return null;
      let meta: Meta;
      try {
        meta = (await res.json()) as Meta; // un 404 con fallback SPA devuelve HTML → falla aquí
      } catch {
        return null;
      }
      if (meta.task !== "road-segmentation" || !(meta.input_size > 2 * MARGIN_PX) || !(meta.m_per_px > 0)) {
        console.warn("[road-net] metadatos incompatibles; reentrena o actualiza el visor.");
        return null;
      }
      const ort = await import("onnxruntime-web");
      return { model: await createOrtModel(ort, ROAD_MODEL_URL, "road-net"), meta };
    } catch (e) {
      console.warn("[road-net] no se pudo cargar el modelo", e);
      return null;
    }
  })();
  return loading;
}

export type RoadMaskResult = { mask: RoadMask; threshold: number; tiles: number; skippedTiles: number; provider: string };

export async function predictRoadMask(
  sat: HTMLCanvasElement,
  data: CityData,
  opts: { maxTiles?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<RoadMaskResult | null> {
  const loaded = await loadRoadNet();
  if (!loaded) return null;
  const { model, meta } = loaded;
  const S = meta.input_size, mpp = meta.m_per_px;
  const core = S - 2 * MARGIN_PX;
  const cellM = core * mpp;
  const { minX, maxX, minZ, maxZ } = data.extent;
  const sx = sat.width / (maxX - minX), sy = sat.height / (maxZ - minZ); // px de imagen por metro

  // 1 · celdas que tocan vías (con peso por jerarquía y longitud) y sus vecinas si la vía está cerca del borde
  const weight = new Map<string, { ci: number; cj: number; w: number }>();
  const bump = (ci: number, cj: number, w: number) => {
    const k = `${ci},${cj}`;
    const e = weight.get(k);
    if (e) e.w += w; else weight.set(k, { ci, cj, w });
  };
  for (const r of data.roads ?? []) {
    if (!isRefinable(r)) continue;
    const w = roadRank(r.cls) + 1;
    for (let i = 1; i < r.pts.length; i++) {
      const [ax, az] = r.pts[i - 1], [bx, bz] = r.pts[i];
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 20));
      for (let k = 0; k <= n; k++) {
        const x = ax + ((bx - ax) * k) / n, z = az + ((bz - az) * k) / n;
        const fx = (x - minX) / cellM, fz = (z - minZ) / cellM;
        const ci = Math.floor(fx), cj = Math.floor(fz);
        const near = REACH_M / cellM;
        for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
          if (di && (di < 0 ? fx - ci > near : ci + 1 - fx > near)) continue;
          if (dj && (dj < 0 ? fz - cj > near : cj + 1 - fz > near)) continue;
          bump(ci + di, cj + dj, di || dj ? w * 0.5 : w * 20 / n);
        }
      }
    }
  }
  let cells = [...weight.values()].sort((a, b) => b.w - a.w);
  const maxTiles = opts.maxTiles ?? 600;
  const skippedTiles = Math.max(0, cells.length - maxTiles);
  cells = cells.slice(0, maxTiles);

  // 2 · inferencia por lotes
  const tiles = new Map<string, Uint8Array>();
  const plane = S * S;
  const cv = document.createElement("canvas");
  cv.width = cv.height = S;
  const ctx = cv.getContext("2d", { willReadFrequently: true })!;
  for (let i = 0; i < cells.length; i += BATCH) {
    const group = cells.slice(i, i + BATCH);
    const raw = new Float32Array(group.length * 3 * plane);
    group.forEach((c, n) => {
      const x0 = minX + c.ci * cellM - MARGIN_PX * mpp;
      const z0 = minZ + c.cj * cellM - MARGIN_PX * mpp;
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, S, S);
      ctx.drawImage(sat, (x0 - minX) * sx, (z0 - minZ) * sy, S * mpp * sx, S * mpp * sy, 0, 0, S, S);
      const rgba = ctx.getImageData(0, 0, S, S).data;
      const base = n * 3 * plane;
      for (let p = 0; p < plane; p++) {
        raw[base + p] = rgba[p * 4] / 255;
        raw[base + plane + p] = rgba[p * 4 + 1] / 255;
        raw[base + 2 * plane + p] = rgba[p * 4 + 2] / 255;
      }
    });
    const out = await runOrtModel(model, () => ({ input: new model.ort.Tensor("float32", raw, [group.length, 3, S, S]) }), "road-net");
    const prob = out.prob.data as Float32Array;
    group.forEach((c, n) => {
      const t = new Uint8Array(core * core);
      for (let y = 0; y < core; y++) {
        const src = n * plane + (y + MARGIN_PX) * S + MARGIN_PX;
        for (let x = 0; x < core; x++) t[y * core + x] = Math.round(prob[src + x] * 255);
      }
      tiles.set(`${c.ci},${c.cj}`, t);
    });
    opts.onProgress?.(Math.min(cells.length, i + BATCH), cells.length);
    await new Promise((r) => setTimeout(r, 0)); // cede el hilo: la UI no se congela
  }

  const mask: RoadMask = {
    sample(x, z) {
      const fx = (x - minX) / cellM, fz = (z - minZ) / cellM;
      const ci = Math.floor(fx), cj = Math.floor(fz);
      const t = tiles.get(`${ci},${cj}`);
      if (!t) return NaN;
      const px = Math.min(core - 1, Math.floor((fx - ci) * core)), py = Math.min(core - 1, Math.floor((fz - cj) * core));
      return t[py * core + px] / 255;
    },
  };
  return { mask, threshold: meta.threshold ?? 0.5, tiles: tiles.size, skippedTiles, provider: model.provider };
}
