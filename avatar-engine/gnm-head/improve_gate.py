"""Acceptance rules for paired Studio v2 measurements, lower errors are better."""

import math

FRAMES = {"speech": 212, "idle_expr": 236, "holdout": 408, "turns": 217}


def visual_errors(report, role):
    """Yield named metrics, their values and absolute measurement tolerances."""
    frames = FRAMES[role]
    missed = report["missing_indices"]
    if (
        report["role"] != role
        or report["baseline"] is not False
        or report["frames"] != frames
        or report["missing_pairs"] != len(missed)
        or len(missed) != len(set(missed))
        or len(missed) > (20 if role == "holdout" else 0)
    ):
        raise ValueError(f"{role}: incomplete pose measurements")

    def metrics(values, key, n, mean=0, p95=0):
        record = values[key]
        if record["n"] != n or not n:
            raise ValueError(f"{role}: incomplete {key}")
        yield key, record["mean"], mean
        yield key + ".p95", record["p95"], p95

    detected = frames - len(missed)
    motion = report["motion"]
    for key in ("face_px", "inner_lip_px", "aperture_px"):
        yield from metrics(motion, key, detected, 0.02, 0.08)
    if role != "idle_expr":
        # Neither end of a velocity pair may be a missing observation.
        valid = set(range(frames)) - set(missed)
        pairs = sum(i - 1 in valid for i in valid)
        for key in ("face_velocity_px_per_frame", "lip_velocity_px_per_frame"):
            yield from metrics(motion, key, pairs, 0.02, 0.08)
    if role == "turns":
        yield from metrics(motion, "hair_temporal_mae", frames - 1, 0.002, 0.01)
        for group, n in (("interpolation", 70), ("calibration", 147)):
            windows = report["known_pose_lpips"][group]
            for key in ("hair_windows", "crown", "sides", "ends", "shoulders", "mouth"):
                for name, value, tol in metrics(windows, key, n, 0.00005, 0.0005):
                    yield group + "." + name, value, tol
        return
    windows = report["tracked_pose_lpips"][role]
    yield from metrics(windows, "mouth_before_compositing", frames, 0, 0.0005)
    yield from metrics(windows, "mouth", detected, 0, 0.0005)
    for name in ("hair_windows", "shoulders"):
        yield from metrics(windows, name, frames, 0.00005, 0.0005)
    for area in ("lip", "skin"):
        values = report["mouth_surface"]
        yield from metrics(values, area + "_brightness_error", frames, 0.1, 0.3)
        yield from metrics(values, area + "_contrast_error", frames, 0.02, 0.05)
        yield area + "_bias", abs(values[area + "_brightness_delta"]["mean"]), 0.2


def audio_errors(report, role):
    if role in ("Sarah", "Hedda"):
        if (
            report["utterances"] != 22
            or min(report["contacts"], report["closures"]) < 1
        ):
            raise ValueError(f"{role}: incomplete phoneme reference")
        yield "contact_error", report["contact_error"], 0
        yield "missed_closures", report["missed_closures"], 0
        yield "tongue_mm", report["tongue_mm"], 0
        yield "mandible_mm", report["mandible_mm"], 0
    elif report["frames"] < 0.95 * FRAMES[role]:
        raise ValueError(f"{role}: incomplete reference")
    yield "gap_px", report["gap_px"], 0
    yield "gap_p95_px", report["gap_p95_px"], 0.05


def compare(target, active, trial, initial=None):
    if target == "tongue":
        roles = ("Sarah", "Hedda", "speech", "holdout")
        extract = audio_errors
        primary = "contact_error"
    elif target == "turn_hair":
        roles = ("turns",)
        extract = visual_errors
        primary = "interpolation.hair_windows"
    elif target == "oral":
        roles = ("speech", "idle_expr", "holdout")
        extract = visual_errors
        primary = "mouth_before_compositing"
    else:
        raise ValueError("Unknown training target")
    reasons = []
    previous = current = 0
    for role in roles:
        old, new = active[role], trial[role]
        for k in ("missing_indices", "frames", "contacts", "closures"):
            if old.get(k) != new.get(k):
                reasons.append(f"{role}.{k}: unequal coverage")
        for (key, a, tol), (name, b, _) in zip(
            extract(old, role), extract(new, role), strict=True
        ):
            if key != name or not all(math.isfinite(x) and x >= 0 for x in (a, b)):
                raise ValueError(f"{role}.{key}: invalid comparison")
            if b > a + tol:
                reasons.append(f"{role}.{key}: {a:.6f} -> {b:.6f}")
            if key == primary:
                previous += a
                current += b
    if not previous or current > previous * 0.995:
        reasons.append(f"{primary}: gain below 0.5%")
    # A sequence of small changes must not accumulate the tolerance at every step.
    if not reasons and initial is not None:
        reasons.extend("initial." + r for r in compare(target, initial, trial))
    return reasons
