/**
 * Estilos de fachada con las ventanas a escala real y alineadas con las plantas.
 *
 * Antes: una sola textura (4 columnas × 5 filas en 9 m) para todo → ventanas enormes, que no coincidían con las
 * losas y se cortaban en las esquinas. Ahora:
 *   · Cada estilo es una tesela de N vanos × M plantas con medidas reales (vano ≈ 3 m, planta ≈ 3 m).
 *   · Las UV de cada muro se reparten para que quepa un número ENTERO de vanos (nunca una ventana cortada en la
 *     esquina) y un número entero de plantas (las losas caen en las alturas de piso).
 *   · Los colores horneados (ladrillo rojo + franjas blancas) y los neutros teñidos por color de vértice conviven.
 *
 * Estilos: haussmann (caliza con balcones y persianas de hierro), brickblock (ladrillo con franjas blancas y rejas),
 *          plaster (estuco con ventanas simples) y modern (paneles y ventanas corridas).
 */
import * as THREE from "three";
import type { BuildingFeature } from "../core/types";
import { getRegion, type FacadeStyleId } from "../core/region";
import { ringArea } from "../core/geo";

type RGB = [number, number, number];
type Mode = "color" | "bump";

export type StyleDef = {
  id: FacadeStyleId;
  /** tesela: vanos × plantas */
  bays: number;
  floors: number;
  /** metros de un vano / de una planta en la tesela */
  bayW: number;
  floorH: number;
  variants: number;
  roughness: number;
  metalness: number;
  bump: number;
  /** true: el color de vértice tiñe la textura (neutra). false: la textura trae sus colores. */
  tinted: boolean;
  paint: (p: Painter, variant: number) => void;
};

/** Pincel en metros (origen abajo-izquierda de la tesela) que escribe color o relieve según el modo. */
export class Painter {
  readonly sx: number;
  readonly sy: number;
  constructor(readonly ctx: CanvasRenderingContext2D, readonly W: number, readonly H: number, readonly tileW: number, readonly tileH: number, readonly mode: Mode, private rand: () => number) {
    this.sx = W / tileW;
    this.sy = H / tileH;
  }
  private css(c: RGB, h: number, a = 1): string {
    if (this.mode === "bump") { const v = Math.round(Math.max(0, Math.min(1, h)) * 255); return `rgba(${v},${v},${v},${a})`; }
    return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${a})`;
  }
  /** rectángulo en metros (x desde la izquierda, y desde abajo); se repite envuelto en los bordes */
  rect(x: number, y: number, w: number, h: number, c: RGB, height = 0.5, a = 1): void {
    const px = x * this.sx, pw = w * this.sx, ph = h * this.sy, py = this.H - (y + h) * this.sy;
    this.ctx.fillStyle = this.css(c, height, a);
    this.ctx.fillRect(px, py, pw, ph);
  }
  /** rectángulo repetido por cada vano de la tesela */
  perBay(bayW: number, fn: (x0: number) => void): void {
    for (let b = 0; b < Math.round(this.tileW / bayW); b++) fn(b * bayW);
  }
  /** degradado vertical (arriba → abajo en la pantalla) */
  vgrad(x: number, y: number, w: number, h: number, top: RGB, bottom: RGB, height = 0.5): void {
    const px = x * this.sx, pw = w * this.sx, ph = h * this.sy, py = this.H - (y + h) * this.sy;
    const g = this.ctx.createLinearGradient(0, py, 0, py + ph);
    g.addColorStop(0, this.css(top, height));
    g.addColorStop(1, this.css(bottom, height));
    this.ctx.fillStyle = g;
    this.ctx.fillRect(px, py, pw, ph);
  }
  /** grano de ruido uniforme (solo color) */
  noise(count: number, lo: number, hi: number, alpha: number): void {
    if (this.mode === "bump") return;
    for (let i = 0; i < count; i++) {
      const v = Math.round((lo + this.rand() * (hi - lo)) * 255);
      this.ctx.fillStyle = `rgba(${v},${v},${v},${alpha * (0.4 + this.rand() * 0.6)})`;
      this.ctx.fillRect(this.rand() * this.W, this.rand() * this.H, 1 + this.rand() * 2, 1 + this.rand() * 2);
    }
  }
  r(): number { return this.rand(); }
}

const g = (v: number): RGB => [v, v, v];
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** Ventana con marco, vidrio degradado, travesaños y repisa. */
function windowUnit(p: Painter, x: number, y: number, w: number, h: number, o: { frame: RGB; glass: RGB; glassLow?: RGB; mullion?: boolean; transom?: number; sill?: boolean; surround?: RGB; surroundW?: number; bars?: boolean }): void {
  const fw = 0.07;
  if (o.surround) { const s = o.surroundW ?? 0.12; p.rect(x - s, y - s * 0.4, w + 2 * s, h + s * 1.4, o.surround, 0.62); }
  p.rect(x, y, w, h, o.frame, 0.2); // marco (hundido respecto al muro)
  p.vgrad(x + fw, y + fw, w - 2 * fw, h - 2 * fw, o.glass, o.glassLow ?? mix(o.glass, g(0.1), 0.35), 0.08);
  if (o.mullion) p.rect(x + w / 2 - fw / 2, y, fw, h, o.frame, 0.3);
  if (o.transom) p.rect(x, y + h * o.transom - fw / 2, w, fw, o.frame, 0.3);
  if (o.sill) p.rect(x - 0.08, y - 0.1, w + 0.16, 0.1, g(0.97), 0.78);
  if (o.bars) {
    for (let bx = x + 0.12; bx < x + w - 0.05; bx += 0.14) p.rect(bx, y, 0.025, h, g(0.1), 0.7);
    p.rect(x, y + h / 2, w, 0.03, g(0.1), 0.7);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// HAUSSMANN: caliza clara, cornisas en cada planta, balcón corrido en la planta noble, balconcillos en las otras.
// ---------------------------------------------------------------------------------------------------------------
const haussmann: StyleDef = {
  id: "haussmann", bays: 4, floors: 2, bayW: 3.0, floorH: 3.3, variants: 2, roughness: 0.92, metalness: 0, bump: 1.1, tinted: true,
  paint(p, variant) {
    const { tileW, tileH } = p;
    p.rect(0, 0, tileW, tileH, g(0.95), 0.5);
    // sillares: hiladas de 0.55 m con juntas alternadas
    for (let y = 0, row = 0; y < tileH; y += 0.55, row++) {
      p.rect(0, y, tileW, 0.018, g(0.8), 0.32);
      for (let x = (row % 2) * 0.55; x < tileW; x += 1.1) p.rect(x, y, 0.016, 0.55, g(0.84), 0.38);
    }
    p.noise(2600, 0.78, 1, 0.1);
    const glass: RGB = variant ? [0.32, 0.38, 0.45] : [0.16, 0.19, 0.25];
    for (let f = 0; f < 2; f++) {
      const y0 = f * 3.3;
      // losa/cornisa de planta
      p.rect(0, y0, tileW, 0.32, g(0.99), 0.78);
      if (f > 0) p.vgrad(0, y0 - 0.22, tileW, 0.22, g(0.95), g(0.72), 0.34); // sombra bajo la cornisa
      p.perBay(3.0, (bx) => {
        const cx = bx + 1.5;
        if (f === 0) {
          // planta noble: ventana francesa alta + balcón corrido de hierro
          windowUnit(p, cx - 0.55, y0 + 0.5, 1.1, 2.45, { frame: g(0.93), glass, mullion: true, transom: 0.78, surround: g(0.99), surroundW: 0.14 });
          p.rect(bx + 0.1, y0 + 0.32, 2.8, 0.1, g(0.96), 0.82); // losa del balcón
          p.rect(bx + 0.1, y0 + 0.42, 2.8, 0.05, g(0.07), 0.9); // pasamanos inferior
          for (let k = bx + 0.14; k < bx + 2.9; k += 0.13) p.rect(k, y0 + 0.44, 0.022, 0.62, g(0.07), 0.85);
          p.rect(bx + 0.1, y0 + 1.06, 2.8, 0.06, g(0.07), 0.95);
        } else {
          windowUnit(p, cx - 0.5, y0 + 0.78, 1.0, 1.95, { frame: g(0.93), glass, mullion: true, transom: 0.8, surround: g(0.99), surroundW: 0.12, sill: true });
          p.rect(cx - 0.62, y0 + 0.78, 1.24, 0.05, g(0.07), 0.9); // balconcillo
          for (let k = cx - 0.6; k < cx + 0.62; k += 0.13) p.rect(k, y0 + 0.82, 0.02, 0.5, g(0.07), 0.85);
        }
      });
    }
  },
};

// ---------------------------------------------------------------------------------------------------------------
// BRICKBLOCK: bloque de vivienda en ladrillo rojo con losas blancas y ventanas con reja (Valparaíso, Santiago…).
// ---------------------------------------------------------------------------------------------------------------
const BRICKS: { brick: RGB; band: RGB; plinth: RGB }[] = [
  { brick: [0.6, 0.27, 0.22], band: [0.9, 0.87, 0.8], plinth: [0.86, 0.84, 0.78] },
  { brick: [0.66, 0.34, 0.26], band: [0.88, 0.82, 0.68], plinth: [0.8, 0.72, 0.58] },
  { brick: [0.84, 0.8, 0.72], band: [0.93, 0.92, 0.88], plinth: [0.62, 0.3, 0.25] }, // revoque claro con zócalo rojo
];
const brickblock: StyleDef = {
  id: "brickblock", bays: 3, floors: 2, bayW: 3.4, floorH: 2.7, variants: BRICKS.length, roughness: 0.94, metalness: 0, bump: 0.9, tinted: false,
  paint(p, variant) {
    const { tileW, tileH } = p;
    const pal = BRICKS[variant % BRICKS.length];
    const plaster = variant === 2;
    p.rect(0, 0, tileW, tileH, pal.brick, 0.5);
    if (plaster) {
      p.noise(3200, 0.55, 1, 0.12);
    } else {
      // hiladas de ladrillo (0.15 m) con tonos distintos y juntas claras
      for (let y = 0, row = 0; y < tileH; y += 0.15, row++) {
        for (let x = (row % 2) * 0.1; x < tileW; x += 0.3) {
          const t = 0.88 + p.r() * 0.24;
          p.rect(x, y, 0.28, 0.13, [pal.brick[0] * t, pal.brick[1] * t, pal.brick[2] * t], 0.5 + (p.r() - 0.5) * 0.1);
        }
        p.rect(0, y + 0.13, tileW, 0.02, g(0.7), 0.3);
      }
    }
    for (let f = 0; f < 2; f++) {
      const y0 = f * 2.7;
      p.rect(0, y0, tileW, 0.32, pal.band, 0.78); // losa pintada
      p.vgrad(0, y0 + 0.32, tileW, 0.06, mix(pal.band, g(0.2), 0.5), mix(pal.band, g(0.2), 0.0), 0.4);
      p.perBay(3.4, (bx) => {
        const cx = bx + 1.7;
        // pareja de ventanas con marco blanco y reja
        for (const dx of [-0.62, 0.62]) {
          const w = 0.95, x = cx + dx - w / 2, y = y0 + 0.95, h = 1.1;
          p.rect(x - 0.1, y - 0.12, w + 0.2, h + 0.3, pal.band, 0.66); // recuadro blanco
          windowUnit(p, x, y, w, h, { frame: g(0.14), glass: [0.3, 0.34, 0.38], mullion: true, bars: true });
          p.rect(x - 0.1, y + h + 0.05, w + 0.2, 0.1, pal.band, 0.8); // dintel
        }
        // mancha de humedad bajo las ventanas
        p.vgrad(cx - 1.4, y0 + 0.5, 2.8, 0.4, pal.brick, mix(pal.brick, g(0.15), 0.12), 0.48);
      });
    }
  },
};

// ---------------------------------------------------------------------------------------------------------------
// PLASTER: estuco liso con ventanas simples de escala real (casas y bloques sin rasgos propios).
// ---------------------------------------------------------------------------------------------------------------
const plaster: StyleDef = {
  id: "plaster", bays: 3, floors: 2, bayW: 3.2, floorH: 3.0, variants: 2, roughness: 0.95, metalness: 0, bump: 0.6, tinted: true,
  paint(p, variant) {
    const { tileW, tileH } = p;
    p.rect(0, 0, tileW, tileH, g(0.95), 0.5);
    p.noise(3200, 0.7, 1, 0.1);
    const glass: RGB = variant ? [0.3, 0.36, 0.42] : [0.2, 0.24, 0.3];
    for (let f = 0; f < 2; f++) {
      const y0 = f * 3.0;
      p.rect(0, y0, tileW, 0.2, g(0.9), 0.62); // línea de losa
      p.perBay(3.2, (bx) => {
        const cx = bx + 1.6;
        windowUnit(p, cx - 0.62, y0 + 0.85, 1.24, 1.3, { frame: g(0.94), glass, mullion: true, surround: g(0.99), surroundW: 0.07, sill: true });
      });
    }
  },
};

// ---------------------------------------------------------------------------------------------------------------
// MODERN: paneles de hormigón y ventanas corridas (oficinas, comercios, hospitales, torres).
// ---------------------------------------------------------------------------------------------------------------
const modern: StyleDef = {
  id: "modern", bays: 4, floors: 2, bayW: 3.0, floorH: 3.5, variants: 2, roughness: 0.6, metalness: 0.1, bump: 0.5, tinted: true,
  paint(p, variant) {
    const { tileW, tileH } = p;
    p.rect(0, 0, tileW, tileH, g(0.92), 0.5);
    p.noise(2000, 0.72, 1, 0.08);
    const glass: RGB = variant ? [0.36, 0.5, 0.6] : [0.24, 0.34, 0.44];
    for (let f = 0; f < 2; f++) {
      const y0 = f * 3.5;
      p.rect(0, y0, tileW, 0.36, g(0.98), 0.8); // canto de losa
      p.rect(0, y0 + 0.36, tileW, 0.5, g(0.8), 0.4); // antepecho
      p.perBay(3.0, (bx) => {
        p.vgrad(bx + 0.06, y0 + 0.86, 2.88, 1.95, mix(glass, g(0.8), 0.35), glass, 0.08);
        p.rect(bx - 0.03, y0 + 0.86, 0.06, 1.95, g(0.3), 0.6); // montante
        p.rect(bx + 1.47, y0 + 0.86, 0.04, 1.95, g(0.3), 0.55);
      });
      p.rect(0, y0 + 2.81, tileW, 0.05, g(0.3), 0.6);
    }
  },
};

export const STYLES: Record<FacadeStyleId, StyleDef> = { haussmann, brickblock, plaster, modern };

/** Clave de material para el agrupado de mallas: `fs-<estilo>-<variante>`. */
export const styleKey = (id: FacadeStyleId, variant: number) => `fs-${id}-${variant}`;
export const parseStyleKey = (k: string): { id: FacadeStyleId; variant: number } | null => {
  const m = /^fs-(haussmann|brickblock|plaster|modern)-(\d+)$/.exec(k);
  return m ? { id: m[1] as FacadeStyleId, variant: Number(m[2]) } : null;
};

const hashB = (b: BuildingFeature): number => {
  let h = 0x811c9dc5;
  for (const [x, z] of b.ring) {
    h ^= Math.round(x * 37) | 0; h = Math.imul(h, 16777619);
    h ^= Math.round(z * 37) | 0; h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
};

const COMMERCIAL = new Set(["office", "commercial", "retail", "hospital", "university", "school", "hotel", "civic", "public", "government"]);
const SKIP = new Set(["industrial", "warehouse", "garage", "garages", "shed", "hangar", "barn", "farm_auxiliary", "service", "roof", "carport", "greenhouse"]);

/**
 * Elige el estilo de fachada de un edificio sin material propio (Street View / IA no lo definieron).
 * Devuelve null para que se use el material heredado (industrial, cobertizos, ventanas desactivadas…).
 */
export function pickFacadeStyle(b: BuildingFeature): { id: FacadeStyleId; variant: number } | null {
  if (b.material || SKIP.has(b.kind) || b.height < 4.5) return null;
  const region = getRegion();
  const t = hashB(b);
  const h = b.height;
  const var2 = Math.floor(t * 997) % 2;
  if (COMMERCIAL.has(b.kind) && h >= 14 && !(region.facades.haussmann && h < 24)) return { id: "modern", variant: var2 };
  if (region.facades.haussmann && h >= 9) return { id: "haussmann", variant: var2 };
  if (region.facades.brickblock && !b.facade && h >= 7 && b.kind !== "house" && t > 0.18) return { id: "brickblock", variant: Math.floor(t * 811) % BRICKS.length };
  if (h > 40) return { id: "modern", variant: var2 };
  return { id: "plaster", variant: var2 };
}

// ---------------------------------------------------------------------------------------------------------------
// Texturas y materiales
// ---------------------------------------------------------------------------------------------------------------
function rngSeed(seed: number) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

const cache = new Map<string, { map: THREE.Texture; bump: THREE.Texture | null }>();
export const TEX_W = 1024;
export const TEX_H = 512;

/** Dibuja una variante en un canvas (también la usan las pruebas). */
export function paintStyle(canvas: HTMLCanvasElement, st: StyleDef, variant: number, mode: Mode): void {
  canvas.width = TEX_W;
  canvas.height = TEX_H;
  const ctx = canvas.getContext("2d")!;
  const p = new Painter(ctx, TEX_W, TEX_H, st.bays * st.bayW, st.floors * st.floorH, mode, rngSeed(1000 + variant * 7 + st.bays));
  st.paint(p, variant);
}

function textures(st: StyleDef, variant: number) {
  const key = `${st.id}:${variant}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const make = (mode: Mode) => {
    const c = document.createElement("canvas");
    paintStyle(c, st, variant, mode);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    // UV en "metros de estilo": una tesela mide (bays·bayW) × (floors·floorH)
    t.repeat.set(1 / (st.bays * st.bayW), 1 / (st.floors * st.floorH));
    if (mode === "color") t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  };
  const entry = { map: make("color"), bump: st.bump > 0 ? make("bump") : null };
  cache.set(key, entry);
  return entry;
}

export function createStyleMaterial(id: FacadeStyleId, variant: number): THREE.MeshStandardMaterial {
  const st = STYLES[id];
  const t = textures(st, variant);
  const params: THREE.MeshStandardMaterialParameters = {
    vertexColors: true,
    color: 0xffffff,
    map: t.map,
    roughness: st.roughness,
    metalness: st.metalness,
    flatShading: true,
  };
  if (t.bump) { params.bumpMap = t.bump; params.bumpScale = st.bump; }
  return new THREE.MeshStandardMaterial(params);
}

// ---------------------------------------------------------------------------------------------------------------
// UV de muros
// ---------------------------------------------------------------------------------------------------------------
export type WallFit = { floors: number; bays: number[] };

/**
 * Reescribe las UV de los muros de una extrusión (ExtrudeGeometry: tapas primero, luego un cuadrilátero = 6 vértices
 * por arista). Cada muro recibe un número ENTERO de vanos y la altura total un número ENTERO de plantas.
 * Muros muy cortos (< 1.4 m) apuntan a la esquina lisa de la tesela (sin ventana).
 */
export function fitWallUV(geo: THREE.BufferGeometry, baseY: number, height: number, st: StyleDef, floorH: number, bayW: number): WallFit | null {
  const pos = geo.getAttribute("position"), nrm = geo.getAttribute("normal");
  let uv = geo.getAttribute("uv") as THREE.BufferAttribute | undefined;
  if (!pos || !nrm) return null;
  if (!uv) { uv = new THREE.BufferAttribute(new Float32Array(pos.count * 2), 2); geo.setAttribute("uv", uv); }
  const floors = Math.max(1, Math.round(height / Math.max(2, floorH)));
  const tileW = st.bays * st.bayW, tileH = st.floors * st.floorH;
  // primer vértice de los muros (las tapas tienen normal ±Y y van antes)
  let start = 0;
  while (start < pos.count && Math.abs(nrm.getY(start)) > 0.5) start++;
  const bays: number[] = [];
  for (let i = start; i + 5 < pos.count; i += 6) {
    const nx = nrm.getX(i), nz = nrm.getZ(i);
    const nl = Math.hypot(nx, nz);
    if (nl < 0.5) continue;
    const dx = -nz / nl, dz = nx / nl;
    let mn = Infinity, mx = -Infinity;
    for (let k = 0; k < 6; k++) {
      const a = pos.getX(i + k) * dx + pos.getZ(i + k) * dz;
      if (a < mn) mn = a;
      if (a > mx) mx = a;
    }
    const len = mx - mn;
    const nb = len < 1.4 ? 0 : Math.max(1, Math.round(len / bayW));
    bays.push(nb);
    for (let k = 0; k < 6; k++) {
      const a = pos.getX(i + k) * dx + pos.getZ(i + k) * dz;
      const v = pos.getY(i + k) - baseY;
      if (nb === 0) { uv.setXY(i + k, 0.03 * tileW, 0.03 * tileH); continue; }
      uv.setXY(i + k, ((a - mn) / len) * nb * st.bayW, (v / Math.max(0.5, height)) * floors * st.floorH);
    }
  }
  uv.needsUpdate = true;
  return { floors, bays };
}

/** Altura de planta y ancho de vano a usar en un edificio (medidos en la foto o los de la región). */
export function facadeMeasures(b: BuildingFeature, st: StyleDef): { floorH: number; bayW: number } {
  const region = getRegion();
  const area = ringArea(b.ring);
  const floorH = b.floorH ?? (st.id === "modern" ? 3.5 : st.id === "haussmann" ? 3.3 : region.floorH);
  const bayW = b.winSpacing ?? (area < 60 ? st.bayW * 0.9 : st.bayW);
  return { floorH, bayW };
}
