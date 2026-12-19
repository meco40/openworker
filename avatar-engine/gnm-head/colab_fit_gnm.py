"""Fit the fixed GNM photo seed on CUDA. Resume restores weights only."""

import argparse
import sys
from pathlib import Path

import teacher_data
import teacher_detail
import torch
from learning_pack import PHOTOS, _seed
from PIL import Image
from safetensors import safe_open
from safetensors.torch import load_file, save_file
from triangle_splats import TriangleSplats


def _load(root, resume):
    seed = root / "seed.safetensors"
    _seed(seed)
    with safe_open(seed, framework="pt") as f:
        if f.metadata() and f.metadata()["step"] != "1000":
            raise ValueError("Expected the 1000-step photo seed")
    state = load_file(seed)
    # The photo optimizer can move raw RGB outside the renderer's clamp.
    model = TriangleSplats(
        state["triangles"],
        state["regions"],
        state["face_ids"],
        state["bary"],
        state["offsets"],
        state["scales"],
        state["rgb"].clamp(0, 1),
        state["hair"],
    )
    if resume is not None:
        _seed(resume)
        state = load_file(resume)
        for key in model.state_dict().keys() - dict(model.named_parameters()).keys():
            if not torch.equal(state[key], getattr(model, key)):
                raise ValueError(f"Resume differs from fixed seed: {key}")
    model.load_state_dict(state, strict=True)
    return model


def _save(module, path):
    state = {k: v.contiguous() for k, v in module.state_dict().items()}
    if not torch.stack([p.isfinite().all() for p in module.parameters()]).all():
        raise FloatingPointError(f"Nonfinite parameters in {path.name}")
    temp = path.with_suffix(".tmp")
    save_file(state, temp)
    temp.replace(path)


def _loss(model, frame, focus):
    colors, matte = teacher_data.training_view(frame)
    matte = matte.float().div_(255)
    target = colors.float().div_(255).mul_(matte)
    _, h, w = target.shape
    # One extra raster channel measures visible coverage after occlusion.
    rgb, alpha, visible = torch.func.functional_call(
        model, {"features": focus}, (frame["vertices"], frame["K"], w, h)
    )
    weight = 1 + 8 * visible[0].detach()
    return (
        teacher_detail._detail_loss(rgb, target, weight, ssim=True)
        + 0.5 * (alpha - matte).abs().mean()
    )


def _fit_a(model, data, weights, output, examples):
    prob = teacher_detail._probabilities(data, weights, examples)
    model.features.requires_grad_(False)
    labels = model.labels
    focus = ((labels >= 1) & (labels <= 6)).float()[:, None]
    opt = torch.optim.Adam(model.optimizer_groups(), fused=True)
    decay = torch.optim.lr_scheduler.ExponentialLR(opt, gamma=0.1 ** (1 / examples))
    seen = 0
    for batch in teacher_detail._batches(prob, examples):
        for role, index, _ in batch:
            opt.zero_grad(set_to_none=True)
            loss = _loss(model, data[role][index], focus)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            with torch.no_grad():
                model.rgb.clamp_(0, 1)
            decay.step()
            seen += 1
            if seen % 100 == 0 or seen == examples:
                if not loss.isfinite():
                    raise FloatingPointError(f"Nonfinite loss at example {seen}")
                print(
                    f"A {seen}/{examples} loss {loss.item():.6f}",
                    file=sys.stderr,
                    flush=True,
                )
            if seen % 1000 == 0 and seen < examples:
                _save(model, output / "checkpoint.safetensors")
                if seen in (1000, 4000, 8000):
                    _preview(model, data, None, output / f"step_{seen}")


def _views(model, data):
    for role in PHOTOS:
        yield role, data[role][0]

    lids = model.triangles[model.regions == 2]
    lips = model.triangles[model.regions == 6]
    # Use fixed left/right membership even in profile.
    x = data["front"][0]["vertices"][lids, 0].mean(1)
    left = x < (x.min() + x.max()) / 2
    eyes = lids[left], lids[~left]

    def opening(frames, faces):
        xyz = torch.stack([f["vertices"] for f in frames])[:, faces]
        k = torch.stack([f["K"] for f in frames])
        p = xyz @ k[:, None].mT
        uv = p[..., :2] / p[..., 2:]
        x = uv[..., 0].flatten(1)
        lo, hi = x.amin(1), x.amax(1)
        return teacher_data._gap(uv, (lo + hi) / 2)[1] / (hi - lo).clamp_min(1)

    idle, speech, turns = data["idle_expr"], data["speech"], data["turns"]
    aperture = torch.minimum(*(opening(idle, side) for side in eyes))
    yield "eyes_open", idle[int(aperture.argmax())]
    yield "blink", idle[int(aperture.argmin())]
    yield "mouth_open", speech[int(opening(speech, lips).argmax())]
    z = torch.stack([f["vertices"][:, 2] for f in turns])
    yaw = z[:, eyes[0]].mean((1, 2)) - z[:, eyes[1]].mean((1, 2))
    yield "turn_min", turns[int(yaw.argmin())]
    yield "turn_max", turns[int(yaw.argmax())]


@torch.no_grad()
def _preview(model, data, refiner, folder):
    folder.mkdir()
    for name, frame in _views(model, data):
        h, w = frame["alpha"].shape[-2:]
        rgb, alpha, features = model(
            frame["vertices"], frame["K"], w, h, features=refiner is not None
        )
        if refiner is not None:
            rgb = teacher_detail.render_detail(refiner, rgb, alpha, features)
        pixels = rgb.clamp(0, 1).mul_(255).round_().byte().permute(1, 2, 0)
        Image.fromarray(pixels.cpu().numpy()).save(folder / f"{name}.png")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--stage", choices=("A", "B"), required=True)
    parser.add_argument(
        "--resume", type=Path, help="Previous splats.safetensors (required for B)"
    )
    parser.add_argument("--examples", type=int, help="Default A 12000, B 18000")
    parser.add_argument(
        "--preview", action="store_true", help="Write PNGs under output/preview"
    )
    args = parser.parse_args(argv)
    if args.stage == "B" and args.resume is None:
        parser.error("stage B requires --resume")
    if args.examples is None:
        args.examples = 12000 if args.stage == "A" else 18000
    if args.examples < 1:
        parser.error("--examples must be positive")
    if args.output.exists():
        parser.error("--output must be a new directory")
    if not torch.cuda.is_available():
        parser.error("CUDA required")

    root = args.data.resolve(strict=True)
    model = _load(root, args.resume).cuda()
    data = teacher_data.load_data(root, model)
    weights = teacher_data.sampling_weights(data, model)
    args.output.mkdir(parents=True)
    refiner = None
    if args.stage == "A":
        _fit_a(model, data, weights, args.output, args.examples)
    else:

        def snapshot(net, folder):
            _preview(model, data, net, folder)
            _save(model, folder / "splats.safetensors")
            _save(net, folder / "detail.safetensors")

        refiner = teacher_detail.fit_detail(
            model,
            data,
            weights,
            args.output,
            examples=args.examples,
            snapshot=snapshot if args.preview else None,
        )
        _save(refiner, args.output / "detail.safetensors")
    _save(model, args.output / "splats.safetensors")
    if args.preview:
        _preview(model.eval(), data, refiner, args.output / "preview")


if __name__ == "__main__":
    main()
