"""High-frequency GUAVA features for portrait and landscape cameras.

Uses the pinned StyleUNet from Pixel-Talk/GUAVA (Apache-2.0) in the image.
The model sees the complete field of view. Only the bottleneck style code
is pooled to 4x4. There is no random per-frame texture injection.
"""

import math

import torch
from torch import nn
from torch.nn import functional as F

REGIONS = {"face", "lips", "teeth", "leftEye", "rightEye", "leftHand", "rightHand"}
QUALITY_EDGE = 1536


def surface_regions(prior, regions):
    """Propagate MANO/FLAME labels across the actual UV triangle, including seams."""
    vertices = len(prior["means"]) - len(prior["uvTriangles"])
    if regions.keys() != REGIONS or not 1 <= vertices <= 20000:
        raise ValueError("Invalid vertex groups")
    mask = torch.zeros(vertices, 3)
    for name, ids in regions.items():
        if (
            ids.ndim != 1
            or ids.dtype != torch.long
            or not 0 < ids.numel() <= vertices
            or ids.min() < 0
            or ids.max() >= vertices
        ):
            raise ValueError(f"Invalid surface indices: {name}")
        channel = 0 if name.endswith("Hand") else 1 if name == "face" else 2
        mask[ids, channel] = 1.0
    uv = (prior["uvBary"][..., None] * mask[prior["uvTriangles"]]).sum(1)
    return torch.cat((mask, uv)).clamp(0, 1)


def load_decoder_state(decoder, state):
    expected = decoder.state_dict()
    if state.keys() != expected.keys():
        raise ValueError("Unexpected neural decoder keys")
    for key, tensor in state.items():
        if (
            tensor.shape != expected[key].shape
            or tensor.dtype != torch.float32
            or not torch.isfinite(tensor).all()
        ):
            raise ValueError(f"Invalid neural decoder parameter: {key}")
    decoder.load_state_dict(state, strict=True)


class _FullFrameDetail(nn.Module):
    """Keep native raw and decoded edges available to the RGB projection."""

    def __init__(self):
        super().__init__()
        self.context = nn.Sequential(
            nn.Conv2d(6, 12, 3, padding=1),
            nn.SiLU(),
            nn.Conv2d(12, 12, 3, padding=1),
            nn.SiLU(),
        )
        self.out = nn.Conv2d(12 + 6, 3, 1)
        nn.init.zeros_(self.out.weight)
        nn.init.zeros_(self.out.bias)

    def forward(self, x):
        edges = x - F.avg_pool2d(x, 3, stride=1, padding=1, count_include_pad=False)
        return self.out(torch.cat((self.context(x), edges), dim=1))


class NeuralRefiner(nn.Module):
    """StyleUNet with a personal RGB correction and optional native detail."""

    def __init__(self):
        super().__init__()
        from guava_styleunet import StyleUNet

        self.decoder = StyleUNet(512, 512, 32, 3, small=True)
        self.decoder.requires_grad_(False).eval()
        self.premium = False
        self.with_hands = True
        self.personal = None
        self.full_frame = None
        self.correction = nn.Sequential(
            nn.Conv2d(6, 12, 3, padding=1),
            nn.SiLU(),
            nn.Conv2d(12, 3, 3, padding=1),
        )
        nn.init.zeros_(self.correction[-1].weight)
        nn.init.zeros_(self.correction[-1].bias)

    def enable_quality(self, *, premium=False, with_hands=True):
        """Call before optimizer creation or strict loading of a quality package."""
        self.premium = premium
        self.with_hands = with_hands
        if self.full_frame is None:
            self.full_frame = (
                _FullFrameDetail()
                .to(self.correction[0].weight, memory_format=torch.channels_last)
                .train(self.training)
            )
        generator = self.decoder.stylegan_decoder
        generator.to_rgbs[-2:].requires_grad_(True)
        if premium:
            generator.style_convs[-2:].requires_grad_(True)
            generator.normal_convs[-2:].requires_grad_(True)
        return [p for p in self.parameters() if p.requires_grad]

    def prepare_inference(self):
        # Keep the exported parameters in float32. Convert the runtime copy only.
        if self.decoder.conv_body_first.weight.is_cuda:
            # FP16 overflows on real facial feature peaks. BF16 preserves the
            # FP32 exponent range on Blackwell. Keep FP32 on older devices.
            if torch.cuda.is_bf16_supported():
                self.decoder.bfloat16()
            if self.premium:
                dtype = self.decoder.conv_body_first.weight.dtype
                self.correction.to(dtype=dtype, memory_format=torch.channels_last)
                self.full_frame.to(dtype=dtype, memory_format=torch.channels_last)
            else:
                self.correction.to(memory_format=torch.channels_last)
            if self.personal is not None:
                self.personal.to(
                    dtype=self.decoder.conv_body_first.weight.dtype,
                    memory_format=torch.channels_last,
                )

    def _decode(self, x):
        """Use the original convolution blocks on a padded rectangular feature map."""
        model = self.decoder
        skips = []
        feat = F.leaky_relu(model.conv_body_first(x), 0.2)
        for layer in model.conv_body_down:
            feat = layer(feat)
            skips.append(feat)
        feat = F.leaky_relu(model.final_conv(feat), 0.2)
        style = model.final_linear(F.adaptive_avg_pool2d(feat, (4, 4)).flatten(1))
        generator = model.stylegan_decoder
        style = generator.style_mlp(style)
        out = F.interpolate(
            generator.constant_input(1),
            size=feat.shape[-2:],
            mode="bilinear",
            align_corners=False,
        )
        out = generator.style_conv1(out, style, noise=0.0)
        rgb = generator.to_rgb1(out, style)
        for i, block in enumerate(model.conv_body_up):
            feat = block(feat + skips.pop())
            out = generator.style_convs[i](out, style, noise=0.0)
            out = out * model.condition_scale[i](feat) + model.condition_shift[i](feat)
            out = generator.normal_convs[i](out)
            rgb = generator.to_rgbs[i](out, style, rgb)
        return rgb.sigmoid()

    def decode(self, features):
        height, width = features.shape[-2:]
        limit = QUALITY_EDGE if self.full_frame is not None else 896
        ratio = min(1.0, limit / max(height, width))
        h, w = max(1, round(height * ratio)), max(1, round(width * ratio))
        x = features[None].to(dtype=self.decoder.conv_body_first.weight.dtype)
        if (height, width) != (h, w):
            x = F.interpolate(x, (h, w), mode="bilinear", align_corners=False)
        pad_h = math.ceil(h / 128) * 128 - h
        pad_w = math.ceil(w / 128) * 128 - w
        x = F.pad(x, (0, pad_w, 0, pad_h)).contiguous(memory_format=torch.channels_last)
        out = self._decode(x)[:, :, :h, :w].float()
        if (height, width) != (h, w):
            out = F.interpolate(
                out, (height, width), mode="bilinear", align_corners=False
            )
        return out[0]

    def forward(self, features, alpha):
        raw = features[:3]
        decoded = self.decode(features[:32])
        inputs = torch.cat((raw, decoded))[None]
        if self.premium:
            inputs = inputs.to(
                dtype=self.correction[0].weight.dtype, memory_format=torch.channels_last
            )
        residual = self.correction(inputs)[0]
        if self.full_frame is not None:
            residual = residual + self.full_frame(inputs)[0]
        if self.premium:
            # Learn RGB on black. Bound its energy without attenuating dark wisps twice.
            rgb = (decoded + alpha * residual.float()).clamp_min(0).minimum(alpha)
        else:
            # Preserve the original silhouette and operation order on replay.
            rgb = (decoded * (alpha * 8).clamp_max(1) + alpha * residual).clamp(0, 1)
        if self.personal is not None:
            coverage = alpha if self.premium else features[32]
            face = self.personal.enhance(features[:32], rgb, alpha, coverage)
            if not self.with_hands or self.personal.hands is None:
                return face
            if self.full_frame is not None:
                # Both detail branches were fitted against the same base RGB.
                hands = self.personal.hands.enhance(
                    features[:32], rgb, alpha, features[33]
                )
                result = face + (hands - rgb)
                if self.premium:
                    return result.clamp_min(0).minimum(alpha)
                return result.clamp(0, 1)
            return self.personal.hands.enhance(features[:32], face, alpha, features[33])
        return rgb
