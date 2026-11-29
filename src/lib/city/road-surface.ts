/**
 * Calzadas 3D procedurales (reemplazan a las "cintas" con foto satelital).
 *
 *  · Calzada: superficie PLANA de lado a lado (perfil = el de flatten.ts), con material según la superficie real
 *    (asfalto, hormigón, adoquín, ripio, tierra) y desfase vertical por jerarquía para que, en un cruce, la vía mayor
 *    cubra a la menor sin parpadeo (z-fighting).
 *  · Marcas viales como geometría: eje (continuo / doble / discontinuo), bordes y divisiones de carril; pasos de cebra.
 *  · Aceras con bordillo (altura 14 cm) a ambos lados cuando la clase lo pide; se interrumpen donde cruza otra calle
 *    (rebaje de esquina) y no se generan si el mapa ya trae la acera como vía propia.
 *  · Sendas (peatonales, ciclovías, caminos, escaleras): siguen el terreno, y junto a una calle toman la cota de su acera.
 *  · Taludes de tierra bajo el borde (con la foto del terreno) para que no se vea el aire en rellenos.
 */
import * as THREE from "three";
import type { RoadProfile } from "./flatten";
import type { RoadFeature } from "./types";
import { buildRibbons, type RibbonResult } from "./ribbons";
import { frames, miterScale, paintRoad, zebra, type QuadSink, type V3 } from "./road-marks";
import { CURB_H, isCarriageway, pathStyle, rankBias, roadSpec, type RGB, type RoadSpec } from "./road-spec";

type Extent = { minX: number; maxX: number; minZ: number; maxZ: number };
const CELL = 24;

// ---------- texturas procedurales (solo con DOM; en pruebas sin navegador quedan en null) ----------
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}
function makeTex(draw: (g: CanvasRenderingContext2D, N: number, r: () => number) => void, seed: number): THREE.Texture | null {
  if (typeof document === "undefined") return null;
  const N = 256, c = document.createElement("canvas");
  c.width = c.height = N;
  const g = c.getContext("2d");
  if (!g) return null;
  draw(g, N, rng(seed));
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
const grain = (g: CanvasRenderingContext2D, N: number, r: () => number, count: number, lo: number, hi: number, size: number) => {
  for (let i = 0; i < count; i++) {
    const v = Math.floor(lo + r() * (hi - lo));
    g.fillStyle = `rgba(${v},${v},${v},${0.25 + r() * 0.5})`;
    const s = 0.6 + r() * size, x = r() * N, y = r() * N;
    g.fillRect(x, y, s, s);
    // envuelve en los bordes para que el mosaico sea continuo
    if (x + s > N) g.fillRect(x - N, y, s, s);
    if (y + s > N) g.fillRect(x, y - N, s, s);
  }
};
const texAsphalt = () => makeTex((g, N, r) => {
  g.fillStyle = "#d4d4d4"; g.fillRect(0, 0, N, N);
  grain(g, N, r, 5200, 140, 255, 1.6); grain(g, N, r, 3200, 90, 170, 1.4);
  g.strokeStyle = "rgba(90,90,90,0.35)"; g.lineWidth = 0.8; // grietas finas
  for (let k = 0; k < 4; k++) { g.beginPath(); let x = r() * N, y = r() * N; g.moveTo(x, y); for (let j = 0; j < 6; j++) { x += (r() - 0.5) * 34; y += (r() - 0.5) * 34; g.lineTo(x, y); } g.stroke(); }
}, 11);
const texPaving = () => makeTex((g, N, r) => {
  g.fillStyle = "#8a8a8a"; g.fillRect(0, 0, N, N);
  const R = 8, B = N / R; // 8 filas de adoquines, alternadas
  for (let row = 0; row < R; row++) {
    const cols = 6, w = N / cols;
    for (let c = 0; c < cols; c++) {
      const v = 165 + Math.floor(r() * 70), x = c * w + (row % 2 ? w / 2 : 0);
      g.fillStyle = `rgb(${v},${v - 3},${v - 8})`;
      g.fillRect(x + 1.5, row * B + 1.5, w - 3, B - 3);
      if (x + w > N) g.fillRect(x - N + 1.5, row * B + 1.5, w - 3, B - 3);
    }
  }
}, 23);
const texWalk = () => makeTex((g, N, r) => {
  g.fillStyle = "#cfcfcf"; g.fillRect(0, 0, N, N);
  const k = 4, s = N / k; // losetas
  for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) {
    const v = 200 + Math.floor(r() * 40);
    g.fillStyle = `rgb(${v},${v},${v - 4})`; g.fillRect(i * s + 1, j * s + 1, s - 2, s - 2);
  }
  grain(g, N, r, 1800, 150, 240, 1.2);
}, 37);
const texLoose = () => makeTex((g, N, r) => {
  g.fillStyle = "#c8c0b4"; g.fillRect(0, 0, N, N);
  grain(g, N, r, 6000, 120, 255, 2.4); grain(g, N, r, 2200, 70, 150, 3.2);
}, 41);

// ---------- acumuladores de geometría ----------
class Bucket {
  pos: number[] = []; col: number[] = []; uv: number[] = []; idx: number[] = [];
  constructor(readonly tile: number) {}
  vert(x: number, y: number, z: number, c: RGB): number {
    const i = this.pos.length / 3;
    this.pos.push(x, y, z); this.col.push(c[0], c[1], c[2]); this.uv.push(x / this.tile, z / this.tile);
    return i;
  }
  quad(a: V3, b: V3, c: V3, d: V3, k: RGB) {
    const i = this.vert(...a, k); this.vert(...b, k); this.vert(...c, k); this.vert(...d, k);
    this.idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
  }
  get empty() { return this.idx.length === 0; }
  mesh(name: string, mat: THREE.Material, shadow = true): THREE.Mesh {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(this.col, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(this.uv, 2));
    geo.setIndex(this.idx);
    geo.computeVertexNormals();
    const m = new THREE.Mesh(geo, mat);
    m.name = name; m.receiveShadow = shadow;
    return m;
  }
}

const hash01 = (n: number) => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
const shade = (c: RGB, k: number): RGB => [c[0] * k, c[1] * k, c[2] * k];

type Seg = { ax: number; az: number; ay: number; bx: number; bz: number; by: number; half: number; pi: number };

export type RoadSurfaceOpts = {
  /** altura del suelo para senderos y taludes */
  groundAt?: ((x: number, z: number) => number) | null;
};

export function buildRoadSurfaces(
  profiles: RoadProfile[],
  roads: RoadFeature[],
  extent: Extent,
  terrainMat: THREE.Material,
  groundAt: ((x: number, z: number) => number) | null,
): RibbonResult | null {
  if (!profiles.length) return null;
  const specs: RoadSpec[] = profiles.map((p) => roadSpec(p.cls, p.sub, p.surface, p.width));
  const jit = (pi: number) => hash01(pi + 1) * 0.006; // evita coplanaridad entre vías del mismo rango
  const biasOf = (pi: number) => rankBias(specs[pi].rank) + jit(pi);

  // índice espacial de calzadas (segmento con cota final = perfil + desfase)
  const index = new Map<string, Seg[]>();
  const put = (s: Seg, pad: number) => {
    const i0 = Math.floor((Math.min(s.ax, s.bx) - pad) / CELL), i1 = Math.floor((Math.max(s.ax, s.bx) + pad) / CELL);
    const j0 = Math.floor((Math.min(s.az, s.bz) - pad) / CELL), j1 = Math.floor((Math.max(s.az, s.bz) + pad) / CELL);
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      const k = `${i},${j}`, a = index.get(k);
      if (a) a.push(s); else index.set(k, [s]);
    }
  };
  profiles.forEach((pr, pi) => {
    const b = biasOf(pi), half = pr.width / 2;
    for (let i = 0; i < pr.pts.length - 1; i++) {
      put({ ax: pr.pts[i][0], az: pr.pts[i][1], ay: pr.y[i] + b, bx: pr.pts[i + 1][0], bz: pr.pts[i + 1][1], by: pr.y[i + 1] + b, half, pi }, half + 5);
    }
  });
  /** calzada más cercana (por holgura al borde) que no sea `skip`; `dist` = distancia al eje */
  const nearestRoad = (x: number, z: number, reach: number, skip = -1): { y: number; dist: number; half: number; pi: number } | null => {
    const list = index.get(`${Math.floor(x / CELL)},${Math.floor(z / CELL)}`);
    if (!list) return null;
    let best: { y: number; dist: number; half: number; pi: number } | null = null, bs = Infinity;
    for (const s of list) {
      if (s.pi === skip) continue;
      const dx = s.bx - s.ax, dz = s.bz - s.az, l2 = dx * dx + dz * dz;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / l2)) : 0;
      const d = Math.hypot(x - (s.ax + dx * t), z - (s.az + dz * t)), slack = d - s.half;
      if (slack <= reach && slack < bs) { bs = slack; best = { y: s.ay + (s.by - s.ay) * t, dist: d, half: s.half, pi: s.pi }; }
    }
    return best;
  };
  const insideRoad = (x: number, z: number, margin: number, skip = -1) => {
    const n = nearestRoad(x, z, margin, skip);
    return !!n && n.dist <= n.half + margin;
  };

  // índice de aceras mapeadas (vías propias): si ya existe una al lado, no se genera otra
  const walkIdx = new Map<string, [number, number, number, number][]>();
  const WCELL = 16;
  const mappedWalks = roads.filter((r) => !r.bridge && !r.tunnel && (r.sub === "sidewalk" || r.cls === "sidewalk" || r.cls === "footway" || r.cls === "cycleway") && r.sub !== "crosswalk");
  for (const r of mappedWalks) for (let i = 0; i < r.pts.length - 1; i++) {
    const s: [number, number, number, number] = [r.pts[i][0], r.pts[i][1], r.pts[i + 1][0], r.pts[i + 1][1]];
    const i0 = Math.floor((Math.min(s[0], s[2]) - 3) / WCELL), i1 = Math.floor((Math.max(s[0], s[2]) + 3) / WCELL);
    const j0 = Math.floor((Math.min(s[1], s[3]) - 3) / WCELL), j1 = Math.floor((Math.max(s[1], s[3]) + 3) / WCELL);
    for (let a = i0; a <= i1; a++) for (let b = j0; b <= j1; b++) { const k = `${a},${b}`, l = walkIdx.get(k); if (l) l.push(s); else walkIdx.set(k, [s]); }
  }
  const nearMappedWalk = (x: number, z: number, d: number) => {
    for (const s of walkIdx.get(`${Math.floor(x / WCELL)},${Math.floor(z / WCELL)}`) ?? []) {
      const dx = s[2] - s[0], dz = s[3] - s[1], l2 = dx * dx + dz * dz;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - s[0]) * dx + (z - s[1]) * dz) / l2)) : 0;
      if (Math.hypot(x - (s[0] + dx * t), z - (s[1] + dz * t)) <= d) return true;
    }
    return false;
  };

  const smooth = new Bucket(8), paving = new Bucket(4), loose = new Bucket(6), walk = new Bucket(4.8), marks = new Bucket(4);
  const markQuad: QuadSink = (a, b, c, d, k) => marks.quad(a, b, c, d, k);
  const bucketFor = (s: RoadSpec) => (s.surface === "paving" ? paving : s.surface === "gravel" || s.surface === "dirt" ? loose : smooth);
  const CURB: RGB = [0.7, 0.69, 0.67];
  let count = 0, sidewalks = 0;

  profiles.forEach((pr, pi) => {
    const spec = specs[pi], n = pr.pts.length, half = pr.width / 2, bias = biasOf(pi);
    if (n < 2) return;
    const yy = (i: number) => pr.y[i] + bias;
    const B = bucketFor(spec);
    const tone = 0.9 + hash01(pi * 3.7) * 0.2;
    const baseCol = shade(spec.color, tone);

    // vértices de borde con inglete
    const L: V3[] = [], R: V3[] = [];
    const F = frames(pr.pts, yy);
    for (let i = 0; i < n; i++) {
      const m = miterScale(pr.pts, i), f = F[i];
      L.push([f.x - f.nx * half * m, f.y, f.z - f.nz * half * m]);
      R.push([f.x + f.nx * half * m, f.y, f.z + f.nz * half * m]);
    }
    for (let i = 0; i < n - 1; i++) B.quad(L[i], R[i], R[i + 1], L[i + 1], baseCol);

    // marcas viales
    paintRoad(pr.pts, yy, spec, { half, lift: 0.012 }, markQuad);

    // aceras y bordillos
    if (spec.sidewalk > 0) {
      for (const sd of [-1, 1] as const) {
        const edge = (i: number, off: number, y: number): V3 => {
          const m = miterScale(pr.pts, i), f = F[i];
          return [f.x + f.nx * off * m * sd, y, f.z + f.nz * off * m * sd];
        };
        const top = (i: number) => yy(i) + CURB_H;
        const mid = (i: number): [number, number] => { const e = edge(i, half + spec.sidewalk / 2, 0); return [e[0], e[2]]; };
        for (let i = 0; i < n - 1; i++) {
          const [mx0, mz0] = mid(i), [mx1, mz1] = mid(i + 1);
          // hueco en el cruce con otra calle (rebaje) y no duplicar una acera ya mapeada
          if (insideRoad(mx0, mz0, 0.4, pi) || insideRoad(mx1, mz1, 0.4, pi)) continue;
          if (nearMappedWalk(mx0, mz0, 1.6) || nearMappedWalk(mx1, mz1, 1.6)) continue;
          const o0 = half, o1 = half + spec.sidewalk;
          const sc = shade([0.78, 0.77, 0.74], 0.94 + hash01(pi * 9 + i) * 0.1);
          const a0 = edge(i, o0, top(i)), a1 = edge(i, o1, top(i)), b1 = edge(i + 1, o1, top(i + 1)), b0 = edge(i + 1, o0, top(i + 1));
          if (sd > 0) walk.quad(a0, a1, b1, b0, sc); else walk.quad(a1, a0, b0, b1, sc);
          // cara del bordillo (mira hacia la calzada)
          const c0 = edge(i, o0, yy(i)), c1 = edge(i + 1, o0, yy(i + 1)), t0 = edge(i, o0, top(i)), t1 = edge(i + 1, o0, top(i + 1));
          if (sd > 0) walk.quad(c0, t0, t1, c1, CURB); else walk.quad(c0, c1, t1, t0, CURB);
          // canto exterior (cae hasta el talud)
          const e0 = edge(i, o1, top(i)), e1 = edge(i + 1, o1, top(i + 1)), g0 = edge(i, o1, top(i) - 0.35), g1 = edge(i + 1, o1, top(i + 1) - 0.35);
          if (sd > 0) walk.quad(e0, g0, g1, e1, CURB); else walk.quad(e0, e1, g1, g0, CURB);
          sidewalks++;
        }
      }
    }
    count++;
  });

  // ---------- sendas y pasos de cebra (vías mapeadas que no son calzada) ----------
  const ground = groundAt ?? (() => 0);
  /** cota de una senda en (x,z): sobre la acera si está junto a una calle, si no sobre el terreno */
  const pathY = (x: number, z: number, lift: number): number | null => {
    const near = nearestRoad(x, z, 3.5);
    const g = ground(x, z) + lift;
    if (!near) return g;
    if (near.dist < near.half - 0.05) return null; // dentro de la calzada: la senda se interrumpe
    const w = 1 - Math.min(1, Math.max(0, (near.dist - near.half - 1.2) / 2.3)); // 1 junto al borde → 0 a 3.5 m
    return g + (near.y + CURB_H + 0.01 - g) * w * w * (3 - 2 * w);
  };
  const roadTop = (x: number, z: number): number | null => {
    const n = nearestRoad(x, z, 0);
    return n && n.dist <= n.half ? n.y : null;
  };
  for (const r of roads) {
    if (r.bridge || r.tunnel || r.cls === "rail" || r.pts.length < 2) continue;
    if (r.sub === "crosswalk" || r.cls === "crosswalk") {
      for (let i = 0; i < r.pts.length - 1; i++) zebra(r.pts[i], r.pts[i + 1], roadTop, 3, 0.012, markQuad);
      continue;
    }
    if (isCarriageway(r.cls)) continue;
    const st = pathStyle(r.cls, r.sub, r.surface);
    const half = (r.realWidth ? Math.min(3, r.realWidth) : st.width) / 2;
    const step = st.kind === "steps" ? 0.45 : 2;
    const S: [number, number][] = [];
    for (let k = 0; k < r.pts.length - 1; k++) {
      const [ax, az] = r.pts[k], [bx, bz] = r.pts[k + 1], l = Math.hypot(bx - ax, bz - az);
      for (let d = 0; d < l; d += step) S.push([ax + ((bx - ax) * d) / l, az + ((bz - az) * d) / l]);
    }
    S.push(r.pts[r.pts.length - 1]);
    if (S.length < 2) continue;
    const Y = S.map(([x, z]) => pathY(x, z, st.lift));
    const bucket = st.kind === "path" && st.color[2] <= 0.3 ? loose : walk;
    const fr = frames(S, (i) => Y[i] ?? 0);
    for (let i = 0; i < S.length - 1; i++) {
      if (Y[i] === null || Y[i + 1] === null) continue;
      const a = fr[i], b = fr[i + 1];
      const stripe = st.kind === "steps" ? (i % 2 ? 0.88 : 1.05) : 0.96 + hash01(i * 1.3) * 0.08;
      const col = shade(st.color, stripe);
      bucket.quad([a.x - a.nx * half, a.y, a.z - a.nz * half], [a.x + a.nx * half, a.y, a.z + a.nz * half], [b.x + b.nx * half, b.y, b.z + b.nz * half], [b.x - b.nx * half, b.y, b.z - b.nz * half], col);
    }
  }

  // ---------- meshes ----------
  const group = new THREE.Group();
  group.name = "road_ribbons";
  const std = (map: THREE.Texture | null, rough: number, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) =>
    new THREE.MeshStandardMaterial({ vertexColors: true, ...(map ? { map } : {}), roughness: rough, metalness: 0.02, ...extra });
  const poly = { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 };
  const add = (b: Bucket, name: string, mat: THREE.Material) => { if (!b.empty) group.add(b.mesh(name, mat)); };
  add(smooth, "road_asphalt", std(texAsphalt(), 0.92, poly));
  add(paving, "road_paving", std(texPaving(), 0.88, poly));
  add(loose, "road_unpaved", std(texLoose(), 1, poly));
  add(walk, "road_sidewalks", std(texWalk(), 0.9, { side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
  add(marks, "road_markings", std(null, 0.55, { polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }));

  // taludes: mismo código de siempre, pero solo la falda (la calzada ya está arriba)
  const skirts = buildRibbons(profiles, extent, terrainMat, groundAt, {
    skirtsOnly: true,
    extra: (_pr, pi) => {
      const s = specs[pi];
      return { half: s.sidewalk > 0 ? s.sidewalk : 0.15, lift: biasOf(pi) + (s.sidewalk > 0 ? CURB_H : 0) };
    },
  });
  if (skirts) { const m = skirts.group.children[0]; if (m) { m.name = "road_skirts"; group.add(m); } }

  if (!group.children.length) return null;

  // cota de la calzada para el vehículo (incluye el desfase de jerarquía)
  const ribbonAt = (x: number, z: number): number | null => {
    const list = index.get(`${Math.floor(x / CELL)},${Math.floor(z / CELL)}`);
    if (!list) return null;
    let best: number | null = null;
    for (const s of list) {
      const dx = s.bx - s.ax, dz = s.bz - s.az, l2 = dx * dx + dz * dz;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / l2)) : 0;
      if (Math.hypot(x - (s.ax + dx * t), z - (s.az + dz * t)) <= s.half) {
        const y = s.ay + (s.by - s.ay) * t;
        if (best === null || y > best) best = y;
      }
    }
    return best;
  };
  group.userData.roadStats = { roads: count, sidewalkQuads: sidewalks };
  return { group, count, ribbonAt };
}
