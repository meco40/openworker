import unittest

import numpy as np
from neck_turn import turn_neck


class NeckTurnTest(unittest.TestCase):
    def setUp(self):
        # Nine elliptical rings, an eight-to-four strip and a wider shoulder.
        n = 17821
        self.v = np.zeros((3, n + 8, 3), np.float32)
        self.rings = np.arange(72).reshape(9, 8)
        faces, labels = [], []

        def face(a, b, c, region=0):
            faces.append((a, b, c))
            labels.append(region)

        for j, ring in enumerate(self.rings):
            for k, a in enumerate(ring):
                angle = k * np.pi / 4
                self.v[:, a] = [
                    (0.05 + 0.001 * (8 - j) ** 2) * np.cos(angle),
                    -0.01 * j,
                    0.04 * np.sin(angle),
                ]
                b = ring[(k + 1) % 8]
                if j:
                    face(a, b, a - 8)
                    face(b, b - 8, a - 8)
                else:
                    base = n + k // 2
                    face(b, a, base, 8)
                    if k % 2:
                        other = n + ((k // 2 + 1) % 4)
                        face(b, base, other, 8)
                        face(base, base + 4, other, 8)
                        face(other, base + 4, other + 4, 8)
        self.v[:, n : n + 4] = self.v[:, :8:2] + [0, 0.01, 0]
        self.v[:, n + 4 :] = 2 * self.v[:, n : n + 4]

        # Jaw below the upper ring, plus disconnected eyes, teeth, tongue and lips.
        self.v[:, 72] = [0, -0.06, -0.11]
        for a, b in zip(self.rings[-1], np.roll(self.rings[-1], -1)):
            face(a, b, 72)
        rng = np.random.default_rng(42)
        self.v[:, 73:91] = rng.normal([0, -0.1, -0.08], 0.02, (3, 18, 3))
        for region in range(1, 7):
            a = 70 + 3 * region
            face(a, a + 1, a + 2, region)
        self.pivot = np.array([[0, 0, 1], [0.2, 0.1, 0.7], [-0.3, 0, 2]])
        self.v += self.pivot[:, None]
        order = rng.permutation(len(faces))
        self.f = np.array(faces, np.int32)[order]
        self.r = np.array(labels, np.uint8)[order]

    def test_signed_yaw_rigid_jaw_and_frame_local_pivot(self):
        angles = np.array([90.0, -90.0, 0.0], np.float32)
        inputs = self.v, self.f, self.r, angles
        saved = [x.copy() for x in inputs]
        out = turn_neck(*inputs)
        self.assertEqual(out.shape, self.v.shape)
        self.assertEqual(out.dtype, np.float32)
        self.assertFalse(np.shares_memory(out, self.v))
        for before, after in zip(saved, inputs):
            np.testing.assert_array_equal(before, after)
        self.assertEqual(out[2].tobytes(), self.v[2].tobytes())
        np.testing.assert_array_equal(out[..., 1], self.v[..., 1])
        for i, sign in enumerate((1, -1)):
            x, y, z = (self.v[i, 64:91] - self.pivot[i]).T
            expected = np.column_stack((sign * z, y, -sign * x)) + self.pivot[i]
            np.testing.assert_allclose(out[i, 64:91], expected, atol=1e-7, rtol=0)

    def test_twist_preserves_radius_and_fixes_both_sides_of_strip(self):
        angles = np.array([11.0, -11.0, 7.5])
        out = turn_neck(self.v, self.f, self.r, angles)
        body = self.f[self.r == 8]
        np.testing.assert_array_equal(out[:, body], self.v[:, body])
        before = self.v[:, self.rings] - self.pivot[:, None, None]
        after = out[:, self.rings] - self.pivot[:, None, None]
        np.testing.assert_allclose(
            np.linalg.norm(after, axis=-1), np.linalg.norm(before, axis=-1), atol=2e-7
        )
        x, _, z = before.transpose(3, 0, 1, 2)
        u, _, w = after.transpose(3, 0, 1, 2)
        turn = np.rad2deg(np.arctan2(z * u - x * w, x * u + z * w))
        fraction = turn / angles[:, None, None]
        np.testing.assert_allclose(fraction[:, -3:], 1, atol=4e-5)
        steps = np.diff(fraction[:, :-2], axis=1)
        self.assertTrue((steps > 0).all())
        self.assertTrue((steps[:, [0, -1]] < steps[:, 3:4]).all())
        restored = turn_neck(out, self.f, self.r, -angles)
        np.testing.assert_allclose(restored, self.v, atol=3e-7, rtol=0)

    def test_invalid_tracks_and_missing_seam(self):
        angles = np.ones(3)
        skin = self.r != 8
        for args in (
            (self.v, self.f, self.r, angles[:2]),
            (self.v, self.f, self.r, np.array([0, np.nan, 1])),
            (self.v, self.f - 1, self.r, angles),
            (self.v, self.f, self.r[:-1], angles),
            (self.v, self.f[skin], self.r[skin], angles),
            (self.v, self.f[~skin], self.r[~skin], angles),
        ):
            with self.assertRaises(ValueError):
                turn_neck(*args)


if __name__ == "__main__":
    unittest.main()
