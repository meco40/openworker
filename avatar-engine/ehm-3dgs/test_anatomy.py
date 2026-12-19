"""Anatomical detail remains driven exclusively by motion on replay."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import torch
from anatomy import (
    MARKS,
    load_face_motion,
    local_xy,
    mouth_guides,
    pixel_grid,
    sample_patch,
)
from safetensors.torch import save_file
from test_dental_surface import teeth
from worker import digest


class AnatomyTests(unittest.TestCase):
    def test_parallel_branches_save_only_after_both_updates(self):
        from contextlib import nullcontext
        from threading import Barrier

        import anatomy_fit as fit

        barrier = Barrier(2, timeout=10)
        finished = set()

        def step(branch, bank, name, steps, lpips):
            barrier.wait()
            finished.add(name)

        def save(tensors, path, metadata):
            self.assertEqual(finished, {"eyes", "mouth"})
            self.assertEqual(metadata["stage"], "eyes")

        with (
            tempfile.TemporaryDirectory() as d,
            patch("perceptual.training_lpips", return_value=object()),
            patch("torch.cuda.Stream"),
            patch("torch.cuda.stream", return_value=nullcontext()),
            patch("torch.cuda.current_stream"),
            patch.object(fit, "optimize", side_effect=step),
            patch.object(fit, "save_file", side_effect=save) as saved,
        ):
            model = Mock()
            model.state_dict.return_value = {}
            fit.train_branches(model, (None, None), 1, Path(d), "parent", parallel=True)
            saved.assert_called_once()

    def test_training_landmarks_require_exact_sources_and_exclude_holdout(self):
        from anatomy import FaceProjection
        from anatomy_fit import load_learning_points
        from capture import CHEST_UP

        proj = FaceProjection()
        proj.bary[:, 0] = 1
        sources = {key: key for key in CHEST_UP}
        info = {"clips": {key: {"sourceSha256": key} for key in CHEST_UP}}
        data = {key: torch.ones(4, len(MARKS), 2) for key in CHEST_UP}
        data.update(proj.state_dict())
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "points.safetensors"
            save_file(data, path, metadata=sources)
            self.assertEqual(set(load_learning_points(path, info)[1]), set(CHEST_UP))
            for change, meta in (
                ({"holdout": torch.zeros(4, len(MARKS), 2)}, sources),
                ({}, dict(sources, speech="other")),
                ({"turns": torch.full((4, len(MARKS), 2), float("nan"))}, sources),
            ):
                save_file({**data, **change}, path, metadata=meta)
                with self.assertRaises(ValueError):
                    load_learning_points(path, info)

    def test_quality_comparison_excludes_both_eyes_from_tuning(self):
        from anatomy_quality import split

        for copies in (1, 2):
            ids = torch.arange(53).repeat(copies)
            (train, _), (check, _) = split((ids, ids), 53)
            self.assertEqual(len(check), 6 * copies)
            self.assertFalse(torch.isin(train, check).any())
            self.assertEqual(len(train) + len(check), len(ids))

    def test_training_rejects_misaligned_camera(self):
        import anatomy_fit as fit

        model = Mock(vertex_count=10595, anchors=torch.arange(10595))
        config = {
            "tracksSha256": "a",
            "renderer": "guava-32-detail-v4",
            "withHands": False,
            "poseDim": 217,
        }
        report = {"width": 720, "height": 1280}
        with (
            patch.object(fit, "load_avatar", return_value=model),
            patch.object(fit, "digest", return_value="a"),
            patch.object(fit, "read_object", side_effect=[config, report] * 3),
        ):
            self.assertIs(fit.checked_base("test"), model)
            report.update(width=1280, height=720)
            with self.assertRaises(ValueError):
                fit.checked_base("test")
            report.update(width=720, height=1280)
            config.update(sourceWidth=1080, sourceHeight=1920)
            with self.assertRaises(ValueError):
                fit.checked_base("test")

    def test_patch_centres_and_rotated_inverse(self):
        image = torch.rand(1, 3, 32, 48)
        center = torch.tensor([[24.0, 16.0]])
        basis = torch.eye(2)[None]
        torch.testing.assert_close(
            sample_patch(image, center, basis, (32, 48)), image, atol=5e-6, rtol=0
        )
        axis = torch.tensor([[[0.0, 1.5], [-1.5, 0.0]]])
        xy = pixel_grid(8, 12, "cpu").reshape(1, -1, 2)
        world = (xy - torch.tensor([6, 4])) @ axis + center[:, None]
        torch.testing.assert_close(local_xy(world, center, axis, (8, 12)), xy)

    def test_lip_contact_hides_surfaces_and_gap(self):
        lips = torch.zeros((2, 24, 2))
        lips[:, 0] = torch.tensor([30, 64])
        lips[:, 1] = torch.tensor([162, 64])
        lips[:, 2:11, 0] = lips[:, 11:20, 0] = torch.linspace(42, 150, 9)
        lips[:, 2:20, 1] = 64
        lips[1, 2:11, 1] -= 18
        lips[1, 11:20, 1] += 18
        lips[:, 20:22] = lips[:, :2]
        lips[:, 22] = torch.tensor([96, 38])
        lips[:, 23] = torch.tensor([96, 90])
        maps = mouth_guides(lips, teeth()[None].expand(2, -1, -1))
        self.assertEqual(maps.shape, (2, 10, 128, 192))
        self.assertTrue(torch.isfinite(maps).all())
        self.assertEqual(maps[0, 3:7].count_nonzero(), 0)
        self.assertTrue((maps[1, 4:7].sum((1, 2)) > 0).all())

    def test_oral_loss_only_inside_open_lips(self):
        from anatomy_fit import oral_detail_loss

        guides = torch.zeros(3, 10, 16, 24)
        guides[1, 3, 6:10, 2:22] = 1  # Barely parted.
        guides[2, 3, 2:14, 2:22] = 1
        ref = torch.full((3, 3, 16, 24), 0.2)
        ref[:, :, :8] = 0.75
        guess = torch.full_like(ref, 0.45, requires_grad=True)
        oral_detail_loss(guess, ref, guides).backward()
        grad = guess.grad
        self.assertEqual(grad[:2].count_nonzero(), 0)
        self.assertEqual(grad[2, :, :4].count_nonzero(), 0)
        self.assertEqual(grad[2, :, 12:].count_nonzero(), 0)
        self.assertEqual(grad[2, :, :, :4].count_nonzero(), 0)
        self.assertEqual(grad[2, :, :, 20:].count_nonzero(), 0)
        tooth, edge, gap, dark = grad[2, 0, [5, 7, 8, 10], 12].tolist()
        self.assertLess(edge, tooth)
        self.assertLess(tooth, 0)
        self.assertGreater(gap, dark)
        self.assertGreater(dark, 0)

    def test_oral_loss_does_not_reward_artificial_darkening(self):
        from anatomy_fit import oral_detail_loss

        guides = torch.zeros(1, 10, 12, 12)
        guides[:, 3:5] = 1
        ref = torch.full((1, 3, 12, 12), 0.2)
        ref[:, :, :6] = 0.48  # Shaded upper teeth.
        self.assertEqual(oral_detail_loss(ref, ref, guides).item(), 0)
        black = torch.zeros_like(ref, requires_grad=True)
        oral_detail_loss(black, ref, guides).backward()
        self.assertTrue((black.grad[:, :, 2:-2, 2:-2] < 0).all())

    def test_motion_binding_and_validity(self):
        report = {"width": 720, "height": 1280, "frames": 4, "holdoutSha256": "a" * 64}
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for i, (value, source) in enumerate(
                ((0.5, "a"), (0.5, "b"), (-0.1, "a"), (float("nan"), "a"), (0.0, "a"))
            ):
                p = root / f"motion{i}.safetensors"
                save_file(
                    {"points": torch.full((4, len(MARKS), 2), value)},
                    str(p),
                    metadata={"source": source * 64},
                )
                with self.assertRaises(ValueError):
                    load_face_motion(p, "0" * 64, report)
                if i:
                    with self.assertRaises(ValueError):
                        load_face_motion(p, digest(p), report)
                else:
                    xy = load_face_motion(p, digest(p), report)
                    self.assertEqual(xy[0, 0].tolist(), [360.0, 640.0])
