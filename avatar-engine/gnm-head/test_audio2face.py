"""Audio2Face clock and geometry tests. No network, model files or GPU required."""

import hashlib
import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import torch

from audio2face import Audio2Face, emotion_curve, fit, jaw_travel, joy
from model_cache import A2F, verify
from speech_motion import STEP, pcm_frames


def clock_driver():
    # A clock signal in every marker makes wrong crop/stride/reset visible.
    driver = Audio2Face.__new__(Audio2Face)
    driver.jaw = np.float32([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 1]])
    driver.indices = torch.arange(85)
    driver.io = None
    buf = driver.buffers = {
        "window": torch.zeros((1, 16000)),
        "input_latents": torch.zeros(1),
        "output_latents": torch.zeros(1),
        "emotion": torch.zeros((1, 30, 10)),
        "prediction": torch.zeros((1, 60, 85)),
        "noise": torch.zeros(1),
    }

    def run(_):
        k = buf["input_latents"].item()
        buf["prediction"][0, :, :66] = (torch.arange(60) + k * 30)[:, None]
        buf["output_latents"][0] = k + 1

    driver.net = SimpleNamespace(run_with_iobinding=run)
    return driver


class Audio2FaceTest(unittest.TestCase):
    def test_staged_network_is_verified_before_inference(self):
        asset = (3, hashlib.sha256(b"net").hexdigest())
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.dict("model_cache.ASSETS", {A2F: asset}),
        ):
            source, local = Path(tmp) / "network", Path(tmp) / "staged"
            source.write_bytes(b"net")
            verify(source, A2F, copy_to=local)
            self.assertEqual(local.read_bytes(), b"net")
            source.write_bytes(b"bad")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                verify(source, A2F, copy_to=local)

    def test_one_clock_across_window_and_gnm_block_boundaries(self):
        driver = clock_driver()
        for samples in (1, 12000, 24000, 310001):
            audio = bytes(2 * samples)
            for marked in (True, False):
                source = pcm_frames(io.BytesIO(audio))
                obs = np.stack(
                    list(driver.stream((pcm for _, pcm in source), marked=marked))
                )
                n = (samples + STEP - 1) // STEP
                self.assertEqual(obs.shape, (n, 15))
                centers = np.arange(n) * 2.5 + 0.75 + (-1.25 if marked else 3.75)
                expected = 60 + np.minimum(
                    centers, np.maximum(np.arange(n) // 12 * 30, samples / 400 - 1)
                )
                np.testing.assert_allclose(obs[:, 4], expected, atol=1e-4)
        with self.assertRaisesRegex(ValueError, "Truncated"):
            list(pcm_frames(io.BytesIO(b"X")))

    def test_jaw_uses_a_rigid_fit_instead_of_one_noisy_incisor(self):
        jaw = clock_driver().jaw
        rot = np.float32([[1, 0, 0], [0, 0, -1], [0, 1, 0]])
        delta = jaw @ rot + [0.2, 0.5, -0.1] - jaw
        np.testing.assert_allclose(
            jaw_travel(jaw, delta[None])[0], delta[-1], atol=1e-6
        )
        delta[-1, 1] += 0.1
        self.assertLess(jaw_travel(jaw, delta[None])[0, 1], delta[-1, 1])

    def test_neutral_greeting_and_smile_have_distinct_envelopes(self):
        t = np.arange(0, 5, 0.1)
        self.assertTrue((joy(t, 0) == 0).all())
        self.assertTrue((joy(t, 2) > joy(t, 1)).all())
        self.assertGreater(joy(t, 1)[0], 0)
        self.assertTrue((np.diff(joy(t, 1)) <= 0).all())
        self.assertEqual(joy(t, 1)[-1], 0)
        with self.assertRaises(ValueError):
            joy(t, 3)

    def test_fit_does_not_invent_motion_from_constant_inputs(self):
        track = np.zeros((288, 15), dtype="f")
        signals = np.arange(288 * 12).reshape(288, 12)
        w = fit(track, signals)
        np.testing.assert_array_equal(w[:-1], 0)
        np.testing.assert_allclose(w[-1], signals[:, :7].mean(0))

    def test_emotion_curve_supports_named_claire_channels_and_clears_stale_ones(self):
        t = np.linspace(0, 2, 10)
        curve = emotion_curve(t, {"amazement": 0.4, "joy": 1.5, "sadness": -0.2})
        self.assertEqual(curve.shape, (10, 10))
        np.testing.assert_allclose(curve[:, 0], 0.4)
        np.testing.assert_allclose(curve[:, 6], 1.0)
        np.testing.assert_allclose(curve[:, 9], 0.0)
        self.assertEqual(float(curve[:, 1].max()), 0.0)
        with self.assertRaisesRegex(ValueError, "Unknown emotion"):
            emotion_curve(t, {"happy": 0.5})
        with self.assertRaisesRegex(ValueError, "Nonfinite"):
            emotion_curve(t, {"joy": float("nan")})

    def test_rich_emotion_presets_and_live_step_pcm(self):
        t = np.linspace(0, 1.5, 10)
        amazed = emotion_curve(t, 3)
        empathetic = emotion_curve(t, 4)
        playful = emotion_curve(t, 5)
        thoughtful = emotion_curve(t, 6)
        self.assertGreater(float(amazed[-1, 0]), 0.4)  # amazement
        self.assertGreater(float(empathetic[-1, 9]), 0.3)  # sadness
        self.assertGreater(float(playful[-1, 2]), 0.3)  # cheekiness
        self.assertGreater(float(thoughtful[-1, 0]), 0.15)  # amazement (subtle)
        self.assertLess(float(amazed[0, 0]), float(amazed[-1, 0]))  # smooth ease-in
        with self.assertRaises(ValueError):
            emotion_curve(t, 7)

        driver = clock_driver()
        out = [driver.step_pcm(np.zeros(1000, dtype="f"), expression=5) for _ in range(3)]
        self.assertEqual(len(out), 3)
        self.assertEqual(out[-1].shape, (15,))
