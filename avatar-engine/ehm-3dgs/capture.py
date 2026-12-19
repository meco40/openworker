"""Offline capture v1. Checks file integrity and media metadata, not visual quality."""

import hashlib
import json
import os
import re
import stat
import subprocess
from contextlib import contextmanager
from pathlib import Path

LEARNING = ("speech", "turns", "gesturesA", "gesturesB")
CHEST_UP = ("speech", "turns", "idle_expr")
MIN_HOLDOUT_FRAMES = 384
MAX_FRAMES = 720
_MANIFEST_LIMIT = 64 * 1024


def learning_roles(capture, *, with_hands=None):
    """Only complete v1 role sets are valid. Never infer from individual clips."""
    clips = capture["clips"]
    if isinstance(clips, dict):
        for roles in (CHEST_UP, LEARNING):
            if clips.keys() == {*roles, "holdout"}:
                if with_hands is not None and with_hands != (roles == LEARNING):
                    raise ValueError("Capture roles do not match with_hands")
                return roles
    raise ValueError(
        "Expected speech, turns, holdout and either idle_expr or gesturesA and gesturesB"
    )


def _unique_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate JSON key")
    return result


def _local_stat(path):
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or (
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    ):
        raise ValueError("Links and reparse points are not allowed")
    return info


@contextmanager
def _open_file(root, name):
    if (
        not isinstance(name, str)
        or not name
        or name.endswith((".", " "))
        or re.search(r'[<>:"/\\|?*\x00-\x1f]', name)
        or re.fullmatch(
            r"(?i)(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(\..*)?", name
        )
    ):
        raise ValueError("Expected a local filename")
    path = root / name
    before = _local_stat(path)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or not before.st_size:
        raise ValueError("Expected a non-empty regular file without hard links")
    with path.open("rb") as source:
        if not os.path.samestat(before, os.fstat(source.fileno())):
            raise ValueError("File replaced while opening")
        yield source
        after = _local_stat(path)
        if (
            not os.path.samestat(before, after)
            or after.st_nlink != 1
            or after.st_size != before.st_size
            or after.st_mtime_ns != before.st_mtime_ns
        ):
            raise ValueError("File changed during inspection")


def _check_orientation(item):
    for key, value in item.get("tags", {}).items():
        if (key.lower() == "rotate" and float(value) % 360) or (
            key.lower() == "orientation" and str(value) != "1"
        ):
            raise ValueError("Normalize rotation and EXIF orientation before capture")
    for side in item.get("side_data_list", []):
        if float(side.get("rotation", 0)) % 360:
            raise ValueError("Normalize rotation before capture")
        # A vertical flip can have zero rotation (EXIF orientation 4).
        if "displaymatrix" in side:
            rows = side["displaymatrix"].strip().splitlines()
            matrix = [int(x) for row in rows for x in row.split()[1:3]]
            if matrix[:4] != [65536, 0, 0, 65536]:
                raise ValueError("Normalize display matrix before capture")


def _supported_fps(fps):
    return 23.97 <= fps <= 24.03 or 29 <= fps <= 31


def _at_least_720p(width, height):
    return min(width, height) >= 720 and max(width, height) >= 1280


def _probe(source, slot, *, draft=False):
    # fd: keeps the hashed handle seekable for MP4 and denies secondary file/URL reads.
    photo = slot not in (*LEARNING, *CHEST_UP, "holdout")
    formats = "jpeg_pipe,png_pipe,webp_pipe" if photo else "mov,matroska,webm"
    decode = []
    if photo:
        decode = ["-count_frames", "-read_intervals", "%+#2", "-err_detect", "explode"]
    elif slot == "holdout":
        decode = ["-count_frames", "-err_detect", "explode"]
    result = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-protocol_whitelist",
            "fd",
            "-format_whitelist",
            formats,
            "-max_streams",
            "16",
            "-max_pixels",
            "100000000",
            "-show_entries",
            (
                "stream=codec_type,width,height,duration,avg_frame_rate,"
                "nb_frames,nb_read_frames:stream_disposition=attached_pic:format=duration"
                ":format_tags=rotate,orientation,Orientation"
                ":stream_tags=rotate,orientation,Orientation:stream_side_data=rotation,displaymatrix"
                + (
                    ":frame_tags=Orientation,orientation:frame_side_data=rotation,displaymatrix"
                    if photo
                    else ""
                )
            ),
            "-of",
            "json",
            *decode,
            "-i",
            "fd:",
        ],
        stdin=source,
        capture_output=True,
        check=True,
        timeout=15,
    )
    if result.stderr:
        raise ValueError("Media decoding error")
    data = json.loads(result.stdout)
    streams = data["streams"]
    videos = [
        s
        for s in streams
        if s["codec_type"] == "video"
        and not s.get("disposition", {}).get("attached_pic")
    ]
    if len(videos) != 1:
        raise ValueError("Expected one video or photo stream")
    video = videos[0]
    _check_orientation(data.get("format", {}))
    _check_orientation(video)
    for frame in data.get("frames", []):
        _check_orientation(frame)
    width, height = video["width"], video["height"]
    if type(width) is not int or type(height) is not int or min(width, height) <= 0:
        raise ValueError("Invalid dimensions")
    dimensions = {"width": width, "height": height}
    if photo:
        if video.get("nb_read_frames") != "1":
            raise ValueError("Expected one decoded photo frame")
        return dimensions

    duration = float(video.get("duration", data.get("format", {}).get("duration")))
    numerator, denominator = video["avg_frame_rate"].split("/")
    fps = int(numerator) / int(denominator)
    audio = any(s["codec_type"] == "audio" for s in streams)
    if draft:
        if not 1 <= duration <= 30 or not 1 <= fps <= 60 or max(width, height) > 4096:
            raise ValueError("Invalid draft video")
    else:
        min_seconds = 16 if slot == "holdout" else 18
        if not min_seconds <= duration <= 22:
            raise ValueError(f"Expected {min_seconds}–22 seconds")
        if not _at_least_720p(width, height):
            raise ValueError("Expected at least 720p")
        if not _supported_fps(fps):
            raise ValueError("Expected 23.97–24.03 or 29–31 fps")
        if slot in ("speech", "holdout") and not audio:
            raise ValueError("Missing audio stream")
    if slot == "holdout":
        frames = int(video.get("nb_read_frames", 0))
        if not MIN_HOLDOUT_FRAMES <= frames <= MAX_FRAMES:
            raise ValueError(
                f"Expected {MIN_HOLDOUT_FRAMES}–{MAX_FRAMES} decoded holdout frames"
            )
    elif draft:
        frames = int(video.get("nb_frames", round(duration * fps)))
        if not 4 <= frames <= MAX_FRAMES:
            raise ValueError(f"Expected 4–{MAX_FRAMES} draft frames")
    return {**dimensions, "durationSeconds": duration, "fps": fps, "hasAudio": audio}


def inspect_capture(root: Path, *, draft=False, with_hands=None) -> dict:
    """Inspect learning clips, holdout and 4–6 photos from capture.json."""
    seen = set()

    def inspect(name, slot):
        try:
            with _open_file(root, name) as source:
                digest = hashlib.file_digest(source, "sha256").hexdigest()
                if digest in seen:
                    raise ValueError("Duplicate capture content")
                seen.add(digest)
                source.seek(0)
                metadata = _probe(source, slot, draft=draft)
            return {"file": name, "sha256": digest, **metadata}
        except ValueError as error:
            raise ValueError(f"{slot}: {error}") from error
        except (
            OSError,
            subprocess.SubprocessError,
            KeyError,
            TypeError,
            AttributeError,
            ArithmeticError,
            RecursionError,
        ) as error:
            raise ValueError(f"{slot}: cannot read file or probe media") from error

    try:
        root = Path(root).absolute()
        if root.drive.startswith("\\\\"):
            raise ValueError("Expected a local capture directory")
        for directory in (*reversed(root.parents), root):
            if not stat.S_ISDIR(_local_stat(directory).st_mode):
                raise ValueError("Expected a directory")
        with _open_file(root, "capture.json") as source:
            raw = source.read(_MANIFEST_LIMIT + 1)
        if len(raw) > _MANIFEST_LIMIT:
            raise ValueError("Capture manifest too large")
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_keys)
        if not isinstance(data, dict) or data.keys() != {"version", "clips", "photos"}:
            raise ValueError("Invalid capture manifest")
        if type(data["version"]) is not int or data["version"] != 1:
            raise ValueError("Expected capture version 1")
        clips, photos = data["clips"], data["photos"]
        roles = learning_roles(data, with_hands=with_hands)
        if not isinstance(photos, list) or not 4 <= len(photos) <= 6:
            raise ValueError("Expected 4–6 photos")
        return {
            "version": 1,
            "clips": {slot: inspect(clips[slot], slot) for slot in (*roles, "holdout")},
            "photos": [inspect(name, f"photos[{i}]") for i, name in enumerate(photos)],
        }
    except (OSError, TypeError, RecursionError) as error:
        raise ValueError("Cannot read capture.json") from error
