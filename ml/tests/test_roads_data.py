"""Pruebas de la parte de datos (sin torch ni red):  python -m unittest discover -s tests -v   (desde ml/)"""
import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from kit import geo  # noqa: E402
from kit.tiles import is_placeholder  # noqa: E402
from roads import build, labels  # noqa: E402

LON, LAT = -66.49, 49.12  # Sainte-Anne-des-Monts


def east(m, lat=LAT):
    return m / (geo.M_PER_DEG_LON * math.cos(math.radians(lat)))


class FakeStore:
    """Teselas sintéticas: un punto brillante en el píxel global dado."""

    def __init__(self, z, bright):
        self.z, self.bright = z, bright

    def image(self, tx, ty):
        a = np.zeros((256, 256, 3), np.uint8)
        a[..., :] = 40
        a[::7, ::5] = 90  # textura para que no sea «marcador de posición»
        gx, gy = self.bright
        if tx * 256 <= gx < (tx + 1) * 256 and ty * 256 <= gy < (ty + 1) * 256:
            a[int(gy - ty * 256) - 3:int(gy - ty * 256) + 4, int(gx - tx * 256) - 3:int(gx - tx * 256) + 4] = 255
        return a


class GeoTests(unittest.TestCase):
    def test_native_mpp(self):
        self.assertAlmostEqual(geo.native_mpp(0, 18), 0.5972, places=3)
        self.assertLess(geo.native_mpp(60, 18), geo.native_mpp(0, 18) * 0.51)

    def test_crop_is_centered_and_north_up(self):
        z = 18
        gx, gy = geo.lonlat_to_px(LON, LAT, z)
        img = geo.crop_window(FakeStore(z, (gx, gy)), LON, LAT, 256, 0.5)
        ys, xs = np.where(img[..., 0] > 200)
        self.assertAlmostEqual(xs.mean(), 128, delta=2)
        self.assertAlmostEqual(ys.mean(), 128, delta=2)
        # un punto 20 m al este y 10 m al norte debe caer a la derecha y ARRIBA del centro
        gx2, gy2 = geo.lonlat_to_px(LON + east(20), LAT + 10 / geo.M_PER_DEG_LAT, z)
        img2 = geo.crop_window(FakeStore(z, (gx2, gy2)), LON, LAT, 256, 0.5)
        ys, xs = np.where(img2[..., 0] > 200)
        self.assertAlmostEqual(xs.mean(), 128 + 40, delta=3)
        self.assertAlmostEqual(ys.mean(), 128 - 20, delta=3)

    def test_missing_tile_returns_none(self):
        class Empty:
            z = 18
            def image(self, *_): return None
        self.assertIsNone(geo.crop_window(Empty(), LON, LAT, 256, 0.5))

    def test_placeholder_detection(self):
        self.assertTrue(is_placeholder(np.full((256, 256, 3), 200, np.uint8)))
        self.assertFalse(is_placeholder(np.random.default_rng(0).integers(0, 255, (256, 256, 3), dtype=np.uint8)))


class LabelTests(unittest.TestCase):
    def road(self, cls="residential", dn=0.0, **kw):
        dlat = dn / geo.M_PER_DEG_LAT
        return {"cls": cls, "sub": None, "width": kw.get("width"), "surface": kw.get("surface"),
                "tunnel": kw.get("tunnel", False), "pts": [(LON - east(100), LAT + dlat), (LON + east(100), LAT + dlat)]}

    def test_three_states_across_a_road(self):
        lab = labels.rasterize([self.road(width=6)], LON, LAT, 256, 0.5)
        col = lab[:, 128]
        self.assertEqual(col[128], 1)                       # eje: calzada segura
        self.assertEqual(col[128 + 5], labels.IGNORE)       # 2,5 m del eje: duda
        self.assertEqual(col[128 - 5], labels.IGNORE)
        self.assertEqual(col[128 + 14], 0)                  # 7 m: no es calzada
        self.assertEqual(col[128 - 14], 0)

    def test_north_offset_moves_up(self):
        lab = labels.rasterize([self.road(dn=20, width=6)], LON, LAT, 256, 0.5)
        self.assertEqual(lab[128 - 40, 128], 1)             # 20 m al norte = 40 px arriba

    def test_footway_tunnel_dirt_are_ignore_only(self):
        for r in (self.road("footway"), self.road(tunnel=True), self.road(surface="dirt")):
            lab = labels.rasterize([r], LON, LAT, 256, 0.5)
            self.assertFalse((lab == 1).any())
            self.assertTrue((lab == labels.IGNORE).any())

    def test_road_wins_over_neighbour_ignore_band(self):
        a, b = self.road(width=6), self.road("footway", dn=2.0)
        lab = labels.rasterize([b, a], LON, LAT, 256, 0.5)  # el orden no importa
        self.assertEqual(lab[128, 128], 1)

    def test_widths_match_app(self):
        self.assertEqual(labels.road_width("motorway"), 13)
        self.assertEqual(labels.road_width("primary", "link"), 6.0)
        self.assertEqual(labels.road_width("footway"), 2)


class BuildTests(unittest.TestCase):
    def test_parse_wkt(self):
        self.assertEqual(build.parse_lines("LINESTRING (1 2, 3 4)"), [[(1.0, 2.0), (3.0, 4.0)]])
        self.assertEqual(len(build.parse_lines("MULTILINESTRING ((0 0, 1 1), (2 2, 3 3, 4 4))")), 2)

    def test_overture_fields(self):
        self.assertEqual(build._first_value([{"value": "asphalt"}]), "asphalt")
        self.assertIsNone(build._first_value(None))
        self.assertTrue(build._has_flag([{"values": ["is_tunnel"]}], "is_tunnel"))
        self.assertFalse(build._has_flag([{"values": ["is_bridge"]}], "is_tunnel"))

    def test_grid_and_sampling(self):
        roads = [{"cls": "primary", "sub": None, "width": None, "surface": None, "tunnel": False,
                  "pts": [(LON - east(500), LAT), (LON + east(500), LAT)]}]
        g = build.RoadGrid(roads)
        self.assertEqual(len(g.near(LON, LAT, 64)), 1)
        self.assertEqual(len(g.near(LON, LAT + 0.05, 64)), 0)
        bbox = (LON - 0.01, LAT - 0.01, LON + 0.01, LAT + 0.01)
        c = build.sample_centers(roads, np.random.default_rng(0), bbox, 1000)
        self.assertGreater(len(c), 6)
        self.assertEqual(len(c), len(set((round(a, 5), round(b, 5)) for a, b in c)))
        for lon, lat in c:  # cada centro queda a ≤ ~jitter de la vía
            self.assertLess(abs(lat - LAT) * geo.M_PER_DEG_LAT, 45)


if __name__ == "__main__":
    unittest.main()
