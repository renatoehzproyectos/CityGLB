"""Exporta a ONNX para onnxruntime-web con la normalización DENTRO (el navegador envía píxeles/255)
y comprueba que ONNX y PyTorch dan lo mismo antes de dar el modelo por bueno."""
import datetime
import json
import os

import numpy as np
import torch
import torch.nn as nn

IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)


class Deployable(nn.Module):
    """[N,3,H,W] RGB en 0..1 → probabilidades (sigmoide si binario, softmax si multiclase) o `post(logits)` si se da."""

    def __init__(self, net, binary, mean=IMAGENET_MEAN, std=IMAGENET_STD, post=None):
        super().__init__()
        self.net, self.binary, self.post = net, binary, post
        self.register_buffer("mean", torch.tensor(mean).view(1, 3, 1, 1))
        self.register_buffer("std", torch.tensor(std).view(1, 3, 1, 1))

    def forward(self, x):
        y = self.net((x - self.mean) / self.std)
        if self.post is not None:  # salida a medida (p. ej. clases + altura)
            return self.post(y)
        return torch.sigmoid(y) if self.binary else torch.softmax(y, 1)


def export_onnx(net, path, size, meta, binary=True, example=None, tol=2e-3, post=None):
    """Escribe `path` (.onnx) y su .json con `meta`. `example`: lote [n,3,size,size] float32 0..1 para la paridad."""
    dep = Deployable(net.cpu().eval(), binary, post=post).eval()
    dummy = torch.zeros(1, 3, size, size)
    kw = dict(input_names=["input"], output_names=["prob"],
              dynamic_axes={"input": {0: "n"}, "prob": {0: "n"}}, opset_version=17)
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    try:
        torch.onnx.export(dep, dummy, path, dynamo=False, **kw)
    except TypeError:  # torch < 2.5 no tiene el parámetro `dynamo`
        torch.onnx.export(dep, dummy, path, **kw)

    import onnxruntime as ort

    if example is None:
        example = torch.rand(2, 3, size, size)
    with torch.no_grad():
        ref = dep(example).numpy()
    got = ort.InferenceSession(path, providers=["CPUExecutionProvider"]).run(None, {"input": example.numpy()})[0]
    diff = float(np.abs(ref - got).max())
    if diff > tol:
        raise RuntimeError(f"ONNX no coincide con PyTorch (diferencia máx {diff:.5f} > {tol}); no uses este archivo.")

    meta = {**meta, "version": 1, "input_size": size, "onnx_parity_max_abs_diff": diff,
            "exported": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
            "size_mb": round(os.path.getsize(path) / 2**20, 2)}
    with open(os.path.splitext(path)[0] + ".json", "w") as f:
        json.dump(meta, f, indent=2)
    return meta
