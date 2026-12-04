/**
 * Sesiones de onnxruntime-web: WebGPU si el dispositivo lo ofrece (mucho más rápido que WASM en
 * móviles con GPU decente) y WASM como respaldo. Si WebGPU falla al ejecutar o devuelve valores no
 * finitos, se degrada a WASM de forma transparente y se reintenta el mismo lote.
 */
import { dlog } from "@/lib/debug-log";

type Ort = typeof import("onnxruntime-web");
type Session = import("onnxruntime-web").InferenceSession;
export type OrtModel = { ort: Ort; session: Session; provider: "webgpu" | "wasm"; url: string };

export async function createOrtModel(ort: Ort, url: string, label: string): Promise<OrtModel> {
  const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { gpu?: { requestAdapter: () => Promise<unknown> } }) : null;
  if (nav?.gpu) {
    try {
      if (await nav.gpu.requestAdapter()) {
        const session = await ort.InferenceSession.create(url, { executionProviders: ["webgpu", "wasm"] });
        dlog.info(`[${label}] ONNX con WebGPU`);
        return { ort, session, provider: "webgpu", url };
      }
    } catch (e) {
      dlog.warn(`[${label}] WebGPU no disponible (${e instanceof Error ? e.message : e}); uso WASM`);
    }
  }
  const session = await ort.InferenceSession.create(url, { executionProviders: ["wasm"] });
  dlog.info(`[${label}] ONNX con WASM`);
  return { ort, session, provider: "wasm", url };
}

const allFinite = (out: Record<string, { data: unknown }>) =>
  Object.values(out).every((t) => {
    const d = t.data as ArrayLike<number>;
    const n = Math.min(d.length ?? 0, 64);
    for (let i = 0; i < n; i++) if (!Number.isFinite(d[i])) return false;
    return true;
  });

/** Ejecuta el modelo; `makeFeeds` crea los tensores de cada intento (un reintento necesita tensores nuevos). */
export async function runOrtModel(
  model: OrtModel,
  makeFeeds: () => Record<string, import("onnxruntime-web").Tensor>,
  label: string,
): Promise<Record<string, import("onnxruntime-web").Tensor>> {
  try {
    const out = await model.session.run(makeFeeds());
    if (model.provider === "wasm" || allFinite(out as never)) return out;
    throw new Error("salida no finita");
  } catch (e) {
    if (model.provider !== "webgpu") throw e;
    dlog.warn(`[${label}] WebGPU falló (${e instanceof Error ? e.message : e}); cambio a WASM`);
    model.session = await model.ort.InferenceSession.create(model.url, { executionProviders: ["wasm"] });
    model.provider = "wasm";
    return model.session.run(makeFeeds());
  }
}
