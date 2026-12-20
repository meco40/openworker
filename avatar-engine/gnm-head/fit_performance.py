"""Distil the first twelve seconds of the enrolment into a private motion bank."""

import argparse
import subprocess
from pathlib import Path

import cv2 as cv
import numpy as np
from safetensors import safe_open
from safetensors.numpy import save_file
from scipy.ndimage import gaussian_filter1d
from scipy.optimize import minimize

from audio2face import NETWORK, Audio2Face
from camera_rig import Landmarks
from learning_pack import _sha
from live_shell import project_points
from performance_gnm import COUNT, binding, rhythm
from rig_motion import _poses
from speech_motion import MANDIBLE, STEP
from turn_gnm import motion_track
from voice_gnm import Speaker


def bite_axis(rig, states):
    # Find the separating plane between the arches, in mm of jaw travel.
    mean = rig.jaw[:1440].mean(0) * 1000
    upper, lower = [np.unique(rig.tri[rig.labels == i]) for i in (3, 4)]
    sample = gaussian_filter1d(states, 0.52, axis=0)[::7]
    top, bottom = sample[:, upper] * 1000, sample[:, lower] * 1000

    def axis(q):
        n = np.array([q[0], 1.0, q[1]])
        return (n / np.dot(n, mean)).astype("f")

    def loss(q):
        n = axis(q)
        return float(np.mean((top @ n).max(1) - (bottom @ n).min(1)) + 0.12 * (n @ n))

    result = minimize(
        loss, [0.0, 0.34], method="Powell", bounds=[(-0.3, 0.3), (-0.4, 0.85)]
    )
    if (
        not result.success
        or (rig.jaw[lower - MANDIBLE.start] @ axis(result.x)).min() <= 0
    ):
        raise ValueError("Invalid jaw travel")
    return axis(result.x)


def decompose(poses, center):
    angles = np.rad2deg(
        np.stack([cv.Rodrigues(z[:, :3])[0].reshape(-1) for z in poses])
    )
    shift = (
        center @ poses[:, :, :3].transpose(0, 2, 1) + poses[:, :, 3] - center
    ) * 1000
    return np.concatenate([angles, shift], -1)


def eyelids(root, clip, rig, states, raw):
    detector = Landmarks(root / "face_landmarker.task")
    capture = cv.VideoCapture(str(clip))
    try:
        if abs(capture.get(cv.CAP_PROP_FPS) - 24) > 0.001:
            raise ValueError("Expected 24 Hz enrolment")
        points = []
        for _ in range(COUNT):
            ok, frame = capture.read()
            p = detector.detect(cv.cvtColor(frame, cv.COLOR_BGR2GRAY)) if ok else None
            if p is None:
                raise ValueError("Missing enrolment landmarks")
            points.append(p)
    finally:
        capture.release()
        detector.detector.close()
    idx = rig.alignment.indices
    front = (
        np.stack(points)
        + project_points(states[:, idx], rig.matrix)
        - project_points(raw[:, idx], rig.matrix)
    )
    delta = (
        front[:, [158, 159, 160, 385, 386, 387]]
        - front[:, [153, 145, 144, 380, 374, 373]]
    )
    return np.linalg.norm(delta, axis=-1).mean(-1)


def calibrate(root, track, clip):
    rig = Speaker(root)
    with safe_open(root / "turn.safetensors", framework="np") as f:
        seam = f.get_tensor("seam")
        identity = bytes(f.get_tensor("identity")).hex()
    raw, _ = motion_track(
        track, (rig.tri, rig.labels), rig.matrix, identity, seam, _sha(clip)
    )
    raw = raw[:COUNT]
    audio = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-i",
            str(clip),
            "-t",
            "12",
            "-ar",
            "24000",
            "-ac",
            "1",
            "-f",
            "s16le",
            "-",
        ]
    )
    if len(raw) != COUNT or len(audio) != 2 * STEP * COUNT or rig.jaw is None:
        raise ValueError("Incomplete enrolment")
    vertices = np.concatenate([rig.reference[None], raw])
    head, body = _poses(vertices, rig.head)[1:], _poses(vertices, rig.body)[1:]
    states = (raw[:, :17821] - head[:, None, :, 3]) @ head[:, :, :3]
    chest = rig.reference[rig.body].mean(0)
    bank = {
        "binding": binding(rig),
        "states": states,
        "normal": bite_axis(rig, states),
        "skull": decompose(head, rig.pivot),
        "thorax": decompose(body, chest),
        "lids": eyelids(root, clip, rig, states, raw),
        "rhythm": rhythm(audio),
    }
    if NETWORK.is_file():
        chunks = (audio[i : i + 2 * STEP] for i in range(0, len(audio), 2 * STEP))
        bank["audio2face"] = np.stack(list(Audio2Face().stream(chunks)))
    return bank


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("track", type=Path)
    parser.add_argument("clip", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    cv.setNumThreads(3)
    weights = calibrate(args.model, args.track, args.clip)
    if not all(np.isfinite(v).all() for v in weights.values()):
        raise ValueError("Nonfinite motion bank")
    if args.output.exists() or args.output.suffix != ".safetensors":
        parser.error("Use a new .safetensors path")
    save_file(weights, args.output)
