/**
 * Diseño vertical de TODA la red de calles a la vez (perfil longitudinal).
 *
 * Antes cada calle se suavizaba por separado y los cruces se "igualaban" después (±1,2 m como máximo) cuando el terreno
 * ya estaba tallado: en una ladera como la de Valparaíso los extremos de dos calles que se encuentran llegaban a 10 m de
 * diferencia, y 45 % de la calzada quedaba a más de 1 m sobre el terreno.
 *
 * Aquí se resuelve un único problema para toda la red:
 *   · Cada nodo de calle es una incógnita. Los nodos que coinciden (extremos que se tocan, extremo sobre el costado de
 *     otra calle, carriles paralelos pegados) se FUSIONAN en una sola incógnita → en un cruce todas las calles tienen
 *     exactamente la misma cota, sin escalones.
 *   · Se minimiza (error respecto del suelo) + (curvatura vertical): la calzada sigue la ladera con curvas suaves, sin
 *     picos ni hoyos y sin arrastrar el relieve de edificios/copas del DSM.
 *   · Se impone una pendiente máxima por clase de calle (proyección por pares hasta cumplirla en toda la red).
 * Es una función pura (sin DOM) para poder probarla con los datos de un volcado.
 */

export type NetRoad = { S: [number, number][]; g: number[]; cls: string; width: number };
/** Dos nodos que deben quedar a la misma cota (carriles paralelos): [vía, índice]. */
export type Tie = [[number, number], [number, number]];

export type NetReport = {
  nodes: number;
  vars: number;
  junctionUnions: number;
  tieUnions: number;
  iterations: number;
  maxGradePct: number;
  /** exceso residual sobre la pendiente máxima tras proyectar (m por arista; ~0 = cumple) */
  residualExcess: number;
  devMean: number;
  devP95: number;
  devMax: number;
};

/** Pendiente máxima (m/m) por clase. Las calles de ladera reales llegan al 25–30 %; las arteriales, mucho menos. */
export function gradeLimit(cls: string): number {
  switch (cls) {
    case "motorway": return 0.07;
    case "trunk": return 0.09;
    case "primary": return 0.12;
    case "secondary": return 0.15;
    case "tertiary": return 0.2;
    case "service": case "alley": case "driveway": case "parking_aisle": return 0.25;
    default: return 0.35; // residential, living_street, unclassified, track, pedestrian…
  }
}

/** Mediana móvil (ventana impar) para quitar muestras de suelo aisladas e imposibles. */
export function medianFilter(a: number[], half = 2): number[] {
  const out = a.slice();
  for (let i = 0; i < a.length; i++) {
    const w: number[] = [];
    for (let k = Math.max(0, i - half); k <= Math.min(a.length - 1, i + half); k++) w.push(a[k]);
    w.sort((x, y) => x - y);
    out[i] = w[w.length >> 1];
  }
  return out;
}

const JOIN_ENDS = 2.5;   // extremo–extremo (m)
const JOIN_SIDE = 2.0;   // extremo sobre el costado de otra calle (m)
const LEVEL_GAP = 5;     // si el suelo difiere más, son niveles distintos (paso inferior): no se unen

export function solveRoadNetwork(roads: NetRoad[], ties: Tie[] = [], opts: { maxIter?: number } = {}): { y: number[][]; report: NetReport } {
  const off: number[] = [];
  let N = 0;
  for (const r of roads) { off.push(N); N += r.S.length; }

  // ---------- fusión de nodos (union-find) ----------
  const parent = new Int32Array(N);
  for (let i = 0; i < N; i++) parent[i] = i;
  const find = (a: number): number => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const union = (a: number, b: number): boolean => { a = find(a); b = find(b); if (a === b) return false; parent[b] = a; return true; };
  const gOf = (r: number, k: number) => roads[r].g[k];

  // índice espacial de todos los nodos
  const CELL = 6;
  const grid = new Map<string, number[]>();
  const key = (x: number, z: number) => `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
  const owner = new Int32Array(N), idxIn = new Int32Array(N);
  roads.forEach((r, ri) => r.S.forEach(([x, z], k) => {
    const id = off[ri] + k;
    owner[id] = ri; idxIn[id] = k;
    const kk = key(x, z), a = grid.get(kk);
    if (a) a.push(id); else grid.set(kk, [id]);
  }));

  let junctionUnions = 0;
  roads.forEach((r, ri) => {
    const n = r.S.length;
    for (const k of [0, n - 1]) {
      if (n < 2) continue;
      const [x, z] = r.S[k];
      const me = off[ri] + k, cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
      let bestSide = -1, bestD = JOIN_SIDE;
      for (let i = cx - 1; i <= cx + 1; i++) for (let j = cz - 1; j <= cz + 1; j++) for (const id of grid.get(`${i},${j}`) ?? []) {
        const rj = owner[id];
        if (rj === ri) continue;
        const kj = idxIn[id], other = roads[rj];
        const d = Math.hypot(other.S[kj][0] - x, other.S[kj][1] - z);
        if (Math.abs(other.g[kj] - r.g[k]) > LEVEL_GAP) continue;
        const isEnd = kj === 0 || kj === other.S.length - 1;
        if (isEnd) { if (d <= JOIN_ENDS && union(me, id)) junctionUnions++; }
        else if (d < bestD) { bestD = d; bestSide = id; }
      }
      if (bestSide >= 0 && union(me, bestSide)) junctionUnions++;
    }
  });
  let tieUnions = 0;
  for (const [[ra, ka], [rb, kb]] of ties) {
    if (Math.abs(gOf(ra, ka) - gOf(rb, kb)) > 4) continue;
    if (union(off[ra] + ka, off[rb] + kb)) tieUnions++;
  }

  // ---------- incógnitas y aristas ----------
  const rep = new Int32Array(N);
  const varId = new Int32Array(N).fill(-1);
  let V = 0;
  for (let i = 0; i < N; i++) { const r = find(i); if (varId[r] < 0) varId[r] = V++; rep[i] = varId[r]; }
  const gSum = new Float64Array(V), gCnt = new Float64Array(V);
  roads.forEach((r, ri) => r.S.forEach((_, k) => { const v = rep[off[ri] + k]; gSum[v] += r.g[k]; gCnt[v]++; }));
  const gv = new Float64Array(V);
  for (let v = 0; v < V; v++) gv[v] = gSum[v] / gCnt[v];

  type Edge = { a: number; b: number; d: number; lim: number };
  const edges: Edge[] = [];
  roads.forEach((r, ri) => {
    const base = gradeLimit(r.cls);
    const relax = base >= 0.15; // calles secundarias y locales: si el cerro es realmente más empinado, la calle lo sigue (hasta 50 %)
    const n = r.S.length;
    const cum: number[] = [0];
    for (let k = 1; k < n; k++) cum.push(cum[k - 1] + Math.hypot(r.S[k][0] - r.S[k - 1][0], r.S[k][1] - r.S[k - 1][1]));
    for (let k = 0; k < n - 1; k++) {
      const a = rep[off[ri] + k], b = rep[off[ri] + k + 1];
      if (a === b) continue;
      const d = Math.max(0.3, Math.hypot(r.S[k + 1][0] - r.S[k][0], r.S[k + 1][1] - r.S[k][1]));
      let lim = base;
      if (relax) {
        const k0 = Math.max(0, k - 4), k1 = Math.min(n - 1, k + 5);
        const ds = cum[k1] - cum[k0];
        if (ds > 6) lim = Math.max(base, Math.min(0.5, (Math.abs(r.g[k1] - r.g[k0]) / ds) * 0.95));
      }
      edges.push({ a, b, d, lim });
    }
  });
  // adyacencia CSR
  const deg = new Int32Array(V + 1);
  for (const e of edges) { deg[e.a]++; deg[e.b]++; }
  const start = new Int32Array(V + 1);
  for (let v = 0; v < V; v++) start[v + 1] = start[v] + deg[v];
  const fill = new Int32Array(V);
  const nb = new Int32Array(start[V]);
  const nd = new Float64Array(start[V]);
  for (const e of edges) {
    nb[start[e.a] + fill[e.a]] = e.b; nd[start[e.a] + fill[e.a]++] = e.d;
    nb[start[e.b] + fill[e.b]] = e.a; nd[start[e.b] + fill[e.b]++] = e.d;
  }

  // ---------- explanadas en los cruces: cerca de un cruce de 3+ calles la pendiente se limita (≈3 % en el nudo, crece
  // con la distancia hasta el límite de la clase). Así las calles que concurren quedan casi a un mismo nivel y el terreno
  // bajo el cruce es una sola superficie, sin escalones entre ellas. Distancia al cruce más cercano: Dijkstra multifuente.
  const dj = new Float64Array(V).fill(Infinity);
  {
    const heap: [number, number][] = [];
    const push = (d: number, u: number) => { heap.push([d, u]); let i = heap.length - 1; while (i > 0) { const p2 = (i - 1) >> 1; if (heap[p2][0] <= heap[i][0]) break; [heap[p2], heap[i]] = [heap[i], heap[p2]]; i = p2; } };
    const pop = (): [number, number] => { const top = heap[0], last = heap.pop()!; if (heap.length) { heap[0] = last; let i = 0; for (;;) { let m = i; const l = 2 * i + 1, r = l + 1; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
    for (let i = 0; i < V; i++) if (start[i + 1] - start[i] >= 3) { dj[i] = 0; push(0, i); }
    while (heap.length) {
      const [d, u] = pop();
      if (d > dj[u]) continue;
      if (d > 14) continue;
      for (let k = start[u]; k < start[u + 1]; k++) {
        const nd2 = d + nd[k];
        if (nd2 < dj[nb[k]]) { dj[nb[k]] = nd2; push(nd2, nb[k]); }
      }
    }
  }
  for (const e of edges) {
    const mid = Math.min(dj[e.a], dj[e.b]) + e.d / 2;
    if (Number.isFinite(mid)) e.lim = Math.min(e.lim, 0.03 + 0.03 * mid);
  }

  // ---------- relajación: ajuste al suelo + curvatura mínima, intercalada con la proyección de pendiente ----------
  const v = Float64Array.from(gv);
  const WF = 1;
  const clampPass = (): number => {
    let worst = 0;
    for (const e of edges) {
      const diff = v[e.b] - v[e.a], allow = e.lim * e.d, ex = Math.abs(diff) - allow;
      if (ex > 1e-4) {
        const s = Math.sign(diff) * ex * 0.5;
        v[e.a] += s; v[e.b] -= s;
        if (ex > worst) worst = ex;
      }
    }
    return worst;
  };
  const maxIter = opts.maxIter ?? 500;
  const OMEGA = 1.7;
  let it = 0;
  for (; it < maxIter; it++) {
    let delta = 0;
    for (let i = 0; i < V; i++) {
      const s = start[i], c = start[i + 1] - s;
      let target: number, ws: number;
      if (c === 0) continue;
      if (c === 2) {
        const da = nd[s], db = nd[s + 1];
        target = (v[nb[s]] * db + v[nb[s + 1]] * da) / (da + db); // interpolación lineal entre vecinos = curvatura nula
        ws = 30;
      } else {
        let num = 0, den = 0;
        for (let k = s; k < s + c; k++) { num += v[nb[k]] / nd[k]; den += 1 / nd[k]; }
        target = num / den;
        ws = c === 1 ? 6 : 14;
      }
      const nv = (WF * gv[i] + ws * target) / (WF + ws);
      const upd = v[i] + OMEGA * (nv - v[i]);
      delta = Math.max(delta, Math.abs(upd - v[i]));
      v[i] = upd;
    }
    if (it % 4 === 3) clampPass();
    if (delta < 0.0015 && it > 30) break;
  }
  // proyección final: pendiente máxima garantizada. Se alterna con unas pasadas de curvatura (que suavizan el quiebre que
  // deja la proyección) y se termina SIEMPRE con la proyección, así el límite se cumple en toda la red.
  const project = (maxPass: number, tol: number): number => {
    let r = 0;
    for (let p = 0; p < maxPass; p++) { r = clampPass(); if (r < tol) break; }
    return r;
  };
  project(3000, 1e-4);
  for (let rep2 = 0; rep2 < 4; rep2++) {
    for (let i = 0; i < V; i++) {
      const s0 = start[i], c = start[i + 1] - s0;
      if (c !== 2) continue;
      const da = nd[s0], db = nd[s0 + 1];
      const target = (v[nb[s0]] * db + v[nb[s0 + 1]] * da) / (da + db);
      v[i] += 0.5 * (target - v[i]);
    }
    project(400, 1e-4);
  }
  // cierre EXACTO: envolventes de Lipschitz. U(x)=min_y(v_y+L·d(x,y)) y D(x)=max_y(v_y−L·d(x,y)) (distancias de camino más
  // corto con el límite de cada arista) cumplen la pendiente en TODA la red por construcción, sin depender de que la
  // relajación haya convergido; su promedio también (convexidad) y se parece a la solución suave. Si ya cumplía, no cambia.
  for (const e of edges) e.lim *= 0.998;
  {
    const run = (sign: 1 | -1): Float64Array => {
      const lab = new Float64Array(V);
      for (let i = 0; i < V; i++) lab[i] = sign * v[i]; // sign=1: min-envelope de v; sign=-1: min-envelope de −v
      const heap: [number, number][] = [];
      const push = (d: number, u: number) => { heap.push([d, u]); let i = heap.length - 1; while (i > 0) { const p2 = (i - 1) >> 1; if (heap[p2][0] <= heap[i][0]) break; [heap[p2], heap[i]] = [heap[i], heap[p2]]; i = p2; } };
      const pop = (): [number, number] => { const top = heap[0], last = heap.pop()!; if (heap.length) { heap[0] = last; let i = 0; for (;;) { let m = i; const l = 2 * i + 1, r = l + 1; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
      for (let i = 0; i < V; i++) push(lab[i], i);
      // coste por arista: lim·d (se toma la arista más restrictiva entre dos incógnitas)
      const w = new Map<number, number>();
      for (const e of edges) { const k = e.a < e.b ? e.a * V + e.b : e.b * V + e.a; const c = e.lim * e.d; const o = w.get(k); if (o === undefined || c < o) w.set(k, c); }
      while (heap.length) {
        const [d, u] = pop();
        if (d > lab[u] + 1e-12) continue;
        for (let k = start[u]; k < start[u + 1]; k++) {
          const t = nb[k], key2 = u < t ? u * V + t : t * V + u;
          const nd2 = d + (w.get(key2) ?? 0);
          if (nd2 < lab[t] - 1e-12) { lab[t] = nd2; push(nd2, t); }
        }
      }
      return lab;
    };
    const U = run(1), Dn = run(-1);
    for (let i = 0; i < V; i++) v[i] = (U[i] + -Dn[i]) / 2;
  }
  const residual = clampPass();

  // ---------- resultado y métricas ----------
  const y = roads.map((r, ri) => r.S.map((_, k) => v[rep[off[ri] + k]]));
  let maxGrade = 0;
  for (const e of edges) maxGrade = Math.max(maxGrade, Math.abs(v[e.b] - v[e.a]) / e.d);
  const devs: number[] = [];
  roads.forEach((r, ri) => r.S.forEach((_, k) => devs.push(Math.abs(y[ri][k] - r.g[k]))));
  devs.sort((a, b) => a - b);
  const report: NetReport = {
    nodes: N, vars: V, junctionUnions, tieUnions, iterations: it,
    maxGradePct: +(maxGrade * 100).toFixed(1), residualExcess: +residual.toFixed(4),
    devMean: +(devs.reduce((a, b) => a + b, 0) / Math.max(1, devs.length)).toFixed(2),
    devP95: +(devs[Math.floor(devs.length * 0.95)] ?? 0).toFixed(2),
    devMax: +(devs[devs.length - 1] ?? 0).toFixed(2),
  };
  return { y, report };
}
