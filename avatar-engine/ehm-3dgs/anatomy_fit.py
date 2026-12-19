"""Fit local eye and oral detail on a validated frozen 720p avatar."""

from pathlib import Path

import numpy as np
import torch
from anatomy import EYE_SIZE, MARKS, MOUTH_SIZE, FaceProjection, frames, sample_patch
from capture import CHEST_UP
from playback import frame_renderer
from reload_avatar import load_avatar
from safetensors.torch import save_file
from training import _TRACK, _load, _sample, validate_track
from worker import digest, read_object

CACHE = Path("/output")
CAPTURE = Path("/capture")
TRACKS = Path("/tracks")
BASE = Path("/run-data/avatar.bcgs")


def projection(assets):
    mapping = np.load(assets / "SMPLX/SMPL-X__FLAME_vertex_ids.npy", allow_pickle=False)
    faces = []
    for line in (assets / "FLAME/head_template.obj").read_text().splitlines():
        if line.startswith("f "):
            faces.append([int(token.split("/")[0]) - 1 for token in line.split()[1:]])
    with np.load(
        assets / "FLAME/mediapipe_landmark_embedding.npz", allow_pickle=False
    ) as lm:
        lookup = dict(
            zip(
                lm["landmark_indices"],
                zip(lm["lmk_face_idx"], lm["lmk_b_coords"], strict=True),
                strict=True,
            )
        )
    proj = FaceProjection()
    for i, key in enumerate(MARKS):
        if key in (468, 473):
            ids = [4597 if key == 468 else 4051] * 3
            weights = [1.0, 0.0, 0.0]
        else:
            face, weights = lookup[key]
            ids = faces[face]
        proj.indices[i] = torch.as_tensor(mapping[ids].astype(np.int64))
        proj.bary[i] = torch.as_tensor(weights)
    if not torch.allclose(proj.bary.sum(1), torch.ones(len(MARKS)), atol=1e-5):
        raise ValueError("Invalid landmark embedding")
    return proj


def checked_base(persona):
    model = load_avatar(BASE, persona)
    config = read_object(BASE / "calibration.json")
    report = read_object(BASE / "report.json")
    if (
        digest(TRACKS / "tracks.json") != config["tracksSha256"]
        or config["renderer"] != "guava-32-detail-v4"
        or config["withHands"]
        or config["poseDim"] != 217
        or (report["width"], report["height"]) != (720, 1280)
        or (config.get("sourceWidth", 720), config.get("sourceHeight", 1280))
        != (720, 1280)
        or model.vertex_count != 10595
        or not torch.equal(model.anchors[:10595], torch.arange(10595))
    ):
        raise ValueError("Expected matched 720x1280 chest-up EHM teacher")
    return model


@torch.inference_mode()
def prepare(persona):
    avatar = checked_base(persona).cuda()
    avatar.refiner.prepare_inference()
    meta = read_object(TRACKS / "tracks.json")
    proj = projection(Path("/assets")).cuda()
    for role in CHEST_UP:
        clip = CAPTURE / f"{role}.mp4"
        item = meta["clips"][role]
        if digest(clip) != item["sourceSha256"]:
            raise ValueError("Unmatched clip")
        t = _load(TRACKS / f"{role}.safetensors", item["sha256"], _TRACK)
        all_targets = torch.from_numpy(
            np.load(CACHE / f"{role}-targets.npy", allow_pickle=False)
        )
        validate_track(t, len(all_targets), avatar.vertex_count, 217, holdout=False)
        points = all_targets[t["frameIndex"]][:, MARKS] * torch.tensor([720.0, 1280.0])

        def get_rgb(take, source=clip, indices=t["frameIndex"]):
            return _sample(source, indices[take].tolist(), 720, 1280, mask=False)

        saved = collect_patches(avatar, proj, t, role, points, get_rgb)
        save_file(
            saved,
            str(CACHE / f"{role}-patches.safetensors"),
            metadata={
                "teacher": digest(BASE / "manifest.json"),
                "source": item["sourceSha256"],
            },
        )
        print(role, len(points), "saved", flush=True)


@torch.no_grad()
def collect_patches(avatar, proj, t, role, points, get_rgb):
    xy = proj(
        avatar.means[: avatar.vertex_count],
        t["transforms"].cuda(),
        t["intrinsics"].cuda(),
    )
    centers, basis = frames(xy)
    print(
        role,
        "median reprojection",
        (points - xy[:, : len(MARKS)].cpu()).norm(dim=-1).median().item(),
        "eye/mouth centres",
        centers[0].tolist(),
        flush=True,
    )
    render = frame_renderer(avatar, t, 720, 1280)
    patches = [[], [], []]
    for start in range(0, len(points), 48):
        take = slice(start, min(start + 48, len(points)))
        inputs = get_rgb(take)
        pred = torch.stack([render(i) for i in range(take.start, take.stop)]).permute(
            0, 3, 1, 2
        )
        pair = torch.cat((pred, inputs), 1).cuda().float() / 255
        for j, size in enumerate((EYE_SIZE, EYE_SIZE, MOUTH_SIZE)):
            patch = sample_patch(pair, centers[take, j], basis[take], size)
            patches[j].append(patch.half().cpu())
        del pair
    return {
        "left": torch.cat(patches[0]),
        "right": torch.cat(patches[1]),
        "mouth": torch.cat(patches[2]),
        "projected": xy.cpu(),
        "target": points,
        "pose": t["pose"],
        "frame": t["frameIndex"],
    }


def calibrate(module, xy, pose, target):
    """Least squares on training-only landmark displacements in the moving face frame."""
    centers, basis = frames(xy)
    x = module.keys(xy, pose, centers, basis)
    diff = target - xy[:, : len(MARKS)]
    y = (
        diff @ basis.mT / basis[:, :1].square().sum(2, keepdim=True).clamp_min(1e-6)
    ).flatten(1)
    valid = (target.amin((1, 2)) > 0) & (y.abs().amax(1) < 55)
    if int(valid.sum()) < 50:
        raise ValueError("Too few reliable face matches")
    x, y = x[valid], y[valid]
    module.center.copy_(x.mean(0))
    module.delta.copy_(y.mean(0))
    x, y = x - module.center, y - module.delta
    ridge = torch.eye(x.shape[1], device=x.device) * len(x) * 0.45
    module.weights.copy_(torch.linalg.solve(x.T @ x + ridge, x.T @ y))
    print(
        "calibration",
        len(x),
        "valid, mean absolute offset before/after",
        (y + module.delta).abs().mean().item(),
        (x @ module.weights - y).abs().mean().item(),
    )


@torch.no_grad()
def cached_examples(model, persona, folder):
    from safetensors import safe_open

    avatar = checked_base(persona)
    meta = read_object(TRACKS / "tracks.json")
    device = model.projection.eye_ids.device
    means = avatar.means[: avatar.vertex_count].to(device)
    eyes, batches = [], []
    for role in CHEST_UP:
        item = meta["clips"][role]
        t = _load(TRACKS / f"{role}.safetensors", item["sha256"], _TRACK)
        with safe_open(
            str(folder / f"{role}-patches.safetensors"), framework="pt"
        ) as src:
            if src.metadata() != {
                "source": item["sourceSha256"],
                "teacher": digest(BASE / "manifest.json"),
            }:
                raise ValueError("Mismatched training cache")
            keys = src.keys()
            batch = {key: src.get_tensor(key) for key in keys}
        if not torch.equal(batch["frame"], t["frameIndex"]) or not torch.equal(
            batch["pose"], t["pose"]
        ):
            raise ValueError("Unmatched motion")
        batches.append(batch)
        eyes.append(
            model.projection.eyes(
                means, t["transforms"].to(device), t["intrinsics"].to(device)
            )
        )
    data = {
        k: torch.cat([b[k] for b in batches]).to(device)
        for k in ("left", "right", "mouth", "projected", "pose", "target")
    }
    data["globes"] = torch.cat(eyes)
    return data


@torch.no_grad()
def training_data(model, persona):
    model.projection.load_state_dict(projection(Path("/assets")).state_dict())
    data = cached_examples(model, persona, CACHE)
    calibrate(model.calibration, data["projected"], data["pose"], data["target"])
    return guided_examples(model, data)


@torch.no_grad()
def guided_examples(model, data):
    xy, pose = data["projected"], data["pose"]
    g = data["globes"]
    e1, e2, m = [], [], []
    for start in range(0, len(xy), 32):
        ids = slice(start, start + 32)
        target = data["target"][ids]
        centers, basis = frames(xy[ids])
        predicted = model.calibration(xy[ids], pose[ids], centers, basis)
        reliable = (target.amin((1, 2)) > 0) & (
            (target - predicted).abs().amax((1, 2)) < 35
        )
        observed = torch.where(reliable[:, None, None], target, predicted)
        e, oral = model.guides(xy[ids], g[ids], pose[ids], observed)
        l, r = e.half().chunk(2)
        e1.append(l)
        e2.append(r)
        m.append(oral.half())
    eye = torch.cat(e1 + e2)
    mouth = torch.cat(m)
    for name, guides in (
        ("iris/pupil/opening/lids", eye),
        ("upper/lower/gap/inside/visible", mouth),
    ):
        mass = guides.float().sum((2, 3))
        print(name, mass.mean(0).round().tolist())
        if not torch.isfinite(mass).all() or (mass[:, :4].mean(0) < 0.1).any():
            raise ValueError("Missing or invalid projected anatomy")
    return ((torch.cat((data["left"], data["right"])), eye), (data["mouth"], mouth))


def oral_detail_loss(guess, ref, spatial):
    """Weight observed cavity and tooth colours without moving the lip boundary."""
    from torch.nn import functional as F

    # Keep a two-pixel margin, including around closed or barely parted lips.
    core = F.avg_pool2d(spatial[:, 3:4], 5, 1, 2) > 0.999
    light = ref.mean(1, keepdim=True)
    chroma = ref.amax(1, keepdim=True) - ref.amin(1, keepdim=True)
    projected = spatial[:, 4:6].amax(1, keepdim=True) > 0.5
    teeth = core & (chroma < 0.20) & ((light > 0.55) | (projected & (light > 0.40)))
    dark = core & (light < 0.30)

    # Supervise both sides of observed tooth contours with their own RGB targets.
    near_tooth = F.max_pool2d(teeth.float(), 3, 1, 1)
    near_other = F.max_pool2d((core & ~teeth).float(), 3, 1, 1)
    contour = core * near_tooth * near_other
    weight = 10 * dark.float() + 5 * teeth.float() + 10 * contour
    return (weight * (guess - ref).abs()).mean()


def optimize(branch, bank, name, steps, lpips, *, lr=0.0016):
    from time import monotonic

    from personal_detail import texture_loss

    image, guides = bank
    opt = torch.optim.AdamW(branch.parameters(), lr=lr, weight_decay=0.002, fused=True)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(
        opt, steps, eta_min=lr * 0.0375
    )
    generator = torch.Generator(device="cuda").manual_seed(8)
    start = monotonic()
    for i in range(steps):
        ids = torch.randint(len(image), (12,), generator=generator, device="cuda")
        rgb, ref = image[ids].float().chunk(2, 1)
        spatial = guides[ids].float()
        if i % 2:
            rgb, ref, spatial = (v.flip(-1) for v in (rgb, ref, spatial))
        opt.zero_grad(set_to_none=True)
        with torch.autocast("cuda", dtype=torch.bfloat16):
            delta = branch(rgb, spatial)
        guess = (rgb + delta).clamp(0, 1)
        # Compare shapes and local texture; both dark cavities and light teeth matter.
        important = spatial[:, 2:3] if name == "eyes" else spatial[:, 3:4]
        loss = texture_loss(guess, ref) + 5.0 * (important * (guess - ref).abs()).mean()
        if name == "mouth":
            loss = loss + oral_detail_loss(guess, ref, spatial)
        if i % 2 == 0:
            loss = loss + 0.18 * lpips(guess[:6], ref[:6])
        loss.backward()
        torch.nn.utils.clip_grad_norm_(branch.parameters(), 1, error_if_nonfinite=True)
        opt.step()
        schedule.step()
        if i == 0 or (i + 1) % 200 == 0 or i + 1 == steps:
            print(
                name,
                i + 1,
                "loss",
                round(loss.item(), 5),
                "seconds",
                round(monotonic() - start, 1),
                flush=True,
            )


def fit(persona, steps):
    from anatomy import AnatomyDetail

    torch.manual_seed(8)
    torch.backends.cudnn.allow_tf32 = True
    model = AnatomyDetail().cuda()
    train_branches(
        model,
        training_data(model, persona),
        steps,
        CACHE,
        digest(BASE / "manifest.json"),
    )


def train_branches(model, examples, steps, output, parent, *, parallel=False):
    from time import monotonic

    from perceptual import training_lpips

    eyes, mouth = examples
    lpips = training_lpips("cuda")
    start = monotonic()

    def run(name, bank):
        branch = getattr(model, name).to(memory_format=torch.channels_last)
        optimize(branch, bank, name, steps, lpips)

    def save(name):
        path = output / f"{name}-{steps}.safetensors"
        if path.exists():
            raise FileExistsError(path)
        save_file(
            {k: v.contiguous() for k, v in model.state_dict().items()},
            str(path),
            metadata={
                "teacher": parent,
                "seconds": str(monotonic() - start),
                "steps": str(steps),
                "stage": name,
            },
        )
        print("Saved", path, flush=True)

    if parallel:
        from concurrent.futures import ThreadPoolExecutor

        # The two optimizers share only immutable LPIPS buffers and frozen inputs.
        # Finish both streams before serializing either branch.
        stream = torch.cuda.Stream()
        stream.wait_stream(torch.cuda.current_stream())

        def train_mouth():
            with torch.cuda.stream(stream):
                run("mouth", mouth)
            stream.synchronize()

        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(train_mouth)
            run("eyes", eyes)
            future.result()
    else:
        run("mouth", mouth)
        save("mouth")
        run("eyes", eyes)
    save("eyes")


def load_learning_points(path, info):
    """Only training clips and fixed projection weights are allowed in this file."""
    from safetensors import safe_open

    proj = FaceProjection()
    if path.stat().st_size > 4 << 20:
        raise ValueError("Oversized training landmarks")
    with safe_open(str(path), framework="pt") as src:
        if src.metadata() != {
            role: info["clips"][role]["sourceSha256"] for role in CHEST_UP
        } or set(src.keys()) != {*CHEST_UP, *proj.state_dict()}:
            raise ValueError("Unexpected facial training sources")
        proj.load_state_dict({k: src.get_tensor(k) for k in proj.state_dict()})
        if (
            (proj.indices < 0).any()
            or (proj.indices >= 10595).any()
            or not torch.allclose(proj.bary.sum(1), torch.ones(len(MARKS)), atol=1e-5)
        ):
            raise ValueError("Invalid training projection")
        data = {role: src.get_tensor(role) for role in CHEST_UP}
    for points in data.values():
        if (
            points.dtype != torch.float32
            or points.shape[1:] != (len(MARKS), 2)
            or not torch.isfinite(points).all()
        ):
            raise ValueError("Invalid training points")
    return proj, data


def fit_frozen(avatar, tracks, banks, output, points_path):
    """Use only the verified learning banks from the isolated Teacher run."""
    from anatomy import AnatomyDetail

    info = read_object(tracks / "tracks.json")
    projection_data, targets = load_learning_points(points_path, info)
    if avatar.vertex_count != 10595 or info["poseDim"] != 217:
        raise ValueError("Expected chest-up EHM rig")
    torch.manual_seed(9)
    torch.backends.cudnn.allow_tf32 = True
    head = AnatomyDetail(fuse_lips=True).cuda()
    head.projection.load_state_dict(projection_data.state_dict())
    avatar.eval().requires_grad_(False)
    avatar.refiner.prepare_inference()
    batches = []
    for role, bank in zip(CHEST_UP, banks, strict=True):
        track = _load(
            tracks / f"{role}.safetensors", info["clips"][role]["sha256"], _TRACK
        )
        validate_track(track, len(targets[role]), 10595, 217, holdout=False)
        if len(bank) != len(track["pose"]) or bank[0][1].shape != (3, 1280, 720):
            raise ValueError("Expected all 720x1280 training frames")
        points = targets[role][track["frameIndex"]] * torch.tensor([720.0, 1280.0])

        def get_rgb(take, rows=bank):
            return torch.stack([rgb for _, rgb, _ in rows[take]])

        batch = collect_patches(avatar, head.projection, track, role, points, get_rgb)
        batch["globes"] = head.projection.eyes(
            avatar.means[:10595], track["transforms"].cuda(), track["intrinsics"].cuda()
        ).cpu()
        batches.append(batch)
    data = {k: torch.cat([b[k] for b in batches]).cuda() for k in batches[0]}
    calibrate(head.calibration, data["projected"], data["pose"], data["target"])
    train_branches(
        head,
        guided_examples(head, data),
        3200,
        output,
        digest(output / "fitted.safetensors"),
        parallel=True,
    )


def load_detail(path, parent, steps, fuse_lips):
    from anatomy import AnatomyDetail
    from safetensors import safe_open

    head = AnatomyDetail(fuse_lips=fuse_lips)
    if path.stat().st_size > 8 << 20:
        raise ValueError("Unexpected anatomy checkpoint size")
    with safe_open(str(path), framework="pt") as src:
        meta = src.metadata()
        if (
            meta["stage"] != "eyes"
            or meta["teacher"] != parent
            or int(meta["steps"]) != steps
        ):
            raise ValueError("Unexpected anatomy parent or training stage")
        keys = src.keys()
        head.load_state_dict({k: src.get_tensor(k) for k in keys}, strict=True)
    if any(not torch.isfinite(v).all() for v in head.state_dict().values()):
        raise ValueError("Non-finite anatomy checkpoint")
    if (head.projection.indices < 0).any() or (head.projection.indices >= 10595).any():
        raise ValueError("Invalid facial rig indices")
    return head.eval().requires_grad_(False), meta


def export(persona, steps, *, tracked=False, fuse_lips=False, student=False):
    """Seal the new version without transferring any training patches into the package."""
    from avatar_package import seal_package
    from capture import _open_file, _probe
    from playback import load_motion
    from prepare_models import MODELS
    from training import _render
    from worker import write_json

    if any(CACHE.iterdir()):
        raise ValueError("Expected an empty export directory")
    avatar, motion, config, report, _ = load_motion(BASE.parent, TRACKS, persona)
    if (
        config["renderer"] != "guava-32-detail-v4"
        or config["withHands"]
        or avatar.vertex_count != 10595
        or (report["width"], report["height"]) != (720, 1280)
    ):
        raise ValueError("Export requires the 720p chest-up teacher")
    if fuse_lips and not tracked:
        raise ValueError("Lip fusion requires sparse motion")
    if student:
        # The student and teacher must describe the very same Gaussian field.
        slim, _, slim_config, slim_report, _ = load_motion(
            Path("/student"), TRACKS, persona
        )
        if (
            slim_config["renderer"] != "guava-32-student-v1"
            or slim_report["captureSha256"] != report["captureSha256"]
            or (slim_report["width"], slim_report["height"]) != (720, 1280)
            or digest(Path("/student/avatar.bcgs/gaussians.safetensors"))
            != digest(BASE / "gaussians.safetensors")
        ):
            raise ValueError("Unmatched student")
        avatar.refiner = slim.refiner
        config, report = slim_config, slim_report
        config["studentParent"] = digest(Path("/student/avatar.bcgs/manifest.json"))
    avatar.refiner.anatomy, meta = load_detail(
        Path("/fit") / f"eyes-{steps}.safetensors",
        digest(BASE / "manifest.json"),
        steps,
        fuse_lips,
    )
    if tracked:
        from shutil import copyfile

        from anatomy import load_face_motion

        extra = CACHE / "face-motion.safetensors"
        copyfile("/motion/face-motion.safetensors", extra)
        config["faceMotionSha256"] = digest(extra)
        motion["facePoints"] = load_face_motion(
            extra, config["faceMotionSha256"], report
        )
    package = CACHE / "avatar.bcgs"
    package.mkdir()
    # Store pre-inference FP32 weights. Only the runtime copy converts to BF16.
    state = {
        k: v.contiguous()
        for k, v in avatar.state_dict().items()
        if not k.startswith("refiner.")
    }
    save_file(state, str(package / "gaussians.safetensors"))
    save_file(
        {k: v.contiguous() for k, v in avatar.refiner.state_dict().items()},
        str(package / "refiner.safetensors"),
    )
    write_json(package / "gestures.json", read_object(BASE / "gestures.json"))
    avatar.cuda()
    avatar.refiner.prepare_inference()
    with _open_file(CAPTURE, "holdout.mp4") as source:
        import hashlib

        if hashlib.file_digest(source, "sha256").hexdigest() != report["holdoutSha256"]:
            raise ValueError("Unmatched test clip")
        source.seek(0)
        clip = _probe(source, "holdout", draft=True)
        source.seek(0)
        rendered = _render(avatar, motion, clip, CACHE / "holdout.mp4", source)
    seconds = float(meta["seconds"])
    config.update(
        renderer="guava-32-anatomy-student-v2" if student else "guava-32-anatomy-v2",
        fuseLips=fuse_lips,
        rawRgbSha256=rendered.pop("rawRgbSha256"),
        anatomyParent=meta["teacher"],
        anatomyStepsPerBranch=steps,
        anatomySeconds=seconds,
        anatomyGpu=rendered["gpu"],
    )
    report.update(
        rendered, draft=True, trainingSeconds=report["trainingSeconds"] + seconds
    )
    write_json(package / "calibration.json", config)
    write_json(package / "report.json", report)
    seal_package(package, persona, "ehm", MODELS)
    print("Export complete", report["frames"], report["elapsedMs"])


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("prepare", "fit", "export"))
    parser.add_argument("--persona", required=True)
    parser.add_argument("--steps", type=int, default=3200)
    parser.add_argument("--fuse-lips", action="store_true")
    parser.add_argument("--student", action="store_true")
    parser.add_argument(
        "--tracked",
        action="store_true",
        help="Include the sparse facial motion track on export",
    )
    args = parser.parse_args()
    if not 1 <= args.steps <= 100000:
        parser.error("Expected 1..100000 updates per branch")
    if args.action == "prepare":
        prepare(args.persona)
    elif args.action == "fit":
        fit(args.persona, args.steps)
    else:
        export(
            args.persona,
            args.steps,
            tracked=args.tracked,
            fuse_lips=args.fuse_lips,
            student=args.student,
        )
