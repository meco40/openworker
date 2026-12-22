import unittest
from unittest.mock import Mock, patch

import numpy as np
import torch
import torch._dynamo  # noqa: F401 - patch.dict(sys.modules) would drop a first import and break the next one
from teacher_detail import (
    PHOTOS,
    VIDEOS,
    StyleUNet,
    _batches,
    _detail_maps,
    _patches,
    _probabilities,
    _regions,
    _render,
    render_detail,
)
from triangle_splats import TriangleSplats


class TeacherDetailTest(unittest.TestCase):
    def test_exact_budget_and_pairs(self):
        data = {role: [None] * 5 for role in VIDEOS}
        data.update({role: [None] for role in PHOTOS})
        weights = {role: np.arange(1, len(frames) + 1) for role, frames in data.items()}
        prob = _probabilities(data, weights, 51)
        np.testing.assert_allclose(prob["speech"], np.arange(1, 6) / 15)
        batches = list(_batches(prob, 51))
        self.assertEqual([len(b) for b in batches], [4] * 12 + [3])
        self.assertEqual({r for b in batches for r, _, _ in b}, set(data))
        for batch in batches:
            self.assertTrue(batch[1][2])
            for i, (role, j, paired) in enumerate(batch):
                if paired:
                    self.assertIn(role, VIDEOS)
                    self.assertGreater(i, 0)
                    self.assertEqual(batch[i - 1], (role, j - 1, False))
        with self.assertRaises(ValueError):
            _probabilities(dict(data, holdout=[None]), dict(weights, holdout=[1]), 51)
        with self.assertRaises(ValueError):
            _probabilities(data, dict(weights, front=[0]), 51)

    def test_native_residual_and_gradients(self):
        model = TriangleSplats(
            torch.tensor([[0, 1, 2]]),
            torch.tensor([3], dtype=torch.uint8),
            torch.tensor([0]),
            torch.full((1, 3), 1 / 3),
            torch.zeros(1, 3),
            torch.full((1, 3), 0.01),
            torch.full((1, 3), 0.4),
        )
        model.requires_grad_(False)
        model.features.requires_grad_(True)
        frame = {
            "vertices": torch.tensor([[0.0, 0, 1], [1.0, 0, 1], [0.0, 1, 1]]),
            "K": torch.eye(3),
            "rgb": torch.full((3, 25, 33), 102, dtype=torch.uint8),
            "alpha": torch.full((1, 25, 33), 128, dtype=torch.uint8),
        }

        def rasterize(
            means, quats, scales, opacity, colors, *, width, height, **kwargs
        ):
            alpha = opacity.expand(1, height, width, 1)
            return colors * alpha, alpha, {}

        net = StyleUNet()
        regions = _regions(model.labels)
        with patch.dict("sys.modules", gsplat=Mock(rasterization=rasterize)):
            pred, target, mask, maps = _render(model, net, frame, regions)
            torch.testing.assert_close(pred, torch.full((3, 25, 33), 0.2))
            torch.testing.assert_close(target, torch.full_like(pred, 0.4 * 128 / 255))
            torch.testing.assert_close(maps[1], torch.full_like(mask, 0.5))
            self.assertFalse(maps.requires_grad)
            with torch.no_grad():
                net.out.weight.fill_(0.01)
            pred = _render(model, net, frame, regions)[0]
            pred.mean().backward()
        self.assertEqual(model.features.shape, (1, 32))
        self.assertTrue((model.features.grad.abs() > 0).all())
        self.assertGreater(net.style.weight.grad.abs().sum(), 0)
        self.assertIsNone(model.rgb.grad)
        self.assertTrue(((pred - 0.2).abs() <= 0.125001).all())
        blank = torch.zeros_like(mask)[None]
        result = render_detail(net, pred * 0, blank, torch.ones(32, 25, 33))
        self.assertEqual(result.count_nonzero(), 0)

    def test_hairline_and_visible_patches(self):
        visible = torch.zeros(5, 32, 32)
        visible[3, :16] = 1
        visible[4, 16:] = 1
        maps = _detail_maps(visible)
        self.assertFalse(maps[:3].any())
        self.assertTrue(maps[3, 15].all())
        self.assertFalse(maps[3, 0].any())
        rgb = torch.rand(3, 32, 32)
        mask = torch.ones(32, 32)
        fake, real = _patches(rgb, rgb, maps, mask)
        torch.testing.assert_close(fake, rgb[None])
        torch.testing.assert_close(real, fake)
        self.assertIsNone(_patches(rgb, rgb, maps, mask * 0))


if __name__ == "__main__":
    unittest.main()
