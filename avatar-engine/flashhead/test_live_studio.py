import unittest
from io import BytesIO
from itertools import pairwise
from queue import Queue

import live_studio as studio


class LiveStudioTest(unittest.TestCase):
    def test_short_blocks_deliver_all_source_samples_in_order(self):
        for block, length, overlap in [(25, 20, 5), (33, 24, 9), (49, 40, 9)]:
            with self.subTest(block=block):
                self.assertEqual(studio.profile(block), (length, overlap))
                buf = bytes(range(256)) * 2500
                q = Queue()
                studio.capture(BytesIO(buf), q, 0, length)
                self.assertEqual(q.qsize(), 480 // length + 1)
                self.assertEqual(b"".join(row[1] for row in iter(q.get, None)), buf)

    def test_2x_crop_discards_only_studio_padding(self):
        import torch

        def fake_sr(x):
            return x.repeat_interleave(4, -2).repeat_interleave(4, -1)

        frames = torch.zeros(5, 2, 384, 3)
        frames[:, :, :12] = 100
        frames[:, :, -12:] = 150
        frames[:, :, 12] = 255
        output = studio.upscale(frames, fake_sr)
        self.assertEqual(output.shape, (5, 4, 720, 3))
        self.assertTrue((output[:, :, :2] == 255).all())
        self.assertFalse(output[:, :, 2:].any())

    def test_boundaries_round_cumulative_samples_at_24_fps(self):
        self.assertEqual((studio.SECONDS, studio.FPS, studio.TOTAL), (20, 24, 480))
        limits = studio.boundaries()
        self.assertEqual(limits[0], 0)
        self.assertEqual(limits[-1], 320_000)
        self.assertEqual(
            [b - a for a, b in pairwise(limits)], [26_667, 26_666, 26_667] * 4
        )

    def test_capture_rejects_short_and_long_pcm_and_signals_end(self):
        for delta, error, blocks in ((-1, "Short", 11), (1, "Long", 12)):
            with self.subTest(delta=delta):
                queue = Queue()
                pipe = BytesIO(bytes(20 * 16_000 * 2 + delta))
                with self.assertRaisesRegex(ValueError, f"^{error} PCM stream$"):
                    studio.capture(pipe, queue, 0)
                for _ in range(blocks):
                    self.assertIsNotNone(queue.get_nowait())
                self.assertIsNone(queue.get_nowait())
                self.assertTrue(queue.empty())

    def test_summary_without_stalls(self):
        report = studio.summary([(i + 1) / 24 for i in range(480)])
        self.assertEqual(report["stalls_s"], [])
        self.assertEqual(report["delivered_fps"], 24)
        self.assertEqual(report["audio_backlog_s"], 0)
        self.assertAlmostEqual(report["playback_end_s"], 20 + 1 / 24)

    def test_summary_counts_only_excess_pause_time(self):
        times = [1 + i / 24 for i in range(480)]
        times[120:] = [t + 0.5 for t in times[120:]]
        times[360:] = [t + 0.25 for t in times[360:]]
        report = studio.summary(times)
        first, second = report["stalls_s"]
        self.assertAlmostEqual(first, 0.5)
        self.assertAlmostEqual(second, 0.25)
        self.assertAlmostEqual(report["playback_end_s"], 21.75)

    def test_summary_rejects_incomplete_packets(self):
        with self.assertRaisesRegex(
            ValueError, "^Missing or unordered encoded video packets$"
        ):
            studio.summary([(i + 1) / 24 for i in range(479)])


if __name__ == "__main__":
    unittest.main()
