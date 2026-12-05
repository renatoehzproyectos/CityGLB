"""Resolución del release de Overture Maps. Overture retira releases antiguos del bucket, así que una constante fija
acaba apuntando a archivos que ya no existen («No files found that match the pattern»). Igual que el visor
(fetch-overture.ts → resolveRelease): se lista el bucket y se usa el más reciente que tenga el tema pedido."""
import re

import requests

from .config import OVERTURE_RELEASE

BUCKET_HTTP = "https://overturemaps-us-west-2.s3.amazonaws.com"
BUCKET_S3 = "s3://overturemaps-us-west-2"
_cache = {}


def parse_releases(xml):
    """XML de ListObjectsV2 (delimiter='/') → nombres de release, del más reciente al más antiguo."""
    names = re.findall(r"<Prefix>release/([^/<]+)/</Prefix>", xml)
    return sorted(set(names), reverse=True)  # yyyy-mm-dd.n ordena bien como texto


def list_releases(timeout=30):
    r = requests.get(BUCKET_HTTP, params={"list-type": "2", "prefix": "release/", "delimiter": "/"}, timeout=timeout)
    r.raise_for_status()
    return parse_releases(r.text)


def has_files(release, theme, typ, timeout=30):
    r = requests.get(BUCKET_HTTP, params={"list-type": "2", "prefix": f"release/{release}/theme={theme}/type={typ}/", "max-keys": "1"}, timeout=timeout)
    return r.ok and "<Key>" in r.text


def resolve_release(theme, typ, preferred=OVERTURE_RELEASE, log=print):
    """Release más reciente que tiene `theme/type` (se intenta primero `preferred`). Resultado en caché."""
    key = (theme, typ)
    if key in _cache:
        return _cache[key]
    candidates = [preferred] + [r for r in list_releases() if r != preferred]
    for rel in candidates[:8]:
        if has_files(rel, theme, typ):
            if rel != preferred:
                log(f"[overture] release {preferred} ya no existe; se usa {rel}")
            _cache[key] = rel
            return rel
    raise RuntimeError(f"Ningún release reciente de Overture tiene theme={theme}/type={typ}; revisa la conexión o el bucket.")


def parquet_source(theme, typ, release=None):
    """Expresión SQL de DuckDB para leer un tipo de Overture (release resuelto si no se da)."""
    rel = release or resolve_release(theme, typ)
    return f"read_parquet('{BUCKET_S3}/release/{rel}/theme={theme}/type={typ}/*', hive_partitioning=1)"
