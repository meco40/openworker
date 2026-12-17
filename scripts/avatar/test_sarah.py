"""Regression checks for the local voice worker, using synthetic signals only."""
import struct
import unittest

import numpy as np

from sarah import RATE, align


def tone(hz):
    return .2 * np.sin(2 * np.pi * hz * np.arange(RATE // 4) / RATE)


def guide(audio):
    # 250 ms tone, 100 ms pause, 250 ms tone.
    marks = [0, 6000, 2, 6000, 2400, 0, 8400, 6000, 21]
    return struct.pack("<10I", len(marks), *marks) + (audio * 32767).astype("<i2").tobytes()


class SarahTests(unittest.TestCase):
    def test_longer_internal_pause_and_trimming(self):
        source = np.r_[tone(270), np.zeros(2400), tone(750)]
        target = np.r_[np.zeros(12000), tone(270), np.zeros(9600), tone(750), np.zeros(12000)]
        result = align(guide(source), target)
        count, *marks = struct.unpack_from("<10I", result)
        samples = (len(result) - 40) // 2
        self.assertEqual(count, 9)
        self.assertEqual(marks[2::3], [2, 0, 21])
        self.assertEqual(sorted(marks[::3]), marks[::3])
        # 100 ms retained lead + 250 ms tone + 400 ms pause.
        self.assertAlmostEqual(marks[6] / RATE, .75, delta=.04)
        self.assertAlmostEqual(samples / RATE, 1.2, delta=.01)
        self.assertLessEqual(marks[6] + marks[7], samples)

    def test_rejects_silent_audio(self):
        with self.assertRaises(ValueError):
            align(guide(tone(320)), np.zeros(RATE))


if __name__ == "__main__":
    unittest.main()
