/**
 * Piezas comunes de los modelos que leen la imagen aérea (RoadNet, VegNet): carga del ONNX + su .json,
 * y lectura de una ventana de la imagen a la resolución del modelo (planar CHW, 0..1).
 */
import { createOrtModel, type OrtModel } from "./ort-session";

export type AerialMeta = { version: number; task: string; input_size: number; m_per_px: number };
export type Extent = { minX: number; maxX: number; minZ: number; maxZ: number };

/** Ventanas por llamada al modelo. */
export const BATCH = 4;
/** Contexto descartado en cada borde de ventana (sin contexto la predicción es menos fiable). */
export const MARGIN_PX = 32;

/** null si el modelo no está desplegado (404), el .json no es válido o es incompatible. */
export async function loadAerialModel<M extends AerialMeta>(
  tag: string,
  modelUrl: string,
  metaUrl: string,
  task: string,
): Promise<{ model: OrtModel; meta: M } | null> {
  try {
    const res = await fetch(metaUrl, { cache: "no-cache" });
    if (!res.ok) return null;
    let meta: M;
    try {
      meta = (await res.json()) as M; // un 404 con fallback SPA devuelve HTML → falla aquí
    } catch {
      return null;
    }
    if (meta.task !== task || !(meta.input_size > 2 * MARGIN_PX) || !(meta.m_per_px > 0)) {
      console.warn(`[${tag}] metadatos incompatibles; reentrena o actualiza el visor.`);
      return null;
    }
    const ort = await import("onnxruntime-web");
    return { model: await createOrtModel(ort, modelUrl, tag), meta };
  } catch (e) {
    console.warn(`[${tag}] no se pudo cargar el modelo`, e);
    return null;
  }
}

/** Lector de ventanas: dibuja la zona (x0, z0, size·mpp metros) de la imagen en un lienzo S×S y la vuelca a CHW. */
export function makeWindowReader(sat: HTMLCanvasElement, ext: Extent, S: number, mpp: number) {
  const sx = sat.width / (ext.maxX - ext.minX), sy = sat.height / (ext.maxZ - ext.minZ); // px de imagen por metro
  const cv = document.createElement("canvas");
  cv.width = cv.height = S;
  const ctx = cv.getContext("2d", { willReadFrequently: true })!;
  const plane = S * S;
  return {
    /** Escribe 3·S·S floats a partir de `raw[base]`. Lo que cae fuera de la imagen queda negro. */
    read(x0: number, z0: number, raw: Float32Array, base: number) {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, S, S);
      ctx.drawImage(sat, (x0 - ext.minX) * sx, (z0 - ext.minZ) * sy, S * mpp * sx, S * mpp * sy, 0, 0, S, S);
      const rgba = ctx.getImageData(0, 0, S, S).data;
      for (let p = 0; p < plane; p++) {
        raw[base + p] = rgba[p * 4] / 255;
        raw[base + plane + p] = rgba[p * 4 + 1] / 255;
        raw[base + 2 * plane + p] = rgba[p * 4 + 2] / 255;
      }
    },
  };
}
