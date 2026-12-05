"""Dataset de VegNet: ventanas de imagen aérea (256 px, 0,6 m/px) + etiquetas de dosel/cobertura/edificios/vías.

Fuentes (todas abiertas):
  · imagen: teselas Esri World Imagery (como la app)           · altura de dosel: Meta/WRI CHM v1 (1 m, CC BY 4.0, AWS S3)
  · cobertura del suelo, edificios, vías: Overture Maps
La altura de dosel se lee remuestreada EXACTAMENTE sobre la rejilla de la ventana (kit.geo.window_mercator_bounds).
"""
import math
import os
import threading
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from kit.overture import parquet_source
from kit.geo import M_PER_DEG_LAT, M_PER_DEG_LON, crop_window, quadkey, tiles_for_window, window_mercator_bounds
from roads.build import RoadGrid, query_segments
from roads.labels import rasterize
from veg.labels import COVER, fill_polygons, make_labels, parse_polygons

SIZE, MPP = 256, 0.6
WINDOW_M = SIZE * MPP
CHM_URL = "/vsicurl/https://dataforgood-fb-data.s3.amazonaws.com/forests/v1/alsgedi_global_v6_float/chm/{key}.tif"
CHM_LEVEL = 9  # los mosaicos de altura de dosel son quadkeys de nivel 9


def _query(theme, typ, cols, bbox, release=None):
    import duckdb

    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';")
    min_lon, min_lat, max_lon, max_lat = bbox
    src = parquet_source(theme, typ, release)
    return con.execute(
        f"SELECT {cols}, ST_AsText(geometry) FROM {src} "
        f"WHERE bbox.xmax >= {min_lon} AND bbox.xmin <= {max_lon} AND bbox.ymax >= {min_lat} AND bbox.ymin <= {max_lat}"
    ).fetchall()


def query_cover(bbox):
    items = []
    for subtype, wkt in _query("base", "land_cover", "subtype", bbox):
        code = COVER.get(str(subtype))
        if not code:
            continue
        for poly in parse_polygons(wkt):
            items.append({"pts": poly[0], "poly": poly, "value": code})
    return items


def query_buildings(bbox):
    items = []
    for row in _query("buildings", "building", "id", bbox):
        wkt = row[-1]
        for poly in parse_polygons(wkt):
            items.append({"pts": poly[0], "poly": poly, "value": 1})
    return items


class ChmReader:
    """Lee altura de dosel (m) remuestreada sobre la rejilla de una ventana. Un dataset abierto por hilo."""

    def __init__(self):
        self._local = threading.local()

    def _ds(self, key):
        import rasterio

        d = getattr(self._local, "d", None)
        if d is None:
            env = rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".tif",
                               VSI_CACHE="TRUE", VSI_CACHE_SIZE="268435456", GDAL_CACHEMAX="512")
            env.__enter__()
            d = self._local.d = {"env": env}
        if key not in d:
            try:
                d[key] = rasterio.open(CHM_URL.format(key=key))
            except Exception:  # noqa: BLE001  (mosaico inexistente = sin cobertura)
                d[key] = None
        return d[key]

    def has_tile(self, lon, lat):
        return self._ds(quadkey(lon, lat, CHM_LEVEL)) is not None

    def window(self, lon_c, lat_c, z):
        import rasterio
        from rasterio.transform import from_bounds
        from rasterio.warp import Resampling, reproject

        ds = self._ds(quadkey(lon_c, lat_c, CHM_LEVEL))
        if ds is None:
            return None
        xmin, ymin, xmax, ymax = window_mercator_bounds(lon_c, lat_c, SIZE, MPP, z)
        dst = np.full((SIZE, SIZE), np.nan, np.float32)
        reproject(source=rasterio.band(ds, 1), destination=dst, dst_transform=from_bounds(xmin, ymin, xmax, ymax, SIZE, SIZE),
                  dst_crs="EPSG:3857", resampling=Resampling.bilinear, dst_nodata=np.nan, src_nodata=ds.nodata)
        return dst


def window_labels(lon, lat, chm, cover_grid, bld_grid, road_grid):
    cover = fill_polygons(cover_grid.near(lon, lat, WINDOW_M), lon, lat, SIZE, MPP)
    building = fill_polygons(bld_grid.near(lon, lat, WINDOW_M), lon, lat, SIZE, MPP) > 0
    road = rasterize(road_grid.near(lon, lat, WINDOW_M), lon, lat, SIZE, MPP)
    return make_labels(chm, cover, building, road)


def grid_centers(bbox, rng, spacing_m=None):
    """Centros en rejilla con desplazamiento aleatorio (cobertura uniforme de la zona, ventanas solapadas ~45 %)."""
    spacing = spacing_m or WINDOW_M * 0.55
    min_lon, min_lat, max_lon, max_lat = bbox
    lat_m = (min_lat + max_lat) / 2
    dlon = spacing / (M_PER_DEG_LON * math.cos(math.radians(lat_m)))
    dlat = spacing / M_PER_DEG_LAT
    out = []
    lat = min_lat
    while lat <= max_lat:
        lon = min_lon
        while lon <= max_lon:
            out.append((lon + rng.uniform(-0.3, 0.3) * dlon, lat + rng.uniform(-0.3, 0.3) * dlat))
            lon += dlon
        lat += dlat
    rng.shuffle(out)
    return out


def build_zone(name, bbox, out_dir, store, chm, *, max_windows=1300, min_veg=0.03, keep_empty=0.25, seed=0, workers=16, log=print):
    path = os.path.join(out_dir, f"{name}.npz")
    if os.path.exists(path):
        log(f"[{name}] ya existe, se reutiliza")
        return path
    rng = np.random.default_rng(seed)
    lon_m, lat_m = (bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2
    if not chm.has_tile(lon_m, lat_m):
        raise RuntimeError(f"[{name}] no hay altura de dosel (CHM) para esta zona")
    log(f"[{name}] consultando Overture (cobertura, edificios, vías)…")
    cover_grid = RoadGrid(query_cover(bbox))
    bld_grid = RoadGrid(query_buildings(bbox))
    road_grid = RoadGrid(query_segments(bbox))
    log(f"[{name}] {len(cover_grid.roads)} polígonos de cobertura · {len(bld_grid.roads)} edificios · {len(road_grid.roads)} vías")

    centers = grid_centers(bbox, rng)[: int(max_windows * 1.6)]
    need = {t for lon, lat in centers for t in tiles_for_window(lon, lat, WINDOW_M, store.z)}
    log(f"[{name}] {len(centers)} candidatas · {len(need)} teselas")
    failed = store.prefetch(need, progress=lambda i, n: log(f"[{name}]   teselas {i}/{n}"))
    if failed:
        log(f"[{name}] {failed} teselas no disponibles (esas ventanas se omiten)")
    coin = rng.random(len(centers))

    def work(i):
        lon, lat = centers[i]
        img = crop_window(store, lon, lat, SIZE, MPP)
        if img is None:
            return None
        h_m = chm.window(lon, lat, store.z)
        if h_m is None or not np.isfinite(h_m).any():
            return None
        y, hu = window_labels(lon, lat, h_m, cover_grid, bld_grid, road_grid)
        veg = float(np.isin(y, (1, 2)).mean())
        if veg < min_veg and coin[i] > keep_empty:
            return None
        if (y != 255).mean() < 0.15:  # casi todo «ignorar»: no enseña nada
            return None
        return img, y, hu, (lon, lat)

    X, Y, H, LL = [], [], [], []
    with ThreadPoolExecutor(workers) as ex:
        for r in ex.map(work, range(len(centers))):
            if r is None:
                continue
            X.append(r[0]); Y.append(r[1]); H.append(r[2]); LL.append(r[3])
            if len(X) >= max_windows:
                break
    if not X:
        raise RuntimeError(f"[{name}] ninguna ventana útil")
    os.makedirs(out_dir, exist_ok=True)
    tmp = path + ".tmp.npz"
    np.savez(tmp, x=np.stack(X), y=np.stack(Y), h=np.stack(H), lonlat=np.array(LL, np.float64))
    os.replace(tmp, path)
    ys = np.stack(Y)
    log(f"[{name}] guardado: {len(X)} ventanas · árbol {(ys == 1).mean():.1%} · bajo {(ys == 2).mean():.1%} · suelo {(ys == 0).mean():.1%} · ignorar {(ys == 255).mean():.1%}")
    return path


def load_shards(out_dir):
    files = sorted(f for f in os.listdir(out_dir) if f.endswith(".npz") and not f.endswith(".tmp.npz"))
    if not files:
        raise SystemExit(f"No hay shards en {out_dir}")
    xs, ys, hs, ll = [], [], [], []
    for f in files:
        d = np.load(os.path.join(out_dir, f))
        xs.append(d["x"]); ys.append(d["y"]); hs.append(d["h"]); ll.append(d["lonlat"])
    return np.concatenate(xs), np.concatenate(ys), np.concatenate(hs), np.concatenate(ll)
