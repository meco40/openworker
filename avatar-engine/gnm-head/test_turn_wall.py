"""CPU checks for the static backdrop: wall classification of one chart (turn_gnm.wall_share)."""

import unittest

import torch

from turn_gnm import wall_share

H, W = 1280, 720  # rows (y) x columns (x), full resolution


def scene(person=None):
    """Plate-grey backdrop everywhere, with an optional dark person block at rows 300..700, columns 240..480."""
    rgb = torch.full((H, W, 3), 128, dtype=torch.uint8)
    if person is not None:
        rgb[300:700, 240:480] = person
    plate = torch.full((H, W, 3), 0.5)
    y = torch.arange(H, dtype=torch.float32)[:, None].expand(H, W)
    return rgb, plate, y


class WallShareTest(unittest.TestCase):
    def test_backdrop_is_wall_and_person_block_is_not(self):
        rgb, plate, y = scene(person=60)
        share = wall_share(rgb, plate, y)
        self.assertEqual(tuple(share.shape), (320, 180))
        self.assertGreater(float(share[40, 20]), 0.99)  # y 160, x 80: plain backdrop
        self.assertLess(float(share[125, 90]), 0.01)  # y 500, x 360: inside the person block

    def test_shares_stay_in_unit_interval(self):
        rgb, plate, y = scene(person=60)
        share = wall_share(rgb, plate, y)
        self.assertGreaterEqual(float(share.min()), 0.0)
        self.assertLessEqual(float(share.max()), 1.0)

    def test_below_the_shoulders_is_never_wall(self):
        rgb, plate, y = scene()
        share = wall_share(rgb, plate, y)
        self.assertLess(float(share[200, 40]), 0.01)  # y 800 is past the shoulder line (740)

    def test_calibrated_hair_cells_are_never_wall(self):
        rgb, plate, y = scene()
        mask = torch.zeros(320, 180, dtype=torch.uint8)
        mask[20:40, 20:40] = 1
        share = wall_share(rgb, plate, y, mask)
        self.assertLess(float(share[30, 30]), 0.01)
        self.assertGreater(float(share[30, 120]), 0.99)

    def test_boundary_is_smoothed_to_at_most_one_ninth_per_cell(self):
        # A hard step would stretch the splats along the silhouette; the 9-cell average caps each step.
        rgb, plate, y = scene(person=60)
        share = wall_share(rgb, plate, y)
        steps = (share[40:150, 40:150].diff(dim=1)).abs()
        self.assertLessEqual(float(steps.max()), 1 / 9 + 1e-5)


if __name__ == "__main__":
    unittest.main()
