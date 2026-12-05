"""Genera los .ipynb a partir de celdas escritas en Python (así se revisan y validan como código).
    python notebooks/make_notebook.py roads
"""
import ast
import json
import sys
import uuid


def md(s): return {"cell_type": "markdown", "id": uuid.uuid4().hex[:8], "metadata": {}, "source": s.strip("\n").splitlines(True)}
def code(s): return {"cell_type": "code", "id": uuid.uuid4().hex[:8], "metadata": {}, "execution_count": None, "outputs": [], "source": s.strip("\n").splitlines(True)}


def write(name, cells):
    for c in cells:  # cada celda de código debe compilar (sin las líneas mágicas ! y %)
        if c["cell_type"] == "code":
            src = "".join(l for l in c["source"] if not l.lstrip().startswith(("!", "%")))
            ast.parse(src)
    nb = {"cells": cells, "nbformat": 4, "nbformat_minor": 5,
          "metadata": {"accelerator": "GPU", "colab": {"gpuType": "T4", "provenance": []},
                       "kernelspec": {"display_name": "Python 3", "name": "python3"}, "language_info": {"name": "python"}}}
    path = f"{name}.ipynb"
    json.dump(nb, open(path, "w"), indent=1, ensure_ascii=False)
    print("escrito", path, len(cells), "celdas")


ROADS = [
md("""
# RoadNet — precisión de vías para CityGLB

Entrena un modelo que segmenta **calzada** en imagen aérea (256 px a 0,5 m/px). En el visor sirve para corregir el
**ancho real** y el **desplazamiento** de cada vía de Overture respecto de la imagen.

**Runtime → Change runtime type → T4 GPU.** Ejecuta las celdas en orden. Lo lento (descarga de teselas) queda en
caché en Drive: si se corta, vuelve a ejecutar y continúa donde estaba.

Tiempo orientativo en T4 *(estimación, aún no medida)*: dataset 10–20 min la primera vez (depende de la red), entrenamiento ~10–15 min, exportación < 1 min.
"""),
code("""
# 1 · Entorno
import subprocess, sys
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "segmentation-models-pytorch", "duckdb", "onnx", "onnxscript", "onnxruntime"], check=True)
import torch
assert torch.cuda.is_available(), "Activa la GPU: Runtime → Change runtime type → T4 GPU"
print(torch.__version__, torch.cuda.get_device_name(0))
"""),
code("""
# 2 · Drive (caché de teselas y resultados) y código de ml/
from google.colab import drive
drive.mount("/content/drive")
import os, sys
ROOT = "/content/drive/MyDrive/CityGLB"          # aquí van la caché, los shards y los modelos
ML_DIR = f"{ROOT}/ml"                              # sube la carpeta ml/ del proyecto a esta ruta
assert os.path.isdir(f"{ML_DIR}/kit"), f"Sube la carpeta ml/ a {ML_DIR}"
sys.path.insert(0, ML_DIR)
TILE_CACHE, SHARDS, OUT = f"{ROOT}/cache/tiles", f"{ROOT}/data_roads", f"{ROOT}/models"
for d in (TILE_CACHE, SHARDS, OUT): os.makedirs(d, exist_ok=True)
"""),
code("""
# 3 · Configuración
# Zonas de entrenamiento: min_lon, min_lat, max_lon, max_lat (~2 km). Mezcla climas, países y tipos de calle:
# cuantas más zonas distintas, mejor generaliza (y más precisa es en TU ciudad). Puedes añadir las tuyas.
ZONES = {
    "paris":         (2.318, 48.842, 2.345, 48.862),
    "berlin":        (13.395, 52.495, 13.425, 52.515),
    "phoenix":       (-112.100, 33.440, -112.070, 33.460),
    "buenos_aires":  (-58.450, -34.620, -58.420, -34.600),
    "tokio":         (139.640, 35.650, 139.670, 35.670),
    "nairobi":       (36.800, -1.300, 36.830, -1.280),
    "quebec_rural":  (-66.520, 49.095, -66.450, 49.135),   # Sainte-Anne-des-Monts (carretera rural, como en el reel)
    "texas_suburbio":(-97.780, 30.380, -97.750, 30.400),
}
WINDOWS_PER_ZONE = 1500        # ~12 000 ventanas ≈ 3 GB: cabe en la GPU de Colab y entrena en pocos minutos
ENCODER   = "mobilenet_v2"     # "resnet18" = más preciso pero ~4× más lento en el navegador
EPOCHS    = 20
BATCH     = 48
LR        = 1e-3
"""),
code("""
# 4 · Dataset (descarga paralela + caché en Drive; reanudable)
import time
from roads.build import build_zone, default_store
from kit.overture import resolve_release
print("Overture release:", resolve_release("transportation", "segment"))   # falla aquí, una sola vez, si no hay datos
store = default_store(TILE_CACHE, z=18)
t0 = time.time()
for name, bbox in ZONES.items():
    try:
        build_zone(name, bbox, SHARDS, store, max_windows=WINDOWS_PER_ZONE)
    except Exception as e:
        print(f"[{name}] OMITIDA: {e}")
print(f"dataset listo en {(time.time() - t0) / 60:.1f} min")
"""),
code("""
# 5 · Revisión visual: ¿la etiqueta cae sobre las calles? (verde = calzada segura, amarillo = duda)
import numpy as np, matplotlib.pyplot as plt
from roads.build import load_shards
X, Y, LL = load_shards(SHARDS)
print(X.shape, "· calzada segura:", f"{(Y == 1).mean():.1%}", "· duda:", f"{(Y == 255).mean():.1%}")
rng = np.random.default_rng(1)
fig, ax = plt.subplots(2, 4, figsize=(16, 8))
for a, i in zip(ax.ravel(), rng.choice(len(X), 8, replace=False)):
    ov = X[i].copy(); ov[Y[i] == 1] = (0.5 * ov[Y[i] == 1] + [0, 127, 0]).astype(np.uint8); ov[Y[i] == 255] = (0.7 * ov[Y[i] == 255] + [76, 76, 0]).astype(np.uint8)
    a.imshow(ov); a.axis("off")
plt.tight_layout(); plt.show()
"""),
code("""
# 6 · Entrenamiento (datos en GPU, fp16, EMA, parada temprana)
from kit.trainer import train_segmentation
from roads.model import make_net, SIZE, M_PER_PX
net = make_net(ENCODER)
model, metrics = train_segmentation(net, X, Y, LL, binary=True, n_classes=2, epochs=EPOCHS, batch=BATCH, lr=LR)
print("MEJOR validación:", metrics)
"""),
code("""
# 7 · Predicciones en validación (arriba imagen, centro etiqueta, abajo predicción)
import torch
from kit.trainer import spatial_split
from kit.export import Deployable
_, va = spatial_split(LL)
vi = np.where(va)[0][:: max(1, va.sum() // 6)][:6]
dep = Deployable(model, binary=True).cuda().eval()
with torch.no_grad():
    pr = dep(torch.from_numpy(X[vi]).cuda().permute(0, 3, 1, 2).float() / 255)[:, 0].cpu().numpy()
fig, ax = plt.subplots(3, 6, figsize=(18, 9))
for k, i in enumerate(vi):
    ax[0, k].imshow(X[i]); ax[1, k].imshow(np.where(Y[i] == 255, 0.5, Y[i]), vmin=0, vmax=1, cmap="gray"); ax[2, k].imshow(pr[k] > metrics["threshold"], cmap="gray")
    for r in range(3): ax[r, k].axis("off")
plt.tight_layout(); plt.show()
"""),
code("""
# 8 · Exportar a ONNX (verifica paridad con PyTorch) y guardar en Drive
from kit.export import export_onnx
from kit.overture import resolve_release
meta = export_onnx(
    model, f"{OUT}/road-net.onnx", SIZE,
    {"task": "road-segmentation", "m_per_px": M_PER_PX, "window_m": SIZE * M_PER_PX, "encoder": ENCODER,
     "threshold": metrics["threshold"], "metrics": metrics, "zones": list(ZONES), "overture_release": resolve_release("transportation", "segment"),
     "imagery": "Esri World Imagery z18"},
    binary=True, example=torch.from_numpy(X[vi]).permute(0, 3, 1, 2).float() / 255)
print(meta)
from google.colab import files
files.download(f"{OUT}/road-net.onnx"); files.download(f"{OUT}/road-net.json")
"""),
md("""
## Después

Copia `road-net.onnx` y `road-net.json` a `public/models/` del proyecto. Sin ellos el visor sigue funcionando igual
(el interruptor avisa y usa los datos de Overture).

**Licencias:** la imagen son teselas Esri World Imagery; revisa sus condiciones antes de **distribuir** el modelo entrenado.
"""),
]

VEG = [
md("""
# VegNet — precisión de vegetación para CityGLB

Un solo modelo multitarea sobre la imagen aérea (256 px a 0,6 m/px):

* **Clase por píxel:** suelo/construido · árbol · vegetación baja (césped, matorral, cultivo).
* **Altura de dosel (m):** da la altura real de cada árbol y, con la máscara, el radio de su copa.

**Etiquetas (abiertas):** altura de dosel Meta/WRI (1 m, CC BY 4.0) + cobertura del suelo, edificios y vías de Overture.
La altura de dosel es una *predicción* fechada, no verdad de campo: solo se etiqueta lo claramente alto/bajo y la franja
ambigua (1–3 m) se ignora. En el visor, donde el modelo no analiza se mantiene el detector clásico.

**Runtime → Change runtime type → T4 GPU.** Ejecuta en orden. La caché de teselas queda en Drive (reanudable).
Tiempo orientativo en T4 *(estimación, aún no medida)*: dataset 15–25 min la primera vez, entrenamiento ~15 min.
"""),
code("""
# 1 · Entorno
import subprocess, sys
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "segmentation-models-pytorch", "duckdb", "onnx", "onnxscript", "onnxruntime", "rasterio"], check=True)
import torch
assert torch.cuda.is_available(), "Activa la GPU: Runtime → Change runtime type → T4 GPU"
print(torch.__version__, torch.cuda.get_device_name(0))
"""),
code("""
# 2 · Drive y código de ml/
from google.colab import drive
drive.mount("/content/drive")
import os, sys
ROOT = "/content/drive/MyDrive/CityGLB"
ML_DIR = f"{ROOT}/ml"
assert os.path.isdir(f"{ML_DIR}/kit"), f"Sube la carpeta ml/ a {ML_DIR}"
sys.path.insert(0, ML_DIR)
TILE_CACHE, SHARDS, OUT = f"{ROOT}/cache/tiles", f"{ROOT}/data_veg", f"{ROOT}/models"
for d in (TILE_CACHE, SHARDS, OUT): os.makedirs(d, exist_ok=True)
"""),
code("""
# 3 · Configuración
# Zonas: min_lon, min_lat, max_lon, max_lat (~3 km). Mezcla bosque, parques, suburbios, clima seco y trópico:
# el modelo debe distinguir árbol de césped, de cultivo y de techo verde en TODAS partes.
ZONES = {
    "quebec_bosque":  (-66.520, 49.095, -66.450, 49.135),
    "seattle":        (-122.320, 47.670, -122.280, 47.700),
    "sacramento":     (-121.510, 38.545, -121.470, 38.575),
    "sao_paulo":      (-46.700, -23.600, -46.660, -23.570),
    "berlin":         (13.290, 52.465, 13.335, 52.495),
    "paris_bois":     (2.230, 48.850, 2.275, 48.880),
    "nairobi":        (36.770, -1.285, 36.810, -1.255),
    "tokio":          (139.600, 35.620, 139.640, 35.650),
    "texas_colinas":  (-97.900, 30.290, -97.860, 30.325),
    "sydney":         (151.170, -33.785, 151.215, -33.750),
}
WINDOWS_PER_ZONE = 1100        # ~11 000 ventanas ≈ 3,6 GB (imagen + clase + altura): cabe en la GPU de Colab
ENCODER = "mobilenet_v2"       # "resnet18" = más preciso pero ~4× más lento en el navegador
EPOCHS, BATCH, LR = 20, 48, 1e-3
"""),
code("""
# 4 · ¿Hay altura de dosel (CHM) en cada zona? (las que no, se descartan antes de descargar nada)
from veg.build import ChmReader
chm = ChmReader()
ok = {}
for name, (a, b, c, d) in ZONES.items():
    has = chm.has_tile((a + c) / 2, (b + d) / 2)
    print(f"{'✔' if has else '✘'} {name}")
    if has: ok[name] = ZONES[name]
assert ok, "Ninguna zona tiene CHM: revisa la conexión a AWS S3 (dataforgood-fb-data)"
ZONES = ok
"""),
code("""
# 5 · Dataset (descarga paralela de teselas y de altura de dosel; reanudable)
import time
from veg.build import build_zone
from roads.build import default_store
from kit.overture import resolve_release
for _t, _y in (("base", "land_cover"), ("buildings", "building"), ("transportation", "segment")):
    print("Overture release", _t, "/", _y, ":", resolve_release(_t, _y))   # falla aquí, una sola vez, si no hay datos
store = default_store(TILE_CACHE, z=18)
t0 = time.time()
for name, bbox in ZONES.items():
    try:
        build_zone(name, bbox, SHARDS, store, chm, max_windows=WINDOWS_PER_ZONE)
    except Exception as e:
        print(f"[{name}] OMITIDA: {e}")
print(f"dataset listo en {(time.time() - t0) / 60:.1f} min")
"""),
code("""
# 6 · Revisión visual: imagen · clases (verde oscuro = árbol, verde claro = baja, gris = suelo, negro = ignorar) · altura
import numpy as np, matplotlib.pyplot as plt
from veg.build import load_shards
X, Y, H, LL = load_shards(SHARDS)
print(X.shape, "· árbol", f"{(Y == 1).mean():.1%}", "· baja", f"{(Y == 2).mean():.1%}", "· suelo", f"{(Y == 0).mean():.1%}", "· ignorar", f"{(Y == 255).mean():.1%}")
pal = np.array([[150, 150, 150], [20, 110, 30], [150, 220, 90]] + [[0, 0, 0]] * 252, np.uint8)
rng = np.random.default_rng(1)
fig, ax = plt.subplots(3, 4, figsize=(16, 12))
for k, i in enumerate(rng.choice(len(X), 4, replace=False)):
    ax[0, k].imshow(X[i]); ax[1, k].imshow(pal[Y[i]]); ax[2, k].imshow(np.where(H[i] == 255, np.nan, H[i] / 4.0), vmin=0, vmax=30, cmap="viridis")
    for r in range(3): ax[r, k].axis("off")
plt.tight_layout(); plt.show()
"""),
code("""
# 7 · Entrenamiento (datos en GPU, fp16, EMA, parada temprana)
from kit.trainer import train_segmentation
from veg.model import make_net, SIZE, M_PER_PX, N_CLASSES, VegPost
net = make_net(ENCODER)
model, metrics = train_segmentation(net, X, Y, LL, height_u8=H, binary=False, n_classes=N_CLASSES, epochs=EPOCHS, batch=BATCH, lr=LR)
print("MEJOR validación:", metrics)
"""),
code("""
# 8 · Predicciones en validación (fila 1 imagen · 2 etiqueta · 3 predicción · 4 altura predicha en m)
from kit.trainer import spatial_split
from kit.export import Deployable
_, va = spatial_split(LL)
vi = np.where(va)[0][:: max(1, va.sum() // 5)][:5]
dep = Deployable(model, binary=False, post=VegPost()).cuda().eval()
with torch.no_grad():
    out = dep(torch.from_numpy(X[vi]).cuda().permute(0, 3, 1, 2).float() / 255).cpu().numpy()
fig, ax = plt.subplots(4, 5, figsize=(20, 16))
for k, i in enumerate(vi):
    ax[0, k].imshow(X[i]); ax[1, k].imshow(pal[Y[i]]); ax[2, k].imshow(pal[out[k, :3].argmax(0)]); ax[3, k].imshow(out[k, 3], vmin=0, vmax=30, cmap="viridis")
    for r in range(4): ax[r, k].axis("off")
plt.tight_layout(); plt.show()
"""),
code("""
# 9 · Exportar a ONNX (verifica paridad con PyTorch) y guardar en Drive
from kit.export import export_onnx
from kit.overture import resolve_release
from veg.labels import CLASSES
meta = export_onnx(
    model, f"{OUT}/veg-net.onnx", SIZE,
    {"task": "vegetation-segmentation", "m_per_px": M_PER_PX, "window_m": SIZE * M_PER_PX, "encoder": ENCODER,
     "classes": CLASSES, "channels": CLASSES + ["height_m"], "tree_threshold": 0.5, "metrics": metrics,
     "zones": list(ZONES), "overture_release": resolve_release("base", "land_cover"),
     "imagery": "Esri World Imagery z18", "labels": "Meta/WRI CHM v1 + Overture land_cover/buildings/segments"},
    binary=False, post=VegPost(), example=torch.from_numpy(X[vi]).permute(0, 3, 1, 2).float() / 255)
print(meta)
from google.colab import files
files.download(f"{OUT}/veg-net.onnx"); files.download(f"{OUT}/veg-net.json")
"""),
md("""
## Después

Copia `veg-net.onnx` y `veg-net.json` a `public/models/`. Sin ellos el visor usa el detector clásico por color.

**Licencias:** imagen = teselas Esri World Imagery (revisa sus condiciones antes de **distribuir** el modelo);
altura de dosel = Meta/WRI, CC BY 4.0 (cita: «High Resolution Canopy Height Maps by WRI and Meta»); Overture = ODbL/CDLA según capa.
"""),
]

if __name__ == "__main__":
    {"roads": lambda: write("roads", ROADS), "vegetation": lambda: write("vegetation", VEG)}[sys.argv[1]]()
