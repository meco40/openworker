"""CPU tests for calibrated photo targets."""

import hashlib
import os
import shutil
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import numpy as np
import torch
from photo_examples import load_photos
from safetensors.torch import save


class PhotoExamplesTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.gettempdir()) / f"photos-{uuid4()}"
        self.root.mkdir()
        self.addCleanup(shutil.rmtree, self.root)
        self.photos, self.masks, self.records = [], [], []
        self.track = {
            "frameIndex": torch.tensor([0]),
            "transforms": torch.eye(3, 4)[None, None],
            "pose": torch.tensor([[0.5, -0.5]]),
            "intrinsics": torch.tensor([[[900.0, 0, 10], [0, 800, 20], [0, 0, 1]]]),
            "yawDeg": torch.zeros(1),
        }
        self.add_photo(1001, 2000)
        for _ in range(3):
            self.add_photo()

    def write(self, name, data):
        (self.root / name).write_bytes(data)
        return hashlib.sha256(data).hexdigest()

    def add_photo(self, width=3, height=2):
        i = len(self.photos)
        name, mask = f"rgb-{i}.jpg", f"photo-{i}.png"
        sha = self.write(name, name.encode())
        png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + struct.pack(
            ">IIBB", width, height, 8, 0
        )
        self.photos.append(
            {"file": name, "sha256": sha, "width": width, "height": height}
        )
        self.masks.append(
            {
                "file": mask,
                "sourceSha256": sha,
                "frames": 1,
                "maskSha256": self.write(mask, png),
            }
        )
        digest = self.write(f"photo-{i}.safetensors", save(self.track))
        self.records.append({"sourceSha256": sha, "sha256": digest})

    def load(self):
        return load_photos(
            self.root,
            self.root,
            self.root,
            {"photos": self.photos},
            {"masks": {"photos": self.masks}},
            {"photos": self.records},
            1,
            2,
        )

    def test_legacy_and_incomplete_banks(self):
        self.assertEqual(load_photos(None, None, None, {}, {}, {}, 1, 2), [])
        for _ in range(3):
            self.add_photo()
        with self.assertRaises(ValueError):
            self.load()
        self.records.pop()
        with self.assertRaises(ValueError):
            self.load()

    def test_targets_and_calibration(self):
        def decode(source, size, photo, numpy):
            self.assertTrue(photo)
            self.assertEqual(os.lseek(source.fileno(), 0, os.SEEK_CUR), 0)
            pixel = 137 if source.name.endswith(".png") else [10, 20, 30]
            yield np.full((size["height"], size["width"], 3), pixel, np.uint8)

        with patch("photo_examples.decode_frames", decode):
            bank = self.load()
        self.assertEqual(len(bank), 4)
        (transforms, pose, camera), rgb, mask = bank[0]
        torch.testing.assert_close(transforms, self.track["transforms"][0])
        torch.testing.assert_close(pose, self.track["pose"][0])
        scale = torch.diag(torch.tensor([641 / 1001, 1280 / 2000, 1.0]))
        torch.testing.assert_close(camera, scale @ self.track["intrinsics"][0])
        self.assertEqual((rgb.shape, mask.shape), ((3, 1280, 641), (1280, 641)))
        self.assertEqual((rgb.dtype, mask.dtype), (torch.uint8, torch.uint8))
        self.assertEqual(rgb[:, 0, 0].tolist(), [10, 20, 30])
        self.assertEqual(mask[0, 0].item(), 137)
        self.assertEqual(bank[1][1].shape, (3, 2, 3))

    def test_invalid_track(self):
        for key in ("frameIndex", "intrinsics", "pose", "transforms"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                bad = self.track[key].clone()
                bad.view(-1)[0] = -2
                data = save({**self.track, key: bad})
                self.records[0]["sha256"] = self.write("photo-0.safetensors", data)
                self.load()

    def test_mismatched_metadata_or_files(self):
        for record, change in (
            (self.records[0], {"sourceSha256": self.photos[1]["sha256"]}),
            (self.records[0], {"sha256": "wrong"}),
            (self.masks[0], {"sourceSha256": "wrong"}),
            (self.masks[0], {"frames": True}),
            (self.masks[0], {"file": "../photo-0.png"}),
            (self.photos[0], {"file": "rgb-1.jpg"}),
            (self.masks[0], {"maskSha256": "wrong"}),
            (self.photos[0], {"width": 1000}),
        ):
            with (
                self.subTest(change=change),
                patch.dict(record, change),
                patch(
                    "photo_examples.decode_frames",
                    return_value=[np.zeros((1, 1, 3))],
                ),
                self.assertRaises(ValueError),
            ):
                self.load()
