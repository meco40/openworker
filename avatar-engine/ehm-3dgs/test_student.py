"""Synthetic chest-up distillation, without gsplat or pretrained weights."""

import random
import unittest
from unittest.mock import patch

import torch
from student import StudentRefiner, _patches, fit_student
from torch import nn


class _Teacher(nn.Module):
    premium = True
    with_hands = False

    def __init__(self):
        super().__init__()
        self.register_buffer("means", torch.zeros(1, 3))
        self.personal = nn.Parameter(torch.tensor(0.25))
        self.calls = []
        self.eval().requires_grad_(False)

    def raster(self, transforms, pose, intrinsics, width, height, *, detail):
        self.calls.append(
            (pose.item(), width, height, detail, torch.is_inference_mode_enabled())
        )
        # Encode native pixel positions without allocating 32 full planes.
        index = torch.arange(width * height).view(height, width)
        features = (index.float() / (4 * width * height)).expand(32, -1, -1)
        return features, torch.full((height, width), 0.5)

    def refiner(self, features, alpha):
        return features[:3] + self.personal * alpha


def _sample(i, h=48, w=48):
    inputs = (torch.zeros(1), torch.tensor(i), torch.eye(3))
    return inputs, None, torch.empty(h, w, dtype=torch.uint8)


class StudentTests(unittest.TestCase):
    @torch.no_grad()
    def test_premultiplied_rgb_and_odd_edges(self):
        model = StudentRefiner()
        model.prepare_inference()
        self.assertIsNone(model.personal)
        self.assertTrue(
            model.stem[0].weight.is_contiguous(memory_format=torch.channels_last)
        )
        for h, w in ((33, 65), (65, 33)):
            alpha = torch.full((h, w), 0.5)
            alpha[0] = 0
            features = torch.zeros(32, h, w)
            features[:3] = 0.25 * alpha
            model.out.bias.fill_(0.25)
            torch.testing.assert_close(
                model(features, alpha), (0.5 * alpha).expand(3, -1, -1)
            )
            model.out.bias.fill_(2)
            torch.testing.assert_close(model(features, alpha), alpha.expand(3, -1, -1))
            model.out.bias.fill_(-2)
            torch.testing.assert_close(model(features, alpha), torch.zeros(3, h, w))
            with self.assertRaises(ValueError):
                model(features[:31], alpha)

    def test_native_patches_own_only_copied_pixels(self):
        teacher = _Teacher()
        patches = _patches(teacher, _sample(7, 720, 1280), random.Random(7))
        self.assertEqual(teacher.calls, [(7, 1280, 720, True, True)])
        self.assertEqual(patches.shape, (4, 36, 256, 256))
        self.assertEqual(patches.untyped_storage().nbytes(), 36 * 1024**2)
        self.assertFalse(patches.is_inference())
        self.assertTrue((patches[:, 32] == 0.5).all())
        torch.testing.assert_close(patches[:, 33:], patches[:, :3] + 0.125)
        pixels = (patches[:, 0] * (4 * 1280 * 720)).round().long()
        self.assertTrue((pixels.diff(dim=1) == 1280).all())
        self.assertTrue((pixels.diff(dim=2) == 1).all())
        self.assertTrue((pixels[:, 0, 0] % 8 == 0).all())
        self.assertTrue((pixels[:, 0, 0] // 1280 % 8 == 0).all())

    def test_fit_visits_learning_frames_once_before_reuse_and_freezes_student(self):
        teacher = _Teacher()
        before = {k: v.clone() for k, v in teacher.state_dict().items()}
        banks = [[_sample(i)] for i in range(3)]
        with patch("student.training_lpips") as load:

            def distance(a, b):
                self.assertEqual(a.shape, b.shape)
                self.assertEqual(a.shape, (2, 3, 36, 36))
                self.assertTrue(a.requires_grad)
                self.assertFalse(b.requires_grad)
                return (a - b).square().mean()

            load.return_value.side_effect = distance
            model = fit_student(teacher, banks, steps=5)
            load.assert_called_once_with(teacher.means.device)
            self.assertEqual(load.return_value.call_count, 5)
        self.assertFalse(any("lpips" in k for k in model.state_dict()))
        self.assertCountEqual(
            teacher.calls, [(i, 48, 48, True, True) for i in range(3)]
        )
        for k, v in teacher.state_dict().items():
            torch.testing.assert_close(v, before[k])
        for net in (teacher, model):
            self.assertFalse(net.training)
            self.assertTrue(
                all(not p.requires_grad and p.grad is None for p in net.parameters())
            )
        self.assertGreater(model.out.weight.abs().sum().item(), 0)
        self.assertEqual(model.out.weight.dtype, torch.float32)
        StudentRefiner().load_state_dict(model.state_dict(), strict=True)

    def test_rejects_extra_bank_hands_or_unfrozen_teacher_before_rendering(self):
        teacher = _Teacher()
        banks = [[_sample(i)] for i in range(3)]
        for invalid in (banks + [[_sample(99)]], banks[:2], [[], *banks[1:]]):
            with self.assertRaises(ValueError):
                fit_student(teacher, invalid, steps=1)
        teacher.with_hands = True
        with self.assertRaises(ValueError):
            fit_student(teacher, banks, steps=1)
        teacher.with_hands = False
        with self.assertRaises(ValueError):
            fit_student(teacher.requires_grad_(True), banks, steps=1)
        self.assertTrue(teacher.personal.requires_grad)
        self.assertEqual(teacher.calls, [])

    @unittest.skipUnless(
        torch.cuda.is_available() and torch.cuda.is_bf16_supported(),
        "CUDA BF16 required",
    )
    @torch.inference_mode()
    def test_cuda_inference_uses_bf16_with_float_raster(self):
        model = StudentRefiner().cuda()
        model.prepare_inference()
        self.assertTrue(all(p.dtype == torch.bfloat16 for p in model.parameters()))
        features = torch.rand(64, 96, 32, device="cuda").permute(2, 0, 1)
        alpha = torch.ones(64, 96, device="cuda")
        torch.testing.assert_close(model(features, alpha), features[:3])
