"""Train and check one Studio v2 component in an isolated offline GPU worker."""

import argparse
import gc
import io
import json
import secrets
import shutil
import time
from pathlib import Path
from tempfile import TemporaryDirectory

import cv2 as cv
import numpy as np
import torch
from safetensors import safe_open

import audio_check
import fit_hair
import fit_oral
import fit_tongue
import pose_check
from camera_rig import Landmarks
from improve_gate import compare
from learning_pack import _sha
from live_gnm import load_weights
from speech_motion import STEP, WINDOW, AudioModel, audio_frames, packet
from voice_gnm import Speaker

MODEL, OUT = Path("/model"), Path("/out")
CLIPS, TRACKS, CHECKPOINTS = Path("/clips"), Path("/learning"), Path("/checkpoints")
VOICE, CORPUS, BLIND = Path("/voice"), Path("/corpus"), Path("/blind")


def check_recordings(model, clips, speech, holdout):
    # Acoustic fitting uses measured lips without loading the complete vertex tracks.
    with safe_open(model / "turn.safetensors", framework="pt") as f:
        identity = bytes(f.get_tensor("identity").tolist())
    if len(identity) != 32:
        raise ValueError("Invalid GNM identity")
    for role, folder in (("speech", speech), ("holdout", holdout)):
        binding = {"source": _sha(clips / f"{role}.mp4"), "identity": identity.hex()}
        with safe_open(folder / "tracks_gnm.safetensors", framework="pt") as f:
            if f.metadata() != binding:
                raise ValueError(f"{role}: wrong recording or GNM identity")


def train(target, output, seed):
    if target == "oral":
        fit_oral.refit_surface(MODEL, CLIPS, TRACKS, CHECKPOINTS, output, seed)
    elif target == "turn_hair":
        fit_hair.refit(
            MODEL,
            CLIPS / "turns.mp4",
            TRACKS / "turns/tracks_gnm.safetensors",
            output,
        )
    else:
        check_recordings(MODEL, CLIPS, TRACKS / "speech", Path("/unseen"))
        detector = Landmarks(MODEL / "face_landmarker.task")
        try:
            pcm, opening, _ = audio_check.recording(
                detector, CLIPS / "speech.mp4", training=True
            )
        finally:
            detector.detector.close()
        count = fit_tongue.fit(
            MODEL,
            Path("/gnm/gnm_head.npz"),
            VOICE,
            CORPUS,
            output,
            seed=seed,
            blind=BLIND,
            capture=(pcm, opening),
        )
        torch.set_float32_matmul_precision("highest")
        return {"training_utterances": count, "capture_frames": len(opening)}
    return {}


def changed(target, old, new):
    # This loop may alter appearance and audio classification, never the calibrated rig.
    trainable = {
        "oral": ("surface.",),
        "turn_hair": ("detail",),
        "tongue": ("inp.", "out.", "temp."),
    }
    if old.keys() != new.keys():
        raise ValueError("Incompatible model structure")
    different = False
    for key, tensor in old.items():
        other = new[key]
        if tensor.shape != other.shape or tensor.dtype != other.dtype:
            raise ValueError(f"Incompatible tensor: {key}")
        if not torch.equal(tensor, other):
            if not key.startswith(trainable[target]):
                raise ValueError(f"Frozen tensor changed: {key}")
            different = True
    return different


def release():
    gc.collect()
    torch.cuda.empty_cache()


def measure(target, root):
    if target == "tongue":
        return audio_check.check(root, VOICE, CLIPS, CORPUS, BLIND)
    scores = {}
    for role in (
        ("turns",) if target == "turn_hair" else ("speech", "idle_expr", "holdout")
    ):
        print("Checking", role, "active" if root == MODEL else "trial")
        folder = Path("/unseen") if role == "holdout" else TRACKS / role
        scores[role] = pose_check.check(
            root,
            CLIPS / (role + ".mp4"),
            folder / "tracks_gnm.safetensors",
            CHECKPOINTS,
        )
        release()
    return scores


def render_time(root):
    """Warm audio inference + full RGB delivery to CPU. No display or pipes."""
    model = AudioModel(root, VOICE)
    speaker = Speaker(root, turning=True)
    speaker.yuv = False
    model(bytes(2 * WINDOW))
    speaker.warmup()
    _, pcm = packet((BLIND / "00.bin").read_bytes())
    frames = audio_frames(io.BytesIO(pcm * (1 + 217 * STEP * 2 // len(pcm))), model)
    ms = []
    for i in range(217):
        start = time.perf_counter()
        rgb = speaker.render(speaker.track((i, next(frames))))
        ms.append((time.perf_counter() - start) * 1000)
        if rgb.shape != (1280, 720, 3) or rgb.dtype != np.uint8:
            raise ValueError("Invalid live frame")
    return {
        "frames": len(ms),
        "mean_ms": float(np.mean(ms)),
        "p95_ms": float(np.percentile(ms, 95)),
    }


def run(target, root, seed):
    name = target + ".safetensors"
    source, trial = MODEL / name, root / name
    start = time.monotonic()
    report = {"target": target, "seed": seed, "original": _sha(source), "reasons": []}
    for path in MODEL.iterdir():
        if path.is_file() and path.name != name:
            (root / path.name).symlink_to(path)
    print("Training", target, "seed", seed)
    report.update(train(target, trial, seed))
    report["training_seconds"] = round(time.monotonic() - start, 2)
    report["candidate"] = _sha(trial)
    release()
    if not changed(target, load_weights(MODEL, target), load_weights(root, target)):
        report["reasons"].append("Identical weights")
    else:
        for key, model in (("active", MODEL), ("trial", root)):
            report[key] = measure(target, model)
            release()
        initial = None
        reference = Path("/initial.json")
        if reference.is_file():
            first = json.loads(reference.read_bytes())
            if first["target"] != target or first["eligible"] is not True:
                raise ValueError("Invalid first round")
            report["initial"] = first["original"]
            initial = first["active"]
        report["reasons"] = compare(target, report["active"], report["trial"], initial)
    if not report["reasons"]:
        timings = report["timing"] = {}
        for key, model in (("active", MODEL), ("trial", root)):
            timings[key] = render_time(model)
            release()
        if max(timings["trial"]["mean_ms"], timings["trial"]["p95_ms"]) > 1000 / 24:
            report["reasons"].append("Audio and rendering exceed 24 fps budget")
    report["eligible"] = not report["reasons"]
    report["total_seconds"] = round(time.monotonic() - start, 2)
    if report["eligible"]:
        with trial.open("rb") as src, (OUT / name).open("xb") as dst:
            shutil.copyfileobj(src, dst)
    with (OUT / "scores.json").open("x") as f:
        json.dump(report, f, allow_nan=False, indent=2)
    print(target, report["total_seconds"], "seconds", report["reasons"] or "eligible")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=("oral", "turn_hair", "tongue"))
    cv.setNumThreads(3)
    with TemporaryDirectory() as work:
        target = parser.parse_args().target
        # Use the same minibatch order on repeated acoustic comparisons.
        seed = 202612 if target == "tongue" else secrets.randbits(31)
        run(target, Path(work), seed)
