"""Turn QA for rendered avatar clips: yaw per frame and temporal glitch scores per region.

Run inside betaclaw-gnm:live, for example
  python -B /code/gnm-head/turn_qa.py /in/render.mp4 /out/run --reference /in/holdout.mp4 --face /face.task

Pixel coordinates refer to the 720 x 1280 portrait; the face sits in the top 720 rows.
Yaw: degrees about the vertical axis, positive = nose tip toward image left (same sign as
pose_check.head_yaw). Glitch score per region: mean |motion-compensated second temporal
difference| of gray values. Flags: score > median + k * (1.4826 * MAD) per region.
"""

import argparse
import json
from collections import deque
from pathlib import Path

import cv2 as cv
import numpy as np

REGIONS = ("hair_crown", "forehead", "eyes", "mouth", "jaw_neck_seam", "shoulders", "background")
YAW_BINS = (("0-15", 0, 15), ("15-30", 15, 30), ("30-50", 30, 50), ("50+", 50, 1e9))
YAW_SWEEP = (-45, -30, -15, 0, 15, 30, 45)
FOCAL = 720.0

# MediaPipe indices used for the six-point head pose: nose tip, chin, outer eye corners
# (33 = image left, 263 = image right), mouth corners (61 = image left, 291 = image right).
MP_IDX = (1, 152, 33, 263, 61, 291)
# Canonical face, camera-like axes (x right, y down, z away from camera), nose at origin.
MODEL = np.array(
    [(0, 0, 0), (0, 63.6, 12.5), (-43.3, -32.7, 26.0), (43.3, -32.7, 26.0),
     (-28.9, 28.9, 24.1), (28.9, 28.9, 24.1)],
    np.float64,
)
EYES = (33, 133, 160, 144, 158, 153, 263, 362, 385, 380, 387, 373)
MOUTH = (61, 291, 0, 17, 13, 14, 78, 308)


def pnp_yaw(points):
    """Yaw in degrees from six landmarks (MP_IDX order) with a fixed 720 px focal length."""
    camera = np.array([[FOCAL, 0, 360], [0, FOCAL, 360], [0, 0, 1]])
    ok, rvec, _ = cv.solvePnP(MODEL, np.asarray(points, np.float64), camera, None,
                              flags=cv.SOLVEPNP_ITERATIVE)
    if not ok:
        return float("nan")
    rot = cv.Rodrigues(rvec)[0]
    return float(np.degrees(np.arctan2(rot[0, 2], rot[2, 2])))


def landmark_yaw_heuristic(points):
    """Same geometry as turn_gnm.yaw_signal, in degrees; used only as a sign cross-check."""
    edge = points[454] - points[234]
    nose = points[1] - 0.5 * (points[454] + points[234])
    return float(-np.degrees(np.arctan(1.35 * nose.dot(edge) / max(1.0, edge.dot(edge)))))


def region_boxes(points):
    """Pixel boxes (x0, y0, x1, y1) per region from the 478 face landmarks; keys = REGIONS."""
    x0, y0 = points.min(0)
    x1, y1 = points.max(0)
    w = x1 - x0
    top, chin = points[10, 1], points[152, 1]
    face_h = chin - top
    brow = points[[105, 334], 1].mean()

    def padded(idx, pad):
        sub = points[list(idx)]
        return (sub[:, 0].min() - pad, sub[:, 1].min() - pad,
                sub[:, 0].max() + pad, sub[:, 1].max() + pad)

    return {
        "hair_crown": [clip(x0 - 0.15 * w, top - 0.5 * face_h, x1 + 0.15 * w, top + 0.02 * face_h)],
        "forehead": [clip(x0 + 0.1 * w, top, x1 - 0.1 * w, brow - 0.04 * face_h)],
        "eyes": [clip(*padded(EYES, 0.05 * face_h))],
        "mouth": [clip(*padded(MOUTH, 0.08 * face_h))],
        "jaw_neck_seam": [clip(x0, chin - 0.1 * face_h, x1, chin + 0.2 * face_h)],
        "shoulders": [(0, 880, 720, 1280)],
        "background": [(0, 0, 70, 880), (650, 0, 720, 880)],
    }


def clip(x0, y0, x1, y1):
    return (int(max(0, round(x0))), int(max(0, round(y0))),
            int(min(720, round(x1))), int(min(1280, round(y1))))


def flow_between(cur, other):
    """Farneback flow that samples `other` at pixels of `cur`: other(p + f(p)) ~ cur(p)."""
    h, w = cur.shape
    small = [cv.resize(x, (w // 2, h // 2), interpolation=cv.INTER_AREA) for x in (cur, other)]
    flow = cv.calcOpticalFlowFarneback(small[0], small[1], None, 0.5, 3, 21, 3, 5, 1.1, 0)
    return cv.resize(flow, (w, h)) * 2.0


def compensate(other, flow):
    """Warp `other` into the coordinates of the frame that the flow was computed for."""
    h, w = other.shape
    gx, gy = np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32))
    return cv.remap(other, gx + flow[..., 0], gy + flow[..., 1], cv.INTER_LINEAR,
                    borderMode=cv.BORDER_REPLICATE)


def second_difference(prev_aligned, cur, next_aligned):
    """|next - 2 cur + prev| after motion compensation. Smooth motion cancels; flicker does not."""
    d = np.abs(next_aligned.astype(np.float32) - 2 * cur.astype(np.float32)
               + prev_aligned.astype(np.float32))
    return cv.blur(d, (3, 3))


def box_mean(image, boxes):
    total, count = 0.0, 0
    for x0, y0, x1, y1 in boxes:
        patch = image[y0:y1, x0:x1]
        total += float(patch.sum())
        count += patch.size
    return total / count if count else float("nan")


def robust_threshold(values, k):
    """Median, sigma = 1.4826 * MAD (floored for near-constant series) and median + k * sigma."""
    v = np.asarray(values, np.float64)
    v = v[np.isfinite(v)]
    med = float(np.median(v))
    sigma = 1.4826 * float(np.median(np.abs(v - med)))
    sigma = max(sigma, 0.02 * abs(med), 1e-9)
    return med, sigma, med + k * sigma


def nearest_frames(yaw, targets):
    """Frame index whose yaw is closest to each target; frames without a yaw are skipped."""
    yaw = np.asarray(yaw, np.float64)
    valid = np.flatnonzero(np.isfinite(yaw))
    if not valid.size:
        return {}
    return {t: int(valid[np.argmin(np.abs(yaw[valid] - t))]) for t in targets}


def top_flags(ratios, count=12):
    """Highest (frame, region index, ratio) entries of a frames x regions matrix of excess ratios."""
    r = np.where(np.isfinite(ratios), ratios, -np.inf)
    order = np.argsort(-r.max(1))[:count]
    return [(int(f), int(r[f].argmax()), float(r[f].max())) for f in order if np.isfinite(r[f].max())]


def make_detector(face):
    import mediapipe as mp
    from mediapipe.tasks.python import vision

    options = vision.FaceLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_path=str(face)),
        num_faces=1,
        min_face_detection_confidence=0.15,
        min_face_presence_confidence=0.15,
    )
    return mp, vision.FaceLandmarker.create_from_options(options)


def detect(mp, landmarker, gray):
    rgb = cv.cvtColor(np.ascontiguousarray(gray[:720]), cv.COLOR_GRAY2RGB)
    faces = landmarker.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)).face_landmarks
    if not faces:
        return None
    return np.array([(p.x * 720, p.y * 720) for p in faces[0]], np.float64)


def measure(path, mp, landmarker):
    """Pass 1: yaw (PnP and landmark heuristic) and region boxes; missing frames keep the last boxes."""
    cap = cv.VideoCapture(str(path))
    if not cap.isOpened():
        raise SystemExit(f"Cannot open {path}")
    yaw, heur, boxes, missing, last = [], [], [], [], None
    try:
        while True:
            ok, bgr = cap.read()
            if not ok:
                break
            points = detect(mp, landmarker, cv.cvtColor(bgr, cv.COLOR_BGR2GRAY))
            if points is None:
                missing.append(len(yaw))
                yaw.append(float("nan"))
                heur.append(float("nan"))
            else:
                last = region_boxes(points)
                yaw.append(pnp_yaw(points[list(MP_IDX)]))
                heur.append(landmark_yaw_heuristic(points))
            boxes.append(last)
    finally:
        cap.release()
    return np.array(yaw), np.array(heur), boxes, missing


def glitch_scores(path, boxes):
    """Pass 2: per-frame region scores from a three-frame window. First and last frames stay NaN."""
    cap = cv.VideoCapture(str(path))
    out = np.full((len(boxes), len(REGIONS)), np.nan)
    window = deque(maxlen=3)
    try:
        for j in range(len(boxes)):
            ok, bgr = cap.read()
            if not ok:
                break
            window.append(cv.cvtColor(bgr, cv.COLOR_BGR2GRAY))
            if len(window) < 3 or boxes[j - 1] is None:
                continue
            prev, cur, nxt = window
            res = second_difference(compensate(prev, flow_between(cur, prev)), cur,
                                    compensate(nxt, flow_between(cur, nxt)))
            for r, name in enumerate(REGIONS):
                out[j - 1, r] = box_mean(res, boxes[j - 1][name])
    finally:
        cap.release()
    return out


def read_frames(path, wanted):
    wanted = set(wanted)
    frames, i = {}, 0
    cap = cv.VideoCapture(str(path))
    try:
        while len(frames) < len(wanted):
            ok, bgr = cap.read()
            if not ok:
                break
            if i in wanted:
                frames[i] = bgr
            i += 1
    finally:
        cap.release()
    return frames


def contact_sheet(frames, labels, rows=1000, scale=0.35):
    tiles = []
    for bgr, label in zip(frames, labels):
        tile = cv.resize(bgr[:rows], None, fx=scale, fy=scale, interpolation=cv.INTER_AREA)
        cv.putText(tile, label, (6, 22), cv.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 255), 2)
        tiles.append(tile)
    return np.hstack(tiles)


def flag_tile(bgr, box, label):
    """Zoomed crop of the flagged region (left) and the full frame thumbnail (right)."""
    x0, y0, x1, y1 = box
    pad = 16
    crop = bgr[max(0, y0 - pad):y1 + pad, max(0, x0 - pad):x1 + pad]
    s = min(360 / crop.shape[1], 300 / crop.shape[0], 2.5)
    zoom = cv.resize(crop, None, fx=s, fy=s,
                     interpolation=cv.INTER_CUBIC if s > 1 else cv.INTER_AREA)
    tile = np.zeros((340, 360 + 144 + 8, 3), np.uint8)
    tile[: zoom.shape[0], : zoom.shape[1]] = zoom
    thumb = cv.resize(bgr, None, fx=0.2, fy=0.2, interpolation=cv.INTER_AREA)
    tile[:thumb.shape[0], 368:368 + thumb.shape[1]] = thumb
    for n, text in enumerate(label.split("|")):
        cv.putText(tile, text, (6, 320 + 10 * n), cv.FONT_HERSHEY_SIMPLEX, 0.42, (0, 255, 255), 1)
    return tile


def grid(tiles, cols):
    rows = [np.hstack(tiles[i:i + cols] + [np.zeros_like(tiles[0])] * (cols - len(tiles[i:i + cols])))
            for i in range(0, len(tiles), cols)]
    return np.vstack(rows)


def clean(value):
    """JSON-safe copy: NaN and inf become null, floats are rounded."""
    if isinstance(value, dict):
        return {k: clean(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean(v) for v in value]
    if isinstance(value, (float, np.floating)):
        return round(float(value), 3) if np.isfinite(value) else None
    if isinstance(value, np.integer):
        return int(value)
    return value


def pearson(a, b):
    ok = np.isfinite(a) & np.isfinite(b)
    if ok.sum() < 3 or a[ok].std() == 0 or b[ok].std() == 0:
        return None
    return float(np.corrcoef(a[ok], b[ok])[0, 1])


def region_report(scores, yaw, k):
    absolute = np.abs(yaw)
    report = {}
    for r, name in enumerate(REGIONS):
        col = scores[:, r]
        med, sigma, thr = robust_threshold(col, k)
        flagged = np.flatnonzero(np.isfinite(col) & (col > thr))
        report[name] = {
            "median": med,
            "sigma": sigma,
            "threshold": thr,
            "p95": float(np.nanpercentile(col, 95)) if np.isfinite(col).any() else None,
            "flagged": int(flagged.size),
            "flagged_by_abs_yaw": {
                label: int(sum(lo <= absolute[f] < hi for f in flagged))
                for label, lo, hi in YAW_BINS
            },
            "flagged_frames": flagged.tolist(),
        }
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("render", type=Path)
    parser.add_argument("outdir", type=Path)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--face", type=Path, default=Path("/face.task"))
    parser.add_argument("--k", type=float, default=4.0)
    args = parser.parse_args()
    args.outdir.mkdir(parents=True, exist_ok=True)

    mp, landmarker = make_detector(args.face)
    try:
        yaw, heur, boxes, missing = measure(args.render, mp, landmarker)
        scores = glitch_scores(args.render, boxes)
        ref = None
        if args.reference:
            ref_yaw, _, ref_boxes, _ = measure(args.reference, mp, landmarker)
            ref = (ref_yaw, glitch_scores(args.reference, ref_boxes))
    finally:
        landmarker.close()

    regions = region_report(scores, yaw, args.k)
    med = np.array([regions[n]["median"] for n in REGIONS])
    sig = np.array([regions[n]["sigma"] for n in REGIONS])
    ratios = (scores - med) / sig
    top = top_flags(ratios, 12)
    frames = read_frames(args.render, set(nearest_frames(yaw, YAW_SWEEP).values())
                         | {f for f, _, _ in top})
    near = nearest_frames(yaw, YAW_SWEEP)
    sheet = contact_sheet([frames[near[t]] for t in YAW_SWEEP],
                          [f"{t:+d} f{near[t]} y{yaw[near[t]]:+.1f}" for t in YAW_SWEEP])
    cv.imwrite(str(args.outdir / "yaw_contact_sheet.png"), sheet)

    tiles = []
    for f, r, ratio in top:
        box = region_boxes_union(boxes[f], REGIONS[r])
        label = f"f{f} {REGIONS[r]}|r={ratio:.1f} yaw={yaw[f]:+.1f}"
        tiles.append(flag_tile(frames[f], box, label))
    cv.imwrite(str(args.outdir / "glitch_top12.png"), grid(tiles, 4))

    reference = None
    if ref:
        ref_yaw, ref_scores = ref
        n = min(len(yaw), len(ref_yaw))
        err = np.abs(yaw[:n] - ref_yaw[:n])
        reference = {
            "yaw_median_abs_error_deg": float(np.nanmedian(err)),
            "yaw_pearson": pearson(yaw[:n], ref_yaw[:n]),
            "region_median": {n_: robust_threshold(ref_scores[:, i], args.k)[0] for i, n_ in enumerate(REGIONS)},
            "region_p95": {n_: float(np.nanpercentile(ref_scores[:, i], 95)) for i, n_ in enumerate(REGIONS)},
            "region_flagged": {n_: int(np.sum(ref_scores[:, i] > robust_threshold(ref_scores[:, i], args.k)[2]))
                               for i, n_ in enumerate(REGIONS)},
        }

    report = {
        "render": str(args.render),
        "reference": str(args.reference) if args.reference else None,
        "frames": int(len(yaw)),
        "k": args.k,
        "yaw": {
            "convention": "PnP on 6 landmarks, focal 720 px, positive = nose toward image left",
            "missing_frames": missing,
            "min": float(np.nanmin(yaw)), "max": float(np.nanmax(yaw)),
            "landmark_heuristic_pearson": pearson(yaw, heur),
            "per_frame": yaw.tolist(),
        },
        "regions": regions,
        "top12": [{"frame": f, "region": REGIONS[r], "ratio": ratio, "yaw": float(yaw[f])}
                  for f, r, ratio in top],
        "contact_sheet_frames": {str(t): near[t] for t in YAW_SWEEP},
        "reference": reference,
    }
    (args.outdir / "report.json").write_text(json.dumps(clean(report), indent=1, allow_nan=False),
                                             encoding="utf-8")
    print(json.dumps({"frames": report["frames"], "missing": len(missing),
                      "flagged": {n: regions[n]["flagged"] for n in REGIONS}}))


def region_boxes_union(boxes, name):
    """Bounding box of all boxes of one region (the background has two)."""
    items = boxes[name]
    return (min(b[0] for b in items), min(b[1] for b in items),
            max(b[2] for b in items), max(b[3] for b in items))


if __name__ == "__main__":
    main()
