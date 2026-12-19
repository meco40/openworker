"""Offline validation of decoded LivePoseFrame JSON. See live_pose.schema.json for units."""

import json
import math
from pathlib import Path

_SCHEMA = json.loads(
    Path(__file__).with_suffix(".schema.json").read_text(encoding="utf-8")
)


def _validate(value, spec, path):
    """Follow only the local definitions and closed shapes used by this contract."""
    if "$ref" in spec:
        spec = _SCHEMA["$defs"][spec["$ref"].removeprefix("#/$defs/")]
    kind = spec["type"]
    if kind == "object":
        if not isinstance(value, dict):
            raise ValueError(f"{path}: expected object")
        fields = spec["properties"]
        if value.keys() != fields.keys():
            raise ValueError(
                f"{path}: missing or unknown fields {value.keys() ^ fields.keys()}"
            )
        for key, child in fields.items():
            _validate(value[key], child, f"{path}.{key}")
    elif kind == "array":
        if (
            not isinstance(value, list)
            or not spec["minItems"] <= len(value) <= spec["maxItems"]
        ):
            raise ValueError(f"{path}: expected array of length {spec['minItems']}")
        for index, item in enumerate(value):
            _validate(item, spec["items"], f"{path}[{index}]")
        tolerance = spec.get("x-unitNormTolerance")
        if tolerance is not None and abs(math.hypot(*value) - 1) > tolerance:
            raise ValueError(f"{path}: expected unit quaternion")
    elif kind == "string":
        if not isinstance(value, str) or value not in spec["enum"]:
            raise ValueError(f"{path}: expected one of {spec['enum']}")
    elif kind in ("integer", "number"):
        # JSON Schema integers include 1.0, but never booleans. Bounds also reject NaN/Inf.
        if type(value) not in (int, float):
            raise ValueError(f"{path}: expected {kind}")
        if kind == "integer" and isinstance(value, float) and not value.is_integer():
            raise ValueError(f"{path}: expected integer")
        if "const" in spec:
            if value != spec["const"]:
                raise ValueError(f"{path}: expected {spec['const']}")
        elif not spec["minimum"] <= value <= spec["maximum"]:
            raise ValueError(
                f"{path}: expected {spec['minimum']} through {spec['maximum']}"
            )
    else:
        raise ValueError(f"{path}: unsupported schema type {kind}")


def validate_pose(frame: dict) -> None:
    """Raise ValueError with the failing field path. Never normalize or mutate input."""
    _validate(frame, _SCHEMA, "$")


def validate_sequence(frames) -> None:
    """Validate a nonempty iterable once. Each call starts an independent timeline."""
    try:
        iterator = iter(frames)
    except TypeError as exc:
        raise ValueError("expected an iterable of frames") from exc
    previous = None
    for index, frame in enumerate(iterator):
        _validate(frame, _SCHEMA, f"$[{index}]")
        timestamp = frame["timestampUs"]
        if previous is not None and timestamp <= previous:
            raise ValueError(
                f"$[{index}].timestampUs: expected strictly increasing time"
            )
        previous = timestamp
    if previous is None:
        raise ValueError("expected at least one frame")
