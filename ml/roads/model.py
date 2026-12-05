"""RoadNet: U-Net con encoder preentrenado (ImageNet) → logits [N,1,H,W] de «calzada».
Entrada 256×256 a 0,5 m/px (128 m de terreno). El encoder es el compromiso precisión/velocidad en el navegador:
  mobilenet_v2 (por defecto, ~1 GFLOP/ventana) · resnet18 (más preciso, ~4× más lento en WASM) · resnet34."""
import segmentation_models_pytorch as smp

SIZE = 256
M_PER_PX = 0.5


def make_net(encoder="mobilenet_v2", pretrained=True):
    return smp.Unet(
        encoder_name=encoder,
        encoder_weights="imagenet" if pretrained else None,
        in_channels=3,
        classes=1,
        decoder_channels=(128, 64, 48, 32, 16),  # decodificador ligero: la mayor parte del coste es del encoder
    )
