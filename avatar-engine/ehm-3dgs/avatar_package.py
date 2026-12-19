"""Offline AvatarPackage v1 integrity checks. The worker owns semantics and approval."""

import hashlib
import json
import math
import os
import re
import stat
import sys
from contextlib import contextmanager
from pathlib import Path

_SCHEMA = json.loads(
    Path(__file__).with_name("manifest.schema.json").read_text("utf-8")
)
_FIELDS = _SCHEMA["properties"]
_LIMITS = _FIELDS["limits"]["const"]
_FILES = _FIELDS["files"]["required"]
_MANIFEST = "manifest.json"
_GENERATOR_VERSION = "1.0.0"


def _unique(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("Duplicate JSON key")
        obj[key] = value
    return obj


def _check_json(value, depth=1):
    if isinstance(value, (list, dict)):
        if depth > _LIMITS["maxJsonDepth"]:
            raise ValueError("JSON too deep")
        if isinstance(value, dict):
            for key in value:
                key.encode("utf-8")
            value = value.values()
        for item in value:
            _check_json(item, depth + 1)
    elif isinstance(value, float) and not math.isfinite(value):
        raise ValueError("Non-finite JSON number")
    elif isinstance(value, str):
        value.encode("utf-8")


def _object(data):
    try:
        obj = json.loads(data.decode("utf-8"), object_pairs_hook=_unique)
    except RecursionError as exc:
        raise ValueError("JSON too deep") from exc
    if isinstance(obj, dict):
        _check_json(obj)
        return obj
    raise ValueError("Expected JSON object")


def _matches(kind, value):
    return isinstance(value, str) and re.fullmatch(
        _SCHEMA["$defs"][kind]["pattern"], value
    )


def _metadata(persona_id, rig, generator, models):
    if not _matches("id", persona_id) or not _matches("id", rig):
        raise ValueError("Invalid personaId or rig")
    if not _matches("revision", generator):
        raise ValueError("Invalid generatorVersion")
    spec = _FIELDS["models"]
    if not isinstance(models, dict) or not 1 <= len(models) <= spec["maxProperties"]:
        raise ValueError("Invalid model count")
    model = spec["additionalProperties"]["properties"]
    for name, info in models.items():
        if (
            not _matches("id", name)
            or not isinstance(info, dict)
            or info.keys() != model.keys()
        ):
            raise ValueError("Invalid model name or fields")
        if not _matches("revision", info["version"]) or not _matches(
            "sha256", info["sha256"]
        ):
            raise ValueError("Invalid model version or weight digest")
        if info["license"] not in model["license"]["enum"]:
            raise ValueError("Invalid model license")


@contextmanager
def _directory(root, sealed):
    if not isinstance(root, Path) or ".." in root.parts:
        raise ValueError("Invalid package path")
    root = root.absolute()
    fd = None
    try:
        if sys.platform == "linux":
            # Pin the worker directory, refusing symlinks on every path component.
            for part in root.parts:
                child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                if fd is not None:
                    os.close(fd)
                fd = child
            root = Path(f"/proc/self/fd/{fd}")
        else:
            for path in (*reversed(root.parents), root):
                info = path.lstat()
                if not stat.S_ISDIR(info.st_mode) or _reparse(info):
                    raise ValueError("Expected plain package directory")
        expected = set(_FILES)
        if sealed:
            expected.add(_MANIFEST)
        with os.scandir(root) as entries:
            for entry in entries:
                if entry.name not in expected:
                    raise ValueError("Unexpected package entry")
                expected.remove(entry.name)
        if expected:
            raise ValueError("Incomplete package")
        yield root
    except OSError as exc:
        raise ValueError("Package I/O failed") from exc
    finally:
        if fd is not None:
            os.close(fd)


def _reparse(info):
    return getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT


def _tensor(path, stream):
    try:
        from safetensors import SafetensorError, safe_open
    except ImportError as exc:
        raise ValueError("The offline worker requires safetensors") from exc

    size = int.from_bytes(stream.read(8), "little")
    if not 0 < size <= _LIMITS["maxTensorHeaderBytes"]:
        raise ValueError("Invalid tensor header size")
    _object(stream.read(size))
    if sys.platform == "linux":
        path = Path(f"/proc/self/fd/{stream.fileno()}")
    try:
        with safe_open(str(path), framework="np") as tensors:
            if not tensors.keys():
                raise ValueError("Empty tensor file")
    except SafetensorError as exc:
        raise ValueError("Invalid safetensors file") from exc


def _read(path):
    tensor = path.suffix == ".safetensors"
    limit = _LIMITS["maxTensorBytes" if tensor else "maxJsonBytes"]
    if path.name == _MANIFEST:
        limit = _LIMITS["maxManifestBytes"]
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or _reparse(info) or info.st_nlink != 1:
        raise ValueError(f"Expected regular file without links: {path.name}")
    if not 0 < info.st_size <= limit:
        raise ValueError(f"Invalid file size: {path.name}")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags | getattr(os, "O_NONBLOCK", 0)), "rb") as stream:
        if not os.path.samestat(info, os.fstat(stream.fileno())):
            raise ValueError("Package entry changed")
        if tensor:
            _tensor(path, stream)
            stream.seek(0)
            return hashlib.file_digest(stream, "sha256").hexdigest()
        data = stream.read(limit + 1)
        if len(data) != info.st_size:
            raise ValueError("Package entry changed")
        obj = _object(data)
        return obj if path.name == _MANIFEST else hashlib.sha256(data).hexdigest()


def validate_package(root: Path, persona_id: str) -> dict:
    """Check structure, persona binding and file digests without loading weights."""
    with _directory(root, sealed=True) as directory:
        manifest = _read(directory / _MANIFEST)
        if manifest.keys() != _FIELDS.keys() or manifest["personaId"] != persona_id:
            raise ValueError("Invalid manifest fields or persona mismatch")
        if type(manifest["version"]) is not int or manifest["version"] != 1:
            raise ValueError("Unsupported package version")
        limits = manifest["limits"]
        if limits != _LIMITS or any(type(n) is not int for n in limits.values()):
            raise ValueError("Invalid package limits")
        _metadata(
            persona_id,
            manifest["rig"],
            manifest["generatorVersion"],
            manifest["models"],
        )
        files = manifest["files"]
        if not isinstance(files, dict) or files.keys() != set(_FILES):
            raise ValueError("Invalid file list")
        for name in _FILES:
            if (
                not _matches("sha256", files[name])
                or _read(directory / name) != files[name]
            ):
                raise ValueError(f"Invalid SHA-256: {name}")
        return manifest


def seal_package(root: Path, persona_id: str, rig: str, models: dict) -> dict:
    """Create manifest.json exclusively after checking all five payloads."""
    _metadata(persona_id, rig, _GENERATOR_VERSION, models)
    with _directory(root, sealed=False) as directory:
        manifest = {
            "version": 1,
            "personaId": persona_id,
            "rig": rig,
            "generatorVersion": _GENERATOR_VERSION,
            "models": {name: info.copy() for name, info in models.items()},
            "files": {name: _read(directory / name) for name in _FILES},
            "limits": _LIMITS.copy(),
        }
        data = json.dumps(manifest, sort_keys=True, allow_nan=False).encode("utf-8")
        if len(data) > _LIMITS["maxManifestBytes"]:
            raise ValueError("Manifest too large")
        with (directory / _MANIFEST).open("xb") as stream:
            stream.write(data)
        return manifest
