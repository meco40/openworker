"""Camera-free speech controls, timing and calibration without personal assets."""

import io
import os
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch

from landmark_fit import marker_binding
from live_shell import Graph
from speech_motion import (
    MANDIBLE,
    MAX_PACKET,
    SHAPES,
    STEP,
    TONGUE,
    VISEMES,
    VOICE_ROWS,
    WINDOW,
    Articulator,
    AudioModel,
    Microphone,
    audio_cue,
    audio_frames,
    conversation,
    encoder,
    labels,
    marked_frames,
    packet,
    split_contact,
    tongue_weights,
)
from voice_gnm import (
    Speaker,
    articulate,
    blink,
    frontal_coverage,
    gesture,
    profile_cue,
    read_turn,
    voice_basis,
)


def speech(marks, n=5500):
    data = np.asarray(marks, dtype="<u4")
    return (
        data.size.to_bytes(4, "little")
        + data.tobytes()
        + np.arange(n, dtype="<i2").tobytes()
    )


class SpeechTest(unittest.TestCase):
    def test_missing_local_phoneme_model_fails_before_loading_transformers(self):
        with self.assertRaisesRegex(FileNotFoundError, "Wav2Vec2"):
            encoder(Path(__file__))

    def test_face_setup_preserves_the_turn_renderer(self):
        speaker = Speaker.__new__(Speaker)
        speaker.pixels = torch.zeros(2, 2, 2)
        turn = speaker.surface
        with (
            patch("actor_gnm.Face"),
            patch("actor_gnm.FaceMotion"),
            patch("actor_gnm.expression_data"),
            patch("actor_gnm.actor_shader"),
            patch("actor_gnm.load_weights"),
            patch("pathlib.Path.is_file", return_value=False),
        ):
            speaker.load_face(Path("unused"))
        self.assertEqual(speaker.surface, turn)
        self.assertIsNone(speaker.lip_surface)

    def test_tongue_cues_keep_the_same_external_contact_and_pcm(self):
        phones = (19, 13, 14, 20)
        marks = [(j * 6000, 6000, k) for j, k in enumerate(phones)]
        raw = speech(marks, 24000)
        frames = list(marked_frames(raw))
        cues = np.stack([c for c, _ in frames])
        self.assertEqual([VISEMES[c.argmax()] for c in cues[2::6]], list("drlk"))
        np.testing.assert_allclose(cues.sum(1), 1, atol=1e-6)
        reference = marked_frames(speech([(0, 24000, 19)], 24000))
        np.testing.assert_allclose(
            cues[:, VOICE_ROWS == 9].sum(1), [c[9] for c, _ in reference], atol=1e-6
        )
        self.assertEqual(b"".join(pcm for _, pcm in frames), packet(raw)[1])

    def test_audio_tongue_split_preserves_lips_gate_and_seal(self):
        lips = torch.zeros(9, 11)
        lips[:, [1, 9]] = torch.tensor([0.25, 0.75])
        contact = torch.tensor([[0.1, 0.2, 0.6, 0.1]]).expand(9, -1)
        mixed = split_contact(lips, contact)
        torch.testing.assert_close(mixed[:, [9, 11, 12, 13]], contact * 0.75)
        torch.testing.assert_close(mixed.sum(1), torch.ones(9))
        np.testing.assert_array_equal(audio_cue(mixed.numpy(), np.zeros(9)), SHAPES[0])
        for weight in (0.0, 0.25, 1.0):
            closed = lips * (1 - weight)
            closed[:, 10] = weight
            cue = audio_cue(split_contact(closed, contact).numpy(), np.ones(9))
            base = audio_cue(closed.numpy(), np.ones(9))
            np.testing.assert_allclose(
                np.bincount(VOICE_ROWS, weights=cue),
                np.bincount(VOICE_ROWS, weights=base),
                atol=1e-6,
            )

    def test_articulation_only_moves_tongue_and_lower_arch(self):
        code = {"mean": np.zeros(1, "f"), "basis": np.ones(1, "f")}
        calibration = {
            "binding": torch.from_numpy(marker_binding(code)),
            "modes": torch.eye(3)[:, None, :].repeat(1, 933, 1) * 0.003,
            "jaw": torch.zeros((2373, 3)),
        }
        calibration["jaw"][:1440, 1] = 0.001
        shape = np.zeros((len(SHAPES), 17821, 3), "f")
        tri = np.r_[
            np.arange(TONGUE.start, TONGUE.stop),
            MANDIBLE.start : MANDIBLE.start + 3,
            0:3,
        ].reshape(-1, 3)
        regions = np.r_[np.full(311, 5), 4, 3]
        articulate(shape, calibration, code, tri, regions)
        self.assertFalse(shape[[-2, -1]].any())
        self.assertFalse(
            shape[:, : MANDIBLE.start].any() or shape[:, TONGUE.stop :].any()
        )
        self.assertGreater(shape[12, TONGUE.start, 2], shape[9, TONGUE.start, 2])
        self.assertLess(shape[13, TONGUE.start, 0], 0)
        np.testing.assert_allclose(shape[12, MANDIBLE, 1], 0.0047)
        code["mean"] += 1
        with self.assertRaisesRegex(ValueError, "Mismatched"):
            articulate(shape, calibration, code, tri, regions)

    @unittest.skipUnless(torch.cuda.is_available(), "CUDA graph test")
    @torch.inference_mode()
    def test_tongue_classifier_captures_and_replays_changed_input(self):
        model = AudioModel.__new__(AudioModel)
        model.net = None
        model.articulation = Articulator().eval().cuda()
        model.weights = {
            "mean": torch.zeros(1536, device="cuda"),
            "std": torch.ones(1536, device="cuda"),
            "1.weight": torch.eye(96, 1536, device="cuda"),
            "1.bias": torch.zeros(96, device="cuda"),
            "4.weight": torch.eye(11, 96, device="cuda"),
            "4.bias": torch.zeros(11, device="cuda"),
        }
        with patch("speech_motion.features", lambda _, x: x):
            graph = Graph(model._probabilities)
            x = torch.zeros(9, 1536, device="cuda")
            first = graph(x).clone()
            x[:, 9] = 4
            second = graph(x)
            torch.testing.assert_close(second, model._probabilities(x))
            self.assertEqual(second.shape, (9, len(VISEMES)))
            self.assertFalse(torch.equal(first, second))

    def test_invalid_tongue_file_never_silently_disables_articulation(self):
        with (
            patch("pathlib.Path.is_file", return_value=True),
            patch("speech_motion.load_weights", return_value={}),
            self.assertRaisesRegex(ValueError, "Invalid GNM tongue"),
        ):
            tongue_weights(Path("model"))

    def test_prefetch_shares_colour_storage_and_rejects_nonfinite_turns(self):
        state = {
            "rgb": torch.tensor([0, 255], dtype=torch.uint8),
            "light": torch.tensor([-127, 125], dtype=torch.int8),
            "xyz": torch.ones(3),
        }
        with patch("live_gnm.load_file", side_effect=lambda path: state.copy()):
            loaded = read_turn(Path("model"))
            for name in ("rgb", "light"):
                torch.testing.assert_close(loaded[name], state[name])
                self.assertEqual(loaded[name].data_ptr(), state[name].data_ptr())
            state["xyz"][0] = torch.nan
            with self.assertRaisesRegex(ValueError, "Nonfinite turn"):
                read_turn(Path("model"))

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

    def test_quiet_contact_during_a_word_and_noise_between_words(self):
        phones = SHAPES[[0, 0, 1, 1, 10, 10, 10, 1, 1], :11]
        power = np.full(9, 0.001**2, dtype="f")
        np.testing.assert_array_equal(audio_cue(phones, power), SHAPES[0])
        power[3] = 0.05**2
        cue = audio_cue(phones, power)
        self.assertAlmostEqual(float(cue.sum()), 1)
        self.assertGreater(cue[10], 0.99)
        power[4:] = 0
        self.assertEqual(audio_cue(phones, power)[10], 0)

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
            "shape": torch.zeros(13, 53463),
            "offset": torch.zeros(13, 956),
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
        self.assertGreater(profile_cue(SHAPES[10], 0.6)[10], 0.999)
        self.assertTrue(0.82 < profile_cue(SHAPES[1], 0.6)[1] < 0.93)
        for cue in SHAPES[:11]:
            angled = profile_cue(cue, 0.6)
            np.testing.assert_allclose(angled, profile_cue(cue, -0.6))
            self.assertAlmostEqual(float(angled.sum()), 1.0, places=5)

    def test_frontal_transitions_hide_resting_iris_and_closed_lips(self):
        cue = SHAPES[0].copy()
        self.assertEqual(frontal_coverage(cue), (0, 0))
        cue[-1] = 0.5
        self.assertEqual(frontal_coverage(cue), (1, 0))
        cue = 0.5 * (SHAPES[0] + SHAPES[1])
        self.assertEqual(frontal_coverage(cue), (0, 1))
        cue[0], cue[1], cue[-1] = 0.875, 0.125, 0.125
        self.assertEqual(frontal_coverage(cue), (0.5, 0.5))

    def test_breathing_and_blinks_continue_after_a_minute(self):
        center = np.float32([0.03, 0.15, 0.81])
        head, body = gesture(center, 70.0, 0.4)
        np.testing.assert_allclose(head[:, :3].T @ head[:, :3], np.eye(3), atol=1e-6)
        self.assertLess(np.linalg.norm(head @ np.r_[center, 1] - center), 0.004)
        self.assertLess(abs(body[1, 3]), 0.001)
        closures = [blink(i / 24) for i in range(1440, 1680)]
        self.assertGreater(max(closures), 0.9)
        self.assertEqual(min(closures), 0.0)
