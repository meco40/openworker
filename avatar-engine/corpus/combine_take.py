"""Bridge Take1 clips to their EHM torso and measure the neck before and after (corpus phase 3).

Runs in betaclaw-gnm:tracker. /engine is avatar-engine/gnm-head (unchanged). The
topology, body and bridge steps of combine.py are reused. The only difference is the
input: role slots map to Take1 clips, and the rig comes from ehm_take.py.

Per clip (pairs given as slot=clip):
  take1/<clip>/tracks_gnm.safetensors   new file, same layout as the studio combined files
  take1/<clip>/quality.json             new file, bridge quality numbers
  take1/<clip>/bridge_metrics.json      new file, face and neck residuals before and after

The seam is taken from the first pair and reused, as combine.py does for the front role.
Existing files are never overwritten (mode "x").
"""

import argparse
import json
from pathlib import Path

import numpy as np
from safetensors import safe_open
from safetensors.numpy import load_file, save

import combine
from fit_head import load_head
from mesh_overlay import render_overlay, reprojection
from model_cache import GLR, HEAD, verify
from neck_bridge import bridge, neck_mask
from predict_head import MODELS
from tracks import digest
from track_take import landmark_error

RIG = Path("/rig")
TAKE1 = Path("/take1")
SOURCE = Path("/source")  # Take1 originals, read only, for the QA overlay
FIXED = Path("/fixed/identity.safetensors")
ASSETS = Path("/assets")
FACE_BELOW = 0.42


def split_errors(vertices, fit, glr):
    """Face and neck landmark residuals, same rule as summarize.py (mean image height)."""
    err = landmark_error({"vertices": vertices, "K": fit["K"], "xy": fit["xy"]}, glr)
    face = fit["xy"][:, :, 1].mean(axis=0) / int(fit["size"][1]) <= FACE_BELOW
    out = {}
    for label, mask in (("face", face), ("neck", ~face)):
        values = err[:, mask].ravel()
        out[label] = {
            "n_landmarks": int(mask.sum()),
            "median_px": float(np.percentile(values, 50)),
            "p95_px": float(np.percentile(values, 95)),
        }
    out["all"] = reprojection({**fit, "vertices": vertices}, glr)["all"]
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pairs", nargs="+", help="slot=clip, e.g. speech=figur_long_red")
    parser.add_argument("--overlay", action="store_true", help="also write overlay_bridged.mp4 (QA only)")
    args = parser.parse_args()
    pairs = [tuple(item.split("=", 1)) for item in args.pairs]

    meta = json.loads((RIG / "tracks.json").read_text("utf-8"))
    with safe_open(RIG / "prior.safetensors", framework="numpy") as tensors:
        if digest(RIG / "prior.safetensors") != meta["priorSha256"]:
            raise ValueError("Prior does not match the rig")
        neutral = tensors.get_slice("means")[:10595]
    if not meta["quality"] or meta["draft"] or meta["synthetic"]:
        raise ValueError("Expected a quality, non-draft, non-synthetic rig")

    faces, removed = combine.topology(ASSETS)
    chest = (neutral[:, 1] > -0.45) & (np.abs(neutral[:, 0]) < 0.34)
    faces = faces[chest[faces].all(axis=1)]
    for name in (HEAD, GLR + "/metadata.json"):
        verify(MODELS / name, name)
    gnm = load_head(MODELS / HEAD)
    neck = neck_mask(gnm)
    glr = gnm._glr_indices
    fixed = digest(FIXED)
    identity = load_file(FIXED)["identity"]

    seam = None
    report = {}
    for slot, clip in pairs:
        folder = TAKE1 / clip
        with safe_open(folder / "fit.safetensors", framework="numpy") as fitted:
            source = fitted.metadata()["source"]
            head = {
                key: fitted.get_tensor(key)
                for key in ("vertices", "triangles", "regions", "K", "size", "identity", "xy", "sigma")
            }
        derived = np.load(folder / "derived.npz")
        valid = derived["valid"].astype(bool)
        if not np.array_equal(head["identity"], identity):
            raise ValueError(f"{clip}: fit uses another identity")
        count = len(head["vertices"])
        vertices, intrinsics = combine.body(RIG, meta, slot, source, neutral, count)
        joined = bridge(
            {k: head[k] for k in ("vertices", "triangles", "regions", "K", "size", "identity")},
            vertices,
            faces,
            intrinsics,
            head["regions"],
            body_head_ids=removed,
            head_neck_mask=neck,
            seam=seam,
            collar_rows=16,
        )
        seam = joined["seam"]
        quality = joined.pop("quality")
        joined.update(K=head["K"], size=head["size"], frameIndex=np.arange(count))
        dest = folder / "tracks_gnm.safetensors"
        with dest.open("xb") as f:
            f.write(
                save(
                    {k: np.ascontiguousarray(v) for k, v in joined.items()},
                    metadata={"identity": fixed, "source": source},
                )
            )
        with (folder / "quality.json").open("x", encoding="utf-8") as f:
            json.dump(quality, f, allow_nan=False, indent=2)

        fit = {
            "K": head["K"][valid],
            "xy": head["xy"][valid],
            "sigma": head["sigma"][valid],
            "size": head["size"],
        }
        before_metrics = split_errors(head["vertices"][valid], fit, glr)
        after_metrics = split_errors(joined["vertices"][valid], fit, glr)
        result = {
            "clip": clip,
            "slot": slot,
            "frames": int(count),
            "valid_frames": int(valid.sum()),
            "before_gnm_only": before_metrics,
            "after_bridge": after_metrics,
            "bridge_quality": quality,
        }
        with (folder / "bridge_metrics.json").open("x", encoding="utf-8") as f:
            json.dump(result, f, allow_nan=False, indent=2)
        if args.overlay:
            render_overlay(SOURCE / f"{clip}.mp4", joined, folder / "overlay_bridged.mp4", joined["regions"])
        report[clip] = result
        print(
            clip,
            "neck p95 before",
            round(before_metrics["neck"]["p95_px"], 2),
            "after",
            round(after_metrics["neck"]["p95_px"], 2),
            "face p95 before",
            round(before_metrics["face"]["p95_px"], 2),
            "after",
            round(after_metrics["face"]["p95_px"], 2),
            flush=True,
        )
    print(json.dumps({k: v["after_bridge"]["neck"] for k, v in report.items()}, indent=1), flush=True)


if __name__ == "__main__":
    main()
