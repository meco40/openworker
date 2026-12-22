"""EHM rig for Take1 clips in the studio role layout (corpus phase 3, pilot).

Runs inside betaclaw-ehm:tracker with the image's own EHM code (/engine, baked in).
It calls the unchanged track_worker steps _track and _export, which run track()
and export_rig(). Differences to track_worker.main:

- No check_sources: the Take1 clips do not meet the studio rules (18-22 s per learning
  clip, 16-22 s holdout, no duplicate content check across roles beyond track()).
  Metadata is probed here with ffprobe and OpenCV. track() still checks every SHA-256
  against the file bytes before tracking.
- The four clip slots and six photos come from /capture/manifest.json.

Expects /capture (read-only, copies of the source files plus manifest.json),
/weights (the verified EHM model tree, read-only), an empty /output and a
writable /tmp. Writes /output/tracks.json, prior.safetensors and one file per slot.
"""

import hashlib
import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

CAPTURE = Path("/capture")
OUTPUT = Path("/output")
PHOTO_EXT = {".png"}


def sha256(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def probe_video(path):
    raw = subprocess.run(
        [
            "ffprobe", "-v", "error", "-print_format", "json",
            "-show_entries", "format=duration:stream=codec_type,width,height,avg_frame_rate",
            str(path),
        ],
        check=True, capture_output=True, text=True,
    ).stdout
    data = json.loads(raw)
    video = next(s for s in data["streams"] if s["codec_type"] == "video")
    num, den = video["avg_frame_rate"].split("/")
    return {
        "width": int(video["width"]),
        "height": int(video["height"]),
        "fps": int(num) / int(den),
        "durationSeconds": float(data["format"]["duration"]),
        "hasAudio": any(s["codec_type"] == "audio" for s in data["streams"]),
    }


def probe_photo(path):
    import cv2

    image = cv2.imread(str(path))
    if image is None:
        raise ValueError(f"Unreadable photo {path.name}")
    height, width = image.shape[:2]
    return {"width": int(width), "height": int(height)}


def build_capture(manifest):
    clips = {}
    for slot, name in manifest["clips"].items():
        path = CAPTURE / name
        clips[slot] = {"file": name, "sha256": sha256(path), **probe_video(path)}
    photos = []
    for name in manifest["photos"]:
        path = CAPTURE / name
        if path.suffix not in PHOTO_EXT:
            raise ValueError(f"Expected a PNG photo: {name}")
        photos.append({"file": name, "sha256": sha256(path), **probe_photo(path)})
    return {"version": 1, "clips": clips, "photos": photos}


def main():
    import track_worker as tw
    from capture import learning_roles

    manifest = json.loads((CAPTURE / "manifest.json").read_text("utf-8"))
    if any(OUTPUT.iterdir()):
        raise SystemExit("Output must be empty")
    if tw.tree_digest(tw.WEIGHTS) != tw.TREE:
        raise SystemExit("Model tree mismatch")
    capture = build_capture(manifest)
    learning_roles(capture, with_hands=False)
    print("Capture", json.dumps({k: v["file"] for k, v in capture["clips"].items()}), flush=True)
    with TemporaryDirectory() as temp:
        scratch = Path(temp)
        # draft=False, quality=True: the same 1001-step fit as the studio run (track.ps1 -Quality).
        tw._launch(tw._track, capture, scratch, False, False, True)
        tw._launch(tw._export, capture, scratch, False, False)
    print("Rig exported", flush=True)


if __name__ == "__main__":
    sys.exit(main())
