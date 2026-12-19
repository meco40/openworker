"""One-person adaptation from a photo prior and tracked, calibrated EHM frames.

The tracker is a separate, licensed upstream dependency. Only safetensors cross
this boundary. No Python modules, checkpoints or commands come from the inputs.
"""

import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path

import torch
from avatar_package import _metadata, seal_package
from capture import MAX_FRAMES, MIN_HOLDOUT_FRAMES, _open_file, learning_roles
from gaussian_model import PersonalAvatar
from matting import _MODEL_SHA256
from prepare_models import MODELS
from safetensors.torch import load_file, save_file
from worker import LEARNING, digest, read_object, write_json

_PRIOR = {
    "means",
    "quats",
    "scales",
    "opacities",
    "colors",
    "anchors",
    "uvTriangles",
    "uvBary",
}
_TRACK = {"transforms", "intrinsics", "pose", "yawDeg", "frameIndex"}


def _load(path, sha, names):
    if path.stat().st_size > 1024**3 or digest(path) != sha:
        raise ValueError(f"{path.name}: size or SHA-256 mismatch")
    tensors = load_file(str(path), device="cpu")
    if set(tensors) != names:
        raise ValueError(f"{path.name}: unexpected tensor set")
    for name, value in tensors.items():
        expected = (
            torch.int64
            if name in {"frameIndex", "anchors", "uvTriangles"}
            else torch.float32
        )
        if value.dtype != expected or not torch.isfinite(value).all():
            raise ValueError(f"Invalid {name} tensor")
    return tensors


def validate_track(track, count, anchors, pose_dim, *, holdout, photo=False):
    frames = track["frameIndex"]
    total = len(frames)
    if not (
        (total == count == 1 if photo else 4 <= total <= count <= MAX_FRAMES)
        and frames.shape == (total,)
        and 0 <= frames[0]
        and frames[-1] < count
        and (frames[1:] > frames[:-1]).all()
    ):
        raise ValueError("Invalid source frame indices")
    if holdout and (total != count or total < MIN_HOLDOUT_FRAMES):
        raise ValueError("Every holdout frame must be tracked")
    trans, pose, intr = track["transforms"], track["pose"], track["intrinsics"]
    if not (
        trans.ndim == 4
        and trans.shape[0] == total
        and trans.shape[2:] == (3, 4)
        and anchors <= trans.shape[1] <= 20000
        and pose.shape == (total, pose_dim)
        and intr.shape == (total, 3, 3)
        and track["yawDeg"].shape == (total,)
    ):
        raise ValueError("Incompatible camera, pose or rig")
    if (pose.abs() > 1).any() or (track["yawDeg"].abs() > 180).any():
        raise ValueError("Invalid pose or yaw")
    if (intr[:, [0, 1], [0, 1]] <= 0).any() or not (
        intr[:, 2] == intr.new_tensor([0, 0, 1])
    ).all():
        raise ValueError("Invalid camera intrinsics")
    for chunk in trans.split(16):
        rotation = chunk[..., :3]
        if (
            not torch.allclose(rotation.mT @ rotation, torch.eye(3), atol=1e-3)
            or (torch.linalg.det(rotation) < 0.999).any()
        ):
            raise ValueError("Expected rigid, orientation-preserving transforms")


def _sample(path, ids, width, height, *, mask):
    """Select exact decoded frame numbers, never approximate seeks by time."""
    pix = "gray" if mask else "rgb24"
    selection = "+".join(f"eq(n\\,{index})" for index in ids)
    args = [
        "ffmpeg",
        "-v",
        "error",
        "-xerror",
        "-threads",
        "2",
        "-noautorotate",
        "-protocol_whitelist",
        "fd",
        "-format_whitelist",
        "mov,matroska,webm",
        "-i",
        "fd:",
        "-map",
        "0:V:0",
        "-an",
        "-vf",
        f"select={selection},scale={width}:{height}",
        "-fps_mode",
        "passthrough",
        "-frames:v",
        str(len(ids)),
        "-pix_fmt",
        pix,
        "-threads",
        "2",
        "-f",
        "rawvideo",
        "pipe:1",
    ]
    with _open_file(path.parent, path.name) as src:
        data = subprocess.run(
            args, stdin=src, stdout=subprocess.PIPE, timeout=180, check=True
        ).stdout
    channels = 1 if mask else 3
    if len(data) != width * height * channels * len(ids):
        raise ValueError("Missing or incomplete source frames")
    return (
        torch.frombuffer(bytearray(data), dtype=torch.uint8)
        .view(len(ids), height, width, channels)
        .permute(0, 3, 1, 2)
    )


def _examples(source, masks, clip, mask, track, *, pick=None):
    width, height = clip["width"], clip["height"]
    # Keep 720p targets at render resolution, including portrait captures.
    ratio = min(1.0, 1280 / max(width, height))
    w, h = round(width * ratio), round(height * ratio)
    frames = track["frameIndex"]
    if pick is None:
        pick = torch.linspace(0, len(frames) - 1, min(48, len(frames))).round().long()
    indices = frames[pick].tolist()
    rgb = _sample(source / clip["file"], indices, w, h, mask=False)
    alpha = _sample(masks / mask["file"], indices, w, h, mask=True)
    inputs = []
    for row in pick.tolist():
        camera = track["intrinsics"][row].clone()
        camera[0] *= w / width
        camera[1] *= h / height
        inputs.append(
            (track["transforms"][row].clone(), track["pose"][row].clone(), camera)
        )
    return list(zip(inputs, rgb, alpha[:, 0], strict=True))


def _validate_appearance_source(info, first_speech_index, *, neural):
    if not neural and "appearanceSource" not in info:
        return
    source = info.get("appearanceSource")
    allowed = [{"slot": "photo-0", "index": 0}]
    if info.get("draft") is True:
        allowed.append({"slot": "speech", "index": first_speech_index})
    if (
        not isinstance(source, dict)
        or type(source.get("index")) is not int
        or source not in allowed
    ):
        raise ValueError("Invalid appearanceSource")


def _detail_file(tracks, filename, expected):
    path = tracks / filename
    if path.stat().st_size > 128 << 20 or digest(path) != expected:
        raise ValueError(f"{filename}: size or SHA-256 mismatch")
    return load_file(str(path), device="cpu")


def _neural_inputs(tracks, info, prior):
    """Keep package inputs tensor-only. No model source comes from the rig."""
    from neural_detail import REGIONS, surface_regions

    regions = _detail_file(tracks, "detail.safetensors", info["detailSha256"])
    if regions.keys() != REGIONS | {"extra"}:
        raise ValueError("Invalid feature file")
    prior["features"] = regions.pop("extra")
    prior["regions"] = surface_regions(prior, regions)
    return _detail_file(tracks, "decoder.safetensors", info["decoderSha256"]), regions


def _detail_loss(rgb, target, weights, *, ssim=False):
    """Local luminance contrast and edge direction in addition to absolute RGB."""
    import torch.nn.functional as F

    def local(value):
        return F.avg_pool2d(value, 7, stride=2, padding=3, count_include_pad=False)

    a = rgb.mean(0, keepdim=True)
    b = target.mean(0, keepdim=True)
    ma, mb, aa, bb, ab = local(torch.cat([a, b, a * a, b * b, a * b])).unbind(0)
    variance = (aa - ma.square() + bb - mb.square()).clamp_min(0)
    contrast = (2 * (ab - ma * mb) + 0.0009) / (variance + 0.0009)
    if ssim:
        contrast = (
            contrast * (2 * ma * mb + 0.0001) / (ma.square() + mb.square() + 0.0001)
        )
    error = a - b
    dy = (error.diff(dim=1).abs() * weights[1:, :]).mean()
    dx = (error.diff(dim=2).abs() * weights[:, 1:]).mean()
    return (
        ((rgb - target).abs() * weights).mean()
        + 0.12 * ((1 - contrast) * weights[::2, ::2]).mean()
        + 0.2 * (dx + dy)
    )


def fit(avatar, clips, steps):
    """Equal updates per role, irrespective of how many frames were tracked."""
    if len(clips) not in (3, 4) or not all(clips):
        raise ValueError("Expected complete learning clips")
    trainable = [p for p in avatar.parameters() if p.requires_grad]
    optimizer = torch.optim.Adam(trainable, lr=0.001)
    device = avatar.means.device
    rng = torch.Generator().manual_seed(7)
    avatar.train()
    if avatar.neural:
        avatar.refiner.decoder.eval()
        avatar.refiner.correction.to(memory_format=torch.channels_last)
    for step in range(steps):
        bank = clips[step % len(clips)]
        inputs, pixels, mask = bank[torch.randint(len(bank), (), generator=rng).item()]
        target = pixels.to(device, dtype=torch.float32) / 255
        coverage = mask.to(device, dtype=torch.float32) / 255
        optimizer.zero_grad(set_to_none=True)
        args = (
            *(item.to(device) for item in inputs),
            pixels.shape[-1],
            pixels.shape[-2],
        )
        if avatar.neural:
            # Fit geometry first. Then backpropagate through the real fixed
            # decoder to the Gaussians and train the personal RGB correction.
            refine = step >= steps - max(1, steps // 8)
            if refine:
                rgb, alpha = avatar(*args)
                weights = 1.0 + coverage
            else:
                raw, alpha = avatar.raster(*args, detail=False)
                rgb = raw[:3]
                weights = 1.0 + raw[3].detach()
            loss = _detail_loss(rgb, target * coverage, weights)
        else:
            rgb, alpha = avatar(*args)
            loss = (rgb - target * coverage).abs().mean()
        loss = loss + 0.2 * (alpha - coverage).abs().mean()
        loss = loss + 0.001 * avatar.regularization()
        if not torch.isfinite(loss):
            raise ValueError("Non-finite training loss")
        loss.backward()
        torch.nn.utils.clip_grad_norm_(trainable, 1.0, error_if_nonfinite=True)
        optimizer.step()
        if (step + 1) % 100 == 0 or step + 1 == steps:
            print(
                f"Step {step + 1}/{steps}, loss {loss.detach().item():.5f}",
                file=sys.stderr,
            )
    avatar.eval()


@torch.inference_mode()
def _render(avatar, track, clip, path, source):
    # Count transfer, pose deformation, splatting, refiner and GPU→CPU readback.
    # Do not charge the separately running, offline review encoder to the live path.
    width, height = clip["width"], clip["height"]
    fps = clip["fps"]
    count = len(track["pose"])

    from playback import frame_renderer

    render = frame_renderer(avatar, track, width, height)
    elapsed = 0
    raw_hash = hashlib.sha256()
    args = [
        "ffmpeg",
        "-v",
        "error",
        "-n",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{width}x{height}",
        "-framerate",
        str(fps),
        "-i",
        "pipe:0",
        # Only the review encoder gets the original audio. Never map source pixels.
        "-protocol_whitelist",
        "fd",
        "-format_whitelist",
        "mov,matroska,webm",
        "-fd",
        str(source.fileno()),
        "-i",
        "fd:",
        "-map",
        "0:v:0",
        "-map",
        "1:a:0?",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-c:v",
        "libx264",
        "-threads",
        "3",
        "-crf",
        "15",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        str(path),
    ]
    with subprocess.Popen(
        args, stdin=subprocess.PIPE, pass_fds=(source.fileno(),)
    ) as encoder:
        try:
            for index in range(count):
                start = time.perf_counter_ns()
                image = render(index)
                elapsed += time.perf_counter_ns() - start
                pixels = memoryview(image.numpy()).cast("B")
                raw_hash.update(pixels)
                encoder.stdin.write(pixels)
            encoder.stdin.close()
            if encoder.wait(timeout=120):
                raise ValueError("Could not encode holdout")
        finally:
            if encoder.poll() is None:
                encoder.kill()
                encoder.wait()
    return {
        "width": width,
        "height": height,
        "frames": count,
        "elapsedMs": elapsed / 1e6,
        "peakVramBytes": torch.cuda.max_memory_reserved(),
        "gpu": torch.cuda.get_device_name(),
        "renderSha256": digest(path),
        "rawRgbSha256": raw_hash.hexdigest(),
    }


def _frame_count(path):
    with _open_file(path.parent, path.name) as src:
        result = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-protocol_whitelist",
                "fd",
                "-format_whitelist",
                "mov,matroska,webm",
                "-select_streams",
                "V:0",
                "-count_frames",
                "-show_entries",
                "stream=nb_read_frames",
                "-of",
                "json",
                "-i",
                "fd:",
            ],
            stdin=src,
            stdout=subprocess.PIPE,
            timeout=180,
            check=True,
        )
    return int(json.loads(result.stdout)["streams"][0]["nb_read_frames"])


def _distill_student(avatar, banks, steps, fitted, output, binding):
    from student import fit_student
    from training_checkpoint import save_checkpoint

    teacher = digest(fitted / "fitted.safetensors")
    avatar.requires_grad_(False)
    avatar.eval()
    avatar.refiner.prepare_inference()
    begin = time.perf_counter()
    distill_steps = min(4000, steps)
    small = fit_student(avatar, banks, distill_steps)
    torch.cuda.synchronize()
    save_checkpoint(
        output / "student.safetensors",
        binding,
        {
            "refiner": small.state_dict(),
            "teacher": teacher,
            "steps": distill_steps,
            "seconds": time.perf_counter() - begin,
        },
    )
    print("Student saved", file=sys.stderr, flush=True)


def train(
    root: Path,
    capture,
    key,
    masks,
    receipt,
    tracks,
    output,
    persona,
    steps,
    *,
    quality=False,
    premium=False,
    resume=None,
    fitted=None,
    fit_only=False,
    student=False,
    preview=False,
    anatomy_targets=None,
):
    """Fit only training roles. Load held-out kinematics after freezing weights."""
    info = read_object(tracks / "tracks.json")
    roles = learning_roles(capture)
    with_hands = roles == LEARNING
    premium = premium or (quality and not with_hands)
    if preview and (not fit_only or not premium or fitted):
        raise ValueError("Preview requires an isolated premium fit")
    if not with_hands and not quality:
        raise ValueError("Chest-up training requires --quality")
    if (resume or fitted or fit_only) and not premium:
        raise ValueError("Checkpointing requires premium training")
    if anatomy_targets is not None and (
        not fit_only or not fitted or student or with_hands
    ):
        raise ValueError("Facial fitting requires the isolated chest-up teacher")
    models = info["models"]
    _metadata(persona, "ehm", "1.0.0", models)
    if (
        info["version"] != 1
        or info["captureSha256"] != key
        or info["synthetic"] is not False
        or info.get("draft") is not receipt["draft"]
        or receipt["modelSha256"] != _MODEL_SHA256
        or models != MODELS
    ):
        raise ValueError("Mismatched or synthetic prior, masks or tracking data")
    pose_dim = info["poseDim"]
    if type(pose_dim) is not int or not 1 <= pose_dim <= 1024:
        raise ValueError("Invalid pose dimension")
    prior = _load(tracks / "prior.safetensors", info["priorSha256"], _PRIOR)
    if not 1 <= len(prior["means"]) <= 1000000:
        raise ValueError("Invalid prior size")
    decoder = None
    if "detailSha256" in info or "decoderSha256" in info:
        from neural_detail import load_decoder_state

        decoder, regions = _neural_inputs(tracks, info, prior)
    torch.manual_seed(7)
    avatar = PersonalAvatar(prior, pose_dim)
    if quality and (not avatar.neural or info.get("quality") is not True):
        raise ValueError(
            "Quality training requires full tracks, photos and hand confidence"
        )
    if decoder is not None:
        load_decoder_state(avatar.refiner.decoder, decoder)
        del decoder
    avatar.cuda()
    anchors = 1 + int(prior["anchors"].max())

    def load_track(slot, count):
        record = info["clips"][slot]
        if record["sourceSha256"] != capture["clips"][slot]["sha256"]:
            raise ValueError(f"{slot}: source mismatch")
        data = _load(tracks / f"{slot}.safetensors", record["sha256"], _TRACK)
        validate_track(data, count, anchors, pose_dim, holdout=slot == "holdout")
        return data

    banks, motion = [], {}
    scores, pairs = [], []
    for slot in roles:
        clip, mask = capture["clips"][slot], receipt["masks"]["clips"][slot]
        if (
            mask["file"] != f"{slot}.mkv"
            or mask["sourceSha256"] != clip["sha256"]
            or digest(masks / mask["file"]) != mask["maskSha256"]
        ):
            raise ValueError(f"{slot}: mask mismatch")
        data = load_track(slot, mask["frames"])
        if slot == "speech":
            _validate_appearance_source(
                info, data["frameIndex"][0].item(), neural=avatar.neural
            )
        pick = None
        if quality:
            from quality_fit import select_frames

            confidences = (
                _load(
                    tracks / f"{slot}-hands.safetensors",
                    info["clips"][slot]["handsSha256"],
                    {"confidence"},
                )["confidence"]
                if with_hands
                else torch.zeros(len(data["frameIndex"]), 2)
            )
            pick, adjacent = select_frames(
                data["frameIndex"],
                confidences,
                budget=len(confidences) if premium else 150,
            )
            scores.append(confidences[pick])
            pairs.append(adjacent)
        banks.append(_examples(root, masks, clip, mask, data, pick=pick))
        if slot in ("gesturesA", "gesturesB"):
            motion[slot] = {
                "sourceSha256": clip["sha256"],
                "frames": data["frameIndex"].tolist(),
            }
        if slot == "turns":
            left, right = float(data["yawDeg"].min()), float(data["yawDeg"].max())
        del data

    settings = {}
    if quality and not fitted:
        from photo_examples import load_photos
        from quality_fit import fit_quality

        photos = load_photos(
            root, masks, tracks, capture, receipt, info, anchors, pose_dim
        )
    if premium:
        from premium_fit import fit_premium, restore
        from quality_gate import report_digest
        from training_checkpoint import read_checkpoint, save_checkpoint

        binding = report_digest(
            {
                "version": 6,
                "capture": key,
                "tracks": digest(tracks / "tracks.json"),
                "receipt": receipt,
                "steps": steps,
                "persona": persona,
            }
        )
    torch.cuda.synchronize()
    start = time.perf_counter()
    if fitted:
        state = read_checkpoint(fitted / "fitted.safetensors", binding)
        avatar = restore(
            state["avatar"], with_hands, avatar.means.device, personal=True
        )
        if fit_only and student:
            del state
            _distill_student(avatar, banks, steps, fitted, output, binding)
            return
        if fit_only:
            if anatomy_targets is None:
                raise ValueError("Expected training-only detail inputs")
            from anatomy_fit import fit_frozen

            del state
            fit_frozen(avatar, tracks, banks, output, anatomy_targets)
            return
        settings = state["settings"]
        seconds = state["seconds"]
        if student:
            from student import StudentRefiner

            small = read_checkpoint(fitted / "student.safetensors", binding)
            if with_hands or small["teacher"] != digest(fitted / "fitted.safetensors"):
                raise ValueError("Student does not match teacher")
            avatar.refiner = StudentRefiner().to(avatar.means.device)
            avatar.refiner.load_state_dict(small["refiner"], strict=True)
            settings["studentSteps"] = small["steps"]
            seconds += small["seconds"]
        del state
    elif premium:
        avatar, settings = fit_premium(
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
            preview=preview,
        )
        if preview:
            return
        del photos
    elif quality:
        settings = fit_quality(avatar, banks, photos, scores, pairs, regions, steps)
        del photos
    else:
        fit(avatar, banks, steps)
    torch.cuda.synchronize()
    if not fitted:
        seconds = settings["fitSeconds"] if premium else time.perf_counter() - start
    avatar.requires_grad_(False)
    refiner_state = {
        k: v.cpu().contiguous() for k, v in avatar.refiner.state_dict().items()
    }
    if avatar.neural and not fitted:
        from personal_detail import fit_detail

        avatar.refiner.prepare_inference()
        detail_steps = min(2000, max(4, 5 * steps // 3))
        start = time.perf_counter()
        personal = fit_detail(
            avatar,
            banks,
            regions,
            detail_steps,
            confidence=scores if quality and with_hands else None,
            premium=premium,
            with_hands=with_hands,
        )
        torch.cuda.synchronize()
        seconds += time.perf_counter() - start
        refiner_state.update(
            {
                f"personal.{k}": v.cpu().contiguous()
                for k, v in personal.state_dict().items()
            }
        )
        avatar.refiner.personal = personal
        settings.update(
            handSteps=personal.hand_steps,
            handSamples=personal.hand_samples,
            detailSteps=detail_steps,
        )
        if premium:
            settings.update(
                withHands=with_hands, trainingGpu=torch.cuda.get_device_name()
            )
        if fit_only:
            params = {
                k: v
                for k, v in avatar.state_dict().items()
                if not k.startswith("refiner.")
            }
            params.update({"refiner." + k: v for k, v in refiner_state.items()})
            save_checkpoint(
                output / "fitted.safetensors",
                binding,
                {"avatar": params, "settings": settings, "seconds": seconds},
            )
            print("Teacher saved", file=sys.stderr, flush=True)
            if student:
                _distill_student(avatar, banks, steps, output, output, binding)
            return
    if avatar.neural:
        from learning_report import learning_report

        avatar.refiner.prepare_inference()
        write_json(
            output / "learning.json",
            learning_report(avatar, dict(zip(roles, banks, strict=True)), regions),
        )
    del banks
    torch.cuda.empty_cache()

    clip = capture["clips"]["holdout"]
    probe = load_track("holdout", _frame_count(root / clip["file"]))
    w, h = clip["width"], clip["height"]
    if premium and max(w, h) > 1280 and max(w, h) * 9 == min(w, h) * 16:
        from playback import scale_motion

        width, height = (1280, 720) if w > h else (720, 1280)
        settings.update(sourceWidth=w, sourceHeight=h)
        probe = scale_motion(probe, w, h, width, height)
        clip = dict(clip, width=width, height=height)
    if fitted and (fitted / "anatomy.safetensors").is_file():
        from shutil import copyfile

        from anatomy import load_face_motion
        from anatomy_fit import load_detail

        if student or with_hands or (w, h) != (720, 1280):
            raise ValueError("Expected native portrait 720p teacher")
        parent = digest(fitted / "fitted.safetensors")
        head, meta = load_detail(fitted / "anatomy.safetensors", parent, 3200, True)
        head = head.cuda()
        avatar.refiner.anatomy = head
        refiner_state.update(
            {f"anatomy.{k}": v.cpu().contiguous() for k, v in head.state_dict().items()}
        )
        path = output / "face-motion.safetensors"
        motion_hash = digest(fitted / path.name)
        copyfile(fitted / path.name, path)
        probe["facePoints"] = load_face_motion(
            path,
            motion_hash,
            {
                "width": w,
                "height": h,
                "frames": len(probe["pose"]),
                "holdoutSha256": clip["sha256"],
            },
        )
        seconds += float(meta["seconds"])
        settings.update(
            renderer="guava-32-anatomy-v2",
            anatomyParent=parent,
            anatomyStepsPerBranch=3200,
            anatomySeconds=float(meta["seconds"]),
            faceMotionSha256=motion_hash,
            fuseLips=True,
        )
    with _open_file(root, clip["file"]) as source:
        report = _render(avatar, probe, clip, output / "holdout.mp4", source)
    raw_hash = report.pop("rawRgbSha256")
    report.update(
        version=1,
        synthetic=False,
        draft=receipt["draft"],
        captureSha256=key,
        trainingSeconds=seconds,
        trainSha256=[capture["clips"][slot]["sha256"] for slot in roles],
        photoSha256=[item["sha256"] for item in capture["photos"]],
        holdoutSha256=clip["sha256"],
        yawMin=left,
        yawMax=right,
    )
    if premium:
        report.update(
            version=2,
            withHands=with_hands,
            holdoutYawMin=float(probe["yawDeg"].min()),
            holdoutYawMax=float(probe["yawDeg"].max()),
        )
    package = output / "avatar.bcgs"
    package.mkdir()
    state = {
        k: v.contiguous()
        for k, v in avatar.state_dict().items()
        if not k.startswith("refiner.")
    }
    save_file(state, str(package / "gaussians.safetensors"))
    save_file(refiner_state, str(package / "refiner.safetensors"))
    write_json(
        package / "calibration.json",
        {
            "version": 1,
            "poseDim": pose_dim,
            "steps": steps,
            "units": "m",
            "camera": "opencv",
            "tracksSha256": digest(tracks / "tracks.json"),
            "rawRgbSha256": raw_hash,
            **(
                {
                    "renderer": "guava-32-student-v1"
                    if student
                    else "guava-32-detail-v4"
                    if premium
                    else "guava-32-detail-v3"
                    if quality
                    else "guava-32-detail-v2",
                    **settings,
                    "appearanceSource": info["appearanceSource"],
                }
                if avatar.neural
                else {}
            ),
        },
    )
    write_json(package / "gestures.json", {"version": 1, "sources": motion})
    write_json(package / "report.json", report)
    seal_package(package, persona, "ehm", models)
