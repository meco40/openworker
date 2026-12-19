"""Offline RVM MobileNetV3 v1.0.0 alpha masks for training media only."""

import hashlib
import stat
import subprocess
from contextlib import contextmanager
from pathlib import Path

from capture import MAX_FRAMES, _local_stat, _open_file, learning_roles

_MODEL_SHA256 = "88d4531297118f595bf2fd60f6f566aec2e559393802d1f436c380f0cbbd2828"


def _runtime(weights):
    try:
        import torch  # noqa: F401 - Preload CUDA and cuDNN before ONNX Runtime.
    except ImportError:
        pass
    import numpy as np
    import onnxruntime as ort

    session = ort.InferenceSession(weights, providers=["CUDAExecutionProvider"])
    if "CUDAExecutionProvider" not in session.get_providers():
        raise RuntimeError("RVM requires the ONNX Runtime CUDA provider")
    session.disable_fallback()
    return np, session


@contextmanager
def _ffmpeg(args, stdin, stdout):
    with subprocess.Popen(
        ["ffmpeg", "-nostdin", "-v", "error", "-xerror", *args, "pipe:1"],
        stdin=stdin,
        stdout=stdout,
    ) as process:
        try:
            yield process
            if process.stdin:
                process.stdin.close()
            if process.wait(timeout=60):
                raise RuntimeError("FFmpeg failed to process mask")
        except BaseException:
            process.kill()
            raise


def _stream(np, session, source, target, info, photo):
    w, h = info["width"], info["height"]
    limit = 1 if photo else MAX_FRAMES
    formats = "jpeg_pipe,png_pipe,webp_pipe" if photo else "mov,matroska,webm"
    decode = [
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
        f"{w}x{h}",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
    ]
    encode = [
        "-f",
        "rawvideo",
        "-pixel_format",
        "gray",
        "-video_size",
        f"{w}x{h}",
        "-framerate",
        "1" if photo else str(info["fps"]),
        "-i",
        "pipe:0",
        "-pix_fmt",
        "gray",
        "-c:v",
        "png" if photo else "ffv1",
        "-f",
        "image2pipe" if photo else "matroska",
    ]
    feed = {f"r{i}i": np.zeros((1, 1, 1, 1), np.float32) for i in range(1, 5)}
    feed["downsample_ratio"] = np.array([min(1.0, 512 / max(w, h))], np.float32)
    size = 3 * w * h
    count = 0
    with (
        _ffmpeg(decode, source, subprocess.PIPE) as reader,
        _ffmpeg(encode, subprocess.PIPE, target) as writer,
    ):
        while frame := reader.stdout.read(size):
            if len(frame) != size or count == limit:
                raise ValueError("Incomplete frame or frame limit exceeded")
            rgb = np.frombuffer(frame, np.uint8).reshape(h, w, 3)
            feed["src"] = np.ascontiguousarray(rgb.transpose(2, 0, 1)[None], np.float32)
            feed["src"] /= 255
            alpha, *state = session.run(["pha", "r1o", "r2o", "r3o", "r4o"], feed)
            if alpha.shape != (1, 1, h, w) or not np.isfinite(alpha).all():
                raise ValueError("Invalid RVM alpha")
            for i, value in enumerate(state, 1):
                feed[f"r{i}i"] = value
            writer.stdin.write(
                np.rint(alpha.clip(0, 1) * 255).astype(np.uint8).tobytes()
            )
            count += 1
        if not count:
            raise ValueError("No decoded frames")
    return count


def matte(
    root: Path, capture: dict, model: Path, output: Path, *, with_hands=None
) -> dict:
    """Return a capture-shaped mask index. The caller owns manifest persistence."""
    roles = learning_roles(capture, with_hands=with_hands)
    for folder in (root.absolute(), model.absolute().parent, output.absolute()):
        if folder.drive.startswith("\\\\"):
            raise ValueError("Expected local directories")
        for path in (*reversed(folder.parents), folder):
            if not stat.S_ISDIR(_local_stat(path).st_mode):
                raise ValueError("Expected a directory")
    if any(output.iterdir()):
        raise ValueError("Expected an empty output directory")
    with _open_file(model.parent, model.name) as file:
        weights = file.read()
    if hashlib.sha256(weights).hexdigest() != _MODEL_SHA256:
        raise ValueError("RVM model SHA-256 mismatch")
    np, session = _runtime(weights)

    def mask(info, name):
        with _open_file(root, info["file"]) as source:
            digest = hashlib.file_digest(source, "sha256").hexdigest()
            if digest != info["sha256"]:
                raise ValueError("Capture SHA-256 mismatch")
            source.seek(0)
            with (output / name).open("xb+") as target:
                frames = _stream(
                    np, session, source, target, info, name.endswith(".png")
                )
                if not target.seek(0, 2):
                    raise ValueError("Empty mask")
                target.seek(0)
                mask_digest = hashlib.file_digest(target, "sha256").hexdigest()
        return {
            "file": name,
            "sourceSha256": digest,
            "maskSha256": mask_digest,
            "frames": frames,
        }

    return {
        "version": 1,
        "modelSha256": _MODEL_SHA256,
        "clips": {slot: mask(capture["clips"][slot], f"{slot}.mkv") for slot in roles},
        "photos": [
            mask(photo, f"photo-{i}.png") for i, photo in enumerate(capture["photos"])
        ],
    }
