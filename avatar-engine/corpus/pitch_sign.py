"""Sign of the head pitch against the image geometry of the studio-v2 fits (corpus phase 3).

Studio-v2 has no pitch labels, only yaw labels for the photos. The check therefore uses
the image itself. Per frame, the vertical offset of the lip centre below the eye centre
(camera coordinates, y down) is compared with the pitch from track_take.head_angles.
A positive slope means: pitch > 0 puts the lips lower in the image, that is the face tilts
down. Yaw does not change this vertical offset in a first-order sense.

Read-only. Prints JSON to stdout. Mounts: /studio (dental/learning/fits), /take1 (corpus take1),
/models (GNM head used by mesh_overlay._head_groups). Run in betaclaw-gnm:tracker.
"""

import json
import sys
from pathlib import Path

import numpy as np
from safetensors import safe_open

from mesh_overlay import _head_groups
from track_take import head_angles

STUDIO = Path("/studio")
TAKE1 = Path("/take1")
ROLES = ("speech", "turns", "idle_expr")


def slope(pitch, offset):
    a = np.vstack((pitch, np.ones_like(pitch))).T
    coef, *_ = np.linalg.lstsq(a, offset, rcond=None)
    corr = float(np.corrcoef(pitch, offset)[0, 1])
    return float(coef[0]), corr


def forward_vertical(vertices, groups):
    """Vertical part of the skull's front-to-back direction.

    Both centres come from skin above eye level: the nearest 20 % (forehead side) and the
    furthest 20 % (back of the skull). Eyes and jaw are left out, because gaze and mouth
    movement change their positions without a head rotation.
    """
    eyes = vertices[:, groups["eyes"]].mean(axis=1)
    skin = vertices[:, groups["skin"]]
    direction = np.empty_like(eyes)
    for t in range(len(eyes)):
        pts = skin[t][skin[t, :, 1] < eyes[t, 1]]
        z = pts[:, 2]
        front = pts[z <= np.quantile(z, 0.2)].mean(axis=0)
        rear = pts[z >= np.quantile(z, 0.8)].mean(axis=0)
        direction[t] = front - rear
    return direction[:, 1] / np.linalg.norm(direction, axis=1)


def analyse(path, groups, label, ok=None):
    with safe_open(path, framework="numpy") as f:
        vertices = f.get_tensor("vertices")
        rotations = f.get_tensor("rotations")
    if ok is not None:
        vertices, rotations = vertices[ok], rotations[ok]
    yaw, pitch = head_angles(rotations)
    offset = forward_vertical(vertices, groups)
    k, corr = slope(pitch, offset)
    return {
        "clip": label,
        "frames": int(len(pitch)),
        "pitch_deg_range": [round(float(pitch.min()), 1), round(float(pitch.max()), 1)],
        "yaw_deg_range": [round(float(yaw.min()), 1), round(float(yaw.max()), 1)],
        "slope_offset_per_deg": round(k, 5),
        "pearson": round(corr, 3),
    }


def main():
    groups = _head_groups()
    rows = []
    for role in ROLES:
        rows.append(analyse(STUDIO / f"{role}.safetensors", groups, f"studio/{role}"))
    for clip_dir in sorted(p for p in TAKE1.iterdir() if (p / "fit.safetensors").is_file()):
        derived = np.load(clip_dir / "derived.npz")
        ok = derived["valid"].astype(bool)
        rows.append(analyse(clip_dir / "fit.safetensors", groups, f"take1/{clip_dir.name}", ok))
    json.dump(rows, sys.stdout, indent=1, allow_nan=False)
    print()


if __name__ == "__main__":
    main()
