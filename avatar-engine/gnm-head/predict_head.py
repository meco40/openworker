"""Run GLR-Large and GMR on original studio pixels inside the offline tracker."""

import argparse
import hashlib
import json
import time
from pathlib import Path

import cv2
import numpy as np
from fit_head import _validate
from model_cache import GLR, GMR, cache

VIDEOS = ("speech", "turns", "idle_expr")
PHOTOS = ("front", "left45", "right45", "portrait_34", "smile_teeth", "frown")
LEARNING = (*PHOTOS, *VIDEOS)
MODELS = Path("/models")


def sources(receipt, roles):
    if not roles or len(set(roles)) != len(roles):
        raise ValueError("Provide unique roles")
    if set(roles) - set(LEARNING) and roles != ["holdout"]:
        raise ValueError("Separate holdout from learning")
    data = json.loads(receipt.read_text("utf-8"))
    src = data["sources"]
    photos = {Path(p["file"]).stem: p for p in src["photos"]}
    if (
        data["draft"]
        or len(src["photos"]) != 6
        or set(photos) != set(PHOTOS)
        or set(src["clips"]) != {*VIDEOS, "holdout"}
    ):
        raise ValueError("Expected the checked studio set")
    items = {**photos, **src["clips"]}
    if len({item["sha256"] for item in items.values()}) != len(items):
        raise ValueError("Duplicate input")
    for role in roles:
        item = items[role]
        ext = ".png" if role in photos else ".mp4"
        if item["file"] != role + ext:
            raise ValueError("Unexpected filename")
        path = Path("/capture") / item["file"]
        with path.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != item["sha256"]:
                raise ValueError(f"{role}: capture changed")
        yield role, path, item


def images(path, item):
    if path.suffix == ".png":
        image = cv2.imread(str(path))
        if image is None:
            raise ValueError(f"Unreadable {path.name}")
        yield cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
        return
    cap = cv2.VideoCapture(str(path))
    try:
        if not cap.isOpened() or abs(cap.get(cv2.CAP_PROP_FPS) - item["fps"]) > 0.001:
            raise ValueError(f"{path.name}: FPS mismatch")
        count = 0
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            count += 1
            yield cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        if count != round(item["durationSeconds"] * item["fps"]):
            raise ValueError(f"{path.name}: incomplete source video")
    finally:
        cap.release()


def camera(width, height):
    # IntrinsicsFromImageSizeProcessor defaults for an uncalibrated source.
    f = max(width, height)
    return np.array([[f, 0, width / 2], [0, f, height / 2], [0, 0, 1]], np.float32)


def studio_roi(model, width, height):
    # Single chest-up subject. Refine the initial square on the current image.
    side = min(width, height)
    y = 0 if height / width > 1.5 else (height - side) / 2
    corners = np.array(
        [[(width - side) / 2, y], [(width + side) / 2, y + side]], np.float32
    )
    return model.roi_from_points(corners)


def detect(glr, rgb, prior):
    h, w = rgb.shape[:2]
    box = studio_roi(glr, w, h) if prior is None else glr.roi_from_points(prior)
    points = glr.predict_from_image(rgb, roi=box, refinement_steps=int(prior is None))
    # Tongue indices are interleaved. Test the median across the whole GLR set.
    if prior is not None and np.median(points.image_sigmas) > 0.02 * min(h, w):
        points = glr.predict_from_image(
            rgb, roi=studio_roi(glr, w, h), refinement_steps=1
        )
    xy, sigma = points.image_coordinates[0], points.image_sigmas[0]
    if np.any(sigma <= 0) or not np.isfinite(sigma).all() or not np.isfinite(xy).all():
        raise ValueError("Invalid landmark regression")
    return xy, sigma


def regress(gmr, rgb, xy, sigma, k):
    from gnm.prediction.predictors.core.camera import PinholeIntrinsics

    h, w = rgb.shape[:2]
    valid = np.all((xy >= 0) & (xy < (w, h)), axis=-1)
    if valid.sum() < len(valid) // 2 + 1:
        raise ValueError("Facial landmarks outside the studio frame")
    rois = [gmr.roi_from_points(xy, mask=valid)]
    intrinsics = PinholeIntrinsics(camera_to_image=k[None]).crop(rois)
    estimate = gmr.predict_from_rois([rgb], rois, camera_to_image=intrinsics)
    return {
        "xy": xy,
        "sigma": sigma,
        "K": k,
        "identity": estimate.identity[0],
        "expression": estimate.expression[0],
        "rotations": estimate.rotations[0],
        "translation": estimate.translation[0],
    }


def landmarks_for(glr, role, path, item):
    rows = []
    start = time.monotonic()
    for i, rgb in enumerate(images(path, item)):
        if (item["width"], item["height"]) != rgb.shape[:2][::-1]:
            raise ValueError(f"{role}: changed image dimensions")
        rows.append(detect(glr, rgb, rows[-1][0] if rows else None))
        if i == 0 or (i + 1) % 50 == 0:
            print(
                "GLR",
                role,
                i + 1,
                "frames",
                round(time.monotonic() - start, 2),
                "s",
                flush=True,
            )
    return rows


def predict(gmr, role, path, item, output, landmarks):
    size = np.array([item["width"], item["height"]], np.int32)
    k = camera(*size)
    rows = []
    start = time.monotonic()
    for i, (rgb, points) in enumerate(zip(images(path, item), landmarks, strict=True)):
        if tuple(size) != rgb.shape[:2][::-1]:
            raise ValueError(f"{role}: changed image dimensions")
        rows.append(regress(gmr, rgb, *points, k))
        if i == 0 or (i + 1) % 25 == 0:
            print(
                "GMR",
                role,
                i + 1,
                "frames",
                round(time.monotonic() - start, 2),
                "s",
                flush=True,
            )
    data = {key: np.stack([r[key] for r in rows]).astype(np.float32) for key in rows[0]}
    data.update(size=size, source=np.array(item["sha256"]))
    count = _validate(data)
    if role == "holdout" and count < 384:
        raise ValueError("Incomplete 24 FPS holdout")
    target = output / (role + ".npz")
    with target.open("xb") as f:
        np.savez(f, **data)
    print(
        "Saved",
        role,
        count,
        "median sigma",
        float(np.median(data["sigma"])),
        flush=True,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("roles", nargs="+", choices=(*LEARNING, "holdout"))
    parser.add_argument("--threads", type=int, default=8)
    parser.add_argument("--cuda", action="store_true")
    args = parser.parse_args()
    cv2.setNumThreads(1)
    inputs = list(sources(Path("/receipt.json"), args.roles))
    from gnm.prediction.predictors import gmr, landmarks

    if args.cuda:
        import gc

        import jax
        from jax_regressors import PinnedJax
        from model_cache import verify

        if jax.default_backend() != "gpu":
            raise RuntimeError("CUDA prediction needs a JAX GPU device")
        for folder in (GLR, GMR):
            verify(MODELS / folder / "metadata.json", folder + "/metadata.json")
        options = {"backend_cls": PinnedJax}
    else:
        from gnm.prediction.predictors.backends.tflite import TFLiteOptions

        cache(MODELS)
        options = {"backend_options": TFLiteOptions(num_threads=args.threads)}

    # Keep only one model resident. The second pass decodes the original frames.
    glr = landmarks.LandmarkModel.from_custom_dir(MODELS / GLR, **options)
    points = {role: landmarks_for(glr, role, path, item) for role, path, item in inputs}
    del glr
    if args.cuda:
        jax.clear_caches()
        gc.collect()
    mesh = gmr.GMRModel.from_custom_dir(
        MODELS / GMR, signature="inference_with_camera_to_image", **options
    )
    for role, path, item in inputs:
        predict(mesh, role, path, item, Path("/output"), points[role])


if __name__ == "__main__":
    main()
