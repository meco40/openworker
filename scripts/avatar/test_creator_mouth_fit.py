"""Synthetic, in-memory tests for the Creator mouth fitter."""

import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import torch

if __package__:
    from .creator_mouth_fit import _calibrate, fit_mouth
else:
    from creator_mouth_fit import _calibrate, fit_mouth


def source(gaps, light=120, angle=0., width=40):
    n = len(gaps)
    xy = np.zeros((n, 22, 2), np.float32)
    xy[:, 0], xy[:, 3] = [24, 32], [104, 32]
    d = np.array([np.cos(angle), np.sin(angle)]) * width
    normal = np.array([-d[1], d[0]])
    center = np.array([64, 70])
    xy[:, 14], xy[:, 15] = center - d / 2, center + d / 2
    frames = np.full((n, 128, 128, 3), light, np.uint8)
    y, x = np.mgrid[:128, :128]
    u = ((x - 64) * d[0] + (y - 70) * d[1]) / width ** 2
    v = ((x - 64) * normal[0] + (y - 70) * normal[1]) / width ** 2
    for i, gap in enumerate(gaps):
        for j, offset in enumerate([-.02, gap - .02, -.09, gap + .06]):
            xy[i, 16 + j] = center + normal * offset
        frames[i, (abs(u) < .45) & (v >= -.09) & (v < gap + .06)] = [155, 40, 55]
        frames[i, (abs(u) < .34) & (v >= -.02) & (v < gap - .02)] = 25
        frames[i, (abs(u) < .28) & (v >= -.02) & (v < min(.05, gap - .02))] = 235
    return SimpleNamespace(role="train", xy=xy / 127, times=tuple(range(n)),
                           side=128, pixels=Mock(return_value=frames))


class MouthFitTest(unittest.TestCase):
    device = torch.device("cpu")

    def test_rotated_registration_and_signed_offsets(self):
        result = fit_mouth([source([.20], angle=.37)], [], self.device)
        np.testing.assert_allclose(result["anchors"], [[-.02, .18, -.09, .26, .5]], atol=1e-6)
        texture = result["textures"][0]
        self.assertGreater(texture[33, 48].min(), 190)
        self.assertLess(texture[39, 48].max(), 40)
        self.assertGreater(int(texture[28, 48, 0]) - int(texture[28, 48, 1]), 70)

    def test_local_highlight_does_not_bleach_lips(self):
        patches = np.full((2, 64, 96, 3), 135, np.float32)
        patches[1, 13:29, 23:72] = 211
        patches[1, 32, 48] = 12
        _calibrate(patches, 0)
        self.assertLess(float(patches[1, 20, 54, 0]), 149)
        self.assertLess(float(patches[1, 32, 48, 0]), 14)
        self.assertGreater(float(patches[1, 32, 4, 0]), 126)
        np.testing.assert_allclose(patches[0], 135, atol=.01)

    def test_detail_requires_training_identity_time_and_checksum(self):
        from creator_mouth import detail_for
        with TemporaryDirectory() as root:
            clip = SimpleNamespace(role="train", rgb=Path(root) / "clip.rgb",
                                   source_hash="a" * 64, times=(12, 34000))
            raw = bytes(96 * 64 * 3 * 2)
            clip.rgb.with_suffix(".mouth.rgb").write_bytes(raw)
            header = clip.rgb.with_suffix(".mouth.json")
            meta = {"sourceSha256": clip.source_hash, "ptsUs": list(clip.times),
                    "sha256": hashlib.sha256(raw).hexdigest()}
            header.write_text(json.dumps(meta))
            self.assertEqual(detail_for(clip).shape, (2, 64, 96, 3))
            for bad in [{"ptsUs": [13, 34000]}, {"sha256": "0"*64}, {"sourceSha256": "1"*64}]:
                header.write_text(json.dumps({**meta, **bad}))
                with self.assertRaisesRegex(ValueError, "does not match"):
                    detail_for(clip)
            clip.role = "test"
            with self.assertRaisesRegex(ValueError, "training clips"):
                detail_for(clip)

    def test_training_only_before_pixel_access(self):
        train, test = source([0]), source([.1])
        test.role = "test"
        for clips, photos in [([train, test], []), ([train], [test])]:
            with self.assertRaisesRegex(ValueError, "training"):
                fit_mouth(clips, photos, self.device)
        train.pixels.assert_not_called()
        test.pixels.assert_not_called()

    def test_invalid_geometry_and_neutral_light(self):
        clip = source([.2, .1, .3], light=90)
        clip.xy[1, 15] = clip.xy[1, 14]
        clip.xy[2, 14:20, 0] -= .34
        result = fit_mouth([clip], [source([0], 135), source([.1], 110)], self.device)
        self.assertEqual(result["counts"], [1, 1, 1])
        self.assertTrue(all(type(n) is int for n in result["counts"]))
        np.testing.assert_allclose(result["textures"][:, 32, 4], 135, atol=1)
        with self.assertRaisesRegex(ValueError, "No valid"):
            fit_mouth([], [], self.device)

    def test_diversity_bounds_and_repeatability(self):
        clips = [source(np.linspace(0, .4, 45), width=w) for w in (32, 40, 52)]
        result = fit_mouth(clips, [], self.device)
        repeat = fit_mouth(clips, [], self.device)
        anchors = result["anchors"]
        self.assertEqual(result["textures"].shape, (len(anchors), 64, 96, 3))
        self.assertEqual(result["textures"].dtype, np.uint8)
        self.assertEqual(anchors.dtype, np.float32)
        self.assertEqual(result["scale"].dtype, np.float32)
        self.assertEqual(result["scale"].shape, (5,))
        self.assertTrue(np.all(result["scale"] > 0))
        self.assertLessEqual(len(anchors), 32)
        self.assertLess((anchors[:, 1] - anchors[:, 0]).min(), .02)
        self.assertGreater((anchors[:, 1] - anchors[:, 0]).max(), .34)
        self.assertGreater(anchors[:, 4].max(), .6)
        for key in ("textures", "anchors", "scale"):
            np.testing.assert_array_equal(result[key], repeat[key])

    def test_sharp_exemplar_wins_without_averaging(self):
        clip = source([.2, .2])
        frames = clip.pixels.return_value
        frames[0] = 120
        result = fit_mouth([clip], [], self.device)
        self.assertEqual(len(result["textures"]), 1)
        self.assertGreater(result["textures"][0, 33, 48].min(), 220)
        self.assertLess(result["textures"][0, 39, 48].max(), 35)


if __name__ == "__main__":
    unittest.main()
