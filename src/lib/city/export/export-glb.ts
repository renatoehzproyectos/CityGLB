import * as THREE from "three";
import type { Group, Material, Mesh, MeshStandardMaterial } from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";

const TEX_SLOTS = ["map", "normalMap", "bumpMap", "roughnessMap", "metalnessMap", "aoMap", "emissiveMap", "alphaMap"] as const;

/** ¿La imagen de la textura se puede pasar a drawImage()? (el exportador GLB la dibuja en un canvas) */
function isDrawable(img: unknown): boolean {
  if (!img) return false;
  return (
    (typeof HTMLCanvasElement !== "undefined" && img instanceof HTMLCanvasElement) ||
    (typeof HTMLImageElement !== "undefined" && img instanceof HTMLImageElement) ||
    (typeof ImageBitmap !== "undefined" && img instanceof ImageBitmap) ||
    (typeof OffscreenCanvas !== "undefined" && img instanceof OffscreenCanvas)
  );
}

/** DataTexture (pixeles en bruto) → CanvasTexture equivalente; null si no se puede convertir. */
function toDrawableTexture(tex: THREE.Texture): THREE.Texture | null {
  const img = tex.image as { data?: ArrayLike<number>; width?: number; height?: number } | null;
  if (!img || !img.data || !img.width || !img.height) return null;
  try {
    const { width: w, height: h } = img;
    const cv = document.createElement("canvas");
    cv.width = w;
    cv.height = h;
    const px = new Uint8ClampedArray(w * h * 4);
    const src = img.data as ArrayLike<number>;
    const channels = Math.round(src.length / (w * h));
    for (let i = 0; i < w * h; i++) {
      if (channels >= 4) {
        px[i * 4] = src[i * channels]; px[i * 4 + 1] = src[i * channels + 1];
        px[i * 4 + 2] = src[i * channels + 2]; px[i * 4 + 3] = src[i * channels + 3];
      } else if (channels === 3) {
        px[i * 4] = src[i * 3]; px[i * 4 + 1] = src[i * 3 + 1]; px[i * 4 + 2] = src[i * 3 + 2]; px[i * 4 + 3] = 255;
      } else {
        px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = src[i * channels]; px[i * 4 + 3] = 255;
      }
    }
    cv.getContext("2d")!.putImageData(new ImageData(px, w, h), 0, 0);
    const out = new THREE.CanvasTexture(cv);
    out.wrapS = tex.wrapS; out.wrapT = tex.wrapT;
    out.repeat.copy(tex.repeat); out.offset.copy(tex.offset);
    out.colorSpace = tex.colorSpace;
    out.flipY = tex.flipY;
    out.needsUpdate = true;
    return out;
  } catch {
    return null;
  }
}

/**
 * Antes de exportar: ninguna textura no dibujable (DataTexture, etc.) debe llegar al exportador
 * (haría fallar drawImage y abortaría TODO el GLB). Se convierte a canvas o, si no se puede, se quita.
 */
function sanitizeTextures(group: Group): () => void {
  const undo: (() => void)[] = [];
  const seen = new Set<Material>();
  group.traverse((obj) => {
    const mesh = obj as Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (!m || seen.has(m)) continue;
      seen.add(m);
      const rec = m as unknown as Record<string, THREE.Texture | null | undefined>;
      for (const slot of TEX_SLOTS) {
        const tex = rec[slot];
        if (!tex || isDrawable(tex.image)) continue;
        const replacement = toDrawableTexture(tex);
        rec[slot] = replacement;
        undo.push(() => { rec[slot] = tex; replacement?.dispose(); });
      }
    }
  });
  return () => undo.forEach((f) => f());
}

/**
 * Sustituye temporalmente lo que un .glb no puede llevar (shader de agua, tinte por instancia)
 * por su equivalente PBR estándar, exporta y lo restaura.
 */
function swapForExport(group: Group): () => void {
  const undo: (() => void)[] = [];
  group.traverse((obj) => {
    const mesh = obj as Mesh;
    if (!mesh.isMesh) return;
    const exp = mesh.userData?.exportMaterial as Material | undefined;
    if (exp) {
      const prev = mesh.material;
      mesh.material = exp;
      undo.push(() => { mesh.material = prev; });
    }
    // Foliage instanciado: el color por instancia no viaja en glTF → color medio de todas las instancias
    const tint = mesh.userData?.avgTint as [number, number, number] | undefined;
    const m = mesh.material as MeshStandardMaterial;
    if (tint && m && !Array.isArray(m)) {
      const prev = m.color.clone();
      m.color.setRGB(tint[0], tint[1], tint[2]);
      undo.push(() => { m.color.copy(prev); });
    }
  });
  const restoreTex = sanitizeTextures(group);
  return () => { restoreTex(); undo.reverse().forEach((f) => f()); };
}

export async function exportGroupToGlb(group: Group): Promise<ArrayBuffer> {
  const exporter = new GLTFExporter();
  const restore = swapForExport(group);
  try {
    // parseAsync devuelve una promesa que SÍ rechaza: el error llega al llamador
    // (con parse() + callbacks, un fallo interno quedaba como «Unhandled rejection»).
    const result = await exporter.parseAsync(group, { binary: true, onlyVisible: false });
    if (result instanceof ArrayBuffer) return result;
    throw new Error("GLB export did not return binary data.");
  } finally {
    restore();
  }
}

export function downloadBuffer(buffer: ArrayBuffer, filename: string, mime = "model/gltf-binary"): void {
  const blob = new Blob([buffer], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
