"""CPU checks for Studio speech timing, rig calibration and pose transitions."""

import io
import unittest
from types import SimpleNamespace

import numpy as np

from performance_gnm import COUNT, Performance, binding, closure, match
from speech_motion import SHAPES, STEP
from studio_preview import Preview, transition


class PerformanceTest(unittest.TestCase):
    def test_idle_loops_meet_at_one_pose_after_temporal_smoothing(self):
        motion = Performance.__new__(Performance)
        motion.basis = np.eye(COUNT, dtype="f")
        motion.axes = [(np.ones((COUNT, 6), "f"), np.zeros(6, "f"))] * 2
        motion.pivots = (np.zeros(3, "f"),) * 2
        motion.signals = np.arange(COUNT * 12).reshape(COUNT, 12) / COUNT
        motion.lip_gap = np.zeros(len(SHAPES[0]))
        motion.proto = np.zeros((14, 12))
        motion.gain = np.eye(12, COUNT)
        motion.geometry = lambda w: w
        start = next(motion.idle())
        for state in range(3):
            seq = list(motion.idle(state))
            self.assertEqual(len(seq), 96)
            self.assertFalse(np.array_equal(seq[48][0], start[0]))
            for pose in (seq[0], seq[-1]):
                for actual, expected in zip(pose, start, strict=True):
                    np.testing.assert_array_equal(actual, expected)

    def test_short_silence_keeps_partial_pcm_without_padding_the_output(self):
        motion = Performance.__new__(Performance)
        motion.rhythm = np.zeros((COUNT, 3), "f")
        motion.lids = np.zeros(COUNT, "f")
        motion.lids[11] = 18
        motion.lids[30:33] = 18
        motion.solve = lambda z, cues, marked: z
        pcm = [bytes(2 * STEP), bytes(42)]
        source = [(SHAPES[0], chunk) for chunk in pcm]
        self.assertEqual(list(motion.plan(source, False)), [(11, pcm[0]), (12, pcm[1])])

    def test_voiced_gap_is_not_a_pause_and_cannot_override_a_lip_contact(self):
        loud = np.full(STEP, 8000, dtype="<i2").tobytes()
        pcm = bytes(len(loud)) + loud + loud[:30]
        contact = closure(SHAPES[[0, 0, 10]], pcm)
        self.assertEqual(contact[0], 1)
        self.assertLess(contact[1], 0.2)
        self.assertEqual(contact[2], 1)

    def test_preview_cannot_use_an_unverified_speech_network(self):
        def fail(_):
            yield 0
            raise ValueError("invalid SHA-256")

        preview = Preview.__new__(Preview)
        driver = SimpleNamespace(stream=fail)
        preview.rig = SimpleNamespace(performance=SimpleNamespace(driver=driver))
        with self.assertRaisesRegex(ValueError, "invalid SHA-256"):
            preview.serve(
                io.BytesIO((8).to_bytes(4, "little") + bytes(8)), io.BytesIO()
            )

    def test_driver_preserves_audio_and_emotion_across_studio_blocks(self):
        motion = Performance.__new__(Performance)
        motion.rhythm = np.zeros((COUNT, 3), "f")
        motion.lids = np.full(COUNT, 18, "f")
        audio = [i.to_bytes(2, "little") * STEP for i in range(310)] + [b"\x36\x01"]
        calls = []
        joins = []

        def stream(source, *, marked, expression):
            calls.append((marked, expression))
            return (int.from_bytes(chunk[:2], "little") for chunk in source)

        def solve(z, cues, marked, *, motion, contact, join):
            self.assertEqual(len(contact), len(z))
            if join:
                joins.append(motion[0])
            self.assertEqual(len(z), len(cues))
            self.assertTrue(marked)
            return motion

        motion.driver = SimpleNamespace(stream=stream)
        motion.solve = solve
        source = ((SHAPES[0], pcm) for pcm in audio)
        self.assertEqual(list(motion.plan(source, True, 2)), list(enumerate(audio)))
        self.assertEqual(calls, [(True, 2)])
        self.assertEqual(joins, [0, 310])

    def test_full_speech_block_advances_without_wrapping_or_cutting_a_blink(self):
        bank = np.linspace(0, 1, COUNT * 3, dtype="f").reshape(COUNT, 3)
        lids = np.full(COUNT, 18, "f")
        lids[275:] = 0
        target = np.linspace(0, 1, 310 * 3, dtype="f").reshape(310, 3)
        path = match(bank, lids, target)
        self.assertEqual(path.shape, (310,))
        self.assertGreaterEqual(path[0], 5)
        self.assertTrue((np.diff(path) > 0).all())
        self.assertLess(path[-1] + 2, 275)

    def test_no_open_eyes_rejects_motion(self):
        bank = np.zeros((COUNT, 3), "f")
        with self.assertRaisesRegex(ValueError, "No complete motion path"):
            match(bank, np.zeros(COUNT), bank[:20])

    def test_binding_tracks_each_calibration_input_and_requires_jaw(self):
        rig = SimpleNamespace(
            codes={"mean": np.zeros(1, "f"), "basis": np.ones(1, "f")},
            reference=np.zeros((1, 3), "f"),
            matrix=np.eye(3, dtype="f"),
            alignment=SimpleNamespace(indices=np.arange(3)),
            jaw=np.zeros((1, 3), "f"),
        )
        key = binding(rig)
        self.assertEqual((key.shape, key.dtype), ((32,), np.uint8))
        for data in (
            *rig.codes.values(),
            rig.reference,
            rig.matrix,
            rig.alignment.indices,
            rig.jaw,
        ):
            data.flat[0] += 1
            self.assertFalse(np.array_equal(binding(rig), key))
            data.flat[0] -= 1
        np.testing.assert_array_equal(binding(rig), key)
        rig.jaw = None
        with self.assertRaisesRegex(ValueError, "jaw calibration"):
            binding(rig)

    def test_transition_eases_face_and_opposite_rigid_rotations_together(self):
        def pose(t):
            angle = t * np.pi / 2
            c, s = np.cos(angle), np.sin(angle)
            return np.array([[c, -s, 0, t], [s, c, 0, 0], [0, 0, 1, 0]], "f")

        face = np.ones((1, 3), "f")
        start = (face * 0, pose(0), pose(0))
        end = (face, pose(1), pose(-1))
        for (points, head, body), t in zip(
            transition(start, end, 3), (5 / 32, 0.5, 27 / 32), strict=True
        ):
            np.testing.assert_allclose(points, face * t)
            np.testing.assert_allclose(head, pose(t), atol=1e-6)
            np.testing.assert_allclose(body, pose(-t), atol=1e-6)
