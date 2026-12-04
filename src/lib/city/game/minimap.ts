/**
 * Minimapa estilo videojuego: se pinta UNA vez toda la ciudad (agua, cobertura, vías, edificios)
 * en un canvas y en cada fotograma solo se recorta/rota alrededor del jugador.
 */
import type { CityData } from "../core/types";

export type Minimap = {
  draw: (ctx: CanvasRenderingContext2D, size: number, x: number, z: number, headingDeg: number, radiusM: number, headingUp: boolean) => void;
};

const COVER_COLOR: Record<string, string> = {
  forest: "#5f8f56", wood: "#5f8f56", mangrove: "#4f8a68", shrub: "#8fae6c", grass: "#a9c58a",
  crop: "#d4cf9a", wetland: "#8fb8a8", barren: "#d9cdb0", sand: "#e7dcb5", urban: "#c9c6c0",
};
const ROAD_W: Record<string, number> = { motorway: 14, trunk: 12, primary: 10, secondary: 8, tertiary: 7, residential: 6, service: 4 };

export function createMinimap(city: CityData): Minimap {
  const ext = city.extent;
  const W = ext.maxX - ext.minX, D = ext.maxZ - ext.minZ;
  const S = 1400; // px del lado mayor
  const k = S / Math.max(W, D);
  const bg = document.createElement("canvas");
  bg.width = Math.max(2, Math.round(W * k));
  bg.height = Math.max(2, Math.round(D * k));
  const g = bg.getContext("2d")!;
  g.fillStyle = "#c9c6bc";
  g.fillRect(0, 0, bg.width, bg.height);
  const px = (x: number) => (x - ext.minX) * k;
  const pz = (z: number) => (z - ext.minZ) * k;
  const poly = (ring: [number, number][]) => {
    ring.forEach(([x, z], i) => (i ? g.lineTo(px(x), pz(z)) : g.moveTo(px(x), pz(z))));
    g.closePath();
  };

  for (const c of city.cover ?? []) {
    g.fillStyle = COVER_COLOR[c.subtype] ?? "#bcc6a8";
    g.beginPath();
    poly(c.ring);
    g.fill();
  }
  g.fillStyle = "#7fb2d9";
  for (const w of city.water ?? []) {
    g.beginPath();
    for (const r of w.rings) poly(r);
    g.fill("evenodd");
  }
  g.lineCap = "round";
  g.lineJoin = "round";
  const roads = (city.roads ?? []).filter((r) => r.cls !== "rail" && r.cls !== "steps");
  for (const pass of [0, 1]) {
    for (const r of roads) {
      const w = Math.max(2, (ROAD_W[r.cls] ?? (r.width || 4)) * k * (pass === 0 ? 1.5 : 1));
      g.strokeStyle = pass === 0 ? "#6d6d70" : r.tunnel ? "#cfcfd2" : "#f4f1e8";
      g.lineWidth = pass === 0 ? w : w * 0.7;
      g.beginPath();
      r.pts.forEach(([x, z], i) => (i ? g.lineTo(px(x), pz(z)) : g.moveTo(px(x), pz(z))));
      g.stroke();
    }
  }
  g.fillStyle = "#8d8a85";
  for (const b of city.buildings) {
    g.beginPath();
    poly(b.ring);
    g.fill();
  }

  return {
    draw(ctx, size, x, z, headingDeg, radiusM, headingUp) {
      const half = size / 2;
      const screenK = half / radiusM; // px de pantalla por metro
      ctx.save();
      ctx.clearRect(0, 0, size, size);
      ctx.beginPath();
      ctx.arc(half, half, half - 1, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = "#2a2f36";
      ctx.fillRect(0, 0, size, size);
      ctx.translate(half, half);
      if (headingUp) ctx.rotate((-headingDeg * Math.PI) / 180);
      ctx.scale(screenK / k, screenK / k);
      ctx.drawImage(bg, -px(x), -pz(z));
      ctx.restore();
      // aro + jugador
      ctx.save();
      ctx.translate(half, half);
      ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, half - 1, 0, Math.PI * 2);
      ctx.stroke();
      if (!headingUp) ctx.rotate((headingDeg * Math.PI) / 180);
      ctx.fillStyle = "#ffcc33";
      ctx.strokeStyle = "#1b1b1b";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, -7);
      ctx.lineTo(5, 6);
      ctx.lineTo(0, 3);
      ctx.lineTo(-5, 6);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      // N
      ctx.save();
      ctx.translate(half, half);
      if (headingUp) ctx.rotate((-headingDeg * Math.PI) / 180);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 10px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("N", 0, -half + 12);
      ctx.restore();
    },
  };
}
