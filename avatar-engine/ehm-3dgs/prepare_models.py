"""Provision the pinned offline model tree. All payloads are opaque bytes.

Include both VGG16 and LPIPS for training or omit both for legacy inputs.

tracker.zip includes VPoser (vposer_v1_0 and V02_05). Check your Max Planck
Society (MPG) license before use. Preparation grants no commercial rights.
"""

import argparse
import hashlib
import os
import re
import stat
import zipfile
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from types import MappingProxyType

SHA256 = MappingProxyType(
    {
        "dinov2-source.zip": "04276715cddb29d45d05bff3a6fc132224dc27749b279ac98ad2ce4620e20d48",
        "dinov2_vitb14_pretrain.pth": "0b8b82f85de91b424aded121c7e1dcc2b7bc6d0adeea651bf73a13307fad8c73",
        "FLAME2020.zip": "67ab3cda35a7782e852a1128e3137ac04f361e129b2fcfe508fb737a65fe1bc0",
        "guava-source.zip": "cd58f60031288c33037502b38b18d427ac625ef3a52781cde3a73771b8b59902",
        "guava.zip": "6942c9807fd262e59b1f090f5d578b95dd3bddf84461fda118398d61cd254e11",
        "mask2former/config.json": "86e17340334de554d19f0ed176ca97ada069b72a40dfc880db6d07043e9a56ec",
        "mask2former/model.safetensors": "3550e8b21381d082c4d12b06a4b7c5f0f4a530125eee4c5f264b1e5f43dfab80",
        "resnet50-0676ba61.pth": "0676ba61b6795bbe1773cffd859882e5e297624d384b6993f7c9e683e722fb8a",
        "rvm_mobilenetv3_fp32.onnx": "88d4531297118f595bf2fd60f6f566aec2e559393802d1f436c380f0cbbd2828",
        "SMPLX_NEUTRAL_2020.npz": "bdf06146e27d92022fe5dadad3b9203373f6879eca8e4d8235359ee3ec6a5a74",
        "tracker-source.zip": "9f3eeb3b46af479510ab2cb4c0ed52d429a6f1c897d131b54a0bb4ecb0208cc3",
        "tracker.zip": "bbe0fc29062e7a8c90e7c46b18ac804cd39dd2e16df752eda8372055cd6a4608",
    }
)

MODELS = {
    key: {"version": version, "sha256": SHA256[file], "license": "private"}
    for key, file, version in (
        ("guava", "guava.zip", "best_160000"),
        # The private tracker archive also covers pretrained/vposer/ in this manifest.
        ("tracker", "tracker.zip", "0b3e90d5"),
        ("smplx", "SMPLX_NEUTRAL_2020.npz", "2020"),
        ("flame", "FLAME2020.zip", "2020"),
        ("rvm", "rvm_mobilenetv3_fp32.onnx", "1.0.0"),
        ("dinov2", "dinov2_vitb14_pretrain.pth", "vitb14"),
        ("mask2former", "mask2former/model.safetensors", "22c4a2f1"),
        ("resnet50", "resnet50-0676ba61.pth", "0676ba61"),
    )
}

TRAINING_ASSETS = MappingProxyType(
    {
        "vgg16-397923af.pth": (
            553433881,
            "397923af8e79cdbb6a7127f12361acd7a2f83e06b05044ddf496e83de57a5bf0",
        ),
        "lpips-vgg-v0.1.pth": (
            7289,
            "a78928a0af1e5f0fcb1f3b9e8f8c3a2a5a3de244d830ad5c1feddc79b8432868",
        ),
    }
)

SOURCES = {
    "guava-source.zip": "guava",
    "tracker-source.zip": "tracker",
    "dinov2-source.zip": "hub/facebookresearch_dinov2_main",
}
WEIGHTS = {
    "guava.zip": ("checkpoints", "guava/assets/GUAVA"),
    "tracker.zip": ("pretrained", "tracker"),
}
MAX_ENTRIES = 3000
MAX_FILE = 3 << 30
MAX_TOTAL = 10 << 30


def _check_path(path):
    if path.drive.startswith("\\\\"):
        raise ValueError("Expected a local path")
    for part in (*reversed(path.parents), path):
        info = part.lstat()
        attrs = getattr(info, "st_file_attributes", 0)
        if stat.S_ISLNK(info.st_mode) or attrs & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError(f"Link or reparse point: {part}")
    return info


def _verified_files(source, stack):
    _check_path(source / "mask2former")
    names = {p.name for p in source.iterdir() if p.name != "mask2former"}
    names.update("mask2former/" + p.name for p in (source / "mask2former").iterdir())
    pins = dict(SHA256)
    if names & TRAINING_ASSETS.keys():
        pins.update({name: digest for name, (_, digest) in TRAINING_ASSETS.items()})
    if names != pins.keys():
        raise ValueError("Missing or unexpected model files")

    files = {}
    for name, digest in pins.items():
        path = source / name
        info = _check_path(path)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_size > 7 << 30
        ):
            raise ValueError(f"Invalid input file: {name}")
        if name in TRAINING_ASSETS and info.st_size != TRAINING_ASSETS[name][0]:
            raise ValueError(f"Size mismatch: {name}")
        stream = stack.enter_context(path.open("rb"))
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError(f"SHA-256 mismatch: {name}")
        stream.seek(0)
        files[name] = stream
    return files, pins


def _member_path(info):
    name = info.orig_filename
    parts = name.removesuffix("/").split("/")
    kind = stat.S_IFMT(info.external_attr >> 16)
    if (
        name != info.filename
        or len(name) > 240
        or info.flag_bits & 1
        or info.external_attr & stat.FILE_ATTRIBUTE_REPARSE_POINT
        or kind not in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG)
        or (info.is_dir() and info.file_size)
        or info.file_size > MAX_FILE
    ):
        raise ValueError(f"Unsafe ZIP entry: {name!r}")
    for part in parts:
        if (
            not re.fullmatch(r"[a-zA-Z0-9_.=+-]+", part)
            or part.endswith(".")
            or re.fullmatch(
                r"CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]", part.split(".")[0], re.IGNORECASE
            )
        ):
            raise ValueError(f"Unsafe ZIP path: {name!r}")
    return parts


def _archive_plan(name, archive):
    entries = archive.infolist()
    if not entries or len(entries) > MAX_ENTRIES:
        raise ValueError(f"Invalid entry count: {name}")
    root = _member_path(entries[0])[0]
    seen = set()
    for info in entries:
        parts = _member_path(info)
        key = "/".join(parts).lower()
        if key in seen or parts[0] != root or (len(parts) == 1 and not info.is_dir()):
            raise ValueError(f"Duplicate or unexpected ZIP path: {info.filename}")
        seen.add(key)
        if name == "FLAME2020.zip":
            continue
        if name in SOURCES:
            dest = Path(SOURCES[name], *parts[1:])
        else:
            expected, base = WEIGHTS[name]
            if root != expected:
                raise ValueError(f"Unexpected ZIP root: {name}")
            dest = Path(base, *parts)
        yield dest, archive, info

    if name == "FLAME2020.zip":
        model = archive.getinfo("FLAME2020/generic_model.pkl")
        for project in ("guava", "tracker"):
            yield (
                Path(project, "assets/FLAME/FLAME2020/generic_model.pkl"),
                archive,
                model,
            )
            yield Path(project, "assets/SMPLX/flame_generic_model.pkl"), archive, model


def _plan(files, stack):
    for name, stream in files.items():
        if name.endswith(".zip"):
            archive = stack.enter_context(zipfile.ZipFile(stream))
            yield from _archive_plan(name, archive)
        elif name == "SMPLX_NEUTRAL_2020.npz":
            for project in ("guava", "tracker"):
                yield Path(project, "assets/SMPLX", name), stream, None
        else:
            dest = (
                Path("hub/checkpoints", name) if name.endswith(".pth") else Path(name)
            )
            yield dest, stream, None


def _copy(stream, path, size, digest=None):
    checksum = hashlib.sha256() if digest else None
    with path.open("xb") as output:
        while chunk := stream.read(1024 * 1024):
            size -= len(chunk)
            if size < 0:
                raise ValueError("Payload exceeds declared size")
            if checksum:
                checksum.update(chunk)
            output.write(chunk)
        if size:
            raise ValueError("Truncated payload")
        if checksum and checksum.hexdigest() != digest:
            raise ValueError("Input changed during preparation")


def prepare_models(source: Path, new_dir: Path) -> int:
    """Verify all inputs before opening any ZIP. Return the number of bytes written."""
    source, new_dir = source.absolute(), new_dir.absolute()
    _check_path(new_dir.parent)
    _check_path(source)
    if os.path.lexists(new_dir) or new_dir.resolve().is_relative_to(source.resolve()):
        raise FileExistsError("NEW_DIR must be new and outside SOURCE")

    with ExitStack() as stack:
        files, pins = _verified_files(source, stack)
        plan = []
        total = 0
        for dest, stream, info in _plan(files, stack):
            size = info.file_size if info else os.fstat(stream.fileno()).st_size
            total += size
            if size > MAX_FILE or total > MAX_TOTAL:
                raise ValueError("Output size limit exceeded")
            plan.append((dest, stream, info, size))

        with TemporaryDirectory(dir=new_dir.parent) as tmp:
            tree = Path(tmp, "models")
            for dest, stream, info, size in plan:
                path = tree / dest
                if info and info.is_dir():
                    path.mkdir(parents=True, exist_ok=True)
                    continue
                path.parent.mkdir(parents=True, exist_ok=True)
                if info:
                    with stream.open(info) as member:
                        _copy(member, path, size)
                else:
                    stream.seek(0)
                    name = Path(stream.name).relative_to(source).as_posix()
                    _copy(stream, path, size, pins[name])
            if os.path.lexists(new_dir):
                raise FileExistsError("NEW_DIR already exists")
            tree.rename(new_dir)
    return total


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("SOURCE", type=Path)
    parser.add_argument("NEW_DIR", type=Path)
    args = parser.parse_args()
    try:
        print(f"Prepared {prepare_models(args.SOURCE, args.NEW_DIR)} bytes")
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        parser.error(str(error))
