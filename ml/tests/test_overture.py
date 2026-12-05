"""Resolución del release de Overture (sin red: requests simulado)."""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from kit import overture  # noqa: E402

LIST_XML = """<?xml version="1.0"?><ListBucketResult><Prefix>release/</Prefix><CommonPrefixes><Prefix>release/2026-09-17.0/</Prefix></CommonPrefixes>
<CommonPrefixes><Prefix>release/2026-11-19.0/</Prefix></CommonPrefixes><CommonPrefixes><Prefix>release/2026-10-22.0/</Prefix></CommonPrefixes></ListBucketResult>"""


class Resp:
    def __init__(self, text, ok=True):
        self.text, self.ok = text, ok

    def raise_for_status(self):
        pass


class OvertureTests(unittest.TestCase):
    def setUp(self):
        overture._cache.clear()

    def test_parse_releases_newest_first(self):
        self.assertEqual(overture.parse_releases(LIST_XML), ["2026-11-19.0", "2026-10-22.0", "2026-09-17.0"])

    def test_falls_back_to_newest_release_with_files(self):
        def fake_get(url, params=None, timeout=None):
            if params.get("delimiter"):
                return Resp(LIST_XML)
            has = "release/2026-11-19.0/" in params["prefix"]
            return Resp("<Key>x</Key>" if has else "<ListBucketResult/>")
        logs = []
        with mock.patch.object(overture.requests, "get", fake_get):
            self.assertEqual(overture.resolve_release("transportation", "segment", preferred="2026-08-19.0", log=logs.append), "2026-11-19.0")
        self.assertTrue(any("ya no existe" in m for m in logs))

    def test_keeps_preferred_when_it_exists(self):
        calls = []
        def fake_get(url, params=None, timeout=None):
            calls.append(params)
            if params.get("delimiter"):
                return Resp(LIST_XML)
            return Resp("<Key>x</Key>")
        with mock.patch.object(overture.requests, "get", fake_get):
            self.assertEqual(overture.resolve_release("base", "land_cover", preferred="2026-10-22.0"), "2026-10-22.0")

    def test_raises_clearly_when_nothing_has_the_type(self):
        def fake_get(url, params=None, timeout=None):
            return Resp(LIST_XML if params.get("delimiter") else "<ListBucketResult/>")
        with mock.patch.object(overture.requests, "get", fake_get):
            with self.assertRaises(RuntimeError):
                overture.resolve_release("buildings", "building", preferred="2026-08-19.0")

    def test_parquet_source_uses_resolved_release(self):
        src = overture.parquet_source("base", "land_cover", release="2026-11-19.0")
        self.assertIn("release/2026-11-19.0/theme=base/type=land_cover/*", src)


if __name__ == "__main__":
    unittest.main()
