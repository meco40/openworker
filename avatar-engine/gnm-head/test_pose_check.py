import unittest

import numpy as np
import torch

from pose_check import (
    appearance,
    hair_residual,
    landmark_errors,
    mouth_lpips,
    mouth_surface,
    summary,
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
