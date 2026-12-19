"""Supervised local texture correction using only projected 3D features.

No reference pixels, templates or frame numbers are inputs to the network.
"""

import sys

import torch
from capture import CHEST_UP, LEARNING
from perceptual import training_lpips
from torch import nn
from torch.nn import functional as F


def _conv(in_channels, out_channels, stride=1):
    return nn.Sequential(
        nn.Conv2d(in_channels, out_channels, 3, stride=stride, padding=1), nn.SiLU()
    )


def _apply_delta(rgb, delta, weight, alpha=None):
    result = rgb + delta * weight
    if alpha is not None:
        return result.clamp_min(0).minimum(alpha)
    return result.clamp(0, 1)


class PersonalDetail(nn.Module):
    def __init__(self, *, separate_hands=False, quality=False, premium=False):
        super().__init__()
        self.premium = premium
        self.quality = quality or premium
        self.stem = nn.Sequential(
            nn.Conv2d(48 if self.quality else 36, 32, 1), nn.SiLU(), _conv(32, 32)
        )
        self.middle = nn.Sequential(_conv(32, 48, 2), _conv(48, 48))
        self.coarse = nn.Sequential(_conv(48, 64, 2), _conv(64, 64), _conv(64, 48))
        self.up = nn.Sequential(_conv(96, 48), _conv(48, 32))
        self.out = nn.Sequential(
            _conv(64, 32), nn.Conv2d(32, 12, 3, padding=1), nn.PixelShuffle(2)
        )
        nn.init.zeros_(self.out[1].weight)
        nn.init.zeros_(self.out[1].bias)
        self.hands = (
            HandDetail(quality=self.quality, premium=premium)
            if separate_hands
            else None
        )

    @staticmethod
    def inputs(features, rgb, alpha, quality=False):
        projected = F.avg_pool2d(features[None], 2, ceil_mode=True)
        raw = torch.cat((rgb, alpha[None]))[None]
        context = _pack_pixels(raw) if quality else F.avg_pool2d(raw, 2, ceil_mode=True)
        return torch.cat((projected, context), 1)

    def forward(self, x):
        def join(a, b):
            return torch.cat(
                (
                    a,
                    F.interpolate(
                        b, a.shape[-2:], mode="bilinear", align_corners=False
                    ),
                ),
                1,
            )

        low = self.stem(x)
        mid = self.middle(low)
        out = self.up(join(mid, self.coarse(mid)))
        return 0.4 * torch.tanh(self.out(join(low, out)))

    @staticmethod
    def _band(pooled, length, axis):
        # A fixed-size CUDA graph follows the projected face on the long axis.
        # Hands have a maximum weight of 0.25, so they cannot pull the crop.
        profile = (pooled[0, 0] - 0.3).relu().sum(dim=1 - axis)
        coord = torch.arange(len(profile), device=profile.device)
        center = (profile * coord).sum() / profile.sum().clamp_min(1e-6) * 4
        size = max(640, (length // 16) * 8)
        start = ((center - size // 2) / 8).round().long().clamp(
            0, (length - size) // 8
        ) * 8
        pos = torch.arange(size, device=profile.device)
        # Soften the transition for hands reaching into the close-up.
        ramp = torch.minimum(pos, size - 1 - pos).float().div(40).clamp_max(1)
        return start + pos, ramp[:, None] if axis == 0 else ramp[None, :]

    @staticmethod
    def coverage(coverage):
        pooled = F.avg_pool2d(coverage[None, None], 9, 4, padding=4)
        gate = F.interpolate(
            pooled, size=coverage.shape, mode="bilinear", align_corners=False
        )[0, 0]
        return pooled, (gate * 1.6).clamp(0, 1)

    def enhance(self, features, rgb, alpha, coverage):
        height, width = alpha.shape
        full = rgb
        # Only legacy packages use the moving face window and its edge ramp.
        cropped = not self.premium and max(height, width) > 768
        if not self.premium:
            pooled, gate = self.coverage(coverage)
        if cropped:
            axis = 0 if height >= width else 1
            index, ramp = self._band(pooled, max(height, width), axis)
            features = features.index_select(1 + axis, index)
            rgb = rgb.index_select(1 + axis, index)
            alpha = alpha.index_select(axis, index)
            gate = gate.index_select(axis, index) * ramp
        x = self.inputs(features, rgb, alpha, self.quality)
        dtype = self.stem[0].weight.dtype
        residual = self(x.to(dtype).contiguous(memory_format=torch.channels_last))[
            0
        ].float()
        height, width = alpha.shape
        if self.premium:
            return _apply_delta(rgb, residual[:, :height, :width], alpha, alpha)
        result = (rgb + gate * alpha * residual[:, :height, :width]).clamp(0, 1)
        return full.index_copy(1 + axis, index, result) if cropped else result


def _pack_pixels(image):
    h, w = image.shape[-2:]
    return F.pixel_unshuffle(F.pad(image, (0, w % 2, 0, h % 2)), 2)


def _hand_weight(hand, alpha, premium):
    if premium:
        # The rasterized hand label already includes opacity.
        return (1.15 * hand).clamp_min(0).minimum(alpha)
    return (1.15 * hand).clamp(0, 1) * alpha


class HandDetail(nn.Module):
    """Use a separate, low-cost branch on both hands across the full frame."""

    def __init__(self, *, quality=False, premium=False):
        super().__init__()
        self.premium = premium
        self.quality = quality
        self.net = nn.Sequential(
            _conv(32 if quality else 8, 24),
            _conv(24, 32),
            _conv(32, 32),
            _conv(32, 24),
            nn.Conv2d(24, 12 if quality else 3, 3, padding=1),
        )
        nn.init.zeros_(self.net[-1].weight)
        nn.init.zeros_(self.net[-1].bias)

    @staticmethod
    def inputs(features, rgb, alpha, hand, quality=False):
        x = torch.cat((features[:3], rgb, alpha[None], hand[None]))[None]
        return _pack_pixels(x) if quality else F.avg_pool2d(x, 4, ceil_mode=True)

    def forward(self, x, size):
        dtype = self.net[-1].weight.dtype
        delta = self.net(
            x.to(dtype).contiguous(memory_format=torch.channels_last)
        ).float()
        delta = (
            F.pixel_shuffle(delta, 2)
            if self.quality
            else F.interpolate(
                delta, scale_factor=4, mode="bilinear", align_corners=False
            )
        )
        return 0.32 * torch.tanh(delta[:, :, : size[0], : size[1]])

    def enhance(self, features, rgb, alpha, hand):
        x = self.inputs(features, rgb, alpha, hand, self.quality)
        weight = _hand_weight(hand, alpha, self.premium)
        if self.premium:
            return _apply_delta(rgb, self(x, alpha.shape)[0], weight, alpha)
        return (rgb + weight * self(x, alpha.shape)[0]).clamp(0, 1)


def _visible_hand(ref):
    # Avoid learning the clothing colour when a wrist was extrapolated.
    region = ref[6] > 0.50
    if region.float().mean().item() < 0.1:
        return False
    actual = ref[3:6, region].float()
    predicted = ref[:3, region].float()
    return (actual - predicted).abs().mean().item() < 0.21 and bool(
        actual.mean() > predicted.mean() * 0.5
    )


def _fit_hands(model, samples, steps):
    device = next(model.parameters()).device
    x, y = [torch.stack(items) for items in zip(*samples, strict=True)]
    opt = torch.optim.AdamW(model.parameters(), lr=0.002, weight_decay=0.005)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=0.00012)
    rng = torch.Generator().manual_seed(7)
    for step in range(steps):
        idx = torch.randint(len(x), (8,), generator=rng).to(x.device)
        inp = x.index_select(0, idx).to(device, dtype=torch.float32)
        data = y.index_select(0, idx).to(device, dtype=torch.float32)
        if step % 2:
            inp, data = inp.flip(-1), data.flip(-1)
        opt.zero_grad(set_to_none=True)
        with torch.autocast(
            "cuda",
            dtype=torch.bfloat16,
            enabled=model.premium
            and device.type == "cuda"
            and torch.cuda.is_bf16_supported(),
        ):
            delta = model(inp, data.shape[-2:])
        weight = data[:, 6:7]
        alpha = data[:, 7:8] if model.premium else None
        actual = _apply_delta(data[:, :3], delta, weight, alpha)
        loss = (
            texture_loss(actual[:, :, 8:-8, 8:-8], data[:, 3:6, 8:-8, 8:-8])
            + 0.07 * delta.abs().mean()
        )
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
        opt.step()
        schedule.step()


def _foreground_points(alpha, face, sample):
    """Alternate crown/hairline and neck/shoulders, keeping two extra crops per frame."""
    cells = (F.avg_pool2d(alpha[None], 8)[0] > 0).nonzero()
    if not len(cells):
        return []
    xy = cells.flip(1).float() * 8 + 4
    left, top = xy.amin(0)
    right, bottom = xy.amax(0)
    center = face[:, 0].mean()
    forehead, chin = torch.aminmax(face[:, 1])
    hair = (top + forehead) / 2 if sample % 2 == 0 else forehead
    shoulder = (chin + bottom) / 2
    lower = (
        (center, chin + (bottom - chin) / 4),
        ((left * 2 + center) / 3, shoulder),
        ((right * 2 + center) / 3, shoulder),
    )[sample % 3]
    anchors = torch.stack((torch.stack((center, hair)), torch.stack(lower)))
    nearest = (xy[:, None] - anchors).square().sum(2).argmin(0)
    return xy[nearest].tolist()


@torch.no_grad()
def _patches(
    avatar, banks, regions, side, confidence=None, *, premium=False, with_hands=True
):
    device = avatar.means.device
    # Copy just the crop. A view would retain the whole frame for every sample.
    cache_device = "cpu" if premium else device
    if premium and not with_hands and device.type == "cuda":
        # Six crops per frame, FP16 references and packed BF16 features.
        needed = sum(map(len, banks)) * 6 * side * side * (7 + 48 // 4) * 2
        if torch.cuda.mem_get_info(device)[0] > 2 * needed + (6 << 30):
            cache_device = device

    def store(pooled, ref):
        return pooled.to(cache_device, copy=True), ref.to(cache_device, copy=True)

    roles = ("lips", "leftEye", "rightEye", "face")
    if with_hands:
        roles += ("leftHand", "rightHand")
    ids = {r: regions[r].to(device) for r in roles}
    batches = []
    hands = []
    quality = premium or confidence is not None
    clips = LEARNING if with_hands else CHEST_UP
    for role_i, (role, bank) in enumerate(zip(clips, banks, strict=True)):
        gestures = role in ("gesturesA", "gesturesB")
        patches = []
        for sample_i, (inputs, pixels, mask) in enumerate(bank):
            h, w = mask.shape
            matrices, pose, intrinsics = (val.to(device) for val in inputs)
            *geometry, colors = avatar.deform(matrices, pose)
            features, alpha = avatar.splat(
                geometry,
                avatar.feature_colors(colors, separate=with_hands or not premium),
                intrinsics,
                w,
                h,
            )
            base = avatar.refiner(features[:32], alpha)
            x = PersonalDetail.inputs(features[:32], base, alpha, quality)[0]
            if quality:
                x = x.bfloat16()
            target = pixels.to(device).float() / 255 * (mask.to(device).float() / 255)
            weight = alpha
            if not premium:
                _, face_gate = PersonalDetail.coverage(features[32])
                weight = face_gate * alpha
            reference = torch.cat((base, target, weight[None])).half()
            if gestures:
                hand_inputs = HandDetail.inputs(
                    features, base, alpha, features[33], quality
                )[0]
                hand_weight = _hand_weight(features[33], alpha, premium)
                channels = (base, target, hand_weight[None])
                if premium:
                    channels += (alpha[None],)
                    hand_inputs = hand_inputs.bfloat16()
                hand_ref = torch.cat(channels).half()
            uvz = geometry[0][: avatar.vertex_count] @ intrinsics.T
            uv = uvz[:, :2] / uvz[:, 2:].clamp_min(1e-4)
            points = torch.stack([uv[idx].mean(0) for idx in ids.values()]).tolist()
            centers = list(zip(roles, points, strict=True))
            if premium:
                extra = _foreground_points(alpha, uv[ids["face"]], sample_i)
                centers.extend(("foreground", point) for point in extra)
            for name, (u, v) in centers:
                if not (0 <= u < w and 0 <= v < h):
                    continue
                x0 = max(0, min(w - side, round(u) - side // 2)) // 8 * 8
                y0 = max(0, min(h - side, round(v) - side // 2)) // 8 * 8
                if name.endswith("Hand"):
                    if gestures and (
                        confidence is None
                        or confidence[role_i][sample_i, int(name == "rightHand")] >= 0.7
                    ):
                        ref = hand_ref[:, y0 : y0 + side, x0 : x0 + side]
                        if _visible_hand(ref):
                            factor = 2 if quality else 4
                            pooled = hand_inputs[
                                :,
                                y0 // factor : (y0 + side) // factor,
                                x0 // factor : (x0 + side) // factor,
                            ]
                            hands.append(store(pooled, ref))
                    continue
                ref = reference[:, y0 : y0 + side, x0 : x0 + side]
                pooled = x[:, y0 // 2 : (y0 + side) // 2, x0 // 2 : (x0 + side) // 2]
                patches.append(store(pooled, ref))
        if not patches:
            raise ValueError("No visible projected regions for detail fitting")
        batches.append(
            tuple(torch.stack(values) for values in zip(*patches, strict=True))
        )
    return batches, hands


def texture_loss(pred, target):
    # Compare local moments over three scales in addition to absolute RGB.
    loss = (pred - target).abs().mean()
    a, b = pred.mean(1, keepdim=True), target.mean(1, keepdim=True)
    stats = torch.cat((a, b, a * a, b * b, a * b), dim=1)
    for size in (4, 12, 32):
        ma, mb, aa, bb, ab = F.avg_pool2d(stats, size, size // 2).unbind(1)
        sa = (aa - ma.square()).clamp_min(0)
        sb = (bb - mb.square()).clamp_min(0)
        corr = (2 * (ab - ma * mb) + 0.0004) / (sa + sb + 0.0004)
        loss = loss + 0.07 * (1 - corr).mean()
        loss = loss + 0.28 * ((sa + 1e-6).sqrt() - (sb + 1e-6).sqrt()).abs().mean()
    return loss


def fit_detail(
    avatar, banks, regions, steps, *, confidence=None, premium=False, with_hands=True
):
    device = avatar.means.device
    side = min(192, min(min(bank[0][2].shape) for bank in banks) // 8 * 8)
    if side < 48:
        raise ValueError("Detail fitting requires at least 48 pixels")
    batches, hands = _patches(
        avatar, banks, regions, side, confidence, premium=premium, with_hands=with_hands
    )
    print("Regional samples", [len(a) for a, _ in batches], file=sys.stderr, flush=True)
    torch.manual_seed(7)
    quality = premium or confidence is not None
    lpips = training_lpips(device) if quality else None
    model = PersonalDetail(quality=quality, premium=premium).to(
        device, memory_format=torch.channels_last
    )
    opt = torch.optim.AdamW(model.parameters(), lr=0.0015, weight_decay=0.002)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=0.00008)
    rng = torch.Generator().manual_seed(7)
    for step in range(steps):
        x, y = batches[step % len(batches)]
        index = torch.randint(len(x), (8,), generator=rng).to(x.device)
        inp = (
            x.index_select(0, index)
            .to(device, dtype=torch.float32)
            .contiguous(memory_format=torch.channels_last)
        )
        target = y.index_select(0, index).to(device, dtype=torch.float32)
        opt.zero_grad(set_to_none=True)
        with torch.autocast(
            device_type="cuda",
            dtype=torch.bfloat16,
            enabled=device.type == "cuda" and torch.cuda.is_bf16_supported(),
        ):
            delta = model(inp)
        weight = target[:, 6:7]
        rgb = _apply_delta(
            target[:, :3], delta.float(), weight, weight if premium else None
        )
        detail, reference = rgb[:, :, 8:-8, 8:-8], target[:, 3:6, 8:-8, 8:-8]
        loss = texture_loss(detail, reference)
        if lpips is not None:
            loss = loss + 0.15 * lpips(detail.clamp(0, 1), reference)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
        opt.step()
        schedule.step()
        if (step + 1) % 400 == 0:
            print(
                f"Texture {step + 1}/{steps}, loss {loss.item():.5f}",
                file=sys.stderr,
                flush=True,
            )
    del batches
    if with_hands:
        model.hands = HandDetail(quality=quality, premium=premium).to(
            device, memory_format=torch.channels_last
        )
    model.hand_samples = len(hands)
    model.hand_steps = min(600, steps) if hands else 0
    print(
        f"Hand samples {model.hand_samples}, steps {model.hand_steps}",
        file=sys.stderr,
        flush=True,
    )
    if hands:
        _fit_hands(model.hands, hands, model.hand_steps)
    return model.eval().requires_grad_(False)
