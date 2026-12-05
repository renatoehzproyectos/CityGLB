"""Construye el dataset de RoadNet: ventanas de imagen aérea (256 px, 0,5 m/px) + etiquetas de Overture.

Por zona (bbox) se guarda un shard .npz (reanudable: si existe, se salta). Pensado para Colab:
descarga paralela de teselas con caché, un solo paso por zona, sin dependencias de GPU.
"""
import math
import os
import re
from collections import defaultdict

import numpy as np

from kit.config import OVERTURE_RELEASE
from kit.geo import M_PER_DEG_LAT, M_PER_DEG_LON, crop_window, tiles_for_window
from kit.tiles import TileStore
from roads.labels import NON_CARRIAGEWAY, rasterize

SIZE, MPP = 256, 0.5
WINDOW_M = SIZE * MPP
_NUM = re.compile(r"-?\d+\.?\d*(?:e-?\d+)?", re.I)
_LINE = re.compile(r"\(([^()]*)\)")


def parse_lines(wkt):
    """LINESTRING / MULTILINESTRING (WKT) → [[(lon, lat), …], …]."""
    out = []
    for body in _LINE.findall(wkt):
        nums = _NUM.findall(body)
        pts = [(float(nums[i]), float(nums[i + 1])) for i in range(0, len(nums) - 1, 2)]
        if len(pts) >= 2:
            out.append(pts)
    return out


def _first_value(v):
    if isinstance(v, (list, tuple)):
        for e in v:
            val = e.get("value") if isinstance(e, dict) else None
            if val not in (None, ""):
                return val
    return None


def _has_flag(v, flag):
    if isinstance(v, (list, tuple)):
        for e in v:
            vals = e.get("values") if isinstance(e, dict) else None
            if vals and flag in [str(x) for x in vals]:
                return True
    return False


def query_segments(bbox, release=OVERTURE_RELEASE):
    """Segmentos de Overture que tocan el bbox → lista de dicts listos para `labels.rasterize`."""
    import duckdb

    min_lon, min_lat, max_lon, max_lat = bbox
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';")
    src = f"read_parquet('s3://overturemaps-us-west-2/release/{release}/theme=transportation/type=segment/*', hive_partitioning=1)"
    where = (f"bbox.xmax >= {min_lon} AND bbox.xmin <= {max_lon} AND bbox.ymax >= {min_lat} AND bbox.ymin <= {max_lat}")
    try:
        rows = con.execute(f"SELECT subtype, class, subclass, road_surface, width_rules, road_flags, ST_AsText(geometry) FROM {src} WHERE {where}").fetchall()
    except Exception:  # noqa: BLE001  (releases sin columnas ricas)
        rows = [(s, c, None, None, None, None, g) for s, c, g in con.execute(f"SELECT subtype, class, ST_AsText(geometry) FROM {src} WHERE {where}").fetchall()]
    roads = []
    for sub, cls, subclass, surf, wr, flags, wkt in rows:
        if sub not in ("road", "rail"):
            continue
        w = _first_value(wr)
        w = float(w) if isinstance(w, (int, float)) and 1.5 <= float(w) <= 40 else None
        for pts in parse_lines(wkt):
            roads.append({"cls": "rail" if sub == "rail" else str(cls or "unknown"), "sub": subclass, "width": w,
                          "surface": _first_value(surf), "tunnel": _has_flag(flags, "is_tunnel"), "pts": pts})
    return roads


class RoadGrid:
    """Índice espacial simple (celdas de 0,002°) para sacar las vías que tocan una ventana."""

    CELL = 0.002

    def __init__(self, roads):
        self.roads, self.cells = roads, defaultdict(list)
        for i, r in enumerate(roads):
            lons, lats = [p[0] for p in r["pts"]], [p[1] for p in r["pts"]]
            for cx in range(math.floor(min(lons) / self.CELL), math.floor(max(lons) / self.CELL) + 1):
                for cy in range(math.floor(min(lats) / self.CELL), math.floor(max(lats) / self.CELL) + 1):
                    self.cells[(cx, cy)].append(i)

    def near(self, lon_c, lat_c, radius_m):
        dlon = radius_m / (M_PER_DEG_LON * math.cos(math.radians(lat_c)))
        dlat = radius_m / M_PER_DEG_LAT
        ids = set()
        for cx in range(math.floor((lon_c - dlon) / self.CELL), math.floor((lon_c + dlon) / self.CELL) + 1):
            for cy in range(math.floor((lat_c - dlat) / self.CELL), math.floor((lat_c + dlat) / self.CELL) + 1):
                ids.update(self.cells.get((cx, cy), ()))
        return [self.roads[i] for i in ids]


def sample_centers(roads, rng, bbox, max_n, step_m=70.0, jitter_m=40.0, cell_m=90.0):
    """Centros de ventana a lo largo de las vías (con desplazamiento aleatorio: la vía no queda siempre al centro).
    Una ventana por celda de ~90 m evita duplicados casi idénticos."""
    min_lon, min_lat, max_lon, max_lat = bbox
    seen, centers = set(), []
    order = rng.permutation(len(roads))
    for ri in order:
        r = roads[ri]
        if r["cls"] in NON_CARRIAGEWAY and rng.random() > 0.15:
            continue  # sendas: pocas ventanas (son datos de «ignorar», aportan poco)
        for (lon0, lat0), (lon1, lat1) in zip(r["pts"][:-1], r["pts"][1:]):
            lat_c = (lat0 + lat1) / 2
            e = (lon1 - lon0) * M_PER_DEG_LON * math.cos(math.radians(lat_c)); n = (lat1 - lat0) * M_PER_DEG_LAT
            length = math.hypot(e, n)
            for k in range(max(1, int(length // step_m))):
                t = (k + rng.random()) / max(1, int(length // step_m))
                lon = lon0 + (lon1 - lon0) * t + rng.uniform(-jitter_m, jitter_m) / (M_PER_DEG_LON * math.cos(math.radians(lat_c)))
                lat = lat0 + (lat1 - lat0) * t + rng.uniform(-jitter_m, jitter_m) / M_PER_DEG_LAT
                if not (min_lon <= lon <= max_lon and min_lat <= lat <= max_lat):
                    continue
                key = (int(lon * M_PER_DEG_LON * math.cos(math.radians(lat)) // cell_m), int(lat * M_PER_DEG_LAT // cell_m))
                if key in seen:
                    continue
                seen.add(key)
                centers.append((lon, lat))
    rng.shuffle(centers)
    return centers[:max_n]


def build_zone(name, bbox, out_dir, store, *, max_windows=1500, neg_frac=0.12, seed=0, log=print):
    """Genera (o reutiliza) el shard de una zona. Devuelve la ruta."""
    path = os.path.join(out_dir, f"{name}.npz")
    if os.path.exists(path):
        log(f"[{name}] ya existe, se reutiliza")
        return path
    rng = np.random.default_rng(seed)
    roads = query_segments(bbox)
    log(f"[{name}] {len(roads)} segmentos de vía")
    if not roads:
        raise RuntimeError(f"[{name}] Overture no devolvió vías para {bbox}")
    grid = RoadGrid(roads)
    centers = sample_centers(roads, rng, bbox, int(max_windows * (1 - neg_frac)))
    # ventanas «vacías» (campo, agua, techos): enseñan lo que NO es calzada
    n_neg = int(max_windows * neg_frac)
    negs = [(rng.uniform(bbox[0], bbox[2]), rng.uniform(bbox[1], bbox[3])) for _ in range(n_neg * 6)]

    need = {t for lon, lat in centers + negs for t in tiles_for_window(lon, lat, WINDOW_M, store.z)}
    log(f"[{name}] {len(centers)} ventanas + candidatas negativas · {len(need)} teselas")
    failed = store.prefetch(need, progress=lambda i, n: log(f"[{name}]   teselas {i}/{n}"))
    if failed:
        log(f"[{name}] {failed} teselas no disponibles (esas ventanas se omiten)")

    X, Y, LL = [], [], []
    for lon, lat in centers:
        img = crop_window(store, lon, lat, SIZE, MPP)
        if img is None:
            continue
        lab = rasterize(grid.near(lon, lat, WINDOW_M), lon, lat, SIZE, MPP)
        X.append(img); Y.append(lab); LL.append((lon, lat))
    got_neg = 0
    for lon, lat in negs:
        if got_neg >= n_neg:
            break
        lab = rasterize(grid.near(lon, lat, WINDOW_M), lon, lat, SIZE, MPP)
        if lab.any():  # solo ventanas realmente sin ninguna vía cerca
            continue
        img = crop_window(store, lon, lat, SIZE, MPP)
        if img is None:
            continue
        X.append(img); Y.append(lab); LL.append((lon, lat)); got_neg += 1
    os.makedirs(out_dir, exist_ok=True)
    tmp = path + ".tmp.npz"
    np.savez(tmp, x=np.stack(X), y=np.stack(Y), lonlat=np.array(LL, np.float64))
    os.replace(tmp, path)
    log(f"[{name}] guardado {path}: {len(X)} ventanas ({got_neg} negativas)")
    return path


def load_shards(out_dir):
    """Concatena todos los shards → x [N,256,256,3] uint8, y [N,256,256] uint8, lonlat [N,2]."""
    files = sorted(f for f in os.listdir(out_dir) if f.endswith(".npz") and not f.endswith(".tmp.npz"))
    if not files:
        raise SystemExit(f"No hay shards en {out_dir}")
    xs, ys, ll = [], [], []
    for f in files:
        d = np.load(os.path.join(out_dir, f))
        xs.append(d["x"]); ys.append(d["y"]); ll.append(d["lonlat"])
    return np.concatenate(xs), np.concatenate(ys), np.concatenate(ll)


def default_store(cache_dir, z=18):
    return TileStore(cache_dir, z=z)
