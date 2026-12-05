/**
 * Inferencia en el navegador de VegNet (ONNX, ml/notebooks/vegetation.ipynb).
 * Salida por píxel: probabilidades suelo/árbol/baja + altura de dosel en metros.
 * Se analizan celdas de `(input_size − 2·margen)·m_per_px` m de lado, de dentro hacia fuera, hasta `maxTiles`
 * (el resto queda sin analizar y el detector clásico lo cubre: ver `vegetation.ts`).
 */
import { runOrtModel, type OrtModel } from "./ort-session";
import { BATCH, MARGIN_PX, loadAerialModel, makeWindowReader, type AerialMeta } from "./aerial";
import type { CityData, VegMask } from "../core/types";

export const VEG_MODEL_URL = "/models/veg-net.onnx";
const META_URL = "/models/veg-net.json";

type Meta = AerialMeta & { classes: string[]; tree_threshold?: number };
type Loaded = { model: OrtModel; meta: Meta };
let loading: Promise<Loaded | null> | null = null;

/** null si el modelo no está desplegado (o es incompatible). Se carga una sola vez. */
export function loadVegNet(): Promise<Loaded | null> {
  loading ??= (async () => {
    const l = await loadAerialModel<Meta>("veg-net", VEG_MODEL_URL, META_URL, "vegetation-segmentation");
    if (l && (!Array.isArray(l.meta.classes) || l.meta.classes.indexOf("tree") < 0 || l.meta.classes.indexOf("low") < 0)) {
      console.warn("[veg-net] el .json no declara las clases tree/low; reentrena o actualiza el visor.");
      return null;
    }
    return l;
  })();
  return loading;
}

export type VegMaskResult = { mask: VegMask; tiles: number; skippedTiles: number; provider: string; treeThreshold: number };

export async function predictVegetation(
  sat: HTMLCanvasElement,
  data: CityData,
  opts: { maxTiles?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<VegMaskResult | null> {
  const loaded = await loadVegNet();
  if (!loaded) return null;
  const { model, meta } = loaded;
  const S = meta.input_size, mpp = meta.m_per_px;
  const iTree = meta.classes.indexOf("tree"), iLow = meta.classes.indexOf("low"), iH = meta.classes.length;
  const core = S - 2 * MARGIN_PX;
  const cellM = core * mpp;
  const { minX, maxX, minZ, maxZ } = data.extent;
  const nx = Math.ceil((maxX - minX) / cellM), nz = Math.ceil((maxZ - minZ) / cellM);

  // celdas de dentro hacia fuera: si hay que recortar por tiempo, el centro (lo más visto) queda cubierto
  let cells: { ci: number; cj: number }[] = [];
  for (let cj = 0; cj < nz; cj++) for (let ci = 0; ci < nx; ci++) cells.push({ ci, cj });
  const d2 = (c: { ci: number; cj: number }) => (c.ci - (nx - 1) / 2) ** 2 + (c.cj - (nz - 1) / 2) ** 2;
  cells.sort((a, b) => d2(a) - d2(b));
  const maxTiles = opts.maxTiles ?? 600;
  const skippedTiles = Math.max(0, cells.length - maxTiles);
  cells = cells.slice(0, maxTiles);

  const reader = makeWindowReader(sat, data.extent, S, mpp);
  const plane = S * S, n2 = core * core;
  const tiles = new Map<string, Uint8Array>(); // por celda: [árbol | baja | altura·4] cada una core×core
  for (let i = 0; i < cells.length; i += BATCH) {
    const group = cells.slice(i, i + BATCH);
    const raw = new Float32Array(group.length * 3 * plane);
    group.forEach((c, n) => {
      reader.read(minX + c.ci * cellM - MARGIN_PX * mpp, minZ + c.cj * cellM - MARGIN_PX * mpp, raw, n * 3 * plane);
    });
    const out = await runOrtModel(model, () => ({ input: new model.ort.Tensor("float32", raw, [group.length, 3, S, S]) }), "veg-net");
    const prob = out.prob.data as Float32Array;
    const ch = iH + 1;
    group.forEach((c, n) => {
      const t = new Uint8Array(3 * n2);
      for (let y = 0; y < core; y++) {
        const row = (y + MARGIN_PX) * S + MARGIN_PX;
        for (let x = 0; x < core; x++) {
          const k = y * core + x, src = n * ch * plane + row + x;
          t[k] = Math.round(prob[src + iTree * plane] * 255);
          t[n2 + k] = Math.round(prob[src + iLow * plane] * 255);
          t[2 * n2 + k] = Math.min(255, Math.round(prob[src + iH * plane] * 4));
        }
      }
      tiles.set(`${c.ci},${c.cj}`, t);
    });
    opts.onProgress?.(Math.min(cells.length, i + BATCH), cells.length);
    await new Promise((r) => setTimeout(r, 0)); // cede el hilo: la UI no se congela
  }

  const mask: VegMask = {
    sample(x, z) {
      const fx = (x - minX) / cellM, fz = (z - minZ) / cellM;
      const ci = Math.floor(fx), cj = Math.floor(fz);
      const t = tiles.get(`${ci},${cj}`);
      if (!t) return null;
      const px = Math.min(core - 1, Math.floor((fx - ci) * core)), py = Math.min(core - 1, Math.floor((fz - cj) * core));
      const k = py * core + px;
      return [t[k] / 255, t[n2 + k] / 255, t[2 * n2 + k] / 4];
    },
  };
  return { mask, tiles: tiles.size, skippedTiles, provider: model.provider, treeThreshold: meta.tree_threshold ?? 0.5 };
}
