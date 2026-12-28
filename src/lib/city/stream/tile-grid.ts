/** Teselas globales z/x/y (Web Mercator): la misma tesela siempre, sea cual sea el área elegida. */
export const TILE_Z = 15; // ~1,2 km en el ecuador, ~1 km a 33° de latitud
const M_PER_DEG = 111_320; // igual que core/geo.ts
const RAD = Math.PI / 180;

export type TileId = { z: number; x: number; y: number };
export type LonLat = { lon: number; lat: number };

export const tileKey = (t: TileId) => `${t.z}/${t.x}/${t.y}`;

export function tileAt({ lon, lat }: LonLat, z = TILE_Z): TileId {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2) * n);
  return { z, x: ((x % n) + n) % n, y: Math.min(n - 1, Math.max(0, y)) };
}

export function tileBBox({ z, x, y }: TileId) {
  const n = 2 ** z;
  const lat = (row: number) => Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / n))) / RAD;
  return { minLon: (x / n) * 360 - 180, maxLon: ((x + 1) / n) * 360 - 180, minLat: lat(y + 1), maxLat: lat(y) };
}

/**
 * Dónde colocar el THREE.Group de una tesela construida con su propio centro como origen.
 * scaleX compensa que cada tesela proyecta con el coseno de SU latitud; sin él aparecen grietas.
 */
export function tilePlacement(t: TileId, world: LonLat) {
  const b = tileBBox(t);
  const lon = (b.minLon + b.maxLon) / 2, lat = (b.minLat + b.maxLat) / 2;
  const k = Math.cos(world.lat * RAD);
  return {
    x: (lon - world.lon) * M_PER_DEG * k,
    z: (world.lat - lat) * M_PER_DEG,
    scaleX: k / Math.cos(lat * RAD),
  };
}

/** Distancia en metros desde un punto al borde más cercano de la tesela (0 si está dentro). */
export function tileDistance(t: TileId, p: LonLat) {
  const b = tileBBox(t);
  const dLon = Math.max(b.minLon - p.lon, 0, p.lon - b.maxLon);
  const dLat = Math.max(b.minLat - p.lat, 0, p.lat - b.maxLat);
  return Math.hypot(dLon * M_PER_DEG * Math.cos(p.lat * RAD), dLat * M_PER_DEG);
}
