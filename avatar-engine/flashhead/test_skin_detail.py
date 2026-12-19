"""CPU-only checks using synthetic portrait data."""

import sys
import unittest
from unittest.mock import Mock, patch

import numpy as np
import skin_detail as skin
import torch


class SkinDetailTest(unittest.TestCase):
    def test_crown_rejects_wall_ghost_but_keeps_highlights(self):
        frame = np.full((1280, 720, 3), 140, np.uint8)
        frame[85:108, 346:392] = 94
        frame[111:264, 208:512] = 25
        frame[126:164, 350:380] = 129
        original = frame.copy()
        skin.clean_crown(frame)
        self.assertEqual(frame[93, 360].tolist(), [140] * 3)
        np.testing.assert_array_equal(frame[111:, 256:464], original[111:, 256:464])
        np.testing.assert_array_equal(frame[202:], original[202:])

    def test_mask_preserves_eyes_and_mouth(self):
        photo = np.full((skin.h, skin.w, 3), 150, dtype=np.uint8)
        photo[::2, ::2] = 170
        fine, mask = skin.mask_detail(photo)
        for y, x in [(274, 356), (442, 284), (436, 438), (406, 358), (550, 360)]:
            self.assertGreater(mask[y, x], 0.99)
            self.assertGreater(fine[y, x], 0)
        for plane in (mask, fine):
            # The bridge between the eyes is deliberately part of the nose mask.
            self.assertFalse(plane[345:385, 240:324].any())
            self.assertFalse(plane[345:385, 392:470].any())
            self.assertFalse(plane[490:520, 315:400].any())

    def test_dark_skin_region_is_excluded(self):
        photo = np.full((skin.h, skin.w, 3), 60, dtype=np.uint8)
        self.assertFalse(skin.mask_detail(photo).any())

    def test_levels_leave_lower_body_and_inputs_unchanged(self):
        frames = torch.full((1, 1280, 2, 3), 100.0, device="cpu")
        fine = torch.tensor([10.0, -10.0], device="cpu").view(1, 1, 2, 1)
        original, detail = frames.clone(), fine.clone()
        for gain, expected in [(0.5, [105, 95]), (0.8, [108, 92])]:
            with self.subTest(gain=gain):
                out = skin._apply(frames, fine, gain)
                self.assertEqual(out.dtype, torch.uint8)
                self.assertEqual(out[0, 0, :, 0].tolist(), expected)
                self.assertTrue(torch.equal(out[:, skin.h :], original[:, skin.h :]))
                self.assertTrue(torch.equal(frames, original))
                self.assertTrue(torch.equal(fine, detail))

    @patch.dict(sys.modules, {"torchvision.models.optical_flow": Mock()})
    @patch.object(
        skin.cv2, "imread", side_effect=AssertionError("unexpected file read")
    )
    def test_invalid_levels(self, _read):
        for levels in ([], [50, 50], [-1], [101]):
            with (
                self.subTest(levels=levels),
                self.assertRaisesRegex(ValueError, "percentages"),
            ):
                skin.export(None, None, None, levels)


if __name__ == "__main__":
    unittest.main()
