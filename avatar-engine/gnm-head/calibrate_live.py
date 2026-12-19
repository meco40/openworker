"""Build the view-dependent Studio v2 shell and the camera-to-GNM regressor."""

import cv2 as cv
import numpy as np
import torch
from safetensors.torch import save_file
from torch.nn import functional as F

from camera_rig import Landmarks, StudioMotion, descriptor, fit_camera
from live_shell import avg, tensor


def refine(a, b, flow, step=4, window=11):
    h, w = a.shape
    p = (
        np.mgrid[:h:step, :w:step][::-1].transpose(1, 2, 0).copy().astype("f")
        + (step - 1) / 2.0
    )
    s = p.shape
    initial = cv.resize(flow, (w // step, h // step))
    q, v, _ = cv.calcOpticalFlowPyrLK(
        a,
        b,
        p.reshape(-1, 2),
        (p + initial).reshape(-1, 2),
        winSize=(window, window),
        maxLevel=0,
        criteria=(3, 5, 0.03),
        flags=cv.OPTFLOW_USE_INITIAL_FLOW,
        minEigThreshold=0.00005,
    )
    d = q.reshape(s) - p - initial
    good = v.reshape(s[:2]) > 0
    d[~good] = 0
    conf = np.minimum(1, 2 / (np.linalg.norm(d, axis=2, keepdims=True) + 0.001))
    return initial + cv.GaussianBlur(d * conf, (3, 3), 0.55)


def atlas(frames):
    camera = StudioMotion(cv.cvtColor(frames[0], cv.COLOR_BGR2GRAY))
    y, x = torch.meshgrid(
        torch.arange(1280, device="cuda"),
        torch.arange(720, device="cuda"),
        indexing="ij",
    )
    grid = torch.stack([x, y], 2).float() + 0.5
    scale = tensor([360, 640])
    aligned = []
    for bgr in frames:
        gray = cv.cvtColor(bgr, cv.COLOR_BGR2GRAY)
        flow = camera(gray)
        fine = tensor(refine(camera.base, gray, flow, 8))
        uv = F.interpolate(
            fine.permute(2, 0, 1)[None],
            (1280, 720),
            mode="bilinear",
            align_corners=False,
        )[0].permute(1, 2, 0)
        rgb = tensor(bgr[:, :, ::-1].copy()).permute(2, 0, 1) / 255
        sample = F.grid_sample(
            rgb[None],
            ((grid + uv) / scale - 1)[None],
            padding_mode="border",
            align_corners=False,
        )
        aligned.append(sample[0].half())
    target = torch.stack(aligned)
    del aligned
    # Downweight inconsistent views and occlusions without erasing fine curls.
    mean = target.mean(0, dtype=torch.float32)
    for _ in range(3):
        wt = torch.zeros_like(mean[:1])
        accum = torch.zeros_like(mean)
        for batch in target.split(12):
            c = batch.float()
            w = (1 + ((c - mean).mean(1, keepdim=True) * 26).square()).reciprocal()
            accum += (c * w).sum(0)
            wt += w.sum(0)
        mean = accum / wt
    return (mean + 0.49 * (mean - avg(mean, 5))).permute(1, 2, 0).clamp(0, 1)


def surface(verts, k, tri, r, rig):
    v = verts
    K = k
    eyes = v[np.unique(tri[r == 1])]
    z = np.percentile(eyes[:, 2], 35)
    center = eyes.mean(0) @ K.T
    cy = center[1] / center[2]
    allpix = np.mgrid[:320, :180].transpose(1, 2, 0)[:, :, ::-1].astype("f") * 4 + 1.5
    y = allpix[..., 1]
    # Approximate hair depth from the cap and visible GNM vertices.
    head = v[:17821]
    uv = head @ K.T
    ij = np.rint((uv[:, :2] / uv[:, 2:] - 1.5) / 4).astype(int).clip(0, [179, 319])
    depth = np.ones((320, 180), "f") * 2
    np.minimum.at(depth, (ij[:, 1], ij[:, 0]), head[:, 2])
    near = cv.erode(depth, np.ones((9, 9), "uint8"))
    d, w, l = rig
    base = z + 0.053 + 0.08 * d
    mask = (near < 2).astype("f") * np.clip((715 - y) / 160, 0, 1)
    cover = cv.GaussianBlur(mask, (0, 0), 3.0)
    layer = cv.GaussianBlur(near * mask, (0, 0), 3.0)
    depth = (base * (1 - cover) + layer + 0.014 * cover).astype("f")
    weight = (1 - np.clip((y - cy - 100) / 290, 0, 1) * (1 - w)).astype("f")
    lag = (l * np.clip((y - cy - 80) / 250, 0, 1)).astype("f")
    p = np.concatenate([allpix, np.ones_like(depth[..., None])], 2) @ np.linalg.inv(K).T
    return (
        np.concatenate([p * depth[..., None], np.ones_like(depth[..., None])], 2),
        weight[..., None],
        lag[..., None],
    )


def portrait_crop(bgr):
    h, w = bgr.shape[:2]
    scale = max(720 / w, 1280 / h)
    resized = cv.resize(bgr, None, fx=scale, fy=scale, interpolation=cv.INTER_CUBIC)
    x, y = (resized.shape[1] - 720) // 2, (resized.shape[0] - 1280) // 2
    crop = resized[y : y + 1280, x : x + 720]
    return crop, scale


def portrait_view(bgr, vertices, camera, k):
    """Match the live portrait crop and reproject its texture onto the reference head."""
    h, w = bgr.shape[:2]
    if (
        not np.allclose(
            camera, [[max(w, h), 0, w / 2], [0, max(w, h), h / 2], [0, 0, 1]]
        )
        or not np.isfinite(vertices).all()
        or vertices[:, 2].min() <= 0
    ):
        raise ValueError("Invalid reference camera or vertices")
    crop, scale = portrait_crop(bgr)
    # The profile supplies colour and ear geometry at half resolution.
    thumb = cv.resize(crop, (360, 640), interpolation=cv.INTER_AREA)
    rgb = cv.cvtColor(
        cv.resize(thumb, (720, 1280), interpolation=cv.INTER_CUBIC), cv.COLOR_BGR2RGB
    )
    v = vertices.copy()
    v[:, 2] *= k[0, 0] / (camera[0, 0] * scale)
    return rgb, v


def backdrop(views, mattes):
    bins = []
    for bgr, mask in zip(views, mattes):
        sample = bgr[::8, ::8, ::-1].astype("f")
        sample[mask[::8, ::8] > 30] = np.nan
        bins.append(sample)
    h = 1280
    data = np.stack(bins).reshape(len(bins), h // 64, 8, 90, 3)
    sides = []
    for sl in (slice(0, 32), slice(-32, None)):
        x = data[:, :, :, sl].transpose(1, 0, 2, 3, 4).reshape(h // 64, -1, 3)
        visible = np.isfinite(x[:, :, 0]).sum(1) > 30
        med = np.nanmedian(x[visible], axis=1)
        ramp = np.stack(
            [
                np.interp(np.arange(h), np.nonzero(visible)[0] * 64 + 31.5, c)
                for c in med.T
            ],
            1,
        )
        sides.append(ramp)
    return np.stack(sides, axis=1).astype("f") / 255


def cluster(x, n):
    ids = [0]
    dist = np.mean((x - x[0]) ** 2, axis=1)
    for _ in range(1, n):
        j = dist.argmax()
        ids.append(j)
        dist = np.minimum(dist, np.mean((x - x[j]) ** 2, axis=1))
    return np.array(sorted(ids))


def read_frames(path, stop, step):
    cap = cv.VideoCapture(str(path))
    try:
        if not cap.isOpened() or abs(cap.get(cv.CAP_PROP_FPS) - 24) > 0.001:
            raise ValueError(f"Expected 24 fps video: {path.name}")
        frames = []
        for i in range(stop):
            ok, bgr = cap.read()
            if not ok or bgr.shape != (1280, 720, 3):
                raise ValueError(f"Missing or wrong-sized frame {i} of {path.name}")
            if not i % step:
                frames.append(bgr)
        return frames
    finally:
        cap.release()


@torch.inference_mode()
def calibrate(root, clips, topology, k, skin, hair, mask, photos=()):
    rig = np.load(hair, allow_pickle=False)
    if rig.shape != (3, 320, 180) or not np.isfinite(rig).all():
        raise ValueError("Invalid hair calibration")
    driver = Landmarks(root / "face_landmarker.task")
    landmarks = []
    vertices = []
    try:
        for images, v in clips.values():
            for image, verts in zip(images, v, strict=True):
                p = driver.detect(cv.cvtColor(image, cv.COLOR_BGR2GRAY))
                if p is not None:
                    landmarks.append(p)
                    vertices.append(verts)
    finally:
        driver.detector.close()
    if len(landmarks) < 48:
        raise ValueError("Not enough detected faces")
    data = fit_camera(np.stack(landmarks), np.stack(vertices), k)
    images, v = clips["turns"]
    masks = read_frames(mask, len(images) * 4, 4)
    data["background"] = backdrop(images, [m[..., 0] for m in masks])
    data.update(k=k, skin=skin)
    desc = np.stack(
        [descriptor(cv.cvtColor(frame, cv.COLOR_BGR2GRAY)) for frame in images]
    )
    centers = cluster(desc, 24)
    if len(set(centers)) < 24:
        raise ValueError("Missing head turns")
    colors = []
    anchors = []
    for c in centers:
        near = np.argsort(np.mean((desc - desc[c]) ** 2, axis=1))[:9]
        colors.append(atlas([images[i] for i in near]))
        anchors.append(v[c])
    # Keep the frontal speech anchor last for the neutral pose and nose tip.
    for rgb, vertices in photos:
        colors.append(tensor(rgb) / 255)
        anchors.append(vertices)
    data["photo"] = np.array([False] * len(centers) + [True] * len(photos) + [False])
    # The frontal speech take has a different crop, collar and hair placement.
    speech, front = clips["speech"]
    colors.append(atlas(speech[::4]))
    anchors.append(front[0])
    data["anchors"] = np.stack(anchors)
    color = (torch.stack(colors) * 255).round().byte().cpu().numpy()
    data["color"] = color.reshape(len(color), -1, 3)
    data["bank"] = np.vstack(
        [
            desc[centers],
            *(
                descriptor(cv.cvtColor(c, cv.COLOR_RGB2GRAY))
                for c in color[len(centers) :]
            ),
        ]
    )
    points, weight, lag = zip(*(surface(a, k, *topology, rig) for a in anchors))
    data.update(points=np.stack(points), weight=np.stack(weight), lag=np.stack(lag))
    result = {
        name: torch.from_numpy(value).contiguous() for name, value in data.items()
    }
    if not all(t.isfinite().all() for t in result.values()):
        raise ValueError("Nonfinite calibration")
    save_file(result, root / "live.safetensors")
