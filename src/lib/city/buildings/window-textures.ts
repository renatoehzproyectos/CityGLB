/** Texturas procedurales de ventanas (color y relieve) compartidas por los edificios. */
import * as THREE from "three";
import { cfg } from "../core/config";

/**
 * Procedural window/facade texture: a light neutral base (so the per-building
 * vertex-color tint reads through) with a grid of darker glass rectangles and
 * thin frame lines. Applied with real-world-scaled repeat so window size stays
 * consistent across small and large buildings.
 */
let cachedWindowNormalMap: THREE.Texture | null = null;
export function createWindowNormalMap(): THREE.Texture {
  if (cachedWindowNormalMap) return cachedWindowNormalMap;
  const size = cfg.WINDOW_TEXTURE_SIZE;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;

  // Heightmap pass: recessed glass, raised frame/sill — same layout as the
  // color texture so the relief lines up with the visible windows.
  ctx.fillStyle = "#808080"; // neutral height
  ctx.fillRect(0, 0, size, size);
  const cols = 4;
  const rows = 5;
  const padX = size / cols;
  const padY = size / rows;
  const winW = padX * 0.62;
  const winH = padY * 0.68;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = c * padX + (padX - winW) / 2;
      const y = r * padY + (padY - winH) / 2;
      // frame: slightly raised ring
      ctx.fillStyle = "#9c9c9c";
      ctx.fillRect(x - 3, y - 3, winW + 6, winH + 6);
      // glass: recessed
      ctx.fillStyle = "#5c5c5c";
      ctx.fillRect(x, y, winW, winH);
      // sill: raised strip under the window
      ctx.fillStyle = "#a8a8a8";
      ctx.fillRect(x - 3, y + winH + 3, winW + 6, size * 0.02);
    }
  }

  const heightData = ctx.getImageData(0, 0, size, size);
  const normalData = ctx.createImageData(size, size);
  const strength = 2.2;
  const at = (x: number, y: number) => {
    const xi = (x + size) % size;
    const yi = (y + size) % size;
    return heightData.data[(yi * size + xi) * 4] / 255;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const hl = at(x - 1, y);
      const hr = at(x + 1, y);
      const hd = at(x, y - 1);
      const hu = at(x, y + 1);
      let nx = (hl - hr) * strength;
      let ny = (hd - hu) * strength;
      const nz = 1;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      const nzn = nz / len;
      const idx = (y * size + x) * 4;
      normalData.data[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      normalData.data[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normalData.data[idx + 2] = Math.round((nzn * 0.5 + 0.5) * 255);
      normalData.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(normalData, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1 / cfg.FACADE_METERS_PER_TILE, 1 / cfg.FACADE_METERS_PER_TILE);
  tex.needsUpdate = true;
  cachedWindowNormalMap = tex;
  return tex;
}
let cachedWindowTexture: THREE.Texture | null = null;
export function createWindowTexture(): THREE.Texture {
  if (cachedWindowTexture) return cachedWindowTexture;
  const size = cfg.WINDOW_TEXTURE_SIZE;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#e9e6df";
  ctx.fillRect(0, 0, size, size);

  const cols = 4;
  const rows = 5;
  const padX = size / cols;
  const padY = size / rows;
  const winW = padX * 0.62;
  const winH = padY * 0.68;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = c * padX + (padX - winW) / 2;
      const y = r * padY + (padY - winH) / 2;
      const shade = 92 + Math.round(((c * 7 + r * 13) % 5) * 8); // vidrio gris azulado, no negro
      ctx.fillStyle = `rgb(${shade + 8}, ${shade + 18}, ${shade + 32})`;
      ctx.fillRect(x, y, winW, winH);
      ctx.strokeStyle = "rgba(255,255,255,0.35)";
      ctx.lineWidth = Math.max(1, size * 0.006);
      ctx.strokeRect(x, y, winW, winH);
      // mullion
      ctx.beginPath();
      ctx.moveTo(x + winW / 2, y);
      ctx.lineTo(x + winW / 2, y + winH);
      ctx.moveTo(x, y + winH / 2);
      ctx.lineTo(x + winW, y + winH / 2);
      ctx.strokeStyle = "rgba(255,255,255,0.25)";
      ctx.lineWidth = Math.max(1, size * 0.004);
      ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.repeat.set(1 / cfg.FACADE_METERS_PER_TILE, 1 / cfg.FACADE_METERS_PER_TILE);
  tex.needsUpdate = true;
  cachedWindowTexture = tex;
  return tex;
}
