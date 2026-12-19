"""Offline LPIPS v0.1 and ResNet-50 losses at native pixel resolution."""

import hashlib
import io
import os
from pathlib import Path

import torch
from capture import _open_file
from prepare_models import MODELS, TRAINING_ASSETS
from torch import nn
from torch.nn import functional as F

_VGG = "vgg16-397923af.pth"
_LPIPS = "lpips-vgg-v0.1.pth"
_SHA256 = {name: sha for name, (_, sha) in TRAINING_ASSETS.items()}


def _load(path, limit, digest):
    with _open_file(path.parent, path.name) as source:
        data = source.read(limit + 1)
        if len(data) > limit or hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"{path.name} size or SHA-256 mismatch")
    return torch.load(io.BytesIO(data), map_location="cpu", weights_only=True)


class _VGGConv(nn.Module):
    def __init__(self, state, index):
        super().__init__()
        self.register_buffer("weight", state[f"features.{index}.weight"].detach())
        self.register_buffer("bias", state[f"features.{index}.bias"].detach())

    def forward(self, x):
        return F.relu(F.conv2d(x, self.weight, self.bias, padding=1))


def _normalize(x):
    x = x.float()
    return x / (torch.linalg.vector_norm(x, dim=1, keepdim=True) + 1e-10)


class LPIPS(nn.Module):
    """Batch-mean VGG16 LPIPS for matching float RGB NCHW images in [0, 1]."""

    def __init__(self, checkpoints: Path):
        super().__init__()
        linear = _load(checkpoints / _LPIPS, 7289, _SHA256[_LPIPS])
        state = _load(checkpoints / _VGG, 553433881, _SHA256[_VGG])
        # LPIPS v0.1 scaling expressed directly for [0, 1] input.
        self.register_buffer("mean", torch.tensor([0.485, 0.456, 0.406]).view(3, 1, 1))
        self.register_buffer("std", torch.tensor([0.229, 0.224, 0.225]).view(3, 1, 1))
        self.blocks = nn.ModuleList()
        # torchvision feature indices through relu1_2, 2_2, 3_3, 4_3 and 5_3.
        for i, indices in enumerate(
            ((0, 2), (5, 7), (10, 12, 14), (17, 19, 21), (24, 26, 28))
        ):
            block = nn.Sequential(*(_VGGConv(state, j) for j in indices))
            if i:
                block.insert(0, nn.MaxPool2d(2))
            block.register_buffer("linear", linear[f"lin{i}.model.1.weight"].detach())
            self.blocks.append(block)
        self.eval()

    def forward(self, a, b):
        if (
            a.ndim != 4
            or a.shape != b.shape
            or a.shape[1] != 3
            or not a.shape[0]
            or min(a.shape[-2:]) < 16
            or not a.is_floating_point()
            or not b.is_floating_point()
        ):
            raise ValueError("Expected matching float RGB NCHW images at least 16x16")
        # Training convolutions can use BF16. Keep the evaluation metric in FP32.
        mixed = a.is_cuda and a.requires_grad and torch.cuda.is_bf16_supported()
        a = (a.float() - self.mean) / self.std
        b = (b.detach().float() - self.mean) / self.std
        distance = 0
        for block in self.blocks:
            with torch.autocast("cuda", dtype=torch.bfloat16, enabled=mixed):
                a = block(a)
                with torch.no_grad():
                    b = block(b)
            with torch.autocast("cuda", enabled=False):
                delta = (_normalize(a) - _normalize(b)).square()
                distance = distance + F.conv2d(delta, block.linear).mean()
        return distance


def training_lpips(device):
    root = Path(os.environ.get("EHM_CHECKPOINTS", "/checkpoints"))
    return LPIPS(root).to(device, memory_format=torch.channels_last)


class _ConvBN(nn.Module):
    """Keep the checkpoint statistics fixed even when the parent calls train()."""

    def __init__(self, state, conv, bn, stride=1):
        super().__init__()
        self.stride = stride
        self.register_buffer("kernel", state[f"{conv}.weight"].detach())
        for key in ("running_mean", "running_var", "weight", "bias"):
            self.register_buffer(key, state[f"{bn}.{key}"].detach())

    def forward(self, x):
        x = F.conv2d(
            x, self.kernel, stride=self.stride, padding=self.kernel.size(-1) // 2
        )
        return F.batch_norm(
            x, self.running_mean, self.running_var, self.weight, self.bias
        )


class PerceptualLoss(nn.Module):
    """Mean of stem and layer1 L1 losses for matching float RGB CHW images in [0, 1]."""

    def __init__(self, path):
        super().__init__()
        path = Path(path)
        if path.name != "resnet50-0676ba61.pth":
            raise ValueError("Expected resnet50-0676ba61.pth")
        state = _load(path, 128 << 20, MODELS["resnet50"]["sha256"])
        self.register_buffer("mean", torch.tensor([0.485, 0.456, 0.406]).view(3, 1, 1))
        self.register_buffer("std", torch.tensor([0.229, 0.224, 0.225]).view(3, 1, 1))
        self.stem = _ConvBN(state, "conv1", "bn1", stride=2)
        self.projection = _ConvBN(
            state, "layer1.0.downsample.0", "layer1.0.downsample.1"
        )
        self.layer1 = nn.ModuleList()
        for i in range(3):
            prefix = f"layer1.{i}."
            self.layer1.append(
                nn.Sequential(
                    _ConvBN(state, prefix + "conv1", prefix + "bn1"),
                    nn.ReLU(),
                    _ConvBN(state, prefix + "conv2", prefix + "bn2"),
                    nn.ReLU(),
                    _ConvBN(state, prefix + "conv3", prefix + "bn3"),
                )
            )
        self.eval()

    def _features(self, image):
        x = image[None].to(dtype=self.mean.dtype)
        stem = F.relu(self.stem((x - self.mean) / self.std))
        x = F.max_pool2d(stem, 3, stride=2, padding=1)
        for i, block in enumerate(self.layer1):
            skip = self.projection(x) if i == 0 else x
            x = F.relu(block(x) + skip)
        return stem, x

    def forward(self, pred, target):
        if (
            pred.ndim != 3
            or pred.shape[0] != 3
            or pred.shape != target.shape
            or not pred.numel()
            or not pred.is_floating_point()
            or not target.is_floating_point()
        ):
            raise ValueError("Expected matching float RGB CHW images")
        with torch.no_grad():
            ref_stem, ref_layer = self._features(target)
        stem, layer = self._features(pred)
        return (F.l1_loss(stem, ref_stem) + F.l1_loss(layer, ref_layer)) * 0.5
