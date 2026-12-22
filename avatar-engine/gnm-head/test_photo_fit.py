import json
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np
import torch._dynamo  # noqa: F401 - patch.dict(sys.modules) would drop a first import and break the next one
from hair_shell import _VIEWS
from photo_fit import fit_photos
from safetensors.torch import load_file


class PhotoFitTest(unittest.TestCase):
    def test_six_view_cpu_fit(self):
        triangles = np.array([[0, 1, 2]] * 3, np.int32)
        regions = np.array([0, 2, 6], np.uint8)
        seed = {
            "face_ids": np.array([0], np.int64),
            "hair": np.array([True]),
            "bary": np.array([[0.5, 0.25, 0.25]], np.float32),
            "offsets": np.zeros((1, 3), np.float32),
            "scales": np.full((1, 3), 0.01, np.float32),
            "rgb": np.full((1, 3), 0.4, np.float32),
        }
        photos = {
            name: {
                "vertices": np.array([[0, 0, 1], [1, 0, 1], [0, 1, 1]], np.float32),
                "K": np.eye(3, dtype=np.float32),
                "rgb": np.full((6, w, 3), 204, np.uint8),
                "alpha": np.full((6, w), 128, np.uint8),
            }
            for w, name in enumerate(_VIEWS, 8)
        }
        trained = []

        def rasterization(
            means, quats, scales, opacity, colors, *, width, height, **kwargs
        ):
            self.assertEqual(colors.shape, (1, 3))
            if colors.requires_grad:
                trained.append(width)
            alpha = opacity.expand(1, height, width, 1)
            return colors * alpha, alpha, {}

        gsplat = Mock(rasterization=rasterization)
        with (
            tempfile.TemporaryDirectory() as temp,
            patch.dict("sys.modules", gsplat=gsplat),
        ):
            output = Path(temp) / "fit"
            args = photos, triangles, regions, seed, output
            fit_photos(*args, steps=12, device="cpu")
            self.assertEqual(trained, list(range(8, 14)) * 2)
            initial, final = output / "step_0000", output / "step_0012"
            before = json.loads((initial / "metrics.json").read_text())
            after = json.loads((final / "metrics.json").read_text())
            for w, name in enumerate(_VIEWS, 8):
                self.assertAlmostEqual(
                    before[name]["rgb_mae"], 0.8 * 128 / 255 - 0.2, places=5
                )
                self.assertAlmostEqual(
                    before[name]["alpha_mae"], 128 / 255 - 0.5, places=5
                )
                for region in ("eyes_mae", "mouth_mae"):
                    self.assertLess(after[name][region], before[name][region])
                self.assertLess(after[name]["loss"], before[name]["loss"])
                for folder in (initial, final):
                    png = (folder / f"{name}.png").read_bytes()
                    self.assertEqual(struct.unpack_from(">II", png, 16), (w, 6))
            state = load_file(final / "splats.safetensors")
            self.assertEqual(state["hair"].tolist(), [True])
            with self.assertRaises(FileExistsError):
                fit_photos(*args, steps=0, device="cpu")


if __name__ == "__main__":
    unittest.main()
