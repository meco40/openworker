"""Camera-free speech controls, timing and calibration without personal assets."""

import io
import os
import unittest
from unittest.mock import patch

import numpy as np
import torch

from landmark_fit import marker_binding
from speech_motion import (
    MAX_PACKET,
    SHAPES,
    STEP,
    WINDOW,
    Microphone,
    audio_frames,
    conversation,
    labels,
    marked_frames,
    packet,
)
from voice_gnm import blink, gesture, profile_cue, voice_basis


def speech(marks, n=5500):
    data = np.asarray(marks, dtype="<u4")
    return (
        data.size.to_bytes(4, "little")
        + data.tobytes()
        + np.arange(n, dtype="<i2").tobytes()
    )


class SpeechTest(unittest.TestCase):
    def test_sapi_intervals_are_not_always_in_arrival_order(self):
        data = speech(
            [(0, 1100, 2), (2200, 1100, 21), (1100, 1100, 18), (3300, 2200, 9)]
        )
        m, pcm = packet(data)
        y = labels(m, np.array([450, 1200, 2250, 3750, 4700]))
        np.testing.assert_array_equal(y, [1, 8, 10, 1, 5])
        frames = list(marked_frames(data))
        self.assertEqual(len(frames), 6)
        self.assertEqual(b"".join(x[1] for x in frames), pcm)
        np.testing.assert_allclose(
            np.stack([x[0] for x in frames]).sum(1), 1.0, atol=1e-5
        )

    def test_intervocalic_closure_and_rest(self):
        marks = [(0, 2000, 2), (2000, 2000, 21), (4000, 2100, 2), (6100, 4900, 0)]
        c = np.stack([q for q, _ in marked_frames(speech(marks, 11000))])
        self.assertGreater(c[0, 1], 0.8)
        self.assertGreater(c[2, 10], 0.97)
        self.assertGreater(c[4, 1], 0.7)
        self.assertGreater(c[-1, 0], 0.99)
        self.assertFalse(c[:, 11:].any())

    def test_malformed_packets(self):
        good = speech([(0, 100, 2)])
        for data in (
            b"",
            good[:-1],
            bytes(8),
            b"\x01" + good[1:],
            good[:16],
            speech([(0, 100, 22)]),
            speech([(5500, 100, 2)]),
            speech([(0xFFFFFFFF, 4, 0)]),
        ):
            with self.assertRaises(ValueError):
                packet(data)
        for data in (
            b"\x01",
            (MAX_PACKET + 1).to_bytes(4, "little"),
            len(good).to_bytes(4, "little") + good[:-1],
        ):
            read, write = os.pipe()
            with os.fdopen(write, "wb") as stream:
                stream.write(data)
            with os.fdopen(read, "rb") as stream, self.assertRaises(ValueError):
                next(conversation(stream))

    def test_partial_dialog_packet_keeps_the_avatar_moving(self):
        data = speech([(0, 1000, 2)], 1000)
        read, write = os.pipe()
        with (
            os.fdopen(read, "rb") as stream,
            os.fdopen(write, "wb", buffering=0) as sender,
        ):
            frames = conversation(stream)
            sender.write(len(data).to_bytes(4, "little") + data[:10])
            self.assertEqual(next(frames)[1], bytes(2 * STEP))
            sender.write(data[10:])
            self.assertEqual(next(frames)[1], data[16:])

    def test_live_text_pads_each_utterance_to_a_frame(self):
        data = speech([(0, 1500, 2)], 1500)
        read, write = os.pipe()
        with os.fdopen(write, "wb") as stream:
            stream.write((len(data).to_bytes(4, "little") + data) * 2)
        with (
            os.fdopen(read, "rb", buffering=0) as stream,
            patch("speech_motion.time.sleep"),
        ):
            frames = list(conversation(stream))
        self.assertEqual(len(frames), 4)
        self.assertEqual(b"".join(x[1] for x in frames), (data[16:] + bytes(STEP)) * 2)

    def test_raw_stream_reassembles_short_reads_and_final_samples(self):
        class ShortRead(io.BytesIO):
            def read(self, n):
                return super().read(min(n, 237))

        def predict(data):
            self.assertEqual(len(data), 2 * WINDOW)
            return SHAPES[2]

        for length in (0, 1, 500, 999, 1000, 1001, 1440, 48000, 67253):
            raw = np.arange(length, dtype="<i2").tobytes()
            frames = list(audio_frames(ShortRead(raw), predict))
            self.assertEqual(len(frames), (length + 999) // 1000)
            self.assertEqual(b"".join(a for _, a in frames), raw)
            for cue, _ in frames:
                np.testing.assert_allclose(cue, SHAPES[2], atol=1e-6)
        with self.assertRaises(ValueError):
            list(audio_frames(ShortRead(b"abc"), predict))

    def test_microphone_drops_only_old_whole_samples_on_backlog(self):
        raw = np.arange(10000, dtype="<i2").tobytes()
        source = Microphone(io.BytesIO(raw))
        with source.ready:
            self.assertTrue(source.ready.wait_for(lambda: source.closed, timeout=2))
        tail = source.read(len(raw))
        self.assertEqual(len(tail), 4 * STEP)
        self.assertEqual(source.dropped, (len(raw) - len(tail)) // 2)
        self.assertEqual(tail, raw[-len(tail) :])
        self.assertEqual(source.read(2000), b"")
        self.assertEqual(source.start_live(), source.dropped)
        source.capture(io.BytesIO(raw[:10040]))
        self.assertEqual(source.read(len(raw)), raw[:10040])

    def test_voice_calibration_rejects_another_gnm_and_unbounded_deformation(self):
        code = {"mean": np.zeros(1, "f"), "basis": np.ones(2, "f")}
        data = {
            "binding": torch.from_numpy(marker_binding(code)),
            "shape": torch.zeros(len(SHAPES), 53463),
            "offset": torch.zeros(len(SHAPES), 956),
        }
        voice_basis(data, code)
        data["shape"][1, 0] = 0.12
        with self.assertRaises(ValueError):
            voice_basis(data, code)
        data["shape"].zero_()
        code["mean"] += 1
        with self.assertRaises(ValueError):
            voice_basis(data, code)

    def test_profile_jaw_correction_preserves_rest_and_contacts(self):
        for cue in SHAPES[:11]:
            np.testing.assert_array_equal(profile_cue(cue, 0), cue)
            np.testing.assert_allclose(profile_cue(cue, -1), profile_cue(cue, 1))
            self.assertAlmostEqual(float(profile_cue(cue, 1).sum()), 1.0, places=5)
        self.assertGreater(profile_cue(SHAPES[10], 1)[10], 0.999)
        self.assertAlmostEqual(profile_cue(SHAPES[1], 1)[1], 0.93, places=5)

    def test_breathing_and_blinks_continue_after_a_minute(self):
        center = np.float32([0.03, 0.15, 0.81])
        head, body = gesture(center, 70.0, 0.4)
        np.testing.assert_allclose(head[:, :3].T @ head[:, :3], np.eye(3), atol=1e-6)
        self.assertLess(np.linalg.norm(head @ np.r_[center, 1] - center), 0.004)
        self.assertLess(abs(body[1, 3]), 0.001)
        closures = [blink(i / 24) for i in range(1440, 1680)]
        self.assertGreater(max(closures), 0.9)
        self.assertEqual(min(closures), 0.0)
