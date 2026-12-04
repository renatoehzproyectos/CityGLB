/**
 * «Game pack»: la ciudad generada como capas separadas que cualquier motor (Unreal, Unity, Godot, Cesium…)
 * puede importar, en vez de un único .glb. Todo en un .zip:
 *   heightmap.png / heightmap.r16  terreno 16 bits
 *   buildings.geojson              huellas (WGS84) + altura, uso, techo, material, color
 *   roads.geojson                  vías (WGS84) + clase, ancho, puente, túnel
 *   trees.json, water.geojson      puntos de árboles y polígonos de agua
 *   meta.json, README.md           convenciones de coordenadas y cómo decodificar la altura
 */
import type { CityData } from "../core/types";
import type { HeightGrid } from "../terrain/elevation";
import { sampleHeight } from "../terrain/elevation";
import { unproject } from "../core/geo";

// ---------------------------------------------------------------- ZIP (sin compresión)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export type ZipEntry = { name: string; data: Uint8Array };

export function makeZip(entries: ZipEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const crc = crc32(e.data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true); // nombres UTF-8
    lh.setUint16(8, 0, true); // almacenado
    lh.setUint32(14, crc, true);
    lh.setUint32(18, e.data.length, true);
    lh.setUint32(22, e.data.length, true);
    lh.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(lh.buffer), name, e.data);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, e.data.length, true);
    ch.setUint32(24, e.data.length, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + e.data.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of all) { out.set(c, p); p += c.length; }
  return out;
}

// ---------------------------------------------------------------- PNG 16 bits (gris)
async function zlibDeflate(raw: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "undefined") return null;
  try {
    const stream = new Blob([raw as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}


async function encodePng16(w: number, h: number, px: Uint16Array): Promise<Uint8Array | null> {
  const stride = w * 2 + 1;
  const raw = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0; // filtro «None»
    for (let x = 0; x < w; x++) {
      const v = px[y * w + x];
      raw[y * stride + 1 + x * 2] = v >> 8; // PNG es big-endian
      raw[y * stride + 2 + x * 2] = v & 255;
    }
  }
  const idat = await zlibDeflate(raw);
  if (!idat) return null;
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, w);
  idv.setUint32(4, h);
  ihdr[8] = 16; // bits
  ihdr[9] = 0; // gris
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of parts) { out.set(c, p); p += c.length; }
  return out;
}

// ---------------------------------------------------------------- contenido
const hex = (c?: [number, number, number]) =>
  c ? "#" + c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0")).join("") : null;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const r2 = (n: number) => Math.round(n * 100) / 100;

export type GamePackOptions = { heightmapSize?: number; sceneTreePoints?: { x: number; z: number; r: number }[] };

export async function buildGamePack(city: CityData, grid: HeightGrid | null | undefined, opts: GamePackOptions = {}): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const json = (v: unknown) => enc.encode(JSON.stringify(v));
  const { lon: oLon, lat: oLat } = city.origin;
  const ll = (x: number, z: number): [number, number] => {
    const [lo, la] = unproject(x, z, oLon, oLat);
    return [r6(lo), r6(la)];
  };
  const ext = city.extent;
  const files: ZipEntry[] = [];

  // --- terreno
  let hm: { size: number; minH: number; maxH: number; png: boolean } | null = null;
  if (grid) {
    const N = opts.heightmapSize ?? 1025;
    const vals = new Float32Array(N * N);
    let mn = Infinity, mx = -Infinity;
    for (let j = 0; j < N; j++) {
      const z = ext.minZ + ((ext.maxZ - ext.minZ) * j) / (N - 1); // fila 0 = norte
      for (let i = 0; i < N; i++) {
        const x = ext.minX + ((ext.maxX - ext.minX) * i) / (N - 1);
        const h = sampleHeight(grid, x, -z); // z de la escena = sur; la malla usa norte
        vals[j * N + i] = h;
        if (h < mn) mn = h;
        if (h > mx) mx = h;
      }
    }
    const range = Math.max(1e-6, mx - mn);
    const px = new Uint16Array(N * N);
    for (let k = 0; k < px.length; k++) px[k] = Math.round(((vals[k] - mn) / range) * 65535);
    const raw = new Uint8Array(px.length * 2);
    const dv = new DataView(raw.buffer);
    for (let k = 0; k < px.length; k++) dv.setUint16(k * 2, px[k], true);
    files.push({ name: "heightmap.r16", data: raw });
    const png = await encodePng16(N, N, px);
    if (png) files.push({ name: "heightmap.png", data: png });
    hm = { size: N, minH: r2(mn), maxH: r2(mx), png: Boolean(png) };
  }

  // --- edificios
  files.push({
    name: "buildings.geojson",
    data: json({
      type: "FeatureCollection",
      features: city.buildings.map((b, i) => ({
        type: "Feature",
        properties: {
          id: i,
          height_m: r2(b.height),
          height_known: Boolean(b.heightKnown),
          kind: b.kind,
          roof_shape: b.roof?.shape ?? null,
          material: b.material ?? null,
          facade_color: hex(b.facade as [number, number, number] | undefined),
          ai_estimated: Boolean(b.ai),
        },
        geometry: {
          type: "Polygon",
          coordinates: [b.ring, ...(b.holes ?? [])].map((r) => {
            const c = r.map(([x, z]) => ll(x, z));
            const f = c[0], l = c[c.length - 1];
            if (f[0] !== l[0] || f[1] !== l[1]) c.push(f);
            return c;
          }),
        },
      })),
    }),
  });

  // --- vías
  files.push({
    name: "roads.geojson",
    data: json({
      type: "FeatureCollection",
      features: (city.roads ?? []).map((r, i) => ({
        type: "Feature",
        properties: { id: i, class: r.cls, width_m: r2(r.width), bridge: r.bridge, tunnel: r.tunnel },
        geometry: { type: "LineString", coordinates: r.pts.map(([x, z]) => ll(x, z)) },
      })),
    }),
  });

  // --- agua
  files.push({
    name: "water.geojson",
    data: json({
      type: "FeatureCollection",
      features: (city.water ?? []).map((w, i) => ({
        type: "Feature",
        properties: { id: i, subtype: w.subtype },
        geometry: {
          type: "Polygon",
          coordinates: w.rings.map((r) => {
            const c = r.map(([x, z]) => ll(x, z));
            const f = c[0], l = c[c.length - 1];
            if (f[0] !== l[0] || f[1] !== l[1]) c.push(f);
            return c;
          }),
        },
      })),
    }),
  });

  // --- árboles (los de la escena si se pasan; si no, los de OSM)
  const trees = (opts.sceneTreePoints?.length ? opts.sceneTreePoints : (city.osmTrees ?? []).map(([x, z]) => ({ x, z, r: 3 }))).map((t) => {
    const [lon, lat] = ll(t.x, t.z);
    return { x: r2(t.x), z: r2(t.z), lon, lat, y: grid ? r2(sampleHeight(grid, t.x, -t.z)) : null, crown_radius_m: r2(t.r) };
  });
  files.push({ name: "trees.json", data: json({ count: trees.length, trees }) });

  const meta = {
    generator: "CityGLB game pack v1",
    place: city.placeName,
    origin: { lon: oLon, lat: oLat },
    bbox: city.bbox,
    local_extent_m: ext,
    coordinates:
      "Local metros respecto al origen: x = este, y = arriba, z = SUR (como Three.js/glTF). Los GeoJSON van en WGS84 (lon, lat).",
    heightmap: hm && {
      files: hm.png ? ["heightmap.png (PNG 16 bits)", "heightmap.r16 (raw little-endian)"] : ["heightmap.r16 (raw little-endian)"],
      size_px: hm.size,
      row_0: "norte",
      meters_per_pixel_x: r2((ext.maxX - ext.minX) / (hm.size - 1)),
      meters_per_pixel_z: r2((ext.maxZ - ext.minZ) / (hm.size - 1)),
      min_height_m: hm.minH,
      max_height_m: hm.maxH,
      decode: "altura_m = min_height_m + valor / 65535 * (max_height_m - min_height_m)",
    },
    counts: { buildings: city.buildings.length, roads: city.roads?.length ?? 0, water: city.water?.length ?? 0, trees: trees.length },
    attribution: [
      "Edificios, agua, vías y cobertura: Overture Maps Foundation (ODbL / CDLA según capa) y © colaboradores de OpenStreetMap (ODbL).",
      "Elevación: Terrain Tiles (Mapzen/Terrarium) sobre fuentes abiertas.",
      "Colores de fachada de calle: Mapillary (CC BY-SA 4.0), si se usaron.",
      "Atribución obligatoria al redistribuir estos datos.",
    ],
  };
  files.push({ name: "meta.json", data: json(meta) });
  files.push({
    name: "README.md",
    data: enc.encode(
      `# CityGLB game pack — ${city.placeName}\n\n` +
        `Capas separadas para importar en un motor de juego.\n\n` +
        `- **heightmap.png / heightmap.r16** — terreno 16 bits. Decodifica con \`meta.json → heightmap.decode\`.\n` +
        `  Unreal: importa el .r16 como Landscape (escala Z según min/max). Unity: Terrain → Import Raw (16 bit, Windows byte order).\n` +
        `- **buildings.geojson** — huella, altura, uso, forma de techo, material y color de fachada por edificio.\n` +
        `- **roads.geojson** — vías con clase, ancho, puente/túnel (para splines, tráfico, navmesh).\n` +
        `- **trees.json** — posición y radio de copa (instanciar prefabs).\n` +
        `- **water.geojson** — polígonos de agua.\n` +
        `- **meta.json** — origen, extensión, convención de ejes y atribuciones.\n\n` +
        `Ejes locales: x este, y arriba, z sur. En Unreal (x adelante, y derecha, z arriba) usa (x_ue, y_ue, z_ue) = (−z, x, y)·100.\n\n` +
        `Atribución: Overture Maps / OpenStreetMap (ODbL), Mapillary (CC BY-SA) donde aplique.\n`,
    ),
  });
  return makeZip(files);
}
