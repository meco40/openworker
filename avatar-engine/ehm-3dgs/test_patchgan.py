"""Synthetic training crops only."""

import unittest

import torch
from patchgan import PatchGAN
from premium_fit import _adversarial, _crops
from torch import nn


class PatchGANTests(unittest.TestCase):
    def test_four_feature_layers_and_raw_patch_logits(self):
        model = PatchGAN()
        layers = [m for m in model.modules() if isinstance(m, nn.Conv2d)]
        self.assertEqual(len(layers), 5)
        with torch.no_grad():
            self.assertTrue(
                all(nn.utils.parametrize.is_parametrized(m, "weight") for m in layers)
            )
            for layer in layers:
                layer.bias.zero_()
            layers[-1].bias.fill_(-2)
            output = model(torch.full((2, 3, 256, 256), 0.5))
        torch.testing.assert_close(output, torch.full((2, 1, 30, 30), -2.0))

    def test_gradients_for_discriminator_and_generator(self):
        model = PatchGAN()
        crop = torch.rand(2, 3, 32, 48, requires_grad=True)
        adv = _adversarial(model, crop, torch.rand_like(crop), 4)
        self.assertIsNone(crop.grad)
        for param in model.parameters():
            self.assertTrue(torch.isfinite(param.grad).all())
        model.zero_grad(set_to_none=True)
        adv.backward()
        self.assertTrue(torch.isfinite(crop.grad).all())
        self.assertGreater(crop.grad.abs().max().item(), 0)
        self.assertTrue(all(p.grad is None for p in model.parameters()))

    def test_projected_crops_require_majority_foreground(self):
        image = torch.rand(3, 320, 320)
        rig = torch.eye(4)[None, :3]
        mask = torch.full((320, 320), 255, dtype=torch.uint8)
        sample = ((rig, None, torch.eye(3)), None, mask)
        regions = {k: [0] for k in ("leftEye", "lips", "face")}
        args = (
            image,
            image,
            lambda n: 0,
            sample,
            regions,
            torch.tensor([[150.0, 150.0, 1.0]]),
            torch.tensor([0]),
        )
        a, b = _crops(*args)
        self.assertEqual(a.shape, (4, 3, 256, 256))
        torch.testing.assert_close(a, b)
        mask.fill_(127)
        self.assertIsNone(_crops(*args))

    def test_rejects_invalid_crops(self):
        model = PatchGAN()
        x = torch.zeros(1, 3, 16, 16)
        for invalid in (x[0], x[:, :1], x[:0], x[:, :, :15], x.byte()):
            with self.assertRaises(ValueError):
                model(invalid)
