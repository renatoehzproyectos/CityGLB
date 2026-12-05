"""Entrenador de segmentación pensado para tardar poco en una T4 de Colab.

Qué lo hace rápido:
  · el dataset entero vive en la GPU como uint8 (sin DataLoader ni CPU de por medio),
  · precisión mixta fp16 + channels_last, OneCycle (converge en pocas épocas),
  · aumentos de datos en GPU, parada temprana.
Qué lo hace preciso:
  · encoder preentrenado (lo decide el modelo), EMA de pesos (se evalúa y exporta la EMA),
  · pérdida BCE/CE + Dice con píxeles «ignorar» (255) para etiquetas dudosas,
  · validación por bloques espaciales y umbral óptimo medido en validación.
Cabeza de altura opcional (`height_u8`): el último canal de salida regresa metros/10 (Huber) en píxeles con dato.
"""
import copy
import math
import time

import numpy as np
import torch
import torch.nn.functional as F

IGNORE = 255
H_SCALE = 4.0  # uint8 = metros × 4 (= veg/labels.py)


# ───────────────────────── datos / split ─────────────────────────
def spatial_split(lonlat, val_frac=0.15, cell_deg=0.005, seed=0):
    """Máscaras (train, val) por celdas espaciales: nada de val comparte vecindario con train."""
    ij = np.floor(np.asarray(lonlat) / cell_deg).astype(np.int64)
    cell = ij[:, 0] * 1_000_003 + ij[:, 1]
    uniq = np.unique(cell)
    rng = np.random.default_rng(seed)
    n_val = max(1, int(len(uniq) * val_frac))
    val_cells = set(rng.choice(uniq, size=n_val, replace=False).tolist())
    is_val = np.fromiter((c in val_cells for c in cell.tolist()), bool, len(cell))
    return ~is_val, is_val


def to_device_dataset(x_u8, y_u8, device, h_u8=None):
    """Sube x [N,H,W,3], y [N,H,W] (y h opcional) a la GPU si caben; si no, quedan en CPU anclados."""
    arrs = [x_u8, y_u8] + ([h_u8] if h_u8 is not None else [])
    nbytes = sum(a.nbytes for a in arrs)
    on_gpu = False
    if device == "cuda":
        free, _ = torch.cuda.mem_get_info()
        on_gpu = nbytes * 1.15 + 3 * 2**30 < free
    ts = [torch.from_numpy(a) for a in arrs]
    if on_gpu:
        ts = [t.to(device) for t in ts]
    elif device == "cuda":
        ts = [t.pin_memory() for t in ts]
    return ts[0], ts[1], (ts[2] if h_u8 is not None else None), on_gpu


def get_batch(x, y, idx, device, h=None):
    """→ (imagen float [B,3,H,W] 0..1, etiqueta long [B,H,W], altura float [B,H,W] en metros/10 con -1 = sin dato | None)."""
    it = torch.as_tensor(idx, device=x.device)
    xb = x[it].to(device, non_blocking=True).permute(0, 3, 1, 2).float().div_(255)
    yb = y[it].to(device, non_blocking=True).long()
    hb = None
    if h is not None:
        raw = h[it].to(device, non_blocking=True).float()
        hb = torch.where(raw == 255, torch.full_like(raw, -1.0), raw / H_SCALE / 10.0)
    return xb.contiguous(memory_format=torch.channels_last), yb, hb


# ───────────────────────── aumentos (GPU) ─────────────────────────
def augment(xb, yb, hb=None):
    """Giros/espejos (8 simetrías) + color: la imagen aérea cambia mucho de sensor, estación y hora."""
    k = int(torch.randint(0, 4, (1,)))
    if k:
        xb, yb = torch.rot90(xb, k, [2, 3]), torch.rot90(yb, k, [1, 2])
        hb = torch.rot90(hb, k, [1, 2]) if hb is not None else None
    if torch.rand(1) < 0.5:
        xb, yb = xb.flip(3), yb.flip(2)
        hb = hb.flip(2) if hb is not None else None
    n = xb.size(0)
    r = lambda lo, hi: lo + (hi - lo) * torch.rand(n, 1, 1, 1, device=xb.device)  # noqa: E731
    gray = xb.mean(1, keepdim=True)
    xb = gray + (xb - gray) * r(0.7, 1.3)                       # saturación
    xb = (xb - 0.5) * r(0.75, 1.3) + 0.5 + r(-0.08, 0.08)        # contraste y brillo
    xb = xb * (1 + (torch.rand(n, 3, 1, 1, device=xb.device) - 0.5) * 0.12)  # balance de blancos
    xb = xb.clamp(0, 1) ** r(0.8, 1.25)                           # gamma
    xb = (xb + torch.randn_like(xb) * 0.01).clamp(0, 1)
    return xb.contiguous(memory_format=torch.channels_last), yb, hb


# ───────────────────────── pérdidas ─────────────────────────
def seg_loss(logits, y, binary, hb=None, h_weight=0.3):
    """Si `hb` no es None, el ÚLTIMO canal de `logits` es la altura (metros/10) y el resto son clases."""
    pred_h = None
    if hb is not None:
        pred_h, logits = logits[:, -1], logits[:, :-1]
    valid = (y != IGNORE).float()
    vsum = valid.sum().clamp(min=1.0)
    if binary:
        t = (y == 1).float()
        lg = logits[:, 0]
        bce = (F.binary_cross_entropy_with_logits(lg, t, reduction="none") * valid).sum() / vsum
        p = torch.sigmoid(lg) * valid
        inter = (p * t).sum((1, 2))
        dice = 1 - (2 * inter + 1) / (p.sum((1, 2)) + (t * valid).sum((1, 2)) + 1)
        loss = bce + dice.mean()
    else:
        ce = F.cross_entropy(logits, y, ignore_index=IGNORE)
        c = logits.size(1)
        p = logits.softmax(1) * valid.unsqueeze(1)
        t = F.one_hot(y.clamp(max=c - 1), c).permute(0, 3, 1, 2).float() * valid.unsqueeze(1)
        inter = (p * t).sum((0, 2, 3))
        dice = 1 - (2 * inter + 1) / (p.sum((0, 2, 3)) + t.sum((0, 2, 3)) + 1)
        loss = ce + dice.mean()
    if pred_h is not None:
        m = hb >= 0
        if m.any():
            loss = loss + h_weight * F.smooth_l1_loss(pred_h[m], hb[m], beta=0.1)
    return loss


# ───────────────────────── EMA ─────────────────────────
class EMA:
    def __init__(self, model, decay=0.998):
        self.model = copy.deepcopy(model).eval()
        for p in self.model.parameters():
            p.requires_grad_(False)
        self.decay = decay

    @torch.no_grad()
    def update(self, model, step):
        d = min(self.decay, (1 + step) / (10 + step))
        for e, m in zip(self.model.state_dict().values(), model.state_dict().values()):
            if e.dtype.is_floating_point:
                e.mul_(d).add_(m.detach(), alpha=1 - d)
            else:
                e.copy_(m)


# ───────────────────────── evaluación ─────────────────────────
@torch.no_grad()
def evaluate(model, x, y, idx, device, binary, n_classes, h=None, thresholds=(0.3, 0.4, 0.5, 0.6, 0.7), bs=128):
    model.eval()
    if binary:
        tp = torch.zeros(len(thresholds), device=device); fp = torch.zeros_like(tp); fn = torch.zeros_like(tp)
        th = torch.tensor(thresholds, device=device).view(-1, 1, 1, 1)  # [T,1,1,1] vs p[1,B,H,W]
    else:
        conf = torch.zeros(n_classes, n_classes, device=device)
    h_err_tree, h_n_tree, h_err_all, h_n_all = 0.0, 0, 0.0, 0
    for i in range(0, len(idx), bs):
        xb, yb, hb = get_batch(x, y, idx[i:i + bs], device, h)
        with torch.autocast("cuda", dtype=torch.float16, enabled=device == "cuda"):
            out = model(xb)
        out = out.float()
        if hb is not None:
            ph, out = out[:, -1], out[:, :-1]
            m = hb >= 0
            err = (ph.relu() - hb).abs() * 10.0  # metros
            h_err_all += float(err[m].sum()); h_n_all += int(m.sum())
            mt = m & (yb == 1)
            h_err_tree += float(err[mt].sum()); h_n_tree += int(mt.sum())
        valid = yb != IGNORE
        if binary:
            p = torch.sigmoid(out)[:, 0]
            pred = p.unsqueeze(0) > th
            t = (yb == 1)
            v = valid.unsqueeze(0)
            tp += (pred & t.unsqueeze(0) & v).sum((1, 2, 3)).float()
            fp += (pred & ~t.unsqueeze(0) & v).sum((1, 2, 3)).float()
            fn += (~pred & t.unsqueeze(0) & v).sum((1, 2, 3)).float()
        else:
            pred = out.argmax(1)
            k = yb[valid] * n_classes + pred[valid]
            conf += torch.bincount(k, minlength=n_classes**2).view(n_classes, n_classes).float()
    if binary:
        iou = (tp / (tp + fp + fn).clamp(min=1)).cpu().numpy()
        b = int(iou.argmax())
        prec = float(tp[b] / (tp[b] + fp[b]).clamp(min=1)); rec = float(tp[b] / (tp[b] + fn[b]).clamp(min=1))
        res = {"iou": float(iou[b]), "threshold": float(thresholds[b]), "precision": prec, "recall": rec,
               "f1": 2 * prec * rec / max(prec + rec, 1e-9)}
    else:
        diag = conf.diag()
        iou = (diag / (conf.sum(0) + conf.sum(1) - diag).clamp(min=1)).cpu().numpy()
        present = (conf.sum(1) > 0).cpu().numpy()
        res = {"miou": float(iou[present].mean()), "iou_per_class": [round(float(v), 4) for v in iou],
               "pixel_acc": float(diag.sum() / conf.sum().clamp(min=1))}
    if h is not None:
        res["height_mae_m"] = h_err_all / max(h_n_all, 1)
        res["tree_height_mae_m"] = h_err_tree / max(h_n_tree, 1)
    return res


def _score(ev, binary):
    """Criterio de «mejor época»: calidad de segmentación menos un pequeño castigo por error de altura de árbol."""
    return ev["iou" if binary else "miou"] - 0.01 * ev.get("tree_height_mae_m", 0.0)


# ───────────────────────── bucle principal ─────────────────────────
def train_segmentation(model, x_u8, y_u8, lonlat, *, height_u8=None, h_weight=0.3, binary=True, n_classes=2,
                       epochs=20, batch=48, lr=1e-3, val_frac=0.15, patience=6, seed=0, ema_decay=0.998, log=print):
    """Entrena y devuelve (modelo_EMA_en_CPU, métricas_de_validación).
    Con `height_u8`, el modelo debe dar n_classes (1 si binario) + 1 canales: el último es la altura."""
    torch.manual_seed(seed); np.random.seed(seed)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    tr_m, va_m = spatial_split(lonlat, val_frac, seed=seed)
    tr_idx, va_idx = np.where(tr_m)[0], np.where(va_m)[0]
    if len(va_idx) == 0 or len(tr_idx) == 0:
        raise SystemExit("Split vacío: faltan datos o zonas distintas.")
    x, y, h, on_gpu = to_device_dataset(x_u8, y_u8, device, height_u8)
    log(f"{len(x_u8)} ventanas · train {len(tr_idx)} · val {len(va_idx)} · {device} · datos en {'GPU' if on_gpu else 'CPU'}")

    model = model.to(device).to(memory_format=torch.channels_last)
    ema = EMA(model, ema_decay)
    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=1e-4)
    spe = math.ceil(len(tr_idx) / batch)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=lr, total_steps=epochs * spe, pct_start=0.15)
    try:
        scaler = torch.amp.GradScaler("cuda", enabled=device == "cuda")
    except AttributeError:  # torch < 2.3
        scaler = torch.cuda.amp.GradScaler(enabled=device == "cuda")

    best, best_state, best_metrics, bad, step, t0 = -1e9, None, {}, 0, 0, time.time()
    for ep in range(epochs):
        model.train()
        perm = np.random.permutation(tr_idx)
        tot, n = 0.0, 0
        for i in range(0, len(perm) - 1, batch):
            xb, yb, hb = get_batch(x, y, np.sort(perm[i:i + batch]), device, h)
            xb, yb, hb = augment(xb, yb, hb)
            with torch.autocast("cuda", dtype=torch.float16, enabled=device == "cuda"):
                out = model(xb)
            loss = seg_loss(out.float(), yb, binary, hb, h_weight)
            opt.zero_grad(set_to_none=True)
            scaler.scale(loss).backward()
            scaler.step(opt); scaler.update(); sched.step()
            ema.update(model, step); step += 1
            tot += float(loss.detach()) * xb.size(0); n += xb.size(0)
        ev = evaluate(ema.model, x, y, va_idx, device, binary, n_classes, h)
        sc = _score(ev, binary)
        log(f"ep {ep + 1:2d}/{epochs}  loss {tot / max(n, 1):.4f}  val {ev}  ({time.time() - t0:.0f}s)")
        if sc > best:
            best, best_metrics, bad = sc, ev, 0
            best_state = {k: v.detach().cpu().clone() for k, v in ema.model.state_dict().items()}
        else:
            bad += 1
            if bad >= patience:
                log(f"parada temprana (sin mejora en {patience} épocas)")
                break
    ema.model.load_state_dict(best_state)
    return ema.model.cpu().eval(), best_metrics
