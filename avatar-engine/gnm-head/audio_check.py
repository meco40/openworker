"""Evaluate acoustic articulation on held-out SAPI marks and human recordings."""

import io
import json
import subprocess
from pathlib import Path

import cv2 as cv
import numpy as np
import torch

from actor_gnm import aperture
from camera_rig import Landmarks
from live_shell import tensor
from measure_live import FRAMES, evaluation_frame
from speech_motion import (
    MANDIBLE,
    TONGUE,
    AudioModel,
    audio_frames,
    marked_frames,
    packet,
    pcm_frames,
)
from voice_gnm import LIP_GAP, Speaker


def predict(model, pcm):
    stream = list(audio_frames(io.BytesIO(pcm), model))
    if b"".join(chunk for _, chunk in stream) != pcm:
        raise ValueError("Dropped audio samples")
    return np.stack([cue for cue, _ in stream])


def gap_scores(predicted, reference):
    error = np.abs(predicted - reference)
    return {
        "frames": len(error),
        "gap_px": float(error.mean()),
        "gap_p95_px": float(np.percentile(error, 95)),
    }


def rig_error(cue_delta, basis):
    """Mean per-frame RMS displacement in mm, relative to marked speech."""
    modes = basis.reshape(len(basis), -1)
    gram = modes @ modes.T / basis.shape[1]
    squared = ((cue_delta @ gram) * cue_delta).sum(1)
    return float(np.sqrt(squared.clip(min=0)).mean() * 1000)


def speech_scores(actual, expected, shape):
    contact = expected[:, [9, 11, 12, 13]].sum(1) >= 0.5
    closed = expected[:, 10] > 0.86
    gap = actual @ LIP_GAP
    return {
        **gap_scores(gap, expected @ LIP_GAP),
        "contacts": int(contact.sum()),
        "contact_error": float(
            np.mean(actual[contact].argmax(1) != expected[contact].argmax(1))
        ),
        "closures": int(closed.sum()),
        "missed_closures": int(np.sum(closed & (gap > 2.5))),
        "tongue_mm": rig_error(actual - expected, shape[:, TONGUE]),
        "mandible_mm": rig_error(actual - expected, shape[:, MANDIBLE]),
    }


def recording(detector, clip, *, training=False):
    role = clip.stem
    if role not in ("speech", "holdout") or (training and role != "speech"):
        raise ValueError("Invalid speech recording for this split")
    indices = [i for i in range(FRAMES[role]) if evaluation_frame(role, i) != training]
    frames = indices[-1] + 1
    limit = ["-t", str(frames / 24)] if training else []
    pcm = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(clip),
            *limit,
            "-ac",
            "1",
            "-ar",
            "24000",
            "-f",
            "s16le",
            "-",
        ]
    )
    cap = cv.VideoCapture(str(clip))
    expected = np.full(frames, np.nan, dtype="f")
    try:
        if not cap.isOpened() or abs(cap.get(cv.CAP_PROP_FPS) - 24) > 0.001:
            raise ValueError("Expected 24 fps video")
        for i in range(frames):
            if not cap.grab():
                raise ValueError("Truncated speech recording")
            if i < indices[0]:
                continue
            ok, frame = cap.retrieve()
            if not ok or frame.shape != (1280, 720, 3):
                raise ValueError("Incomplete audio reference")
            points = detector.detect(cv.cvtColor(frame, cv.COLOR_BGR2GRAY))
            if points is not None:
                expected[i] = aperture(points).mean()
    finally:
        cap.release()
    return pcm, expected, np.asarray(indices)


def human_scores(model, detector, clip):
    # The calibrated cue gap is a proxy for the opening, not a tongue observation.
    pcm, expected, indices = recording(detector, clip)
    gaps = predict(model, pcm) @ LIP_GAP
    if abs(len(gaps) - len(expected)) > 1:
        raise ValueError("Mismatched audio or video duration")
    valid = np.isfinite(expected[indices]) & (indices < len(gaps))
    keep = indices[valid]
    return {
        **gap_scores(gaps[keep], expected[keep]),
        "missing_indices": indices[~valid].tolist(),
    }


def check(root, voice, clips, corpus, blind):
    shape = Speaker(root).shape.reshape(-1, 17821, 3)
    model = AudioModel(root, voice)
    report = {}
    for name, ext in (("Sarah", "bin"), ("Hedda", "ref")):
        actual, expected = [], []
        for source, indices in ((corpus, range(38, 44)), (blind, range(16))):
            for i in indices:
                data = (source / f"{i:02d}.{ext}").read_bytes()
                _, pcm = packet(data)
                actual.append(predict(model, pcm))
                expected.append(np.stack([v for v, _ in marked_frames(data)]))
        report[name] = {
            "utterances": len(actual),
            **speech_scores(np.vstack(actual), np.vstack(expected), shape),
        }
    detector = Landmarks(root / "face_landmarker.task")
    try:
        for role in ("speech", "holdout"):
            report[role] = human_scores(model, detector, clips / (role + ".mp4"))
    finally:
        detector.detector.close()
    return report


def paired_scores(expected, previous, current, indices):
    """Compare only the same frames, without shifting or matching the audio after rendering."""
    valid = np.isfinite(np.stack([expected, previous, current])[:, indices]).all(0)
    keep = indices[valid]
    if len(keep) < 2 or np.std(expected[keep]) < 1e-6:
        raise ValueError("Insufficient reference motion")
    reference = expected[keep]
    report = {"missing_indices": indices[~valid].tolist()}
    for key, gap in (("studio", previous), ("audio2face", current)):
        observed = gap[keep]
        report[key] = {
            **gap_scores(observed, reference),
            "correlation": float(np.corrcoef(observed, reference)[0, 1])
            if np.std(observed) > 1e-6
            else 0.0,
            "missed_closures": int(((reference < 2.5) & (observed > 3)).sum()),
            "false_closures": int(((reference > 7) & (observed < 2.5)).sum()),
        }
    return report


def compare_motion(root, voice, clips):
    speaker = Speaker(root, performance=True)
    speaker.yuv = False
    motion = speaker.performance
    driver = motion.driver
    if driver is None:
        raise ValueError("Missing Audio2Face network or calibration")
    speaker.warmup()
    model = AudioModel(root, voice)
    detector = Landmarks(root / "face_landmarker.task")
    report = {}
    try:
        for role in ("speech", "holdout"):
            pcm, expected, indices = recording(detector, clips / (role + ".mp4"))
            gaps, poses = [], []
            for engine in (None, driver):
                motion.driver = engine
                motion.previous = None
                speaker.last = tensor(np.eye(3, 4))
                if speaker.hair is not None:
                    speaker.hair.state = None
                audio = io.BytesIO(pcm)
                source = (
                    audio_frames(audio, model) if engine is None else pcm_frames(audio)
                )
                gap = np.full_like(expected, np.nan)
                samples = 0
                i = -1
                for i, item in enumerate(motion.plan(source, False)):
                    (_, head, body), chunk = item
                    samples += len(chunk)
                    if engine is None:
                        poses.append(np.stack([head, body]))
                    elif i >= len(poses) or not np.allclose(
                        poses[i], [head, body], rtol=0, atol=1e-6
                    ):
                        raise ValueError("Different Studio head or torso motion")
                    rgb = speaker.render(speaker.track((i, item)))
                    if indices[0] <= i < len(expected):
                        points = detector.detect(cv.cvtColor(rgb, cv.COLOR_RGB2GRAY))
                        if points is not None:
                            gap[i] = aperture(points).mean()
                if (
                    samples != len(pcm)
                    or len(poses) != i + 1
                    or abs(i + 1 - len(expected)) > 1
                ):
                    raise ValueError("Mismatched audio or video duration")
                gaps.append(gap)
            report[role] = paired_scores(expected, *gaps, indices)
    finally:
        detector.detector.close()
    return report


if __name__ == "__main__":
    cv.setNumThreads(3)
    with torch.inference_mode():
        report = compare_motion(Path("/model"), Path("/voice"), Path("/clips"))
    print(json.dumps(report, allow_nan=False, indent=2))
