"""Creator 2.0 offline entry point. Never imports checkpoints as Python objects."""

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

from avatar_package import _object, validate_package
from capture import LEARNING as LEARNING  # noqa: PLC0414 - public worker v1 API
from capture import _open_file, inspect_capture, learning_roles
from quality_gate import evaluate, report_digest

CAPTURE = Path("/capture")
MODELS = Path("/models")
OUTPUT = Path("/output")
RUN = Path("/run-data")
TRACKS = Path("/tracks")
MASKS = Path("/masks")


def digest(path):
    with _open_file(path.parent, path.name) as src:
        return hashlib.file_digest(src, "sha256").hexdigest()


def read_object(path):
    with _open_file(path.parent, path.name) as src:
        data = src.read(4 * 1024**2 + 1)
    if len(data) > 4 * 1024**2:
        raise ValueError("JSON too large")
    return _object(data)


def write_json(path, obj):
    with path.open("x", encoding="utf-8") as out:
        json.dump(obj, out, sort_keys=True, indent=2, allow_nan=False)
        out.write("\n")


def check_sources(root, *, draft=False):
    """Reject remuxed duplicates and holdout audio reused by a training clip."""
    from survey import _fingerprints

    sources = inspect_capture(root, draft=draft)
    video_hashes = set()
    audio_hashes = set()
    for slot in (*learning_roles(sources), "holdout"):
        clip = sources["clips"][slot]
        with _open_file(root, clip["file"]) as source:
            hashes = _fingerprints(source, clip["hasAudio"])
        video, audio = hashes["videoSha256"], hashes["audioSha256"]
        if video in video_hashes or (
            slot == "holdout" and audio and audio in audio_hashes
        ):
            raise ValueError(f"{slot}: repeated video or overlapping holdout audio")
        video_hashes.add(video)
        audio_hashes.add(audio)
        clip.update(hashes)
    return sources


def capture_digest(sources):
    # Exclude filenames and FFmpeg version-dependent media metadata.
    return report_digest(
        {
            "clips": {slot: item["sha256"] for slot, item in sources["clips"].items()},
            "photos": [item["sha256"] for item in sources["photos"]],
        }
    )


def assessment(root, persona, review):
    """Only complete packages with their actual rendered holdout can pass."""
    folder = root / "avatar.bcgs"
    from prepare_models import MODELS as expected_models

    manifest = validate_package(folder, persona)
    if manifest["rig"] != "ehm" or manifest["models"] != expected_models:
        raise ValueError("Unrecognized offline rig or model versions")
    report = read_object(folder / "report.json")
    if digest(root / "holdout.mp4") != report.get("renderSha256"):
        raise ValueError("Holdout hash mismatch")
    if report.get("version") == 2:

        def result(name):
            path = root / name
            return read_object(path) if path.exists() else None

        replay = result("replay.json")
        reasons = evaluate(
            report, review, metrics=result("metrics.json"), replay=replay
        )
        if replay is not None and replay.get("rawRgbSha256") != read_object(
            folder / "calibration.json"
        ).get("rawRgbSha256"):
            reasons.append(
                "RGB-Prüfsumme stimmt nicht mit dem exportierten Paket überein."
            )
    else:
        reasons = evaluate(report, review)
    return {
        "go": not reasons,
        "reasons": reasons,
        "reportSha256": report_digest(report),
    }


def run(args):
    if args.action == "probe":
        from cuda_probe import probe

        return probe()
    if args.action == "survey":
        from survey import survey

        return survey(CAPTURE)
    if args.action == "replay":
        from playback import replay

        return replay(RUN, TRACKS, args.persona)
    if args.action == "measure":
        from holdout_metrics import measure_holdout

        return measure_holdout(RUN, TRACKS, CAPTURE, args.persona)
    if args.action == "review":
        review_file = RUN / "review.json"
        return assessment(
            RUN,
            args.persona,
            read_object(review_file) if review_file.exists() else None,
        )

    capture = check_sources(CAPTURE, draft=args.draft)
    learning_roles(capture, with_hands=args.with_hands)
    key = capture_digest(capture)
    if args.action == "check":
        return {"captureSha256": key, "draft": args.draft, "sources": capture}

    if any(OUTPUT.iterdir()):
        raise ValueError("Output directory must be empty")
    if args.action == "matte":
        from matting import matte

        model = MODELS / "rvm_mobilenetv3_fp32.onnx"
        index = matte(CAPTURE, capture, model, OUTPUT)
        receipt = {
            "version": 1,
            "captureSha256": key,
            "draft": args.draft,
            "modelSha256": digest(model),
            "masks": index,
        }
        write_json(OUTPUT / "masks.json", receipt)
        return receipt

    from training import train

    receipt = read_object(MASKS / "masks.json")
    if (
        receipt.get("version") != 1
        or receipt.get("draft") is not args.draft
        or receipt.get("captureSha256") != key
    ):
        raise ValueError("Training requires matching masks and recording mode")
    train(
        CAPTURE,
        capture,
        key,
        MASKS,
        receipt,
        TRACKS,
        OUTPUT,
        args.persona,
        args.steps,
        quality=args.quality,
        premium=args.premium,
        resume=Path("/resume") if args.resume else None,
        fitted=Path("/fitted") if args.fitted else None,
        student=args.student,
    )
    return assessment(OUTPUT, args.persona, None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action",
        choices=[
            "probe",
            "survey",
            "check",
            "matte",
            "train",
            "review",
            "replay",
            "measure",
        ],
    )
    parser.add_argument("--persona")
    parser.add_argument(
        "--draft",
        action="store_true",
        help="Process non-qualifying footage without release eligibility",
    )
    parser.add_argument("--steps", type=int, default=1200)
    parser.add_argument("--quality", action="store_true")
    parser.add_argument("--with-hands", action="store_true", default=None)
    parser.add_argument("--premium", action="store_true")
    parser.add_argument("--student", action="store_true")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--resume", action="store_true")
    source.add_argument("--fitted", action="store_true")
    args = parser.parse_args()
    if args.student and not args.fitted:
        parser.error("--student requires --fitted")
    if args.resume or args.fitted:
        args.premium = True
    if args.premium:
        args.quality = True
    if args.with_hands and args.action not in ("check", "matte", "train"):
        parser.error("--with-hands requires a capture")
    if args.quality and args.action != "train":
        parser.error("--quality is only valid for training")
    if args.draft and args.action not in ("check", "matte", "train"):
        parser.error("--draft is only valid for check, matte and train")
    if args.action in ("train", "review", "replay", "measure") and not args.persona:
        parser.error("--persona is required")
    if not 4 <= args.steps <= 100000:
        parser.error("Expected 4–100000 training steps")
    try:
        result = run(args)
        print(json.dumps(result, indent=2, ensure_ascii=False, allow_nan=False))
        if result.get("ok") is False:
            return 1
        if args.action == "review" and not result["go"]:
            return 2
        if args.action == "replay" and result.get("matchesOriginal") is False:
            return 2
        return 0
    except (
        OSError,
        ValueError,
        RuntimeError,
        ImportError,
        KeyError,
        TypeError,
        subprocess.SubprocessError,
    ) as error:
        print(
            json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False),
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
