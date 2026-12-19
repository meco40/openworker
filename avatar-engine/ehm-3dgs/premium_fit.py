"""Native-resolution single-person fit. Four examples per optimizer update."""

import sys
import time
from itertools import pairwise

import torch
from densify import densify, prune
from gaussian_model import PersonalAvatar
from patchgan import PatchGAN
from perceptual import training_lpips
from quality_fit import _hands, _optimizer, _render
from temporal_loss import temporal_loss
from torch.nn import functional as F
from training import _detail_loss
from training_checkpoint import read_checkpoint, save_checkpoint

ACCUMULATION = 4


def _resident(bank, device):
    def move(t):
        return t.to(device, non_blocking=True)

    return [(tuple(map(move, rig)), move(rgb), move(mask)) for rig, rgb, mask in bank]


def _backward(batch, perceptual, count):
    # Keep every example equally weighted even when a photo has a different size.
    loss = sum(row[0] for row in batch)
    if perceptual is not None:
        for size in {row[1].shape for row in batch}:
            pairs = [(a, b) for _, a, b in batch if a.shape == size]
            a, b = (
                torch.stack(xs).contiguous(memory_format=torch.channels_last)
                for xs in zip(*pairs, strict=True)
            )
            loss = loss + 0.25 * len(pairs) * perceptual(a, b)
    (loss / count).backward()
    return loss.detach() / len(batch)


def restore(state, with_hands, device, *, personal=False):
    from personal_detail import PersonalDetail

    if not 0 < len(state["means"]) <= 1_000_000:
        raise ValueError("Invalid checkpoint size")
    avatar = PersonalAvatar(state, 217)
    avatar.enable_quality(premium=True, with_hands=with_hands)
    if personal:
        avatar.refiner.personal = PersonalDetail(
            quality=True, premium=True, separate_hands=with_hands
        )
    avatar.load_state_dict(state, strict=True)
    return avatar.eval().to(device)


def _crops(a, b, draw, sample, regions, vertices, anchors):
    # Locate details with the fixed tracking prior, never with holdout data.
    h, w = a.shape[-2:]
    size = min(256, h, w)
    (rig, _, cam), _, mask = sample

    def center(name):
        ids = regions["face" if name in ("hairline", "neck") else name]
        t = rig[anchors[ids]]
        pts = ((t[:, :, :3] @ vertices[ids, :, None]).squeeze(-1) + t[:, :, 3]) @ cam.T
        xy = pts[:, :2] / pts[:, 2:].clamp_min(1e-4)
        x, y = xy.mean(0).tolist()
        if name == "hairline":
            y = float(xy[:, 1].min())
        if name == "neck":
            y = float(xy[:, 1].max()) + size * 0.2
        if name == "face":
            x += size * (0.3 if draw(2) else -0.3)
        return x, y

    boxes = []
    for parts in (
        ("leftEye", "rightEye"),
        ("lips", "teeth", "face"),
        ("hairline",),
        ("neck",),
    ):
        x, y = center(parts[draw(len(parts))])
        for _ in range(8):
            top = max(0, min(h - size, round(y) - size // 2 + draw(97) - 48))
            left = max(0, min(w - size, round(x) - size // 2 + draw(97) - 48))
            box = (slice(top, top + size), slice(left, left + size))
            if mask[box].float().mean() > 127.5:
                boxes.append(box)
                break
    if not boxes:
        return None
    return tuple(
        torch.stack([x[:, r, c] for r, c in boxes]).contiguous(
            memory_format=torch.channels_last
        )
        for x in (a, b)
    )


def _adversarial(net, fake, real, count):
    net.requires_grad_(True)
    good, bad = net(torch.cat([real, fake.detach()])).chunk(2)
    critic = (F.relu(1 - good).mean() + F.relu(1 + bad).mean()) / 2
    (critic / count).backward()
    net.requires_grad_(False)
    return -net(fake).mean()


def fit_premium(
    avatar,
    banks,
    photos,
    scores,
    pairs,
    regions,
    steps,
    output,
    binding,
    resume,
    with_hands,
    preview=False,
):
    if (
        len(banks) != (4 if with_hands else 3)
        or not all(banks)
        or not 4 <= len(photos) <= 6
        or steps < 20
    ):
        raise ValueError(
            "Premium requires full learning roles, photos and at least 20 samples"
        )
    device = avatar.means.device
    torch.manual_seed(7)
    rng = torch.Generator().manual_seed(7)

    def draw(n):
        return torch.randint(n, (), generator=rng).item()

    avatar.enable_quality(premium=True, with_hands=with_hands)
    avatar.eval()
    vertices = avatar.means[: avatar.vertex_count].detach().cpu()
    anchors = avatar.anchors[: avatar.vertex_count].cpu()
    original = {
        n: p.detach().clone()
        for n, p in avatar.refiner.decoder.named_parameters()
        if p.requires_grad
    }
    perceptual = None
    net = PatchGAN().to(device, memory_format=torch.channels_last)
    critic = torch.optim.Adam(net.parameters(), lr=0.0001, betas=(0.0, 0.99))
    start = 0
    stats = {
        "densified": 0,
        "pruned": 0,
        "poseRefinement": False,
        "trainingFrames": [len(b) for b in banks],
        "photoSteps": 0,
        "temporalPairs": 0,
        "decoderSteps": 0,
        "ganSteps": 0,
        "updates": 0,
    }
    saved = None
    if resume:
        saved = read_checkpoint(resume / "latest.safetensors", binding)
        start = saved["step"]
        if type(start) is not int or not 0 < start <= steps:
            raise ValueError("Invalid resume position")
        stats = saved["stats"]
        avatar = restore(saved.pop("avatar"), with_hands, device)
        net.load_state_dict(saved["net"])
        critic.load_state_dict(saved["critic"])
        rng.set_state(saved["rng"])
        print(f"Resume {start}/{steps}", file=sys.stderr, flush=True)
    started = time.monotonic()
    stats.setdefault("fullLpipsSteps", 0)
    stats.setdefault("ganCrops", 0)
    originals = [*banks, photos]
    cached = originals
    widths = [1]
    if device.type == "cuda" and torch.cuda.get_device_capability(device) == (8, 0):
        required = sum(
            t.nbytes
            for bank in originals
            for rig, rgb, mask in bank
            for t in (*rig, rgb, mask)
        )
        if torch.cuda.mem_get_info(device)[0] > required + (16 << 30):
            cached = [_resident(bank, device) for bank in originals]
            scores = [score.to(device) for score in scores]
            stats["gpuInputBytes"] = required
            print(f"Cached {required >> 20} MiB on GPU", file=sys.stderr, flush=True)
            if max(m.numel() for bank in banks for _, _, m in bank) <= 1280 * 720:
                free = torch.cuda.mem_get_info(device)[0]
                widths += [n for n in (2, 4) if free > (n * 7 + 3) * (1 << 30)]
    prior_seconds = stats.get("fitSeconds", 0)

    def record():
        stats["fitSeconds"] = prior_seconds + time.monotonic() - started
        stats["gaussians"] = len(avatar.means)

    # A stage ends after the optimizer update, before topology changes.
    # 28k: 10k geometry, 12k LPIPS (preview after 4k), 6k LPIPS + GAN.
    geometry = max(12, round(steps * 10000 / 28000 / 4) * 4)
    cut = (geometry // 12) * 4
    boundaries = (0, cut, 2 * cut, geometry, steps)
    gan_start = max(geometry, steps - round(steps * 6000 / 28000 / 4) * 4)
    if start > geometry and stats["fullLpipsSteps"] != start - geometry:
        raise ValueError(
            "Checkpoint lacks full-frame LPIPS from the first decoder step"
        )
    if preview and (steps != 28000 or start >= geometry + 4000):
        raise ValueError(
            "Preview requires a 28k run before the first 4000 decoder examples"
        )
    for stage, (begin, end) in enumerate(pairwise(boundaries)):
        if end < start:
            continue
        refine = stage == 3
        hands = _hands(avatar, regions)
        reference = avatar.features.detach().clone()
        saliency = avatar.means.new_zeros(len(avatar.means))
        opt, schedule = _optimizer(
            avatar, refine, (end - begin + ACCUMULATION - 1) // ACCUMULATION
        )
        if saved is not None:
            opt.load_state_dict(saved["opt"])
            schedule.load_state_dict(saved["schedule"])
            saliency = saved["saliency"].to(device)
            reference = saved["reference"].to(device)
            saved = None
        first = max(begin, start)
        speeds = {}
        width = 1
        pending = []
        for offset in range(first, end, ACCUMULATION):
            # Time real optimizer updates. Keep the four-example batch and schedule fixed.
            if refine and len(widths) > 1 and offset - first < 48 * len(widths):
                width = widths[(offset - first) // 48]
                if (offset - first) % 48 == 8:
                    torch.cuda.synchronize()
                    bench = time.perf_counter()
                if (offset - first) % 48 == 0:
                    torch.cuda.reset_peak_memory_stats(device)
            count = min(ACCUMULATION, end - offset)
            opt.zero_grad(set_to_none=True)
            critic.zero_grad(set_to_none=True)
            gan = offset >= gan_start
            if refine and perceptual is None:
                perceptual = training_lpips(device)
            for i in range(offset, offset + count):
                photo = i % 9 == 8
                if photo and pending:
                    _backward(pending, perceptual, count)
                    pending.clear()
                role = (i - i // 9) % len(banks)
                bank = cached[-1 if photo else role]
                adjacent = refine and not photo and i % 5 == 1
                if adjacent:
                    j = pairs[role][draw(len(pairs[role]))]
                    other = j + 1
                    if draw(2):
                        j, other = other, j
                    with torch.no_grad():
                        prev = _render(
                            avatar,
                            bank[other],
                            hands,
                            scores[role][other],
                            True,
                        )
                    stats["temporalPairs"] += 1
                else:
                    j = draw(len(bank))
                stats["photoSteps"] += int(photo)
                confidence = hands.new_zeros(2) if photo else scores[role][j]
                sample = bank[j]
                image, target, coverage, alpha, weight = _render(
                    avatar, sample, hands, confidence, refine
                )
                bg = draw(3) * 0.5
                prediction = image + bg * (1 - alpha)
                expected = target + bg * (1 - coverage)
                loss = (
                    _detail_loss(prediction, expected, weight, ssim=True)
                    + 0.2 * (alpha - coverage).abs().mean()
                )
                if refine:
                    stats["decoderSteps"] += 1
                    prediction = prediction.clamp(0, 1)
                    stats["fullLpipsSteps"] += 1
                    if gan:
                        crops = _crops(
                            prediction,
                            expected,
                            draw,
                            originals[-1 if photo else role][j],
                            regions,
                            vertices,
                            anchors,
                        )
                        if crops is not None:
                            with torch.autocast(
                                "cuda",
                                dtype=torch.bfloat16,
                                enabled=torch.cuda.is_bf16_supported(),
                            ):
                                loss = loss + 0.02 * _adversarial(net, *crops, count)
                            stats["ganSteps"] += 1
                            stats["ganCrops"] += len(crops[0])
                    if adjacent:
                        loss = loss + 0.3 * temporal_loss(
                            prev[0], image, prev[1], target, prev[2], coverage
                        )
                        del prev
                pending.append((loss, prediction, expected))
                if photo or len(pending) == width or i + 1 == offset + count:
                    loss = _backward(pending, perceptual if refine else None, count)
                    pending.clear()
            reg = 0.001 * avatar.regularization()
            if refine:
                reg = reg + 0.002 * (avatar.features - reference).square().mean()
                reg = reg + 0.01 * sum(
                    (p - original[n]).square().mean()
                    for n, p in avatar.refiner.decoder.named_parameters()
                    if n in original
                )
            if stage < 2:
                for p in (avatar.color_delta, avatar.offset):
                    saliency.add_(p.grad.detach().norm(dim=1))
            reg.backward()
            torch.nn.utils.clip_grad_norm_(
                avatar.parameters(), 1.0, error_if_nonfinite=True
            )
            opt.step()
            schedule.step()
            stats["updates"] += 1
            if gan:
                torch.nn.utils.clip_grad_norm_(
                    net.parameters(), 1.0, error_if_nonfinite=True
                )
                critic.step()
            done = offset + count
            if (
                refine
                and len(widths) > 1
                and done - first <= 48 * len(widths)
                and (done - first) % 48 == 0
            ):
                torch.cuda.synchronize()
                speeds[width] = 40 / (time.perf_counter() - bench)
                peak = torch.cuda.max_memory_reserved(device) >> 20
                print(
                    f"Batch {width}: {speeds[width]:.3f} samples/s, peak {peak} MiB",
                    file=sys.stderr,
                    flush=True,
                )
                if len(speeds) == len(widths):
                    width = max(speeds, key=speeds.get)
                    stats["lpipsBatch"] = width
                    stats["batchRates"] = {str(k): v for k, v in speeds.items()}
                    print(f"Selected batch {width}", file=sys.stderr, flush=True)
            if done % 100 == 0 or offset == begin or done == end:
                print(
                    f"Stage {stage + 1} {done}/{steps} loss {loss.item():.6f} splats {len(avatar.means)}",
                    file=sys.stderr,
                    flush=True,
                )
            if done % 2000 == 0 or done == steps:
                record()
                save_checkpoint(
                    output / "latest.safetensors",
                    binding,
                    {
                        "step": done,
                        "stats": stats,
                        "avatar": avatar.state_dict(),
                        "opt": opt.state_dict(),
                        "schedule": schedule.state_dict(),
                        "saliency": saliency,
                        "reference": reference,
                        "net": net.state_dict(),
                        "critic": critic.state_dict(),
                        "rng": rng.get_state(),
                    },
                )
                print(f"Checkpoint {done}", file=sys.stderr, flush=True)
                if preview and done == geometry + 4000:
                    if (
                        stats["decoderSteps"] != 4000
                        or stats["fullLpipsSteps"] != 4000
                        or stats["ganSteps"]
                    ):
                        raise ValueError("Unexpected loss or decoder count in baseline")
                    save_checkpoint(
                        output / "preview.safetensors",
                        binding,
                        {"avatar": avatar.state_dict(), "stats": stats, "step": done},
                    )
                    print("Preview ready", file=sys.stderr, flush=True)
                    return None, stats
        del opt, schedule
        avatar.zero_grad(set_to_none=True)
        if stage < 2:
            stats["densified"] += densify(
                avatar,
                saliency,
                max(0, (265000, 320000)[stage] - len(avatar.means)),
            )
            stats["pruned"] += prune(avatar)
    record()
    return avatar, stats
