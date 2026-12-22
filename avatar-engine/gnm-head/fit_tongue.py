"""Calibrate GNM tongue motion and the D/R/L/K audio split for Studio v2."""

import argparse
from hashlib import sha256
from pathlib import Path

import numpy as np
import torch
from safetensors import safe_open
from safetensors.torch import save
from scipy.signal import resample_poly
from torch.nn import functional as F

from actor_gnm import expression_data
from landmark_fit import marker_binding
from live_gnm import load_weights
from plate_motion import _rotation
from speech_motion import (
    CENTER,
    FILTER_TIMES,
    HISTORY,
    HOP,
    KERNEL,
    MANDIBLE,
    MAXILLA,
    STEP,
    TONGUE,
    VISEMES,
    WINDOW,
    Articulator,
    articulation_mix,
    encoder,
    features,
    labels,
    lip_probabilities,
    marked_frames,
    packet,
    tongue_weights,
)
from voice_gnm import LIP_GAP


def tongue_basis(model, gnm):
    """Align the expression deltas with the neutral upper teeth, in metres."""
    with safe_open(model / "turn.safetensors", framework="np") as file:
        reference = file.get_slice("v")[0, :17821]
    with np.load(gnm) as head:
        groups = head["vertex_group_names"].tolist()
        upper, lower, tongue = (
            np.flatnonzero(head["vertex_groups"][groups.index(k)] > 0)
            for k in ("upper_teeth_and_gums", "lower_teeth_and_gums", "tongue")
        )
        if any(
            not np.array_equal(group, np.arange(span.start, span.stop))
            for group, span in ((lower, MANDIBLE), (tongue, TONGUE), (upper, MAXILLA))
        ):
            raise ValueError("Mismatched GNM oral groups")
        names = head["expression_names"].tolist()
        indices = [names.index(f"tongue_{i:03d}") for i in range(3)]
        basis = head["expression_basis"]
        modes = basis[indices][:, tongue]
        jaw = basis[[names.index(f"lower_face_region_{i:03d}") for i in range(2)]]
        neutral = head["template_vertex_positions"][upper]
    if modes.shape != (3, 933, 3) or not np.isfinite(modes).all():
        raise ValueError("Expected the GNM v4 tongue topology")
    fitted = reference[upper]
    rotation = _rotation(
        (neutral - neutral.mean(0))[None], (fitted - fitted.mean(0))[None]
    )[0].astype("f")
    # One mm of incisor opening, with no forward drift. The rigid component
    # keeps the rear molars clear even for the fully closed lip calibration.
    forward = (reference[lower] - fitted.mean(0)) @ rotation[2]
    incisors = lower[forward > 0.019]
    if not len(incisors):
        raise ValueError("Missing GNM incisors")
    weights = np.linalg.solve(jaw[:, incisors, 1:].mean(1).T, [-0.001, 0])
    opening = np.einsum("i,ijk->jk", weights, jaw[:, MANDIBLE.start : TONGUE.stop])
    opening = opening * 0.22 + [0, -0.00078, 0]
    # Keep the tongue floor attached to the jaw and let the tip curl independently.
    mobility = np.linalg.norm(modes, axis=(0, 2))
    opening[len(lower) :] *= 1 - 0.85 * (mobility[:, None] / 0.005).clip(0, 1)
    return {
        "modes": torch.from_numpy(modes.astype("f") @ rotation),
        "jaw": torch.from_numpy(opening.astype("f") @ rotation),
        "binding": torch.from_numpy(marker_binding(expression_data(model))),
    }


def packets(root, indices):
    return [root / f"{i:02d}.{suffix}" for i in indices for suffix in ("ref", "bin")]


def extra_indices(extra):
    # Extra pairs are numbered 00, 01, ... without gaps; their count is not fixed.
    indices = sorted(int(path.stem) for path in extra.glob("*.ref"))
    if indices != list(range(len(indices))):
        raise ValueError("Extra training pairs must be numbered from 00 without gaps")
    return indices


def training_files(corpus, blind=None):
    files = packets(corpus, range(38))
    if blind is None:
        return files
    extra = corpus / "extra"
    if extra.is_dir():
        files.extend(packets(extra, extra_indices(extra)))

    # Ignore the mark table when detecting duplicate audio across the split.
    def digest(path):
        return sha256(packet(path.read_bytes())[1]).digest()

    held = packets(corpus, range(38, 44)) + packets(blind, range(16))
    if not set(map(digest, files)).isdisjoint(map(digest, held)):
        raise ValueError("Check utterance in training data")
    return files


def examples(net, files, augment, *, timed=False):
    for path in files:
        data = path.read_bytes()
        marks, pcm = packet(data)
        x = np.frombuffer(pcm, "<i2").astype("f") / 32768
        if augment:
            speed = np.random.uniform(0.86, 1.15)
            offset = np.random.randint(1, STEP)
            grid = np.arange(int(speed * len(x))) / speed
            x = np.pad(np.interp(grid, np.arange(len(x)), x).astype("f"), (offset, 0))
            x += np.random.randn(len(x)).astype("f") * 10 ** np.random.uniform(
                -3.5, -1.7
            )
            marks[:, :2] = np.rint(marks[:, :2] * speed)
            marks[:, 0] += offset
        times = np.arange(0, len(x), STEP) + CENTER - HISTORY
        unique, index = np.unique(times[:, None] + FILTER_TIMES, return_inverse=True)
        y = labels(marks, unique)[index].reshape(len(times), -1)
        signal = torch.as_tensor(resample_poly(x, 2, 3), device="cuda")
        width = WINDOW * 2 // 3
        padded = F.pad(signal, (CENTER * 2 // 3, width + STEP))
        start = torch.as_tensor(np.rint(times * 2 / 3).astype(int), device="cuda")
        windows = padded.unfold(0, width, 1)[start]
        hidden = torch.cat([features(net, block) for block in windows.split(72)])
        pair = hidden.reshape(len(times), 9, -1), torch.as_tensor(y, device="cuda")
        if timed:
            if augment:
                raise ValueError("Timed controls require original audio")
            targets = np.stack([c[: len(VISEMES)] for c, _ in marked_frames(data)])
            power = frame_power(x, times)
            pair += (
                torch.as_tensor(power, device="cuda"),
                torch.as_tensor(targets, device="cuda"),
            )
        yield pair


def frame_power(samples, times):
    padded = np.pad(samples, (5 * HOP + HOP // 2, WINDOW))
    energy = np.lib.stride_tricks.sliding_window_view(padded, 9 * HOP)[times]
    return np.mean(energy.reshape(-1, 9, HOP) ** 2, axis=2)


def capture_windows(pcm, openings):
    """Stop before any look-ahead could cross the Studio v2 speech split."""
    signal = np.frombuffer(pcm, "<i2").astype("f") / 32768
    if len(signal) != len(openings) * STEP or not np.isfinite(openings).all():
        raise ValueError("Incomplete measured speech calibration")
    n = len(openings) - (WINDOW - HISTORY + STEP - 1) // STEP
    if n <= 0:
        raise ValueError("Speech calibration is too short")
    times = np.arange(n) * STEP + CENTER - HISTORY
    padded = np.pad(signal, (HISTORY, 0))
    windows = np.lib.stride_tricks.sliding_window_view(padded, WINDOW)[::STEP][:n]
    return (
        resample_poly(windows, 2, 3, axis=1).astype("f"),
        frame_power(signal, times),
        openings[:n],
    )


def live_cues(scores, lips, power, filters):
    """Differentiable batch equivalent of the live audio_cue and seal."""
    p = articulation_mix(lips, scores)
    floor = torch.where(power.amax(1, keepdim=True) > 0.016**2, 0.00025**2, 0.0018**2)
    quiet = power < floor
    p = p.masked_fill(quiet[:, :, None], 0)
    p[:, :, 0] += quiet.float()
    u = filters @ p
    amount = ((u[:, 1, 10:11] - 0.09) / 0.43).clamp(0, 1)
    amount = amount * amount * (3 - 2 * amount)
    cue = u[:, 0] * (1 - amount)
    cue[:, 10:11] += amount
    return cue


def cue_loss(prediction, reference, gap):
    delta = prediction - reference
    contact = reference[:, [9, 11, 12, 13]].sum(1) >= 0.5
    dominant = F.one_hot(reference.argmax(1), len(VISEMES)).float()
    margin = (prediction * (1 - dominant)).amax(1) - (prediction * dominant).sum(1)
    return (
        0.6 * delta.abs().sum(1).mean()
        + 0.05 * ((delta @ gap).abs().mean() + 2 * delta[:, 10].abs().mean())
        + 2 * (contact * (margin + 0.1).relu()).mean()
    )


def fit(model, gnm, voice, corpus, output, *, seed=113, blind=None, capture=None):
    if output.exists():
        raise FileExistsError(output)
    if (blind is None) != (capture is None):
        raise ValueError(
            "Refitting requires a separate training recording and check set"
        )
    files = training_files(corpus, blind)
    initial = tongue_weights(model) if blind is not None else None
    if blind is not None and not initial:
        raise ValueError("Missing GNM tongue calibration")
    torch.manual_seed(seed)
    np.random.seed(seed)
    torch.set_float32_matmul_precision("high")
    state = tongue_basis(model, gnm)
    net = encoder(voice)
    base = {k: v.cuda() for k, v in load_weights(model, "phonemes").items()}
    passes = 1 if initial else 5
    batches = [
        pair
        for i in range(passes)
        for pair in examples(net, files, i > 0, timed=bool(initial))
    ]
    x, y, *timed = map(torch.cat, zip(*batches, strict=True))
    del batches
    mean, std = base["mean"], base["std"]
    counts = torch.bincount(y.flatten(), minlength=len(VISEMES))
    if counts.min() == 0:
        raise ValueError("Missing articulation examples")
    head = Articulator().cuda()
    if initial:
        head.load_state_dict({k: initial[k] for k in head.state_dict()})
        averaged = torch.optim.swa_utils.AveragedModel(head)
        gap = torch.as_tensor(LIP_GAP[: len(VISEMES)], device="cuda")
        windows, level, opening = capture_windows(*capture)
        signal = torch.as_tensor(windows, device="cuda")
        human = torch.cat([features(net, block) for block in signal.split(32)]).reshape(
            len(signal), 9, -1
        )
        level = torch.as_tensor(level, device="cuda")
        opening = torch.as_tensor(opening, device="cuda").clamp(0, max(LIP_GAP))
        power, controls = timed

        def lips(data):
            return torch.cat(
                [
                    lip_probabilities(base, (z.float() - mean) / std)
                    for z in data.split(160)
                ]
            )

        frozen, human_lips = lips(x), lips(human)
        torch.manual_seed(seed)
    del net
    loss = torch.nn.CrossEntropyLoss(
        label_smoothing=0.018, weight=counts.float() ** -0.22
    )
    filters = torch.as_tensor(KERNEL, device="cuda")
    epochs, batch_size, rate = (6, 160, 0.00037) if initial else (10, 82, 0.002)
    optimizer = torch.optim.AdamW(
        head.parameters(), lr=rate, weight_decay=0.035, fused=True
    )
    for epoch in range(epochs):
        if epoch == int(epochs * 0.7):
            optimizer.param_groups[0]["lr"] = 0.00012 if initial else rate * 0.3
        for batch in torch.randperm(len(x), device="cuda").split(batch_size):
            scores = head((x[batch].float() - mean) / std)
            target = y[batch]
            error = loss(scores.flatten(0, 1), target.flatten())
            if initial:
                cues = live_cues(scores, frozen[batch], power[batch], filters)
                error += cue_loss(cues, controls[batch], gap)
                ids = torch.randint(len(human), (24,), device="cuda")
                real = head((human[ids].float() - mean) / std)
                motion = live_cues(real, human_lips[ids], level[ids], filters)
                error += 0.01 * ((motion @ gap) - opening[ids]).abs().mean()
            else:
                delta = filters @ (
                    scores.softmax(-1) - F.one_hot(target, len(VISEMES)).float()
                )
                error += (
                    0.35 * delta[:, 0].abs().sum(1).mean()
                    + 0.45 * delta[:, 1, 10].abs().mean()
                )
            optimizer.zero_grad(set_to_none=True)
            error.backward()
            optimizer.step()
        if initial:
            averaged.update_parameters(head)
    if initial:
        head = averaged.module
    state.update({k: v.cpu() for k, v in head.state_dict().items()})
    if not all(t.isfinite().all() for t in state.values()):
        raise ValueError("Nonfinite tongue calibration")
    with output.open("xb") as file:
        file.write(save(state))
    return len(files)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("model", "gnm", "voice", "corpus", "output"):
        parser.add_argument(name, type=Path)
    fit(**vars(parser.parse_args()))
