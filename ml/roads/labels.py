"""Etiquetas de vías: rasteriza segmentos de Overture a una máscara por ventana.

Las etiquetas vectoriales NO coinciden píxel a píxel con la imagen (desfases de 1–5 m, anchos
estimados). Por eso la máscara es de tres estados y no un dibujo «a todo el ancho»:

    1   centro de calzada            (seguro: asfalto)
    255 banda de duda alrededor del borde y vías no asfaltadas/ocultas (no cuenta en la pérdida)
    0   lejos de toda vía            (seguro: no es calzada)

El borde exacto lo aprende el modelo de la apariencia de la imagen (el asfalto se parece a sí mismo).
Mantener `ROAD_WIDTH` = src/lib/city/roads/roads.ts `roadWidth` (anchos por clase).
"""
import numpy as np
from PIL import Image, ImageDraw

from kit.geo import lonlat_to_local_m

IGNORE = 255
TOL_M = 1.5  # banda de duda a cada lado del borde nominal

# Clases que forman calzada para vehículos (= isCarriageway en road-spec.ts)
NON_CARRIAGEWAY = {"footway", "path", "steps", "cycleway", "bridleway", "sidewalk", "crosswalk", "pedestrian", "rail"}


def road_width(cls, sub=None):
    """= roadWidth() de roads.ts."""
    if sub == "link" and cls in ("motorway", "trunk", "primary", "secondary", "tertiary"):
        return 6.5 if cls in ("motorway", "trunk") else 6.0 if cls == "primary" else 5.5
    return {
        "motorway": 13, "trunk": 11, "primary": 10, "secondary": 8.5, "tertiary": 7.5,
        "residential": 6, "living_street": 6, "unclassified": 6,
        "service": 3.8, "driveway": 3.8, "alley": 3.8, "parking_aisle": 3.8,
        "rail": 5, "pedestrian": 4, "track": 3.2,
        "footway": 2, "path": 2, "steps": 2, "cycleway": 2, "bridleway": 2, "sidewalk": 2, "crosswalk": 2,
    }.get(cls, 5.5)


def is_paved(surface):
    return surface in (None, "", "paved", "asphalt", "concrete")


def rasterize(roads, lon_c, lat_c, size_px, mpp):
    """roads: lista de dicts {cls, sub, width (m|None), pts [(lon,lat)…], tunnel, surface}.
    Devuelve uint8 [size, size] con 0 / 1 / 255. Norte arriba, centro de la imagen = (lon_c, lat_c)."""
    half = size_px / 2

    def to_px(pts):
        out = []
        for lon, lat in pts:
            e, n = lonlat_to_local_m(lon, lat, lon_c, lat_c)
            out.append((half + e / mpp, half - n / mpp))
        return out

    ignore_img = Image.new("L", (size_px, size_px), 0)
    pos_img = Image.new("L", (size_px, size_px), 0)
    di, dp = ImageDraw.Draw(ignore_img), ImageDraw.Draw(pos_img)

    for r in roads:
        px = to_px(r["pts"])
        if len(px) < 2:
            continue
        w = r.get("width") or road_width(r["cls"], r.get("sub"))
        drivable = r["cls"] not in NON_CARRIAGEWAY and not r.get("tunnel") and is_paved(r.get("surface"))
        wide = max(2, round((w + 2 * TOL_M) / mpp))
        di.line(px, fill=255, width=wide, joint="curve")
        if drivable:
            core = max(2, round(max(w * 0.5, w - 2 * TOL_M) / mpp))
            dp.line(px, fill=255, width=core, joint="curve")
    ig, po = np.asarray(ignore_img) > 0, np.asarray(pos_img) > 0
    out = np.zeros((size_px, size_px), np.uint8)
    out[ig] = IGNORE
    out[po] = 1
    return out


def road_cover(label):
    """Fracción de píxeles de calzada segura (para equilibrar el dataset)."""
    return float((label == 1).mean())
