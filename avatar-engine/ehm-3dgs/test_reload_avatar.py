"""Synthetic CPU-only replay of the training.py package layout."""

import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import torch
from avatar_package import seal_package
from gaussian_model import PersonalAvatar
from personal_detail import PersonalDetail
from prepare_models import MODELS
from reload_avatar import load_avatar
from safetensors.torch import save_file


class ReloadAvatarTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.gettempdir()) / f"{uuid4().hex}.bcgs"
        self.root.mkdir()
        self.addCleanup(shutil.rmtree, self.root)
        prior = {
            "means": torch.tensor([[0.0, 0, 1], [1, 0, 1], [0, 1, 1], [0.2, 0.3, 1]]),
            "quats": torch.tensor([[1.0, 1, 0, 0]] * 4),
            "scales": torch.full((4, 3), 0.02),
            "opacities": torch.full((4,), 0.7),
            "colors": torch.full((4, 3), 0.4),
            "anchors": torch.tensor([0, 1, 0, 0]),
            "uvTriangles": torch.tensor([[0, 1, 2]]),
            "uvBary": torch.tensor([[0.5, 0.2, 0.3]]),
        }
        self.avatar = PersonalAvatar(prior, 2).eval().requires_grad_(False)
        for i, parameter in enumerate(self.avatar.parameters(), 1):
            parameter.fill_(i / 100)
        self.state = {
            k: v
            for k, v in self.avatar.state_dict().items()
            if not k.startswith("refiner.")
        }
        self.refiner = self.avatar.refiner.state_dict()
        self.config = {
            "version": 1,
            "poseDim": 2,
            "steps": 1200,
            "units": "m",
            "camera": "opencv",
            "tracksSha256": "a" * 64,
        }
        for name in ("gestures.json", "report.json"):
            (self.root / name).write_bytes(b"{}")

    def seal(self, rig="ehm"):
        (self.root / "manifest.json").unlink(missing_ok=True)
        (self.root / "calibration.json").write_text(json.dumps(self.config), "utf-8")
        save_file(self.state, str(self.root / "gaussians.safetensors"))
        save_file(self.refiner, str(self.root / "refiner.safetensors"))
        return seal_package(self.root, "test", rig, MODELS)

    def test_exact_replay(self):
        self.seal()
        with patch("torch.load", side_effect=AssertionError("pickle")):
            restored = load_avatar(self.root, "test")
        self.assertFalse(any(m.training for m in restored.modules()))
        self.assertFalse(any(p.requires_grad for p in restored.parameters()))
        self.assertEqual(restored.vertex_count, 3)
        self.assertEqual(restored.view.device.type, "cpu")
        rig = torch.eye(3, 4).repeat(2, 1, 1)
        rig[1, 1, 3] = 0.25
        pose = torch.tensor([0.3, 0.2])
        rgb = torch.full((3, 4, 5), 0.1)
        for model_output in (
            lambda m: m.state_dict(),
            lambda m: m.deform(rig, pose),
            lambda m: m.refiner(rgb),
        ):
            torch.testing.assert_close(
                model_output(restored), model_output(self.avatar), rtol=0, atol=0
            )

    def test_integrity_and_rig(self):
        self.seal("other")
        with self.assertRaises(ValueError):
            load_avatar(self.root, "test")
        self.seal()
        with self.assertRaises(ValueError):
            load_avatar(self.root, "other")
        (self.root / "report.json").write_bytes(b"{ }")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            load_avatar(self.root, "test")

    def test_roundtrip_of_separate_face_hand_and_legacy_detail_weights(self):
        state = dict(self.state, features=torch.rand(4, 29), regions=torch.rand(4, 3))
        model = PersonalAvatar(state, 217).eval().requires_grad_(False)
        self.state = {
            k: v.contiguous()
            for k, v in model.state_dict().items()
            if not k.startswith("refiner.")
        }
        for revision in (1, 2, 3):
            with self.subTest(revision=revision):
                if revision == 3:
                    model.enable_quality()
                model.refiner.personal = (
                    PersonalDetail(separate_hands=revision >= 2, quality=revision == 3)
                    .eval()
                    .requires_grad_(False)
                )
                self.config.update(
                    poseDim=217,
                    renderer=f"guava-32-detail-v{revision}",
                    detailSteps=2000,
                )
                self.refiner = {
                    k: v.contiguous() for k, v in model.refiner.state_dict().items()
                }
                self.seal()
                loaded = load_avatar(self.root, "test")
                self.assertEqual(loaded.refiner.personal.hands is None, revision == 1)
                self.assertFalse(any(p.requires_grad for p in loaded.parameters()))
                original = model.state_dict()
                self.assertEqual(loaded.state_dict().keys(), original.keys())
                for name, value in loaded.state_dict().items():
                    self.assertTrue(torch.equal(value, original[name]), name)
        self.refiner.pop("personal.hands.net.4.weight")
        self.seal()
        with self.assertRaisesRegex(ValueError, "Incompatible avatar weights"):
            load_avatar(self.root, "test")

    def test_roundtrip_chest_up_teacher_and_student(self):
        from student import StudentRefiner

        prior = dict(self.state, features=torch.rand(4, 29), regions=torch.rand(4, 3))
        model = PersonalAvatar(prior, 217)
        model.enable_quality(premium=True, with_hands=False)
        model.refiner.personal = PersonalDetail(quality=True, premium=True)
        self.state = {
            k: v.contiguous()
            for k, v in model.state_dict().items()
            if not k.startswith("refiner.")
        }
        for renderer in ("guava-32-detail-v4", "guava-32-student-v1"):
            if "student" in renderer:
                model.refiner = StudentRefiner()
            self.config.update(poseDim=217, renderer=renderer, withHands=False)
            self.refiner = {
                k: v.contiguous() for k, v in model.refiner.state_dict().items()
            }
            self.seal()
            restored = load_avatar(self.root, "test")
            self.assertFalse(restored.with_hands)
            self.assertTrue(restored.premium)
            self.assertEqual(restored.feature_colors(restored.colors).shape, (4, 32))
            torch.testing.assert_close(
                restored.state_dict(), model.state_dict(), rtol=0, atol=0
            )
        self.config["withHands"] = True
        self.seal()
        with self.assertRaisesRegex(ValueError, "student hands"):
            load_avatar(self.root, "test")

    def test_oversized_empty_tensor_before_decode(self):
        self.state["means"] = torch.empty(2**32, 0)
        self.seal()
        with patch("reload_avatar.load") as decode, self.assertRaises(ValueError):
            load_avatar(self.root, "test")
        decode.assert_not_called()

    def test_refiner_replaced_after_validation(self):
        manifest = self.seal()
        next(iter(self.refiner.values())).zero_()
        save_file(self.refiner, str(self.root / "refiner.safetensors"))
        with (
            patch("reload_avatar.validate_package", return_value=manifest),
            self.assertRaisesRegex(ValueError, "Changed refiner"),
        ):
            load_avatar(self.root, "test")

    def test_calibration_before_allocation(self):
        for key, value in (("poseDim", True), ("poseDim", 2**40), ("version", 1.0)):
            with (
                self.subTest(key=key, value=value),
                patch.dict(self.config, {key: value}),
            ):
                self.seal()
                with (
                    patch("reload_avatar.load") as decode,
                    self.assertRaises(ValueError),
                ):
                    load_avatar(self.root, "test")
                decode.assert_not_called()

    def test_resealed_invalid_weights(self):
        key = next(iter(self.refiner))
        for target, name, value in (
            (self.state, "anchors", torch.zeros(4, dtype=torch.int32)),
            (self.state, "anchors", torch.full((4,), 20000)),
            (self.state, "uvTriangles", torch.tensor([[0, 1, 3]])),
            (self.state, "uvBary", None),
            (self.state, "offset", torch.zeros(4, 3, dtype=torch.float64)),
            (self.state, "basis", torch.full((12, 4), float("nan"))),
            (self.state, "pose_weights.weight", torch.zeros(4, 3)),
            (self.state, "extra", torch.zeros(1)),
            (self.state, f"refiner.{key}", self.refiner[key].clone()),
            (self.refiner, key, None),
            (self.refiner, key, self.refiner[key].half()),
            (self.refiner, key, torch.full_like(self.refiner[key], float("inf"))),
            (self.refiner, key, torch.zeros(1)),
        ):
            with self.subTest(name=name), patch.dict(target):
                if value is None:
                    del target[name]
                else:
                    target[name] = value
                self.seal()
                with self.assertRaises(ValueError):
                    load_avatar(self.root, "test")
