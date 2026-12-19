"""Inference-only FP8 projections for FlashHead Pro on RTX."""

import torch
from torch import nn

_FP8 = torch.float8_e4m3fn
_LIMIT = torch.finfo(_FP8).max


def _quantize(x):
    lo, hi = torch.aminmax(x)
    scale = torch.maximum(-lo, hi).float().clamp_min_(1e-12) / _LIMIT
    return (x / scale).clamp_(-_LIMIT, _LIMIT).to(_FP8), scale


class _FP8Linear(nn.Module):
    def __init__(self, linear):
        super().__init__()
        weight, scale = _quantize(linear.weight.detach().contiguous())
        self.register_buffer("weight", weight.t())
        self.register_buffer("scale", scale)
        bias = linear.bias
        self.register_buffer("bias", None if bias is None else bias.detach().bfloat16())

    def forward(self, x):
        a, scale = _quantize(x.reshape(-1, x.shape[-1]).contiguous())
        y = torch._scaled_mm(
            a, self.weight, scale, self.scale, bias=self.bias, out_dtype=torch.bfloat16
        )
        return y.reshape(*x.shape[:-1], self.weight.shape[1])


def _check_device(device):
    if (
        device.type != "cuda"
        or not torch.cuda.is_available()
        or torch.cuda.get_device_capability(device) < (8, 9)
        or "RTX" not in torch.cuda.get_device_name(device)
        or not callable(getattr(torch, "_scaled_mm", None))
    ):
        raise RuntimeError("FP8 requires an RTX GPU (SM 8.9+) and torch._scaled_mm")


def enable_fp8_gemm(model):
    """Replace block projections in place after device placement. Return their count."""
    # Keep only paths so each BF16 weight can be freed as soon as it is replaced.
    paths = []
    devices = set()
    for name, layer in model.blocks.named_modules():
        if isinstance(layer, nn.Linear):
            if layer.in_features % 16 or layer.out_features % 16:
                raise ValueError(f"FP8 requires multiples of 16 at blocks.{name}")
            devices.add(layer.weight.device)
            paths.append(name)
    for device in devices:
        _check_device(device)
    for name in paths:
        layer = model.blocks.get_submodule(name)
        model.blocks.set_submodule(name, _FP8Linear(layer).eval())
    return len(paths)
