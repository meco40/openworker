"""Private, bounded I/O for the experimental local Creator RGB renderer."""

import hashlib
import json
import re
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path

import numpy as np

LANDMARKS = [33, 133, 362, 263, 159, 145, 386, 374, 1, 6, 10, 152, 234, 454,
             61, 291, 13, 14, 0, 17, 468, 473]
FRAME_FORMAT = "betaclaw.creator.avatar-frames"
POSE_FORMAT = "betaclaw.creator.target-poses"
SIZES = (128, 256, 512)
MAX_FRAMES = 120
MIN_FRAMES = 16


def require(condition, problem):
    if not condition:
        raise ValueError(problem)


def matches(hex_value):
    return isinstance(hex_value, str) and re.fullmatch(r"[0-9a-f]{64}", hex_value)


def valid_subject(subject):
    return isinstance(subject, str) and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", subject)


def same_fields(value, fields):
    return isinstance(value, dict) and value.keys() == set(fields.split())


def local_file(path):
    candidate = path.resolve(strict=True)
    require(path.absolute() == candidate and candidate.is_file(), "Expected an ordinary local file")
    return candidate


def read_json(path, limit=2 * 1024 * 1024):
    path = local_file(path)
    require(0 < path.stat().st_size <= limit, "Unexpected JSON size")
    def unique_fields(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs), "JSON contains ambiguous repeated fields")
        return obj

    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)


def json_out(path, obj):
    with path.open("x", encoding="utf-8") as file:
        json.dump(obj, file, ensure_ascii=False, allow_nan=False, indent=2)
        file.write("\n")


def new_directory(path):
    path = path.absolute()
    parent = path.parent.resolve(strict=True)
    require(parent == path.parent and parent.is_dir(), "Output parent must be a local directory")
    path.mkdir(exist_ok=False)
    return path


def rows_for(rows, min_rows=MIN_FRAMES, max_rows=MAX_FRAMES):
    require(isinstance(rows, list) and min_rows <= len(rows) <= max_rows,
            "Unexpected number of landmark samples")
    times = []
    values = []
    for row in rows:
        require(same_fields(row, "ptsUs xy"), "Unexpected landmark sample")
        pts = row["ptsUs"]
        coords = row["xy"]
        require(type(pts) is int and 0 <= pts <= 180_000_000 and (not times or pts > times[-1]),
                "Presentation timestamps must be nonnegative and strictly increasing")
        require(isinstance(coords, list) and len(coords) == len(LANDMARKS),
                "Wrong landmark order or count")
        for point in coords:
            require(isinstance(point, list) and len(point) == 2 and
                    all(type(v) in (float, int) and 0.0 <= v <= 1.0 for v in point),
                    "Expected finite normalized landmark coordinates")
        left, right = coords[0], coords[3]
        separation = ((right[0] - left[0]) ** 2 + (right[1] - left[1]) ** 2) ** 0.5
        require(right[0] > left[0] and 0.05 <= separation <= 0.72,
                "Eye anchors must be visible and in face-mesh order")
        times.append(pts)
        values.append(coords)
    return tuple(times), np.asarray(values, dtype=np.float32)


@dataclass
class Clip:
    role: str
    rgb: Path
    source_hash: str
    times: tuple
    xy: np.ndarray
    side: int
    excluded_us: list = field(default_factory=list)
    evaluation_scan: dict | None = None

    def evaluation_coverage(self):
        begin = self.evaluation_scan["firstSampledUs"] if self.evaluation_scan else self.times[0]
        end = self.evaluation_scan["lastSampledUs"] if self.evaluation_scan else self.times[-1]
        bounds = (begin, *self.times, end)
        left, right = max(pairwise(bounds), key=lambda pair: pair[1] - pair[0])
        return {
            "sampled": self.evaluation_scan["sampled"] if self.evaluation_scan else None,
            "accepted": self.evaluation_scan["accepted"] if self.evaluation_scan else None,
            "evaluated": len(self.times),
            "longestIntervalWithoutEvaluationUs": [left, right],
            "scanBoundsKnown": self.evaluation_scan is not None,
        }

    def pixels(self):
        return np.memmap(self.rgb, dtype=np.uint8, mode="r",
                         shape=(len(self.times), self.side, self.side, 3))


@dataclass
class Appearance:
    subject: str
    side: int
    train: list
    heldout: Clip | None
    photos: list = field(default_factory=list)


def appearance(manifest, subject, *, fit_only=False):
    data = read_json(manifest)
    keys = "format version kind subject width height landmarkIds clips"
    mixed = same_fields(data, keys + " trainingPhotos") and data["version"] == 2 and not fit_only
    require((mixed or (same_fields(data, keys) and data["version"] == 1)) and
            data["format"] == FRAME_FORMAT and
            data["kind"] == ("appearance-fit-only" if fit_only else "appearance"),
            "This command requires its designated target-only dataset kind")
    require(valid_subject(subject) and data["subject"] == subject,
            "Explicit target subject does not match the dataset")
    side = data["width"]
    require(type(side) is int and side in SIZES and data["height"] == side and
            data["landmarkIds"] == LANDMARKS, "Unsupported raster size or landmark order")
    source = data["clips"]
    require(isinstance(source, list) and 2 <= len(source) <= (5 if fit_only else 6),
            "Unexpected number of target appearance clips")
    train, test = [], []
    seen = set()
    for i, record in enumerate(source, 1):
        require(same_fields(record, "role rgb sourceSha256 rows") or
                (not fit_only and (
                    same_fields(record, "role rgb sourceSha256 rows excludedUs") or
                    same_fields(record, "role rgb sourceSha256 rows evaluationScan")
                )),
                "Unexpected appearance clip fields")
        role, name, digest = record["role"], record["rgb"], record["sourceSha256"]
        require(role in (("train",) if fit_only else ("train", "test")) and
                name == f"clip-{i:02}.rgb" and
                bool(matches(digest)) and digest not in seen,
                "Unexpected role, path or duplicate target source")
        seen.add(digest)
        times, xy = rows_for(record["rows"])
        path = local_file(manifest.parent / name)
        require(path.stat().st_size == len(times) * side * side * 3, "Incomplete RGB24 frame file")
        exclusions = record.get("excludedUs", [])
        require(isinstance(exclusions, list) and len(exclusions) <= 256 and
                (not exclusions or role == "train"), "Unexpected training exclusions")
        previous_end = 0
        for pair in exclusions:
            require(isinstance(pair, list) and len(pair) == 2 and
                    all(type(x) is int for x in pair) and previous_end <= pair[0] < pair[1] <= 180_000_000 and
                    not any(pair[0] <= t < pair[1] for t in times), "Invalid or ignored training exclusion")
            previous_end = pair[1]
        scan = record.get("evaluationScan")
        if "evaluationScan" in record:
            require(role == "test" and same_fields(scan, "sampled accepted firstSampledUs lastSampledUs") and
                    all(type(v) is int for v in scan.values()) and
                    len(times) <= scan["accepted"] <= scan["sampled"] <= 180 and
                    0 <= scan["firstSampledUs"] <= times[0] < times[-1] <= scan["lastSampledUs"] <= 180_000_000 and
                    (scan["accepted"] < scan["sampled"] or
                     (scan["firstSampledUs"] == times[0] and scan["lastSampledUs"] == times[-1])),
                    "Invalid evaluation scan coverage")
        (train if role == "train" else test).append(Clip(role, path, digest, times, xy, side, exclusions, scan))
    if fit_only:
        return Appearance(subject, side, train, None)
    require(1 <= len(train) <= 5 and len(test) == 1, "Need separate target fitting and evaluation clips")
    photos = []
    if mixed:
        sources = data["trainingPhotos"]
        require(side == 512 and isinstance(sources, list) and 1 <= len(sources) <= 8,
                "Expected one to eight registered 512px training photos")
        for i, digest in enumerate(sources, 1):
            require(matches(digest) and digest not in seen, "Duplicate or invalid target photo")
            seen.add(digest)
            base = manifest.parent / "photos" / f"reference-{i:02}"
            path = local_file(base.with_suffix(".rgb"))
            times, xy = poses(base.with_suffix(".json"), subject)
            require(times == (0,) and path.stat().st_size == side * side * 3,
                    "Training photos must be registered single frames")
            photos.append(Clip("train", path, digest, times, xy, side))
    return Appearance(subject, side, train, test[0], photos)


def poses(path, subject):
    data = read_json(path)
    require(same_fields(data, "format version subject landmarkIds rows") and
            data["format"] == POSE_FORMAT and data["version"] == 1 and
            data["subject"] == subject and data["landmarkIds"] == LANDMARKS,
            "Expected poses retargeted to this target subject, not a donor dataset")
    return rows_for(data["rows"], min_rows=1, max_rows=720)


def frame_digest(frame):
    return hashlib.sha256(memoryview(frame).cast("B")).hexdigest()


def validate_holdout(train_pixels, test_pixels):
    """Refuse a duplicated holdout even when sources claim different hashes.

    This detects exact decoded frames only. Re-encoding, crops and another
    excerpt of the same session still require provenance and visual review.
    Called only after model fitting, before writing weights or metrics.
    """
    learned = {frame_digest(frame) for clip in train_pixels for frame in clip}
    repeated = sum(frame_digest(frame) in learned for frame in test_pixels)
    require(repeated == 0, "Holdout contains decoded fitting frames")
    return repeated
