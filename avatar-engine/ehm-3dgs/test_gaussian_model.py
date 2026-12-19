import unittest
from unittest.mock import Mock, patch

import torch
from densify import densify, prune
from gaussian_model import PersonalAvatar
from torch.testing import assert_close


def _neural_prior():
    return {
        "means": torch.tensor(
            [[0.0, 0, 1], [1, 0, 1], [0, 1, 1], [0.25, 0.25, 1], [0.5, 0.25, 1]]
        ),
        "quats": torch.tensor([[1.0, 0, 0, 0]] * 5),
        "scales": torch.tensor([[0.03, 0.02, 0.01]] * 5),
        "opacities": torch.full((5,), 0.5),
        "colors": torch.full((5, 3), 0.5),
        "anchors": torch.tensor([0, 1, 2, 0, 0]),
        "uvTriangles": torch.tensor([[0, 1, 2], [0, 1, 2]]),
        "uvBary": torch.tensor([[0.5, 0.25, 0.25], [0.25, 0.5, 0.25]]),
        "features": torch.arange(145, dtype=torch.float32).view(5, 29),
        "regions": torch.zeros(5, 3),
    }


def _neural_avatar(prior=None):
    refiner = torch.nn.Module()
    refiner.enable_quality = Mock(return_value=[])
    refiner.personal = Mock(hands=True)
    with patch("neural_detail.NeuralRefiner", return_value=refiner):
        return PersonalAvatar(_neural_prior() if prior is None else prior, 217)


class QualityGeometryTest(unittest.TestCase):
    def setUp(self):
        self.avatar = _neural_avatar()
        self.rig = torch.eye(3, 4).repeat(3, 1, 1)
        self.pose = torch.zeros(217)

    def test_v3_keeps_state_channels_and_geometry(self):
        avatar = self.avatar
        avatar.regions[1, 0] = 1
        with torch.no_grad():
            avatar.log_scale[0, 0] = 7
            avatar.tint.fill_(0.1)
        expected = avatar.deform(self.rig, self.pose)
        penalty = avatar.regularization()
        keys = set(avatar.state_dict())
        avatar.enable_quality()
        avatar.refiner.enable_quality.assert_called_once_with(
            premium=False, with_hands=True
        )
        self.assertFalse(avatar.premium)
        self.assertTrue(avatar.with_hands)
        self.assertEqual(keys, set(avatar.state_dict()))
        self.assertNotIn("sh", keys)
        self.assertFalse(hasattr(avatar, "vertex_delta"))
        self.assertFalse(hasattr(avatar, "correctives"))
        actual = avatar.deform(self.rig, self.pose)
        for before, after in zip(expected, actual, strict=True):
            assert_close(before, after, rtol=0, atol=0)
        assert_close(avatar.regularization(), penalty, rtol=0, atol=0)
        assert_close(actual[2][0, 0], 0.03 * torch.tensor(7.0).exp())
        self.assertEqual(avatar.feature_colors(actual[-1]).shape, (5, 34))

    def test_vertex_delta_precedes_rig_and_moves_bound_uv_points(self):
        avatar = self.avatar
        avatar.enable_quality(premium=True)
        self.assertEqual(avatar.vertex_delta.shape, (3, 3))
        self.rig[:, :, :3] = torch.tensor([[0, -1, 0], [1, 0, 0], [0, 0, 1]])
        before = avatar.deform(self.rig, self.pose)[0]
        with torch.no_grad():
            avatar.vertex_delta[0, 0] = 1
        means = avatar.deform(self.rig, self.pose)[0]
        expected = torch.zeros_like(means)
        expected[:, 1] = torch.tensor([0.01, 0, 0, 0.005, 0.0025])
        assert_close(means - before, expected)
        means[3, 1].backward()
        assert_close(avatar.vertex_delta.grad[:, 0], 0.01 * avatar.uvBary[0])

    def test_correctives_use_only_face_and_upper_body_and_act_locally(self):
        avatar = self.avatar
        avatar.enable_quality(premium=True, with_hands=False)
        with torch.no_grad():
            avatar.pose_weights.weight.zero_()
            avatar.expression[-2].weight.zero_()
            avatar.expression[-2].bias.zero_()
            avatar.basis[0, 0] = 1
            avatar.tint[:, 0] = 0.1
            avatar.regions[1, 1] = avatar.regions[3, 2] = 1
            avatar.correctives[0].weight.fill_(0.01)
        pose = torch.linspace(0, 1, 217, requires_grad=True)
        means, *_, colors = avatar.deform(self.rig, pose)
        assert_close(means, avatar.means, rtol=0, atol=0)
        assert_close(colors, avatar.colors, rtol=0, atol=0)
        with torch.no_grad():
            avatar.correctives[-1].weight.fill_(0.1)
        with patch.object(
            avatar.correctives, "forward", wraps=avatar.correctives.forward
        ) as call:
            means, *_, colors = avatar.deform(self.rig, pose)
        body = pose[3:66].view(21, 3)
        expected = torch.cat((pose[-61:], body[11:17].flatten()))
        assert_close(call.call_args.args[0], expected, rtol=0, atol=0)
        self.assertGreater(means[0, 0].item(), 0)
        assert_close(means[1:3], avatar.means[1:3])
        self.assertTrue((colors[[1, 3]] > 0.5).all())
        assert_close(colors[[0, 2, 4]], avatar.colors[[0, 2, 4]])
        (means[0, 0] + colors[3, 0]).backward()
        for param in avatar.correctives.parameters():
            self.assertGreater(param.grad.abs().sum().item(), 0)
        self.assertEqual(pose.grad.count_nonzero().item(), 79)

    def test_laplacian_tracks_unique_neighbors_after_split_and_prune(self):
        prior = _neural_prior()
        for key, value in prior.items():
            if not key.startswith("uv"):
                prior[key] = torch.cat((value, value[-1:]))
        prior["uvTriangles"][1, 2] = 3
        avatar = _neural_avatar(prior)
        avatar.enable_quality(premium=True)
        with torch.no_grad():
            avatar.vertex_delta[2, 0] = 3
        # Vertices 0 and 1 each have three neighbors. Only vertex 2 moves.
        loss = avatar.regularization()
        assert_close(loss, torch.tensor((1 + 1 + 9) / 12))
        loss.backward()
        self.assertGreater(avatar.vertex_delta.grad[2, 0].item(), 0)
        self.assertEqual(densify(avatar, torch.arange(6.0), 1), 1)
        assert_close(avatar.regularization(), loss, rtol=0, atol=0)
        # Replace one triangle without changing the total between loss calls.
        self.assertEqual(densify(avatar, torch.arange(7.0), 1), 1)
        with torch.no_grad():
            avatar.opacity_delta[4] = -20
        self.assertEqual(prune(avatar), 1)
        self.assertEqual(avatar.regularization().item(), 0)
        avatar.opacities.fill_(0.001)
        self.assertEqual(prune(avatar), 3)
        with torch.no_grad():
            avatar.vertex_delta[1, 0] = 3
        self.assertEqual(avatar.regularization().item(), 0)

    def test_premium_exact_reload_after_uv_replacement(self):
        from safetensors.torch import load, save

        avatar = self.avatar
        avatar.enable_quality(premium=True)
        with torch.no_grad():
            avatar.vertex_delta[0, 2] = 0.2
            avatar.correctives[-1].weight.fill_(0.01)
            avatar.basis.fill_(0.02)
            avatar.tint.fill_(0.03)
            avatar.regions[:, 2] = 1
            avatar.sh.fill_(0.01)
            avatar.opacity_delta[3] = -20
        self.assertEqual(densify(avatar, torch.arange(5.0), 1), 1)
        self.assertEqual(prune(avatar), 1)
        penalty = avatar.regularization()
        state = load(save(avatar.state_dict()))
        restored = _neural_avatar(state)
        restored.enable_quality(premium=True)
        restored.load_state_dict(state, strict=True)
        pose = torch.linspace(-1, 1, 217)
        assert_close(
            restored.deform(self.rig, pose),
            avatar.deform(self.rig, pose),
            rtol=0,
            atol=0,
        )
        self.assertIsNone(restored._neighbors)
        assert_close(restored.regularization(), penalty, rtol=0, atol=0)

    def test_sh_is_local_to_both_rig_and_uv_and_only_changes_rgb(self):
        avatar = self.avatar
        avatar.enable_quality(premium=True)
        self.assertEqual(avatar.sh.shape, (5, 8, 3))
        rgb = avatar.deform(self.rig, self.pose)[-1]
        assert_close(rgb, avatar.colors, rtol=0, atol=0)
        rgb[-1].sum().backward()
        self.assertTrue((avatar.sh.grad[-1].abs() > 0).all())
        with torch.no_grad():
            avatar.sh[:, 1, 0] = 0.5
            avatar.sh[:, 5, 1] = 0.25
        rgb = avatar.deform(self.rig, self.pose)[-1]
        assert_close(rgb[0], torch.tensor([0.74430126, 0.6576958, 0.5]))
        # A common rotation about the camera leaves the local rays unchanged.
        self.rig[:, :, :3] = torch.tensor([[0, 0, 1], [0, 1, 0], [-1, 0, 0]])
        rotated = avatar.deform(self.rig, self.pose)[-1]
        assert_close(rotated, rgb)
        self.rig[:, 2, 3] = 3
        shifted = avatar.deform(self.rig, self.pose)[-1]
        self.assertTrue((shifted[:, 0] != rotated[:, 0]).all())
        assert_close(avatar.feature_colors(shifted)[:, 3:32], avatar.features)

    def test_chest_up_suppresses_hands_and_uses_alpha_for_detail(self):
        avatar = self.avatar
        avatar.regions[[1, 3], 0] = torch.tensor([1.0, 0.25])
        avatar.enable_quality(premium=True, with_hands=False)
        avatar.refiner.enable_quality.assert_called_once_with(
            premium=True, with_hands=False
        )
        with patch.object(avatar, "splat") as splat:
            avatar.raster(self.rig, self.pose, torch.eye(3), 8, 8, detail=True)
        geometry, features = splat.call_args.args[:2]
        assert_close(geometry[3], torch.tensor([0.5, 0, 0.5, 0, 0.5]))
        self.assertEqual(features.shape, (5, 32))
        assert_close(features[:, 3:], avatar.features)
        assert_close(avatar.feature_colors(features[:, :3], separate=True), features)

    def test_premium_bounds_and_regularization(self):
        avatar = self.avatar
        avatar.enable_quality(premium=True)
        with torch.no_grad():
            avatar.log_scale[0] = torch.tensor([-12, 0, 7])
            avatar.uvSize[0] = 0
            avatar.tint.fill_(0.1)
            avatar.sh.fill_(0.1)
        scales = avatar.deform(self.rig, self.pose)[2]
        assert_close(scales[0], avatar.scales[0] * torch.tensor([-6.0, 0, 1.5]).exp())
        assert_close(scales[3], avatar.scales[3] / 1e-5)
        avatar.regularization().backward()
        self.assertTrue((avatar.tint.grad > 0).all())
        self.assertTrue((avatar.sh.grad > 0).all())


class UVBindingTest(unittest.TestCase):
    def setUp(self):
        self.prior = {
            "means": torch.tensor(
                [
                    [0.0, 0, 0],
                    [2, 0, 0],
                    [0, 1, 0],
                    [0, 0, 2],
                    [0.7, 0.7, 0.3],
                    [0.5, 0, 1],
                ]
            ),
            "quats": torch.tensor([[1.0, 0, 0, 0]] * 4 + [[1.0, 1, 0, 0]] * 2),
            "scales": torch.tensor([[0.01, 0.02, 0.03]] * 6),
            "opacities": torch.full((6,), 0.5),
            "colors": torch.full((6, 3), 0.5),
            "anchors": torch.tensor([0, 1, 2, 3, 3, 2]),
            "uvTriangles": torch.tensor([[0, 1, 2], [0, 1, 3]]),
            "uvBary": torch.tensor([[0.2, 0.3, 0.5], [0.25, 0.25, 0.5]]),
        }
        self.rig = torch.eye(4)[:3].repeat(4, 1, 1)
        self.rig[:, :, 3] = torch.tensor([[1, 2, 3], [-1, 6, 3], [-1, 2, 3], [3, 2, 1]])

    def test_triangle_rotation_shear_and_height_scale(self):
        avatar = PersonalAvatar(self.prior, 2)
        neutral = avatar.deform(torch.eye(4)[:3].repeat(4, 1, 1), torch.zeros(2))
        assert_close(neutral[0], avatar.means)
        assert_close(neutral[1], avatar.quats)
        assert_close(neutral[2], avatar.scales)
        means, quats, scales, *_ = avatar.deform(self.rig, torch.zeros(2))
        # First face turns about Z, second cycles X->Y->Z->X. Vertex rotations stay I.
        # First centre (0, 3.7, 3) plus twice the rotated offset (0.1, 0.2, 0.3).
        assert_close(means[4:], torch.tensor([[-0.4, 3.9, 3.6], [2, 3, 3]]))
        assert_close(quats[4], torch.full((4,), 0.5))
        assert_close(quats[5], torch.tensor([0, 0.5**0.5, 0.5**0.5, 0]))
        assert_close(scales[4:], avatar.scales[4:] * torch.tensor([[2.0], [1.5]]))
        with torch.no_grad():
            avatar.offset[4, 0] = 1
        moved = avatar.deform(self.rig, torch.zeros(2))[0]
        assert_close(moved[4] - means[4], torch.tensor([0.0, 0.02, 0.0]))

    def test_uv_loss_updates_local_parameters_and_all_bound_vertices(self):
        avatar = PersonalAvatar(self.prior, 2)
        with torch.no_grad():
            avatar.pose_weights.weight.fill_(0.25)
            avatar.basis.zero_()
        optimizer = torch.optim.Adam(avatar.parameters(), lr=0.001)
        self.rig.requires_grad_()
        means, quats, scales, *_ = avatar.deform(self.rig, torch.tensor([1.0, 0]))
        loss = means[4].sum() + quats[4, 0] + scales[4].sum()
        loss.backward()
        self.assertTrue(torch.isfinite(self.rig.grad).all())
        self.assertTrue((self.rig.grad[:3, :, 3].abs().sum(1) > 0).all())
        assert_close(self.rig.grad[3], torch.zeros(3, 4))
        assert_close(avatar.offset.grad[4], torch.tensor([0.02, -0.02, 0.02]))
        optimizer.step()
        for param in (avatar.offset, avatar.rotation, avatar.log_scale):
            self.assertTrue(torch.isfinite(param).all())
            self.assertGreater(param[4].abs().sum().item(), 0)
        self.assertGreater(avatar.basis.grad.view(6, 3, 4)[4].abs().sum().item(), 0)

    def test_invalid_binding(self):
        for key in ("uvTriangles", "uvBary"):
            with self.subTest(missing=key), self.assertRaises(ValueError):
                PersonalAvatar({k: v for k, v in self.prior.items() if k != key}, 2)
        for key, value in (
            ("uvTriangles", self.prior["uvTriangles"].int()),
            ("uvTriangles", torch.tensor([[0, 1, 4], [0, 1, 3]])),
            ("uvBary", self.prior["uvBary"].double()),
            ("uvBary", torch.zeros(2, 3)),
            ("uvBary", torch.ones(2, 2)),
        ):
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                PersonalAvatar({**self.prior, key: value}, 2)


class PersonalAvatarTest(unittest.TestCase):
    def setUp(self):
        self.prior = {
            "means": torch.tensor([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]),
            "quats": torch.tensor([[1.0, 1.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0]]),
            "scales": torch.tensor([[0.01, 0.02, 0.03], [0.02, 0.03, 0.04]]),
            "opacities": torch.tensor([0.4, 0.8]),
            "colors": torch.tensor([[0.0, 0.2, 1.0], [0.6, 0.7, 0.8]]),
            "anchors": torch.tensor([1, 0]),
        }
        self.model = PersonalAvatar(self.prior, pose_dim=2)
        self.rig = torch.eye(4)[:3].repeat(2, 1, 1)

    def test_rigid_composition_and_neutral_attributes(self):
        self.rig[1] = torch.tensor([[0, -1, 0, 1], [1, 0, 0, 2], [0, 0, 1, 3]])
        means, quats, scales, opacities, colors = self.model.deform(
            self.rig, torch.zeros(2)
        )
        assert_close(means, torch.tensor([[1.0, 3.0, 3.0], [0.0, 1.0, 0.0]]))
        # Rz(90) Rx(90) has a positive y component, unlike the reverse order.
        assert_close(quats, torch.tensor([[0.5, 0.5, 0.5, 0.5], [1.0, 0.0, 0.0, 0.0]]))
        assert_close(scales, self.prior["scales"])
        assert_close(opacities, self.prior["opacities"])
        assert_close(colors, self.prior["colors"])

    def test_half_turns_have_finite_gradients(self):
        for axis in range(3):
            rig = self.rig.clone()
            rig[0, :, :3] *= -1
            rig[0, axis, axis] = 1
            rig.requires_grad_()
            quats = self.model.deform(rig, torch.zeros(2))[1]
            assert_close(quats[1], torch.eye(4)[axis + 1])
            quats.sum().backward()
            self.assertTrue(torch.isfinite(rig.grad).all())

    def test_pose_and_local_gradients(self):
        model = self.model
        with torch.no_grad():
            model.pose_weights.weight.fill_(0.25)
            model.basis.fill_(0.1)
            model.offset[0, 0] = 1
        pose = torch.tensor([1.0, 0.0], requires_grad=True)
        neutral = model.deform(self.rig, torch.zeros(2))[0]
        assert_close(neutral, torch.tensor([[1.01, 0.0, 0.0], [0.0, 1.0, 0.0]]))
        result = model.deform(self.rig, pose)
        self.assertTrue((result[0] > neutral).all())
        sum(value.sum() for value in result).backward()
        for parameter in (
            pose,
            model.offset,
            model.basis,
            model.pose_weights.weight,
            model.rotation,
            model.log_scale,
            model.opacity_delta,
            model.color_delta,
        ):
            self.assertTrue(torch.isfinite(parameter.grad).all())
            self.assertGreater(parameter.grad.abs().sum().item(), 0)
        model.zero_grad()
        penalty = model.regularization()
        self.assertEqual(penalty.ndim, 0)
        penalty.backward()
        self.assertGreater(model.offset.grad[0, 0].item(), 0)

    def test_refiner_starts_as_identity_and_preserves_background(self):
        refiner = self.model.refiner
        rgb = torch.full((3, 4, 5), 0.5, requires_grad=True)
        refined = refiner(rgb)
        assert_close(refined, rgb, atol=0, rtol=0)
        refined.sum().backward()
        assert_close(rgb.grad, torch.ones_like(rgb))
        self.assertGreater(refiner.net[-1].bias.grad.sum().item(), 0)
        with torch.no_grad():
            refiner.net[-1].bias.fill_(1)
        black = torch.zeros_like(rgb)
        assert_close(refiner(black, torch.zeros(4, 5)), black)
        assert_close(refiner(rgb), torch.ones_like(rgb))

    def test_invalid_prior(self):
        for key, invalid in (
            ("anchors", torch.tensor([-1, 0])),
            ("opacities", torch.ones(2)),
            ("scales", torch.zeros(2, 3)),
            ("quats", torch.zeros(2, 4)),
        ):
            with self.subTest(key=key), self.assertRaises(ValueError):
                PersonalAvatar({**self.prior, key: invalid}, pose_dim=2)
