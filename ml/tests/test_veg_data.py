"""Pruebas de datos de VegNet (sin torch ni red)."""
import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from kit import geo  # noqa: E402
from veg import build, labels  # noqa: E402

LON, LAT = -66.49, 49.12


class GeoExtraTests(unittest.TestCase):
    def test_quadkey_matches_meta_tile(self):
        # Meta documenta la tesela «023013213» con una esquina en (-115.3125, 33.13755); decodificada es la x=91,y=205 del
        # zoom 9: lon [-116.0156, -115.3125], lat [33.1376, 33.7243]. Un punto dentro debe dar ese id.
        self.assertEqual(geo.quadkey(-115.6, 33.4, 9), "023013213")
        self.assertEqual(geo.quadkey(-115.0, 33.4, 9), "023013302")  # la vecina del este
        self.assertEqual(len(geo.quadkey(LON, LAT, 9)), 9)
        self.assertTrue(geo.quadkey(LON, LAT, 9).startswith(geo.quadkey(LON, LAT, 5)))

    def test_mercator_bounds_center_and_size(self):
        xmin, ymin, xmax, ymax = geo.window_mercator_bounds(LON, LAT, 256, 0.6, 18)
        cx = LON * geo.MERC_HALF / 180
        cy = math.log(math.tan(math.pi / 4 + math.radians(LAT) / 2)) * 6378137.0
        self.assertAlmostEqual((xmin + xmax) / 2, cx, delta=0.05)
        self.assertAlmostEqual((ymin + ymax) / 2, cy, delta=0.05)
        # tamaño en metros mercator = metros reales / cos(lat)
        self.assertAlmostEqual(xmax - xmin, 256 * 0.6 / math.cos(math.radians(LAT)), delta=0.05)
        self.assertGreater(ymax, ymin)


class WktTests(unittest.TestCase):
    def test_polygon_with_hole(self):
        p = labels.parse_polygons("POLYGON ((0 0, 4 0, 4 4, 0 4, 0 0), (1 1, 2 1, 2 2, 1 1))")
        self.assertEqual(len(p), 1)
        self.assertEqual(len(p[0]), 2)
        self.assertEqual(p[0][0][1], (4.0, 0.0))

    def test_multipolygon(self):
        p = labels.parse_polygons("MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0)), ((5 5, 6 5, 6 6, 5 5), (5.2 5.1, 5.5 5.1, 5.5 5.4, 5.2 5.1)))")
        self.assertEqual([len(x) for x in p], [1, 2])

    def test_fill_orientation_and_hole(self):
        e = 1 / (geo.M_PER_DEG_LON * math.cos(math.radians(LAT)))
        n = 1 / geo.M_PER_DEG_LAT
        # cuadrado de 40 m centrado 30 m al este, con hueco de 10 m
        outer = [(LON + (30 - 20) * e, LAT - 20 * n), (LON + (30 + 20) * e, LAT - 20 * n), (LON + 50 * e, LAT + 20 * n), (LON + 10 * e, LAT + 20 * n)]
        hole = [(LON + 25 * e, LAT - 5 * n), (LON + 35 * e, LAT - 5 * n), (LON + 35 * e, LAT + 5 * n), (LON + 25 * e, LAT + 5 * n)]
        m = labels.fill_polygons([{"poly": [outer, hole], "value": 3}], LON, LAT, 256, 0.5)
        self.assertEqual(m[128, 128 + 60], 0)                # hueco: centro del cuadrado (30 m al este)
        self.assertEqual(m[128, 128 + 40], 3)                # dentro del polígono, fuera del hueco
        self.assertEqual(m[128 - 30, 128 + 60], 3)           # 15 m al norte del hueco, aún dentro
        self.assertEqual(m[128, 128 - 20], 0)                # fuera (al oeste)


class LabelTests(unittest.TestCase):
    def setUp(self):
        self.s = (8, 8)
        self.chm = np.zeros(self.s, np.float32)
        self.cover = np.zeros(self.s, np.uint8)
        self.bld = np.zeros(self.s, bool)
        self.road = np.zeros(self.s, np.uint8)

    def run_(self):
        return labels.make_labels(self.chm, self.cover, self.bld, self.road)

    def test_tree_low_ground_ignore(self):
        self.chm[0, 0] = 12.0                                  # árbol alto
        self.chm[0, 1] = 2.0                                   # ambiguo
        self.cover[1, :] = labels.COVER_GRASS                  # césped con dosel ~0 m
        self.cover[2, :] = labels.COVER_SEALED                 # urbano con dosel ~0 m
        y, h = self.run_()
        self.assertEqual(y[0, 0], labels.TREE)
        self.assertEqual(y[0, 1], labels.IGNORE)
        self.assertTrue((y[1] == labels.LOW).all())
        self.assertTrue((y[2] == labels.GROUND).all())
        self.assertEqual(h[0, 0], 48)                          # 12 m × 4
        self.assertEqual(h[0, 1], 8)

    def test_building_never_tree_and_height_zero(self):
        self.chm[:] = 15.0                                     # el modelo de dosel «ve» altura sobre el edificio
        self.bld[3:5, 3:5] = True
        y, h = self.run_()
        self.assertTrue((y[3:5, 3:5] == labels.GROUND).all())
        self.assertTrue((h[3:5, 3:5] == 0).all())
        self.assertEqual(y[0, 0], labels.TREE)

    def test_tree_over_road_wins_but_open_road_is_ground(self):
        self.road[4, :] = 1
        self.chm[4, 2] = 9.0                                   # copa sobre la calzada
        y, _ = self.run_()
        self.assertEqual(y[4, 2], labels.TREE)
        self.assertEqual(y[4, 5], labels.GROUND)

    def test_road_edge_band_ignored_for_low_vegetation(self):
        self.cover[:] = labels.COVER_GRASS
        self.road[0, :] = 255
        y, _ = self.run_()
        self.assertTrue((y[0] == labels.IGNORE).all())
        self.assertTrue((y[1] == labels.LOW).all())

    def test_invalid_chm_is_unknown_height(self):
        self.chm[:] = np.nan
        self.chm[0, 0] = -9999
        y, h = self.run_()
        self.assertTrue((h == 255).all())
        self.assertTrue((y == labels.IGNORE).all())

    def test_height_clipped_to_uint8(self):
        self.chm[0, 0] = 70.0
        _, h = self.run_()
        self.assertEqual(h[0, 0], 254)


class BuilderTests(unittest.TestCase):
    def test_grid_centers_inside_and_dense_enough(self):
        bbox = (LON, LAT, LON + 0.02, LAT + 0.015)
        c = build.grid_centers(bbox, np.random.default_rng(0))
        self.assertGreater(len(c), 50)
        for lon, lat in c:
            self.assertTrue(bbox[0] - 0.003 <= lon <= bbox[2] + 0.003 and bbox[1] - 0.003 <= lat <= bbox[3] + 0.003)

    def test_window_labels_end_to_end(self):
        e = 1 / (geo.M_PER_DEG_LON * math.cos(math.radians(LAT)))
        sq = lambda cx, cz, h: [(LON + (cx - h) * e, LAT + (cz - h) / geo.M_PER_DEG_LAT), (LON + (cx + h) * e, LAT + (cz - h) / geo.M_PER_DEG_LAT), (LON + (cx + h) * e, LAT + (cz + h) / geo.M_PER_DEG_LAT), (LON + (cx - h) * e, LAT + (cz + h) / geo.M_PER_DEG_LAT)]  # noqa: E731
        grid = lambda ring, v: build.RoadGrid([{"pts": ring, "poly": [ring], "value": v}])  # noqa: E731
        cover = grid(sq(0, 0, 60), labels.COVER_GRASS)
        bld = grid(sq(-30, 0, 10), 1)
        road = build.RoadGrid([])
        chm = np.zeros((256, 256), np.float32)
        chm[100:110, 150:160] = 10.0                          # un árbol al este del centro
        y, h = build.window_labels(LON, LAT, chm, cover, bld, road)
        self.assertEqual(y[105, 155], labels.TREE)
        self.assertEqual(y[128, 128 - 60], labels.GROUND)    # edificio 30 m al oeste (60 px)
        self.assertEqual(y[128, 128 + 40], labels.LOW)       # césped sin dosel
        self.assertEqual(h[105, 155], 40)


if __name__ == "__main__":
    unittest.main()
