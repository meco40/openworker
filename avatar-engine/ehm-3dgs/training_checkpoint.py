"""Atomic, CPU-readable training state in one safetensors file."""

import json
import math
import os
import stat
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

import torch
from avatar_package import _object
from capture import _local_stat
from safetensors import SafetensorError
from safetensors.torch import load, save

_MAX_BYTES = 3 << 30
_MAX_HEADER = 4 << 20
_FORMAT = "ehm-training-v1"


@contextmanager
def _checkpoint_path(path, binding):
    if type(binding) is not str or not binding.strip() or len(binding) > _MAX_HEADER:
        raise ValueError("Invalid checkpoint binding")
    if not isinstance(path, Path) or not path.name or ".." in path.parts:
        raise ValueError("Invalid checkpoint path")
    path = path.absolute()
    fd = None
    try:
        # Keep the worker's directory pinned through the atomic replacement.
        if sys.platform == "linux":
            for part in path.parent.parts:
                child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                if fd is not None:
                    os.close(fd)
                fd = child
            path = Path(f"/proc/self/fd/{fd}") / path.name
        else:
            for parent in reversed(path.parents):
                if not stat.S_ISDIR(_local_stat(parent).st_mode):
                    raise ValueError("Invalid checkpoint directory")
        yield path
    except OSError as exc:
        raise ValueError("Checkpoint I/O failed") from exc
    finally:
        if fd is not None:
            os.close(fd)


def _file_info(path):
    info = _local_stat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Expected a regular checkpoint without links")
    return info


def _check_tensor(tensor):
    if tensor.is_floating_point() or tensor.is_complex():
        for chunk in tensor.view(-1).split(1 << 20):
            if not torch.isfinite(chunk).all():
                raise ValueError("Non-finite checkpoint tensor")


def _encode(state):
    tensors = {}
    size = 0

    def encode(value, depth=0):
        nonlocal size
        if depth > 32:
            raise ValueError("Checkpoint state too deep")
        if isinstance(value, torch.Tensor):
            if value.layout != torch.strided or value.is_meta or value.is_quantized:
                raise ValueError("Expected a dense checkpoint tensor")
            size += value.nbytes
            if size > _MAX_BYTES:
                raise ValueError("Checkpoint too large")
            name = str(len(tensors))
            tensors[name] = value.detach()
            return {"tensor": name}
        if isinstance(value, dict):
            pairs = []
            for key, item in value.items():
                if type(key) not in (int, str):
                    raise ValueError("Expected int or str checkpoint key")
                pairs.append([key, encode(item, depth + 1)])
            return {"dict": pairs}
        if type(value) in (tuple, list):
            items = [encode(item, depth + 1) for item in value]
            return {"tuple": items} if type(value) is tuple else items
        if value is None or type(value) in (int, float, str, bool):
            return value
        raise ValueError("Unsupported checkpoint value")

    if not isinstance(state, dict):
        raise TypeError("Expected checkpoint dict")
    tree = json.dumps(encode(state), allow_nan=False, separators=(",", ":"))
    if len(tree) > _MAX_HEADER:
        raise ValueError("Checkpoint metadata too large")
    # Check the combined size before copying any shared views or GPU storage.
    for name, value in tensors.items():
        tensor = value.to("cpu", copy=True, memory_format=torch.contiguous_format)
        _check_tensor(tensor)
        tensors[name] = tensor
    return tree, tensors


def _decode(tree, tensors):
    def decode(node):
        if isinstance(node, list):
            return [decode(item) for item in node]
        if not isinstance(node, dict):
            return node
        if len(node) != 1:
            raise ValueError("Invalid checkpoint node")
        tag, items = next(iter(node.items()))
        if tag == "tensor" and isinstance(items, str) and items in tensors:
            tensor = tensors.pop(items)
            _check_tensor(tensor)
            return tensor
        if tag == "tuple" and isinstance(items, list):
            return tuple(decode(item) for item in items)
        if tag == "dict" and isinstance(items, list):
            result = {}
            for pair in items:
                if not isinstance(pair, list) or len(pair) != 2:
                    raise ValueError("Invalid checkpoint entry")
                key, item = pair
                if type(key) not in (int, str) or key in result:
                    raise ValueError("Invalid or duplicate checkpoint key")
                result[key] = decode(item)
            return result
        raise ValueError("Invalid checkpoint tag or tensor reference")

    result = decode(tree)
    if not isinstance(result, dict) or tensors:
        raise ValueError("Invalid checkpoint root or unused tensors")
    return result


def _header(data, binding):
    length = int.from_bytes(data[:8], "little")
    if not 0 < length <= min(_MAX_HEADER, len(data) - 8):
        raise ValueError("Invalid checkpoint header size")
    header = _object(data[8 : 8 + length])
    meta = header.pop("__metadata__", None)
    if (
        not isinstance(meta, dict)
        or meta.keys() != {"format", "binding", "state"}
        or meta["format"] != _FORMAT
        or meta["binding"] != binding
        or not isinstance(meta["state"], str)
    ):
        raise ValueError("Invalid checkpoint metadata or binding")
    if header.keys() != {str(i) for i in range(len(header))}:
        raise ValueError("Unexpected checkpoint tensor names")
    for spec in header.values():
        if not isinstance(spec, dict) or spec.keys() != {
            "dtype",
            "shape",
            "data_offsets",
        }:
            raise ValueError("Invalid checkpoint tensor descriptor")
        shape = spec["shape"]
        # Zero-sized tensors can hide dimensions that overflow PyTorch strides.
        if (
            not isinstance(shape, list)
            or len(shape) > 64
            or any(type(n) is not int or n < 0 for n in shape)
            or math.prod(max(1, n) for n in shape) > _MAX_BYTES
        ):
            raise ValueError("Invalid checkpoint tensor shape")
    return _object(meta["state"].encode("utf-8"))


def save_checkpoint(path: Path, binding: str, state: dict) -> None:
    """Replace the checkpoint only after the complete file has been flushed."""
    with _checkpoint_path(path, binding) as target:
        try:
            _file_info(target)
        except FileNotFoundError:
            pass
        tree, tensors = _encode(state)
        metadata = {"format": _FORMAT, "binding": binding, "state": tree}
        try:
            data = save(tensors, metadata=metadata)
        except (SafetensorError, KeyError, RuntimeError) as exc:
            raise ValueError("Invalid checkpoint tensors") from exc
        if len(data) > _MAX_BYTES:
            raise ValueError("Checkpoint too large")
        _header(data, binding)
        fd, tmp = tempfile.mkstemp(dir=target.parent)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(fd)
                info = os.fstat(fd)
            if not os.path.samestat(info, _file_info(Path(tmp))):
                raise ValueError("Checkpoint temporary file changed")
            os.replace(tmp, target)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise


def read_checkpoint(path: Path, binding: str) -> dict:
    """Validate the binding and restore detached CPU tensors."""
    with _checkpoint_path(path, binding) as source:
        info = _file_info(source)
        if not 8 < info.st_size <= _MAX_BYTES:
            raise ValueError("Invalid checkpoint size")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
        with os.fdopen(
            os.open(source, flags | getattr(os, "O_NONBLOCK", 0)), "rb"
        ) as stream:
            if not os.path.samestat(info, os.fstat(stream.fileno())):
                raise ValueError("Checkpoint changed while opening")
            data = stream.read(info.st_size)
            if len(data) != info.st_size or stream.read(1):
                raise ValueError("Checkpoint size changed")
    tree = _header(data, binding)
    try:
        with torch.device("cpu"):
            tensors = load(data)
    except (SafetensorError, KeyError, RuntimeError, OverflowError) as exc:
        raise ValueError("Invalid checkpoint tensors") from exc
    return _decode(tree, tensors)
