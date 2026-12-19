import unittest

import numpy as np
from plate_motion import select_motion


class PlateMotionTest(unittest.TestCase):
    def setUp(self):
        self.head = np.array(
            [
                [-0.07, -0.08, 0.55],
                [0.07, -0.08, 0.55],
                [0, -0.10, 0.63],
                [0, -0.06, 0.48],
                [0, 0.13, 0.57],
                [-0.02, -0.09, 0.49],
                [0.02, -0.09, 0.49],
                [0, -0.09, 0.48],
                [0, -0.08, 0.48],
                [0, -0.07, 0.48],
                [0, -0.06, 0.48],
            ],
            np.float32,
        )
        self.faces = np.array(
            [
                [0, 1, 2],
                [1, 2, 3],
                [0, 1, 4],
                [0, 3, 5],
                [5, 6, 7],
                [6, 7, 8],
                [7, 8, 9],
                [8, 9, 10],
            ]
        )
        self.labels = np.array([0, 0, 0, 0, 1, 2, 6, 8], np.uint8)

    def track(self, angles):
        frames = []
        for angle in angles:
            c, s = np.cos(angle), np.sin(angle)
            center = self.head[:4].mean(0)
            frames.append(
                (self.head - center) @ [[c, 0, s], [0, 1, 0], [-s, 0, c]] + center
            )
        return np.array(frames, np.float32)

    def test_reverse_pause_and_rigid_fit_ignore_neck_expression_and_body(self):
        source = self.track(np.arange(6) * 0.12)
        expected = [5, 4, 3, 3, 4, 5]
        target = self.track(np.array(expected) * 0.12 + 0.023)
        target += [0.01, -0.02, 0.03]
        target[:, 4:] += 0.25
        indices, transforms, errors = select_motion(
            source, target, self.faces, self.labels
        )
        np.testing.assert_array_equal(indices, expected)
        self.assertEqual(transforms.shape, (6, 3, 4))
        rotation = transforms[:, :, :3]
        np.testing.assert_allclose(np.linalg.det(rotation), 1, atol=1e-6)
        mapped = (
            source[indices, :4] @ rotation.transpose(0, 2, 1)
            + transforms[:, None, :, 3]
        )
        np.testing.assert_allclose(mapped, target[:, :4], atol=1e-6)
        np.testing.assert_allclose(errors, np.zeros(6), atol=1e-6)

    def test_ambiguous_frames_do_not_flicker(self):
        source = self.track([-0.02, 0.02])
        target = self.track([-0.001, 0.001] * 10)
        indices, _, _ = select_motion(source, target, self.faces, self.labels)
        self.assertEqual(len(np.unique(indices)), 1)

    def test_metric_residual_without_scale_correction(self):
        source = self.head[None]
        target = source * 1.1
        _, _, errors = select_motion(source, target, self.faces, self.labels)
        centered = self.head[:4] - self.head[:4].mean(0)
        self.assertAlmostEqual(
            errors[0], 0.1 * np.sqrt(np.mean(np.sum(centered**2, axis=1)))
        )

    def test_invalid_or_collapsed_mesh(self):
        source = self.head[None]
        with self.assertRaises(ValueError):
            select_motion(source, source, self.faces - 1, self.labels)
        with self.assertRaises(ValueError):
            select_motion(source, np.zeros_like(source), self.faces, self.labels)


if __name__ == "__main__":
    unittest.main()
