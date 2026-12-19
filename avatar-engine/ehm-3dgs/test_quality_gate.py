import hashlib
import math
import unittest
from enum import IntEnum
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from matting import _MODEL_SHA256
from quality_gate import evaluate, report_digest


class QualityGateTest(unittest.TestCase):
    def setUp(self):
        hashes = [hashlib.sha256(bytes([i])).hexdigest() for i in range(14)]
        self.report = {
            "version": 2,
            "withHands": True,
            "holdoutYawMin": -40,
            "holdoutYawMax": 40,
            "captureSha256": hashes[0],
            "holdoutSha256": hashes[1],
            "renderSha256": hashes[2],
            "trainSha256": hashes[3:7],
            "photoSha256": hashes[7:11],
            "gpu": "NVIDIA A100-SXM4-40GB",
            "width": 1280,
            "height": 720,
            "frames": 600,
            "elapsedMs": 30000,
            "peakVramBytes": 4000000000,
            "trainingSeconds": 1200,
            "synthetic": False,
            "draft": False,
            "yawMin": -40,
            "yawMax": 40,
        }
        self.extra_photos = hashes[11:]
        self.review = {
            "version": 1,
            "reportSha256": report_digest(self.report),
            "naturalSkinHair": True,
            "teethLips": True,
            "openHands": True,
            "stableTurns": True,
            "noFlicker": True,
        }

        self.metrics, self.replay = self.evidence(self.report)

    def evidence(self, report):
        digest = report_digest(report)
        frames = report.get("frames", 600)
        overall = {"frames": frames}
        for name in ("face", "mouth", "eyes", "foreground"):
            overall[name] = {
                "samples": frames,
                "pixels": 128,
                "ssim": 0.85,
                "gradientRatio": 0.70,
                "lpips": 0.2,
                "psnrDb": 25,
                "temporalPairs": frames - 1,
                "temporalMae": 0.02,
            }
        metrics = {
            "scope": "maskedHoldout",
            "rvmSha256": _MODEL_SHA256,
            "reportSha256": digest,
            "overall": overall,
        }
        replay = {
            "reportSha256": digest,
            "gpu": "NVIDIA GeForce RTX 5060 Ti",
            "width": report.get("width"),
            "height": report.get("height"),
            "frames": frames,
            "fps": 35,
            "peakVramBytes": 2560 * 1024**2,
            "rawRgbSha256": "a" * 64,
            "matchesOriginal": True,
        }
        return metrics, replay

    def checked(self, **changes):
        report = self.report | changes
        review = self.review | {"reportSha256": report_digest(report)}
        return evaluate(report, review, *self.evidence(report))

    def check_review(self, review):
        return evaluate(self.report, review, self.metrics, self.replay)

    def test_assessment_checks_replay_against_sealed_rgb_hash(self):
        from prepare_models import MODELS
        from worker import assessment, write_json

        with (
            TemporaryDirectory() as tmp,
            patch(
                "worker.validate_package", return_value={"rig": "ehm", "models": MODELS}
            ),
            patch("worker.digest", return_value=self.report["renderSha256"]),
        ):
            root = Path(tmp)
            package = root / "avatar.bcgs"
            package.mkdir()
            write_json(package / "report.json", self.report)
            write_json(package / "calibration.json", {"rawRgbSha256": "a" * 64})
            write_json(root / "metrics.json", self.metrics)
            write_json(root / "replay.json", self.replay | {"rawRgbSha256": "b" * 64})
            self.assertFalse(assessment(root, "person", self.review)["go"])

    def test_digest_and_binding(self):
        canonical = '{"a":"ä","b":[1,false]}'.encode()
        self.assertEqual(
            report_digest({"b": [1, False], "a": "ä"}),
            hashlib.sha256(canonical).hexdigest(),
        )
        self.assertEqual(
            evaluate(
                dict(reversed(self.report.items())),
                self.review,
                self.metrics,
                self.replay,
            ),
            [],
        )
        for key, value in (
            ("elapsedMs", 15001),
            ("renderSha256", self.extra_photos[0]),
            ("trainSha256", self.report["trainSha256"][::-1]),
        ):
            with self.subTest(key=key):
                self.assertEqual(self.checked(**{key: value}), [])
                report = self.report | {key: value}
                self.assertTrue(evaluate(report, self.review, *self.evidence(report)))

    def test_requires_matching_measurement_and_local_replay(self):
        self.metrics["overall"]["foreground"]["gradientRatio"] = 0.699
        self.assertTrue(self.check_review(self.review))
        self.metrics["overall"]["foreground"]["gradientRatio"] = 0.70
        for metrics in (
            None,
            {},
            self.metrics | {"reportSha256": "0" * 64},
            self.metrics | {"scope": "encodedHoldout"},
            self.metrics | {"rvmSha256": "0" * 64},
            self.metrics | {"overall": {"frames": 599}},
        ):
            self.assertTrue(evaluate(self.report, self.review, metrics, self.replay))
        self.assertTrue(evaluate(self.report, self.review, self.metrics))
        for key, values in {
            "gpu": ["NVIDIA A100", "NVIDIA GeForce RTX 5060 Ti Super"],
            "fps": [34.999, True, math.inf, math.nan],
            "peakVramBytes": [2560 * 1024**2 + 1, 0, True, 1.0],
            "matchesOriginal": [False, 1, None],
            "rawRgbSha256": ["", "z" * 64],
            "reportSha256": ["0" * 64],
            "frames": [599, 600.0],
            "width": [720],
            "height": [1280],
        }.items():
            for value in values + [None]:
                with self.subTest(key=key, value=value):
                    replay = self.replay | {key: value}
                    self.assertTrue(
                        evaluate(self.report, self.review, self.metrics, replay)
                    )

    def test_quality_per_region_and_missing_samples(self):
        overall = self.metrics["overall"]
        for name in ("face", "mouth", "eyes", "foreground"):
            for key, value in (
                ("samples", 0),
                ("samples", 599),
                ("pixels", 0),
                ("ssim", 0.849),
                ("ssim", True),
                ("ssim", math.nan),
                ("lpips", 0.201),
                ("lpips", -1),
                ("lpips", math.inf),
                ("psnrDb", None),
                ("temporalPairs", 0),
                ("temporalMae", None),
            ):
                with self.subTest(name=name, key=key, value=value):
                    row = overall[name] | {key: value}
                    metrics = self.metrics | {"overall": overall | {name: row}}
                    reasons = evaluate(self.report, self.review, metrics, self.replay)
                    self.assertIn(name, " ".join(reasons))

    def test_chest_up_and_legacy_reports(self):
        clips = self.report["trainSha256"]
        del self.review["openHands"]
        self.assertTrue(self.checked())
        self.assertTrue(self.checked(withHands=False))
        self.assertEqual(self.checked(withHands=False, trainSha256=clips[:3]), [])
        legacy = self.report | {"version": 1}
        for field in ("withHands", "holdoutYawMin", "holdoutYawMax"):
            del legacy[field]
        self.assertIn("Version 2", " ".join(evaluate(legacy, None)))

    def test_inclusive_limits(self):
        self.assertTrue(self.checked(draft=True))
        self.assertTrue(self.checked(draft=0))
        self.assertEqual(self.checked(frames=384, peakVramBytes=13 * 1024**3), [])
        self.assertEqual(self.checked(frames=408), [])
        self.assertEqual(self.checked(width=720, height=1280), [])
        self.assertEqual(
            self.checked(
                photoSha256=self.report["photoSha256"] + self.extra_photos[:2],
            ),
            [],
        )

    def test_missing_and_unexpected_fields(self):
        for key in self.report:
            report = self.report.copy()
            del report[key]
            review = self.review | {"reportSha256": report_digest(report)}
            with self.subTest(key=key):
                self.assertTrue(evaluate(report, review, *self.evidence(report)))
        for key in self.review:
            review = self.review.copy()
            del review[key]
            with self.subTest(key=key):
                self.assertTrue(self.check_review(review))
        self.assertTrue(self.checked(fps=60))
        self.assertTrue(self.check_review(self.review | {"approved": True}))
        self.assertTrue(self.check_review(None))
        self.assertTrue(evaluate(None, {}))

    def test_review_requires_real_booleans_and_version(self):
        for key in self.review.keys() - {"version", "reportSha256"}:
            for value in (False, 1, "true"):
                with self.subTest(key=key, value=value):
                    self.assertTrue(self.check_review(self.review | {key: value}))
        for version in (True, 1.0, 2):
            self.assertTrue(self.check_review(self.review | {"version": version}))

    def test_same_json_does_not_bypass_types(self):
        class Counter(IntEnum):
            FRAMES = 600

        for change in (
            {"frames": Counter.FRAMES},
            {"trainSha256": tuple(self.report["trainSha256"])},
        ):
            report = self.report | change
            self.assertEqual(report_digest(report), self.review["reportSha256"])
            self.assertTrue(evaluate(report, self.review, self.metrics, self.replay))

    def test_invalid_measurements_even_with_matching_review(self):
        for key, values in {
            "version": [True, 2.0, 1, 3],
            "withHands": [1, 0, "true"],
            "synthetic": [0, True, "false"],
            "gpu": ["", 1],
            "width": [1279, 1280.0],
            "height": [719, "720"],
            "frames": [383, 600.0, True],
            "elapsedMs": [0, -1, True],
            "peakVramBytes": [0, True, 1.0, -1],
            "trainingSeconds": [0, -1, True, "1200"],
            "yawMin": [-39.99, -181],
            "yawMax": [39.99, 181],
            "holdoutYawMin": [-39.99, -181],
            "holdoutYawMax": [39.99, 181],
        }.items():
            for value in values:
                with self.subTest(key=key, value=value):
                    self.assertTrue(self.checked(**{key: value}))
        self.assertTrue(self.checked(width=1024, height=1024))
        self.assertTrue(self.checked(width=1920, height=1080))
        self.assertTrue(self.checked(frames=383, elapsedMs=10000))

    def test_hashes_and_separation(self):
        clips, photos = self.report["trainSha256"], self.report["photoSha256"]
        for change in (
            {"trainSha256": clips[:3]},
            {"trainSha256": clips + self.extra_photos},
            {"photoSha256": photos[:3]},
            {"photoSha256": photos + self.extra_photos},
            {"photoSha256": [[], *photos[1:]]},
            {"captureSha256": "a" * 63},
            {"renderSha256": "z" * 64},
            {"holdoutSha256": clips[0].upper()},
            {"holdoutSha256": photos[1]},
            {"renderSha256": self.report["holdoutSha256"]},
            {"captureSha256": clips[0]},
            {"trainSha256": [photos[0], *clips[1:]]},
            {"photoSha256": photos + [photos[0]]},
        ):
            with self.subTest(field=next(iter(change))):
                self.assertTrue(self.checked(**change))

    def test_nonfinite_and_malformed_inputs(self):
        for value in (math.nan, math.inf, -math.inf):
            report = self.report | {"trainingSeconds": value}
            with self.assertRaises(ValueError):
                report_digest(report)
            self.assertTrue(evaluate(report, self.review))
        self.assertTrue(evaluate(self.report | {"gpu": object()}, self.review))

    def test_collects_independent_failures(self):
        reasons = evaluate(
            self.report | {"frames": 100, "synthetic": True, "yawMin": 0},
            self.review | {"openHands": False, "stableTurns": False},
            self.metrics,
            self.replay | {"fps": 29},
        )
        for term in (
            "384",
            "FPS",
            "synthetisch",
            "links",
            "Hände",
            "Drehungen",
            "Bericht",
        ):
            self.assertIn(term, " ".join(reasons))
