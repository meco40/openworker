import unittest

import cv2 as cv
import numpy as np

from turn_qa import (
    FOCAL,
    MODEL,
    REGIONS,
    box_mean,
    compensate,
    flow_between,
    nearest_frames,
    pnp_yaw,
    region_boxes,
    robust_threshold,
    second_difference,
    top_flags,
)


def project(theta_deg):
    """Six-point head pose rotated about the vertical axis, projected like pnp_yaw expects."""
    t = np.deg2rad(theta_deg)
    rot = np.array([[np.cos(t), 0, np.sin(t)], [0, 1, 0], [-np.sin(t), 0, np.cos(t)]])
    cam = MODEL @ rot.T + [0.0, 0.0, 600.0]
    return FOCAL * cam[:, :2] / cam[:, 2:3] + 360.0


class TurnQaTest(unittest.TestCase):
    def test_pnp_yaw_recovers_signed_turns(self):
        for theta in (-45, -15, 0, 15, 45):
            self.assertAlmostEqual(pnp_yaw(project(theta)), theta, places=1)

    def test_positive_yaw_puts_the_nose_left_of_the_eye_midpoint(self):
        uv = project(30)
        self.assertLess(uv[0, 0], uv[2:4, 0].mean())

    def test_region_boxes_cover_every_region_inside_the_frame(self):
        rng = np.random.default_rng(1)
        points = np.column_stack([360 + rng.normal(0, 40, 478), 380 + rng.normal(0, 60, 478)])
        points[10] = (360, 200)
        points[152] = (360, 540)
        boxes = region_boxes(points)
        self.assertEqual(set(boxes), set(REGIONS))
        for name, items in boxes.items():
            for x0, y0, x1, y1 in items:
                self.assertTrue(0 <= x0 <= x1 <= 720 and 0 <= y0 <= y1 <= 1280, name)

    def test_robust_threshold_flags_only_the_outlier(self):
        values = np.r_[np.random.default_rng(2).normal(1, 0.1, 500), 3.0]
        med, sigma, thr = robust_threshold(values, 4)
        self.assertAlmostEqual(med, 1, places=1)
        self.assertLess(thr, 3.0)
        self.assertEqual(int((values > thr).sum()), 1)

    def test_second_difference_ignores_constant_and_linear_motion(self):
        a = np.full((8, 8), 10, np.uint8)
        self.assertEqual(second_difference(a, a, a).max(), 0)
        b = np.full((8, 8), 20, np.uint8)
        c = np.full((8, 8), 30, np.uint8)
        self.assertAlmostEqual(float(second_difference(a, b, c).max()), 0, places=4)
        spike = np.full((8, 8), 10, np.uint8)
        spike[4, 4] = 50
        self.assertGreater(float(second_difference(a, spike, a)[4, 4]), 5)

    def test_flow_compensation_undoes_a_horizontal_shift(self):
        rng = np.random.default_rng(3)
        texture = cv.GaussianBlur(rng.random((128, 256)).astype(np.float32), (0, 0), 3)
        base = cv.normalize(texture, None, 0, 255, cv.NORM_MINMAX).astype(np.uint8)
        moved = np.roll(base, 4, axis=1)  # content moves 4 px to the right
        aligned = compensate(moved, flow_between(base, moved))
        inner = (slice(20, -20), slice(20, -20))
        before = np.abs(moved.astype(float) - base)[inner].mean()
        after = np.abs(aligned.astype(float) - base)[inner].mean()
        self.assertLess(after, 0.3 * before)

    def test_box_mean_weights_pixels_across_boxes(self):
        img = np.zeros((10, 10), np.float32)
        img[0:2, 0:2] = 4
        self.assertAlmostEqual(box_mean(img, [(0, 0, 2, 2), (5, 5, 9, 9)]), 0.8)

    def test_nearest_frames_skips_missing_yaw(self):
        yaw = [np.nan, -44, -20, 2, 14, 31, 50]
        self.assertEqual(nearest_frames(yaw, (-45, 0, 45)), {-45: 1, 0: 3, 45: 6})

    def test_top_flags_orders_frames_by_their_worst_region(self):
        ratios = np.array([[0.5, 1.0], [9.0, 2.0], [np.nan, 4.0], [3.0, 0.0]])
        self.assertEqual(top_flags(ratios, 2), [(1, 0, 9.0), (2, 1, 4.0)])


if __name__ == "__main__":
    unittest.main()
