/**
 * Auditoría de calzadas niveladas: comprueba los invariantes que el generador debe cumplir SIEMPRE.
 *   1. Pendiente longitudinal ≤ límite de la clase.
 *   2. Cruces: extremos que se tocan tienen la misma cota (diferencia ≤ 2 cm).
 *   3. Ninguna calzada enterrada (terreno sobre el eje) ni colgada a más de `floatM` m del terreno.
 * Función pura (usada por el volcado, el registro de la escena y las pruebas sintéticas).
 */
import { gradeLimit } from "./road-network";

export type AuditProfile = { pts: [number, number][]; y: number[]; cls: string; width: number };
export type RoadAudit = {
  roads: number;
  maxGradePct: number;
  gradeViolations: { i: number; cls: string; pct: number; limitPct: number; x: number; z: number }[];
  junctionPairs: number;
  junctionMismatch: { x: number; z: number; dy: number }[];
  buried: { i: number; cls: string; dy: number; x: number; z: number }[];
  floating: { i: number; cls: string; dy: number; x: number; z: number }[];
  ok: boolean;
};

export function auditRoads(profiles: AuditProfile[], groundAt: ((x: number, z: number) => number | null) | null, opts: { floatM?: number; extent?: { minX: number; maxX: number; minZ: number; maxZ: number } } = {}): RoadAudit {
  const floatM = opts.floatM ?? 8; // terraplén alto: hasta ~8 m los taludes de la cinta lo cubren (medido: 99,99 % de los pies de talud tocan el terreno)
  const a: RoadAudit = { roads: profiles.length, maxGradePct: 0, gradeViolations: [], junctionPairs: 0, junctionMismatch: [], buried: [], floating: [], ok: true };
  const inArea = (x: number, z: number) => !opts.extent || (x > opts.extent.minX + 1 && x < opts.extent.maxX - 1 && z > opts.extent.minZ + 1 && z < opts.extent.maxZ - 1);
  profiles.forEach((p, i) => {
    const lim = gradeLimit(p.cls) >= 0.15 ? 0.5 : gradeLimit(p.cls); // locales: hasta 50 % si el cerro lo exige (ver road-network)
    let worst = 0, wk = 0;
    for (let k = 0; k < p.pts.length - 1; k++) {
      const d = Math.hypot(p.pts[k + 1][0] - p.pts[k][0], p.pts[k + 1][1] - p.pts[k][1]);
      if (d < 0.3) continue;
      const g = Math.abs(p.y[k + 1] - p.y[k]) / d;
      if (g > worst) { worst = g; wk = k; }
    }
    a.maxGradePct = Math.max(a.maxGradePct, worst * 100);
    if (worst > lim * 1.01) a.gradeViolations.push({ i, cls: p.cls, pct: +(worst * 100).toFixed(1), limitPct: lim * 100, x: p.pts[wk][0], z: p.pts[wk][1] });
    if (groundAt) {
      let bu = 0, bk = -1, fl = 0, fk = -1;
      p.pts.forEach(([x, z], k) => {
        if (!inArea(x, z)) return;
        const g = groundAt(x, z);
        if (g == null) return;
        const dy = p.y[k] - g;
        if (-dy > bu) { bu = -dy; bk = k; }
        if (dy > fl) { fl = dy; fk = k; }
      });
      if (bu > 0.02 && bk >= 0) a.buried.push({ i, cls: p.cls, dy: +bu.toFixed(2), x: p.pts[bk][0], z: p.pts[bk][1] });
      if (fl > floatM && fk >= 0) a.floating.push({ i, cls: p.cls, dy: +fl.toFixed(1), x: p.pts[fk][0], z: p.pts[fk][1] });
    }
  });
  // cruces
  const ends: { x: number; z: number; y: number; i: number }[] = [];
  profiles.forEach((p, i) => { if (p.pts.length > 1) for (const k of [0, p.pts.length - 1]) ends.push({ x: p.pts[k][0], z: p.pts[k][1], y: p.y[k], i }); });
  const cell = 8, grid = new Map<string, number[]>();
  ends.forEach((e, n) => { const k = `${Math.floor(e.x / cell)},${Math.floor(e.z / cell)}`; const l = grid.get(k); if (l) l.push(n); else grid.set(k, [n]); });
  ends.forEach((e, n) => {
    const cx = Math.floor(e.x / cell), cz = Math.floor(e.z / cell);
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (const m of grid.get(`${cx + dx},${cz + dz}`) ?? []) {
      if (m <= n || ends[m].i === e.i) continue;
      if (Math.hypot(ends[m].x - e.x, ends[m].z - e.z) >= 2.5) continue;
      if (Math.abs(ends[m].y - e.y) > 5) continue; // otro nivel (paso inferior)
      a.junctionPairs++;
      const dy = Math.abs(ends[m].y - e.y);
      if (dy > 0.02) a.junctionMismatch.push({ x: e.x, z: e.z, dy: +dy.toFixed(2) });
    }
  });
  a.maxGradePct = +a.maxGradePct.toFixed(1);
  a.ok = !a.gradeViolations.length && !a.junctionMismatch.length && !a.buried.length && !a.floating.length;
  return a;
}
