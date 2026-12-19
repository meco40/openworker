"""Camera calibration for offline playback, without rendering."""

import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import torch
from playback import load_motion, scale_motion


class PlaybackTests(unittest.TestCase):
    def setUp(self):
        self.camera = torch.tensor(
            [[900.0, 3.0, 480.0], [0.0, 960.0, 540.0], [0.0, 0.0, 1.0]]
        ).repeat(2, 1, 1)
        self.motion = {"intrinsics": self.camera.clone(), "pose": torch.zeros(2, 1)}

    def test_downscale_both_orientations_without_mutating_track(self):
        for size in ((1920, 1080, 1280, 720), (1080, 1920, 720, 1280)):
            with self.subTest(size=size):
                scaled = scale_motion(self.motion, *size)
                self.assertIsNot(scaled, self.motion)
                self.assertIs(scaled["pose"], self.motion["pose"])
                scale = torch.diag(torch.tensor([2 / 3, 2 / 3, 1.0]))
                torch.testing.assert_close(scaled["intrinsics"], scale @ self.camera)
                torch.testing.assert_close(self.motion["intrinsics"], self.camera)
        self.assertIs(scale_motion(self.motion, 1280, 720, 1280, 720), self.motion)

    def test_reject_upscaling_distortion_and_invalid_dimensions(self):
        for size in (
            (640, 360, 1280, 720),
            (1920, 1081, 1280, 720),
            (1920, 1080, 720, 1280),
            (0, 0, 0, 0),
            (1920.0, 1080, 1280, 720),
        ):
            with self.subTest(size=size), self.assertRaises(ValueError):
                scale_motion(self.motion, *size)

    def test_load_validates_original_track_then_applies_calibration(self):
        config = {"tracksSha256": "tracks", "poseDim": 1}
        report = {
            "captureSha256": "capture",
            "holdoutSha256": "video",
            "frames": 384,
            "width": 720,
            "height": 1280,
        }
        info = {
            "captureSha256": "capture",
            "synthetic": False,
            "clips": {"holdout": {"sourceSha256": "video", "sha256": "motion"}},
        }
        training, reload = Mock(), Mock()
        training._load.return_value = self.motion
        reload.load_avatar.return_value.anchors = torch.tensor([0])

        def load():
            with patch("playback.read_object", side_effect=[config, report, info]):
                return load_motion(Path("run"), Path("tracks"), "test")[1]

        with (
            patch.dict("sys.modules", training=training, reload_avatar=reload),
            patch("playback.digest", return_value="tracks"),
        ):
            self.assertIs(load(), self.motion)
            report["frames"] = 383
            with self.assertRaisesRegex(ValueError, "Invalid playback size"):
                load()
            report["frames"] = 408
            config.update(sourceWidth=1080, sourceHeight=1920)
            training.validate_track.reset_mock()
            scaled = load()
            training.validate_track.assert_called_once_with(
                self.motion, 408, 1, 1, holdout=True
            )
            torch.testing.assert_close(
                scaled["intrinsics"][:, :2], self.camera[:, :2] * (2 / 3)
            )
            del config["sourceHeight"]
            with self.assertRaises(ValueError):
                load()
