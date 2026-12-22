"""Donor motion signals for the speech-motion trainer.

The donor is a different person from the avatar, so only motion and timing leave
this script: landmarks, blendshapes, head pose, mouth and brow geometry, quality
masks, speech segments and audio. Frames stay in memory. The one image written is
the QA sheet, with a few face crops for checking the landmarks.

usage: donor_motion.py VIDEO face_landmarker.task OUTDIR [--from-raw]
"""

import argparse
import json
import subprocess
import sys
from hashlib import sha256
from math import ceil
from pathlib import Path

import cv2 as cv
import numpy as np
from safetensors.numpy import load_file, save_file
from scipy.ndimage import gaussian_filter1d, median_filter
from scipy.signal import find_peaks

FPS = 25
HOP_S = 0.01  # VAD grid in seconds
YAW_MAX = 35.0
CHIN_MIN = 0.6  # chin-band brightness over cheek skin; a dark microphone lowers it
BELOW_MIN = 0.5  # the same ratio for the patch under the chin
CARD_MAX = 0.1  # share of the face core under flat blocks that spill past the face
TRAIN_FRAC = 0.8
GAP_S = 5.0
MODEL_SHA = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"
REASONS = ("usable", "no_face", "multi_face", "yaw", "mic", "card")
FEATURES = ("aperture", "width", "protrusion", "brow_r", "brow_l", "ear_r", "ear_l")
BLEND_NAMES = (
    "browDownLeft", "browDownRight", "browInnerUp", "browOuterUpLeft", "browOuterUpRight",
    "cheekPuff", "cheekSquintLeft", "cheekSquintRight", "eyeBlinkLeft", "eyeBlinkRight",
    "eyeLookDownLeft", "eyeLookDownRight", "eyeLookInLeft", "eyeLookInRight",
    "eyeLookOutLeft", "eyeLookOutRight", "eyeLookUpLeft", "eyeLookUpRight",
    "eyeSquintLeft", "eyeSquintRight", "eyeWideLeft", "eyeWideRight", "jawForward",
    "jawLeft", "jawOpen", "jawRight", "mouthClose", "mouthDimpleLeft", "mouthDimpleRight",
    "mouthFrownLeft", "mouthFrownRight", "mouthFunnel", "mouthLeft", "mouthLowerDownLeft",
    "mouthLowerDownRight", "mouthPressLeft", "mouthPressRight", "mouthPucker", "mouthRight",
    "mouthRollLower", "mouthRollUpper", "mouthShrugLower", "mouthShrugUpper",
    "mouthSmileLeft", "mouthSmileRight", "mouthStretchLeft", "mouthStretchRight",
    "mouthUpperUpLeft", "mouthUpperUpRight", "noseSneerLeft", "noseSneerRight",
    # The MediaPipe model has no tongueOut; its 52nd category is the neutral class.
    "_neutral",
)
BLINK = [BLEND_NAMES.index(k) for k in ("eyeBlinkLeft", "eyeBlinkRight")]
BROW = [BLEND_NAMES.index(k) for k in ("browInnerUp", "browOuterUpLeft", "browOuterUpRight")]
HIGHLIGHT = (0, 17, 13, 14, 61, 291, 70, 63, 105, 66, 107, 300, 293, 334, 296, 336, 159, 386)


def head_angles(matrix):
    """Yaw, pitch and roll in degrees from MediaPipe's 4x4 facial transformation matrix."""
    r = np.asarray(matrix, float)[:3, :3]
    r = r / np.linalg.norm(r, axis=0)  # drop the face scale, keep the rotation
    yaw = np.degrees(np.arcsin(np.clip(-r[2, 0], -1, 1)))
    pitch = np.degrees(np.arctan2(r[2, 1], r[2, 2]))
    roll = np.degrees(np.arctan2(r[1, 0], r[0, 0]))
    return yaw, pitch, roll


def mouth_features(lm, w, h):
    """Inner-lip aperture, mouth width, lip protrusion, brow height and eye openness, in IOD units."""
    p = lm[:, :2] * (w, h)
    z = lm[:, 2] * w  # MediaPipe depth shares the x scale
    iod = np.linalg.norm(p[263] - p[33])

    def dist(a, b):
        return np.linalg.norm(p[a] - p[b])

    return np.array(
        [
            dist(14, 13) / iod,
            dist(291, 61) / iod,
            # Positive when the lips sit closer to the camera than the eye line.
            (z[[33, 263]].mean() - z[[13, 14]].mean()) / iod,
            (p[159, 1] - p[[70, 63, 105, 66, 107], 1].mean()) / iod,
            (p[386, 1] - p[[336, 296, 334, 293, 300], 1].mean()) / iod,
            dist(159, 145) / dist(33, 133),
            dist(386, 374) / dist(263, 362),
        ],
        "f4",
    )


def box_mean(gray, y0, y1, x0, x1):
    y0, x0 = max(int(y0), 0), max(int(x0), 0)
    part = gray[y0 : int(y1), x0 : int(x1)]
    return float(part.mean()) if part.size else np.nan


def card_fraction(gray, box):
    """Share of the face core under flat blocks (text cards) that spill past the face box."""
    small = cv.resize(gray, None, fx=0.5, fy=0.5, interpolation=cv.INTER_AREA).astype(np.float32)
    mean = cv.blur(small, (5, 5))
    std = np.sqrt(np.maximum(cv.blur(small * small, (5, 5)) - mean * mean, 0))
    n, lab, st, _ = cv.connectedComponentsWithStats((std < 2.0).astype(np.uint8), connectivity=4)
    x0, y0, x1, y1 = np.asarray(box, float) / 2
    core = lab[
        int(y0 + 0.2 * (y1 - y0)) : int(y1 - 0.2 * (y1 - y0)),
        int(x0 + 0.2 * (x1 - x0)) : int(x1 - 0.2 * (x1 - x0)),
    ]
    if core.size == 0:
        return 0.0
    spill = np.zeros(n, bool)
    for k in np.flatnonzero(st[:, 4] >= 0.01 * lab.size):
        if k:
            x, y, bw, bh = st[k, :4]
            spill[k] = x < x0 or y < y0 or x + bw > x1 or y + bh > y1
    return float(spill[core].mean())


def image_stats(gray, px):
    """Chin band and the patch under the chin, against cheek skin, plus the card share."""
    iod = np.linalg.norm(px[263] - px[33])
    face_h = np.linalg.norm(px[10] - px[152])
    r = max(3, int(0.06 * iod))

    def patch(k):
        x, y = px[k]
        return box_mean(gray, y - r, y + r, x - r, x + r)

    skin = (patch(205) + patch(425)) / 2
    x, y = px[152]
    band = box_mean(gray, px[17, 1] + 0.1 * (y - px[17, 1]), y, x - 0.12 * iod, x + 0.12 * iod)
    below = box_mean(gray, y, y + 0.2 * face_h, x - 0.25 * iod, x + 0.25 * iod)
    x0, y0 = px.min(0)
    x1, y1 = px.max(0)
    return [band / skin, below / skin, card_fraction(gray, (x0, y0, x1, y1))]


def quality_codes(n_faces, yaw, chin, card):
    """Reason code per frame (index into REASONS). The first failing rule wins.

    The mic is masked only where it covers the lower lip and chin band. A patch
    under the chin is darker when the mic is there, but the landmarks stay as
    steady as in clean frames, so that patch is reported and not masked.
    """
    code = np.zeros(len(n_faces), np.uint8)
    rules = (
        (n_faces == 0, 1),
        (n_faces > 1, 2),
        (np.abs(yaw) >= YAW_MAX, 3),
        (chin < CHIN_MIN, 4),
        (card > CARD_MAX, 5),
    )
    for bad, c in reversed(rules):
        code[bad] = c
    return code


def split_labels(times, duration):
    """0 train, 1 validation, 2 gap. The gap is centred on 80 % of the duration."""
    boundary = TRAIN_FRAC * duration
    lab = np.full(len(times), 2, np.uint8)
    lab[times < boundary - GAP_S / 2] = 0
    lab[times >= boundary + GAP_S / 2] = 1
    return lab


def energy_db(x, hop=160, win=400):
    """Mean power of 25 ms windows every 10 ms, in dB, for a float signal in [-1, 1]."""
    c = np.r_[0.0, np.cumsum(x.astype(np.float64) ** 2)]
    start = np.arange((len(x) - win) // hop + 1) * hop
    return 10 * np.log10((c[start + win] - c[start]) / win + 1e-10)


def speech_threshold(db):
    floor, peak = np.percentile(db, [10, 95])
    return floor + 0.4 * (peak - floor)


def vad_segments(db, hop, threshold, merge_gap=0.4, min_len=0.3):
    """Utterances as (start, end) seconds. Pauses shorter than merge_gap stay inside them."""
    on = np.flatnonzero(db > threshold)
    if not len(on):
        return []
    cut = np.flatnonzero(np.diff(on) > 1)
    segs = [
        [on[a] * hop, (on[b] + 1) * hop]
        for a, b in zip(np.r_[0, cut + 1], np.r_[cut, len(on) - 1])
    ]
    merged = [segs[0]]
    for s, e in segs[1:]:
        if s - merged[-1][1] < merge_gap:
            merged[-1][1] = e
        else:
            merged.append([s, e])
    return [(s, e) for s, e in merged if e - s >= min_len]


def in_segments(t, segs):
    flag = np.zeros(len(t), bool)
    for s, e in segs:
        flag |= (t >= s) & (t < e)
    return flag


def syllable_rate(db, speech):
    """Envelope peaks per second of speech, a rough syllable count."""
    peaks, _ = find_peaks(gaussian_filter1d(db, 2), prominence=2.5, distance=10)
    seconds = speech.sum() * HOP_S
    return float(speech[peaks].sum() / seconds) if seconds else None


def rising_edges(x, thr):
    above = np.asarray(x) > thr
    return int(np.count_nonzero(above[1:] & ~above[:-1]))


def events_per_min(x, thr, sel):
    minutes = sel.sum() / FPS / 60
    return rising_edges(np.where(sel, x, 0), thr) / minutes if minutes else None


def stats(x, qs=(5, 50, 95)):
    x = np.asarray(x, float)
    x = x[np.isfinite(x)]
    if not len(x):
        return None
    return {"min": x.min(), **{f"p{q}": np.percentile(x, q) for q in qs}, "max": x.max()}


def motion(head, sel):
    """Head amplitude and speed over the selected frames, using only consecutive pairs."""
    if not sel.any():
        return {"seconds": 0.0}
    ok = sel[1:] & sel[:-1]
    speed = np.abs(np.diff(head[:, :3], axis=0))[ok] * FPS
    return {
        "seconds": sel.sum() / FPS,
        "sd_deg": dict(zip(("yaw", "pitch", "roll"), np.nanstd(head[sel, :3], axis=0))),
        "sd_translation": np.nanstd(head[sel, 3:], axis=0),
        "speed_deg_per_s": dict(zip(("yaw", "pitch", "roll"), speed.mean(0))),
    }


def hist(x, edges=tuple(range(-40, 45, 5))):
    return {"edges": list(edges), "counts": np.histogram(x, list(edges))[0]}


def analyse(d, duration, segs, syllables):
    code = d["codes"]
    usable = code == 0
    speech = d["speech"].astype(bool)
    head, bs, mouth = d["head"], d["blendshapes"], d["mouth"]
    # A 5-frame median removes single-frame flicker around the threshold (raw: ~67 blinks/min).
    blink = median_filter(np.nan_to_num(bs[:, BLINK].mean(1)), 5)
    brow = median_filter(np.nan_to_num(bs[:, BROW].max(1)), 5)
    splits = {}
    for name, sid in (("train", 0), ("val", 1)):
        sel = usable & (d["split"] == sid)
        splits[name] = {
            "usable_s": sel.sum() / FPS,
            "usable_speech_s": (sel & speech).sum() / FPS,
            "blink_per_min": events_per_min(blink, 0.5, sel),
            "brow_raise_per_min": events_per_min(brow, 0.5, sel),
        }
    gaps = [b[0] - a[1] for a, b in zip(segs, segs[1:])]
    return {
        "fps": FPS,
        "duration_s": duration,
        "frames": len(code),
        "reason_share": {r: float((code == i).mean()) for i, r in enumerate(REASONS)},
        "usable_s": usable.sum() / FPS,
        "split": {"boundary_s": TRAIN_FRAC * duration, "gap_s": GAP_S, **splits},
        "image_stats": {
            k: stats(d["stats"][:, j])
            for j, k in enumerate(("chin_ratio", "below_ratio", "card_share"))
        },
        "utterances": {
            "count": len(segs),
            "median_s": float(np.median([e - s for s, e in segs])) if segs else None,
            "speech_share": speech.mean(),
            "pauses": {"count": len(gaps), "median_s": float(np.median(gaps)) if gaps else None},
            "syllables_per_s": syllables,
        },
        "mouth_and_brow": {k: stats(np.where(usable, mouth[:, j], np.nan)) for j, k in enumerate(FEATURES)},
        "yaw_hist_deg": hist(head[usable, 0]),
        "pitch_hist_deg": hist(head[usable, 1]),
        "yaw_during_speech": stats(head[usable & speech, 0]),
        "pitch_during_speech": stats(head[usable & speech, 1]),
        "head_motion": {"speech": motion(head, usable & speech), "pause": motion(head, usable & ~speech)},
        "blendshapes": {
            k: {"mean": np.nanmean(bs[usable, j]), "p95": np.nanpercentile(bs[usable, j], 95)}
            for j, k in enumerate(BLEND_NAMES)
        },
    }


def jsonable(o):
    if isinstance(o, dict):
        return {k: jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [jsonable(v) for v in o]
    if isinstance(o, np.ndarray):
        return jsonable(o.tolist())
    if isinstance(o, np.generic):
        o = o.item()
    if isinstance(o, float):
        return round(o, 5) if np.isfinite(o) else None
    return o


def probe(video):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height:format=duration", "-of", "json", video],
        check=True, capture_output=True, text=True,
    ).stdout
    j = json.loads(out)
    return int(j["streams"][0]["width"]), int(j["streams"][0]["height"]), float(j["format"]["duration"])


def pcm16(video, rate):
    raw = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", video, "-vn", "-ac", "1", "-ar", str(rate), "-f", "s16le", "-"],
        check=True, capture_output=True,
    ).stdout
    return np.frombuffer(raw, "<i2").copy()


def frames(video, w, h):
    """RGB frames at 25 fps, streamed from ffmpeg through a pipe."""
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-i", video, "-map", "0:v:0", "-vf", f"fps={FPS}",
           "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]
    size = w * h * 3
    with subprocess.Popen(cmd, stdout=subprocess.PIPE) as p:
        while True:
            buf = p.stdout.read(size)
            if len(buf) < size:
                break
            yield np.frombuffer(buf, np.uint8).reshape(h, w, 3)
        if p.wait():
            raise RuntimeError("ffmpeg frame decode failed")


def qa_crop(rgb, px):
    """Face crop for the QA sheet only, shifted down to include the microphone under the chin."""
    x0, y0 = px.min(0)
    x1, y1 = px.max(0)
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2 + 0.15 * (y1 - y0)
    s = 0.7 * max(x1 - x0, y1 - y0)
    ox, oy = max(int(cx - s), 0), max(int(cy - s), 0)
    return rgb[oy : int(cy + s), ox : int(cx + s)].copy(), px - (ox, oy)


def track(video, model, w, h, n_max, speech):
    """MediaPipe per frame. Keeps numbers, plus a few face crops for the QA sheet."""
    import mediapipe as mp
    from mediapipe.tasks.python import vision

    raw = model.read_bytes()
    if sha256(raw).hexdigest() != MODEL_SHA:
        raise ValueError("Unexpected face_landmarker.task")
    det = vision.FaceLandmarker.create_from_options(
        vision.FaceLandmarkerOptions(
            base_options=mp.tasks.BaseOptions(model_asset_buffer=raw),
            running_mode=vision.RunningMode.VIDEO,
            num_faces=2,  # a second face has to be seen to be rejected
            output_face_blendshapes=True,
            output_facial_transformation_matrixes=True,
        )
    )
    d = {
        "landmarks": np.full((n_max, 478, 3), np.nan, "f4"),
        "blendshapes": np.full((n_max, 52), np.nan, "f4"),
        "head": np.full((n_max, 6), np.nan, "f4"),
        "mouth": np.full((n_max, 7), np.nan, "f4"),
        "stats": np.full((n_max, 3), np.nan, "f4"),
        "n_faces": np.zeros(n_max, np.uint8),
    }
    qa, seen, last, count = [], {"speech": 0, "mic": 0, "below": 0, "card": 0}, -10**9, 0
    for i, rgb in enumerate(frames(video, w, h)):
        if i >= n_max:
            break
        count = i + 1
        if i % 2500 == 0:
            print(f"tracked {i} frames", file=sys.stderr, flush=True)
        res = det.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), i * 1000 // FPS)
        d["n_faces"][i] = len(res.face_landmarks)
        if not res.face_landmarks:
            continue
        pts = np.array([(p.x, p.y, p.z) for p in res.face_landmarks[0]], "f4")
        scores = {c.category_name: c.score for c in res.face_blendshapes[0]}
        matrix = res.facial_transformation_matrixes[0]
        d["landmarks"][i] = pts
        d["blendshapes"][i] = [scores[k] for k in BLEND_NAMES]
        d["head"][i, :3] = head_angles(matrix)
        d["head"][i, 3:] = matrix[:3, 3]
        d["mouth"][i] = mouth_features(pts, w, h)
        px = pts[:, :2] * (w, h)
        d["stats"][i] = image_stats(cv.cvtColor(rgb, cv.COLOR_RGB2GRAY), px)
        code = quality_codes(d["n_faces"][i : i + 1], d["head"][i : i + 1, 0], d["stats"][i : i + 1, 0],
                             d["stats"][i : i + 1, 2])[0]
        t = i / FPS
        kind = None
        if code == 0 and speech[i] and 60 <= t < 90 and seen["speech"] < 4 and i - last >= 100:
            kind, last = "speech", i
        elif code == 4 and seen["mic"] < 2:
            kind = "mic"
        elif d["stats"][i, 1] < BELOW_MIN and seen["below"] < 2:
            kind = "below"
        elif code == 5 and seen["card"] < 2:
            kind = "card"
        if kind:
            seen[kind] += 1
            crop, qpts = qa_crop(rgb, px)
            qa.append((f"{kind} {t:.1f}s", crop, qpts))
    return {k: v[:count] for k, v in d.items()}, qa


def qa_sheet(path, d, qa, t0=60.0, t1=90.0):
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    fig = plt.figure(figsize=(12, 9), dpi=80)
    grid = fig.add_gridspec(4, 4, height_ratios=[1, 1, 0.8, 0.8])
    for k, (label, crop, pts) in enumerate(qa[:8]):
        ax = fig.add_subplot(grid[k // 4, k % 4])
        ax.imshow(crop)
        ax.scatter(pts[:, 0], pts[:, 1], s=0.3, c="lime")
        ax.scatter(pts[list(HIGHLIGHT), 0], pts[list(HIGHLIGHT), 1], s=4, c="red")
        ax.set_title(label, fontsize=8)
        ax.axis("off")
    t = np.arange(len(d["codes"])) / FPS
    win = (t >= t0) & (t < t1)
    ok = d["codes"] == 0

    def series(x):
        return np.where(ok, x, np.nan)[win]

    ax = fig.add_subplot(grid[2, :2])
    ax.plot(t[win], series(d["mouth"][:, 0]))
    ax.set_title("inner-lip aperture (IOD units)", fontsize=8)
    ax = fig.add_subplot(grid[2, 2:])
    ax.plot(t[win], series(d["mouth"][:, 3]), label="right brow")
    ax.plot(t[win], series(d["mouth"][:, 4]), label="left brow")
    ax.legend(fontsize=7)
    ax.set_title("brow height (IOD units)", fontsize=8)
    ax = fig.add_subplot(grid[3, :])
    ax.plot(t[win], series(d["head"][:, 0]))
    ax.set_title("yaw (deg), NaN where masked", fontsize=8)
    fig.savefig(path)
    plt.close(fig)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("model")
    ap.add_argument("out")
    ap.add_argument("--from-raw", action="store_true", help="reuse the tracks in donor_motion.safetensors")
    ap.add_argument("--frames", type=int, default=0, help="track only the first N frames (smoke test)")
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    w, h, duration = probe(a.video)
    audio16, audio24 = pcm16(a.video, 16000), pcm16(a.video, 24000)
    db = energy_db(audio16 / 32768)
    segs = vad_segments(db, HOP_S, speech_threshold(db))
    if a.from_raw:
        d, qa = load_file(str(out / "donor_motion.safetensors")), []
    else:
        n_max = a.frames or ceil(duration * FPS) + 5
        speech = in_segments(np.arange(n_max) / FPS, segs)
        d, qa = track(a.video, Path(a.model), w, h, n_max, speech)
    times = np.arange(len(d["n_faces"])) / FPS
    codes = quality_codes(d["n_faces"], d["head"][:, 0], d["stats"][:, 0], d["stats"][:, 2])
    d.update(
        codes=codes,
        usable=(codes == 0).astype(np.uint8),
        split=split_labels(times, duration),
        speech=in_segments(times, segs).astype(np.uint8),
        times=times,
        audio16=audio16,
        audio24=audio24,
    )
    # Save the tracks first, so an analysis error never costs a full tracking run.
    save_file({k: np.ascontiguousarray(v) for k, v in d.items()}, str(out / "donor_motion.safetensors"))
    summary = analyse(d, duration, segs, syllable_rate(db, in_segments(np.arange(len(db)) * HOP_S, segs)))
    (out / "donor_motion.json").write_text(json.dumps(jsonable(summary), indent=1), encoding="utf-8")
    qa_sheet(out / "qa_sheet.png", d, qa)


if __name__ == "__main__":
    main()
