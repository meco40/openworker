"""Quality training with separate learning clips, paired motion and stills."""

import sys

import torch
from densify import densify
from perceptual import training_lpips
from temporal_loss import temporal_loss
from training import _detail_loss
from worker import LEARNING


def select_frames(frames, confidence, budget=150):
    """Cover the clip, reserving extra pairs for brief confident gestures."""
    n = len(frames)
    if confidence.shape != (n, 2) or not ((confidence >= 0) & (confidence <= 1)).all():
        raise ValueError("Invalid hand confidence")
    starts = torch.where(frames[1:] == frames[:-1] + 1)[0].tolist()
    if not starts:
        raise ValueError("No consecutive motion samples")
    selected = set()

    def add_pairs(candidates, limit):
        if not candidates or limit <= 0:
            return
        for i in (
            torch.linspace(0, len(candidates) - 1, min(limit, len(candidates)))
            .round()
            .long()
            .tolist()
        ):
            j = candidates[i]
            selected.update((j, j + 1))

    confident = (confidence >= 0.7).any(1).tolist()
    add_pairs([i for i in starts if confident[i] or confident[i + 1]], budget // 10)
    add_pairs(starts, (budget - len(selected)) // 2)
    if len(selected) < min(n, budget):
        unused = sorted(set(range(n)) - selected)
        selected.update(
            unused[i]
            for i in torch.linspace(
                0, len(unused) - 1, min(len(unused), budget - len(selected))
            )
            .round()
            .long()
            .tolist()
        )
    rows = torch.tensor(sorted(selected), dtype=torch.long)
    indices = frames[rows]
    return rows, torch.where(indices[1:] == indices[:-1] + 1)[0].tolist()


def _hands(avatar, regions):
    k = avatar.vertex_count
    mask = avatar.means.new_zeros(k, 2)
    for i, name in enumerate(("leftHand", "rightHand")):
        mask[regions[name].to(mask.device), i] = 1
    uv = (mask[avatar.uvTriangles] * avatar.uvBary[..., None]).sum(1)
    return torch.cat((mask, uv)).clamp(0, 1)


def _mask_gradients(tensor, missing):
    weight = missing if tensor.ndim == 1 else missing[:, None]
    return torch.lerp(tensor, tensor.detach(), weight)


def _render(avatar, sample, hands, confidence, refine):
    inputs, pixels, mask = sample
    device = avatar.means.device
    transforms, pose, camera = (t.to(device) for t in inputs)
    coverage = mask.to(device, dtype=torch.float32) / 255
    target = pixels.to(device, dtype=torch.float32) / 255 * coverage
    h, w = coverage.shape
    *geometry, colors = avatar.deform(transforms, pose)
    # Block gradients on each invisible hand even when a sleeve is in front.
    trusted = (confidence >= 0.7).to(dtype=colors.dtype, device=device)
    missing = hands @ (1 - trusted)
    region = avatar.regions
    focus = region[:, 1] * 1.5 + region[:, 2] * 5 + 2 * (hands @ trusted)
    values = torch.cat((colors, avatar.features), 1) if refine else colors
    values = _mask_gradients(values, missing)
    geometry = [_mask_gradients(t, missing) for t in geometry]
    channels = torch.cat((values, focus[:, None], missing[:, None]), 1)
    raster, alpha = avatar.splat(geometry, channels, camera, w, h)
    weight = (1 + coverage + raster[-2].detach()) * (1 - raster[-1].detach()).clamp(
        0, 1
    )
    if refine:
        with torch.autocast(
            "cuda",
            dtype=torch.bfloat16,
            enabled=colors.is_cuda and torch.cuda.is_bf16_supported(),
        ):
            image = avatar.refiner(raster[:-2], alpha).float()
    else:
        image = raster[:3]
    return image, target, coverage, alpha, weight


# Initial rates (geometry, decoder). Positions use the model's centimetre units.
_PREMIUM_RATES = {
    "offset": (8e-4, 8e-5),
    "vertex_delta": (4e-4, 4e-5),
    "rotation": (5e-4, 1.5e-4),
    "log_scale": (1.6e-3, 6e-4),
    "opacity_delta": (2e-3, 8e-4),
    "color_delta": (1e-3, 4e-4),
    "sh": (4e-5, 3e-5),
    "basis": (5e-4, 1.5e-4),
    "tint": (6e-4, 2.5e-4),
    ("correctives.", "pose_weights.", "expression."): (3e-4, 1e-4),
}


def _optimizer(avatar, refine, steps):
    groups = []
    seen = set()
    premium = getattr(avatar, "premium", False)
    rates = [
        ("features", 0.0002),
        ("refiner.decoder.", 0.00005 if premium else 0.000025),
        ("refiner.", 0.00035),
        ("", 0.0004 if refine else 0.001),
    ]
    if premium:
        spatial = (
            "refiner.decoder.stylegan_decoder.style_convs.",
            "refiner.decoder.stylegan_decoder.normal_convs.",
        )
        rates.insert(1, (spatial, 0.000015))
        rates[-1:] = [
            (prefix, pair[int(refine)]) for prefix, pair in _PREMIUM_RATES.items()
        ]
    for prefix, rate in rates:
        params = [
            p
            for name, p in avatar.named_parameters()
            if p.requires_grad and name.startswith(prefix) and id(p) not in seen
        ]
        seen.update(id(p) for p in params)
        if params:
            groups.append({"params": params, "lr": rate})
    if any(p.requires_grad and id(p) not in seen for p in avatar.parameters()):
        raise ValueError("Missing learning rate for trainable parameter")
    opt = torch.optim.Adam(groups)
    return opt, torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=1e-6)


def _lpips_loss(perceptual, prediction, expected):
    return 0.25 * perceptual(prediction.clamp(0, 1)[None], expected[None])


def fit_quality(avatar, banks, photos, scores, pairs, regions, steps):
    if len(banks) != len(LEARNING) or not 4 <= len(photos) <= 6 or steps < 8:
        raise ValueError(
            "Quality training requires all learning roles, photos and at least eight steps"
        )
    torch.manual_seed(7)
    avatar.enable_quality()
    avatar.eval()
    device = avatar.means.device
    perceptual = training_lpips(device)
    rng = torch.Generator().manual_seed(7)

    def draw(n):
        return torch.randint(n, (), generator=rng).item()

    warmup = max(4, steps * 5 // 12)
    saliency = avatar.means.new_zeros(len(avatar.means))
    added = 0
    pair_count = 0
    photo_count = 0
    rgb_steps = 0
    # Keep both stages balanced even when usable clip lengths differ.
    for refine, length in ((False, warmup), (True, steps - warmup)):
        if refine:
            avatar.zero_grad(set_to_none=True)
            added = densify(avatar, saliency, 50000)
            print(f"Split {added} UV Gaussians", file=sys.stderr, flush=True)
        reference = avatar.features.detach().clone()
        hands = _hands(avatar, regions)
        opt, schedule = _optimizer(avatar, refine, length)
        for i in range(length):
            opt.zero_grad(set_to_none=True)
            use_photo = i % 9 == 8
            role = (i - i // 9) % len(LEARNING)
            bank = photos if use_photo else banks[role]
            adjacent = refine and not use_photo and i % 5 == 1
            if adjacent:
                j = pairs[role][draw(len(pairs[role]))]
                # Randomize the stop-gradient side to bound live autograd storage.
                other = j + 1
                if draw(2):
                    j, other = other, j
                with torch.no_grad():
                    previous = _render(
                        avatar, bank[other], hands, scores[role][other], True
                    )
                pair_count += 1
            else:
                j = draw(len(bank))
            if use_photo:
                photo_count += 1
            confidence = torch.zeros(2) if use_photo else scores[role][j]
            image, target, coverage, alpha, weight = _render(
                avatar, bank[j], hands, confidence, refine
            )
            bg = draw(3) * 0.5
            prediction = image + bg * (1 - alpha)
            expected = target + bg * (1 - coverage)
            loss = _detail_loss(prediction, expected, weight)
            loss = (
                loss
                + 0.2 * (alpha - coverage).abs().mean()
                + 0.001 * avatar.regularization()
            )
            if refine:
                loss = (
                    loss
                    + _lpips_loss(perceptual, prediction, expected)
                    + 0.002 * (avatar.features - reference).square().mean()
                )
                rgb_steps += 1
                if adjacent:
                    a, b, m, _, _ = previous
                    loss = loss + 0.3 * temporal_loss(a, image, b, target, m, coverage)
                    del previous, a, b, m
            loss.backward()
            if not refine:
                saliency.add_(avatar.color_delta.grad.detach().norm(dim=1))
                saliency.add_(avatar.offset.grad.detach().norm(dim=1))
            torch.nn.utils.clip_grad_norm_(
                avatar.parameters(), 1.0, error_if_nonfinite=True
            )
            opt.step()
            schedule.step()
            if (i + 1) % 100 == 0 or i in (0, length - 1):
                print(
                    f"{'Native' if refine else 'Geometry'} {i + 1}/{length} loss {loss.item():.6f}",
                    file=sys.stderr,
                    flush=True,
                )
        del opt, schedule
    avatar.zero_grad(set_to_none=True)
    return {
        "densified": added,
        "trainingFrames": [len(b) for b in banks],
        "photoSteps": photo_count,
        "temporalPairs": pair_count,
        "decoderSteps": rgb_steps,
        "gaussians": len(avatar.means),
    }
