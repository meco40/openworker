import unittest

import numpy as np
from rig_motion import rig_motion


class RigMotionTest(unittest.TestCase):
    def setUp(self):
        self.xyz = np.zeros((3, 17826, 3), np.float32)
        self.xyz[:, :9] = [
            [-0.06, -0.10, 0.60],
            [0.06, -0.10, 0.60],
            [0, -0.12, 0.65],
            [0, -0.09, 0.55],
            [0, 0.18, 0.60],
            [0, -0.04, 0.51],
            [-0.03, 0, 0.50],
            [0.03, 0, 0.50],
            [0, -0.10, 0.51],
        ]
        self.xyz[:, 17821:] = [
            [0, 0.18, 0.62],
            [-0.2, 0.2, 0.6],
            [0.2, 0.2, 0.6],
            [0, 0.3, 0.5],
            [0, 0.3, 0.7],
        ]
        self.faces = np.array(
            [
                [0, 1, 2],
                [0, 1, 3],
                [3, 4, 5],
                [3, 5, 8],
                [6, 7, 8],
                [9, 10, 17821],
                [17821, 17822, 17823],
                [17822, 17823, 17824],
                [17822, 17823, 17825],
            ]
        )
        self.labels = np.array([0, 0, 0, 0, 2, 8, 8, 8, 8], np.uint8)

    def test_signed_pitch_and_independent_shoulders(self):
        for i, angle in enumerate((0.3, -0.3), 1):
            c, s = np.cos(angle), np.sin(angle)
            pitch = np.array([[1, 0, 0], [0, c, -s], [0, s, c]])
            yaw = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
            self.xyz[i, :4] = self.xyz[0, :4] @ pitch.T + [0.01, 0.02, 0.03]
            self.xyz[i, -4:] = self.xyz[0, -4:] @ yaw.T + [-0.02, 0, 0.01]
        self.xyz[1:, 4:9] += 0.1
        self.xyz[1:, 17821] -= 0.1
        head, shoulders = rig_motion(self.xyz, self.faces, self.labels)
        for poses, points in ((head, self.xyz[:, :4]), (shoulders, self.xyz[:, -4:])):
            self.assertEqual(poses.shape, (3, 3, 4))
            self.assertEqual(poses.dtype, np.float32)
            np.testing.assert_array_equal(poses[0], np.eye(3, 4))
            mapped = poses[:, :, :3] @ points[0].T + poses[:, :, 3:]
            np.testing.assert_allclose(mapped.transpose(0, 2, 1), points, atol=1e-6)

    def test_invalid_index_and_collapsed_torso(self):
        with self.assertRaises(ValueError):
            rig_motion(self.xyz, self.faces - 1, self.labels)
        self.xyz[1, -4:] = 0
        with self.assertRaises(ValueError):
            rig_motion(self.xyz, self.faces, self.labels)


if __name__ == "__main__":
    unittest.main()
