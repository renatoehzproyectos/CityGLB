/**
 * Volcado COMPLETO de la ciudad generada a un único .txt (para diagnosticar errores de terreno sin
 * capturas de pantalla ni el .glb gigante). Nada se resume ni se recorta: malla de alturas final y
 * original, vías, perfiles de calzada nivelada, puentes, túneles, agua, cobertura, árboles, TODOS los
 * edificios, grafo de la escena 3D, diagnósticos del terreno y el log de depuración.
 *
 * Convenciones (las mismas que el .glb / Three.js):
 *   x = este (m), y = arriba (m), z = SUR (m) respecto al origen. Todas las "pts"/"ring" van como [x, z].
 *   HeightGrid: zs[j] es NORTE (positivo al norte). Para consultar el suelo en un punto [x, z] de
 *   feature se usa  sampleHeight(grid, x, -z).
 */
import { auditRoads } from "../roads/road-audit";
import * as THREE from "three";
import { cfg } from "../core/config";
import type { CityData } from "../core/types";
import type { CityMeshes } from "../scene/build-scene";
import { sampleHeight, type HeightGrid } from "../terrain/elevation";
import { DESPIKE_THRESHOLD_M } from "../terrain/despike";
import type { BridgeProfile } from "../roads/bridges";
import type { WaterDiag } from "../nature/water";
import { buildDebugReport } from "@/lib/debug-log";

const n1 = (v: number) => (Number.isFinite(v) ? (Math.round(v * 10) / 10).toString() : String(v));
const n2 = (v: number) => (Number.isFinite(v) ? (Math.round(v * 100) / 100).toString() : String(v));
const n3 = (v: number) => (Number.isFinite(v) ? (Math.round(v * 1000) / 1000).toString() : String(v));
const pts2 = (pts: ArrayLike<[number, number]>) => {
  const out: string[] = [];
  for (let i = 0; i < pts.length; i++) out.push(`${n2(pts[i][0])},${n2(pts[i][1])}`);
  return out.join(" ");
};
const json = (v: unknown) =>
  JSON.stringify(v, (_k, x) => {
    if (typeof x === "number") return Number.isFinite(x) ? Math.round(x * 1000) / 1000 : String(x);
    if (ArrayBuffer.isView(x)) return `[${(x as unknown as { length: number }).length} valores]`;
    return x;
  });

function groundAt(grid: HeightGrid | null | undefined, x: number, zFeat: number): number | null {
  if (!grid) return null;
  const h = sampleHeight(grid, x, -zFeat);
  return Number.isFinite(h) ? h : null;
}

function gridBlock(title: string, g: HeightGrid | null | undefined, out: string[]) {
  out.push("", `==== ${title} ====`);
  if (!g) {
    out.push("(no disponible)");
    return;
  }
  const { width: w, height: h, data, xs, zs } = g;
  let nan = 0, mn = Infinity, mx = -Infinity, sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) { nan++; continue; }
    if (v < mn) mn = v;
    if (v > mx) mx = v;
    sum += v;
  }
  out.push(`columnas=${w} filas=${h} celdas=${data.length} min=${n2(mn)} max=${n2(mx)} media=${n2(sum / Math.max(1, data.length - nan))} minH(campo)=${n2(g.minH)} maxH(campo)=${n2(g.maxH)} NaN/Inf=${nan}`);
  out.push(`origen lon=${g.originLon} lat=${g.originLat}`);
  out.push(`espaciado x: ${n2((xs[w - 1] - xs[0]) / Math.max(1, w - 1))} m   espaciado z: ${n2((zs[h - 1] - zs[0]) / Math.max(1, h - 1))} m`);
  out.push(`xs (este, m) [${w}]: ${Array.from(xs, n2).join(" ")}`);
  out.push(`zs (NORTE, m) [${h}]: ${Array.from(zs, n2).join(" ")}`);
  out.push(`Filas: "j=<fila> zNorte=<m>: valores de alturas (m) de izquierda=oeste a derecha=este"`);
  for (let j = 0; j < h; j++) {
    const row: string[] = new Array(w);
    for (let i = 0; i < w; i++) row[i] = n2(data[j * w + i]);
    out.push(`j=${j} zNorte=${n2(zs[j])}: ${row.join(" ")}`);
  }
}

/** Detecta pozos/picos, pendientes extremas y saltos entre celdas vecinas de la malla final. */
function terrainDiagnostics(g: HeightGrid | null | undefined, out: string[]) {
  out.push("", "==== DIAGNÓSTICO DEL TERRENO (malla final) ====");
  if (!g) { out.push("(sin malla de alturas: terreno plano)"); return; }
  const { width: w, height: h, data, xs, zs } = g;
  const dx = Math.abs((xs[w - 1] - xs[0]) / Math.max(1, w - 1)) || 1;
  const dz = Math.abs((zs[h - 1] - zs[0]) / Math.max(1, h - 1)) || 1;
  type Cell = { i: number; j: number; x: number; zNorth: number; zFeat: number; h: number; dev: number; slopeDeg: number };
  const spikes: Cell[] = [];
  const steep: Cell[] = [];
  const slopes: number[] = [];
  let nan = 0;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const v = data[j * w + i];
      if (!Number.isFinite(v)) { nan++; continue; }
      const L = data[j * w + Math.max(0, i - 1)], R = data[j * w + Math.min(w - 1, i + 1)];
      const U = data[Math.max(0, j - 1) * w + i], D = data[Math.min(h - 1, j + 1) * w + i];
      const gx = (R - L) / (dx * (i > 0 && i < w - 1 ? 2 : 1));
      const gz = (D - U) / (dz * (j > 0 && j < h - 1 ? 2 : 1));
      const slopeDeg = (Math.atan(Math.hypot(gx, gz)) * 180) / Math.PI;
      slopes.push(slopeDeg);
      const avg = (L + R + U + D) / 4;
      const dev = v - avg;
      const cell = { i, j, x: xs[i], zNorth: zs[j], zFeat: -zs[j], h: v, dev, slopeDeg };
      if (Math.abs(dev) >= 2.5) spikes.push(cell);
      if (slopeDeg >= 35) steep.push(cell);
    }
  }
  slopes.sort((a, b) => a - b);
  const pct = (p: number) => slopes[Math.min(slopes.length - 1, Math.floor(p * slopes.length))] ?? 0;
  out.push(`celdas con NaN/Inf: ${nan}`);
  out.push(`pendiente (°): mediana=${n1(pct(0.5))} p90=${n1(pct(0.9))} p99=${n1(pct(0.99))} máx=${n1(slopes[slopes.length - 1] ?? 0)}`);
  out.push(`celdas con pendiente ≥ 35°: ${steep.length}`);
  out.push(`celdas que difieren ≥ 2.5 m de la media de sus 4 vecinas (picos/pozos): ${spikes.length}`);
  spikes.sort((a, b) => Math.abs(b.dev) - Math.abs(a.dev));
  out.push(`TODOS los picos/pozos (i j x zFeat altura desviación pendiente°):`);
  for (const c of spikes) out.push(`  i=${c.i} j=${c.j} x=${n2(c.x)} zFeat=${n2(c.zFeat)} h=${n2(c.h)} dev=${n2(c.dev)} slope=${n1(c.slopeDeg)}`);
  steep.sort((a, b) => b.slopeDeg - a.slopeDeg);
  out.push(`TODAS las celdas con pendiente ≥ 35° (i j x zFeat altura pendiente°):`);
  for (const c of steep) out.push(`  i=${c.i} j=${c.j} x=${n2(c.x)} zFeat=${n2(c.zFeat)} h=${n2(c.h)} slope=${n1(c.slopeDeg)}`);
}

function diffBlock(raw: HeightGrid | null | undefined, fin: HeightGrid | null | undefined, out: string[]) {
  out.push("", "==== DIFERENCIA (final − original DEM), muestreada en los nodos de la malla ORIGINAL ====");
  if (!raw || !fin) { out.push("(falta alguna de las dos mallas)"); return; }
  const { width: w, height: h, xs, zs } = raw;
  let mn = Infinity, mx = -Infinity, sum = 0, cnt = 0;
  const rows: string[] = [];
  for (let j = 0; j < h; j++) {
    const row: string[] = new Array(w);
    for (let i = 0; i < w; i++) {
      const d = sampleHeight(fin, xs[i], zs[j]) - raw.data[j * w + i];
      row[i] = n2(d);
      if (Number.isFinite(d)) { mn = Math.min(mn, d); mx = Math.max(mx, d); sum += d; cnt++; }
    }
    rows.push(`j=${j} zNorte=${n2(zs[j])}: ${row.join(" ")}`);
  }
  out.push(`min=${n2(mn)} max=${n2(mx)} media=${n2(sum / Math.max(1, cnt))}`);
  out.push(...rows);
}

function sceneGraph(meshes: CityMeshes, out: string[]) {
  out.push("", "==== GRAFO DE LA ESCENA 3D (objetos, vértices, cajas) ====");
  const box = new THREE.Box3();
  meshes.group.updateWorldMatrix(true, true);
  meshes.group.traverse((o) => {
    const m = o as THREE.Mesh;
    const geo = m.geometry as THREE.BufferGeometry | undefined;
    let info = "";
    if (geo && geo.getAttribute("position")) {
      const pos = geo.getAttribute("position");
      let bad = 0;
      const arr = pos.array as ArrayLike<number>;
      for (let i = 0; i < arr.length; i++) if (!Number.isFinite(arr[i])) bad++;
      geo.computeBoundingBox();
      if (geo.boundingBox) {
        box.copy(geo.boundingBox);
        info = ` vértices=${pos.count} índices=${geo.index?.count ?? 0} valoresNoFinitos=${bad} min=(${n2(box.min.x)},${n2(box.min.y)},${n2(box.min.z)}) max=(${n2(box.max.x)},${n2(box.max.y)},${n2(box.max.z)})`;
      }
    }
    const inst = (o as THREE.InstancedMesh).isInstancedMesh ? ` instancias=${(o as THREE.InstancedMesh).count}` : "";
    const mat = Array.isArray(m.material) ? m.material[0] : m.material;
    const matInfo = mat ? ` material=${mat.type}${(mat as THREE.MeshStandardMaterial).map ? " conTextura" : ""}` : "";
    out.push(`${o.type} "${o.name}" visible=${o.visible}${inst}${info}${matInfo} pos=(${n2(o.position.x)},${n2(o.position.y)},${n2(o.position.z)})`);
  });
}


/**
 * PROBLEMAS DETECTADOS: chequeos geométricos sobre lo que REALMENTE se generó (perfil del tablero cada 3 m,
 * piezas de agua, túneles, calzadas). Cada línea lleva x,z locales para localizar el fallo en el visor.
 */
function problemsBlock(city: CityData, meshes: CityMeshes | null, grid: HeightGrid | null | undefined, dbg: CityMeshes["debug"] | undefined): string[] {
  const L: string[] = [];
  let total = 0;
  const flag = (s: string) => { L.push("  ⚠ " + s); total++; };

  // ---- puentes (perfil real)
  const profiles: BridgeProfile[] =
    ((meshes?.bridges as THREE.Group | undefined)?.children?.[0]?.userData?.profiles as BridgeProfile[] | undefined) ?? [];
  L.push(`[PUENTES] perfiles reales analizados: ${profiles.length}  (enterrado = terreno por encima de la cara inferior del tablero; flotante = tablero a más de 12 m del suelo SIN pilas posibles no se distingue de viaducto, se informa la altura)`);
  for (const p of profiles) {
    const n = p.P.length;
    let buriedM = 0, maxPen = 0, maxH = 0, maxSlope = 0, worst = 0, hMid = 0;
    let totalLen = 0;
    for (let i = 0; i < n; i++) {
      const seg = i < n - 1 ? Math.hypot(p.P[i + 1][0] - p.P[i][0], p.P[i + 1][1] - p.P[i][1]) : 0;
      totalLen += seg;
      const under = p.deck[i] - p.th;
      const pen = p.ground[i] - under; // >0: el terreno sube por encima de la cara inferior
      if (i > 0 && i < n - 1 && pen > 0.3) buriedM += seg;
      if (i > 0 && i < n - 1 && pen > maxPen) { maxPen = pen; worst = i; }
      const h = p.deck[i] - p.ground[i];
      if (h > maxH) { maxH = h; hMid = i; }
      if (i < n - 1 && seg > 0) maxSlope = Math.max(maxSlope, (Math.atan2(Math.abs(p.deck[i + 1] - p.deck[i]), seg) * 180) / Math.PI);
    }
    const why: string[] = [];
    if (maxPen > 1.5) why.push(`terreno atraviesa el tablero hasta ${n1(maxPen)} m (${n1(buriedM)} m de largo) cerca de x=${n1(p.P[worst][0])} z=${n1(p.P[worst][1])}`);
    if (maxH > 12 && totalLen < 60) why.push(`tablero a ${n1(maxH)} m del suelo en solo ${n1(totalLen)} m de largo (rampa/tablón) cerca de x=${n1(p.P[hMid][0])} z=${n1(p.P[hMid][1])}`);
    const forced = totalLen > 0 ? (Math.atan2(Math.abs(p.deck[n - 1] - p.deck[0]), totalLen) * 180) / Math.PI : 0; // desnivel inevitable entre estribos
    if (maxSlope > Math.max(12, forced * 1.5 + 6)) why.push(`pendiente del tablero ${n1(maxSlope)}° (desnivel medio entre estribos ${n1(forced)}°)`);
    if (totalLen > 150 && p.P.length) why.push(`vano muy largo (${n1(totalLen)} m) con perfil de recta+arco`);
    if (why.length) flag(`puente #${p.idx} cls=${p.cls}${p.inferred ? " (inferido)" : ""}: ${why.join(" | ")}`);
  }

  // ---- agua
  const wd: WaterDiag[] = ((meshes?.water?.userData?.diag as WaterDiag[] | undefined) ?? []);
  L.push(`[AGUA] piezas analizadas: ${wd.length}`);
  for (const w of wd) {
    if (w.floatFrac > 0.25 && w.floatM > 3) flag(`agua flotante: pieza en x=${n1(w.cx)} z=${n1(w.cz)} nivel=${n2(w.level)} m, ${(w.floatFrac * 100).toFixed(0)}% de muestras a más de 3 m sobre el suelo (máx ${n1(w.floatM)} m), área=${n1(w.area)} m²`);
    else if (w.buriedFrac > 0.6 && w.buriedM > 4) flag(`agua tapada por el terreno: pieza en x=${n1(w.cx)} z=${n1(w.cz)} nivel=${n2(w.level)} m, ${(w.buriedFrac * 100).toFixed(0)}% de muestras bajo el suelo (máx ${n1(w.buriedM)} m)`);
  }

  // ---- túneles
  const plans = dbg?.tunnelPlans ?? [];
  L.push(`[TÚNELES] planes analizados: ${plans.length}`);
  plans.forEach((t, i) => {
    let thin = 0, firstThin = -1, maxSl = 0, openGap = 0;
    for (let k = 0; k < t.P.length; k++) {
      if (!t.open[k] && t.g[k] - t.f[k] < t.H + 0.3) { thin++; if (firstThin < 0) firstThin = k; }
      if (t.open[k]) openGap = Math.max(openGap, Math.abs(t.g[k] - t.f[k]));
      if (k > 0) { const ds = t.s[k] - t.s[k - 1] || 1; maxSl = Math.max(maxSl, (Math.abs(t.f[k] - t.f[k - 1]) / ds) * 100); }
    }
    const why: string[] = [];
    if (thin) why.push(`${thin} secciones cubiertas con menos de ${n1(t.H)} m de roca (el techo asoma) desde x=${n1(t.P[firstThin][0])} z=${n1(t.P[firstThin][1])}`);
    if (maxSl > 12) why.push(`pendiente de solera ${n1(maxSl)} %`);
    if (t.open.every((o) => !o)) why.push("sin trinchera abierta en ninguna boca");
    if (why.length) flag(`túnel #${i} tipo=${t.kind}: ${why.join(" | ")}`);
  });

  // ---- vías y calzadas niveladas (auditoría de invariantes: pendiente, cruces, enterradas, colgadas)
  const prof = dbg?.roadProfiles ?? [];
  const audit = auditRoads(prof, (x, z) => groundAt(grid, x, z), { extent: city.extent });
  L.push(`[CALZADAS] ${audit.roads} perfiles · pendiente máx ${audit.maxGradePct} % · ${audit.junctionPairs} cruces comprobados`);
  for (const v of audit.gradeViolations.slice(0, 30)) flag(`calzada #${v.i} cls=${v.cls}: pendiente ${v.pct} % > límite ${v.limitPct} % cerca de x=${n1(v.x)} z=${n1(v.z)}`);
  for (const v of audit.junctionMismatch.slice(0, 30)) flag(`cruce con escalón de ${v.dy} m en x=${n1(v.x)} z=${n1(v.z)}`);
  for (const v of audit.buried.slice(0, 30)) flag(`calzada #${v.i} cls=${v.cls} ENTERRADA ${v.dy} m cerca de x=${n1(v.x)} z=${n1(v.z)}`);
  for (const v of audit.floating.slice(0, 30)) flag(`calzada #${v.i} cls=${v.cls} sobre un terraplén de ${v.dy} m (más alto de lo normal) cerca de x=${n1(v.x)} z=${n1(v.z)}`);
  let steepRoads = 0;
  (city.roads ?? []).forEach((r, i) => {
    if (r.bridge || r.tunnel) return;
    for (let k = 1; k < r.pts.length; k++) {
      const a = groundAt(grid, r.pts[k - 1][0], r.pts[k - 1][1]), b = groundAt(grid, r.pts[k][0], r.pts[k][1]);
      const d = Math.hypot(r.pts[k][0] - r.pts[k - 1][0], r.pts[k][1] - r.pts[k - 1][1]);
      if (a == null || b == null || d < 3) continue;
      const ex = city.extent;
      if ([r.pts[k - 1], r.pts[k]].some(([x, z]) => x < ex.minX || x > ex.maxX || z < ex.minZ || z > ex.maxZ)) continue; // fuera del área el suelo satura
      const deg = (Math.atan2(Math.abs(b - a), d) * 180) / Math.PI;
      if (deg > 25 && r.cls !== "path" && r.cls !== "footway" && r.cls !== "track") { steepRoads++; if (steepRoads <= 25) flag(`vía #${i} cls=${r.cls}: tramo de ${n1(deg)}° en x=${n1(r.pts[k][0])} z=${n1(r.pts[k][1])}`); break; }
    }
  });
  if (steepRoads > 25) L.push(`  … y ${steepRoads - 25} vías más con tramos >25°`);

  // ---- terreno
  if (grid) {
    let sp = 0;
    const { width: w, height: h, data } = grid;
    for (let j = 1; j < h - 1; j++) for (let i = 1; i < w - 1; i++) {
      const v = data[j * w + i];
      const avg = (data[j * w + i - 1] + data[j * w + i + 1] + data[(j - 1) * w + i] + data[(j + 1) * w + i]) / 4;
      if (Math.abs(v - avg) >= 5) sp++;
    }
    if (sp) flag(`terreno: ${sp} celdas con picos/pozos ≥ 5 m (lista completa en DIAGNÓSTICO DEL TERRENO)`);
  }

  const head = ["", "==== PROBLEMAS DETECTADOS (resumen automático; si dice 0 y ves fallos, falta un chequeo) ====", `total de avisos: ${total}`];
  return head.concat(L);
}

export type DumpExtra = Record<string, unknown>;

export function buildCityDump(city: CityData, meshes: CityMeshes | null, extra: DumpExtra = {}): string[] {
  const out: string[] = [];
  const sec = (t: string) => out.push("", `==== ${t} ====`);
  const grid = meshes?.heightGrid ?? null;
  const dbg = meshes?.debug;

  out.push("CityGLB · VOLCADO COMPLETO DE LA CIUDAD GENERADA");
  out.push(`Generado: ${new Date().toISOString()}`);
  out.push("");
  out.push("CÓMO LEER ESTE ARCHIVO");
  out.push("- Ejes locales (igual que el .glb): x = este (m), y = arriba (m), z = SUR (m) respecto al origen.");
  out.push("- Todas las polilíneas/anillos van como pares x,z separados por espacio. Alturas y en metros.");
  out.push("- Mallas de altura: zs[j] es NORTE. Suelo en un punto de feature [x,z] = sampleHeight(grid, x, -z).");
  out.push("- Las columnas «suelo» junto a cada vía/edificio/árbol son la altura de la malla FINAL en ese punto.");
  out.push("- Secciones: META, PROBLEMAS DETECTADOS, CONFIG, ESTADÍSTICAS, TERRENO FINAL, TERRENO ORIGINAL, DIFERENCIA, DIAGNÓSTICO, APLANADO,");
  out.push("  VÍAS, CALZADAS NIVELADAS, PUENTES, TÚNELES, AGUA, COBERTURA, ÁRBOLES, EDIFICIOS, ESCENA 3D, LOG.");

  sec("META");
  out.push(`lugar: ${city.placeName}`);
  out.push(`origen: lon=${city.origin.lon} lat=${city.origin.lat}`);
  out.push(`bbox: minLon=${city.bbox.minLon} minLat=${city.bbox.minLat} maxLon=${city.bbox.maxLon} maxLat=${city.bbox.maxLat}`);
  out.push(`extent local (m): minX=${n2(city.extent.minX)} maxX=${n2(city.extent.maxX)} minZ=${n2(city.extent.minZ)} maxZ=${n2(city.extent.maxZ)}`);
  out.push(`conteos: edificios=${city.buildings.length} vías=${city.roads?.length ?? 0} aguas=${city.water?.length ?? 0} árbolesOSM=${city.osmTrees?.length ?? 0} cobertura=${city.cover?.length ?? 0}`);
  out.push(`opciones de escena: ${json(dbg?.options ?? null)}`);
  out.push(`satélite: ${json(dbg?.satellite ?? null)}`);
  for (const [t, v] of Object.entries(extra)) out.push(`${t}: ${typeof v === "string" ? v : json(v)}`);

  out.push(...problemsBlock(city, meshes, grid, dbg));

  sec("CONFIG (cfg)");
  out.push(json(cfg));

  sec("ESTADÍSTICAS DE LA ESCENA");
  out.push(json(meshes?.stats ?? null));

  sec("SANEADO DEL TERRENO Y DE LAS VÍAS");
  out.push(`celdas atípicas del DEM corregidas: ${dbg?.despiked.length ?? 0}  (umbral ${DESPIKE_THRESHOLD_M} m sobre la mediana de las 8 vecinas)`);
  for (const f of dbg?.despiked ?? []) out.push(`  i=${f.i} j=${f.j} x=${n2(f.x)} zNorte=${n2(f.zNorth)} ${n2(f.from)} → ${n2(f.to)} (pasada ${f.pass})`);
  out.push(`vías recortadas al área: ${json(dbg?.roadsClipped ?? null)}`);

  gridBlock("TERRENO FINAL (malla de alturas usada por terreno, edificios, árboles y vehículo)", grid, out);
  gridBlock("TERRENO ORIGINAL (DEM tal como llegó, sin sanear ni aplanar)", dbg?.rawGrid, out);
  diffBlock(dbg?.rawGrid, grid, out);
  terrainDiagnostics(grid, out);

  sec("APLANADO URBANO");
  out.push(json(dbg?.flattenStats ?? "(no se aplicó)"));
  if (dbg?.flattenError) out.push(`ERROR: ${dbg.flattenError}`);

  // ---- vías
  const roads = city.roads ?? [];
  sec(`VÍAS (${roads.length}): idx clase ancho puente túnel | puntos x,z | suelo en cada punto`);
  roads.forEach((r, i) => {
    const gh = r.pts.map(([x, z]) => {
      const g = groundAt(grid, x, z);
      return g == null ? "NA" : n2(g);
    });
    out.push(`#${i} cls=${r.cls} ancho=${n2(r.width)} puente=${r.bridge} túnel=${r.tunnel} n=${r.pts.length}`);
    out.push(`  pts: ${pts2(r.pts)}`);
    out.push(`  suelo: ${gh.join(" ")}`);
  });

  // ---- perfiles
  const prof = dbg?.roadProfiles ?? [];
  sec(`CALZADAS NIVELADAS (perfiles de cinta, ${prof.length}): cota y de la calzada vs suelo`);
  prof.forEach((p, i) => {
    const gh = p.pts.map(([x, z]) => groundAt(grid, x, z));
    let maxGap = 0;
    p.y.forEach((y, k) => { const g = gh[k]; if (g != null) maxGap = Math.max(maxGap, Math.abs(y - g)); });
    out.push(`#${i} cls=${p.cls} ancho=${n2(p.width)} n=${p.pts.length} máx|y−suelo|=${n2(maxGap)}`);
    out.push(`  pts: ${pts2(p.pts)}`);
    out.push(`  y: ${p.y.map(n2).join(" ")}`);
    out.push(`  suelo: ${gh.map((g) => (g == null ? "NA" : n2(g))).join(" ")}`);
  });

  // ---- puentes
  const bridges = dbg?.bridges ?? [];
  sec(`PUENTES (${bridges.length}): marcados + inferidos por cruce de agua`);
  bridges.forEach((b, i) => {
    const gh = b.pts.map(([x, z]) => groundAt(grid, x, z));
    out.push(`#${i} cls=${b.cls} ancho=${n2(b.width)} inferido=${b.inferred} n=${b.pts.length}`);
    out.push(`  pts: ${pts2(b.pts)}`);
    out.push(`  suelo: ${gh.map((g) => (g == null ? "NA" : n2(g))).join(" ")}`);
    if (meshes?.deckAt) {
      out.push(`  tablero: ${b.pts.map(([x, z]) => { const d = meshes.deckAt!(x, z); return d == null ? "NA" : n2(d); }).join(" ")}`);
    }
  });

  // ---- túneles
  const plans = dbg?.tunnelPlans ?? [];
  sec(`TÚNELES (${plans.length} planes)`);
  if (dbg?.tunnelError) out.push(`ERROR planificando túneles: ${dbg.tunnelError}`);
  plans.forEach((t, i) => {
    out.push(`#${i} tipo=${t.kind} semiancho=${n2(t.half)} alto=${n2(t.H)} largo=${n2(t.total)} paso=${n2(t.step)} n=${t.P.length}`);
    out.push(`  P (x,z): ${pts2(t.P)}`);
    out.push(`  f (cota solera): ${t.f.map(n2).join(" ")}`);
    out.push(`  g (suelo original): ${t.g.map(n2).join(" ")}`);
    out.push(`  open (trinchera abierta): ${t.open.map((o) => (o ? 1 : 0)).join("")}`);
    out.push(`  s (distancia acumulada): ${t.s.map(n2).join(" ")}`);
    out.push(`  tangentes tx: ${t.tx.map(n3).join(" ")}`);
    out.push(`  tangentes tz: ${t.tz.map(n3).join(" ")}`);
  });

  // ---- agua
  const water = city.water ?? [];
  sec(`AGUA (${water.length}): subtipo | anillos (el primero es exterior, el resto islas)`);
  water.forEach((w, i) => {
    out.push(`#${i} subtipo=${w.subtype} anillos=${w.rings.length}`);
    w.rings.forEach((r, k) => {
      const hs = r.map(([x, z]) => groundAt(grid, x, z)).filter((v): v is number => v != null);
      out.push(`  anillo ${k} n=${r.length} suelo min=${hs.length ? n2(Math.min(...hs)) : "NA"} max=${hs.length ? n2(Math.max(...hs)) : "NA"}: ${pts2(r)}`);
    });
  });

  // ---- cobertura
  const cover = city.cover ?? [];
  sec(`COBERTURA DEL SUELO (${cover.length})`);
  cover.forEach((c, i) => out.push(`#${i} subtipo=${c.subtype} n=${c.ring.length}: ${pts2(c.ring)}`));

  // ---- árboles
  const sceneTrees = meshes?.treePoints ?? [];
  sec(`ÁRBOLES DE LA ESCENA (${sceneTrees.length}): x z radioCopa suelo`);
  for (const t of sceneTrees) {
    const g = groundAt(grid, t.x, t.z);
    out.push(`${n2(t.x)} ${n2(t.z)} ${n2(t.r)} ${g == null ? "NA" : n2(g)}`);
  }
  const osmTrees = city.osmTrees ?? [];
  sec(`ÁRBOLES OSM (${osmTrees.length}): x z suelo`);
  for (const [x, z] of osmTrees) {
    const g = groundAt(grid, x, z);
    out.push(`${n2(x)} ${n2(z)} ${g == null ? "NA" : n2(g)}`);
  }

  // ---- edificios
  sec(`EDIFICIOS (${city.buildings.length})`);
  city.buildings.forEach((b, i) => {
    const flags = [b.heightKnown && "alturaReal"].filter(Boolean).join(",");
    let gmin = "NA", gmax = "NA", gmean = "NA";
    if (grid) {
      const hs = b.ring.map(([x, z]) => groundAt(grid, x, z)).filter((v): v is number => v != null);
      if (hs.length) {
        gmin = n2(Math.min(...hs));
        gmax = n2(Math.max(...hs));
        gmean = n2(hs.reduce((a, c) => a + c, 0) / hs.length);
      }
    }
    out.push(
      `#${i} tipo=${b.kind} altura=${n2(b.height)} material=${b.material ?? "-"} flags=[${flags}] ` +
        `suelo(min/media/max)=${gmin}/${gmean}/${gmax} huecos=${b.holes?.length ?? 0} n=${b.ring.length}`,
    );
    out.push(`  anillo: ${pts2(b.ring)}`);
    (b.holes ?? []).forEach((h, k) => out.push(`  hueco ${k}: ${pts2(h)}`));
    if (b.roof) out.push(`  techo: ${json(b.roof)}`);
    if (b.facade) out.push(`  fachada RGB: ${json(b.facade)}`);
  });

  if (meshes) sceneGraph(meshes, out);

  out.push("");
  out.push(buildDebugReport());
  return out;
}

export function cityDumpFilename(placeName: string): string {
  const s = placeName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return `cityglb-${s || "city"}-dump.txt`;
}

/** Descarga el volcado como .txt sin construir un único string gigante (se usa un Blob de trozos). */
export function downloadDump(lines: string[], filename: string): number {
  const parts: string[] = [];
  const CHUNK = 5000;
  for (let i = 0; i < lines.length; i += CHUNK) parts.push(lines.slice(i, i + CHUNK).join("\n") + "\n");
  const blob = new Blob(parts, { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return blob.size;
}
