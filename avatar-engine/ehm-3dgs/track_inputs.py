"""Private EHM intermediates for GUAVA TrackedData_infer, one data_path per input."""

import hashlib
import json
import math
import os
import socket
import stat
import subprocess
from contextlib import closing
from functools import cached_property
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

from capture import LEARNING, MAX_FRAMES, _local_stat, _open_file, learning_roles
from matting import _ffmpeg

_TRACKER = Path("/opt/tracker")


class TrackingSession:
    """Keep weights resident. Never take identity or temporal state from a video."""

    def __init__(self, api, draft=False, quality=False, *, with_hands=True):
        self.api = api
        self.draft = draft
        self.quality = quality
        self.with_hands = with_hands
        self.photo_estimates = []
        self.reference = None

    @cached_property
    def pipeline(self):
        return self.api.DataPreparePipeline(self.api.DataPreparationConfig())

    def identity(self, role, proposed):
        import numpy as np

        if role.startswith("photo-"):
            self.photo_estimates.append(proposed)
            if role == "photo-0":
                # Initialize the frontal fit with the mean of all photo estimates.
                return {
                    k: np.mean([s[k] for s in self.photo_estimates], axis=0)
                    for k in proposed
                }
            return proposed
        if self.reference is None:
            raise RuntimeError("Reference identity must be fitted first")
        return {k: v.copy() for k, v in self.reference.items()}


def _runtime():
    if (
        Path.cwd() != _TRACKER
        or not Path("/.dockerenv").is_file()
        or {name for _, name in socket.if_nameindex()} != {"lo"}
        or os.environ.get("HF_HUB_OFFLINE") != "1"
    ):
        raise RuntimeError(
            "Run in /opt/tracker with Docker --network none and HF_HUB_OFFLINE=1"
        )
    spec = find_spec("src")
    locations = spec.submodule_search_locations if spec else None
    if {Path(p).resolve() for p in locations or ()} != {_TRACKER / "src"}:
        raise RuntimeError("Expected only the installed EHM tracker source")
    # track_worker also mounts the hash-verified pretrained tree at this path.
    pretrained = _TRACKER / "pretrained"
    if pretrained.resolve(strict=True) not in (
        pretrained,
        Path("/weights/tracker/pretrained"),
    ):
        raise RuntimeError("Unexpected tracker model directory")
    for script in (pretrained / "vposer/vposer_v1_0").glob("vposer_*.py"):
        if not script.resolve(strict=True).is_relative_to(pretrained.resolve()):
            raise RuntimeError("VPoser snapshot outside tracker installation")
    from src import data_prepare_pipeline

    return data_prepare_pipeline


def _track_one(session, path, info, folder, photo):
    """Stage both the worker's single-photo probe and full capture inputs."""
    if path.name != info["file"]:
        raise ValueError("Expected a local filename")
    digest = hashlib.sha256()
    with TemporaryDirectory() as temp:
        target = Path(temp) / ("photo.png" if photo else "clip.mp4")
        with _open_file(path.parent, path.name) as source, target.open("xb") as dest:
            while chunk := source.read(1024 * 1024):
                digest.update(chunk)
                dest.write(chunk)
        if digest.hexdigest() != info["sha256"]:
            raise ValueError("Capture SHA-256 mismatch")
        folder.mkdir(exist_ok=True)
        if not stat.S_ISDIR(_local_stat(folder).st_mode) or any(folder.iterdir()):
            raise ValueError("Expected an empty tracker directory")
        return _process(session, target, info, folder, photo)


def _read_frames(stream, size, limit):
    count = 0
    while rgb := stream.read(size):
        if count == limit or len(rgb) != size:
            raise ValueError("Frame limit exceeded or incomplete RGB frame")
        count += 1
        yield rgb
    if not count:
        raise ValueError("No decoded frames")


def _frames(path, info, photo, np):
    with path.open("rb") as source:
        yield from decode_frames(source, info, photo, np)


def decode_frames(source, info, photo, np):
    """Decode a verified file at the requested output width and height in info."""
    width, height = info["width"], info["height"]
    limit = 1 if photo else MAX_FRAMES
    formats = "jpeg_pipe,png_pipe,webp_pipe" if photo else "mov,matroska,webm"
    args = [
        "-protocol_whitelist",
        "fd",
        "-format_whitelist",
        formats,
        "-max_streams",
        "16",
        "-max_pixels",
        "100000000",
        "-noautorotate",
        "-i",
        "fd:",
        "-map",
        "0:V:0",
        "-fps_mode",
        "passthrough",
        "-frames:v",
        str(limit + 1),
        "-s:v",
        f"{width}x{height}",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
    ]
    with _ffmpeg(args, source, subprocess.PIPE) as reader:
        for rgb in _read_frames(reader.stdout, width * height * 3, limit):
            yield np.frombuffer(rgb, np.uint8).reshape(height, width, 3)


def _union_box(api, pipeline, frames):
    # Same square as get_union_human_box_in_video, with bounded, passthrough decoding.
    boxes = []
    session = pipeline.dwpose_detector.pose_estimation.session_det
    for rgb in frames:
        detections = api.inference_detector(session, rgb)
        if len(detections):
            boxes.append(detections[0])
    if not boxes:
        raise ValueError("No person detected")
    left, top, right, bottom = zip(*boxes)
    x, y, r, b = min(left), min(top), max(right), max(bottom)
    side = max(r - x, b - y)
    cx, cy = (x + r) / 2, (y + b) / 2
    return [cx - side / 2, cy - side / 2, cx + side / 2, cy + side / 2]


def _hands(record, cfg):
    pose = record["dwpose_rlt"]
    scores = pose["scores"]
    points = pose["keypoints"]
    return (
        scores[-42:-21].mean() >= cfg.check_hand_score
        and scores[-21:].mean() >= cfg.check_hand_score
        and ((points[-42:-21] - points[-21:]) ** 2).mean() >= cfg.check_hand_dist
    )


def _detections(pipeline, frames, box, name, *, draft=False, stride=1, with_hands=True):
    check_hands = with_hands and name in ("gesturesA", "gesturesB", "holdout")
    hands = 0
    for index, rgb in enumerate(frames):
        if index % stride:
            continue
        # A previous detection belongs to a different head crop and time.
        images, record, identity = pipeline.track_base(rgb, box, None)
        if record is None:
            if name == "holdout" or name.startswith("photo-"):
                raise ValueError(f"{name}: missing frame {index}")
            continue
        if check_hands:
            if _hands(record, pipeline.cfg):
                hands += 1
            elif not draft and name != "holdout":
                continue
        yield f"frame_{index:06d}", images, record, identity
    if check_hands:
        print(f"{name}: {hands} frames with separated, confident hands", flush=True)
        if not draft and hands < pipeline.cfg.min_frames:
            raise ValueError(f"{name}: insufficient visible hands")


def _rest_unobserved_arms(records, body, np, stride):
    """Regularize a missing wrist and hand together, before EHM skinning.

    A wrist near the crop edge is not evidence that the fingers are visible.
    Preserve an observed hand, even if the body detector missed the wrist.
    """
    keys = list(records)
    if not keys:
        return
    scores = np.stack([r["dwpose_rlt"]["scores"] for r in records.values()])
    for side, wrist in enumerate((7, 4)):  # OpenPose left, right
        fingers = scores[:, -42:].reshape(len(keys), 2, 21)[:, side]
        mean = fingers.mean(1)
        # A visible wrist alone can guide the arm weakly. Otherwise the body
        # estimator folds unseen hands back over the shirt in waist-up shots.
        reliability = np.clip((mean - 0.1) / 0.35, 0, 1)
        evidence = np.maximum(mean, scores[:, wrist] * (0.2 + 0.8 * reliability))
        if not np.isfinite(evidence).all():
            raise ValueError("Invalid hand confidence")
        # Cross-fade uncertain detections. Preserve quick, high-confidence gestures.
        weight = np.clip((evidence - 0.15) / 0.35, 0, 1)
        if stride == 1 and len(weight) > 1:
            smooth = (
                np.convolve(np.pad(weight, 2, mode="edge"), [1, 2, 3, 2, 1], "valid")
                / 9
            )
            weight = np.maximum(weight, smooth)
        for key, keep in zip(keys, weight, strict=True):
            if keep >= 1:
                continue
            joints = body[key]["body_pose"].reshape(21, 3)
            sign = 1 if side == 0 else -1
            for joint, rest in (
                (15, (-0.07, -0.15 * sign, -1.32 * sign)),
                (17, (0.0, -0.16 * sign, 0.0)),
                (19, (0.0, 0.0, 0.0)),
            ):
                pose = joints[joint + side]
                pose[:] = keep * pose + (1 - keep) * np.asarray(rest)


def _process(session, path, info, folder, photo):
    # Both upstream pipelines use the same track_base. execute() renumbers after skips.
    api, pipeline = session.api, session.pipeline
    print(f"Tracking {folder.name}", flush=True)
    # Draft fitting uses the same sampling budget per role as the optimizer.
    # The independent holdout always keeps every decoded frame.
    stride = 1
    if session.draft and not session.quality and not photo and folder.name != "holdout":
        stride = max(1, math.ceil(info["durationSeconds"] * info["fps"] / 48))
    box = None
    if not photo:
        with closing(_frames(path, info, photo, api.np)) as rgb:
            box = _union_box(
                api, pipeline, (frame for i, frame in enumerate(rgb) if i % stride == 0)
            )
    records, shapes = {}, {}
    frames = _frames(path, info, photo, api.np)
    with (
        closing(frames),
        closing(api.LMDBEngine(str(folder / "img_lmdb"), write=True)) as db,
        api.torch.no_grad(),
    ):
        for key, images, record, identity in _detections(
            pipeline,
            frames,
            box,
            folder.name,
            draft=session.draft,
            stride=stride,
            with_hands=session.with_hands,
        ):
            for name in ("body_image", "body_mask"):
                image = images[name]
                if image.ndim == 2:
                    image = image[:, :, None]
                db.dump(
                    f"{key}/{name}",
                    payload=api.image2tensor(image, norm=False),
                    type="image",
                    encode_jpeg=False,
                )
            del record["flame_coeffs"]["shape_params"], record["smplx_coeffs"]["shape"]
            records[key] = record
            if len(records) % 50 == 0:
                print(f"{folder.name}: {len(records)} tracked", flush=True)
            for name, value in identity.items():
                shapes.setdefault(name, []).append(value)

    if len(records) < (1 if photo else pipeline.cfg.min_frames):
        raise ValueError(f"{folder.name}: insufficient tracked frames")
    shared = session.identity(
        folder.name, {k: api.np.mean(v, axis=0) for k, v in shapes.items()}
    )
    pipeline.flame_opt.fixed_identity = pipeline.ehm_opt.fixed_identity = not photo
    # The optional LMDB argument is only used for optimizer debug renders.
    steps = 101 if session.draft and not session.quality else 1001
    flame, shared = pipeline.flame_opt.run(
        records,
        shared,
        frame_interval=stride,
        steps=201 if photo and not session.quality else steps,
    )
    for key, record in records.items():
        record["flame_coeffs"] = flame[key]
    body, shared = pipeline.ehm_opt.run(
        records,
        shared,
        interval=stride,
        steps=101 if photo and not session.quality else steps,
    )
    if session.with_hands and not photo:
        _rest_unobserved_arms(records, body, api.np, stride)
    if not all(api.np.isfinite(v).all() for v in shared.values()):
        raise ValueError(f"{folder.name}: invalid identity parameters")
    if folder.name == "photo-0":
        session.reference = shared
    elif not photo and any(
        not api.np.array_equal(shared[k], val) for k, val in session.reference.items()
    ):
        raise ValueError(f"{folder.name}: fitted identity changed")
    for key, record in records.items():
        if not all(
            api.np.isfinite(v).all()
            for v in (*flame[key].values(), *body[key].values())
        ):
            raise ValueError(f"{folder.name}: invalid parameters at {key}")
        record["smplx_coeffs"] = body[key]
        del record["left_mano_coeffs"]["betas"], record["right_mano_coeffs"]["betas"]

    api.write_dict_pkl(str(folder / "optim_tracking_ehm.pkl"), records)
    api.write_dict_pkl(str(folder / "id_share_params.pkl"), shared)
    if (
        session.quality
        and session.with_hands
        and not photo
        and folder.name != "holdout"
    ):
        scores = api.np.stack(
            [r["dwpose_rlt"]["scores"][-42:] for r in records.values()]
        )
        confidence = scores.reshape(len(records), 2, 21).mean(2).clip(0, 1)
        with (folder / "hands.json").open("x", encoding="utf-8") as file:
            json.dump(confidence.tolist(), file, allow_nan=False)
    video = {"frames_num": len(records), "frames_keys": list(records)}
    with (folder / "videos_info.json").open("x", encoding="utf-8") as file:
        json.dump({folder.name: video}, file)
    return len(records)


def track(
    capture_root: Path,
    capture: dict,
    output: Path,
    *,
    draft=False,
    quality=False,
    with_hands=None,
) -> dict:
    """Track an inspect_capture result. Only a complete run publishes index.json."""
    for folder in (capture_root.absolute(), output.absolute()):
        if folder.drive.startswith("\\\\"):
            raise ValueError("Expected local directories")
        for parent in (*reversed(folder.parents), folder):
            if not stat.S_ISDIR(_local_stat(parent).st_mode):
                raise ValueError("Expected a directory")
    if any(output.iterdir()) or output.resolve().is_relative_to(capture_root.resolve()):
        raise ValueError("Expected an empty output directory outside capture")
    clips, photos = capture["clips"], capture["photos"]
    roles = learning_roles(capture, with_hands=with_hands)
    if capture["version"] != 1 or not 4 <= len(photos) <= 6:
        raise ValueError("Expected capture v1 with 4–6 photos")
    hashes = [item["sha256"] for item in (*clips.values(), *photos)]
    if len(set(hashes)) != len(hashes):
        raise ValueError("Duplicate capture content")
    # Check all sources before initializing the GPU or creating intermediates.
    for info in (*clips.values(), *photos):
        if Path(info["file"]).name != info["file"]:
            raise ValueError("Expected a local filename")
        with _open_file(capture_root, info["file"]) as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != info["sha256"]:
                raise ValueError("Capture SHA-256 mismatch")
    session = TrackingSession(_runtime(), draft, quality, with_hands=roles == LEARNING)

    def run(name, info, photo=False):
        folder = output / name
        count = _track_one(session, capture_root / info["file"], info, folder, photo)
        return {"sourceSha256": info["sha256"], "dataPath": name, "frames": count}

    # Finish the primary reference last, before accessing any clip.
    photo_records = [
        run(f"photo-{i}", photos[i], True) for i in reversed(range(len(photos)))
    ]
    index = {
        "version": 1,
        "quality": quality,
        "clips": {slot: run(slot, clips[slot]) for slot in (*roles, "holdout")},
        "photos": photo_records[::-1],
    }
    with (output / "index.json").open("x", encoding="utf-8") as file:
        json.dump(index, file, indent=2)
    return index
