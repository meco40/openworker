import unittest

import numpy as np
from hair_follow import hair_plate


class HairFollowTest(unittest.TestCase):
    x = np.arange(720, dtype=np.float32)[None, :]
    y = np.arange(1280, dtype=np.float32)[:, None]
    grid = (x, y)

    def test_tilt_reaches_both_outer_edges_and_keeps_source_intact(self):
        image = np.stack(np.broadcast_arrays(self.x, self.y), axis=-1)
        tilt = np.float32([[1, 0.1, -30], [-0.1, 1, 36]])
        plate = hair_plate(image, tilt, 500, self.grid)
        np.testing.assert_array_equal(plate[400, 20], [30, 434])
        np.testing.assert_array_equal(plate[200, 700], [690, 166])
        np.testing.assert_array_equal(image[400, 20], [20, 400])

    def test_curls_settle_later_than_neck(self):
        image = np.stack(np.broadcast_arrays(self.x, self.y), axis=-1)
        shift = np.float32([[1, 0, 32], [0, 1, 0]])
        plate = hair_plate(image, shift, 500, self.grid)
        for x in (80, 640):
            dx = plate[500:861, x, 0] - x
            np.testing.assert_array_equal(dx[[0, 180, 360]], [32, 16, 0])
            self.assertTrue(np.all(np.abs(np.diff(dx)) < 0.25))
        np.testing.assert_array_equal(plate[680, 360], image[680, 360])
        np.testing.assert_array_equal(plate[860:], image[860:])

    def test_exposed_background_neither_repeats_nor_mirrors_hair(self):
        image = np.full((1280, 720, 3), (190, 210, 230), dtype=np.uint8)
        image[150:400, :8] = 15
        shift = np.float32([[1, 0, -40], [0, 1, 0]])
        plate = hair_plate(image, shift, 500, self.grid)
        np.testing.assert_array_equal(plate[250, :40], image[0, :40])
        np.testing.assert_array_equal(plate[250, 40:48], image[250, :8])


if __name__ == "__main__":
    unittest.main()
