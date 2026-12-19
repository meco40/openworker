"""Synthetic consecutive frames on CPU."""

import unittest

import torch
from temporal_loss import temporal_loss


class TemporalLossTests(unittest.TestCase):
    def test_motion_beats_freezing_and_reversing(self):
        mask = torch.ones(3, 5)
        a = torch.zeros(3, 3, 5)
        a[:, 1, 1] = 0.5
        b = a.roll(1, dims=2)
        matched = temporal_loss(a + 0.25, b + 0.25, a, b, mask, mask)
        frozen = temporal_loss(a, a, a, b, mask, mask)
        reversed_motion = temporal_loss(b, a, a, b, mask, mask)
        self.assertEqual(matched.item(), 0)
        self.assertGreater(frozen.item(), 0)
        self.assertGreater(reversed_motion.item(), frozen.item())

    def test_only_shared_pixels_drive_both_predictions(self):
        a = torch.zeros(3, 1, 3, requires_grad=True)
        target = torch.zeros_like(a)
        left = torch.tensor([[1.0, 0.5, 0.0]])
        right = torch.tensor([[0.0, 1.0, 1.0]])
        b = right.expand_as(a).clone().requires_grad_()
        loss = temporal_loss(a, b, target, target, left, right)
        self.assertAlmostEqual(loss.item(), 1)
        loss.backward()
        expected = torch.tensor([[[0.0, 1 / 3, 0.0]]]).expand_as(a)
        torch.testing.assert_close(a.grad, -expected)
        torch.testing.assert_close(b.grad, expected)

    def test_disjoint_masks_give_differentiable_zero(self):
        a = torch.zeros(3, 1, 2, dtype=torch.float16, requires_grad=True)
        target = torch.zeros_like(a)
        mask = a.new_tensor([[1.0, 0.0]])
        b = (1 - mask).expand_as(a).clone().requires_grad_()
        loss = temporal_loss(a, b, target, target, mask, 1 - mask)
        self.assertEqual(loss.item(), 0)
        loss.backward()
        torch.testing.assert_close(a.grad, target)
        torch.testing.assert_close(b.grad, target)

    def test_alternating_flicker_cancels_only_at_coarser_scales(self):
        mask = torch.ones(4, 4)
        a = torch.tensor([0.0, 1.0, 0.0, 1.0]).expand(3, 4, 4)
        loss = temporal_loss(a, 1 - a, a, a, mask, mask)
        self.assertAlmostEqual(loss.item(), 1 / 3)
