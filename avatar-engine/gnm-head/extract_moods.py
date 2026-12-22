"""Extract identity-free 383-dim GNM anatomical expression deltas from any actor's photos or videos.

Runs Google's GLR-Large + GMR predictors on any person's expression clips/photos,
discards the actor's 253-dim identity completely, subtracts their neutral resting
expression, projects the pure 383-dim GNM expression delta through gnm_head.npz
aligned to the target StudioKopf rig, and writes moods.safetensors.
"""

import argparse
import hashlib
from pathlib import Path

import cv2
import numpy as np
from safetensors import safe_open
from safetensors.numpy import save_file

MOOD_NAMES = ("thoughtful", "smile", "amazed", "empathetic", "playful")
VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v"}
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
MAX_DELTA_M = 0.018
UPPER_MODES = 200  # left_eye_region_000..099 + right_eye_region_000..099
FACE_MODES = 350   # + lower_face_region_000..149 (excludes tongue & pupils)


def _kabsch_rotation(src, dst):
    """Find the proper 3x3 rotation R minimizing ||src @ R - dst||_F."""
    u, _, vt = np.linalg.svd(src.T @ dst)
    r = u @ vt
    if np.linalg.det(r) < 0:
        u[:, -1] *= -1
        r = u @ vt
    return r.astype(np.float32)


def align_gnm_to_rig(model_dir, gnm_path):
    """Compute uniform scale and rotation mapping gnm_head.npz meters into the target rig frame."""
    with safe_open(model_dir / "turn.safetensors", framework="np") as f:
        reference = f.get_slice("v")[0, :17821].astype(np.float64)
    with np.load(gnm_path) as head:
        template = head["template_vertex_positions"].astype(np.float64)
        groups = head["vertex_group_names"].tolist()
        vgroups = head["vertex_groups"]
        upper_teeth = np.flatnonzero(vgroups[groups.index("upper_teeth_and_gums")] > 0)
        eyes = np.flatnonzero(vgroups[groups.index("eyes")] > 0)
        tongue = np.flatnonzero(vgroups[groups.index("tongue")] > 0)
        lower_teeth = np.flatnonzero(vgroups[groups.index("lower_teeth_and_gums")] > 0)
        mouth_sock = np.flatnonzero(vgroups[groups.index("mouth_sock")] > 0)
        basis = head["expression_basis"].astype(np.float32)

    if basis.shape != (383, 17821, 3) or not np.isfinite(basis).all():
        raise ValueError("Expected GNM Head v4.0 expression_basis (383, 17821, 3)")

    # Align rigid rotation on upper teeth (same anchor as fit_tongue.py) and
    # uniform scale across the whole head mesh so millimetres match Nicole's scale.
    src_t = template[upper_teeth] - template[upper_teeth].mean(0)
    dst_t = reference[upper_teeth] - reference[upper_teeth].mean(0)
    rotation = _kabsch_rotation(src_t, dst_t)

    src_all = template - template.mean(0)
    dst_all = reference - reference.mean(0)
    scale = float(np.linalg.norm(dst_all) / max(np.linalg.norm(src_all), 1e-6))

    rigid_lock = np.unique(np.concatenate([upper_teeth, eyes]))
    oral_lock = np.unique(np.concatenate([upper_teeth, lower_teeth, tongue, mouth_sock, eyes]))
    digest = hashlib.sha256(reference.astype(np.float32).tobytes()).digest()
    return {
        "basis": basis,
        "rotation": rotation,
        "scale": np.float32(scale),
        "rigid_lock": rigid_lock,
        "oral_lock": oral_lock,
        "upper_teeth": upper_teeth,
        "binding": np.frombuffer(digest, dtype=np.uint8),
    }


def expression_to_deltas(
    delta_expr, rig_align, *, strength=1.0, upper_gain=1.9, keep_mouth_closed=True
):
    """Project a 383-dim GNM expression delta into aligned (idle, speech) vertex deltas."""
    delta_expr = np.asarray(delta_expr, dtype=np.float32)
    if delta_expr.shape != (383,) or not np.isfinite(delta_expr).all():
        raise ValueError("Expected finite 383-dim GNM expression delta")
    basis = rig_align["basis"]
    rot = rig_align["rotation"]
    scale = float(rig_align["scale"]) * float(strength)

    # GMR regularizes upper-face (brow/lid) modes conservatively; upper_gain restores
    # clear readability strictly along Google's anatomical 200-mode eye/brow basis.
    upper = np.tensordot(delta_expr[:UPPER_MODES], basis[:UPPER_MODES], axes=(0, 0))
    upper = (upper * (scale * float(upper_gain))) @ rot
    lower = np.tensordot(
        delta_expr[UPPER_MODES:FACE_MODES], basis[UPPER_MODES:FACE_MODES], axes=(0, 0)
    )
    lower = (lower * scale) @ rot

    # Full face delta (brows, lids, cheeks, mouth) for idle mode.
    idle = upper + lower
    idle -= idle[rig_align["upper_teeth"]].mean(0, keepdims=True)
    lock = rig_align["oral_lock"] if keep_mouth_closed else rig_align["rigid_lock"]
    idle[lock] = 0.0

    # Upper-face-only delta (200 eye/brow/forehead modes) for speech mode so
    # Audio2Face keeps 100% control over lips, jaw and tongue articulation.
    speech = upper.copy()
    speech -= speech[rig_align["upper_teeth"]].mean(0, keepdims=True)
    speech[rig_align["oral_lock"]] = 0.0

    # Clamp displacement norm softly so even extreme actor expressions stay anatomical.
    for arr in (idle, speech):
        norms = np.linalg.norm(arr, axis=-1, keepdims=True)
        over = norms > MAX_DELTA_M
        if np.any(over):
            arr[:] = np.where(over, arr * (MAX_DELTA_M / np.maximum(norms, 1e-8)), arr)
    return idle.astype(np.float32), speech.astype(np.float32)


def _sample_frames(path, max_frames=48):
    ext = path.suffix.lower()
    if ext in IMAGE_EXTS:
        img = cv2.imread(str(path))
        if img is None:
            raise ValueError(f"Unreadable image: {path}")
        return [cv2.cvtColor(img, cv2.COLOR_BGR2RGB)]
    if ext in VIDEO_EXTS:
        cap = cv2.VideoCapture(str(path))
        if not cap.isOpened():
            raise ValueError(f"Unreadable video: {path}")
        try:
            total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            stride = max(1, total // max_frames) if total > max_frames else 1
            frames = []
            idx = 0
            while len(frames) < max_frames:
                ok, frame = cap.read()
                if not ok:
                    break
                if idx % stride == 0:
                    frames.append(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
                idx += 1
            if not frames:
                raise ValueError(f"No readable frames in video: {path}")
            return frames
        finally:
            cap.release()
    raise ValueError(f"Unsupported input format: {path.suffix}")


def _track_expression(path, glr, gmr, neutral_expr=None):
    """Run GLR+GMR on an image, video, or pre-tracked .npz and return one 383-dim expression vector."""
    if path.suffix.lower() == ".npz":
        with np.load(path) as data:
            expr = np.asarray(data["expression"], dtype=np.float32)
        if expr.ndim == 1:
            return expr
        if neutral_expr is None or len(expr) == 1:
            return np.median(expr, axis=0).astype(np.float32)
        scores = np.linalg.norm(expr[:, :FACE_MODES] - neutral_expr[:FACE_MODES], axis=1)
        top = np.argsort(-scores)[: min(3, len(scores))]
        return expr[top].mean(axis=0).astype(np.float32)

    from predict_head import camera, detect, regress

    frames = _sample_frames(path)
    h, w = frames[0].shape[:2]
    k = camera(w, h)
    prior = None
    exprs = []
    sigmas = []
    for rgb in frames:
        if rgb.shape[:2] != (h, w):
            rgb = cv2.resize(rgb, (w, h))
        xy, sigma = detect(glr, rgb, prior)
        prior = xy
        est = regress(gmr, rgb, xy, sigma, k)
        exprs.append(np.asarray(est["expression"], dtype=np.float32))
        sigmas.append(float(np.median(sigma)))
    exprs = np.stack(exprs)
    if neutral_expr is None or len(exprs) == 1:
        # Neutral baseline: median across low-noise frames.
        good = np.argsort(sigmas)[: max(1, len(sigmas) // 2)]
        return np.median(exprs[good], axis=0).astype(np.float32)
    # Peak expression selection: highest anatomical expression delta from neutral.
    scores = np.linalg.norm(exprs[:, :FACE_MODES] - neutral_expr[:FACE_MODES], axis=1)
    top = np.argsort(-scores)[: min(3, len(scores))]
    return exprs[top].mean(axis=0).astype(np.float32)


def _load_predictors(models_dir, threads=8, cuda=False):
    from gnm.prediction.predictors import gmr, landmarks
    from model_cache import GLR, GMR, cache, verify

    if cuda:
        import jax
        from jax_regressors import PinnedJax

        if jax.default_backend() != "gpu":
            raise RuntimeError("CUDA prediction needs a JAX GPU device")
        for folder in (GLR, GMR):
            verify(models_dir / folder / "metadata.json", folder + "/metadata.json")
        opts = {"backend_cls": PinnedJax}
    else:
        from gnm.prediction.predictors.backends.tflite import TFLiteOptions

        cache(models_dir)
        opts = {"backend_options": TFLiteOptions(num_threads=threads)}
    glr_model = landmarks.LandmarkModel.from_custom_dir(models_dir / GLR, **opts)
    gmr_model = gmr.GMRModel.from_custom_dir(
        models_dir / GMR, signature="inference_with_camera_to_image", **opts
    )
    return glr_model, gmr_model


def _measure_gnm_anatomy(exprs, gnm_path):
    """Measure exact 3D brow, eye, lip-gap and smile metrics directly on the GNM mesh (meters)."""
    with np.load(gnm_path) as h:
        tmpl = h["template_vertex_positions"].astype(np.float32)
        basis = h["expression_basis"][:FACE_MODES].astype(np.float32)
        groups = h["vertex_group_names"].tolist()
        vg = h["vertex_groups"]
        up_lip = np.flatnonzero(vg[groups.index("upper_lip")] > 0.5)
        lo_lip = np.flatnonzero(vg[groups.index("lower_lip")] > 0.5)
        skin = np.flatnonzero(vg[groups.index("skin_exterior")] > 0.5)
        l_eye = np.flatnonzero(vg[groups.index("left_eye")] > 0.5)
        r_eye = np.flatnonzero(vg[groups.index("right_eye")] > 0.5)

    # Identify exact anatomical vertex clusters on GNM's canonical template (+y is up in GNM template).
    l_c, r_c = tmpl[l_eye].mean(0), tmpl[r_eye].mean(0)
    eye_y = 0.5 * (l_c[1] + r_c[1])
    eye_sep = abs(float(l_c[0] - r_c[0]))
    sign_l = 1.0 if l_c[0] > r_c[0] else -1.0

    # Front skin vertices in brow arch band above eyes (+0.18..+0.48 eye_sep above eye_y).
    front_skin = skin[tmpl[skin, 2] > tmpl[l_eye, 2].mean() - 0.01]
    sx, sy = tmpl[front_skin, 0], tmpl[front_skin, 1]
    brow_band = (sy > eye_y + 0.17 * eye_sep) & (sy < eye_y + 0.45 * eye_sep)
    brow_l = front_skin[brow_band & (sx * sign_l > 0.14 * eye_sep) & (sx * sign_l < 0.85 * eye_sep)]
    brow_r = front_skin[brow_band & (sx * sign_l < -0.14 * eye_sep) & (sx * sign_l > -0.85 * eye_sep)]
    brow_in = front_skin[brow_band & (np.abs(sx) > 0.08 * eye_sep) & (np.abs(sx) < 0.38 * eye_sep)]
    brow_out = front_skin[brow_band & (np.abs(sx) > 0.48 * eye_sep) & (np.abs(sx) < 0.85 * eye_sep)]

    # Upper & lower eyelid bands directly above/below each eye center.
    lid_up = front_skin[
        (sy > eye_y + 0.03 * eye_sep)
        & (sy < eye_y + 0.16 * eye_sep)
        & (np.abs(np.abs(sx) - 0.5 * eye_sep) < 0.22 * eye_sep)
    ]
    lid_lo = front_skin[
        (sy < eye_y - 0.03 * eye_sep)
        & (sy > eye_y - 0.15 * eye_sep)
        & (np.abs(np.abs(sx) - 0.5 * eye_sep) < 0.22 * eye_sep)
    ]

    # Center lip vertices for lip gap & outer mouth corners for smile.
    mid_up = up_lip[np.abs(tmpl[up_lip, 0]) < 0.008]
    mid_lo = lo_lip[np.abs(tmpl[lo_lip, 0]) < 0.008]
    lip_all = np.unique(np.concatenate([up_lip, lo_lip]))
    corner_l = lip_all[tmpl[lip_all, 0] * sign_l > np.percentile(tmpl[lip_all, 0] * sign_l, 90)]
    corner_r = lip_all[tmpl[lip_all, 0] * sign_l < np.percentile(tmpl[lip_all, 0] * sign_l, 10)]

    # Project only the small tracked subset of vertices (fast even for 500 frames!).
    tracked = np.unique(
        np.concatenate([brow_l, brow_r, brow_in, brow_out, lid_up, lid_lo, mid_up, mid_lo, corner_l, corner_r])
    )
    inv = np.full(len(tmpl), -1, dtype=np.int32)
    inv[tracked] = np.arange(len(tracked), dtype=np.int32)
    pts = tmpl[tracked][None] + np.einsum("ne,evc->nvc", exprs[:, :FACE_MODES], basis[:, tracked])

    def mean_y(ids):
        return pts[:, inv[ids], 1].mean(1)

    def mean_x(ids):
        return pts[:, inv[ids], 0].mean(1)

    # Determine vertical axis sign (+1 if brow_y > lip_y, else -1) so higher always means UP.
    up_sign = 1.0 if tmpl[brow_l, 1].mean() > tmpl[mid_lo, 1].mean() else -1.0
    bl = mean_y(brow_l) * up_sign
    br = mean_y(brow_r) * up_sign
    bi = mean_y(brow_in) * up_sign
    bo = mean_y(brow_out) * up_sign
    eye_open = (mean_y(lid_up) - mean_y(lid_lo)) * up_sign
    lip_gap = (mean_y(mid_up) - mean_y(mid_lo)) * up_sign
    corner_y = 0.5 * (mean_y(corner_l) + mean_y(corner_r)) * up_sign
    corner_w = (mean_x(corner_l) - mean_x(corner_r)) * sign_l
    return {
        "brow_l": bl,
        "brow_r": br,
        "brow": 0.5 * (bl + br),
        "brow_in_rel": bi - bo,
        "brow_asym": np.abs(bl - br),
        "eye_open": eye_open,
        "lip_gap": lip_gap,
        "smile": corner_y + 0.45 * corner_w,
    }


def extract_auto_video(video_path, gnm_path, models_dir, *, max_frames=220, threads=8, cuda=False, debug_dir=None):
    """Scan a single video with GLR+GMR, lock onto the main speaker, and pick neutral + 5 moods."""
    from predict_head import camera, regress

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        raise ValueError(f"Unreadable video: {video_path}")
    try:
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 25.0)
        indices = np.linspace(int(total * 0.02), int(total * 0.90), max_frames, dtype=int)
        samples = []
        for idx in indices:
            cap.set(cv2.CAP_PROP_POS_FRAMES, int(idx))
            ok, bgr = cap.read()
            if ok:
                samples.append((int(idx), int(idx) / fps, cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)))
    finally:
        cap.release()
    if len(samples) < 10:
        raise ValueError("Video yielded too few readable frames")

    print(f"Sampled {len(samples)} frames from {video_path.name} ({fps:.1f} fps)", flush=True)
    glr_model, gmr_model = _load_predictors(models_dir, threads=threads, cuda=cuda)

    h, w = samples[0][2].shape[:2]
    k = camera(w, h)
    # Wide landscape ROI covering center/left/right presenter positions.
    wide_box = glr_model.roi_from_points(np.array([[w * 0.14, h * 0.02], [w * 0.86, h * 0.82]], np.float32))
    valid_meta = []
    identities = []
    exprs = []
    sigmas = []
    for i, (fidx, sec, rgb) in enumerate(samples):
        if rgb.shape[:2] != (h, w):
            continue
        pts = glr_model.predict_from_image(rgb, roi=wide_box, refinement_steps=1)
        xy, sigma = pts.image_coordinates[0], pts.image_sigmas[0]
        med_s = float(np.median(sigma))
        if not np.isfinite(xy).all() or not np.isfinite(sigma).all() or med_s > 0.015 * min(h, w):
            continue
        try:
            est = regress(gmr_model, rgb, xy, sigma, k)
        except Exception:
            continue
        valid_meta.append((fidx, sec, rgb))
        identities.append(np.asarray(est["identity"], dtype=np.float32))
        exprs.append(np.asarray(est["expression"], dtype=np.float32))
        sigmas.append(med_s)
        if (i + 1) % 40 == 0 or i == len(samples) - 1:
            print(f"  Tracked {i + 1}/{len(samples)} (valid faces: {len(exprs)})", flush=True)

    if len(exprs) < 10:
        raise ValueError("Too few valid face detections in video")

    identities = np.stack(identities)
    exprs = np.stack(exprs)
    sigmas = np.asarray(sigmas)

    # Lock onto the main presenter via median identity distance (filters out any guest/B-roll faces).
    med_id = np.median(identities, axis=0)
    id_dist = np.linalg.norm(identities - med_id, axis=1)
    keep = id_dist <= np.percentile(id_dist, 80)
    print(f"Main speaker frames: {int(keep.sum())}/{len(exprs)}", flush=True)

    m = _measure_gnm_anatomy(exprs, gnm_path)
    open_eyes = keep & (m["eye_open"] >= np.percentile(m["eye_open"][keep], 35))
    closed_mouth = open_eyes & (m["lip_gap"] <= np.percentile(m["lip_gap"][open_eyes], 45))
    if closed_mouth.sum() < 5:
        closed_mouth = open_eyes

    # Neutral baseline: median of the 10 calmest closed-mouth frames closest to median expression.
    med_e = np.median(exprs[closed_mouth, :FACE_MODES], axis=0)
    calm_dist = np.linalg.norm(exprs[:, :FACE_MODES] - med_e, axis=1)
    calm_idx = np.flatnonzero(closed_mouth)[np.argsort(calm_dist[closed_mouth])[: min(10, int(closed_mouth.sum()))]]
    neutral_expr = np.median(exprs[calm_idx], axis=0).astype(np.float32)

    # Convert metrics to standardized deltas relative to neutral.
    def z_delta(key):
        base = float(np.median(m[key][calm_idx]))
        d = m[key] - base
        scale = float(np.std(d[open_eyes])) or 1e-6
        return d / scale

    z_brow = z_delta("brow")
    z_in = z_delta("brow_in_rel")
    z_asym = z_delta("brow_asym")
    z_eye = z_delta("eye_open")
    z_smile = z_delta("smile")
    lip_delta = m["lip_gap"] - float(np.median(m["lip_gap"][calm_idx]))

    calm_lip = open_eyes & (lip_delta <= 0.004)  # <= +4 mm mouth opening for clean idle
    if calm_lip.sum() < 5:
        calm_lip = open_eyes
    smile_lip = open_eyes & (lip_delta <= 0.008)
    if smile_lip.sum() < 5:
        smile_lip = open_eyes

    def pick(mask, score, name):
        cand = np.flatnonzero(mask)
        order = cand[np.argsort(-score[cand])]
        chosen = order[: min(3, len(order))]
        secs = [round(valid_meta[j][1], 1) for j in chosen]
        print(
            f"  Picked {name:10s} @ {secs}s "
            f"(brow={z_brow[chosen[0]]:+.2f}s, in={z_in[chosen[0]]:+.2f}s, eye={z_eye[chosen[0]]:+.2f}s, smile={z_smile[chosen[0]]:+.2f}s, gap={lip_delta[chosen[0]]*1000:+.1f}mm)",
            flush=True,
        )
        if debug_dir is not None:
            debug_dir.mkdir(parents=True, exist_ok=True)
            best_rgb = valid_meta[chosen[0]][2]
            cv2.imwrite(str(debug_dir / f"src_{name}.jpg"), cv2.cvtColor(best_rgb, cv2.COLOR_RGB2BGR))
        return exprs[chosen].mean(axis=0).astype(np.float32)

    if debug_dir is not None:
        debug_dir.mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(debug_dir / "src_neutral.jpg"), cv2.cvtColor(valid_meta[calm_idx[0]][2], cv2.COLOR_RGB2BGR))

    picked = {
        "thoughtful": pick(calm_lip, -1.2 * z_brow - 0.5 * z_smile - 0.3 * z_eye, "thoughtful"),
        "smile": pick(smile_lip, 1.4 * z_smile + 0.3 * z_brow, "smile"),
        "amazed": pick(calm_lip, 1.5 * z_brow + 0.7 * z_eye - 0.2 * np.abs(z_smile), "amazed"),
        "empathetic": pick(calm_lip, 1.4 * z_in - 0.4 * z_smile + 0.2 * z_brow, "empathetic"),
        "playful": pick(smile_lip, 1.1 * z_smile + 0.7 * z_brow + 0.7 * z_asym, "playful"),
    }
    return neutral_expr, picked


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True, help="StudioKopf model directory")
    parser.add_argument("--gnm", type=Path, required=True, help="Path to gnm_head.npz")
    parser.add_argument(
        "--models",
        type=Path,
        default=Path("/models"),
        help="Root directory containing glr-v4 and gmr-v4 (for photo/video inputs)",
    )
    parser.add_argument("--auto-video", type=Path, help="Single expressive video to auto-extract neutral + all 5 moods")
    parser.add_argument("--max-frames", type=int, default=220, help="Frames to sample for --auto-video")
    parser.add_argument("--debug-dir", type=Path, help="Optional directory to save chosen source frames")
    parser.add_argument("--cuda", action="store_true", help="Run GLR+GMR via JAX GPU backend")
    parser.add_argument("--neutral", type=Path, help="Neutral reference photo/video/.npz of the actor")
    for mood in MOOD_NAMES:
        parser.add_argument(f"--{mood}", type=Path, help=f"Actor photo/video/.npz for '{mood}'")
    parser.add_argument("--strength", type=float, default=1.0, help="Global scale multiplier (default 1.0)")
    parser.add_argument("--allow-open-mouth", action="store_true", help="Keep open-mouth jaw motion in idle moods")
    parser.add_argument("--update", action="store_true", help="Preserve existing slots in moods.safetensors")
    parser.add_argument("--threads", type=int, default=8)
    args = parser.parse_args()

    rig_align = align_gnm_to_rig(args.model, args.gnm)
    out_path = args.model / "moods.safetensors"

    idle_bank = np.zeros((len(MOOD_NAMES), 17821, 3), dtype=np.float32)
    speech_bank = np.zeros((len(MOOD_NAMES), 17821, 3), dtype=np.float32)
    active_mask = np.zeros((len(MOOD_NAMES),), dtype=np.uint8)

    if args.update and out_path.is_file():
        with safe_open(out_path, framework="np") as prev:
            if np.array_equal(prev.get_tensor("binding"), rig_align["binding"]):
                idle_bank[:] = prev.get_tensor("idle")
                speech_bank[:] = prev.get_tensor("speech")
                active_mask[:] = prev.get_tensor("active")

    if args.auto_video is not None:
        neutral_expr, extracted = extract_auto_video(
            args.auto_video,
            args.gnm,
            args.models,
            max_frames=args.max_frames,
            threads=args.threads,
            cuda=args.cuda,
            debug_dir=args.debug_dir,
        )
        for slot, mood in enumerate(MOOD_NAMES):
            delta_expr = extracted[mood] - neutral_expr
            idle_d, speech_d = expression_to_deltas(
                delta_expr,
                rig_align,
                strength=args.strength,
                keep_mouth_closed=not args.allow_open_mouth,
            )
            idle_bank[slot] = idle_d
            speech_bank[slot] = speech_d
            active_mask[slot] = 1
            peak_mm = float(np.linalg.norm(idle_d, axis=-1).max() * 1000.0)
            upper_mm = float(np.linalg.norm(speech_d, axis=-1).max() * 1000.0)
            print(f"  [{slot}] {mood:10s}: idle_max={peak_mm:.2f} mm, upper_max={upper_mm:.2f} mm", flush=True)
    else:
        if args.neutral is None:
            raise SystemExit("Provide either --auto-video or --neutral plus at least one mood input")
        provided = {m: getattr(args, m) for m in MOOD_NAMES if getattr(args, m) is not None}
        if not provided:
            raise SystemExit("Provide at least one mood input: --thoughtful, --smile, --amazed, --empathetic, --playful")

        needs_predictor = any(p.suffix.lower() != ".npz" for p in (args.neutral, *provided.values()))
        glr_model = gmr_model = None
        if needs_predictor:
            print("Loading Google GLR-Large + GMR predictors...", flush=True)
            glr_model, gmr_model = _load_predictors(args.models, threads=args.threads, cuda=args.cuda)

        neutral_expr = _track_expression(args.neutral, glr_model, gmr_model)
        print(f"Tracked neutral baseline ({args.neutral.name}), ||expr||={np.linalg.norm(neutral_expr):.2f}", flush=True)

        for slot, mood in enumerate(MOOD_NAMES):
            src = provided.get(mood)
            if src is None:
                continue
            mood_expr = _track_expression(src, glr_model, gmr_model, neutral_expr=neutral_expr)
            delta_expr = mood_expr - neutral_expr
            idle_d, speech_d = expression_to_deltas(
                delta_expr,
                rig_align,
                strength=args.strength,
                keep_mouth_closed=not args.allow_open_mouth,
            )
            idle_bank[slot] = idle_d
            speech_bank[slot] = speech_d
            active_mask[slot] = 1
            peak_mm = float(np.linalg.norm(idle_d, axis=-1).max() * 1000.0)
            upper_mm = float(np.linalg.norm(speech_d, axis=-1).max() * 1000.0)
            print(
                f"  [{slot}] {mood:10s} <- {src.name}: idle_max={peak_mm:.2f} mm, upper_max={upper_mm:.2f} mm",
                flush=True,
            )

    save_file(
        {
            "idle": idle_bank,
            "speech": speech_bank,
            "active": active_mask,
            "binding": np.asarray(rig_align["binding"], dtype=np.uint8),
        },
        str(out_path),
    )
    print(f"Saved {out_path} (active slots: {[MOOD_NAMES[i] for i in range(len(MOOD_NAMES)) if active_mask[i]]})", flush=True)


if __name__ == "__main__":
    main()
