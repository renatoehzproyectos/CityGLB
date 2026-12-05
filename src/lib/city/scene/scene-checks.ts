/**
 * Escenarios sintéticos con verificaciones automáticas de la generación (calles, puentes, túneles, árboles).
 * Ejecutar:  npm run check:scenes
 * Cada escenario construye datos de entrada artificiales y comprueba invariantes de calidad medibles.
 */
import * as THREE from "three";
import type { HeightGrid } from "../terrain/elevation";
import { bilinear, flattenTerrain } from "../terrain/flatten";
import { buildRibbons } from "../roads/ribbons";
import { buildBridges, collectBridges } from "../roads/bridges";
import { buildTunnels, planTunnels } from "../roads/tunnels";
import { buildRoadIndex, pushOffRoads, roadWidth } from "../roads/roads";
import { refineRoads, type RoadMask } from "../roads/road-refine";
import type { CityData } from "../core/types";

type Result = { scene: string; name: string; ok: boolean; detail: string };
const results: Result[] = [];
let scene = "";
const check = (name: string, ok: boolean, detail: string) => results.push({ scene, name, ok, detail });

function makeGrid(size: number, step: number, fn: (x: number, zFeature: number) => number): HeightGrid {
  const n = Math.round(size / step) + 1;
  const xs = new Float32Array(n), zs = new Float32Array(n), data = new Float32Array(n * n);
  for (let i = 0; i < n; i++) { xs[i] = -size / 2 + i * step; zs[i] = -size / 2 + i * step; }
  let minH = Infinity, maxH = -Infinity;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const h = fn(xs[i], -zs[j]);
    data[j * n + i] = h;
    minH = Math.min(minH, h); maxH = Math.max(maxH, h);
  }
  return { width: n, height: n, data, xs, zs, minH, maxH, originLon: 0, originLat: 0 } as unknown as HeightGrid;
}
const city = (size: number, roads: CityData["roads"], extra: Partial<CityData> = {}): CityData =>
  ({ buildings: [], roads, extent: { minX: -size / 2, maxX: size / 2, minZ: -size / 2, maxZ: size / 2 }, water: [], ...extra }) as unknown as CityData;
const road = (cls: string, pts: [number, number][], o: { bridge?: boolean; tunnel?: boolean } = {}) => ({
  cls, width: roadWidth(cls), bridge: !!o.bridge, tunnel: !!o.tunnel, pts,
});
const finite = (obj: THREE.Object3D) => {
  let bad = 0, verts = 0;
  obj.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    const p = m.geometry.getAttribute("position");
    verts += p.count;
    for (let i = 0; i < p.array.length; i++) if (!Number.isFinite(p.array[i])) bad++;
  });
  return { bad, verts };
};

// ---------------------------------------------------------------------------------------------------------------
scene = "Ladera empinada (calle en curva)";
{
  const size = 1100;
  const grid = makeGrid(size, 30, (x, z) => 0.42 * z + 9 * Math.sin(x * 0.011) + 3 * Math.sin(z * 0.03));
  const pts: [number, number][] = [];
  for (let t = 0; t <= 1; t += 0.04) pts.push([-420 + 840 * t, 40 + 120 * Math.sin(t * Math.PI * 2)]);
  const d = city(size, [road("secondary", pts)]);
  const t0 = Date.now();
  const { grid: g, profiles, stats } = flattenTerrain(grid, d);
  const ms = Date.now() - t0;
  const mat = new THREE.MeshStandardMaterial();
  const rb = buildRibbons(profiles, d.extent, mat, (x, z) => bilinear(g, x, -z))!;
  const pr = profiles[0];
  let roll = 0, above = -Infinity, grade = 0;
  for (let k = 2; k < pr.pts.length - 2; k++) {
    const a = pr.pts[k - 1], b = pr.pts[k + 1], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const nx = -(b[1] - a[1]) / l, nz = (b[0] - a[0]) / l;
    for (const off of [-3, 0, 3]) above = Math.max(above, bilinear(g, pr.pts[k][0] + nx * off, -(pr.pts[k][1] + nz * off)) - pr.y[k]);
    grade = Math.max(grade, Math.abs(pr.y[k + 1] - pr.y[k - 1]) / Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  // roll: ambos bordes de la cinta tienen la misma cota por construcción; se verifica con ribbonAt en los dos bordes
  for (let k = 3; k < pr.pts.length - 3; k += 2) {
    const a = pr.pts[k - 1], b = pr.pts[k + 1], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const nx = -(b[1] - a[1]) / l, nz = (b[0] - a[0]) / l;
    const yl = rb.ribbonAt(pr.pts[k][0] + nx * 3, pr.pts[k][1] + nz * 3), yr = rb.ribbonAt(pr.pts[k][0] - nx * 3, pr.pts[k][1] - nz * 3);
    if (yl != null && yr != null) roll = Math.max(roll, Math.abs(yl - yr) / 6);
  }
  const f = finite(rb.group);
  check("roll de la calzada ≈ 0 %", roll < 0.02, `máx ${(roll * 100).toFixed(2)} %`);
  check("terreno nunca sobre la calzada", above <= 0, `máx ${above.toFixed(2)} m (debe ser ≤ 0)`);
  check("pendiente longitudinal razonable", grade < 0.45, `máx ${(grade * 100).toFixed(0)} %`);
  check("geometría sin NaN", f.bad === 0, `${f.verts} vértices`);
  check("tiempo de aplanado", ms < 3000, `${ms} ms · celda ${stats.spacing.toFixed(1)} m`);
}

// ---------------------------------------------------------------------------------------------------------------
scene = "Río con puente (marcado + inferido)";
{
  const size = 900;
  const grid = makeGrid(size, 15, (x) => (Math.abs(x) < 25 ? -2 : 4 + 0.02 * Math.abs(x)));
  const d = city(size, [
    road("primary", [[-300, 0], [300, 0]]),                              // sin marca: inferido por el agua
    road("rail", [[-200, 120], [200, 120]], { bridge: true }),           // marcado
    road("residential", [[-300, 350], [300, 350]]),                      // no cruza agua
  ], { water: [{ subtype: "river", rings: [[[-25, -250], [25, -250], [25, 250], [-25, 250]]] }] } as Partial<CityData>);
  const bridges = collectBridges(d);
  check("detecta 2 puentes", bridges.length === 2, `${bridges.length} (${bridges.map((b) => b.cls + (b.inferred ? "*" : "")).join(", ")})`);
  const gAt = (x: number, z: number) => bilinear(grid, x, -z);
  const br = buildBridges(bridges, gAt)!;
  const mid = br.deckAt(0, 0), midRail = br.deckAt(0, 120);
  check("tablero sobre el agua con holgura ≥ 3 m", mid != null && mid - gAt(0, 0) >= 3, `holgura ${(mid! - gAt(0, 0)).toFixed(1)} m`);
  check("tablero ferroviario con holgura ≥ 3 m", midRail != null && midRail - gAt(0, 120) >= 3, `holgura ${(midRail! - gAt(0, 120)).toFixed(1)} m`);
  const b0 = bridges.find((b) => b.inferred)!;
  const e0 = br.deckAt(b0.pts[0][0] + 0.2, b0.pts[0][1]);
  check("estribo al nivel del terreno", e0 != null && Math.abs(e0 - gAt(b0.pts[0][0], b0.pts[0][1])) < 0.8, `Δ ${(e0! - gAt(b0.pts[0][0], b0.pts[0][1])).toFixed(2)} m`);
  const f = finite(br.group);
  check("geometría sin NaN", f.bad === 0, `${f.verts} vértices`);
}

// ---------------------------------------------------------------------------------------------------------------
scene = "Túnel largo bajo un cerro";
{
  const size = 1000;
  const grid = makeGrid(size, 8, (x) => 70 * Math.exp(-((x / 160) ** 2)));
  const d = city(size, [road("primary", [[-450, 0], [-100, 0]], { tunnel: true }), road("primary", [[-100, 0], [450, 0]], { tunnel: true })]);
  const { grid: g2, plans } = planTunnels(d, grid);
  check("une tramos contiguos en 1 túnel", plans.length === 1, `${plans.length} plan(es)`);
  const pl = plans[0];
  let grade = 0, uncovered = 0;
  for (let i = 1; i < pl.P.length; i++) grade = Math.max(grade, Math.abs(pl.f[i] - pl.f[i - 1]) / (pl.s[i] - pl.s[i - 1]));
  pl.P.forEach((_, i) => { if (!pl.open[i] && pl.g[i] - (pl.f[i] + pl.H + 0.8) < -0.05) uncovered++; });
  const runs = pl.open.reduce((n, o, i) => n + (!o && (i === 0 || pl.open[i - 1]) ? 1 : 0), 0);
  check("pendiente ≤ 8,5 %", grade <= 0.085, `máx ${(grade * 100).toFixed(1)} %`);
  check("tramos cubiertos con techo bajo el terreno", uncovered === 0, `${uncovered} anillos fuera`);
  check("un solo tramo cubierto (sin parpadeo de portales)", runs === 1, `${runs} tramo(s) cubiertos`);
  check("portales a nivel del terreno", Math.abs(pl.f[0] - pl.g[0]) < 0.3 && Math.abs(pl.f[pl.P.length - 1] - pl.g[pl.P.length - 1]) < 0.3, `Δ ${(pl.f[0] - pl.g[0]).toFixed(2)} / ${(pl.f[pl.P.length - 1] - pl.g[pl.P.length - 1]).toFixed(2)} m`);
  const tn = buildTunnels(plans, { groundAt: (x, z) => bilinear(g2, x, -z), extent: d.extent, terrainMat: new THREE.MeshStandardMaterial() })!;
  const mid = tn.query(0, 0, pl.f[Math.floor(pl.P.length / 2)] + 0.4);
  check("consulta de túnel en el centro", !!mid && Math.abs(mid.d) < 0.1 && mid.ceil - mid.floor > 4, mid ? `altura libre ${(mid.ceil - mid.floor).toFixed(1)} m` : "sin respuesta");
  check("no detecta túnel desde la superficie del cerro", tn.query(0, 0, 70) === null, "y = cumbre");
  const f = finite(tn.group);
  check("geometría sin NaN", f.bad === 0, `${f.verts} vértices · ${tn.lamps} luminarias`);
  check("presupuesto de vértices", f.verts < 400_000, `${f.verts}`);
}

// ---------------------------------------------------------------------------------------------------------------
scene = "Cruce de calles y árboles en la orilla";
{
  const size = 800;
  const grid = makeGrid(size, 20, (x, z) => 0.2 * x + 0.1 * z);
  const roads = [road("primary", [[-300, 0], [300, 0]]), road("residential", [[0, -300], [0, 300]]), road("tertiary", [[-300, -200], [300, 200]])];
  const d = city(size, roads);
  const { profiles } = flattenTerrain(grid, d);
  // cota de cada perfil en el cruce (0,0)
  const hs = profiles.slice(0, 2).map((p) => {
    let best = 0, bd = Infinity;
    p.pts.forEach(([x, z], i) => { const dd = Math.hypot(x, z); if (dd < bd) { bd = dd; best = i; } });
    return p.y[best];
  });
  check("perfiles coherentes en el cruce", Math.abs(hs[0] - hs[1]) < 0.8, `Δ ${Math.abs(hs[0] - hs[1]).toFixed(2)} m`);
  const idx = buildRoadIndex(d.roads!);
  let onRoad = 0, moved = 0, dropped = 0, N = 4000, seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let k = 0; k < N; k++) {
    const x = (rnd() - 0.5) * 600, z = (rnd() - 0.5) * 400;
    const pushed = pushOffRoads(idx, x, z, 0.8);
    if (!pushed) { dropped++; continue; }
    const [nx, nz] = pushed;
    if (nx !== x || nz !== z) moved++;
    const n = idx.nearest(nx, nz, 0.01);
    if (n && n.dist < n.half - 0.01) onRoad++;
  }
  check("ningún árbol queda sobre una calle", onRoad === 0, `${moved} movidos, ${dropped} descartados de ${N}; ${onRoad} encima`);
}

// ---------------------------------------------------------------------------------------------------------------
scene = "Ciudad plana con edificios";
{
  const size = 600;
  const grid = makeGrid(size, 30, () => 12);
  const bs = [];
  for (let x = -200; x <= 200; x += 70) for (let z = -200; z <= 200; z += 70) bs.push({ ring: [[x, z], [x + 30, z], [x + 30, z + 30], [x, z + 30]], holes: [], height: 18, kind: "x" });
  const d = city(size, [road("residential", [[-250, 50], [250, 50]]), road("residential", [[50, -250], [50, 250]])], { buildings: bs } as unknown as Partial<CityData>);
  const { grid: g, stats } = flattenTerrain(grid, d);
  let dev = 0;
  for (let i = 0; i < g.data.length; i++) dev = Math.max(dev, Math.abs(g.data[i] - 12));
  check("terreno plano se mantiene plano", dev < 0.6, `desviación máx ${dev.toFixed(2)} m`);
  check("plataformas por edificio", stats.pads === bs.length, `${stats.pads}/${bs.length}`);
}

// ---------------------------------------------------------------------------------------------------------------
scene = "Corrección de vías con máscara de IA (sintética)";
{
  /** Máscara con una franja de asfalto de ancho `w` centrada en z = cz (con hueco opcional de línea central). */
  const strip = (cz: number, w: number, o: { gap?: number; all?: boolean } = {}): RoadMask => ({
    sample: (x, z) => {
      if (Math.abs(z) > 40 || Math.abs(x) > 400) return NaN;
      if (o.all) return 1;
      const d = Math.abs(z - cz);
      if (o.gap && d < o.gap / 2) return 0.1;
      return d < w / 2 ? 0.95 : 0.02;
    },
  });
  const mk = (cls = "residential", extra: Record<string, unknown> = {}) =>
    ({ cls, width: roadWidth(cls), bridge: false, tunnel: false, pts: [[-150, 0], [-50, 0], [50, 0], [150, 0]] as [number, number][], ...extra }) as unknown as import("../core/types").RoadFeature;
  const z0 = (r: import("../core/types").RoadFeature) => r.pts.map((p) => p[1].toFixed(2)).join(",");

  const a = mk();
  const st = refineRoads([a], strip(3, 8));
  check("ancho real medido en la imagen (6 → 8 m)", Math.abs(a.width - 8) <= 0.75, `ancho ${a.width} m`);
  check("vía desplazada hacia donde está el asfalto (+3 m)", Math.abs(a.pts[1][1] - 3) < 0.4 && Math.abs(a.pts[2][1] - 3) < 0.4, `z medios ${z0(a)}`);
  check("los extremos (cruces) no se mueven", a.pts[0][1] === 0 && a.pts[3][1] === 0, `extremos ${a.pts[0][1]}, ${a.pts[3][1]}`);
  check("estadísticas coherentes", st.refined === 1 && st.shifted === 1 && st.widthChanged === 1, JSON.stringify(st));

  const g = mk();
  refineRoads([g], strip(0, 6, { gap: 0.8 }));
  check("línea central/sombra (hueco de 0,8 m) no parte la calzada", g.width === 6 && g.ai !== true, `ancho ${g.width}, ai=${g.ai}`);

  const rw = mk("residential", { realWidth: 5 });
  refineRoads([rw], strip(2, 9));
  check("nunca pisa un ancho real de Overture (sí corrige la posición)", rw.width === 6 && Math.abs(rw.pts[1][1] - 2) < 0.4, `ancho ${rw.width}, z ${z0(rw)}`);

  const skip = [mk("footway"), mk("residential", { tunnel: true }), mk("residential", { bridge: true })];
  const before = skip.map(z0), w0 = skip.map((r) => r.width);
  refineRoads(skip, strip(3, 12));
  check("senda, túnel y puente no se tocan", skip.every((r, i) => z0(r) === before[i] && r.width === w0[i]), "sin cambios");

  const lot = mk();
  refineRoads([lot], strip(0, 0, { all: true }));
  check("asfalto contiguo (aparcamiento/plaza) → inconcluso, sin cambios", lot.width === 6 && z0(lot) === "0.00,0.00,0.00,0.00", `ancho ${lot.width}`);

  const none = mk();
  refineRoads([none], strip(0, 0.0001));
  check("sin asfalto en la imagen → sin cambios", none.width === 6 && none.ai !== true, `ancho ${none.width}`);

  const out = mk();
  refineRoads([out], { sample: () => NaN });
  check("zona no analizada (NaN) → sin cambios", out.width === 6 && out.ai !== true, `ancho ${out.width}`);

  const dual = mk();
  refineRoads([dual], strip(0, 22));
  check("calzada doble/ancha implausible (22 m) se descarta", dual.width === 6, `ancho ${dual.width}`);

  const cap = mk();
  refineRoads([cap], strip(5, 6), { maxOffset: 4 });
  check("desplazamiento limitado a ±4 m", Math.abs(cap.pts[1][1] - 4) < 0.01, `z ${z0(cap)}`);
}

// ---------------------------------------------------------------------------------------------------------------
let failed = 0, last = "";
for (const r of results) {
  if (r.scene !== last) { console.log(`\n▸ ${r.scene}`); last = r.scene; }
  console.log(`   ${r.ok ? "✔" : "✘"} ${r.name} — ${r.detail}`);
  if (!r.ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} verificaciones correctas`);
if (failed) (globalThis as unknown as { process: { exitCode: number } }).process.exitCode = 1;
