"""Per-clip residuals split into face and neck landmarks, plus detector sigma (corpus phase 3).

Read-only. Reads /data/take1/<clip>/fit.safetensors and prints JSON to stdout, so the
manifest and coverage files stay untouched. Face and neck use the same rule as
summarize.py: a landmark whose mean image height lies at or above 42 % of the frame
counts as face, the rest as neck. Shoulders have no GLR landmarks and are not measured here.
Run inside betaclaw-gnm:tracker, see track.ps1 (action diag).
"""

import json
import sys
from pathlib import Path

import numpy as np
from safetensors import safe_open

from fit_head import load_head
from track_take import landmark_error

TAKE = Path("/data/take1")
HEAD = Path("/models/gnm-v4/v4_0/gnm_head.npz")
FACE_BELOW = 0.42


def pct(values, q):
    return float(np.percentile(values, q)) if len(values) else None


def clip_stats(folder, glr):
    derived = np.load(folder / "derived.npz")
    ok = derived["valid"].astype(bool)
    with safe_open(folder / "fit.safetensors", framework="numpy") as f:
        fit = {key: f.get_tensor(key)[ok] for key in ("vertices", "K", "xy", "sigma")}
    rep = json.loads((folder / "reprojection.json").read_text("utf-8"))
    height = rep["size"][1]
    err = landmark_error(fit, glr)
    sigma = fit["sigma"][..., 0]
    mean_y = fit["xy"][:, :, 1].mean(axis=0) / height
    face = mean_y <= FACE_BELOW
    out = {"clip": folder.name, "frames": int(ok.sum()), "size": rep["size"]}
    for label, mask in (("face", face), ("neck", ~face)):
        e = err[:, mask].ravel()
        s = sigma[:, mask].ravel()
        out[label] = {
            "n_landmarks": int(mask.sum()),
            "median_px": pct(e, 50),
            "p95_px": pct(e, 95),
            "sigma_median_px": pct(s, 50),
            "sigma_p95_px": pct(s, 95),
        }
    if (~face).any():
        out["neck_mean_y_share"] = [round(float(mean_y[~face].min()), 3), round(float(mean_y[~face].max()), 3)]
    return out


def main():
    names = sys.argv[1:]
    glr = load_head(HEAD)._glr_indices
    result = []
    for name in names or sorted(p.name for p in TAKE.iterdir() if (p / "fit.safetensors").is_file()):
        result.append(clip_stats(TAKE / name, glr))
    json.dump(result, sys.stdout, indent=1, allow_nan=False)
    print()


if __name__ == "__main__":
    main()
