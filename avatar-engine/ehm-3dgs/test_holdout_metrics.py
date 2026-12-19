"""Small decoded frames and a synthetic projection. No GPU or recordings."""

import hashlib
import io
import json
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np
import torch
from holdout_metrics import _compare, _rvm, _scores, _video, measure_holdout
from matting import _MODEL_SHA256
from neural_detail import REGIONS
from quality_gate import report_digest
from worker import digest


class HoldoutMetricsTests(unittest.TestCase):
    def setUp(self):
        self.avatar = torch.nn.Module()
        self.avatar.vertex_count = 2
        self.avatar.means = torch.tensor([[1.0, 1.0, 1.0], [2.0, 2.0, 1.0]])
        self.regions = {name: torch.tensor([0, 1]) for name in REGIONS}
        self.motion = {
            "transforms": torch.eye(3, 4).repeat(2, 2, 1, 1),
            "intrinsics": torch.eye(3).repeat(2, 1, 1),
        }
        self.report = {"version": 1, "width": 4, "height": 3, "frames": 2}
        self.blank = np.zeros((3, 4, 3), dtype=np.uint8)

    def compare(self, source, rendered, **kwargs):
        return _compare(
            self.avatar,
            self.motion,
            self.regions,
            source,
            rendered,
            self.report,
            **kwargs,
        )

    def test_measure_loads_models_only_for_version_two(self):
        root = Path("run")
        self.avatar.neural = True
        self.report.update(holdoutSha256="a" * 64, renderSha256="b" * 64)
        loaded = self.avatar, self.motion, {}, self.report, {"detailSha256": "c" * 64}
        training, perceptual = Mock(), Mock()
        training._detail_file.side_effect = lambda *_: self.regions | {"extra": []}
        with (
            patch.dict("sys.modules", training=training, perceptual=perceptual),
            patch("holdout_metrics.load_motion", return_value=loaded),
            patch(
                "holdout_metrics.read_object",
                return_value={"clips": {"holdout": "clip.mp4"}},
            ),
            patch(
                "holdout_metrics._video",
                side_effect=lambda *_: nullcontext([self.blank] * 2),
            ),
            patch("holdout_metrics._rvm") as rvm,
        ):
            legacy = measure_holdout(root, root, root, "test")
            self.assertEqual(legacy["scope"], "encodedHoldout")
            rvm.assert_not_called()
            perceptual.LPIPS.assert_not_called()

            self.report.update(version=2, withHands=False)
            models, checkpoints = Path("models"), Path("checkpoints")
            with patch("holdout_metrics._compare") as compare:
                measure_holdout(
                    root, root, root, "test", models=models, checkpoints=checkpoints
                )
            rvm.assert_called_once_with(models, self.report)
            perceptual.LPIPS.assert_called_once_with(checkpoints)
            to = perceptual.LPIPS.return_value.to
            to.assert_called_once_with(compare.call_args.kwargs["device"])
            self.assertIs(compare.call_args.kwargs["foreground"], rvm.return_value)
            self.assertIs(compare.call_args.kwargs["lpips"], to.return_value)

    def test_masked_metrics_ignore_background_even_inside_projected_boxes(self):
        self.report.update(version=2, withHands=False)
        mask = torch.zeros(3, 4, dtype=torch.bool)
        mask[1, 1] = mask[2, 2] = True
        foreground = Mock(return_value=mask)
        lpips = Mock(side_effect=lambda a, b: (a - b).abs().max())
        changed = self.blank.copy()
        changed[~mask.numpy()] = 255
        data = self.compare(
            [self.blank] * 2, [self.blank, changed], foreground=foreground, lpips=lpips
        )
        self.assertEqual(data["scope"], "maskedHoldout")
        self.assertEqual(data["reportSha256"], report_digest(self.report))
        self.assertEqual(data["rvmSha256"], _MODEL_SHA256)
        self.assertIs(foreground.call_args.args[0], self.blank)
        self.assertEqual(lpips.call_count, 8)
        overall = data["overall"]
        self.assertEqual(
            set(overall), {"frames", "foreground", "eyes", "mouth", "face"}
        )
        for name in overall.keys() - {"frames"}:
            row = overall[name]
            self.assertEqual(row["samples"], 2)
            self.assertEqual(row["pixels"], 2)
            self.assertEqual(row["psnrDb"], 120)
            self.assertEqual(row["ssim"], 1)
            self.assertEqual(row["lpips"], 0)
            self.assertEqual(row["temporalPairs"], 1)
            self.assertEqual(row["temporalMae"], 0)

        self.report["withHands"] = True
        changed[1, 1] = 255
        first = mask.clone()
        first[2, 2] = False
        data = self.compare(
            [self.blank] * 2,
            [self.blank, changed],
            foreground=Mock(side_effect=[first, mask]),
            lpips=lpips,
        )
        self.assertIn("projectedHands", data["overall"])
        for name in data["overall"].keys() - {"frames"}:
            row = data["overall"][name]
            self.assertLess(row["ssim"], 1)
            self.assertAlmostEqual(row["psnrDb"], (120 + 3.0103) / 2, places=4)
            self.assertEqual(row["lpips"], 0.5)
            self.assertEqual(row["temporalMae"], 1)

    def test_empty_masks_do_not_score_or_bridge_missing_frames(self):
        self.report.update(version=2, withHands=False)
        lpips = Mock()
        with self.assertRaises(ValueError):
            self.compare([self.blank] * 2, [self.blank] * 2)
        data = self.compare(
            [self.blank] * 2,
            [self.blank] * 2,
            lpips=lpips,
            foreground=lambda _: torch.zeros(3, 4, dtype=torch.bool),
        )
        lpips.assert_not_called()
        json.dumps(data, allow_nan=False)
        for name in ("face", "mouth", "eyes", "foreground"):
            self.assertEqual(
                data["overall"][name],
                {"samples": 0, "temporalPairs": 0, "temporalMae": None},
            )

    def test_native_lpips_and_ssim(self):
        image = torch.full((3, 23, 41), 128, dtype=torch.uint8)
        mask = torch.ones(23, 41, dtype=torch.bool)
        lpips = Mock(return_value=torch.tensor(0.125))
        scores = _scores(image, image, mask, lpips)
        self.assertEqual(scores["ssim"], 1)
        self.assertEqual(scores["lpips"], 0.125)
        for value in lpips.call_args.args:
            self.assertEqual(value.shape, (1, 3, 23, 41))
            self.assertEqual(value.dtype, torch.float32)
            torch.testing.assert_close(value, torch.full_like(value, 128 / 255))
        scores = _scores(image * 0, image, mask, lpips)
        self.assertAlmostEqual(
            scores["ssim"], 0.0001 / ((128 / 255) ** 2 + 0.0001), places=5
        )
        lpips.return_value = float("nan")
        with self.assertRaises(ValueError):
            _scores(image, image, mask, lpips)

    def test_rvm_pinned_weights_recurrence_and_invalid_alpha(self):
        weights = b"synthetic"
        session = Mock()
        with (
            patch(
                "holdout_metrics._open_file", side_effect=lambda *_: io.BytesIO(weights)
            ),
            patch("holdout_metrics._runtime", return_value=(np, session)) as runtime,
        ):
            with self.assertRaises(ValueError):
                _rvm(Path("models"), self.report)
            runtime.assert_not_called()
            with patch(
                "holdout_metrics._MODEL_SHA256", hashlib.sha256(weights).hexdigest()
            ):
                foreground = _rvm(Path("models"), self.report)
        alpha = np.zeros((1, 1, 3, 4), np.float32)
        alpha[0, 0, 1, 2] = 0.5
        state = [np.ones((1, 1, 1, 1), np.float32) * i for i in range(1, 5)]
        session.run.return_value = (alpha, *state)
        self.assertEqual(foreground(self.blank + 255).nonzero().tolist(), [[1, 2]])
        feed = session.run.call_args.args[1]
        self.assertEqual(feed["src"].shape, (1, 3, 3, 4))
        self.assertTrue((feed["src"] == 1).all())
        for i, value in enumerate(state, 1):
            self.assertIs(feed[f"r{i}i"], value)
        for invalid in (alpha[:, :, :1], alpha + np.nan):
            session.run.return_value = (invalid, *state)
            with self.assertRaises(ValueError):
                foreground(self.blank)

    def test_frame_difference_and_projected_regions(self):
        changed = self.blank.copy()
        changed[1, 1] = 255
        data = self.compare([self.blank] * 2, [self.blank, changed])
        self.assertEqual(data["scope"], "encodedHoldout")
        self.assertEqual(data["reportSha256"], report_digest(self.report))
        self.assertAlmostEqual(data["overall"]["face"]["mae"], 0.125)
        self.assertEqual(data["overall"]["projectedHands"]["samples"], 2)
        self.assertEqual(data["faceTemporalPairs"], 1)
        self.assertAlmostEqual(data["faceTemporalMae"], 0.25)
        self.assertNotIn("go", data)
        data = self.compare([self.blank, changed], [self.blank, changed])
        self.assertEqual(data["faceTemporalMae"], 0)

    def test_region_out_of_view_cannot_claim_perfect_score(self):
        self.avatar.means[:, 2] = -1
        data = self.compare([self.blank] * 2, [self.blank] * 2)
        self.assertEqual(data["overall"]["eyes"], {"samples": 0})
        self.assertIsNone(data["faceTemporalMae"])

    def test_reject_frame_count_size_and_corrupt_regions(self):
        for a, b in ((1, 1), (2, 1), (1, 2), (3, 3)):
            with self.subTest(a=a, b=b), self.assertRaises(ValueError):
                self.compare([self.blank] * a, [self.blank] * b)
        with self.assertRaises(ValueError):
            self.compare([self.blank] * 2, [self.blank[:1]] * 2)
        self.regions["leftHand"] = torch.tensor([2])
        with self.assertRaises(ValueError):
            self.compare([self.blank] * 2, [self.blank] * 2)

    def test_only_original_can_decode_from_configured_source_size(self):
        data = b"synthetic"
        sha = hashlib.sha256(data).hexdigest()
        self.report.update(width=720, height=1280, holdoutSha256=sha, renderSha256=sha)
        self.avatar.neural = True
        config = {"sourceWidth": 1080, "sourceHeight": 1920}
        loaded = (
            self.avatar,
            self.motion,
            config,
            self.report,
            {"detailSha256": "c" * 64},
        )
        training = Mock()
        training._detail_file.side_effect = lambda *_: self.regions | {"extra": []}
        root = Path("run")
        original = {"width": 1080, "height": 1920}
        rendered = {"width": 720, "height": 1280}

        def compare(avatar, motion, regions, source, render, report):
            for frames in (source, render):
                self.assertEqual(next(frames).shape, (1280, 720, 3))

        with (
            patch.dict("sys.modules", training=training),
            patch("holdout_metrics.load_motion", return_value=loaded),
            patch(
                "holdout_metrics.read_object",
                return_value={"clips": {"holdout": "clip.mp4"}},
            ),
            patch(
                "holdout_metrics._open_file", side_effect=lambda *_: io.BytesIO(data)
            ),
            patch(
                "holdout_metrics._probe",
                side_effect=[original, rendered, original, original],
            ),
            patch("holdout_metrics._compare", side_effect=compare),
            patch(
                "track_inputs._ffmpeg",
                side_effect=lambda *_: nullcontext(
                    Mock(stdout=io.BytesIO(bytes(720 * 1280 * 3)))
                ),
            ) as ffmpeg,
        ):
            measure_holdout(root, root, root, "test")
            self.assertEqual(ffmpeg.call_count, 2)
            for call in ffmpeg.call_args_list:
                args = call.args[0]
                self.assertEqual(args[args.index("-s:v") + 1], "720x1280")
            with self.assertRaisesRegex(ValueError, "resolution"):
                measure_holdout(root, root, root, "test")
            self.assertEqual(ffmpeg.call_count, 2)

    def test_bad_hash_or_wrong_dimensions_fail_before_decoding(self):
        with tempfile.NamedTemporaryFile(delete=False, suffix=".mp4") as file:
            video = Path(file.name)
            self.addCleanup(video.unlink)
            file.write(b"synthetic")
        root = video.parent
        with (
            patch("holdout_metrics.decode_frames") as decode,
            patch("holdout_metrics._probe", return_value={"width": 3, "height": 4}),
        ):
            for sha, size in (
                ("0" * 64, (3, 4)),
                (digest(video), (6, 8)),
                (digest(video), None),
            ):
                with (
                    self.assertRaises(ValueError),
                    _video(root, video.name, sha, self.report, size),
                ):
                    self.fail("unexpected video")
            decode.assert_not_called()
