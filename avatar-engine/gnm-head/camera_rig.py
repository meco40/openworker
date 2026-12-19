"""Single-person studio tracking. Pixel coordinates refer to the 720 x 1280 portrait."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256

import cv2 as cv
import numpy as np

from rig_motion import _poses

INNER_LIP = [
    78,
    191,
    80,
    81,
    82,
    13,
    312,
    311,
    310,
    415,
    308,
    324,
    318,
    402,
    317,
    14,
    87,
    178,
    88,
    95,
]


class StudioMotion:
    def __init__(self, gray, *, live=False):
        self.base = gray
        self.dis = cv.DISOpticalFlow.create(cv.DISOPTICAL_FLOW_PRESET_FAST)
        # Live tracking has a full-resolution CUDA refinement pass after DIS.
        self.dis.setFinestScale(2 if live else 1)
        self.dis.setGradientDescentIterations(14 if live else 16)
        self.dis.setVariationalRefinementIterations(2 if live else 3)

    def __call__(self, b):
        coarse = self.dis.calc(self.base, b, None)
        return cv.resize(coarse, (90, 160), interpolation=cv.INTER_AREA)


def descriptor(gray):
    tile = cv.resize(gray, (45, 80), interpolation=cv.INTER_AREA).astype("f")
    return ((tile - tile.mean()) / max(8, tile.std())).ravel()


def select_view(bank, gray, last, photos=None):
    diff = ((bank - descriptor(gray)) ** 2).reshape(-1, 80, 45)
    # Include the crown and outer shoulders so the hair can follow the same head pose differently.
    score = diff.mean((1, 2)) + 0.39 * diff[:, :13].mean((1, 2))
    score += 0.27 * (diff[:, 37:60, :8].mean((1, 2)) + diff[:, 37:60, -8:].mean((1, 2)))
    # Still photographs can have a different white balance. Break close ties in favour of video.
    if photos is not None:
        score[photos] *= 1.18
    if last is not None:
        score[last] *= 0.92
    return int(score.argmin())


def features(points):
    origin = points[:, :468].mean(1, keepdims=True)
    scale = (
        np.linalg.norm(points[:, :468] - origin, axis=2).mean(1, keepdims=True)[
            :, :, None
        ]
        / 100
    )
    if not np.isfinite(points).all() or scale.min() < 1e-4:
        raise ValueError("Degenerate face landmarks")
    p = (points - origin) / scale

    def gap(a, b):
        return np.linalg.norm(p[:, a] - p[:, b], axis=1)

    lid = np.mean([gap(159, 145), gap(386, 374), gap(158, 153), gap(385, 380)], 0)
    return (
        np.column_stack((p.reshape(len(p), -1), 8 * lid, 8 * gap(13, 14))),
        origin,
        scale,
    )


def kernel(x, ref, norms):
    d2 = (x * x).sum(1, keepdims=True) + norms - 2 * (x @ ref.T)
    return 10000 * np.exp(-d2.clip(min=0) / 300000)


def fit_camera(points, vertices, k):
    x, origin, scale = features(points)
    x = x.astype("d")
    center = x.mean(0)
    x -= center
    z = vertices[:, :, 2:]
    uv = (vertices @ k.T)[:, :, :2] / z
    y = np.concatenate(((uv - origin) / scale, z * scale * 1000), 2).reshape(len(x), -1)
    mean = y.mean(0)
    y -= mean
    modes = np.linalg.eigh((y @ y.T).astype("d"))[1][:, -48:]
    # Reduce jaw influence on the skull. The radial term restores local expression detail.
    w = np.where(points[0, :, 1] < points[0, 2, 1], 1.0, 0.45)
    w = np.r_[np.repeat(w, 2), 1.0, 1.0]
    norms = (x * x).sum(1)
    gram = (x * w) @ (x * w).T + kernel(x, x, norms)
    coef = np.linalg.solve(gram + 800 * np.eye(len(x)), modes)
    return {
        name: t.astype("f")
        for name, t in {
            "map_mean": mean,
            "map_basis": modes.T.astype("f") @ y,
            "map_center": center,
            "map_weights": (x * w * w).T @ coef,
            "map_ref": x,
            "map_norm": norms,
            "map_local": coef,
        }.items()
    }


def predict(data, points):
    x, origin, scale = features(points[None])
    x -= data["map_center"]
    code = (
        x @ data["map_weights"]
        + kernel(x, data["map_ref"], data["map_norm"]) @ data["map_local"]
    )
    out = (data["map_mean"] + code @ data["map_basis"]).reshape(-1, 3)
    uv = out[:, :2] * scale[0] + origin[0]
    k = data["k"]
    out[:, 2:] /= scale[0] * 1000
    out[:, :2] = (uv - k[:2, 2]) * out[:, 2:] / k.diagonal()[:2]
    return out


class Landmarks:
    def __init__(self, path):
        import mediapipe as mp
        from mediapipe.tasks.python import vision

        raw = path.read_bytes()
        if (
            sha256(raw).hexdigest()
            != "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"
        ):
            raise ValueError("Unexpected face_landmarker.task")
        opts = vision.FaceLandmarkerOptions(
            base_options=mp.tasks.BaseOptions(model_asset_buffer=raw),
            num_faces=1,
            min_face_detection_confidence=0.15,
            min_face_presence_confidence=0.15,
        )
        self.detector = vision.FaceLandmarker.create_from_options(opts)
        self.mp = mp
        self.last = None
        self.lost = self.recovered = 0

    def detect(self, gray):
        rgb = cv.cvtColor(gray[:720], cv.COLOR_GRAY2RGB)
        mp = self.mp
        faces = self.detector.detect(
            mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        ).face_landmarks
        if faces:
            return np.array([(p.x * 720, p.y * 720) for p in faces[0]], "f")

    def profile(self, gray, points):
        # A tight, rotated search keeps the hidden cheek from drifting at full profile.
        center = points.mean(0).astype("d")
        angle = -18 if points[1, 0] < center[0] else 18
        crop = cv.getRotationMatrix2D(tuple(center), angle, 1.55)
        crop[:, 2] += [360, 360] - center
        view = cv.warpAffine(gray, crop, (720, 720), borderMode=cv.BORDER_REFLECT)
        p = self.detect(view)
        if p is not None:
            return cv.transform(p[None], cv.invertAffineTransform(crop))[0]

    def __call__(self, gray):
        gray = gray[:720]
        p = self.detect(gray)
        if p is None:
            self.lost += 1
            if self.last is not None and self.lost <= 18:
                p = bridge_profile(*self.last, gray)
                if p is not None:
                    measured = self.profile(gray, self.last[1])
                    if measured is not None and np.mean((measured - p) ** 2) < 24**2:
                        p += 0.45 * (measured - p)
                        self.lost = 0
                        self.recovered += 1
        else:
            self.lost = 0
        self.last = (gray, p) if p is not None else None
        return p


def bridge_profile(previous, points, gray):
    # At full profile the detector may miss the face for half a second.
    pts, valid, err = cv.calcOpticalFlowPyrLK(
        previous, gray, points, None, winSize=(23, 23), maxLevel=2
    )
    good = (valid[:, 0] > 0) & (err[:, 0] < 24) & np.isfinite(pts).all(1)
    if good.sum() < 120:
        return None
    aff, _ = cv.estimateAffinePartial2D(points[good], pts[good], method=cv.LMEDS)
    if (
        aff is None
        or not np.isfinite(aff).all()
        or not 0.9 < np.linalg.det(aff[:, :2]) < 1.1
    ):
        return None
    pred = points @ aff[:, :2].T + aff[:, 2]
    pred[good] += 0.5 * np.clip(pts[good] - pred[good], -3, 3)
    return pred.astype("f")


def rigid_anchors(reference, tri, labels):
    skin = np.setdiff1d(tri[labels == 0], tri[labels != 0])
    y = reference[skin, 1]
    head = skin[y <= y.min() + 0.24 * np.ptp(y)][::8]
    body = tri[labels == 8]
    pure = (body >= 17821).all(1)
    return head, np.setdiff1d(body[pure], body[~pure])[::6]


def face_corner(v, skin, k):
    p = v[skin] @ k.T
    uv = p[:, :2] / p[:, 2:]
    return (
        (0.5 * (uv.min(0) + uv.max(0)) - [216, 256])
        .clip(0, [288, 768])
        .round()
        .astype(int)
    )


class Camera:
    def __init__(self, data, tri, r, task):
        self.data = data
        self.motions = [
            StudioMotion(
                cv.cvtColor(t.reshape(1280, 720, 3), cv.COLOR_RGB2GRAY), live=True
            )
            for t in data["color"]
        ]
        self.head, self.body = rigid_anchors(data["anchors"][0], tri, r)
        self.landmarks = Landmarks(task)
        self.worker = ThreadPoolExecutor(1)
        self.prev = None
        self.bridged = self.missing = 0

    def close(self):
        self.worker.shutdown()
        self.landmarks.detector.close()

    def __call__(self, gray):
        if gray is None or gray.shape != (1280, 720) or gray.dtype != np.uint8:
            raise ValueError("Expected 720x1280 gray8 input")
        job = self.worker.submit(self.landmarks, gray)
        d = self.data
        j = select_view(d["bank"], gray, self.prev, d.get("photo"))
        flow = self.motions[j](gray)
        points = job.result()
        if points is None:
            # Lost tracking. Use the neutral calibrated model, never warp it onto another scene.
            self.missing += 1
            j = len(self.motions) - 1
            gray = self.motions[j].base
            flow.fill(0)
            v = d["anchors"][j]
        else:
            self.bridged += int(self.landmarks.lost > 0)
            v = predict(d, points)
        if not np.isfinite(v).all() or v[:, 2].min() <= 0:
            raise ValueError("Invalid live pose")
        self.prev = j
        frames = np.stack((d["anchors"][j], v))
        h = _poses(frames, self.head)[1]
        b = _poses(frames, self.body)[1]
        corner = face_corner(v, d["skin"], d["k"])
        return v, h, b, gray, flow, j, corner, face_zones(points, corner)


def face_zones(points, corner):
    """Rasterize inner lips and lid closure in crop space."""
    zones = np.zeros((2, 512, 432), np.uint8)
    if points is not None:
        cv.fillPoly(zones[0], [np.rint(points[INNER_LIP] - corner).astype(np.int32)], 1)
        for left, right, top, bottom in ((33, 133, 159, 145), (362, 263, 386, 374)):
            span = points[right] - points[left]
            width = max(20, np.linalg.norm(span))
            height = np.linalg.norm(points[top] - points[bottom])
            closed = np.clip((0.275 - height / width) / 0.21, 0, 1)
            center = np.rint((points[top] + points[bottom]) * 0.5 - corner).astype(int)
            angle = np.degrees(np.arctan2(span[1], span[0]))
            cv.ellipse(
                zones[1],
                tuple(center),
                (round(width * 0.54), round(width * 0.235)),
                float(angle),
                0,
                360,
                round(closed * 255),
                -1,
            )
    return zones
