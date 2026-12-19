import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

import torch
from densify import densify
from export_rig import read_object_hand_scores
from gaussian_model import PersonalAvatar
from quality_fit import _lpips_loss, _mask_gradients, _optimizer, select_frames
from test_neural_detail import _refiner


class QualityTests(unittest.TestCase):
    def test_spatial_decoder_group_only_for_premium(self):
        avatar = torch.nn.Module()
        avatar.features = torch.nn.Parameter(torch.zeros(1))
        avatar.offset = torch.nn.Parameter(torch.zeros(1))
        avatar.refiner = torch.nn.Module()
        avatar.refiner.encoder = torch.nn.Linear(1, 1)
        avatar.refiner.decoder = torch.nn.Module()
        decoder = torch.nn.Module()
        avatar.refiner.decoder.stylegan_decoder = decoder
        decoder.style_convs = torch.nn.Linear(1, 1)
        decoder.normal_convs = torch.nn.Linear(1, 1)
        decoder.to_rgbs = torch.nn.Linear(1, 1)
        decoder.style_convs.bias.requires_grad_(False)

        for premium in (False, True):
            avatar.premium = premium
            opt, _ = _optimizer(avatar, True, 10)
            groups = {g["lr"]: set(g["params"]) for g in opt.param_groups}
            spatial = {decoder.style_convs.weight, *decoder.normal_convs.parameters()}
            rgb = set(decoder.to_rgbs.parameters())
            expected = {
                0.0002: {avatar.features},
                0.00035: set(avatar.refiner.encoder.parameters()),
                0.00008 if premium else 0.0004: {avatar.offset},
            }
            if premium:
                expected.update({0.000015: spatial, 0.00005: rgb})
            else:
                expected[0.000025] = spatial | rgb
            self.assertEqual(len(opt.param_groups), len(expected))
            self.assertEqual(groups, expected)

    def test_premium_learning_rates_cover_every_parameter_once(self):
        from test_gaussian_model import _neural_avatar

        model = _neural_avatar()
        model.enable_quality(premium=True, with_hands=False)
        for refine in (False, True):
            optimizer, schedule = _optimizer(model, refine, steps=10)
            groups = [
                (p, group["lr"])
                for group in optimizer.param_groups
                for p in group["params"]
            ]
            rates = dict(groups)
            self.assertEqual(len(groups), len(rates))
            self.assertEqual(
                set(rates), {p for p in model.parameters() if p.requires_grad}
            )
            self.assertEqual(rates[model.sh], 3e-5 if refine else 4e-5)
            self.assertLess(rates[model.vertex_delta], rates[model.offset])
            self.assertLess(rates[model.offset], rates[model.log_scale])
            self.assertGreater(rates[model.opacity_delta], rates[model.log_scale])
            for _ in range(10):
                optimizer.step()
                schedule.step()
            self.assertTrue(
                all(abs(lr - 1e-6) < 1e-10 for lr in schedule.get_last_lr())
            )

    def test_native_batch_backward_preserves_mixed_size_gradient(self):
        from premium_fit import _backward

        def distance(a, b):
            return (a - b).square().mean()

        p = torch.tensor(0.7, requires_grad=True)
        batch = [
            (p.square(), p * torch.ones(3, h, 24), torch.zeros(3, h, 24))
            for h in (24, 16, 24, 24)
        ]
        loss = _backward(batch, distance, 4)
        self.assertAlmostEqual(loss.item(), 1.25 * 0.7**2, places=5)
        self.assertAlmostEqual(p.grad.item(), 2.5 * 0.7, places=5)

    def test_lpips_uses_clamped_native_nchw_and_quarter_weight(self):
        prediction = torch.linspace(-1, 2, 3 * 257 * 513).reshape(3, 257, 513)
        expected = torch.full_like(prediction, 0.5)
        perceptual = Mock(return_value=torch.tensor(0.5))

        loss = _lpips_loss(perceptual, prediction, expected)

        self.assertEqual(loss.item(), 0.125)
        perceptual.assert_called_once()
        a, b = perceptual.call_args.args
        torch.testing.assert_close(a, prediction.clamp(0, 1)[None])
        torch.testing.assert_close(b, expected[None])

    def test_hidden_hand_blocks_geometry_and_appearance_gradients(self):
        missing = torch.tensor([1.0, 0.0, 0.25])
        for shape in ((3,), (3, 3), (3, 4), (3, 32)):
            data = torch.randn(shape, requires_grad=True)
            masked = _mask_gradients(data, missing)
            torch.testing.assert_close(masked, data)
            masked.sum().backward()
            torch.testing.assert_close(data.grad.reshape(3, -1).mean(1), 1 - missing)

    def test_select_consecutive_pairs_with_sparse_gestures(self):
        frames = torch.cat((torch.arange(250), torch.arange(262, 522)))
        confidence = torch.zeros(len(frames), 2)
        confidence[233:236, 0] = 0.95
        rows, pairs = select_frames(frames, confidence)
        self.assertEqual(len(rows.unique()), 150)
        self.assertTrue((rows[1:] > rows[:-1]).all())
        self.assertGreaterEqual(len(pairs), 65)
        self.assertIn(234, rows.tolist())
        for i in pairs:
            self.assertEqual(int(frames[rows[i + 1]] - frames[rows[i]]), 1)
        with self.assertRaises(ValueError):
            select_frames(frames, confidence[:-1])
        with self.assertRaises(ValueError):
            select_frames(frames * 2, confidence)
        confidence[0, 0] = float("nan")
        with self.assertRaises(ValueError):
            select_frames(frames, confidence)

    def test_exported_confidence_is_aligned(self):
        with TemporaryDirectory() as d:
            p = Path(d) / "hands.json"
            p.write_text("[[0.7,0.12]]")
            self.assertEqual(read_object_hand_scores(p, 1).shape, (1, 2))
            with self.assertRaises(ValueError):
                read_object_hand_scores(p, 2)
            p.write_text("[[1.2,0]]")
            with self.assertRaises(ValueError):
                read_object_hand_scores(p, 1)

    def test_split_rebinds_parameters_and_preserves_prefix(self):
        prior = {
            "means": torch.tensor(
                [
                    [0.0, 0.0, 1.0],
                    [1.0, 0.0, 1.0],
                    [0.0, 1.0, 1.0],
                    [0.3, 0.3, 1.0],
                    [0.5, 0.4, 1.0],
                ]
            ),
            "quats": torch.tensor([[1.0, 0.0, 0.0, 0.0]] * 5),
            "scales": torch.tensor([[0.03, 0.01, 0.01]] * 5),
            "opacities": torch.full((5,), 0.75),
            "colors": torch.full((5, 3), 0.4),
            "anchors": torch.tensor([0, 1, 2, 0, 0]),
            "uvTriangles": torch.tensor([[0, 1, 2], [0, 1, 2]]),
            "uvBary": torch.tensor([[0.4, 0.3, 0.3], [0.1, 0.5, 0.4]]),
            "features": torch.rand(5, 29),
            "regions": torch.zeros(5, 3),
        }
        decoder = _refiner()
        with patch("neural_detail.NeuralRefiner", return_value=decoder):
            avatar = PersonalAvatar(prior, 217)
        avatar.enable_quality()
        with self.assertRaises(ValueError):
            densify(avatar, torch.zeros(6), 1)
        self.assertEqual(
            densify(avatar, torch.tensor([100.0, 0.0, 0.0, 1.0, 2.0]), 1), 1
        )
        torch.testing.assert_close(avatar.means[:4], prior["means"][:4])
        torch.testing.assert_close(avatar.means[4:].mean(0), prior["means"][4])
        torch.testing.assert_close(
            (1 - avatar.opacities[4:]).prod(), torch.tensor(0.25)
        )
        self.assertEqual(avatar.vertex_count, 3)
        self.assertEqual(avatar.features.shape, (6, 29))
        self.assertEqual(avatar.tint.shape, (18, 6))
        self.assertEqual(avatar.uvFrame.shape, (3, 3, 3))
        self.assertTrue(avatar.features.requires_grad)
        opt, _ = _optimizer(avatar, True, 10)
        self.assertEqual(
            {id(p) for g in opt.param_groups for p in g["params"]},
            {id(p) for p in avatar.parameters() if p.requires_grad},
        )
        posed = avatar.deform(torch.eye(3, 4).repeat(3, 1, 1), torch.zeros(217))
        torch.testing.assert_close(posed[0], avatar.means, atol=1e-6, rtol=1e-5)
        for t in posed:
            self.assertTrue(torch.isfinite(t).all())
