import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np
from model_cache import verify
from predict_head import camera, sources, studio_roi
from tracks import read_prediction


class StudioTest(unittest.TestCase):
    def test_isolation_before_reading_any_frames(self):
        for roles in ([], ["front", "front"], ["speech", "holdout"], ["unknown"]):
            with self.assertRaises(ValueError):
                list(sources(Path("/no-receipt"), roles))

    def test_studio_camera_preserves_pixels(self):
        np.testing.assert_array_equal(
            camera(720, 1280), [[1280, 0, 360], [0, 1280, 640], [0, 0, 1]]
        )
        model = Mock()
        studio_roi(model, 720, 1280)
        np.testing.assert_array_equal(
            model.roi_from_points.call_args.args[0], [[0, 0], [720, 720]]
        )

    def test_wrong_hash_refused_before_fitting(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with (root / "speech.npz").open("xb") as f:
                np.savez(f, source=np.array("mismatch"))
            with self.assertRaisesRegex(ValueError, "wrong source"):
                read_prediction(root, "speech", {"sha256": "expected"})
            with patch("model_cache.ASSETS", {"data": (3, "0" * 64)}):
                (root / "data").write_bytes(b"bad")
                with self.assertRaisesRegex(ValueError, "invalid SHA-256"):
                    verify(root / "data", "data")
