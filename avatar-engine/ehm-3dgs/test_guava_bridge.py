import unittest
from types import SimpleNamespace
from unittest.mock import Mock, call

import torch
from guava_bridge import align_teeth, camera_transforms, canonical_prior, infer_prior
from torch.testing import assert_close


class GuavaBridgeTest(unittest.TestCase):
    def test_teeth_follow_contiguous_flame_order_and_preserve_neutral_geometry(self):
        ids = torch.arange(5, 125)
        grouped = ids.view(8, 15)[[0, 2, 4, 5, 1, 3, 6, 7]].flatten()
        mapping = torch.cat((torch.arange(5), grouped)).numpy()
        neutral = torch.zeros(125, 3)
        neutral[grouped, 0] = ids.float()
        model = SimpleNamespace(
            v_template=neutral,
            ehm=SimpleNamespace(
                smplx=SimpleNamespace(smplx2flame_ind=mapping), v_template=neutral
            ),
        )
        align_teeth(model)
        assert_close(torch.from_numpy(mapping), torch.arange(125))
        assert_close(neutral[5:, 0], ids.float())
        with self.assertRaisesRegex(ValueError, "tooth correspondence"):
            align_teeth(model)

    def setUp(self):
        body = self.body = SimpleNamespace()
        body._smplx_xyz = torch.eye(3)[None]
        body._smplx_offset = torch.tensor([[[0.1, 0, 0], [0, 0.2, 0], [0, 0, 0.3]]])
        body._smplx_rotation = torch.eye(4)[None, :3]
        body._smplx_scaling = torch.full((1, 3, 3), 0.004)
        body._smplx_opacity = torch.tensor([[[0.0], [0.7], [1.0]]])
        body._smplx_features_color = torch.zeros(1, 3, 32)
        body._smplx_features_color[0, :, :3] = torch.eye(3)
        body._uv_features_color = torch.full((1, 2, 32), 9.0)
        body._uv_features_color[0, :, :3] = torch.tensor([[0.2, 0.4, 0.6], [1, 0, 1]])
        body.smplx = SimpleNamespace(
            faces_tensor=torch.tensor([[2, 0, 1], [1, 2, 0]], dtype=torch.int32)
        )
        body._uv_binding_face = torch.tensor([1, 0])
        body._uv_face_bary = torch.tensor([[0.1, 0.6, 0.3], [0.2, 0.1, 0.7]])

        def canonicalize():
            body._uv_xyz_cano = torch.tensor([[[0.1, 0.3, 0.6], [0.1, 0.7, 0.2]]])
            body._uv_rotation_cano = torch.tensor([[[2.0, 0, 0, 2], [0, 0, 0, 1]]])
            body._uv_scaling_cano = torch.tensor(
                [[[0.01, 0.02, 0.03], [0, 0.01, 0.01]]]
            )
            body._uv_opacity_cano = torch.tensor([[[0.3], [0.9]]])

        body.get_canoical_gaussians = Mock(side_effect=canonicalize)

    def test_vertex_then_uv_in_metres(self):
        self.body._uv_face_bary = self.body._uv_face_bary.double()
        prior = canonical_prior(self.body)
        self.assertEqual(
            set(prior),
            {
                "means",
                "quats",
                "scales",
                "opacities",
                "colors",
                "anchors",
                "uvTriangles",
                "uvBary",
            },
        )
        assert_close(prior["anchors"], torch.tensor([0, 1, 2, 1, 2]))
        assert_close(prior["uvTriangles"], torch.tensor([[1, 2, 0], [2, 0, 1]]))
        assert_close(prior["uvBary"], self.body._uv_face_bary.float())
        assert_close(prior["means"][:3], torch.diag(torch.tensor([1.1, 1.2, 1.3])))
        assert_close(prior["means"][3:], self.body._uv_xyz_cano[0])
        assert_close(prior["quats"].norm(dim=1), torch.ones(5))
        assert_close(prior["quats"][3], torch.tensor([0.5**0.5, 0, 0, 0.5**0.5]))
        assert_close(prior["scales"][:3], torch.full((3, 3), 0.004))
        assert_close(prior["scales"][3], torch.tensor([0.01, 0.02, 0.03]))
        self.assertTrue((prior["scales"] > 0).all())
        alpha = prior["opacities"]
        self.assertTrue(((0 < alpha) & (alpha < 1)).all())
        assert_close(alpha[[1, 3, 4]], torch.tensor([0.7, 0.3, 0.9]))
        assert_close(prior["colors"][:3], torch.eye(3))
        assert_close(prior["colors"][3:], torch.tensor([[0.2, 0.4, 0.6], [1, 0, 1]]))

    def test_collapsed_uv_texel_removes_the_same_row_from_every_tensor(self):
        baseline = canonical_prior(self.body)
        self.body._uv_face_bary[0] = 0
        filtered = canonical_prior(self.body)
        for key, tensor in filtered.items():
            rows = [-1] if key in {"uvTriangles", "uvBary"} else [0, 1, 2, 4]
            assert_close(tensor, baseline[key][rows])
        for invalid in (0, 0.01, float("nan")):
            self.body._uv_face_bary[1] = invalid
            with self.assertRaisesRegex(ValueError, "barycentric"):
                canonical_prior(self.body)

    def test_camera_preserves_anchors_and_corrects_blended_rotations(self):
        matrices = torch.eye(4).repeat(1, 3, 1, 1)
        matrices[0, 0, :3, :3] = torch.tensor([[2, 0, 0], [0, 0, -0.5], [0, 1, 0]])
        matrices[0, 1, 2, 2] = -0.1
        matrices[0, 2, 0, 1] = 0.3
        vertices = torch.tensor([[[1.0, 2, 3], [2, 0, 1], [0, 3, 0]]])
        self.body.ehm = Mock(
            return_value={"vertices": vertices, "ver_transform_mat": matrices}
        )
        camera = torch.tensor(
            [[0, -1, 0, 4], [1, 0, 0, 5], [0, 0, 1, 6], [0, 0, 0, 1.0]]
        )
        transforms = camera_transforms(self.body, "pose", "face", camera)
        self.body.ehm.assert_called_once_with(
            "pose", "face", static_offset=self.body._smplx_offset
        )
        self.assertEqual(transforms.shape, (3, 3, 4))
        rotation = transforms[:, :, :3]
        assert_close(rotation.mT @ rotation, torch.eye(3).expand(3, 3, 3))
        assert_close(torch.linalg.det(rotation), torch.ones(3))
        assert_close(rotation[0], torch.tensor([[0.0, 0, 1], [1, 0, 0], [0, 1, 0]]))
        assert_close(rotation[1], camera[:3, :3])
        neutral = canonical_prior(self.body)["means"][:3]
        actual = (rotation @ neutral[..., None]).squeeze(-1) + transforms[:, :, 3]
        assert_close(actual, torch.tensor([[2.0, 6, 9], [4, 7, 7], [1, 5, 6]]))

    def test_invalid_rig_data(self):
        with self.assertRaisesRegex(ValueError, "world_to_camera"):
            camera_transforms(self.body, None, None, torch.eye(3))
        self.body.smplx.faces_tensor[1, 2] = 3
        with self.assertRaisesRegex(ValueError, "anchor"):
            canonical_prior(self.body)
        self.body.smplx.faces_tensor[1, 2] = 0
        self.body._smplx_rotation.zero_()
        with self.assertRaisesRegex(ValueError, "quaternion"):
            canonical_prior(self.body)

    def test_invalid_uv_binding(self):
        self.body._uv_binding_face[0] = -1
        with self.assertRaisesRegex(ValueError, "binding"):
            canonical_prior(self.body)
        self.body._uv_binding_face[0] = 1
        self.body._uv_face_bary[0, 0] = float("nan")
        with self.assertRaisesRegex(ValueError, "barycentric"):
            canonical_prior(self.body)
        self.body.get_canoical_gaussians.assert_not_called()

    def test_inference_without_offset_or_gradients(self):
        def infer(source):
            self.assertFalse(torch.is_grad_enabled())
            return "vertex", "uv", None

        body = self.body
        body._smplx_offset = None
        body._smplx_xyz.requires_grad_()
        steps = Mock()
        steps.infer.side_effect = infer
        steps.infer.ehm = object()
        steps.factory.return_value = body
        body.init_ehm, body.eval = steps.init_ehm, steps.eval
        steps.attach_mock(body.get_canoical_gaussians, "canonicalize")
        with torch.enable_grad():
            rig, prior = infer_prior(steps.infer, steps.factory, "config", "source")
            self.assertTrue(torch.is_grad_enabled())
        self.assertIs(rig, body)
        self.assertFalse(prior["means"].requires_grad)
        assert_close(prior["means"][:3], torch.eye(3))
        self.assertEqual(
            steps.mock_calls,
            [
                call.infer("source"),
                call.factory("config", "vertex", "uv", pruning=False),
                call.init_ehm(steps.infer.ehm),
                call.eval(),
                call.canonicalize(),
            ],
        )
