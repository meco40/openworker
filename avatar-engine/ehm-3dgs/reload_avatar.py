"""CPU replay of sealed local EHM training packages. Integrity is not approval."""

import hashlib
import os
from pathlib import Path

import torch
from avatar_package import _directory, _matches, _object, validate_package
from capture import _open_file
from gaussian_model import PersonalAvatar
from prepare_models import MODELS
from safetensors.torch import load
from training import _PRIOR


def _payload(directory, files, name, limit):
    # Deserialize the exact bytes checked here, even if a file changed after validation.
    with _open_file(directory, name) as stream:
        size = os.fstat(stream.fileno()).st_size
        if size > limit:
            raise ValueError(f"Oversized {name}")
        data = stream.read(size)
    if hashlib.sha256(data).hexdigest() != files[name]:
        raise ValueError(f"Changed {name}")
    return data


def _weights(data):
    # Bound even empty tensors with huge dimensions before conversion to PyTorch.
    header = _object(data[8 : 8 + int.from_bytes(data[:8], "little")])
    for name, spec in header.items():
        if name == "__metadata__":
            continue
        dtype = "I64" if name in {"anchors", "uvTriangles"} else "F32"
        shape = spec["shape"]
        if (
            spec["dtype"] != dtype
            or not 1 <= len(shape) <= 5
            or any(axis > 3_000_000 for axis in shape)
            or (
                0 in shape
                and not (name in {"uvTriangles", "uvBary"} and shape == [0, 3])
            )
            or (name == "means" and (shape[1:] != [3] or shape[0] > 1_000_000))
        ):
            raise ValueError(f"Invalid tensor type or dimensions: {name}")
    state = load(data)
    for name, tensor in state.items():
        if not torch.isfinite(tensor).all():
            raise ValueError(f"Non-finite tensor: {name}")
    return state


def load_avatar(root: Path, persona: str) -> PersonalAvatar:
    """Restore a frozen PersonalAvatar from training.py, without importing package code."""
    manifest = validate_package(root, persona)
    if (
        manifest["rig"] != "ehm"
        or manifest["generatorVersion"] != "1.0.0"
        or manifest["models"] != MODELS
    ):
        raise ValueError("Unsupported EHM training package")

    files = manifest["files"]
    with _directory(root, sealed=True) as directory, torch.device("cpu"):
        config = _object(_payload(directory, files, "calibration.json", 65536))
        dim = config.get("poseDim")
        steps = config.get("steps")
        if (
            type(config.get("version")) is not int
            or config["version"] != 1
            or type(dim) is not int
            or not 1 <= dim <= 1024
            or type(steps) is not int
            or not 4 <= steps <= 100000
            or config.get("units") != "m"
            or config.get("camera") != "opencv"
            or not _matches("sha256", config.get("tracksSha256"))
            or (
                "rawRgbSha256" in config
                and not _matches("sha256", config["rawRgbSha256"])
            )
        ):
            raise ValueError("Invalid EHM calibration")

        # Bound buffers before deserializing. The neural variant adds 29 features,
        # three surface weights and an expression basis per Gaussian.
        fast_anatomy = config.get("renderer") == "guava-32-anatomy-student-v2"
        student = fast_anatomy or config.get("renderer") == "guava-32-student-v1"
        anatomy = fast_anatomy or config.get("renderer") == "guava-32-anatomy-v2"
        premium = student or anatomy or config.get("renderer") == "guava-32-detail-v4"
        if premium and type(config.get("withHands")) is not bool:
            raise ValueError("Missing or invalid withHands")
        quality = premium or config.get("renderer") == "guava-32-detail-v3"
        separate = quality or config.get("renderer") == "guava-32-detail-v2"
        personal = separate or config.get("renderer") == "guava-32-detail-v1"
        neural = personal or config.get("renderer") == "guava-32-v1"
        if "renderer" in config and not neural:
            raise ValueError("Unsupported renderer")
        limit = (400 if neural else 208) << 20
        state = _weights(_payload(directory, files, "gaussians.safetensors", limit))
        if (
            not _PRIOR <= state.keys()
            or ("features" in state) != neural
            or ("regions" in state) != neural
            or any(key.startswith("refiner.") for key in state)
            or (state["anchors"] >= 20000).any()
        ):
            raise ValueError("Invalid Gaussian state")
        avatar = PersonalAvatar(state, dim)
        if quality:
            avatar.enable_quality(
                premium=premium, with_hands=config.get("withHands", True)
            )
        if student:
            from student import StudentRefiner

            if config["withHands"]:
                raise ValueError("Unexpected student hands")
            avatar.refiner = StudentRefiner()
        elif personal:
            from personal_detail import PersonalDetail

            avatar.refiner.personal = PersonalDetail(
                separate_hands=separate and config.get("withHands", True)
                if premium
                else separate,
                quality=quality,
                premium=premium,
            )
        if anatomy:
            from anatomy import AnatomyDetail

            if config["withHands"] or dim != 217 or avatar.vertex_count != 10595:
                raise ValueError("Invalid anatomy rig")
            fuse_lips = config.get("fuseLips", False)
            if type(fuse_lips) is not bool or (
                fuse_lips and "faceMotionSha256" not in config
            ):
                raise ValueError("Invalid oral motion mode")
            avatar.refiner.anatomy = AnatomyDetail(fuse_lips=fuse_lips)
        refiner = _weights(
            _payload(
                directory, files, "refiner.safetensors", (160 if neural else 2) << 20
            )
        )
        state.update({f"refiner.{key}": value for key, value in refiner.items()})
        expected = avatar.state_dict()
        if state.keys() != expected.keys() or any(
            value.shape != expected[key].shape or value.dtype != expected[key].dtype
            for key, value in state.items()
        ):
            raise ValueError("Incompatible avatar weights")
        avatar.load_state_dict(state, strict=True)
        if anatomy:
            p = avatar.refiner.anatomy.projection
            if (
                p.indices.min() < 0
                or p.indices.max() >= avatar.vertex_count - 120
                or not torch.equal(p.indices, p.indices.round())
                or not torch.allclose(p.bary.sum(1), torch.ones(len(p.bary)), atol=1e-5)
                or not torch.equal(avatar.anchors[:10595], torch.arange(10595))
            ):
                raise ValueError("Invalid anatomy projection")
        return avatar.requires_grad_(False).eval()
