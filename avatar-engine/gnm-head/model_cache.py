"""Fetch only Google's pinned GNM v4 head and large regressors, never media."""

import argparse
import hashlib
import tempfile
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HEAD = "gnm-v4/v4_0/gnm_head.npz"
GLR = "glr-v4/v4_0/tflite/glr_head_large"
GMR = "gmr-v4/v4_0/tflite/gmr_head"
REVS = {
    "gnm-v4": "e79c193317f634d9d608118cd15035fe7ed69a03",
    "glr-v4": "e7139c988ea7c1c6f0fc481fc0a5d7198f0f217a",
    "gmr-v4": "d035e2875e132e7b82924862c5e05974b041364c",
}
ASSETS = {
    HEAD: (
        53838789,
        "89bfb586614cf9baf7afbbe552877d6e96ea9d1877117fb8d01ebca0b0a2fc44",
    ),
    GLR + "/metadata.json": (
        74506,
        "6e3426d4e9d84eeef0fc6fd29b00ed01ce7ea57d7da85e729a00c16bf41102b2",
    ),
    GMR + "/metadata.json": (
        1615,
        "2f5a27643cbf29a6d534668f2228aa8b86e2d701e61c9c78d19225025dad15e8",
    ),
    GLR + "/model.tflite": (
        1587717808,
        "78a9d416fa61f290d0c1a22be8a60626e0b6ce4befab048b8f8ba0e5039459cc",
    ),
    GMR + "/model.tflite": (
        1872660656,
        "6ad55f8ce0404940b7ac1da758ec7a663f7b433de20f6d3146c41506ddf7e877",
    ),
}


def verify(path, name):
    size, expected = ASSETS[name]
    if path.is_symlink() or path.stat().st_size != size:
        raise ValueError(f"{name}: invalid model size or link")
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise ValueError(f"{name}: invalid SHA-256")


def cache(root, *, download=False):
    def one(name):
        path = root / name
        if not path.resolve().is_relative_to(root.resolve()):
            raise ValueError("Invalid cache location")
        if download and not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            repo, subpath = name.split("/", 1)
            url = f"https://huggingface.co/google/{repo}/resolve/{REVS[repo]}/{subpath}"
            with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
                local = Path(tmp) / "data"
                with (
                    urllib.request.urlopen(url, timeout=120) as src,
                    local.open("xb") as out,
                ):
                    while data := src.read(1048576):
                        if out.tell() + len(data) > ASSETS[name][0]:
                            raise ValueError(f"Oversized download for {name}")
                        out.write(data)
                verify(local, name)
                path.hardlink_to(local)
        else:
            verify(path, name)
        print(f"Verified {name}", flush=True)

    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(one, ASSETS))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--download", action="store_true")
    args = parser.parse_args()
    cache(args.root, download=args.download)
