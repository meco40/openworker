from copy import deepcopy
from pathlib import Path
from struct import pack
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import numpy as np
import torch
from safetensors.torch import save_file

from audio_check import paired_scores, recording, rig_error, speech_scores
from fit_oral import surface_loss
from fit_tongue import capture_windows, cue_loss, live_cues, training_files
from improve import changed, check_recordings
from improve_gate import FRAMES, compare
from learning_pack import _sha
from speech_motion import (
    CENTER,
    HISTORY,
    HOP,
    KERNEL,
    SHAPES,
    STEP,
    TONGUE,
    WINDOW,
    articulation_mix,
    audio_cue,
)
from voice_gnm import LIP_GAP


def series(n, *keys):
    return {key: {"n": n, "mean": 0.1, "p95": 0.15} for key in keys}


def sample(role, missing=()):
    n = FRAMES[role]
    valid = set(range(n)) - set(missing)
    motion = series(len(valid), "face_px", "inner_lip_px", "aperture_px")
    if role != "idle_expr":
        motion.update(
            series(
                sum(i - 1 in valid for i in valid),
                "face_velocity_px_per_frame",
                "lip_velocity_px_per_frame",
            )
        )
    data = {
        "role": role,
        "baseline": False,
        "frames": n,
        "missing_indices": list(missing),
        "missing_pairs": len(missing),
        "motion": motion,
    }
    if role == "turns":
        motion.update(series(n - 1, "hair_temporal_mae"))
        data["known_pose_lpips"] = {
            name: series(
                count, "crown", "sides", "ends", "hair_windows", "shoulders", "mouth"
            )
            for name, count in (("calibration", 147), ("interpolation", 70))
        }
    else:
        data["tracked_pose_lpips"] = {
            role: {
                **series(n, "mouth_before_compositing", "hair_windows", "shoulders"),
                **series(len(valid), "mouth"),
            }
        }
        data["mouth_surface"] = series(
            n,
            *(
                f"{group}_{metric}"
                for group in ("lip", "skin")
                for metric in ("brightness_error", "brightness_delta", "contrast_error")
            ),
        )
    return data


class ImprovementTest(TestCase):
    def test_paired_scores_compare_the_same_held_out_frames(self):
        ref = np.array([3, 2, np.nan, 12, 14, 14, 8])
        old = np.array([0, 5, 6, 1, np.nan, 11, 5])
        new = np.array([0, 2, 6, 12, 7, np.nan, 8])
        score = paired_scores(ref, old, new, np.arange(1, 7))
        self.assertEqual(score["missing_indices"], [2, 4, 5])
        self.assertEqual(score["studio"]["missed_closures"], 1)
        self.assertEqual(score["studio"]["false_closures"], 1)
        self.assertEqual(score["audio2face"]["frames"], 3)
        self.assertEqual(score["audio2face"]["gap_px"], 0)
        self.assertAlmostEqual(score["audio2face"]["correlation"], 1)
        with self.assertRaisesRegex(ValueError, "Insufficient reference"):
            paired_scores(ref, old, new, np.array([1, 2]))

    def test_acoustic_refit_rejects_another_person_or_replaced_clip(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            identity = torch.arange(32, dtype=torch.uint8)
            save_file({"identity": identity}, root / "turn.safetensors")
            for role in ("speech", "holdout"):
                folder = root / role
                folder.mkdir()
                video = root / f"{role}.mp4"
                video.write_bytes(role.encode())
                save_file(
                    {"v": identity},
                    folder / "tracks_gnm.safetensors",
                    metadata={
                        "source": _sha(video),
                        "identity": bytes(identity.tolist()).hex(),
                    },
                )
            args = root, root, root / "speech", root / "holdout"
            check_recordings(*args)
            (root / "speech.mp4").write_bytes(b"replacement")
            with self.assertRaisesRegex(ValueError, "speech: wrong"):
                check_recordings(*args)
            (root / "speech.mp4").write_bytes(b"speech")
            save_file({"identity": identity.flip(0)}, root / "turn.safetensors")
            with self.assertRaisesRegex(ValueError, "GNM identity"):
                check_recordings(*args)

    def test_audio_lookahead_stays_inside_calibration(self):
        x = np.arange(288 * STEP, dtype="<i2")
        observed = np.arange(288, dtype="f")
        signal, power, target = capture_windows(x.tobytes(), observed)
        self.assertEqual(signal.shape, (285, WINDOW * 2 // 3))
        np.testing.assert_array_equal(target, observed[:285])
        self.assertLess((len(target) - 1) * STEP + WINDOW - HISTORY, len(x))
        pad = np.pad(x.astype("f") / 32768, (HISTORY, 0))
        for i in [0, 62, len(target) - 1]:
            t = i * STEP + CENTER
            energy = pad[t - 5 * HOP - 240 : t + 3 * HOP + 240].reshape(9, HOP)
            np.testing.assert_array_equal(power[i], np.mean(energy**2, axis=1))
        with self.assertRaises(ValueError):
            capture_windows(x[:-1].tobytes(), observed)
        with self.assertRaises(ValueError):
            recording(None, Path("holdout.mp4"), training=True)

    def test_cue_training_matches_live_silence_closure_and_contacts(self):
        rng = torch.Generator().manual_seed(7)
        x = torch.randn(4, 9, 14, generator=rng)
        lips = torch.randn(4, 9, 11, generator=rng).softmax(-1)
        x[1, :, 10] = 15
        x[2, :, 11] = 7
        x.requires_grad_()
        power = torch.full((4, 9), 0.001)
        power[0] = 0
        power[3, ::2] = 1e-8
        cues = live_cues(x, lips, power, torch.from_numpy(KERNEL))
        for i in range(len(x)):
            p = articulation_mix(lips[i], x[i].detach())
            expected = audio_cue(p.numpy(), power[i].numpy())[:14]
            np.testing.assert_allclose(cues[i].detach().numpy(), expected, atol=1e-6)
        self.assertEqual(cues[0, 0], 1)
        self.assertEqual(cues[1, 10], 1)
        reference = torch.from_numpy(SHAPES[[0, 10, 12, 9], :14])
        gap = torch.from_numpy(LIP_GAP[:14])
        self.assertEqual(cue_loss(reference, reference, gap), 0)
        cue_loss(cues, reference, gap).backward()
        self.assertTrue(x.grad.isfinite().all())
        self.assertGreater(x.grad[2].abs().sum(), 0)

    def _touch_extra(self, root, count):
        (root / "extra").mkdir()
        for i in range(count):
            for suffix in ("ref", "bin"):
                (root / "extra" / f"{i:02d}.{suffix}").touch()

    def test_tongue_refit_rejects_relabelled_check_audio(self):
        with TemporaryDirectory() as tmp:
            source, blind = Path(tmp), Path("blind")
            self._touch_extra(source, 32)
            self.assertEqual(len(training_files(source)), 76)

            def speech(path):
                held = path.parent == blind or (
                    path.parent == source and int(path.stem) >= 38
                )
                return pack("<4Ih", 3, 0, 1, int(held), int(held))

            with patch.object(Path, "read_bytes", speech):
                self.assertEqual(len(training_files(source, blind)), 140)
            with (
                patch.object(
                    Path,
                    "read_bytes",
                    lambda p: pack("<4Ih", 3, 0, 1, int(p.parent == blind), 123),
                ),
                self.assertRaisesRegex(ValueError, "training data"),
            ):
                training_files(source, blind)

    def test_extra_pairs_are_counted_from_the_folder(self):
        with TemporaryDirectory() as tmp:
            source, blind = Path(tmp), Path("blind")
            self._touch_extra(source, 40)

            def speech(path):
                held = path.parent == blind or (
                    path.parent == source and int(path.stem) >= 38
                )
                return pack("<4Ih", 3, 0, 1, int(held), int(held))

            with patch.object(Path, "read_bytes", speech):
                self.assertEqual(len(training_files(source, blind)), 156)
                (source / "extra" / "05.ref").unlink()
                with self.assertRaisesRegex(ValueError, "without gaps"):
                    training_files(source, blind)

    def test_surface_update_preserves_light_and_local_contrast(self):
        x = torch.zeros(1, 3, 48, 80)
        x[:, :, ::2] = 0.6
        x[:, :, 1::2] = 0.4
        guide = torch.zeros_like(x)
        guide[:, 2] = 1
        guide[:, 1, 10:38, 20:60] = 1
        self.assertEqual(surface_loss(x, x, x, guide), 0)
        for pred in (x - 0.01, torch.full_like(x, 0.5)):
            loss = surface_loss(pred.requires_grad_(), x, x, guide)
            self.assertGreater(loss.item(), 0)
            loss.backward()
            self.assertTrue(pred.grad.isfinite().all())
            self.assertGreater(pred.grad.abs().sum(), 0)

    def setUp(self):
        self.old = {
            "speech": sample("speech"),
            "idle_expr": sample("idle_expr"),
            "holdout": sample("holdout", (1, 2)),
        }
        self.new = deepcopy(self.old)
        self.new["speech"]["tracked_pose_lpips"]["speech"]["mouth_before_compositing"][
            "mean"
        ] = 0.09

    def test_win_requires_independent_evidence_and_no_regression(self):
        self.assertTrue(compare("oral", self.old, self.old))
        self.assertFalse(compare("oral", self.old, self.new))
        for group, key, field in (
            ("motion", "inner_lip_px", "mean"),
            ("motion", "lip_velocity_px_per_frame", "p95"),
            ("mouth_surface", "lip_brightness_delta", "mean"),
            ("mouth_surface", "skin_contrast_error", "mean"),
        ):
            new = deepcopy(self.new)
            new["holdout"][group][key][field] += 1
            self.assertTrue(compare("oral", self.old, new))
        self.new["holdout"]["tracked_pose_lpips"]["holdout"]["mouth"]["mean"] += 0.0001
        self.assertTrue(compare("oral", self.old, self.new))

    def test_per_round_tolerances_do_not_accumulate(self):
        trial = deepcopy(self.new)
        trial["speech"]["tracked_pose_lpips"]["speech"]["mouth_before_compositing"][
            "mean"
        ] = 0.08
        self.new["holdout"]["motion"]["aperture_px"]["mean"] += 0.015
        trial["holdout"]["motion"]["aperture_px"]["mean"] += 0.03
        self.assertFalse(compare("oral", self.old, self.new))
        self.assertFalse(compare("oral", self.new, trial))
        blocked = compare("oral", self.new, trial, self.old)
        self.assertEqual(len(blocked), 1)
        self.assertIn("initial.holdout.aperture_px", blocked[0])

    def test_missing_and_nonfinite_results_fail_closed(self):
        self.new["holdout"] = sample("holdout", (3, 4))
        self.assertTrue(compare("oral", self.old, self.new))
        for field, value in (("mean", float("nan")), ("p95", float("inf")), ("n", 211)):
            new = deepcopy(self.new)
            new["speech"]["motion"]["face_px"][field] = value
            with self.assertRaises(ValueError):
                compare("oral", self.old, new)
        del self.new["holdout"]
        with self.assertRaises(KeyError):
            compare("oral", self.old, self.new)

    def test_hair_must_improve_intermediate_views(self):
        a = {"turns": sample("turns")}
        b = deepcopy(a)
        scores = b["turns"]["known_pose_lpips"]
        scores["calibration"]["hair_windows"]["mean"] = 0.06
        self.assertTrue(compare("turn_hair", a, b))
        scores["interpolation"]["hair_windows"]["mean"] = 0.09
        self.assertFalse(compare("turn_hair", a, b))
        b["turns"]["motion"]["hair_temporal_mae"]["p95"] += 0.1
        self.assertTrue(compare("turn_hair", a, b))
        b["turns"]["motion"]["hair_temporal_mae"]["p95"] -= 0.1
        scores["interpolation"]["shoulders"]["mean"] += 0.01
        self.assertTrue(compare("turn_hair", a, b))

    def test_two_voices_and_human_controls(self):
        expected = SHAPES[[9, 11, 12, 13, 10]]
        shape = torch.zeros(len(SHAPES), 17821, 3).numpy()
        shape[11, TONGUE, 2] = 0.001
        self.assertAlmostEqual(rig_error(SHAPES[[11]], shape[:, TONGUE]), 1, places=5)
        row = speech_scores(SHAPES[[11, 11, 12, 13, 1]], expected, shape)
        self.assertAlmostEqual(row["tongue_mm"], 0.2, places=5)
        self.assertEqual(row["missed_closures"], 1)
        self.assertEqual(row["contact_error"], 0.25)
        a = {name: dict(row, utterances=22) for name in ("Sarah", "Hedda")}
        for name in ("speech", "holdout"):
            a[name] = {"frames": FRAMES[name], "gap_px": 2, "gap_p95_px": 4}
        b = deepcopy(a)
        b["Sarah"].update(speech_scores(expected, expected, shape))
        self.assertFalse(compare("tongue", a, b))
        b["Hedda"]["tongue_mm"] += 0.01
        self.assertTrue(compare("tongue", a, b))
        b["Hedda"]["tongue_mm"] = row["tongue_mm"]
        b["holdout"]["gap_px"] += 0.01
        self.assertTrue(compare("tongue", a, b))

    def test_only_the_requested_tensors_may_change(self):
        a = {"surface.0.weight": torch.ones(2), "0.weight": torch.ones(2)}
        self.assertFalse(changed("oral", a, a))
        b = deepcopy(a)
        b["surface.0.weight"][0] += 1
        self.assertTrue(changed("oral", a, b))
        b["0.weight"][0] += 1
        with self.assertRaises(ValueError):
            changed("oral", a, b)
        with self.assertRaises(ValueError):
            changed("tongue", a, {})
