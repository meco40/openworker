"""Deterministic local tests; these generate fictional data and no media files."""
import argparse
import base64
import contextlib
import copy
import hashlib
import io
import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
import torch
from creator_comparison import export_comparison
from creator_neural_renderer import (
    Renderer,
    load_weights,
    render,
    state_digest,
    train,
    training_batches,
    write_weights,
)
from creator_renderer_data import (
    FRAME_FORMAT,
    LANDMARKS,
    POSE_FORMAT,
    appearance,
    poses,
    validate_holdout,
)


def rows(count):
    points = [[0.35, 0.39], [0.41, 0.39], [0.59, 0.39], [0.65, 0.39],
              [0.38, 0.38], [0.38, 0.40], [0.62, 0.38], [0.62, 0.40],
              [0.50, 0.53], [0.50, 0.50], [0.50, 0.23], [0.50, 0.77],
              [0.29, 0.51], [0.71, 0.51], [0.43, 0.62], [0.57, 0.62],
              [0.50, 0.62], [0.50, 0.63], [0.50, 0.61], [0.50, 0.64],
              [0.38, 0.39], [0.62, 0.39]]
    result = []
    for frame in range(count):
        moved = [[x + frame / 1200, y] for x, y in points]
        moved[17][1] += frame / 1000
        result.append({"ptsUs": frame * 40_000, "xy": moved})
    return result


class TrainingBatchTests(unittest.TestCase):
    @staticmethod
    def clips(*sizes):
        return [argparse.Namespace(role="train", times=range(n)) for n in sizes]

    def test_seeded_epochs_cover_all_accepted_frames_without_replacement(self):
        clips = self.clips(120, 120, 120, 120)
        settings = {"batch_size": 2, "seed": 321, "epochs": 2}
        batches = training_batches(clips, **settings)
        self.assertEqual(len(batches), 480)
        self.assertEqual(batches, training_batches(clips, **settings))
        self.assertNotEqual(batches, training_batches(clips, **{**settings, "seed": 322}))
        self.assertNotEqual(batches[:240], batches[240:])
        expected = [(i, f) for i in range(4) for f in range(120)]
        for epoch in (batches[:240], batches[240:]):
            self.assertEqual(sorted(row for batch in epoch for row in batch), expected)

    def test_partial_batch_never_borrows_from_the_next_epoch(self):
        clips = self.clips(16, 17)
        batches = training_batches(clips, batch_size=8, seed=123, epochs=2)
        self.assertEqual(list(map(len, batches)), [8, 8, 8, 8, 1] * 2)
        for epoch in (batches[:5], batches[5:]):
            self.assertEqual(len({row for batch in epoch for row in batch}), 33)

    def test_default_matches_original_random_stream(self):
        clips = self.clips(16, 23)
        rng = np.random.default_rng(42)
        rows = [(i, f) for i, clip in enumerate(clips) for f in range(len(clip.times))]
        expected = [[rows[j] for j in rng.integers(len(rows), size=3)] for _ in range(200)]
        self.assertEqual(training_batches(clips, batch_size=3, seed=42), expected)
        self.assertEqual(training_batches(clips, batch_size=3, seed=42, steps=7), expected[:7])

    def test_evaluation_roles_and_unbounded_budgets_are_refused(self):
        clips = self.clips(120, 120, 120, 120)
        for options in ({"steps": 0}, {"steps": 3601}, {"epochs": 0}, {"epochs": 16},
                        {"epochs": -1}, {"epochs": 1, "steps": 1}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                training_batches(clips, batch_size=2, seed=1, **options)
        clips[-1].role = "test"
        for options in ({"steps": 2}, {"epochs": 2}):
            with self.assertRaisesRegex(ValueError, "training clips only"):
                training_batches(clips, batch_size=2, seed=1, **options)


class CreatorRendererTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name).resolve()
        self.side = 128
        torch.set_num_threads(2)

    def tearDown(self):
        self.temp.cleanup()

    def compare_weights(self, path):
        model = Renderer(self.side)
        load_weights(model, path)
        return state_digest(model)

    def test_numeric_weights_roundtrip_and_shape(self):
        model = Renderer(self.side)
        p = self.base / "state.npz"
        write_weights(model, p)
        self.assertEqual(self.compare_weights(p), state_digest(model))
        altered = {key: value.detach().cpu().numpy() for key, value in model.state_dict().items()}
        altered["flow.bias"] = np.zeros(2, dtype=np.float32)
        bad = self.base / "bad.npz"
        np.savez(bad, **altered)
        with self.assertRaisesRegex(ValueError, "Malformed weights tensor"):
            self.compare_weights(bad)

    def test_only_explicit_same_target_appearance_whole_clip_roles(self):
        data = {"format": FRAME_FORMAT, "version": 1, "kind": "appearance", "subject": "synth",
                "width": 128, "height": 128, "landmarkIds": LANDMARKS, "clips": []}
        for n in range(1, 6):
            name = f"clip-{n:02}.rgb"
            (self.base / name).write_bytes(bytes([n]) * (128 * 128 * 3 * 16))
            data["clips"].append({"role": "train" if n < 5 else "test", "rgb": name,
                                  "sourceSha256": hashlib.sha256(bytes([n])).hexdigest(),
                                  "rows": rows(16)})
        path = self.base / "frames.json"
        path.write_text(json.dumps(data), encoding="utf-8")
        prepared = appearance(path, "synth")
        self.assertEqual((len(prepared.train), prepared.heldout.role), (4, "test"))
        self.assertEqual(prepared.heldout.evaluation_coverage(), {
            "sampled": None, "accepted": None, "evaluated": 16,
            "longestIntervalWithoutEvaluationUs": [0, 40_000], "scanBoundsKnown": False,
        })
        with self.assertRaisesRegex(ValueError, "subject"):
            appearance(path, "other")
        other = copy.deepcopy(data)
        other["clips"][0]["relationship"] = "donor"
        path.write_text(json.dumps(other), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "appearance clip fields"):
            appearance(path, "synth")

    def test_exact_rgb_holdout_integrity(self):
        fit = np.stack([np.full((2, 2, 3), i, dtype=np.uint8) for i in range(3)])
        heldout = np.stack([fit[0], fit[1] + 8, fit[2] + 8])
        with self.assertRaisesRegex(ValueError, "contains decoded fitting"):
            validate_holdout([fit], heldout)
        self.assertEqual(validate_holdout([fit], heldout + 8), 0)

    def test_registered_photos_join_fitting_only_with_full_coverage(self):
        data = {"format": FRAME_FORMAT, "version": 2, "kind": "appearance", "subject": "synth",
                "width": 512, "height": 512, "landmarkIds": LANDMARKS, "clips": [],
                "trainingPhotos": ["a" * 64]}
        for i in range(1, 7):
            name = f"clip-{i:02}.rgb"
            with (self.base / name).open("wb") as file:
                file.truncate(512 * 512 * 3 * 16)
            data["clips"].append({"role": "test" if i == 5 else "train", "rgb": name,
                                  "sourceSha256": str(i) * 64, "rows": rows(16)})
        path = self.base / "frames.json"
        path.write_text(json.dumps(data))
        base = self.base / "photos"
        base.mkdir()
        (base / "reference-01.rgb").write_bytes(bytes(512 * 512 * 3))
        (base / "reference-01.json").write_text(json.dumps({
            "format": POSE_FORMAT, "version": 1, "subject": "synth",
            "landmarkIds": LANDMARKS, "rows": [{**rows(1)[0], "ptsUs": 0}]}))
        prepared = appearance(path, "synth")
        self.assertEqual((len(prepared.train), len(prepared.photos)), (5, 1))
        self.assertEqual(prepared.heldout.source_hash, "5" * 64)
        planned = training_batches(prepared.train + prepared.photos, epochs=2, seed=321, batch_size=2)
        self.assertEqual(sum(batch.count((5, 0)) for batch in planned), 2)
        path.write_text(json.dumps({**data, "trainingPhotos": ["5" * 64]}))
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            appearance(path, "synth")

    def test_epoch_training_reports_only_fitting_rows_and_keeps_final_tail(self):
        data = {"format": FRAME_FORMAT, "version": 1, "kind": "appearance", "subject": "synth",
                "width": 128, "height": 128, "landmarkIds": LANDMARKS, "clips": []}
        for n, (role, count) in enumerate((("train", 16), ("test", 18), ("train", 17)), 1):
            name = f"clip-{n:02}.rgb"
            (self.base / name).write_bytes(bytes([n * 55]) * (128 * 128 * 3 * count))
            data["clips"].append({"role": role, "rgb": name, "rows": rows(count),
                                  "sourceSha256": hashlib.sha256(bytes([n])).hexdigest()})
        heldout = data["clips"][1]
        for row in heldout["rows"][6:]:
            row["ptsUs"] += 960_000
        heldout["evaluationScan"] = {
            "sampled": 44, "accepted": 19, "firstSampledUs": 0, "lastSampledUs": 1_680_000,
        }
        path = self.base / "frames.json"
        for bad in (None, {"sampled": 10, "accepted": 8, "firstSampledUs": 0, "lastSampledUs": 1_680_000}):
            invalid = copy.deepcopy(data)
            invalid["clips"][1]["evaluationScan"] = bad
            path.write_text(json.dumps(invalid), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Invalid evaluation scan coverage"):
                appearance(path, "synth")
        invalid = copy.deepcopy(data)
        invalid["clips"][0]["evaluationScan"] = heldout["evaluationScan"]
        path.write_text(json.dumps(invalid), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "Invalid evaluation scan coverage"):
            appearance(path, "synth")
        path.write_text(json.dumps(data), encoding="utf-8")
        args = argparse.Namespace(manifest=path, subject="synth", output=self.base / "model",
                                  steps=None, epochs=2, batch_size=8, seed=321, lr=0.002,
                                  device="cpu", reference_rgb=None, reference_poses=None,
                                  render_holdout=True)
        with contextlib.redirect_stdout(io.StringIO()):
            train(args)
        report = json.loads((args.output / "report.json").read_text())
        self.assertEqual(report["sampling"], "shuffled-epochs")
        self.assertEqual((report["steps"], report["epochs"], report["batchSize"]), (10, 2, 8))
        self.assertEqual(report["sampledTrainClipFrames"], [16, 17])
        self.assertEqual(report["trainClipDraws"], [32, 34])
        self.assertTrue(report["allTrainFramesUsed"])
        self.assertTrue(report["weightsChanged"])
        self.assertEqual(report["heldoutFrames"], 18)
        self.assertEqual(report["heldoutCoverage"], {
            "sampled": 44, "accepted": 19, "evaluated": 18,
            "longestIntervalWithoutEvaluationUs": [200_000, 1_200_000],
            "scanBoundsKnown": True,
        })
        self.assertEqual(report["temporalEvaluationPairs"], 16)
        self.assertFalse(report["heldoutUsedForFit"])
        self.assertFalse(report["masterActivation"])
        review = self.base / "review.json"
        export_comparison(path, args.output, review)
        pairs = json.loads(review.read_text())["comparison"]
        self.assertNotIn("comparison", report)
        self.assertEqual(len(pairs), 8)
        for pair in pairs:
            self.assertEqual(pair["ptsUs"], heldout["rows"][pair["index"]]["ptsUs"])
            self.assertEqual(base64.b64decode(pair["original"]), bytes([110]) * (128 * 128 * 3))
        (args.output / "holdout-generated.rgb").write_bytes(b"partial")
        with self.assertRaisesRegex(ValueError, "Incomplete generated preview"):
            export_comparison(path, args.output, self.base / "bad.json")

    def test_one_fixed_image_can_warp_new_poses_without_any_video(self):
        points = rows(5)
        reference = (np.arange(128 * 128 * 3, dtype=np.uint32) % 253).astype(np.uint8)
        rgb = self.base / "selected.rgb"
        rgb.write_bytes(reference.tobytes())
        header = {"format": POSE_FORMAT, "version": 1, "subject": "synth",
                  "landmarkIds": LANDMARKS}
        ref_pose = self.base / "selected.json"
        ref_pose.write_text(json.dumps({**header, "rows": points[:1]}), encoding="utf-8")
        next_pose = self.base / "unseen.json"
        next_pose.write_text(json.dumps({**header, "rows": points}), encoding="utf-8")
        args = argparse.Namespace(model=None, geometry_only=True, manifest=None, side=128,
                                  reference_rgb=rgb, reference_poses=ref_pose, poses=next_pose,
                                  subject="synth", device="cpu", batch_size=2, output=self.base / "output")
        render(args)
        result = (args.output / "generated.rgb").read_bytes()
        raster_bytes = 128 * 128 * 3
        self.assertEqual(len(result), raster_bytes * 5)
        self.assertEqual(result[:raster_bytes], reference.tobytes())
        self.assertNotEqual(result[:raster_bytes], result[-raster_bytes:])
        labels = json.loads((args.output / "render.json").read_text())
        self.assertEqual(labels["generator"], "geometry-only")
        self.assertEqual(labels["ptsUs"], [p["ptsUs"] for p in points])
        with self.assertRaises(FileExistsError):
            render(args)
        with self.assertRaisesRegex(ValueError, "retargeted"):
            poses(next_pose, "other")


if __name__ == "__main__":
    unittest.main()
