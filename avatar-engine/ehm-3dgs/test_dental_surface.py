import unittest

import torch
from dental_surface import dental_maps


def teeth(gap=8):
    xy = torch.zeros(8, 15, 2)
    xy[:4, :, 0] = torch.linspace(10.25, 150.25, 15)
    xy[:4, :, 1] = torch.tensor([24.25, 56.25 + gap, 40.25, 40.25 + gap])[:, None]
    return xy.reshape(120, 2)


class DentalSurfaceTests(unittest.TestCase):
    def test_dense_symmetric_fronts_and_gap(self):
        xy = teeth()[None].requires_grad_()
        maps = dental_maps(xy, 96, 160)
        self.assertEqual(maps.shape, (1, 3, 96, 160))
        self.assertTrue(((maps >= 0) & (maps <= 1)).all())
        area = torch.tensor([[2240.0, 2240.0, 1120.0]])
        torch.testing.assert_close(maps.sum((2, 3)), area)
        torch.testing.assert_close(maps[0, 0, :64], maps[0, 1, 24:88])
        self.assertTrue((maps[0, 2, 41:48, 11:150] == 1).all())
        maps.square().sum().backward()
        self.assertTrue(torch.isfinite(xy.grad).all())
        self.assertTrue((xy.grad[0, :60, 1].abs() > 0).all())
        self.assertEqual(xy.grad[0, 60:].count_nonzero(), 0)

    def test_bent_tilted_and_mirrored(self):
        xy = teeth()
        xy[:, 1] += (xy[:, 0] - 80) * 0.25
        xy[37, 1] += 6
        mirror = xy.clone()
        mirror[:, 0] = 160 - xy[:, 0]
        a, b = dental_maps(torch.stack((xy, mirror)), 96, 160)
        torch.testing.assert_close(a, b.flip(-1), atol=1e-5, rtol=0)
        self.assertEqual(a[0, 44, 80], 1)
        self.assertEqual(a[2, 44, 80], 0)
        self.assertEqual(a[2, 56, 128], 1)
        self.assertEqual(a[1, 40, 16], 1)

    def test_contact_overlap_and_collapsed_geometry(self):
        xy = torch.stack((teeth(0), teeth(-6), torch.zeros(120, 2))).requires_grad_()
        maps = dental_maps(xy, 96, 160)
        self.assertEqual(maps[:, 2].count_nonzero(), 0)
        self.assertEqual(maps[2].count_nonzero(), 0)
        self.assertTrue((maps[1, :2, 37, 80] == 1).all())
        maps.sum().backward()
        self.assertTrue(torch.isfinite(xy.grad).all())

    def test_rolled_contact_and_partial_opening(self):
        xy = torch.stack((teeth(0), teeth(-4), teeth(-4)))
        xy[2, 45:60, 1] += torch.linspace(0, 12, 15)
        centre = torch.tensor([80.0, 48.0])
        rotation = torch.tensor([[0.8, 0.6], [-0.6, 0.8]])
        rolled = (xy - centre) @ rotation + centre
        gap = dental_maps(rolled, 96, 160)[:, 2]
        self.assertEqual(gap[:2].count_nonzero(), 0)
        self.assertEqual(gap[2, :, :60].count_nonzero(), 0)
        self.assertGreater(gap[2, :, 100:].sum(), 100)


if __name__ == "__main__":
    unittest.main()
