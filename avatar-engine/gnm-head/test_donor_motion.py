import unittest

import numpy as np

from donor_motion import (
    card_fraction,
    head_angles,
    in_segments,
    mouth_features,
    quality_codes,
    rising_edges,
    split_labels,
    vad_segments,
)


def rotation(yaw, pitch, roll):
    """Rz @ Ry @ Rx, the convention head_angles inverts."""
    y, p, r = np.radians([yaw, pitch, roll])
    rx = np.array([[1, 0, 0], [0, np.cos(p), -np.sin(p)], [0, np.sin(p), np.cos(p)]])
    ry = np.array([[np.cos(y), 0, np.sin(y)], [0, 1, 0], [-np.sin(y), 0, np.cos(y)]])
    rz = np.array([[np.cos(r), -np.sin(r), 0], [np.sin(r), np.cos(r), 0], [0, 0, 1]])
    return rz @ ry @ rx


class DonorMotionTest(unittest.TestCase):
    def test_head_angles_recover_rotation_and_ignore_scale(self):
        m = np.eye(4)
        m[:3, :3] = 3.0 * rotation(20, -10, 5)
        self.assertTrue(np.allclose(head_angles(m), (20, -10, 5), atol=1e-6))

    def test_mouth_features_are_inter_ocular_normalised(self):
        lm = np.full((478, 3), 0.5, "f4")
        lm[33, :2], lm[263, :2] = (0.4, 0.5), (0.6, 0.5)  # IOD = 200 px on a 1000 px frame
        lm[13, :2], lm[14, :2] = (0.5, 0.5), (0.5, 0.52)  # aperture 20 px
        lm[61, :2], lm[291, :2] = (0.4, 0.6), (0.6, 0.6)  # width 200 px
        f = mouth_features(lm, 1000, 1000)
        self.assertAlmostEqual(float(f[0]), 0.1, places=4)
        self.assertAlmostEqual(float(f[1]), 1.0, places=4)

    def test_vad_bridges_short_pauses_and_splits_long_ones(self):
        db = np.full(1000, -60.0)
        db[100:200] = db[220:240] = db[600:700] = -20.0
        segs = vad_segments(db, 0.01, -40.0)
        self.assertEqual(len(segs), 2)
        self.assertAlmostEqual(segs[0][0], 1.0)
        self.assertAlmostEqual(segs[0][1], 2.4)
        self.assertAlmostEqual(segs[1][0], 6.0)
        self.assertAlmostEqual(segs[1][1], 7.0)
        self.assertTrue(in_segments(np.array([0.5, 1.5, 2.5]), segs).tolist() == [False, True, False])

    def test_split_leaves_five_second_gap_at_80_percent(self):
        times = np.arange(0, 100, 0.04)
        lab = split_labels(times, 100.0)
        self.assertLess(times[lab == 0].max(), 77.5)
        self.assertGreaterEqual(times[lab == 1].min(), 82.5)
        self.assertTrue(((times >= 77.5) & (times < 82.5) == (lab == 2)).all())

    def test_quality_codes_first_failing_rule_wins(self):
        nan = np.nan
        codes = quality_codes(
            np.array([1, 1, 2, 0, 1, 1]),
            np.array([0, 40, 0, nan, 0, 0]),
            np.array([0.9, 0.9, 0.9, nan, 0.3, 0.9]),
            np.array([0, 0, 0, nan, 0, 0.5]),
        )
        self.assertEqual(codes.tolist(), [0, 3, 2, 1, 4, 5])

    def test_card_fraction_counts_only_flat_blocks_spilling_past_face(self):
        rng = np.random.default_rng(0)
        gray = rng.integers(90, 110, (360, 640)).astype(np.uint8)  # textured, never flat
        gray[120:280, 340:400] = 200  # flat skin inside the face box: not a card
        gray[120:280, 420:600] = 200  # flat card spilling past x1=500, overlaps the core at 420..460
        # Core is 340..460 x 140..260 (120 x 120); the card covers 40 x 120 of it.
        # Blur at the card's left edge costs about 2 px at half resolution, hence the tolerance.
        self.assertAlmostEqual(card_fraction(gray, (300, 100, 500, 300)), 1 / 3, delta=0.07)

    def test_rising_edges_count_crossings_only(self):
        self.assertEqual(rising_edges(np.array([0, 1, 1, 0, 1, np.nan]), 0.5), 2)


if __name__ == "__main__":
    unittest.main()
