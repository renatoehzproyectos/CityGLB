"""Almacén de teselas con caché en disco (pon la caché en Drive para no descargar dos veces)."""
import os
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import requests
from PIL import Image

from .config import ESRI, TILE


def is_placeholder(arr):
    """«Map data not yet available» y teselas vacías: casi uniformes (poca varianza de luminancia)."""
    lum = arr[..., 0] * 0.3 + arr[..., 1] * 0.59 + arr[..., 2] * 0.11
    return float(lum.std()) < 3.5


class TileStore:
    def __init__(self, cache_dir, z=18, url=ESRI, workers=32, lru=2048):
        self.cache, self.z, self.url, self.workers = cache_dir, z, url, workers
        self._local = threading.local()
        self._lru = OrderedDict()
        self._lru_max = lru
        self._lock = threading.Lock()

    def _path(self, x, y):
        return os.path.join(self.cache, str(self.z), str(x), f"{y}.jpg")

    def _session(self):
        s = getattr(self._local, "s", None)
        if s is None:
            s = self._local.s = requests.Session()
            s.mount("https://", requests.adapters.HTTPAdapter(pool_connections=4, pool_maxsize=4))
        return s

    def _fetch(self, x, y, retries=3):
        p = self._path(x, y)
        if os.path.exists(p):
            return True
        os.makedirs(os.path.dirname(p), exist_ok=True)
        for k in range(retries):
            try:
                r = self._session().get(self.url.format(z=self.z, x=x, y=y), timeout=30)
                if r.status_code == 404:
                    break
                r.raise_for_status()
                tmp = f"{p}.{threading.get_ident()}.tmp"
                with open(tmp, "wb") as f:
                    f.write(r.content)
                os.replace(tmp, p)  # atómico: nunca queda una tesela a medias
                return True
            except Exception:  # noqa: BLE001
                time.sleep(0.5 * (k + 1))
        return False

    def prefetch(self, tiles, progress=None):
        """Descarga en paralelo las teselas que falten. Devuelve cuántas fallaron."""
        todo = [t for t in sorted(set(tiles)) if not os.path.exists(self._path(*t))]
        failed = 0
        with ThreadPoolExecutor(self.workers) as ex:
            for i, ok in enumerate(ex.map(lambda t: self._fetch(*t), todo)):
                failed += 0 if ok else 1
                if progress and (i % 500 == 0 or i == len(todo) - 1):
                    progress(i + 1, len(todo))
        return failed

    def image(self, x, y):
        """RGB uint8 [256,256,3] o None si la tesela falta o es un marcador de posición."""
        key = (x, y)
        with self._lock:
            if key in self._lru:
                self._lru.move_to_end(key)
                return self._lru[key]
        try:
            arr = np.asarray(Image.open(self._path(x, y)).convert("RGB"))
            if arr.shape[:2] != (TILE, TILE) or is_placeholder(arr):
                arr = None
        except Exception:  # noqa: BLE001
            arr = None
        with self._lock:
            self._lru[key] = arr
            if len(self._lru) > self._lru_max:
                self._lru.popitem(last=False)
        return arr
