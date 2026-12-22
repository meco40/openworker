import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import torch
from safetensors.torch import save_file

from fit_hair import cells, depth_fit, hair_mask, outside_face
from strand_gnm import HairCloud, chart_id, lift, orientation, projected
from turn_gnm import TurnRig


class StrandTest(unittest.TestCase):
    def test_blended_views_reuse_only_the_adjacent_hair_binding(self):
        bound = []

        class Hair:
            free = False

            def bind(self, rig, index):
                bound.append(index)
                self.anchor = index
                rig.color.add_(index)

        rig = TurnRig.__new__(TurnRig)
        rig.hair, rig.idx, rig.previous_chart, rig.wall = Hair(), -1, None, None
        fields = {k: torch.arange(3) for k in ("xyz", "weight", "lag")}
        fields["rgb"] = torch.zeros(3, 3)
        for i in (0, 1, 0, 1, 2, 1, 0):
            rig.bind(fields, i)
            rig.idx = i
            self.assertEqual(rig.hair.anchor, i)
            self.assertEqual(rig.points, i)
            self.assertEqual(rig.weight, i)
            self.assertEqual(rig.lag, i)
            self.assertTrue(torch.all(rig.color == i))
        self.assertEqual(bound, [0, 1, 2, 0])

    def test_refit_fades_out_before_the_projected_face(self):
        guard = outside_face(
            np.float32([[200, 240], [400, 240], [400, 440], [200, 440]])
        )
        self.assertEqual(guard[80, 75], 0)
        self.assertEqual(guard[80, 102], 0)
        self.assertAlmostEqual(guard[80, 105], 0.5)
        self.assertEqual(guard[80, 108], 1)

    def test_refit_writes_the_existing_four_by_four_gaussian_layout(self):
        x = torch.arange(8 * 12).view(8, 12)
        bank = cells(x)
        self.assertEqual(bank.shape, (2, 3, 16))
        torch.testing.assert_close(bank[1, 2].view(4, 4), x[4:, 8:])
        torch.testing.assert_close(
            bank.view(2, 3, 4, 4).transpose(1, 2).reshape(8, 12), x
        )

    def test_interpolation_preserves_measured_flow_and_other_materials(self):
        hair = HairCloud.__new__(HairCloud)
        hair.strength = torch.zeros(9, 9)
        hair.strength[4, 4] = 1
        flow = torch.zeros(2, 9, 9)
        flow[0, 4, 4] = 3
        for t in (0, 1):
            torch.testing.assert_close(hair.interpolate(flow, t), flow)
        middle = hair.interpolate(flow, 0.5)
        self.assertEqual(torch.count_nonzero(middle), 1)
        self.assertTrue(0 < middle[0, 4, 4] < 3)

    def test_loose_ends_follow_a_head_step_and_ignore_jaw_motion(self):
        hair = HairCloud.__new__(HairCloud)
        hair.points = torch.tensor([[[0.0, 0.1, 0.5, 1.0], [0.0, 0.2, 0.5, 1.0]]])
        hair.free = True
        hair.state = None
        hair.loose = torch.tensor([[[0.0], [0.4]]])
        weight = torch.ones_like(hair.loose)
        head = torch.eye(3, 4)
        body = head.clone()
        hair.deform(head, body, weight)
        head[0, 3] = 0.004
        moved = hair.deform(head, body, weight)
        self.assertAlmostEqual(moved[0, 0, 0].item(), 0.004)
        self.assertTrue(0 < moved[0, 1, 0] < moved[0, 0, 0])
        for _ in range(32):
            moved = hair.deform(head, body, weight)
        torch.testing.assert_close(moved, hair.points @ head.T)
        hair.material = torch.tensor([[[0.0], [1.0]]])
        jaw = torch.ones(1, 2, 2)
        flow = hair.protect(torch.zeros_like(jaw), jaw)
        torch.testing.assert_close(flow[0], torch.tensor([[1.0, 1.0], [0.0, 0.0]]))

    def test_free_hair_keeps_the_crown_and_separates_the_studio_wall(self):
        hair = HairCloud.__new__(HairCloud)
        p = torch.tensor([0.1, 0.02, 0.61, 1.0]).repeat(32, 48, 1)
        p[:, 14:, 2] = 0.485
        hair.points = p.clone()
        hair.strength = torch.zeros(32, 48)
        hair.strength[:, 4:20] = 1
        hair.loose = torch.zeros(32, 48, 1)
        hair.material = torch.zeros(64, 96, 1)
        wall = torch.full((128, 192, 3), 0.53)
        rgb = wall.clone()
        rgb[:, 17:18] = 0.1  # A single fine strand against the wall.
        rig = SimpleNamespace(
            weight=torch.ones_like(hair.loose),
            pixels=torch.zeros(128, 192, 2),
            color=rgb.view(-1, 3),
            light=0,
            shoulders=SimpleNamespace(plate=wall),
        )
        hair.prepare_speech(rig)
        coverage = rig.foreground.view(128, 192)
        self.assertEqual(coverage[0, 0], 0)
        self.assertEqual(coverage[0, 17], 1)
        self.assertEqual(coverage[0, -1], 1)  # Same grey, but on the face.
        self.assertLess(hair.points[0, 4, 2], 0.51)
        self.assertLess(hair.points[0, 15, 2], p[0, 15, 2])
        torch.testing.assert_close(hair.points[:, 28:], p[:, 28:])
        torch.testing.assert_close(
            hair.points[..., :2] / hair.points[..., 2:3], p[..., :2] / p[..., 2:3]
        )
        self.assertLess(hair.points[..., 2].diff().abs().max(), 0.02)
        skull = torch.full((64, 96, 2), 8.0)
        jaw = torch.zeros_like(skull)
        flow = hair.protect(skull, jaw)
        torch.testing.assert_close(flow[:, 24], skull[:, 24])
        torch.testing.assert_close(flow[:, -1], jaw[:, -1])

    def test_smoothing_preserves_linear_head_motion_at_the_top_of_the_crown(self):
        hair = HairCloud.__new__(HairCloud)
        hair.support = torch.ones(96, 96, 1)
        hair.material = hair.support
        motion = torch.arange(96.0)[:, None, None].expand(-1, 96, 2) * 0.125
        flow = hair.protect(motion, torch.zeros_like(motion))
        torch.testing.assert_close(flow[4:32], motion[4:32])

    def test_depth_needs_parallax_and_preserves_rest_projection(self):
        points = torch.tensor([0.1, 0.02, 0.55, 1.0]).expand(9, 9, 4).contiguous()
        weight = torch.ones(9, 9, 1)
        poses = torch.eye(3, 4).repeat(2, 7, 1, 1)
        k = torch.diag(torch.tensor([1280.0, 1280, 1]))
        target = lift(points, torch.full((9, 9), -0.02))
        delta = torch.ones(7, 2, 9, 9)
        self.assertEqual(depth_fit(points, poses, weight, k, delta).abs().max(), 0)
        poses[0, :, 0, 3] = torch.linspace(-0.06, 0.06, 7)
        before = projected(points, poses, weight, k)
        after = projected(target, poses, weight, k)
        torch.testing.assert_close(before[3], after[3])
        delta = (after - before).permute(0, 3, 1, 2)
        dz = depth_fit(points, poses, weight, k, delta)
        self.assertTrue((-0.02 < dz).all() and (dz < -0.01).all())

    def test_mask_excludes_forehead_and_clothes(self):
        rgb = torch.full((1280, 720, 3), 0.5)
        rgb[50:700, 100:620] = torch.tensor([0.08, 0.07, 0.06])
        rgb[700:] = torch.tensor([0.03, 0.04, 0.06])
        face = torch.zeros(320, 180)
        face[50:130, 60:120] = 1
        mask = hair_mask(rgb, face)
        self.assertEqual(mask[25, 90], 1)
        self.assertEqual(mask[75, 90], 0)
        self.assertEqual(mask[230, 35], 0)
        self.assertEqual(mask[20, 7], 0)

    def test_major_axis_follows_strand_and_background_stays_unrotated(self):
        y = torch.arange(16).float().expand(16, 16)
        mask = torch.ones_like(y)
        mask[:, :4] = 0
        q = orientation(y, mask)
        torch.testing.assert_close(q.norm(dim=-1), torch.ones_like(y))
        torch.testing.assert_close(q[5, 0], torch.tensor([1.0, 0, 0, 0]))
        self.assertAlmostEqual(float(q[5, 8, 3].square()), 0.5, places=5)

    def test_rejects_mismatched_anchor_and_missing_blocks_before_cuda(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "hair.safetensors"
            anchor = np.ones((1, 5, 3), dtype="f")
            data = {
                "anchors": torch.from_numpy(np.stack([chart_id(anchor[0])])),
                "mask": torch.ones(1, 320, 180, dtype=torch.uint8),
                "depth": torch.zeros(1, 320, 180, dtype=torch.int8),
                "detail": torch.zeros(1, 16, dtype=torch.int8),
            }
            save_file(data, path)
            with self.assertRaisesRegex(ValueError, "anchors"):
                HairCloud(path, anchor * 2)
            with self.assertRaisesRegex(ValueError, "colours"):
                HairCloud(path, anchor)
            data["mask"][0, 0, 0] = 0
            data["depth"][0, 0, 0] = 1
            save_file(data, path)
            with self.assertRaisesRegex(ValueError, "calibration"):
                HairCloud(path, anchor, first=True)
