"""Offline geometry and streaming tests. No media or model files required."""

import sys
import unittest
from importlib.util import find_spec
from unittest.mock import Mock, patch

import mesh_overlay as overlay
import numpy as np


class OverlayTests(unittest.TestCase):
    def setUp(self):
        self.k = np.array([[80, 4, 17], [0, 60, 13], [0, 0, 1]], np.float32)
        self.fit = {
            "K": self.k[None],
            "size": np.array([64, 48], np.int32),
            "vertices": np.array([[[0, 0, 1], [0.2, 0, 1], [0, 0.2, 1]]], np.float32),
            "triangles": np.array([[0, 1, 2]], np.int32),
        }

    def test_off_center_skew_and_pixel_centers(self):
        x, y = overlay._directions(27.5, 20.5, self.k)
        np.testing.assert_allclose([x, y], [0.125, 0.125])
        points = np.array([[0.25, 0.25, 2], [-0.125, -0.125, 1]])
        np.testing.assert_allclose(
            overlay._project(points, self.k), [[27.5, 20.5], [6.5, 5.5]]
        )

    def test_group_percentiles_missing_observations_and_changing_camera(self):
        indices = np.arange(729, dtype=np.int32)[::-1]
        vertices = np.zeros((2, 729, 3), np.float32)
        vertices[..., 2] = 2
        vertices[:, 728] = [0.25, 0.25, 2]
        vertices[:, 727, 2] = 0
        xy = np.full((2, 729, 2), np.nan, np.float32)
        xy[:, 0] = [[30.5, 24.5], [37.5, 20.5]]
        xy[:, 1:5] = [17, 13]
        xy[:, 4, 0] = 64
        sigma = np.ones((2, 729, 1), np.float32)
        sigma[:, 0, 0] = [2, 6]
        sigma[:, 2, 0] = np.inf
        sigma[:, 3, 0] = 0
        cameras = np.stack([self.k, self.k])
        cameras[1, 0, 2] += 10
        self.fit.update(vertices=vertices, xy=xy, sigma=sigma, K=cameras)
        groups = {"skin": indices != 0, "eyes": indices == 0, "tongue": indices < 0}
        with patch.object(overlay, "_head_groups", return_value=groups):
            report = overlay.reprojection(self.fit, indices)
        self.assertEqual(report["all"]["total"], 1458)
        self.assertEqual(report["all"]["n"], 2)
        self.assertEqual(report["eyes"]["total"], 2)
        self.assertAlmostEqual(report["eyes"]["median_px"], 2.5)
        self.assertAlmostEqual(report["eyes"]["p95_px"], 4.75)
        self.assertAlmostEqual(report["eyes"]["sigma_median_px"], 4)
        self.assertAlmostEqual(report["eyes"]["sigma_p95_px"], 5.8, places=5)
        self.assertEqual(report["skin"]["n"], 0)
        self.assertIsNone(report["skin"]["median_px"])
        self.assertIsNone(report["skin"]["sigma_p95_px"])
        self.assertEqual(report["tongue"]["total"], 0)
        self.assertIsNone(report["tongue"]["p95_px"])

    def test_outside_projection_still_counts_and_negative_id_is_rejected(self):
        self.fit.update(
            xy=np.zeros((1, 729, 2), np.float32), sigma=np.ones((1, 729, 1), np.float32)
        )
        indices = np.zeros(729, np.int32)
        self.k[0, 2] = 100
        self.k[1, 2] = 0
        with patch.object(
            overlay, "_head_groups", return_value={"skin": np.ones(3, bool)}
        ):
            report = overlay.reprojection(self.fit, indices)
            self.assertEqual(report["skin"]["median_px"], 100)
            indices[0] = -1
            with self.assertRaises(ValueError):
                overlay.reprojection(self.fit, indices)

    def test_invalid_regions_indices_and_camera_fail_before_mitsuba(self):
        for regions in ([-1], [9], [1, 2], [1.5]):
            with self.subTest(regions=regions), self.assertRaises(ValueError):
                next(overlay._overlay_frames(self.fit, np.array(regions), []))
        self.fit["triangles"][0, 0] = 3
        with self.assertRaises(ValueError):
            next(overlay._overlay_frames(self.fit, None, []))
        self.k[1, 1] = -60
        with self.assertRaises(ValueError):
            overlay._geometry(self.fit)

    def test_video_count_checked_in_both_directions(self):
        capture = Mock()
        frame = np.zeros((2, 2, 3), np.uint8)
        capture.read.return_value = (True, frame)
        capture.grab.return_value = False
        (actual,) = overlay._video_frames(capture, 1)
        self.assertIs(actual, frame)
        capture.grab.return_value = True
        with self.assertRaisesRegex(ValueError, "longer"):
            list(overlay._video_frames(capture, 1))
        capture.read.return_value = (False, None)
        with self.assertRaisesRegex(ValueError, "Missing"):
            list(overlay._video_frames(capture, 1))

    @unittest.skipUnless(
        find_spec("mitsuba") and (sys.version_info < (3, 12) or find_spec("gnm")),
        "Requires local Mitsuba and tracker GNM on Python 3.12",
    )
    def test_nearest_triangle_wins_and_mesh_updates(self):
        # Identical silhouettes, reversed winding, swapped depth on frame two.
        triangle = self.fit["vertices"][0]
        self.fit.update(
            vertices=np.stack(
                [
                    np.vstack([triangle, 2 * triangle]),
                    np.vstack([2 * triangle, triangle]),
                ]
            ),
            triangles=np.array([[0, 1, 2], [5, 4, 3]], np.int32),
            K=np.stack([self.k, self.k]),
        )
        frames = np.full((2, 48, 64, 3), 100, np.uint8)
        first, second = overlay._overlay_frames(self.fit, np.array([1, 6]), frames)
        np.testing.assert_array_equal(first[12, 21], [100] * 3)
        np.testing.assert_array_equal(first[16, 21], [84, 185, 84])
        np.testing.assert_array_equal(second[16, 21], [70, 64, 185])


if __name__ == "__main__":
    unittest.main()
