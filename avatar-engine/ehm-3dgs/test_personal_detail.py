"""Regional refinement on synthetic inputs, with no person or decoder files."""

import unittest
from types import SimpleNamespace
from unittest.mock import patch

import torch
from gaussian_model import PersonalAvatar
from personal_detail import (
    HandDetail,
    PersonalDetail,
    _patches,
    _visible_hand,
    fit_detail,
    texture_loss,
)


class PersonalDetailTests(unittest.TestCase):
    def test_feature_visibility_only_with_personal_weights(self):
        avatar = SimpleNamespace(
            regions=torch.tensor(
                [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
            ),
            features=torch.rand(4, 29),
            refiner=SimpleNamespace(personal=None),
        )
        rgb = torch.rand(4, 3)
        base = PersonalAvatar.feature_colors(avatar, rgb)
        self.assertEqual(base.shape, (4, 32))
        avatar.refiner.personal = PersonalDetail()
        current = PersonalAvatar.feature_colors(avatar, rgb)
        torch.testing.assert_close(current[:, :32], base)
        torch.testing.assert_close(current[:, 32], torch.tensor([0.0, 0.25, 1.0, 1.0]))
        avatar.refiner.personal = PersonalDetail(separate_hands=True)
        updated = PersonalAvatar.feature_colors(avatar, rgb)
        torch.testing.assert_close(updated[:, :32], base)
        torch.testing.assert_close(updated[:, 32], torch.tensor([0.0, 0.0, 1.0, 1.0]))
        torch.testing.assert_close(updated[:, 33], torch.tensor([0.0, 1.0, 0.0, 0.0]))
        avatar.premium = True
        avatar.with_hands = False
        avatar.refiner.personal = PersonalDetail(premium=True)
        self.assertTrue(torch.equal(PersonalAvatar.feature_colors(avatar, rgb), base))
        avatar.with_hands = True
        avatar.refiner.personal = PersonalDetail(premium=True, separate_hands=True)
        self.assertTrue(
            torch.equal(PersonalAvatar.feature_colors(avatar, rgb), updated)
        )

    @torch.no_grad()
    def test_premium_covers_both_frame_edges_with_one_alpha_weight(self):
        model = PersonalDetail(premium=True)
        model.out[1].bias.fill_(0.5)
        self.assertTrue(model.quality)
        self.assertIsNone(model.hands)
        for h, w in ((769, 17), (17, 769)):
            alpha = torch.full((h, w), 0.25)
            alpha[1] = 0
            features = torch.zeros(32, h, w)
            rgb = torch.zeros(3, h, w)
            gate = torch.zeros_like(alpha)
            result = model.enhance(features, rgb, alpha, gate)
            delta = 0.4 * torch.tanh(torch.tensor(0.5))
            torch.testing.assert_close(result, (alpha * delta).expand_as(rgb))
            bright = model.enhance(features, alpha.expand_as(rgb), alpha, gate)
            self.assertTrue(torch.equal(bright, alpha.expand_as(rgb)))

    @torch.no_grad()
    def test_premium_hand_label_already_contains_opacity(self):
        model = PersonalDetail(premium=True, separate_hands=True)
        model.hands.net[-1].bias.fill_(0.5)
        features = torch.zeros(32, 9, 7)
        alpha = torch.full((9, 7), 0.25)
        hand = alpha.clone()
        hand[0] = 0
        rgb = model.hands.enhance(features, features[:3], alpha, hand)
        expected = 0.32 * torch.tanh(torch.tensor(0.5)) * hand
        torch.testing.assert_close(rgb, expected.expand_as(rgb))

    def test_premium_patches_reach_hair_neck_and_shoulders_without_hand_labels(self):
        h, w = 256, 192
        points = torch.tensor([[96.0, 80.0, 1.0], [96.0, 144.0, 1.0]])
        regions = {
            name: torch.tensor([0, 1])
            for name in ("face", "lips", "leftEye", "rightEye")
        }
        raster = torch.zeros(32, h, w)
        raster[0] = torch.arange(h)[:, None]
        raster[1] = torch.arange(w)
        alpha = torch.full((h, w), 0.25)
        avatar = SimpleNamespace(
            means=points,
            vertex_count=len(points),
            deform=lambda *_: (points, None),
            feature_colors=lambda _, *, separate: self.assertFalse(separate),
            splat=lambda *_: (raster, alpha),
            refiner=lambda *_: torch.zeros(3, h, w),
        )
        sample = (
            (torch.ones(1), torch.ones(1), torch.eye(3)),
            torch.zeros(3, h, w),
            alpha * 255,
        )
        batches, hands = _patches(
            avatar, [[sample] * 3] * 3, regions, 64, premium=True, with_hands=False
        )
        self.assertEqual(hands, [])
        x, target = batches[0]
        self.assertEqual(x.shape, (18, 48, 32, 32))
        self.assertEqual(x.dtype, torch.bfloat16)
        self.assertTrue((target[:, 6] == 0.25).all())
        centers = x[:, :2, 16, 16].float()
        self.assertTrue((centers[:, 0] < 60).any())
        self.assertTrue(
            ((centers[:, 0] > 145) & ((centers[:, 1] - 96).abs() < 12)).any()
        )
        self.assertTrue(((centers[:, 0] > 170) & (centers[:, 1] < 64)).any())
        self.assertTrue(((centers[:, 0] > 170) & (centers[:, 1] > 128)).any())

    def test_premium_fit_without_confidence_never_builds_hand_network(self):
        avatar = SimpleNamespace(means=torch.zeros(1, 3))
        banks = [[(None, None, torch.ones(48, 48))]]
        examples = [(torch.rand(1, 48, 24, 24), torch.rand(1, 7, 48, 48))]
        with (
            patch("personal_detail._patches", return_value=(examples, [])),
            patch("personal_detail.HandDetail") as hand,
            patch("personal_detail.training_lpips") as lpips,
        ):
            lpips.return_value.return_value = torch.tensor(0.0)
            model = fit_detail(avatar, banks, {}, 1, premium=True, with_hands=False)
            lpips.return_value.assert_called_once()
            self.assertEqual(lpips.return_value.call_args.args[0].shape, (8, 3, 32, 32))
            hand.assert_not_called()
        self.assertTrue(model.premium and model.quality)
        self.assertIsNone(model.hands)
        self.assertEqual((model.hand_samples, model.hand_steps), (0, 0))
        PersonalDetail(premium=True).load_state_dict(model.state_dict(), strict=True)

    def test_only_gesture_clips_teach_a_hand_near_the_edge(self):
        size = 128
        pixels = torch.full((3, size, size), 128, dtype=torch.uint8)
        mask = torch.full((size, size), 255, dtype=torch.uint8)
        raster = torch.full((34, size, size), 0.5)
        raster[33] = 0
        raster[33, -24:] = 1
        regions = {
            name: torch.tensor([0]) for name in ("face", "leftEye", "rightEye", "lips")
        }
        regions.update(leftHand=torch.tensor([1]), rightHand=torch.tensor([2]))
        points = torch.tensor(
            [[64.0, 32.0, 1.0], [64.0, 122.0, 1.0], [64.0, 155.0, 1.0]]
        )
        avatar = SimpleNamespace(
            means=points,
            vertex_count=3,
            deform=lambda *_: (points, None),
            feature_colors=lambda *args, **kwargs: None,
            splat=lambda *_: (raster, torch.ones(size, size)),
            refiner=lambda x, a: x[:3],
        )
        sample = ((torch.ones(1), torch.ones(1), torch.eye(3)), pixels, mask)
        faces, hands = _patches(avatar, [[sample]] * 4, regions, 64)
        self.assertEqual([len(x) for x, _ in faces], [4, 4, 4, 4])
        self.assertEqual(len(hands), 2)
        self.assertEqual(hands[0][0].shape, (8, 16, 16))
        confidence = [torch.tensor([[0.7, 0.0]]) for _ in range(4)]
        confidence[3].zero_()
        native, seen = _patches(avatar, [[sample]] * 4, regions, 64, confidence)
        self.assertEqual(len(seen), 1)
        self.assertEqual(seen[0][0].shape, (32, 32, 32))
        self.assertEqual(native[0][0].shape, (4, 48, 32, 32))
        _, premium_hands = _patches(
            avatar, [[sample]] * 4, regions, 64, confidence, premium=True
        )
        self.assertEqual(len(premium_hands), 1)
        self.assertEqual(premium_hands[0][0].shape, (32, 32, 32))
        self.assertTrue((premium_hands[0][1][7] == 1).all())
        self.assertEqual(
            HandDetail(quality=True)(seen[0][0][None], (64, 64)).shape, (1, 3, 64, 64)
        )
        invalid = hands[0][1].clone()
        invalid[3:6] = 0
        self.assertFalse(_visible_hand(invalid))
        fitted = fit_detail(avatar, [[sample]] * 4, regions, 4)
        self.assertEqual(fitted.hand_samples, 2)
        self.assertGreater(float(fitted.hands.net[-1].weight.abs().sum()), 0.0)

    @torch.no_grad()
    def test_hand_detail_reaches_beyond_face_window_without_touching_clothes(self):
        model = HandDetail()
        model.net[-1].bias.fill_(0.25)
        for height, width in ((961, 49), (49, 961)):
            rgb = torch.full((3, height, width), 0.4)
            gate = torch.zeros(height, width)
            gate[-20:, -20:] = 1.0
            opacity = torch.ones_like(gate)
            opacity[-1] = 0.0
            output = model.enhance(rgb, rgb, opacity, gate)
            self.assertTrue(torch.equal(output[:, gate == 0], rgb[:, gate == 0]))
            self.assertTrue(torch.equal(output[:, -1], rgb[:, -1]))
            self.assertTrue((output[:, -10, -10] > 0.4).all())

    @torch.no_grad()
    def test_initial_prediction_identity_and_alpha(self):
        model = PersonalDetail()
        rgb = torch.rand(3, 57, 51)
        alpha = torch.ones(57, 51)
        alpha[25] = 0
        features = torch.randn(32, 57, 51)
        gate = torch.zeros_like(alpha)
        gate[20:40, 20:40] = 1
        self.assertTrue(torch.equal(model.enhance(features, rgb, alpha, gate), rgb))
        model.out[1].bias.fill_(0.5)
        image = model.enhance(features, rgb, alpha, gate)
        self.assertTrue(torch.equal(image[:, 25], rgb[:, 25]))
        self.assertTrue(torch.equal(image[:, :10], rgb[:, :10]))
        self.assertTrue((image[:, 26, 26] > rgb[:, 26, 26]).all())

    @torch.no_grad()
    def test_focus_follows_face_in_portrait_and_landscape(self):
        model = PersonalDetail()
        model.out[1].bias.fill_(0.5)
        for h, w in ((961, 49), (49, 961)):
            rgb = torch.zeros(3, h, w)
            features = torch.zeros(32, h, w)
            alpha = torch.ones(h, w)
            gate = alpha * 0.25
            field = gate if h > w else gate.T
            field[870:930] = 1
            image = model.enhance(features, rgb, alpha, gate)
            long = image if h > w else image.transpose(1, 2)
            self.assertEqual(image.shape, rgb.shape)
            self.assertTrue((long[:, 900, 24] > 0).all())
            self.assertEqual(float(long[:, 10, 24].sum()), 0.0)

    def test_contrast_loss_is_differentiable(self):
        a = torch.rand(2, 3, 32, 32, requires_grad=True)
        self.assertLess(float(texture_loss(a.detach(), a.detach()).abs()), 1e-6)
        loss = texture_loss(a, torch.rand_like(a))
        loss.backward()
        self.assertTrue(torch.isfinite(a.grad).all())
        self.assertGreater(float(a.grad.abs().max()), 0.0)

    def test_fitting_freezes_new_weights_without_mutating_the_base(self):
        avatar = SimpleNamespace(means=torch.zeros(3, 3))
        banks = [[(None, None, torch.ones(48, 48))] for _ in range(4)]
        examples = [
            (torch.rand(1, 36, 24, 24), torch.rand(1, 7, 48, 48)) for _ in banks
        ]
        with patch("personal_detail._patches", return_value=(examples, [])):
            fitted = fit_detail(avatar, banks, {}, 4)
        self.assertFalse(fitted.training)
        self.assertEqual(fitted.hand_steps, 0)
        self.assertEqual(fitted.hand_samples, 0)
        self.assertFalse(any(p.requires_grad for p in fitted.parameters()))
        self.assertGreater(float(fitted.out[1].weight.abs().sum()), 0.0)
        self.assertTrue(torch.equal(avatar.means, torch.zeros(3, 3)))
