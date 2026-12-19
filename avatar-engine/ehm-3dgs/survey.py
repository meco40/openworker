"""Local, non-recursive inventory. Only the first file per decoded video is in clips."""

import argparse
import hashlib
import json
import math
import os
import re
import stat
import subprocess
from fractions import Fraction
from pathlib import Path

from capture import _at_least_720p, _local_stat, _open_file, _probe, _supported_fps

_PHOTOS = {".jpg", ".jpeg", ".png", ".webp"}
_MEDIA = _PHOTOS | {".mp4", ".mov", ".webm"}
_MAX_FILES = 64
_MAX_SECONDS = 60
_INPUT = [
    "-protocol_whitelist",
    "fd",
    "-format_whitelist",
    "mov,matroska,webm",
    "-max_streams",
    "16",
    "-max_pixels",
    "100000000",
    "-i",
    "fd:",
]


def _run(source, args, timeout):
    source.seek(0)
    result = subprocess.run(
        args, stdin=source, capture_output=True, check=True, timeout=timeout
    )
    if result.stderr:
        raise ValueError("Media decoding error")
    return result.stdout.decode("utf-8")


def _fingerprints(source, audio):
    # Keep every decoded frame, independent of container timestamps and rotation tags.
    output = _run(
        source,
        [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-xerror",
            "-abort_on",
            "empty_output_stream",
            "-noautorotate",
            *_INPUT,
            "-map",
            "0:V:0",
            "-map",
            "0:a:0?",
            "-fps_mode",
            "passthrough",
            "-c:v",
            "rawvideo",
            "-c:a",
            "pcm_f32le",
            "-t",
            str(_MAX_SECONDS + 1),
            "-progress",
            "pipe:1",
            "-f",
            "streamhash",
            "-hash",
            "sha256",
            "pipe:1",
        ],
        180,
    )
    # Never accept a truncated fingerprint if the container understated its duration.
    times = re.findall(r"^out_time_us=(-?\d+)$", output, re.MULTILINE)
    if not times or max(map(int, times)) > _MAX_SECONDS * 1_000_000:
        raise ValueError("Invalid decoded duration")
    # streamhash v1 writes type and algorithm, v2 writes the byte count instead.
    hashes = re.findall(
        r"^(\d+),(?:[va],SHA256=| *\d+, *)([a-f0-9]{64})$", output, re.MULTILINE
    )
    if [index for index, _ in hashes] != (["0", "1"] if audio else ["0"]):
        raise ValueError("Invalid stream fingerprints")
    return {"videoSha256": hashes[0][1], "audioSha256": hashes[1][1] if audio else None}


def _clip(source):
    data = json.loads(
        _run(
            source,
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                (
                    "stream=codec_type,width,height,duration,avg_frame_rate:"
                    "stream_disposition=attached_pic:format=duration"
                ),
                "-of",
                "json",
                *_INPUT,
            ],
            15,
        )
    )
    streams = data["streams"]
    videos = [
        s
        for s in streams
        if s["codec_type"] == "video"
        and not s.get("disposition", {}).get("attached_pic")
    ]
    audio = sum(s["codec_type"] == "audio" for s in streams)
    if len(videos) != 1 or audio > 1:
        raise ValueError("Expected one video and at most one audio stream")
    video = videos[0]
    width, height = video["width"], video["height"]
    fps = float(Fraction(video["avg_frame_rate"]))
    if (
        type(width) is not int
        or type(height) is not int
        or min(width, height) <= 0
        or not math.isfinite(fps)
        or fps <= 0
    ):
        raise ValueError("Invalid dimensions or frame rate")
    container = data.get("format", {})
    duration = float(video.get("duration", container.get("duration")))
    if not 0 < duration <= _MAX_SECONDS or any(
        not 0 <= float(s["duration"]) <= _MAX_SECONDS
        for s in [container, *streams]
        if "duration" in s
    ):
        raise ValueError(f"Expected at most {_MAX_SECONDS} seconds")

    warnings = []
    if not 16 <= duration <= 22:
        warnings.append("duration_outside_16_22s")
    if not _at_least_720p(width, height):
        warnings.append("below_720p")
    if not _supported_fps(fps):
        warnings.append("fps_outside_24_or_29_31")
    if not audio:
        warnings.append("missing_audio")
    return {
        "width": width,
        "height": height,
        "durationSeconds": duration,
        "fps": fps,
        "hasAudio": bool(audio),
        "warnings": warnings,
        **_fingerprints(source, audio),
    }


def _media_names(root):
    if root.drive.startswith("\\"):
        raise ValueError("Expected a local capture directory")
    for path in (*reversed(root.parents), root):
        if not stat.S_ISDIR(_local_stat(path).st_mode):
            raise ValueError("Expected a directory")
    names = []
    with os.scandir(root) as entries:
        for entry in entries:
            if Path(entry.name).suffix.lower() in _MEDIA:
                if len(names) >= _MAX_FILES:
                    raise ValueError(f"Expected at most {_MAX_FILES} media files")
                names.append(entry.name)
    return sorted(names)


def survey(root: Path) -> dict:
    """Inspect local files without assigning roles. Invalid media abort the inventory."""
    root = Path(root).absolute()
    try:
        names = _media_names(root)
    except OSError as error:
        raise ValueError("Cannot read capture directory") from error
    clips, duplicates, photos = [], [], []
    seen = {}
    for name in names:
        photo = Path(name).suffix.lower() in _PHOTOS
        try:
            with _open_file(root, name) as source:
                digest = hashlib.file_digest(source, "sha256").hexdigest()
                source.seek(0)
                metadata = _probe(source, "photo") if photo else _clip(source)
        except ValueError as error:
            raise ValueError(f"{name}: {error}") from error
        except (
            OSError,
            subprocess.SubprocessError,
            KeyError,
            TypeError,
            AttributeError,
            ArithmeticError,
            RecursionError,
        ) as error:
            raise ValueError(f"{name}: cannot read or decode media") from error
        item = {"file": name, "sha256": digest, **metadata}
        if photo:
            photos.append(item)
        elif item["videoSha256"] in seen:
            duplicates.append({**item, "duplicateOf": seen[item["videoSha256"]]})
        else:
            seen[item["videoSha256"]] = name
            clips.append(item)
    return {"clips": clips, "duplicates": duplicates, "photos": photos}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    try:
        print(json.dumps(survey(parser.parse_args().root), indent=2, allow_nan=False))
    except ValueError as error:
        parser.error(str(error))
