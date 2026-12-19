import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

import learning_pack as lp
import numpy as np
from safetensors.numpy import save_file


def _digest(data):
    return hashlib.sha256(data).hexdigest()


def _ffmpeg(*args):
    return subprocess.check_output(["ffmpeg", "-v", "error", "-nostdin", *args])


class LearningPackTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(lp, "ROOT", self.root))
        self.output = self.root / "train.zip"
        for folder in ("fixed", "masks", "capture"):
            (self.root / folder).mkdir()
        (self.root / "fixed/identity.safetensors").write_bytes(b"fixed")
        self.mesh = {
            "triangles": np.array([[0, 1, 2]], np.int32),
            "regions": np.zeros(1, np.uint8),
        }
        self.seed = {
            **self.mesh,
            "face_ids": np.zeros(1, np.int64),
            "hair": np.zeros(1, bool),
            "bary": np.array([[1, 0, 0]], np.float32),
            "sh": np.zeros((1, 8, 3), np.float32),
            "opacity_logits": np.zeros(1, np.float32),
        }
        for key, dim in zip(
            ("quats", "features", "rgb", "log_scale", "offsets", "scales"),
            (4, 32, 3, 3, 3, 3),
            strict=True,
        ):
            self.seed[key] = np.ones((1, dim), np.float32)
        save_file(self.seed, self.root / "seed.safetensors", metadata={"step": "250"})

    def test_seed_rejects_personal_tags_and_extra_weights(self):
        for tags, extra in [({"name": "private"}, {}), ({}, {"prior": np.ones(1)})]:
            path = self.root / "other.safetensors"
            save_file({**self.seed, **extra}, path, metadata=tags)
            with self.assertRaises(ValueError):
                lp._seed(path)

    def test_isolated_archive(self):
        clips = {"holdout": {"sha256": "0" * 64, "videoSha256": "1" * 64}}
        src = {"version": 1, "clips": clips, "photos": []}
        masks = {"version": 1, "modelSha256": lp.RVM, "clips": {}, "photos": []}
        expected = {"seed.safetensors"}
        for i, role in enumerate((*lp.PHOTOS, *lp.VIDEOS)):
            video = role in lp.VIDEOS
            frames = 2 if video else 1
            media = "capture/" + role + (".mp4" if video else ".png")
            mask = "masks/" + (role + ".mkv" if video else f"photo-{i}.png")
            track = f"combined/{role}/tracks_gnm.safetensors"
            expected.update((media, mask, track))
            path, alpha = self.root / media, self.root / mask
            color = ["-f", "lavfi", "-i", f"color=0x{i + 1:x}00000:s=16x16:r=2:d=1"]
            if video:
                _ffmpeg(
                    *color,
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=duration=1",
                    "-c:v",
                    "mpeg4",
                    "-metadata",
                    "title=private",
                    path,
                )
                _ffmpeg(*color, "-pix_fmt", "gray", "-c:v", "ffv1", alpha)
            else:
                _ffmpeg(*color, "-frames:v", "1", path)
                alpha.write_bytes(path.read_bytes())
            sha = _digest(path.read_bytes())
            item = {"file": path.name, "sha256": sha, "width": 16, "height": 16}
            entry = {
                "file": alpha.name,
                "maskSha256": _digest(alpha.read_bytes()),
                "sourceSha256": sha,
                "frames": frames,
            }
            if video:
                raw = _ffmpeg("-i", path, "-map", "0:v", "-f", "rawvideo", "-")
                item.update(fps=2, durationSeconds=1, videoSha256=_digest(raw))
                clips[role], masks["clips"][role] = item, entry
            else:
                src["photos"].append(item)
                masks["photos"].append(entry)
            (self.root / track).parent.mkdir(parents=True)
            data = {
                **self.mesh,
                "frameIndex": np.arange(frames),
                "size": np.array([16, 16]),
                "seam": np.arange(3, dtype=float),
                "vertices": np.ones((frames, 3, 3), np.float32),
                "K": np.tile(np.eye(3, dtype=np.float32), (frames, 1, 1)),
            }
            tags = {"source": sha, "identity": _digest(b"fixed")}
            save_file(data, self.root / track, metadata=tags)
        hashes = {
            "clips": {r: c["sha256"] for r, c in clips.items()},
            "photos": [p["sha256"] for p in src["photos"]],
        }
        key = _digest(
            json.dumps(hashes, separators=(",", ":"), sort_keys=True).encode()
        )
        common = {"draft": False, "captureSha256": key}
        (self.root / "receipt.json").write_text(
            json.dumps({**common, "sources": src, "name": "private"})
        )
        (self.root / "masks/masks.json").write_text(
            json.dumps({**common, "version": 1, "modelSha256": lp.RVM, "masks": masks})
        )
        lp.pack(self.output)
        with ZipFile(self.output) as z:
            self.assertCountEqual(z.namelist(), [*expected, "manifest.json"])
            manifest = json.loads(z.read("manifest.json"))
            self.assertEqual(
                manifest["files"], {p: _digest(z.read(p)) for p in expected}
            )
            self.assertEqual(set(manifest["sources"]), {*lp.PHOTOS, *lp.VIDEOS})
            for name in z.namelist():
                self.assertNotIn(b"private", z.read(name))
                self.assertNotIn(b"holdout", z.read(name))
        for change in (
            {"frameIndex": np.array([1, 0])},
            {"triangles": np.array([[2, 1, 0]])},
        ):
            save_file({**data, **change}, self.root / track, metadata=tags)
            with self.assertRaisesRegex(ValueError, "frames or topology"):
                lp._track(
                    self.root / track, tags, tuple(self.mesh.values()), [16, 16], 2
                )
        (self.root / "masks/photo-0.png").write_bytes(b"wrong")
        with self.assertRaisesRegex(ValueError, "source or mask"):
            lp.pack(self.root / "bad.zip")
        (self.root / "capture/holdout.mp4").touch()
        with self.assertRaisesRegex(ValueError, "Studio"):
            lp.pack(self.root / "bad.zip")
