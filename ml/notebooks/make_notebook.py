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
import kit.config as C, datetime
meta = export_onnx(
    model, f"{OUT}/road-net.onnx", SIZE,
    {"task": "road-segmentation", "m_per_px": M_PER_PX, "window_m": SIZE * M_PER_PX, "encoder": ENCODER,
     "threshold": metrics["threshold"], "metrics": metrics, "zones": list(ZONES), "overture_release": C.OVERTURE_RELEASE,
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

if __name__ == "__main__":
    {"roads": lambda: write("roads", ROADS)}[sys.argv[1]]()
