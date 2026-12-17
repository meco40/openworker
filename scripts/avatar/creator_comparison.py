"""Opt-in local visual review. The output contains private source and model pixels."""

import argparse
import base64
from pathlib import Path

from creator_renderer_data import appearance, json_out, local_file, read_json, require


def export_comparison(manifest, run, output):
    report = read_json(run / "report.json")
    meta = read_json(run / "renderer.json")
    data = appearance(manifest, meta["subject"])
    held = data.heldout
    require(report["heldoutSha256"] == held.source_hash and
            report["trainClipSha256"] == [c.source_hash for c in data.train] and
            report["trainPhotoSha256"] == [c.source_hash for c in data.photos] and
            report.get("trainExclusionsUs", [[] for _ in data.train]) == [c.excluded_us for c in data.train] and
            report["heldoutUsedForFit"] is False and
            meta["weightsSha256"] == report["trainedWeightsSha256"],
            "Report does not belong to these sources or weights")
    clock = read_json(run / "holdout-render.json")
    side, count = data.side, len(held.times)
    require(clock == {"width": side, "height": side, "layout": "rgb24-packed",
                      "ptsUs": list(held.times)} and report["heldoutFrames"] == count and
            report["side"] == side, "Holdout frame times or raster differ")
    path = local_file(run / "holdout-generated.rgb")
    size = side * side * 3
    require(path.stat().st_size == count * size, "Incomplete generated preview")
    # Use the midpoint of each eighth. No scoring, cherry-picking or interpolation.
    frames = []
    with path.open("rb") as rendered, held.rgb.open("rb") as original:
        for i in range(8):
            index = (2 * i + 1) * count // 16
            rendered.seek(index * size)
            original.seek(index * size)
            frames.append({
                "index": index, "ptsUs": held.times[index],
                "original": base64.b64encode(original.read(size)).decode("ascii"),
                "generated": base64.b64encode(rendered.read(size)).decode("ascii"),
            })
    json_out(output, {**report, "comparison": frames})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--run", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    export_comparison(args.manifest, args.run, args.output)
