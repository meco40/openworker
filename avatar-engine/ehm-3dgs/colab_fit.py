"""Pack learning inputs offline. No held-out frames, audio or raw model archives."""

import argparse
import importlib.util
import json
import os
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from capture import learning_roles
from worker import (
    CAPTURE,
    MASKS,
    TRACKS,
    capture_digest,
    check_sources,
    digest,
    read_object,
)


def pack(output, draft):
    from survey import _fingerprints

    capture = check_sources(CAPTURE, draft=draft)
    roles = learning_roles(capture)
    tracks = read_object(TRACKS / "tracks.json")
    masks = read_object(MASKS / "masks.json")
    key = capture_digest(capture)
    for record in (tracks, masks):
        if record["captureSha256"] != key or record["draft"] is not draft:
            raise ValueError("Mismatched capture")
    if tracks.get("quality") is not True:
        raise ValueError("Need quality tracking")
    capture["clips"]["holdout"] = {"sha256": capture["clips"]["holdout"]["sha256"]}
    with (
        ZipFile(
            output,
            "x",
            compression=ZIP_DEFLATED,
            compresslevel=2,
            strict_timestamps=False,
        ) as z,
        tempfile.TemporaryDirectory() as tmp,
    ):

        def add(src, dest, sha):
            if digest(src) != sha:
                raise ValueError(f"Bad digest: {src.name}")
            z.write(src, dest)

        z.writestr("capture.json", json.dumps(capture))
        engine = Path(__file__).parent
        for src in (*engine.glob("*.py"), *engine.glob("*.schema.json")):
            if not src.name.startswith("test_"):
                z.write(src, src.name)
        z.write(TRACKS / "tracks.json", "tracks/tracks.json")
        z.write(MASKS / "masks.json", "masks/masks.json")
        for slot in roles:
            clip = capture["clips"][slot]
            path = Path(tmp) / clip["file"]
            subprocess.run(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-nostdin",
                    "-n",
                    "-i",
                    str(CAPTURE / clip["file"]),
                    "-map",
                    "0:V:0",
                    "-c:v",
                    "copy",
                    "-an",
                    "-map_metadata",
                    "-1",
                    "-map_chapters",
                    "-1",
                    str(path),
                ],
                check=True,
                timeout=120,
            )
            with path.open("rb") as stream:
                if _fingerprints(stream, False)["videoSha256"] != clip["videoSha256"]:
                    raise ValueError("Video differs after dropping audio")
            z.write(path, "capture/" + clip["file"])
            mask = masks["masks"]["clips"][slot]
            add(MASKS / f"{slot}.mkv", f"masks/{slot}.mkv", mask["maskSha256"])
            track = tracks["clips"][slot]
            add(
                TRACKS / f"{slot}.safetensors",
                f"tracks/{slot}.safetensors",
                track["sha256"],
            )
            if "handsSha256" in track:
                add(
                    TRACKS / f"{slot}-hands.safetensors",
                    f"tracks/{slot}-hands.safetensors",
                    track["handsSha256"],
                )
        for i, photo in enumerate(capture["photos"]):
            add(CAPTURE / photo["file"], "capture/" + photo["file"], photo["sha256"])
            add(
                MASKS / f"photo-{i}.png",
                f"masks/photo-{i}.png",
                masks["masks"]["photos"][i]["maskSha256"],
            )
            add(
                TRACKS / f"photo-{i}.safetensors",
                f"tracks/photo-{i}.safetensors",
                tracks["photos"][i]["sha256"],
            )
        for name in ("prior", "detail", "decoder"):
            add(
                TRACKS / f"{name}.safetensors",
                f"tracks/{name}.safetensors",
                tracks[name + "Sha256"],
            )
        z.write("/usr/local/bin/ffmpeg", "bin/ffmpeg")
        add(
            Path(importlib.util.find_spec("guava_styleunet").origin),
            "guava_styleunet.py",
            "3a90d2908079d7759b2434ac67301a62b14f9f9e0f3406b1b8b074d31547a6de",
        )
        z.write("/usr/share/licenses/guava/LICENSE", "GUAVA-LICENSE")
    print(output.stat().st_size, digest(output))


def fit(root, persona, steps, resume, student, preview, *, anatomy=False):
    output = root / "result"
    if (student or anatomy) and not (output / "fitted.safetensors").is_file():
        raise FileNotFoundError(
            "Run fit --resume first: missing result/fitted.safetensors"
        )

    import torch
    from training import train

    if (
        "A100" not in torch.cuda.get_device_name()
        or torch.cuda.get_device_properties(0).total_memory < 38 * 1024**3
    ):
        raise ValueError("Expected A100 with at least 38 GiB")
    os.environ["PATH"] = str(root / "bin") + os.pathsep + os.environ["PATH"]
    os.environ["EHM_CHECKPOINTS"] = str(root / "checkpoints")
    capture = read_object(root / "capture.json")
    receipt = read_object(root / "masks/masks.json")
    key = capture_digest(capture)
    if receipt["captureSha256"] != key or set(capture["clips"]["holdout"]) != {
        "sha256"
    }:
        raise ValueError("Expected isolated training inputs")
    if not student and not anatomy:
        output.mkdir(exist_ok=resume)
    train(
        root / "capture",
        capture,
        key,
        root / "masks",
        receipt,
        root / "tracks",
        output,
        persona,
        steps,
        quality=True,
        premium=True,
        fit_only=True,
        resume=output if resume else None,
        fitted=output if student or anatomy else None,
        anatomy_targets=root / "learning-points.safetensors" if anatomy else None,
        student=student,
        preview=preview,
    )


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("pack", "fit", "details"))
    parser.add_argument("--draft", action="store_true")
    mode = parser.add_mutually_exclusive_group()
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--persona", default="avatar-local")
    mode.add_argument("--student", action="store_true")
    mode.add_argument("--preview", action="store_true")
    parser.add_argument("--steps", type=int, default=28000)
    args = parser.parse_args(argv)
    if args.resume and args.student:
        parser.error(
            "--student starts from the frozen teacher, not a training checkpoint"
        )
    if args.action == "details":
        if args.draft or args.preview or args.student or args.resume:
            parser.error("details requires a frozen Teacher and training landmarks")
        fit(Path.cwd(), args.persona, args.steps, False, False, False, anatomy=True)
    elif args.action == "pack":
        pack(Path("/output/learning.zip"), args.draft)
    else:
        fit(
            Path.cwd(),
            args.persona,
            args.steps,
            args.resume,
            args.student,
            args.preview,
        )


if __name__ == "__main__":
    main()
