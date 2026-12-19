import unittest

import torch
from densify import densify, prune
from test_gaussian_model import _neural_avatar, _neural_prior
from torch.testing import assert_close


class DensifyTest(unittest.TestCase):
    def test_prune_keeps_upper_and_lower_tooth_uvs(self):
        # Upper and lower tooth triangles from rig 07, separated by a face point.
        triangles = torch.tensor(
            [[10563, 10519, 10564], [0, 1, 2], [10593, 10594, 10534]]
        )
        prior = _neural_prior()
        for name, rows in prior.items():
            if len(rows) == 5:
                prior[name] = rows[torch.arange(10595 + 3) % 3]
        prior["means"][triangles] = torch.eye(3)
        prior["anchors"] = torch.cat((torch.arange(10595), triangles[:, 0]))
        prior["uvTriangles"] = triangles
        prior["uvBary"] = torch.full((3, 3), 1 / 3)
        avatar = _neural_avatar(prior)
        avatar.enable_quality(premium=True)
        avatar.opacities.fill_(0.001)
        self.assertEqual(prune(avatar), 1)
        assert_close(avatar.uvTriangles, triangles[[0, 2]])
        self.assertEqual(prune(avatar), 0)

    def test_foreground_saliency_can_outweigh_combined_face_and_eye_label(self):
        avatar = _neural_avatar()
        avatar.enable_quality(premium=True, with_hands=False)
        avatar.regions[3:] = torch.tensor([[0.0, 1.0, 1.0], [0.0, 0.0, 0.0]])
        self.assertEqual(densify(avatar, torch.tensor([0.0, 0.0, 0.0, 1.0, 2.3]), 1), 1)
        assert_close(avatar.regions[-1], torch.zeros(3))

    def test_split_does_not_prune_both_children_of_a_faint_point(self):
        avatar = _neural_avatar()
        avatar.enable_quality(premium=True)
        avatar.opacities[3:] = torch.tensor([0.015, 0.5])
        self.assertEqual(
            densify(avatar, torch.tensor([0.0, 0.0, 0.0, 100.0, 1.0]), 1), 1
        )
        self.assertEqual(prune(avatar), 0)
        self.assertAlmostEqual(avatar.opacities[3].item(), 0.015)

    def test_split_twice_then_prune_keeps_parameter_and_uv_rows_aligned(self):
        avatar = _neural_avatar()
        avatar.enable_quality(premium=True)
        avatar.rotation.requires_grad_(False)
        with torch.no_grad():
            avatar.sh[:, 1, 0] = torch.arange(5) * 0.1
            avatar.tint[:, 0] = torch.arange(15)
            avatar.basis[:, 0] = torch.arange(15)
            avatar.log_scale[4, 0] = 10
            avatar.opacity_delta[4] = 1
        before = avatar.state_dict()
        for n in (5, 6):
            scores = torch.zeros(n)
            scores[-1] = 1
            self.assertEqual(densify(avatar, saliency=scores, budget=2), 1)
            self.assertEqual(avatar.sh.shape, (n + 1, 8, 3))
            assert_close(avatar.sh[-1], before["sh"][4])
        expected = 0.6 * 0.03 * torch.tensor(1.5).exp()
        assert_close(before["means"][4, 0] - avatar.means[4, 0], expected)
        opacity = avatar.opacity_logits()[4:].sigmoid()
        assert_close((1 - opacity).prod(), 1 - torch.tensor(1.0).sigmoid())
        with torch.no_grad():
            avatar.opacity_delta[[0, 3, 5]] = -20
        self.assertEqual(prune(avatar), 2)
        self.assertEqual(avatar.vertex_count, 3)
        for name in ("features", "tint", "basis", "sh"):
            expected = before[name].reshape(5, -1)[[0, 1, 2, 4, 4]]
            assert_close(getattr(avatar, name).reshape(5, -1), expected)
        assert_close(avatar.uvBary, before["uvBary"][[1, 1]])
        self.assertFalse(avatar.rotation.requires_grad)
        self.assertTrue(avatar.features.requires_grad)
        self.assertTrue(avatar.sh.requires_grad)
        original = avatar.sh
        self.assertEqual(prune(avatar), 0)
        self.assertIs(avatar.sh, original)
        self.assertEqual(densify(avatar, torch.ones(5), 2), 2)
        rig = torch.eye(3, 4).repeat(3, 1, 1)
        means, *_, colors = avatar.deform(rig, torch.zeros(217))
        assert_close(means, avatar.means)
        colors.sum().backward()
        self.assertEqual(avatar.sh.grad.shape, (7, 8, 3))

    def test_frozen_features_and_empty_uv(self):
        avatar = _neural_avatar()
        self.assertEqual(densify(avatar, torch.ones(5), 3), 2)
        self.assertIn("features", dict(avatar.named_buffers()))
        self.assertFalse(avatar.features.requires_grad)
        avatar.opacities.fill_(0.001)
        self.assertEqual(prune(avatar), 4)
        self.assertEqual(avatar.uvTriangles.shape, (0, 3))
        self.assertEqual(avatar.features.shape, (3, 29))
        self.assertEqual(prune(avatar), 0)
        self.assertEqual(densify(avatar, torch.ones(3), 1), 0)

    def test_chest_up_skips_hand_points_and_rejects_stale_saliency(self):
        avatar = _neural_avatar()
        avatar.regions[4, 0] = 1
        avatar.enable_quality(premium=True, with_hands=False)
        scores = torch.tensor([0.0, 0, 0, 1, 100])
        self.assertEqual(densify(avatar, scores, 2), 1)
        assert_close(avatar.features[-1], avatar.features[3])
        with self.assertRaises(ValueError):
            densify(avatar, scores, 1)
