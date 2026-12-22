import unittest
from unittest.mock import Mock, patch

import torch
import torch._dynamo  # noqa: F401 - patch.dict(sys.modules) would drop a first import and break the next one
from torch.testing import assert_close
from triangle_splats import TriangleSplats


def _inputs(n=1):
    return {
        "triangles": torch.tensor([[0, 1, 2]], dtype=torch.int32).repeat(n, 1),
        "regions": torch.arange(n, dtype=torch.uint8),
        "face_ids": torch.arange(n),
        "bary": torch.tensor([[0.5, 0.3, 0.2]]).repeat(n, 1),
        "offsets": torch.tensor([[0.01, 0.02, 0.03]]).repeat(n, 1),
        "scales": torch.tensor([[0.01, 0.005, 0.002]]).repeat(n, 1),
        "rgb": torch.full((n, 3), 0.4),
    }


class TriangleSplatsTest(unittest.TestCase):
    def test_saturated_channels_recover(self):
        model = TriangleSplats(**_inputs())
        with torch.no_grad():
            model.rgb.copy_(torch.tensor([[-0.1, 1.1, 0.4]]))
        vertices = torch.tensor([[0.0, 0.0, 1.0], [2.0, 0.0, 1.0], [1.0, 1.0, 1.0]])
        colors = model._geometry(vertices)[-1]
        assert_close(colors, torch.tensor([[0.0, 1.0, 0.4]]))
        (colors - 0.5).square().sum().backward()
        self.assertGreater(model.rgb.grad[0, 1], 0)
        self.assertLess(model.rgb.grad[0, 0], 0)
        self.assertTrue(model.sh.grad.abs().sum() > 0)

    def test_metric_frame_under_stretch_rotation_and_collapse(self):
        model = TriangleSplats(**_inputs())
        vertices = torch.tensor(
            [[0.0, 0.0, 1.0], [2.0, 0.0, 1.0], [1.0, 1.0, 1.0]], requires_grad=True
        )
        means, q, scales, opacity, colors = model._geometry(vertices)
        assert_close(means, torch.tensor([[0.81, 0.22, 1.03]]))
        assert_close(q, torch.tensor([[1.0, 0.0, 0.0, 0.0]]))
        assert_close(scales, model.scales)
        assert_close(colors, model.rgb)
        assert_close(opacity, torch.tensor([0.5]))
        pivot = torch.tensor([0.0, 0.0, 1.0])
        for signs, expected in (
            ([-1.0, -1.0, 1.0], [0.0, 0.0, 0.0, 1.0]),
            ([1.0, -1.0, -1.0], [0.0, 1.0, 0.0, 0.0]),
            ([0.0, 0.0, 1.0], [1.0, 0.0, 0.0, 0.0]),
        ):
            posed = (vertices - pivot) * torch.tensor(signs) + pivot
            pos, quat, _, alpha, _ = model._geometry(posed)
            assert_close(quat, torch.tensor([expected]))
            if signs[0] == 0:
                self.assertEqual(alpha.item(), 0)
            else:
                assert_close(pos, (means - pivot) * torch.tensor(signs) + pivot)
            (quat.sum() + pos.sum()).backward()
            self.assertTrue(torch.isfinite(vertices.grad).all())

    def test_face_rotation_composes_after_local_rotation(self):
        data = _inputs(2)
        data["triangles"][1, 2] = 3
        data["face_ids"] = torch.tensor([1, 0])
        model = TriangleSplats(**data)
        vertices = torch.tensor(
            [[0.0, 0.0, 1.0], [1.0, 0.0, 1.0], [0.0, 1.0, 1.0], [0.0, 0.0, 2.0]]
        )
        with torch.no_grad():
            model.quats[0, 3] = 1
            model.quats[1].zero_()
        means, q, *_ = model._geometry(vertices)
        assert_close(means, torch.tensor([[0.31, -0.03, 1.22], [0.31, 0.22, 1.03]]))
        assert_close(q, torch.tensor([[0.5, 0.5, -0.5, 0.5], [1.0, 0.0, 0.0, 0.0]]))
        q.sum().backward()
        self.assertTrue(torch.isfinite(model.quats.grad).all())

    def test_forward_contract_and_gradients_without_gsplat(self):
        model = TriangleSplats(**_inputs())
        vertices = torch.tensor(
            [[0.0, 0.0, 1.0], [1.0, 0.0, 1.0], [0.0, 1.0, 1.0]], requires_grad=True
        )
        K = torch.tensor([[200.0, 0.0, 2.0], [0.0, 180.0, 1.0], [0.0, 0.0, 1.0]])
        with torch.no_grad():
            model.features[0] = torch.arange(32)
            model.sh[0, 0, 0] = 0.1

        def rasterization(
            means, quats, scales, opacity, colors, *, width, height, **kwargs
        ):
            alpha = opacity.expand(1, height, width, 1)
            return colors * alpha, alpha, {}

        gsplat = Mock()
        gsplat.rasterization.side_effect = rasterization
        with patch.dict("sys.modules", gsplat=gsplat):
            self.assertIsNone(model(vertices, K, 4, 2, features=False)[2])
            self.assertEqual(gsplat.rasterization.call_args.args[4].shape, (1, 3))
            rgb, alpha, features = model(vertices, K, 4, 2)
        args, kwargs = gsplat.rasterization.call_args
        means, quats, scales, _, colors = args
        assert_close(kwargs["viewmats"], torch.eye(4)[None])
        assert_close(kwargs["Ks"], K[None])
        self.assertFalse(kwargs["packed"])
        self.assertEqual(colors.shape, (1, 35))
        self.assertLess(colors[0, 0].item(), 0.4)
        self.assertEqual(rgb.shape, (3, 2, 4))
        self.assertEqual(alpha.shape, (1, 2, 4))
        self.assertEqual(features.shape, (32, 2, 4))
        assert_close(rgb[1:], torch.full((2, 2, 4), 0.2))
        assert_close(features[:, 0, 0], torch.arange(32) * 0.5)
        geometry_loss = means.sum() + quats.sum() + scales.sum()
        (geometry_loss + rgb.sum() + features.sum() + alpha.sum()).backward()
        groups = model.optimizer_groups()
        self.assertEqual(len({g["lr"] for g in groups}), 7)
        self.assertEqual(
            {p for g in groups for p in g["params"]}, set(model.parameters())
        )
        for p in [vertices, *model.parameters()]:
            self.assertTrue(torch.isfinite(p.grad).all())
            self.assertGreater(p.grad.abs().sum().item(), 0)

    def test_split_rotate_and_prune_descendants(self):
        model = TriangleSplats(**_inputs(9))
        model.features.requires_grad_(False)
        with torch.no_grad():
            model.quats[:, 3] = 1  # 90 degrees about local Z
            model.features[:, 0] = torch.arange(9)
            model.sh[:, 1, 2] = torch.arange(9)
            model.log_scale[:, 0] = torch.tensor(2.0).log()
        initial = model.offsets.clone()
        self.assertEqual(model.densify(torch.arange(9, 0, -1), 12), 9)
        shift = torch.tensor([[0.0, 0.012, 0.0]]).expand(9, 3)
        assert_close(model.offsets[:9], initial - shift)
        assert_close(model.offsets[9:], initial + shift)
        assert_close(model._local()[1][:, 0], torch.full((18,), 0.016))
        assert_close(
            (1 - model.opacity_logits.sigmoid()).square(), torch.full((18,), 0.5)
        )
        scores = torch.zeros(18)
        scores[14] = 1
        self.assertEqual(model.densify(scores, 2), 1)
        with torch.no_grad():
            model.opacity_logits.fill_(-20)
        self.assertEqual(model.prune(), 8)
        expected = torch.tensor([1, 2, 3, 4, 5] * 2 + [5])
        assert_close(model.face_ids, expected)
        assert_close(model.features[:, 0], expected.float())
        assert_close(model.sh[:, 1, 2], expected.float())
        self.assertFalse(model.features.requires_grad)
        self.assertEqual(len(model.optimizer_groups()), 6)
        self.assertEqual(model.prune(), 0)
        self.assertEqual(model.densify(torch.ones(11), 3), 0)
        model._geometry(torch.eye(3))[0].sum().backward()
        self.assertEqual(model.offsets.grad.shape, (11, 3))

    def test_shell_splits_retain_separate_hair_labels(self):
        model = TriangleSplats(**_inputs(2), hair=torch.tensor([True, False]))
        self.assertEqual(model.densify(torch.tensor([1.0, 0.0]), 1), 1)
        self.assertEqual(model.labels.tolist(), [7, 1, 7])
        self.assertEqual(model.regions.tolist(), [0, 1])

    def test_invalid_inputs_and_stale_scores(self):
        for name, value in (
            ("triangles", torch.tensor([[-1, 1, 2]])),
            ("regions", torch.tensor([9], dtype=torch.uint8)),
            ("face_ids", torch.tensor([1])),
            ("hair", torch.tensor([1])),
            ("bary", torch.ones(1, 3)),
            ("scales", torch.zeros(1, 3)),
            ("rgb", torch.full((1, 3), 2.0)),
            ("offsets", torch.full((1, 3), float("nan"))),
        ):
            with self.subTest(name=name), self.assertRaises(ValueError):
                TriangleSplats(**{**_inputs(), name: value})
        model = TriangleSplats(**_inputs())
        with self.assertRaises(ValueError):
            model._geometry(torch.zeros(2, 3))
        with self.assertRaises(ValueError):
            model.densify(torch.ones(2), 1)
        with self.assertRaises(ValueError):
            model.densify(torch.ones(1), -1)


if __name__ == "__main__":
    unittest.main()
