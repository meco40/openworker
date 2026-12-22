"""Separate known-pose appearance from observed landmark motion in Studio v2."""

import argparse
import json
from pathlib import Path

import cv2 as cv
import numpy as np
import torch
from perceptual import LPIPS

from actor_gnm import GeometryAvatar, Teeth, aperture
from camera_rig import INNER_LIP, Landmarks
from fit_oral import oral_patch
from learning_pack import _sha
from live_shell import avg
from measure_live import FRAMES, evaluation_frame
from rig_motion import _poses
from turn_gnm import TurnRig, motion_track, sample_index, yaw_signal

# Absolute |yaw| bins in degrees; the last bin is open-ended so no frame is dropped.
YAW_BINS = (("0-15", 0, 15), ("15-30", 15, 30), ("30-50", 30, 50), ("50+", 50, float("inf")))


def landmark_errors(source, rendered, previous=None):
    """Image-space errors. Never propagate missing detections into the next pair."""
    if source is None or rendered is None:
        return {}
    delta = rendered - source
    error = np.linalg.norm(delta, axis=1)
    row = {
        "face_px": float(error.mean()),
        "inner_lip_px": float(error[INNER_LIP].mean()),
        "aperture_px": float(abs(aperture(source).mean() - aperture(rendered).mean())),
    }
    if previous is not None:
        velocity = np.linalg.norm(delta - previous, axis=1)
        row["face_velocity_px_per_frame"] = float(velocity.mean())
        row["lip_velocity_px_per_frame"] = float(velocity[INNER_LIP].mean())
    return row


# Native 192px windows include flyaways and their surroundings on both sides.
WINDOWS = {
    "crown": [(180, 0), (350, 0)],
    "sides": [(40, 193), (488, 193), (18, 395), (510, 395)],
    "ends": [(24, 679), (505, 524)],
    "shoulders": [(0, 776), (528, 776)],
}


def hair_residual(source, rendered):
    # Subtract the real temporal change so fast head turns do not count as flicker.
    return torch.stack(
        [
            rendered[y : y + 192, x : x + 192].short()
            - source[y : y + 192, x : x + 192]
            for group in ("crown", "sides", "ends")
            for x, y in WINDOWS[group]
        ]
    )


def appearance(net, source, rendered, points):
    crops = WINDOWS.copy()
    if points is not None:
        x, y = np.rint(points[[13, 14]].mean(0)).astype(int)
        if 96 <= x <= 624 and 96 <= y <= 1184:
            crops["mouth"] = [(x - 96, y - 96)]
    row = {}
    for name, positions in crops.items():
        a, b = [
            torch.stack([f[y : y + 192, x : x + 192] for x, y in positions])
            .permute(0, 3, 1, 2)
            .float()
            / 255
            for f in (source, rendered)
        ]
        row[name] = net(a, b)
    row["hair_windows"] = (row["crown"] + 2 * row["sides"] + row["ends"]) / 4
    return dict(zip(row, torch.stack(list(row.values())).tolist(), strict=True))


def summary(rows):
    result = {}
    for name in sorted(set().union(*rows)):
        values = [r[name] for r in rows if name in r]
        result[name] = {
            "n": len(values),
            "mean": float(np.mean(values)),
            "p95": float(np.percentile(values, 95)),
        }
    return result


def head_yaw(reference, vertices, head):
    """Yaw in degrees from the GNM skull transform against the reference.

    Positive means the nose tip moves toward image left. yaw_check compares the
    sign with turn_gnm.yaw_signal on the same frames.
    """
    rotation = _poses(np.concatenate([reference[None], vertices]), head)[1:, :, :3]
    return np.rad2deg(np.arctan2(rotation[:, 0, 2], rotation[:, 2, 2]))


def yaw_report(records, lpips_key):
    """Every metric group by |yaw| bin, and by image side inside each bin."""

    def report(rows):
        groups = {}
        for row in rows:
            groups.setdefault(row["group"], []).append(row["scores"])
        return {
            "frames": len(rows),
            lpips_key: {g: summary(v) for g, v in groups.items()},
            "motion": summary([r["motion"] for r in rows]),
            "mouth_surface": summary([r["surface"] for r in rows if r["surface"]]),
        }

    absolute, signed = {}, {}
    for label, low, high in YAW_BINS:
        near = [r for r in records if low <= abs(r["yaw"]) < high]
        absolute[label] = report(near)
        for side in ("image_left", "image_right"):
            left = side == "image_left"
            signed[f"{side}_{label}"] = report(
                [r for r in near if (r["yaw"] >= 0) == left]
            )
    return {"abs_deg": absolute, "signed": signed}


def yaw_check(records):
    """Agreement of the geometric yaw with the landmark heuristic (sign sanity check)."""
    pairs = np.array(
        [(r["yaw"], r["landmark_yaw"]) for r in records if r["landmark_yaw"] is not None]
    )
    result = {"pairs": len(pairs), "pearson_vs_landmark_yaw": None}
    if len(pairs) >= 3 and pairs[:, 0].std() > 0 and pairs[:, 1].std() > 0:
        result["pearson_vs_landmark_yaw"] = float(np.corrcoef(pairs.T)[0, 1])
    return result


def mouth_lpips(net, features, target):
    # Match the same 160 x 96 pixels before blending the mouth into the portrait.
    rgb = features[:3, 32:128, 40:200]
    reference = target[32:128, 40:200].permute(2, 0, 1)
    return net(rgb[None], reference[None]).item()


def mouth_surface(features, target):
    """Signed brightness and local contrast, excluding teeth and tongue."""
    rgb = torch.stack((target.permute(2, 0, 1), features[:3]))
    y = (0.299 * rgb[:, 0] + 0.587 * rgb[:, 1] + 0.114 * rgb[:, 2]) * 255
    fields = torch.cat((y, (y - avg(y, 7)).abs()))[:, 32:128, 40:200]
    outer, scope = features[4:6]
    # Keep a three-pixel guard around the cavity and the external lip border.
    border = torch.nn.functional.max_pool2d(features[3:5], 7, 1, 3)
    masks = {"lip": (outer - border[0]).clamp_min(0), "skin": (1 - border[1]) * scope}
    result = {}
    for name, mask in masks.items():
        weight = mask[32:128, 40:200]
        area = weight.sum()
        if area >= 32:
            ref, pred, local_ref, local_pred = (
                (fields * weight).sum((1, 2)) / area
            ).tolist()
            result[f"{name}_brightness_delta"] = pred - ref
            result[f"{name}_brightness_error"] = abs(pred - ref)
            result[f"{name}_contrast_error"] = abs(local_pred - local_ref)
            result[f"{name}_contrast_source"] = local_ref
            result[f"{name}_contrast_render"] = local_pred
    return result


@torch.inference_mode()
def check(model, reference, track, checkpoints, *, baseline=False):
    role = reference.stem
    if role not in FRAMES:
        raise ValueError("Expected a Studio v2 recording")
    sweep = role == "turns"
    if sweep:
        rig = TurnRig(model, use_hair=not baseline)
        if not baseline and rig.hair is None:
            raise ValueError(
                "Missing turn_hair.safetensors, use --baseline for the original rig"
            )
    else:
        rig = GeometryAvatar(model)
        if baseline:
            rig.oral = rig.turn.hair = None
            if rig.teeth is not None:
                rig.teeth = Teeth(rig)
        elif rig.oral is None:
            raise ValueError(
                "Missing oral.safetensors, use --baseline for the original rig"
            )
    vertices, _ = motion_track(
        track,
        (rig.tri, rig.labels),
        rig.matrix,
        rig.identity,
        rig.seam,
        _sha(reference),
    )
    if len(vertices) != FRAMES[role] or (
        sweep and not np.array_equal(vertices[rig.samples], rig.path)
    ):
        raise ValueError("Mismatched Studio v2 calibration")
    poses = None
    if not sweep and rig.teeth is not None:
        poses = _poses(np.concatenate([rig.reference[None], vertices]), rig.head)[1:]
    yaw = head_yaw(rig.reference, vertices, rig.head)
    net = LPIPS(checkpoints).cuda().eval()
    detector = Landmarks(model / "face_landmarker.task")
    cap = cv.VideoCapture(str(reference))
    groups = {}
    records = []
    previous = None
    last_hair = None
    movement, surface, missing = [], [], []
    try:
        if not cap.isOpened() or abs(cap.get(cv.CAP_PROP_FPS) - 24) > 0.001:
            raise ValueError("Expected 24 fps video")
        # Same forward sweep as Speaker -Turn, without the following tilt or reversal.
        for i, v in enumerate(vertices[:217] if sweep else vertices):
            ok, frame = cap.read()
            if not ok or frame.shape != (1280, 720, 3):
                raise ValueError(f"Missing or invalid frame {i}")
            if sweep:
                # The calibrated phase is known, independent of tracker error.
                z = sample_index(rig.samples, i)
                j = int(z)
                rgb = (
                    rig.layer((v, (j, z - j, 0.0)))
                    .mul(255)
                    .round()
                    .clamp(0, 255)
                    .byte()
                )
                group = "calibration" if i in rig.samples else "interpolation"
            else:
                # Run the continuous track including warm-up, score only excluded frames.
                image = rig.render(rig.track(v))
                if not evaluation_frame(role, i):
                    previous = None
                    continue
                rgb = torch.as_tensor(image, device="cuda")
                group = role
            target = torch.as_tensor(
                cv.cvtColor(frame, cv.COLOR_BGR2RGB), device="cuda"
            )
            source = detector.detect(cv.cvtColor(frame, cv.COLOR_BGR2GRAY))
            render = detector.detect(cv.cvtColor(rgb.cpu().numpy(), cv.COLOR_RGB2GRAY))
            row = landmark_errors(source, render, previous)
            if not row:
                missing.append(i)
            previous = render - source if row else None
            if sweep:
                hair = hair_residual(target, rgb)
                if last_hair is not None:
                    row["hair_temporal_mae"] = (
                        (hair - last_hair).abs().float().mean().item()
                    )
                last_hair = hair
            movement.append(row)
            scores = appearance(net, target, rgb, source)
            face = None
            if poses is not None:
                patch = oral_patch(rig, frame, v, poses[i])
                scores["mouth_before_compositing"] = mouth_lpips(net, *patch)
                face = mouth_surface(*patch)
                surface.append(face)
            groups.setdefault(group, []).append(scores)
            records.append(
                {
                    "yaw": float(yaw[i]),
                    "landmark_yaw": None
                    if source is None
                    else float(np.rad2deg(yaw_signal(source))),
                    "group": group,
                    "scores": scores,
                    "motion": row,
                    "surface": face,
                }
            )
    finally:
        cap.release()
        detector.detector.close()
    lpips_key = "known_pose_lpips" if sweep else "tracked_pose_lpips"
    return {
        "role": role,
        "baseline": baseline,
        lpips_key: {k: summary(v) for k, v in groups.items()},
        "motion": summary(movement),
        "mouth_surface": summary(surface),
        "frames": len(movement),
        "missing_pairs": len(missing),
        "missing_indices": missing,
        "yaw_bins": yaw_report(records, lpips_key),
        "yaw_check": yaw_check(records),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("model", "reference", "track", "checkpoints"):
        parser.add_argument(name, type=Path)
    parser.add_argument(
        "--baseline",
        action="store_true",
        help="Disable the new hair and oral calibrations",
    )
    cv.setNumThreads(3)
    print(json.dumps(check(**vars(parser.parse_args())), allow_nan=False))
