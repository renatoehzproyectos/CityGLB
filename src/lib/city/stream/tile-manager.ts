import { TILE_Z, tileAt, tileDistance, tileKey, type LonLat, type TileId } from "./tile-grid.ts";

export type Lod = 0 | 1 | 2; // 0 = cerca (todo), 1 = medio, 2 = lejos (terreno + satélite)

export type TileManagerOpts<T> = {
  load: (t: TileId, lod: Lod, signal: AbortSignal) => Promise<T>;
  unload: (value: T, t: TileId) => void;
  /** Radio máximo (m) de cada nivel. */
  radii?: [number, number, number];
  /** Margen extra (m) antes de bajar de nivel o descargar: evita parpadeo en los bordes. */
  hysteresis?: number;
  concurrency?: number;
  retryMs?: number;
};

type Entry<T> = {
  id: TileId;
  lod: Lod; // nivel deseado
  dist: number;
  loaded?: { value: T; lod: Lod };
  pending?: { ctrl: AbortController; lod: Lod };
  retryAt: number;
};

/** Llamar a update() cada ~500 ms con la posición de la cámara o del vehículo. */
export class TileManager<T> {
  private tiles = new Map<string, Entry<T>>();
  private active = 0;
  private opts: TileManagerOpts<T>;
  constructor(opts: TileManagerOpts<T>) {
    this.opts = opts;
  }

  update(pos: LonLat) {
    const { radii = [800, 2000, 5000], hysteresis = 250 } = this.opts;
    const lodFor = (d: number): Lod | null => (d <= radii[0] ? 0 : d <= radii[1] ? 1 : d <= radii[2] ? 2 : null);

    const c = tileAt(pos);
    const size = (40_075_016 * Math.cos((pos.lat * Math.PI) / 180)) / 2 ** TILE_Z;
    const r = Math.ceil(radii[2] / size) + 1;
    for (let dx = -r; dx <= r; dx++)
      for (let dy = -r; dy <= r; dy++) {
        const n = 2 ** TILE_Z;
        const id = { z: TILE_Z, x: (c.x + dx + n) % n, y: c.y + dy };
        if (id.y < 0 || id.y >= n || this.tiles.has(tileKey(id))) continue;
        const lod = lodFor(tileDistance(id, pos));
        if (lod !== null) this.tiles.set(tileKey(id), { id, lod, dist: 0, retryAt: 0 });
      }

    for (const [key, e] of this.tiles) {
      e.dist = tileDistance(e.id, pos);
      let lod = lodFor(e.dist);
      if (lod === null || lod > e.lod) lod = lodFor(Math.max(0, e.dist - hysteresis));
      if (lod === null) {
        this.drop(e);
        this.tiles.delete(key);
        continue;
      }
      e.lod = lod;
      if (e.pending && e.pending.lod !== lod) e.pending.ctrl.abort();
    }
    this.pump();
  }

  dispose() {
    for (const e of this.tiles.values()) this.drop(e);
    this.tiles.clear();
  }

  private drop(e: Entry<T>) {
    e.pending?.ctrl.abort();
    if (e.loaded) this.opts.unload(e.loaded.value, e.id);
    e.loaded = undefined;
  }

  /** Lanza las teselas pendientes, las más cercanas primero. */
  private pump() {
    const { concurrency = 2, retryMs = 15_000 } = this.opts;
    const now = Date.now();
    const queue = [...this.tiles.values()]
      .filter((e) => !e.pending && e.loaded?.lod !== e.lod && e.retryAt <= now)
      .sort((a, b) => a.dist - b.dist);
    for (const e of queue) {
      if (this.active >= concurrency) return;
      const job = { ctrl: new AbortController(), lod: e.lod };
      e.pending = job;
      this.active++;
      const alive = () => !job.ctrl.signal.aborted && this.tiles.get(tileKey(e.id)) === e;
      void this.opts
        .load(e.id, job.lod, job.ctrl.signal)
        .then((value) => {
          if (!alive()) return this.opts.unload(value, e.id);
          const old = e.loaded; // el nivel anterior sigue visible hasta que llega el nuevo
          e.loaded = { value, lod: job.lod };
          if (old) this.opts.unload(old.value, e.id);
        })
        .catch(() => {
          if (alive()) e.retryAt = Date.now() + retryMs;
        })
        .finally(() => {
          this.active--;
          e.pending = undefined;
          this.pump();
        });
    }
  }
}
