"""Unit tests for the offline learning boundary. No network or browser."""

import copy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import torch
from gaussian_model import PersonalAvatar
from training import _examples, _validate_appearance_source, fit, validate_track
from worker import LEARNING, capture_digest, check_sources


def example():
    return {
        "means": torch.tensor([[0.0, 0.0, 1.0], [0.12, 0.15, 1.3]]),
        "quats": torch.tensor([[1.0, 0, 0, 0], [1.0, 0, 0, 0]]),
        "scales": torch.full((2, 3), 0.065),
        "opacities": torch.full((2,), 0.8),
        "colors": torch.tensor([[1.0, 0.1, 0.2], [0.0, 0.9, 0.2]]),
        "anchors": torch.tensor([0, 0]),
    }


class TrainingTests(unittest.TestCase):
    def test_only_legacy_rgb_may_omit_appearance_source(self):
        _validate_appearance_source({}, 3, neural=False)
        with self.assertRaisesRegex(ValueError, "appearanceSource"):
            _validate_appearance_source({}, 3, neural=True)

    def test_appearance_source_matches_exported_photo_or_first_draft_frame(self):
        photo = {"slot": "photo-0", "index": 0}
        speech = {"slot": "speech", "index": 3}
        for draft, source in ((False, photo), (True, photo), (True, speech)):
            info = {"draft": draft, "appearanceSource": source}
            _validate_appearance_source(info, 3, neural=True)

        for draft, source in (
            (False, speech),
            (1, speech),
            (True, {"slot": "speech", "index": 0}),
            (True, {"slot": "speech", "index": 7}),
            (True, {"slot": "speech", "index": 3.0}),
            (True, {"slot": "holdout", "index": 3}),
            (True, {"slot": "turns", "index": 3}),
            (True, {"slot": "photo-1", "index": 0}),
            (True, {"slot": "photo-0", "index": 1}),
            (True, {"slot": "photo-0", "index": False}),
            (True, {**photo, "extra": 0}),
            (True, {"slot": "photo-0"}),
            (True, None),
        ):
            info = {"draft": draft, "appearanceSource": source}
            with (
                self.subTest(info=info),
                self.assertRaisesRegex(ValueError, "appearanceSource"),
            ):
                _validate_appearance_source(info, 3, neural=True)

    def test_examples_keep_720p_and_scale_calibration_with_both_targets(self):
        track = {
            "frameIndex": torch.tensor([2]),
            "pose": torch.zeros(1, 3),
            "transforms": torch.eye(3, 4)[None, None],
            "intrinsics": torch.eye(3)[None],
        }
        cases = [(720, 1280, 720, 1280), (1920, 1080, 1280, 720), (480, 360, 480, 360)]
        for width, height, w, h in cases:
            with self.subTest(width=width), patch("training._sample") as sample:
                sample.return_value = torch.zeros(1, 1, 1, 1)
                clip = {"file": "rgb", "width": width, "height": height}
                inputs = _examples(Path(), Path(), clip, {"file": "mask"}, track)
                sample.assert_any_call(Path("rgb"), [2], w, h, mask=False)
                sample.assert_any_call(Path("mask"), [2], w, h, mask=True)
                camera = inputs[0][0][2]
                expected = torch.diag(torch.tensor([w / width, h / height, 1.0]))
                torch.testing.assert_close(camera, expected)
                torch.testing.assert_close(track["intrinsics"][0], torch.eye(3))

    def test_decoded_holdout_must_be_disjoint(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            slots = [*LEARNING, "holdout"]
            clips = {
                name: {"file": name, "sha256": str(i), "hasAudio": True}
                for i, name in enumerate(slots)
            }
            for name in slots:
                (root / name).write_bytes(name.encode())
            capture = {"clips": clips, "photos": []}
            fingerprints = [
                {"videoSha256": str(i), "audioSha256": str(i + 5)} for i in range(5)
            ]
            for field in ("videoSha256", "audioSha256"):
                bad = copy.deepcopy(fingerprints)
                bad[-1][field] = bad[0][field]
                with (
                    patch(
                        "worker.inspect_capture", return_value=copy.deepcopy(capture)
                    ),
                    patch("survey._fingerprints", side_effect=bad),
                    self.assertRaises(ValueError),
                ):
                    check_sources(root)
            with (
                patch("worker.inspect_capture", return_value=copy.deepcopy(capture)),
                patch("survey._fingerprints", side_effect=fingerprints),
            ):
                self.assertEqual(
                    capture_digest(check_sources(root)), capture_digest(capture)
                )

    def test_reject_gaps_non_rigid_or_bad_calibration(self):
        track = {
            "frameIndex": torch.arange(384),
            "transforms": torch.eye(3, 4).expand(384, 1, 3, 4).clone(),
            "intrinsics": torch.eye(3).expand(384, 3, 3).clone(),
            "pose": torch.zeros(384, 3),
            "yawDeg": torch.zeros(384),
        }
        validate_track(track, 384, 1, 3, holdout=True)
        with self.assertRaises(ValueError):
            validate_track(track, 385, 1, 3, holdout=True)
        with self.assertRaisesRegex(ValueError, "Every holdout frame"):
            short = {key: value[:-1] for key, value in track.items()}
            validate_track(short, 383, 1, 3, holdout=True)
        for key in ("frameIndex", "transforms", "intrinsics", "pose"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                bad = copy.deepcopy(track)
                bad[key].view(-1)[0] = -2
                validate_track(bad, 384, 1, 3, holdout=True)

    @unittest.skipUnless(torch.cuda.is_available(), "CUDA required for gsplat")
    def test_real_splat_gradients_and_finite_refiner(self):
        avatar = PersonalAvatar(example(), 3).cuda()
        args = (
            torch.eye(3, 4)[None],
            torch.tensor([0.1, 0.3, 0.0]),
            torch.tensor([[68.0, 0, 32], [0, 68.0, 32], [0, 0, 1.0]]),
        )
        blank = torch.zeros((64, 64), dtype=torch.uint8)
        inputs = [[(args, blank.expand(3, -1, -1), blank)] for _ in LEARNING]
        with self.assertRaises(ValueError):
            fit(avatar, inputs[:2], 4)
        fit(avatar, inputs[:3], 4)
        fit(avatar, inputs, 4)
        self.assertGreater(avatar.color_delta.abs().max().item(), 0.0)
        self.assertTrue(all(torch.isfinite(p).all() for p in avatar.parameters()))
        self.assertTrue(
            any(
                p.grad is not None and p.grad.abs().max() > 0
                for p in avatar.refiner.parameters()
            )
        )
