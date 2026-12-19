import unittest

import torch
from gaussian_model import _rotation_quats
from pose_refine import PoseRefine
from torch.testing import assert_close


class PoseRefineTest(unittest.TestCase):
    def test_face_projection_stays_subpixel_after_large_camera_update(self):
        points = torch.tensor([[-0.2, 0.3, -0.1], [0.2, 0.5, 0.1]])
        anchors = torch.tensor([0, 0])
        rig = torch.eye(3, 4)[None]
        rig[0, 2, 3] = 1.1
        camera = torch.tensor([[1800.0, 0, 360], [0, 1800.0, 640], [0, 0, 1.0]])
        sample = ((rig, torch.zeros(217), camera), None, None)
        refine = PoseRefine([[sample]], [[]], face=(points, anchors))
        with torch.no_grad():
            refine.deltas[0][0, :6] = torch.tensor([0.01, -0.1, 0.02, 0.1, -0.2, -0.25])

        def project(r):
            xyz = (points @ r[0, :, :3].T + r[0, :, 3]) @ camera.T
            return xyz[:, :2] / xyz[:, 2:]

        xy = project(refine(0, 0, sample)[0][0])
        shift = (xy - project(rig)).norm(dim=1).max()
        self.assertGreater(shift.item(), 0)
        self.assertLessEqual(shift.item(), 0.75)
        shift.backward()
        self.assertTrue(torch.isfinite(refine.deltas[0].grad).all())
        self.assertEqual(list(refine.state_dict()), ["deltas.0"])

    def setUp(self):
        rig = torch.eye(3, 4).repeat(2, 1, 1)
        rig[1, 1, 1] = rig[1, 2, 2] = -1  # Half turn about x.
        rig[1, :, 3] = torch.tensor([1.0, 2.0, 3.0])
        self.inputs = rig, torch.linspace(-1, 1, 217), torch.eye(3)
        self.sample = (
            self.inputs,
            torch.zeros(3, 4, 4, dtype=torch.uint8),
            torch.ones(4, 4, dtype=torch.uint8),
        )
        self.banks = [[self.sample] * 4, [self.sample] * 2]
        self.refine = PoseRefine(self.banks, [[0, 1], [0]])

    def test_identity_and_camera_space_composition_leave_bank_intact(self):
        original = tuple(t.clone() for t in self.inputs)
        inputs, pixels, mask = self.refine(0, 1, self.sample)
        assert_close(inputs, original, rtol=0, atol=0)
        self.assertIs(pixels, self.sample[1])
        self.assertIs(mask, self.sample[2])
        self.assertEqual(self.refine.penalty(0, 1).item(), 0)
        shift = torch.tensor([0.1, 0.2, 0.3])
        with torch.no_grad():
            row = self.refine.deltas[0][1]
            row[2] = torch.pi / 2
            row[3:6] = shift
            row[6:] = 0.001
        (rig, pose, camera), _, _ = self.refine(0, 1, self.sample)
        turn = torch.tensor([[0.0, -1, 0], [1, 0, 0], [0, 0, 1]])
        expected = turn @ original[0]
        expected[:, :, 3] += shift
        assert_close(rig, expected)
        assert_close(pose, original[1] + 0.001)
        self.assertIs(camera, self.inputs[2])
        assert_close(self.inputs, original, rtol=0, atol=0)
        assert_close(self.refine(1, 1, self.sample)[0], original)

    def test_quaternion_gradients_at_identity_and_half_turn(self):
        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        refine = self.refine.to(device)
        (rig, pose, _), _, _ = refine(1, 0, self.sample)
        self.assertEqual(rig.device, refine.deltas[1].device)
        quats = _rotation_quats(rig[:, :, :3])
        # Identity gives +1/2 per vector component, half turn gives -1/2 in w.
        loss = quats[0, 1:].sum() + 3 * quats[1, 0] + rig[0, :, 3].sum() + pose.sum()
        loss.backward()
        grad = refine.deltas[1].grad.cpu()
        assert_close(grad[0, :3], torch.tensor([-1.0, 0.5, 0.5]))
        assert_close(grad[0, 3:], torch.ones(220))
        self.assertEqual(grad[1].count_nonzero(), 0)
        self.assertIsNone(refine.deltas[0].grad)

    def test_penalty_respects_gaps_and_clip_boundaries(self):
        with torch.no_grad():
            self.refine.deltas[0][:, 0] = torch.tensor([1.0, 2.0, 4.0, 8.0])
            self.refine.deltas[1][:, 3] = 3
            self.refine.deltas[1][:, -1] = 4
        self.assertAlmostEqual(self.refine.penalty(0, 0).item(), 0.05 * (1 + 1))
        self.assertAlmostEqual(self.refine.penalty(0, 2).item(), 0.05 * (16 + 4))
        assert_close(self.refine.penalty(0, 3), torch.tensor(0.05 * 64))
        assert_close(self.refine.penalty(1, 0), torch.tensor(0.05 * 25))
        loss = self.refine.penalty(0, 1)
        assert_close(loss, torch.tensor(0.05 * (4 + (1 + 4) / 2)))
        loss.backward()
        assert_close(
            self.refine.deltas[0].grad[:, 0], torch.tensor([-0.05, 0.15, 0.1, 0.0])
        )
        self.assertIsNone(self.refine.deltas[1].grad)

    def test_invalid_pairs_and_negative_indices_do_not_wrap(self):
        for pairs in ([[0]], [[-1], []], [[], [1]]):
            with self.assertRaises(ValueError):
                PoseRefine(self.banks, pairs)
        with self.assertRaises(IndexError):
            self.refine(-1, 0, self.sample)
        with self.assertRaises(IndexError):
            self.refine.penalty(0, -1)
