"""CPU checks with synthetic projected points only."""

import unittest

import torch
from ocular_surface import EYE_INDICES, ocular_maps


def _eye(gaze=0, gap=6):
    points = [[gaze, 0]]
    for x, r in ((gaze, 5), (gaze, 2), (0, 15)):
        points.extend([[x - r, 0], [x + r, 0], [x, -r], [x, r]])
    points.append([0, 0])
    for sign in (-1, 1):
        points.extend([x, sign * gap * (1 - (x / 15) ** 2)] for x in range(-15, 16, 2))
    return torch.tensor(points) + 20


class OcularTests(unittest.TestCase):
    def test_vertex_layout(self):
        for side, pole in (("left", 9503), ("right", 10049)):
            ids = EYE_INDICES[side]
            self.assertEqual((ids[0], len(ids), len(set(ids))), (pole, 46, 44))
            self.assertEqual(ids[14], ids[30])
            self.assertEqual(ids[29], ids[45])

    def test_gaze_moves_pupil_independently_of_lids(self):
        xy = torch.stack([_eye(-5), _eye(5)]).requires_grad_()
        maps = ocular_maps(xy, 39, 43)
        self.assertEqual(maps.shape, (2, 4, 39, 43))
        self.assertEqual(maps.dtype, torch.float32)
        self.assertTrue(((maps >= 0) & (maps <= 1)).all())
        torch.testing.assert_close(maps[0, 2:], maps[1, 2:])
        self.assertEqual(maps[:, 1, 20].argmax(1).tolist(), [15, 25])
        self.assertTrue((maps[:, 1] <= maps[:, 0]).all())
        self.assertTrue((maps[:, 0] <= maps[:, 2]).all())
        maps.sum().backward()
        self.assertTrue(torch.isfinite(xy.grad).all())

    def test_blink_and_crossed_lids_hide_iris_but_keep_line(self):
        xy = torch.stack([_eye(), _eye(gap=0), _eye(gap=-1)])
        maps = ocular_maps(xy, 41, 41)
        self.assertGreater(maps[0, 2, 20, 20], 0.99)
        self.assertEqual(maps[1:, :3].count_nonzero(), 0)
        self.assertGreater(maps[1:, 3, 20, 20].min(), 0.99)
        self.assertEqual(ocular_maps(xy * 0, 41, 41).count_nonzero(), 0)

    def test_projected_iris_width(self):
        xy = _eye().repeat(2, 1, 1)
        xy[1, 1:9, 0] = 20 + (xy[1, 1:9, 0] - 20) / 2
        iris = ocular_maps(xy, 41, 41)[:, 0]
        self.assertGreater(iris[0, 20, 24], 0.9)
        self.assertLess(iris[1, 20, 24], 0.1)

    def test_rotation_and_graph(self):
        xy = _eye(3)[None]
        compiled = torch.compile(ocular_maps, backend="eager", fullgraph=True)
        rotated = torch.stack((40 - xy[..., 1], xy[..., 0]), -1)
        torch.testing.assert_close(
            compiled(rotated, 41, 41), ocular_maps(xy, 41, 41).rot90(-1, (-2, -1))
        )


if __name__ == "__main__":
    unittest.main()
