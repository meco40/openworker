"""Motion-stabilized transfer of high spatial frequencies from the Pro input portrait."""

import argparse
import json
import time
from pathlib import Path

import cv2 as cv
import numpy as np


def gray(image):
    return cv.cvtColor(image, cv.COLOR_RGB2GRAY)


def blur(x, s):
    return cv.GaussianBlur(x, (0, 0), s)


def warp(image, coords):
    return cv.remap(
        image, coords, None, cv.INTER_LINEAR, borderMode=cv.BORDER_REFLECT_101
    )


def high(x):
    return cv.resize(x, (1024, 1024), interpolation=cv.INTER_LINEAR)


def align(still, original):
    # Recover the exact crop used by the model before sampling fine detail.
    sift = cv.SIFT_create()
    a, da = sift.detectAndCompute(still, None)
    b, db = sift.detectAndCompute(original, None)
    if da is None or db is None:
        raise ValueError("No matching portrait features")
    pairs = [
        p
        for p, q in cv.BFMatcher().knnMatch(da, db, k=2)
        if p.distance < 0.65 * q.distance
    ]
    if len(pairs) < 25:
        raise ValueError("Not enough matches to confirm original crop")
    matrix, inliers = cv.estimateAffinePartial2D(
        np.array([a[p.queryIdx].pt for p in pairs]),
        np.array([b[p.trainIdx].pt for p in pairs]),
    )
    if (
        matrix is None
        or inliers.sum() < 25
        or matrix[0, 0] < 2
        or abs(matrix[1, 0]) > 0.02
    ):
        raise ValueError("Incorrect high resolution portrait")
    coords = matrix.copy()
    coords[:, 2] -= matrix[:, :2] @ np.array([0.25, 0.25])
    coords[:, :2] /= 2
    fine = cv.warpAffine(
        original, coords, (1024, 1024), flags=cv.INTER_LANCZOS4 | cv.WARP_INVERSE_MAP
    )
    error = cv.absdiff(
        cv.resize(fine, (512, 512), interpolation=cv.INTER_AREA), still
    ).mean()
    if error > 4:
        raise ValueError(f"Incorrect portrait registration: {error}")
    print("registration", int(inliers.sum()), error)
    return fine.astype(np.float32), float(error)


class DetailPass:
    def __init__(self, still, original):
        self.ref = still
        fine, self.registration = align(still, original)
        self.detail = fine - blur(fine, 1.22)
        self.track = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_MEDIUM)
        self.track.setFinestScale(0)
        self.temporal = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_FAST)
        self.grid = np.stack(
            np.meshgrid(np.arange(512), np.arange(512)), axis=-1
        ).astype(np.float32)
        self.large = np.stack(
            np.meshgrid(np.arange(1024), np.arange(1024)), axis=-1
        ).astype(np.float32)
        self.previous = None
        self.metrics = []

    def step(self, frame):
        y = gray(frame)
        prior = None
        if self.previous is not None:
            move = self.temporal.calc(y, self.previous, None)
            back = self.grid + move
            prior = warp(self.flow, back) + move
        flow = self.track.calc(y, self.ref, prior)
        projected = self.grid + flow
        match = warp(self.ref, projected)
        err = blur(cv.absdiff(y, match).astype(np.float32), 2.2)
        # Reject displaced and occluded reference edges, including lashes and teeth.
        strength = np.exp(-np.square(err / 11.0))
        jacobian = sum(
            cv.Sobel(flow, cv.CV_32F, dx, dy, ksize=3, scale=0.125) ** 2
            for dx, dy in [(1, 0), (0, 1)]
        )
        strength *= np.exp(-3.2 * blur(jacobian.sum(axis=2), 2))
        u, v = projected.transpose(2, 0, 1)
        # The lower mouth is never given texture from closed lips.
        lips = np.exp(-(((u - 251) / 59) ** 4) - ((v - 286) / 41) ** 4)
        eyes = np.exp(-(((u - 250) / 93) ** 6) - ((v - 197) / 23) ** 4)
        strength *= np.clip(1 - 1.6 * lips, 0, 1)
        strength *= np.clip((55 - err) / 40, 0, 1)
        coords = self.large + 2 * high(flow)
        reference = warp(self.detail, coords)
        base = cv.resize(frame, (1024, 1024), interpolation=cv.INTER_CUBIC)
        luma = gray(base).astype(np.float32)
        detail = (luma - blur(luma, 1.52)) * (0.36 + 0.08 * high(eyes))
        # Transfer fine luminance only, preserving Pro color and all geometry.
        detail += high(strength) * np.clip(reference, -18, 18) * 0.91
        detail = 14 * np.tanh(detail / 14)
        if self.previous is not None:
            previous_xy = self.large + 2 * high(move)
            last = warp(self.last, previous_xy)
            delta = cv.absdiff(y, warp(self.previous, back)).astype(np.float32)
            history = 0.56 * np.exp(-high(delta) / 9 - np.abs(last - detail) / 8)
            refined = detail + (last - detail) * history
            eye = high(eyes)[::4, ::4]
            stat = [
                np.average(np.abs(t - last)[::4, ::4], weights=eye)
                for t in (detail, refined)
            ]
            self.metrics.append(stat)
            detail = refined
        self.previous = y
        self.last = detail
        self.flow = flow
        addition = np.rint(detail).astype(np.int16)
        result = np.clip(base.astype(np.int16) + addition[:, :, None], 0, 255).astype(
            np.uint8
        )
        return result


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("raw", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--count", type=int, required=True)
    parser.add_argument("--source", required=True)
    parser.add_argument("--ref", required=True)
    args = parser.parse_args()
    cv.setNumThreads(4)
    cv.setRNGSeed(42)
    model = DetailPass(cv.imread(args.source, 0), cv.imread(args.ref, 0))
    if args.count < 2 or args.raw.stat().st_size < args.count * 512 * 512 * 3:
        raise ValueError("Missing frames")
    frames = np.memmap(args.raw, "uint8", "r", shape=(args.count, 512, 512, 3))
    start = time.perf_counter()
    with args.out.open("xb") as file:
        for i, frame in enumerate(frames):
            result = model.step(frame)
            result.tofile(file)
            if i % 50 == 0:
                print(i, round(time.perf_counter() - start, 1))
    elapsed = time.perf_counter() - start
    before, after = np.mean(model.metrics, axis=0)
    stats = {
        "frames": len(frames),
        "seconds": elapsed,
        "fps": len(frames) / elapsed,
        "eye_detail_delta_raw": float(before),
        "eye_detail_delta_stabilized": float(after),
        "registration_mae": model.registration,
    }
    args.out.with_suffix(".json").write_text(json.dumps(stats, indent=2))
    print(stats)


if __name__ == "__main__":
    run()
