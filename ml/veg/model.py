"""VegNet: U-Net con encoder preentrenado → 3 clases (suelo/árbol/baja) + 1 canal de altura de dosel.
Entrada 256×256 a 0,6 m/px (154 m de terreno). Salida desplegada [N,4,H,W]: probabilidades (3) + altura en metros.
El canal de altura se entrena en decámetros (m/10) para que la pérdida tenga una escala parecida a la de clasificación."""
import segmentation_models_pytorch as smp
import torch
import torch.nn as nn

from veg.labels import CLASSES

SIZE = 256
M_PER_PX = 0.6
N_CLASSES = len(CLASSES)


def make_net(encoder="mobilenet_v2", pretrained=True):
    return smp.Unet(
        encoder_name=encoder,
        encoder_weights="imagenet" if pretrained else None,
        in_channels=3,
        classes=N_CLASSES + 1,
        decoder_channels=(128, 64, 48, 32, 16),
    )


class VegPost(nn.Module):
    """logits [N,4,H,W] → [N,4,H,W]: softmax de las 3 clases + altura en metros (≥ 0)."""

    def forward(self, y):
        return torch.cat([torch.softmax(y[:, :N_CLASSES], 1), torch.relu(y[:, N_CLASSES:]) * 10.0], 1)
