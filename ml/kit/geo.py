"""Geometría de teselas Web Mercator y recortes de ventana a resolución fija (m/px)."""
import math

import numpy as np
from PIL import Image

from .config import TILE

EARTH_M = 156543.03392  # m/px en el ecuador, zoom 0
M_PER_DEG_LAT = 110540.0
M_PER_DEG_LON = 111320.0


def lonlat_to_px(lon, lat, z):
    """lon/lat → píxel global Web Mercator (zoom z)."""
    n = TILE * 2**z
    x = (lon + 180.0) / 360.0 * n
    r = math.radians(lat)
    y = (1.0 - math.log(math.tan(r) + 1.0 / math.cos(r)) / math.pi) / 2.0 * n
    return x, y


def native_mpp(lat, z):
    """Metros por píxel reales de una tesela a esa latitud."""
    return EARTH_M * math.cos(math.radians(lat)) / 2**z


def lonlat_to_local_m(lon, lat, lon_c, lat_c):
    """Metros (este, norte) respecto al centro; aproximación equirrectangular válida a escala de ventana."""
    return (lon - lon_c) * M_PER_DEG_LON * math.cos(math.radians(lat_c)), (lat - lat_c) * M_PER_DEG_LAT


def tiles_for_window(lon_c, lat_c, window_m, z):
    """Conjunto de teselas (x, y) que cubren la ventana de `window_m` metros centrada en el punto."""
    cx, cy = lonlat_to_px(lon_c, lat_c, z)
    half = window_m / native_mpp(lat_c, z) / 2
    return [
        (tx, ty)
        for ty in range(int((cy - half) // TILE), int((cy + half) // TILE) + 1)
        for tx in range(int((cx - half) // TILE), int((cx + half) // TILE) + 1)
    ]


def crop_window(store, lon_c, lat_c, size_px, mpp):
    """RGB uint8 [size, size, 3], norte arriba, `mpp` metros por píxel, centrado en (lon_c, lat_c).

    Devuelve None si falta alguna tesela (zona sin imagen real). Remuestrea con filtro bicúbico
    con antialiasing, así el mismo recorte sirve de 0,3 a 0,6 m/px nativos.
    """
    z = store.z
    window_m = size_px * mpp
    cx, cy = lonlat_to_px(lon_c, lat_c, z)
    half = window_m / native_mpp(lat_c, z) / 2
    x0, y0, x1, y1 = cx - half, cy - half, cx + half, cy + half
    tx0, ty0, tx1, ty1 = int(x0 // TILE), int(y0 // TILE), int(x1 // TILE), int(y1 // TILE)
    mosaic = np.zeros(((ty1 - ty0 + 1) * TILE, (tx1 - tx0 + 1) * TILE, 3), np.uint8)
    for ty in range(ty0, ty1 + 1):
        for tx in range(tx0, tx1 + 1):
            img = store.image(tx, ty)
            if img is None:
                return None
            mosaic[(ty - ty0) * TILE:(ty - ty0 + 1) * TILE, (tx - tx0) * TILE:(tx - tx0 + 1) * TILE] = img
    ox, oy = tx0 * TILE, ty0 * TILE
    out = Image.fromarray(mosaic).resize((size_px, size_px), Image.BICUBIC, box=(x0 - ox, y0 - oy, x1 - ox, y1 - oy))
    return np.asarray(out)
