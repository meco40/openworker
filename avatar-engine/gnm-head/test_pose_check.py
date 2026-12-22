import unittest

import numpy as np
import torch

from pose_check import (
    appearance,
    head_yaw,
    hair_residual,
    landmark_errors,
    mouth_lpips,
    mouth_surface,
    summary,
    yaw_check,
    yaw_report,
)


class PoseCheckTest(unittest.TestCase):
    def test_hair_motion_removes_reference_change_without_byte_overflow(self):
        light = torch.full((1280, 720, 3), 255, dtype=torch.uint8)
        dark = torch.zeros_like(light)
        self.assertTrue(
            torch.equal(hair_residual(dark, dark), hair_residual(light, light))
        )
        a = hair_residual(dark, light)
        b = hair_residual(light, dark)
        self.assertEqual((a - b).abs().float().mean(), 510)

    def test_isolated_mouth_compares_only_the_central_rgb_patch(self):
        x = torch.ones(16, 160, 240)
        target = torch.zeros(160, 240, 3)
        target[32:128, 40:200, 1] = 1
        x[0, 32:128, 40:200] = 0
        net = torch.nn.L1Loss()
        self.assertAlmostEqual(mouth_lpips(net, x, target), 1 / 3)
        x[2, 32:128, 40:200] = 0
        self.assertEqual(mouth_lpips(net, x, target), 0)

    def test_surface_separates_skin_and_lips_and_ignores_the_cavity(self):
        x = torch.zeros(23, 160, 240)
        target = torch.full((160, 240, 3), 0.5)
        x[5] = 1
        x[4, 56:104, 60:180] = 1
        x[3, 70:90, 72:168] = 1
        x[:3] = 0.5 - 0.1 * x[4] + 0.6 * x[3]
        values = mouth_surface(x, target)
        self.assertAlmostEqual(values["lip_brightness_delta"], -25.5, places=3)
        self.assertAlmostEqual(values["lip_brightness_error"], 25.5, places=3)
        self.assertAlmostEqual(values["skin_contrast_error"], 0, places=3)
        self.assertAlmostEqual(values["skin_brightness_delta"], 0, places=3)
        x[:3, 70:90, 72:168] = 0
        self.assertEqual(values, mouth_surface(x, target))
        x[3:5] = 0
        self.assertNotIn("lip_brightness_delta", mouth_surface(x, target))

    def test_translation_is_not_articulation(self):
        source = np.zeros((478, 2), "f")
        rendered = source + [3, 4]
        first = landmark_errors(source, rendered)
        self.assertEqual(first["face_px"], 5)
        self.assertEqual(first["aperture_px"], 0)
        self.assertNotIn("lip_velocity_px_per_frame", first)
        moved = landmark_errors(source, rendered, rendered - source)
        self.assertEqual(moved["lip_velocity_px_per_frame"], 0)
        rendered[14, 1] += 7
        self.assertAlmostEqual(landmark_errors(source, rendered)["aperture_px"], 1)
        missing = landmark_errors(source, None)
        self.assertEqual(missing, {})
        self.assertEqual(summary([first, missing])["inner_lip_px"]["n"], 1)

    def test_appearance_uses_same_native_crops_and_counts_hair_once_per_window(self):
        rgb = torch.zeros(1280, 720, 3, dtype=torch.uint8)
        pred = rgb.clone()
        pred[:192] = 255
        row = appearance(torch.nn.L1Loss(), rgb, pred, None)
        self.assertEqual(row["crown"], 1)
        self.assertEqual(row["hair_windows"], 0.25)
        self.assertEqual(row["shoulders"], 0)
        self.assertNotIn("mouth", row)

    def test_head_yaw_is_the_signed_angle_about_the_vertical_axis(self):
        rng = np.random.default_rng(0)
        reference = rng.normal(size=(40, 3))

        def rot_y(deg):
            t = np.deg2rad(deg)
            return np.array([[np.cos(t), 0, np.sin(t)], [0, 1, 0], [-np.sin(t), 0, np.cos(t)]])

        moved = np.stack(
            [reference @ rot_y(30).T + [0, 0, 5], reference @ rot_y(-45).T + [0, 0, 5]]
        )
        yaw = head_yaw(reference, moved, np.arange(40))
        self.assertAlmostEqual(yaw[0], 30, places=3)
        self.assertAlmostEqual(yaw[1], -45, places=3)

    def test_yaw_report_splits_absolute_and_signed_bins(self):
        records = [
            {"yaw": 5.0, "group": "g", "scores": {"crown": 1.0}, "motion": {"face_px": 1.0}, "surface": {}},
            {
                "yaw": -20.0,
                "group": "g",
                "scores": {"crown": 3.0},
                "motion": {"face_px": 2.0},
                "surface": {"lip_brightness_error": 4.0},
            },
            {"yaw": 49.9, "group": "g", "scores": {"crown": 0.0}, "motion": {}, "surface": {}},
            {"yaw": -60.0, "group": "g", "scores": {"crown": 0.0}, "motion": {}, "surface": {}},
        ]
        report = yaw_report(records, "tracked_pose_lpips")
        absolute = report["abs_deg"]
        self.assertEqual([absolute[k]["frames"] for k in ("0-15", "15-30", "30-50", "50+")], [1, 1, 1, 1])
        self.assertEqual(absolute["15-30"]["tracked_pose_lpips"]["g"]["crown"]["mean"], 3.0)
        self.assertEqual(absolute["15-30"]["mouth_surface"]["lip_brightness_error"]["mean"], 4.0)
        self.assertEqual(absolute["0-15"]["mouth_surface"], {})
        self.assertEqual(report["signed"]["image_left_0-15"]["frames"], 1)
        self.assertEqual(report["signed"]["image_right_15-30"]["frames"], 1)
        self.assertEqual(report["signed"]["image_right_50+"]["frames"], 1)
        self.assertEqual(report["signed"]["image_left_15-30"]["frames"], 0)

    def test_yaw_check_ignores_frames_without_landmarks(self):
        records = [{"yaw": v, "landmark_yaw": 0.5 * v} for v in (-30, -10, 0, 10, 30)]
        records.append({"yaw": 5.0, "landmark_yaw": None})
        check = yaw_check(records)
        self.assertEqual(check["pairs"], 5)
        self.assertAlmostEqual(check["pearson_vs_landmark_yaw"], 1.0)
        self.assertIsNone(yaw_check([])["pearson_vs_landmark_yaw"])
