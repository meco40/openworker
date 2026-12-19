"""Calibrate once, then solve each recording independently under the same identity."""

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from fit_head import _validate, fit_sequence, load_head, solve_identity
from head_regions import face_regions
from mesh_overlay import render_overlay, reprojection
from model_cache import GLR, HEAD, verify
from predict_head import LEARNING, MODELS, PHOTOS, sources
from safetensors import safe_open
from safetensors.numpy import save

PRED = Path("/pred")
OUT = Path("/output")
FIXED = Path("/fixed/identity.safetensors")


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def write(path, data, meta):
    with path.open("xb") as f:
        f.write(
            save({k: np.ascontiguousarray(v) for k, v in data.items()}, metadata=meta)
        )


def read_prediction(folder, role, item):
    path = folder / f"{role}.npz"
    with np.load(path, allow_pickle=False) as archive:
        data = dict(archive)
    if data.pop("source").item() != item["sha256"]:
        raise ValueError(f"{role}: wrong source for prediction")
    expected = 1 if role in PHOTOS else round(item["durationSeconds"] * item["fps"])
    if _validate(data) != expected or not np.array_equal(
        data["size"], [item["width"], item["height"]]
    ):
        raise ValueError(f"{role}: incomplete or misaligned prediction")
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("calibrate", "fit", "overlay"))
    parser.add_argument("roles", nargs="*")
    args = parser.parse_args()
    receipt = Path("/receipt.json")
    receipt_hash = digest(receipt)
    if args.action == "calibrate" and args.roles:
        parser.error("Calibration always uses all learning sources")
    records = list(
        sources(receipt, list(LEARNING) if args.action == "calibrate" else args.roles)
    )
    for name in (HEAD, GLR + "/metadata.json"):
        verify(MODELS / name, name)
    head = load_head(MODELS / HEAD)
    regions = face_regions(head, head._glr_indices)
    if set(np.unique(regions).tolist()) != set(range(7)):
        raise ValueError("Incomplete GNM regions")
    print("GNM faces by region", np.bincount(regions).tolist(), flush=True)
    if args.action == "calibrate":
        training = {role: read_prediction(PRED, role, rec) for role, _, rec in records}
        identity = solve_identity(head, training)
        if identity.shape != (253,) or not np.isfinite(identity).all():
            raise ValueError("Invalid identity")
        write(OUT / FIXED.name, {"identity": identity}, {"receipt": receipt_hash})
        return
    with safe_open(FIXED, framework="numpy") as fixed:
        if fixed.metadata() != {"receipt": receipt_hash}:
            raise ValueError("Identity from another capture")
        identity = fixed.get_tensor("identity")
    for role, path, rec in records:
        meta = {"source": rec["sha256"], "identity": digest(FIXED)}
        filename = role + ".safetensors"
        if args.action == "fit":
            pred = read_prediction(PRED, role, rec)
            print("Fitting", role, len(pred["xy"]), flush=True)
            data = fit_sequence(head, pred, identity)
            data["regions"] = regions
            write(OUT / filename, data, meta)
        else:
            with safe_open(Path("/fits") / filename, framework="numpy") as f:
                if f.metadata() != meta or not np.array_equal(
                    f.get_tensor("identity"), identity
                ):
                    raise ValueError("Wrong pose or identity")
            names = f.keys()
            data = {k: f.get_tensor(k) for k in names}
            metrics = reprojection(data, head._glr_indices)
            print(role, metrics["all"], flush=True)
            target = OUT / path.name
            if target.exists():
                raise FileExistsError(target)
            render_overlay(path, data, target, regions)
            with (OUT / f"{role}.json").open("x") as f:
                json.dump(metrics, f, allow_nan=False, indent=2)
        print("Saved", role, flush=True)


if __name__ == "__main__":
    main()
