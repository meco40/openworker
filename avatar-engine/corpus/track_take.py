"""Track Take1 clips into the fixed studio-v2 GNM identity (corpus phase 2).

Runs in betaclaw-gnm:tracker via avatar-engine/corpus/track.ps1. /engine is
avatar-engine/gnm-head (imported unchanged), /corpus this folder. Per clip:
GLR landmarks, GMR pose and camera, then fit_sequence with the studio-v2
identity. Differences to predict_head.py and tracks.py: no receipt, no role
names, and a frame without usable landmarks copies its last good neighbour
with near-zero fitter weight instead of aborting the clip.
"""

import argparse
import gc
import hashlib
import json
import traceback
from pathlib import Path

import cv2
import numpy as np
from gnm.shape import gnm_common
from safetensors import safe_open
from safetensors.numpy import save

from fit_head import fit_sequence, load_head
from head_regions import face_regions
from mesh_overlay import render_overlay, reprojection
from model_cache import GLR, GMR, HEAD, verify
from predict_head import camera, detect, regress

TAKE = Path("/take")
MODELS = Path("/models")
IDENTITY = Path("/identity/identity.safetensors")
OUT = Path("/output")
MISSING_SIGMA = 1e4  # px: fitter weight ~5e-9, still positive, outside all statistics
MIN_VALID = 0.8  # below this share of frames with landmarks a clip is not fitted
FRONT = np.array([0.0, 0.0, -1.0])  # rest facing direction; the studio front photo gives ~0 deg


def sha256(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def frames(path):
    cap = cv2.VideoCapture(str(path))
    try:
        if not cap.isOpened() or abs(cap.get(cv2.CAP_PROP_FPS) - 24.0) > 0.001:
            raise ValueError(f"{path.name}: expected 24 FPS")
        while True:
            ok, bgr = cap.read()
            if not ok:
                return
            yield cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    finally:
        cap.release()


def locate(glr, rgb, prior):
    """Landmarks tracked from the last good frame, else a fresh search. None if both fail."""
    for guess in (prior, None) if prior is not None else (None,):
        try:
            return detect(glr, rgb, guess)
        except (ValueError, FloatingPointError, IndexError):
            continue
    return None


def glr_pass(glr, path):
    rows, prior, size = [], None, None
    for rgb in frames(path):
        h, w = rgb.shape[:2]
        if size is None:
            size = (w, h)
        elif (w, h) != size:
            raise ValueError(f"{path.name}: changed image dimensions")
        found = locate(glr, rgb, prior)
        rows.append(found)
        if found is not None:
            prior = found[0]
        if len(rows) % 100 == 0:
            print("GLR", path.stem, len(rows), "frames", flush=True)
    if not rows:
        raise ValueError(f"{path.name}: no frames")
    return rows, size


def gmr_pass(gmr, path, glr_rows, size):
    k = camera(*size)
    rows = []
    for i, rgb in enumerate(frames(path)):
        if i >= len(glr_rows):
            raise ValueError(f"{path.name}: more frames than in the first pass")
        found = None
        if glr_rows[i] is not None:
            try:
                found = regress(gmr, rgb, *glr_rows[i], k)
            except (ValueError, FloatingPointError):
                found = None
        rows.append(found)
        if (i + 1) % 100 == 0:
            print("GMR", path.stem, i + 1, "frames", flush=True)
    if len(rows) != len(glr_rows):
        raise ValueError(f"{path.name}: frame count changed between passes")
    return rows


def source_index(ok):
    """Frame i copies its last good frame; a leading gap copies the first good one."""
    last = np.maximum.accumulate(np.where(ok, np.arange(len(ok)), -1))
    return np.where(last >= 0, last, np.flatnonzero(ok)[0])


def assemble(glr_rows, gmr_rows, size):
    ok = np.array([row is not None for row in gmr_rows])
    if not ok.any():
        raise ValueError("no frame with landmarks")
    src = source_index(ok)
    pred = {
        key: np.stack([gmr_rows[j][key] for j in src]).astype(np.float32)
        for key in ("identity", "expression", "rotations", "translation")
    }
    pred["xy"] = np.stack([glr_rows[j][0] for j in src]).astype(np.float32)
    sigma = np.stack([glr_rows[j][1] for j in src]).astype(np.float32)
    sigma[~ok] = MISSING_SIGMA
    pred["sigma"] = sigma
    pred["K"] = np.repeat(camera(*size)[None], len(src), axis=0)
    pred["size"] = np.array(size, np.int32)
    return pred, ok


def landmark_error(fit, glr):
    uvz = fit["vertices"][:, glr] @ fit["K"].swapaxes(-1, -2)
    uv = uvz[..., :2] / uvz[..., 2:]
    return np.linalg.norm(uv - fit["xy"], axis=-1)


def head_angles(rotations):
    """Head joint only, relative to the rest pose. Studio photos: front ~0, left45 ~-20, right45 ~+21."""
    matrices = np.asarray(
        gnm_common.axis_angle_to_rotation_matrix(np.asarray(rotations[:, 1], np.float64)),
        np.float64,
    )
    forward = matrices @ FRONT
    yaw = np.degrees(np.arctan2(forward[:, 0], -forward[:, 2]))
    pitch = -np.degrees(np.arctan2(forward[:, 1], -forward[:, 2]))
    return yaw, pitch


def longest_run(flags):
    best = run = 0
    for flag in flags:
        run = run + 1 if flag else 0
        best = max(best, run)
    return int(best)


def fit_and_write(name, path, pred, ok, head, identity, regions, tongue, overlay):
    if ok.mean() < MIN_VALID:
        raise ValueError(f"only {ok.mean():.0%} of frames have landmarks")
    fit = fit_sequence(head, pred, identity)
    fit["regions"] = regions
    glr = head._glr_indices
    vertices = fit["vertices"]
    upper = head.vertex_group_mask("upper_teeth_and_gums")
    lower = head.vertex_group_mask("lower_teeth_and_gums")
    yaw, pitch = head_angles(fit["rotations"])
    jaw = np.linalg.norm(vertices[:, lower].mean(axis=1) - vertices[:, upper].mean(axis=1), axis=-1)
    tongue_norm = np.linalg.norm(fit["expression"][:, tongue], axis=-1)
    frame_px = np.median(landmark_error(fit, glr), axis=1)

    sub = {key: fit[key][ok] for key in ("vertices", "K", "xy", "sigma")}
    sub["size"] = fit["size"]
    width, height = pred["size"].tolist()
    focal = float(pred["K"][0, 0, 0])
    xy = fit["xy"][ok]
    span = xy.max(axis=1) - xy.min(axis=1)
    centre = (xy.max(axis=1) + xy.min(axis=1)) / 2
    step = np.abs((np.diff(yaw) + 180.0) % 360.0 - 180.0)
    pair = ok[1:] & ok[:-1]
    source = sha256(path)
    stats = {
        "clip": name,
        "source_sha256": source,
        "frames": int(len(ok)),
        "valid_frames": int(ok.sum()),
        "missing_frames": int((~ok).sum()),
        "longest_missing_run": longest_run(~ok),
        "size": [width, height],
        "fps": 24,
        "focal_px": focal,
        "fov_x_deg": float(np.degrees(2 * np.arctan(width / (2 * focal)))),
        "reprojection": reprojection(sub, glr),
        "frame_median_px": {
            "p50": float(np.percentile(frame_px[ok], 50)),
            "p95": float(np.percentile(frame_px[ok], 95)),
        },
        "yaw_step_max_deg": float(step[pair].max()) if pair.any() else 0.0,
        "yaw_steps_over_8deg": int((step[pair] > 8).sum()),
        "face_box_px": {
            "width": float(np.median(span[:, 0])),
            "height": float(np.median(span[:, 1])),
            "cx": float(np.median(centre[:, 0])),
            "cy": float(np.median(centre[:, 1])),
        },
    }
    out = OUT / name
    out.mkdir()  # refuses an existing clip folder, a finished track is never overwritten
    data = {
        key: fit[key]
        for key in ("xy", "sigma", "K", "size", "identity", "expression", "rotations",
                    "translation", "vertices", "triangles", "regions")
    }
    data["valid"] = ok.astype(np.uint8)
    meta = {
        "clip": name,
        "source": source,
        "identity": sha256(IDENTITY),
        "frames": str(len(ok)),
        "valid": str(int(ok.sum())),
        "size": f"{width}x{height}",
        "fps": "24",
    }
    with (out / "fit.safetensors").open("xb") as f:
        f.write(save({k: np.ascontiguousarray(v) for k, v in data.items()}, metadata=meta))
    np.savez(
        out / "derived.npz",
        yaw_deg=yaw,
        pitch_deg=pitch,
        jaw_gap_m=jaw,
        tongue_norm=tongue_norm,
        frame_px=frame_px,
        valid=ok,
    )
    with (out / "reprojection.json").open("x") as f:
        json.dump(stats, f, allow_nan=False, indent=2)
    print("Saved", name, "valid", int(ok.sum()), "of", len(ok), flush=True)
    if overlay:
        try:  # QA only: the fit above is complete even if the render fails
            render_overlay(path, fit, out / "overlay.mp4", regions)
        except Exception as error:  # noqa: BLE001
            print("OVERLAY FAILED", name, error, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("clips", nargs="+")
    parser.add_argument("--overlay", action="store_true", help="also render overlay.mp4 (slow, QA)")
    parser.add_argument(
        "--overlay-only", action="store_true",
        help="render overlay.mp4 for finished tracks, no GPU and no new fit",
    )
    args = parser.parse_args()
    cv2.setNumThreads(1)
    paths = {}
    for name in args.clips:
        path = TAKE / f"{name}.mp4"
        if not path.is_file():
            raise FileNotFoundError(path)
        if not args.overlay_only and (OUT / name).exists():
            raise FileExistsError(OUT / name)
        paths[name] = path

    if args.overlay_only:
        for name, path in paths.items():
            with safe_open(OUT / name / "fit.safetensors", framework="numpy") as f:
                fit = {key: f.get_tensor(key) for key in ("vertices", "K", "size", "triangles", "regions")}
            render_overlay(path, fit, OUT / name / "overlay.mp4", fit["regions"])
            print("Overlay", name, flush=True)
        return

    import jax
    from gnm.prediction.predictors import gmr, landmarks
    from jax_regressors import PinnedJax

    if jax.default_backend() != "gpu":
        raise RuntimeError("Tracking needs a JAX GPU device")
    for folder in (GLR, GMR):
        verify(MODELS / folder / "metadata.json", folder + "/metadata.json")
    options = {"backend_cls": PinnedJax}
    errors = {}

    def record(name, stage, error):
        errors[name] = f"{stage}: {error}"
        print("FAILED", name, stage, error, flush=True)
        traceback.print_exc()

    # One model resident at a time, as in predict_head.py.
    glr = landmarks.LandmarkModel.from_custom_dir(MODELS / GLR, **options)
    detections = {}
    for name, path in paths.items():
        try:
            detections[name] = glr_pass(glr, path)
        except Exception as error:  # noqa: BLE001 - recorded per clip, other clips go on
            record(name, "GLR", error)
    del glr
    jax.clear_caches()
    gc.collect()

    model = gmr.GMRModel.from_custom_dir(
        MODELS / GMR, signature="inference_with_camera_to_image", **options
    )
    poses = {}
    for name, (glr_rows, size) in detections.items():
        try:
            poses[name] = (gmr_pass(model, paths[name], glr_rows, size), glr_rows, size)
        except Exception as error:  # noqa: BLE001
            record(name, "GMR", error)
    del model
    jax.clear_caches()
    gc.collect()

    verify(MODELS / HEAD, HEAD)
    head = load_head(MODELS / HEAD)
    regions = face_regions(head, head._glr_indices)
    if set(np.unique(regions).tolist()) != set(range(7)):
        raise ValueError("Incomplete GNM regions")
    with safe_open(IDENTITY, framework="numpy") as f:
        identity = f.get_tensor("identity").astype(np.float32)
    if identity.shape != (253,) or not np.isfinite(identity).all():
        raise ValueError("Invalid identity")
    names = np.load(MODELS / HEAD, allow_pickle=False)["expression_names"].tolist()
    tongue = np.array([i for i, n in enumerate(names) if n.startswith("tongue")])
    if len(tongue) != 32:
        raise ValueError("Expected 32 tongue expression components")

    for name, (gmr_rows, glr_rows, size) in poses.items():
        try:
            pred, ok = assemble(glr_rows, gmr_rows, size)
            fit_and_write(name, paths[name], pred, ok, head, identity, regions, tongue, args.overlay)
        except Exception as error:  # noqa: BLE001
            record(name, "fit", error)

    if errors:
        with (OUT / "errors.log").open("a") as f:
            for name, text in errors.items():
                f.write(json.dumps({"clip": name, "error": text}) + "\n")
        raise SystemExit(f"{len(errors)} clip(s) failed, see errors.log")


if __name__ == "__main__":
    main()
