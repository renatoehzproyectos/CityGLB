"""Etiquetas de vegetación para VegNet a partir de altura de dosel (CHM) + cobertura del suelo + edificios + vías.

Clases (salida del modelo):   0 = suelo / construido   1 = árbol   2 = vegetación baja (césped, matorral, cultivo)
Etiqueta 255 = «ignorar» (zona ambigua: no cuenta en la pérdida).  Altura: uint8 = metros × 4 (255 = sin dato).

La altura de dosel (Meta/WRI, 1 m) es una PREDICCIÓN, no verdad de campo, y está fechada. Por eso:
  · solo se etiqueta como árbol lo claramente alto (≥ TREE_MIN_H) y como bajo lo claramente bajo (< LOW_MAX_H);
  · la franja intermedia (arbustos, bordes de copa, errores) se ignora;
  · el «no vegetación» se toma de fuentes independientes (edificios, calzada, cobertura urbana/desnuda).
Mantener los códigos de cobertura = COVER en src/lib/city/nature/vegetation.ts.
"""
import re

import numpy as np
from PIL import Image, ImageDraw

from kit.geo import lonlat_to_local_m

IGNORE = 255
GROUND, TREE, LOW = 0, 1, 2
CLASSES = ["ground", "tree", "low"]
TREE_MIN_H = 3.0
LOW_MAX_H = 1.0
H_SCALE = 4.0  # uint8 = metros × 4  → 0..63,75 m
COVER = {"forest": 1, "mangrove": 1, "grass": 2, "moss": 2, "shrub": 3, "crop": 4, "wetland": 5,
         "urban": 6, "barren": 6, "snow": 6}
COVER_FOREST, COVER_GRASS, COVER_SHRUB, COVER_CROP, COVER_WETLAND, COVER_SEALED = 1, 2, 3, 4, 5, 6


def parse_polygons(wkt):
    """POLYGON / MULTIPOLYGON (WKT) → [[anillo_exterior, hueco…], …]; cada anillo = [(lon, lat), …]."""
    s = wkt.strip()
    ring_depth = 3 if s.upper().startswith("MULTI") else 2
    body = s[s.index("("):]
    polys, poly, depth, buf = [], None, 0, ""
    for ch in body:
        if ch == "(":
            depth += 1
            buf = ""
            if depth == ring_depth - 1:
                poly = []
        elif ch == ")":
            if depth == ring_depth and buf.strip():
                nums = re.findall(r"-?\d+\.?\d*(?:e-?\d+)?", buf, re.I)
                ring = [(float(nums[i]), float(nums[i + 1])) for i in range(0, len(nums) - 1, 2)]
                if len(ring) >= 3:
                    poly.append(ring)
            if depth == ring_depth - 1 and poly:
                polys.append(poly)
                poly = None
            depth -= 1
            buf = ""
        else:
            buf += ch
    return polys


def fill_polygons(items, lon_c, lat_c, size_px, mpp, default_value=1):
    """items: [{'poly': [anillos], 'value': int}] → uint8 [size, size]. Huecos = 0. Norte arriba."""
    half = size_px / 2
    img = Image.new("L", (size_px, size_px), 0)
    d = ImageDraw.Draw(img)
    for it in items:
        for k, ring in enumerate(it["poly"]):
            px = []
            for lon, lat in ring:
                e, n = lonlat_to_local_m(lon, lat, lon_c, lat_c)
                px.append((half + e / mpp, half - n / mpp))
            d.polygon(px, fill=it.get("value", default_value) if k == 0 else 0)
    return np.asarray(img)


def make_labels(chm, cover, building, road):
    """chm float32 [H,W] (m, NaN = sin dato) · cover uint8 [H,W] (códigos COVER) · building bool · road uint8 (0/1/255 de roads.labels).
    → (y uint8 [H,W] ∈ {0,1,2,255}, h uint8 [H,W] = metros×4, 255 = sin dato)."""
    chm = np.asarray(chm, np.float32)
    valid = np.isfinite(chm) & (chm >= 0) & (chm < 80)
    h = np.where(valid, chm, 0.0)
    y = np.full(chm.shape, IGNORE, np.uint8)

    low_cover = np.isin(cover, (COVER_GRASS, COVER_SHRUB, COVER_CROP))
    y[valid & low_cover & (h < LOW_MAX_H)] = LOW
    y[valid & (cover == COVER_SEALED) & (h < LOW_MAX_H)] = GROUND
    y[(road == 1) & (~valid | (h < TREE_MIN_H))] = GROUND       # calzada segura (si un árbol la cubre, gana el árbol)
    y[valid & (h >= TREE_MIN_H)] = TREE
    y[(road == 255) & (y == LOW)] = IGNORE                       # borde de calzada: duda
    y[building] = GROUND                                         # un edificio nunca es árbol ni césped

    hu = np.where(valid, np.minimum(np.round(h * H_SCALE), 254), 255).astype(np.uint8)
    hu[building] = 0
    return y, hu
