"""GUAVA export inside the offline worker. Only use fresh, private EHM outputs.

TrackedData_infer deserializes the tracker's own two pickles. Never point it
at an upload, a previous run or an externally supplied tracking directory.
"""

import math
import re
import shutil
import socket
from contextlib import contextmanager
from pathlib import Path

from capture import CHEST_UP, LEARNING, MAX_FRAMES, learning_roles
from worker import CAPTURE, capture_digest, digest, read_object, write_json

_POSE_SIZES = (3, 63, 45, 45, 50, 3, 6, 2)


def _indices(info, slot, count, record, sha):
    if info.keys() != {slot}:
        raise ValueError(f"{slot}: expected one matching tracker sequence")
    video = info[slot]
    keys = video["frames_keys"]
    if (
        not isinstance(keys, list)
        or type(video["frames_num"]) is not int
        or video["frames_num"] != len(keys)
        or not 1 <= len(keys) <= count <= MAX_FRAMES
    ):
        raise ValueError(f"{slot}: invalid frame count")
    indices = []
    for key in keys:
        if not isinstance(key, str) or not re.fullmatch(r"frame_[0-9]{6}", key):
            raise ValueError(f"{slot}: invalid frame key")
        index = int(key[6:])
        if index >= count or (indices and index <= indices[-1]):
            raise ValueError(f"{slot}: invalid frame order or index")
        indices.append(index)
    # Upstream execute() compacts after skips. Only track_inputs writes decoder indices.
    if record is not None and (
        record["dataPath"] != slot
        or record["sourceSha256"] != sha
        or record["frames"] != len(indices)
    ):
        raise ValueError(f"{slot}: tracker source mismatch")
    if len(keys) != count and (record is None or slot not in (*LEARNING, *CHEST_UP)):
        raise ValueError(f"{slot}: incomplete or ambiguous sequence")
    return indices


def _intrinsics(affine, size, invtanfov):
    """Undo the axis-aligned body HD crop, in original image pixels."""
    (sx, xy, tx), (yx, sy, ty), bottom = affine
    if (
        bottom != [0, 0, 1]
        or xy
        or yx
        or min(sx, sy, size, invtanfov) <= 0
        or not all(map(math.isfinite, (sx, sy, tx, ty, size, invtanfov)))
    ):
        raise ValueError("Invalid or rotated body crop")
    half = size / 2
    f = half * invtanfov
    return [[sx * f, 0, sx * half + tx], [0, sy * f, sy * half + ty], [0, 0, 1]]


def _yaw(camera, root, body):
    # Rotate SMPL-X +Z from head to pelvis, then into OpenCV (frontal faces -Z).
    x, y, z = 0, 0, 1
    for vector in (body[14], body[11], body[8], body[5], body[2], root):
        angle = math.hypot(*vector)
        if not angle:
            continue
        a, b, c = (v / angle for v in vector)
        cos, sin = math.cos(angle), math.sin(angle)
        dot = (a * x + b * y + c * z) * (1 - cos)
        x, y, z = (
            x * cos + (b * z - c * y) * sin + a * dot,
            y * cos + (c * x - a * z) * sin + b * dot,
            z * cos + (a * y - b * x) * sin + c * dot,
        )
    dx, dz = (
        sum(a * b for a, b in zip(row[:3], (x, y, z), strict=True))
        for row in (camera[0], camera[2])
    )
    if not math.hypot(dx, dz) > 1e-6:
        raise ValueError("Undefined head yaw")
    return math.degrees(math.atan2(-dx, -dz))


def _crossact(target, source):
    body, face = target["smplx_coeffs"].copy(), target["flame_coeffs"].copy()
    for key in ("shape", "joints_offset", "head_scale", "hand_scale"):
        body[key] = source["smplx_coeffs"][key]
    face["shape_params"] = source["flame_coeffs"]["shape_params"]
    return body, face


def _source_yaw(item):
    body = item["smplx_coeffs"]
    return _yaw(
        item["w2c_cam"][0].tolist(),
        body["global_pose"].reshape(3).tolist(),
        body["body_pose"].reshape(21, 3).tolist(),
    )


def _motion(parts, camera):
    # Fixed order and pointwise normalization. No statistics from other frames.
    if tuple(map(len, parts)) != _POSE_SIZES:
        raise ValueError("Unexpected EHM pose dimensions")
    pose = [v for part in parts for v in part]
    if not all(map(math.isfinite, pose)):
        raise ValueError("Non-finite pose")
    body = [parts[1][i : i + 3] for i in range(0, 63, 3)]
    return [math.tanh(v) for v in pose], _yaw(camera, parts[0], body)


@contextmanager
def _dataset(cfg, path, slot, count, record, sha):
    from dataset import TrackedData_infer

    info = read_object(path / "videos_info.json")
    indices = _indices(info, slot, count, record, sha)
    cfg.DATASET.data_path = str(path)
    data = TrackedData_infer(cfg, split="test", device="cuda:0", test_full=True)
    try:
        if (
            data.videos_info != info
            or list(data.traked_data) != info[slot]["frames_keys"]
        ):
            raise ValueError(f"{slot}: inconsistent EHM records")
        yield data, indices
    finally:
        if hasattr(data, "_lmdb_engine"):
            data._lmdb_engine.close()


def _track(cfg, rig, source, data, slot, indices):
    import torch
    from guava_bridge import camera_transforms

    matrices, cameras, poses, yaws = [], [], [], []
    for key in data.videos_info[slot]["frames_keys"]:
        target = data._load_target_info(slot, key)
        body, face = _crossact(target, source)
        camera = target["w2c_cam"][0]
        parts = (
            body["global_pose"],
            body["body_pose"],
            body["left_hand_pose"],
            body["right_hand_pose"],
            face["expression_params"],
            face["jaw_params"],
            face["eye_pose_params"],
            face["eyelid_params"],
        )
        pose, yaw = _motion([p.flatten().tolist() for p in parts], camera.tolist())
        poses.append(pose)
        yaws.append(yaw)
        cameras.append(
            _intrinsics(
                target["body_crop"]["M_c2o-hd"][0].tolist(),
                cfg.DATASET.origin_image_size,
                cfg.MODEL.invtanfov,
            )
        )
        matrices.append(camera_transforms(rig, body, face, camera).cpu())
    return {
        "frameIndex": torch.tensor(indices, dtype=torch.int64),
        "transforms": torch.stack(matrices),
        "intrinsics": torch.tensor(cameras, dtype=torch.float32),
        "pose": torch.tensor(poses, dtype=torch.float32),
        "yawDeg": torch.tensor(yaws, dtype=torch.float32),
    }


def _save(path, tensors):
    import torch
    from safetensors.torch import save_file

    if any(not torch.isfinite(t).all() for t in tensors.values()):
        raise ValueError(f"{path.name}: non-finite tensor")
    save_file({k: t.cpu().contiguous() for k, t in tensors.items()}, str(path))
    return digest(path)


def _save_clip(path, output, track, source_sha, *, roles, quality):
    slot = path.name
    sha = _save(output / f"{slot}.safetensors", track)
    receipt = {"sourceSha256": source_sha, "sha256": sha}
    if quality and roles == LEARNING and slot in roles:
        hands = read_object_hand_scores(path / "hands.json", len(track["frameIndex"]))
        receipt["handsSha256"] = _save(
            output / f"{slot}-hands.safetensors", {"confidence": hands}
        )
    # The private image database is closed and no longer needed, even for speech.
    shutil.rmtree(path / "img_lmdb")
    return receipt


def export_rig(
    paths: dict[str, Path],
    capture: dict,
    key: str,
    models: dict,
    output: Path,
    *,
    draft=False,
    probe=False,
    with_hands=None,
):
    """Create training.py inputs, publishing tracks.json only after all clips."""
    roles = learning_roles(capture, with_hands=with_hands)
    slots = (*roles, "holdout")
    expected = {*slots, *(f"photo-{i}" for i in range(len(capture["photos"])))}
    if (
        key != capture_digest(capture)
        or paths.keys() != expected
        or any(
            path.name != slot or path.parent != paths["photo-0"].parent
            for slot, path in paths.items()
        )
    ):
        raise ValueError("Capture or tracker paths do not match")
    if Path.cwd() != Path("/opt/guava") or {
        name for _, name in socket.if_nameindex()
    } != {"lo"}:
        raise RuntimeError("GUAVA requires /opt/guava and an isolated network")
    if output.exists() and any(output.iterdir()):
        raise FileExistsError("Rig output must be empty")

    import torch
    from guava_bridge import align_teeth, detail_buffers, infer_prior
    from models.UbodyAvatar import Ubody_Gaussian, Ubody_Gaussian_inferer
    from omegaconf import OmegaConf
    from training import _frame_count, validate_track
    from utils.general_utils import ConfigDict, add_extra_cfgs

    hub = Path(torch.hub.get_dir())
    if not (
        (hub / "facebookresearch_dinov2_main/hubconf.py").is_file()
        and (hub / "checkpoints/dinov2_vitb14_pretrain.pth").is_file()
    ):
        raise FileNotFoundError("Missing offline DINOv2 cache")
    cfg = add_extra_cfgs(ConfigDict(model_config_path="assets/GUAVA/config.yaml"))
    OmegaConf.set_readonly(cfg.DATASET, False)
    model = Ubody_Gaussian_inferer(cfg.MODEL).to("cuda:0").eval()
    state = torch.load(
        "assets/GUAVA/checkpoints/best_160000.pt",
        map_location="cpu",
        weights_only=True,
        mmap=True,
    )
    missing, _ = model.load_state_dict(state["model"], strict=False)
    if missing:
        raise ValueError("Incomplete GUAVA checkpoint")
    align_teeth(model)
    decoder = {
        k.removeprefix("nerual_refiner."): v
        for k, v in state["render_model"].items()
        if k.startswith("nerual_refiner.")
    }
    if not decoder or len(decoder) != len(state["render_model"]):
        raise ValueError("Unexpected GUAVA decoder")
    del state

    output.mkdir(exist_ok=True)
    index_path = paths["photo-0"].parent / "index.json"
    index = read_object(index_path) if index_path.exists() else None
    if index is not None and index["version"] != 1:
        raise ValueError("Unknown tracker index version")
    with torch.no_grad():
        with _dataset(
            cfg,
            paths["photo-0"],
            "photo-0",
            1,
            index["photos"][0] if index else None,
            capture["photos"][0]["sha256"],
        ) as (data, _):
            source = data._load_source_info("photo-0")
            if probe:
                rig, prior = infer_prior(model, Ubody_Gaussian, cfg.MODEL, source)
                track = _track(cfg, rig, source, data, "photo-0", [0])
                _save(output / "photo-0.safetensors", track)
                _save(output / "prior.safetensors", prior)
                _save(output / "detail.safetensors", detail_buffers(rig))
                _save(output / "decoder.safetensors", decoder)
                print(
                    f"Reference: {len(prior['means'])} Gaussians, pose {track['pose'].shape[1]}, yaw {float(track['yawDeg'][0]):.1f}"
                )
                return
        reference = {"slot": "photo-0", "index": 0}
        if draft and abs(_source_yaw(source)) > 20:
            # A profile photo still contributes to the frozen identity. Take
            # appearance from speech only if it actually offers a frontal view.
            speech = capture["clips"]["speech"]
            count = _frame_count(CAPTURE / speech["file"])
            with _dataset(
                cfg,
                paths["speech"],
                "speech",
                count,
                index["clips"]["speech"] if index else None,
                speech["sha256"],
            ) as (data, indices):
                front = data._load_source_info("speech")
                if abs(_source_yaw(front)) <= 20:
                    front["smplx_coeffs"], front["flame_coeffs"] = _crossact(
                        front, source
                    )
                    source = front
                    reference = {"slot": "speech", "index": indices[0]}
        torch.manual_seed(7)
        rig, prior = infer_prior(model, Ubody_Gaussian, cfg.MODEL, source)
        print(f"Reference: {reference}, yaw {_source_yaw(source):.1f}", flush=True)
        feature_hash = _save(output / "detail.safetensors", detail_buffers(rig))
        decoder_hash = _save(output / "decoder.safetensors", decoder)
        prior_hash = _save(output / "prior.safetensors", prior)
        anchors = int(prior["anchors"].max()) + 1
        del model, prior
        quality = bool(index and index.get("quality"))
        photos = []
        if quality:
            for i, photo in enumerate(capture["photos"]):
                slot = f"photo-{i}"
                with _dataset(
                    cfg, paths[slot], slot, 1, index["photos"][i], photo["sha256"]
                ) as (data, indices):
                    pose = _track(cfg, rig, source, data, slot, indices)
                sha = _save(output / f"{slot}.safetensors", pose)
                photos.append({"sourceSha256": photo["sha256"], "sha256": sha})
        clips, pose_dim = {}, sum(_POSE_SIZES)
        for slot in slots:
            clip = capture["clips"][slot]
            count = _frame_count(CAPTURE / clip["file"])
            record = index["clips"][slot] if index else None
            with _dataset(cfg, paths[slot], slot, count, record, clip["sha256"]) as (
                data,
                indices,
            ):
                track = _track(cfg, rig, source, data, slot, indices)
            validate_track(track, count, anchors, pose_dim, holdout=slot == "holdout")
            clips[slot] = _save_clip(
                paths[slot],
                output,
                track,
                clip["sha256"],
                roles=roles,
                quality=quality,
            )
            del track
    write_json(
        output / "tracks.json",
        {
            "version": 1,
            "synthetic": False,
            "draft": draft,
            "captureSha256": key,
            "models": models,
            "poseDim": pose_dim,
            "priorSha256": prior_hash,
            "detailSha256": feature_hash,
            "decoderSha256": decoder_hash,
            "appearanceSource": reference,
            **({"photos": photos, "quality": True} if quality else {}),
            "clips": clips,
        },
    )


def read_object_hand_scores(path, count):
    import json

    import torch

    confidence = torch.tensor(json.loads(path.read_text("utf-8")), dtype=torch.float32)
    if (
        confidence.shape != (count, 2)
        or not ((confidence >= 0) & (confidence <= 1)).all()
    ):
        raise ValueError("Invalid left/right hand confidence")
    return confidence
