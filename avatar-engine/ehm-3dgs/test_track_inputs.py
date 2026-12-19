import hashlib
import io
import json
import shutil
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch
from uuid import uuid4

import track_inputs as tracking
from capture import CHEST_UP, LEARNING


class FrameTest(unittest.TestCase):
    def test_chest_up_holdout_never_reads_hands_but_requires_every_frame(self):
        pipeline = Mock()
        pipeline.track_base.return_value = (1, {}, 1)
        frames = tracking._detections(
            pipeline, range(3), None, "holdout", with_hands=False
        )
        self.assertEqual(len(list(frames)), 3)
        pipeline.track_base.return_value = (None, None, None)
        with self.assertRaisesRegex(ValueError, "missing frame"):
            list(
                tracking._detections(
                    pipeline, range(1), None, "holdout", with_hands=False
                )
            )

    def test_union_error_closes_decoder(self):
        session = tracking.TrackingSession(Mock())
        frames = MagicMock()
        with (
            patch.object(tracking, "_frames", return_value=frames),
            patch.object(tracking, "_union_box", side_effect=ValueError("detector")),
            self.assertRaisesRegex(ValueError, "detector"),
        ):
            tracking._process(session, None, {}, Path("speech"), False)
        frames.close.assert_called_once()

    def test_only_unobserved_side_uses_rest_pose(self):
        import numpy as np

        scores = np.zeros(134)
        scores[-21:] = 0.95
        records = {"frame": {"dwpose_rlt": {"scores": scores}}}
        joints = np.ones((21, 3))
        body = {"frame": {"body_pose": joints}}
        tracking._rest_unobserved_arms(records, body, np, 10)
        np.testing.assert_array_equal(joints[:15], 1)
        np.testing.assert_array_equal(joints[16::2], 1)
        self.assertLess(joints[15, 2], -1.2)
        self.assertTrue(np.all(joints[19] == 0))
        scores[7] = 0.9
        joints.fill(1)
        tracking._rest_unobserved_arms(records, body, np, 1)
        self.assertLess(joints[15, 2], -1.0)
        np.testing.assert_array_equal(joints[16::2], 1)
        scores[-42:-21] = 0.85
        joints.fill(1)
        tracking._rest_unobserved_arms(records, body, np, 1)
        np.testing.assert_array_equal(joints, 1)

    def test_identity_combines_photos_and_never_uses_holdout_shape(self):
        import numpy as np

        session = tracking.TrackingSession(Mock())
        with self.assertRaises(RuntimeError):
            session.identity("holdout", {})
        for i in (3, 2, 1, 0):
            mean = session.identity(f"photo-{i}", {"shape": np.array([i], dtype=float)})
        self.assertEqual(mean["shape"].item(), 1.5)
        session.reference = mean
        selected = session.identity("holdout", {"shape": np.array([50.0])})
        self.assertEqual(selected["shape"].item(), 1.5)
        selected["shape"][0] = 100
        self.assertEqual(session.reference["shape"].item(), 1.5)

    def test_holdout_requires_current_landmarks_and_confident_hands(self):
        import numpy as np

        pipeline = Mock()
        pipeline.cfg.check_hand_score = 0.7
        pipeline.cfg.check_hand_dist = 3000
        pipeline.cfg.min_frames = 1
        points = np.zeros((42, 2))
        pose = {"scores": np.ones(42), "keypoints": points}
        record = {"dwpose_rlt": pose}
        pipeline.track_base.return_value = (1, record, 1)
        with self.assertRaisesRegex(ValueError, "insufficient visible"):
            list(tracking._detections(pipeline, range(2), None, "holdout"))
        self.assertIsNone(pipeline.track_base.call_args.args[2])
        points[:21] = 100
        self.assertEqual(
            len(list(tracking._detections(pipeline, range(2), None, "holdout"))), 2
        )
        pose["scores"][:21] = 0
        with self.assertRaisesRegex(ValueError, "insufficient visible"):
            list(tracking._detections(pipeline, range(2), None, "gesturesB"))
        self.assertEqual(
            len(
                list(
                    tracking._detections(
                        pipeline, range(2), None, "gesturesB", draft=True
                    )
                )
            ),
            2,
        )

    def test_union_is_square_and_ignores_empty_detections(self):
        api = Mock()
        api.inference_detector.side_effect = [[(2, 4, 6, 8)], [], [(4, 6, 12, 10)]]
        self.assertEqual(tracking._union_box(api, Mock(), range(3)), [2, 2, 12, 12])
        api.inference_detector.side_effect = [[]]
        with self.assertRaisesRegex(ValueError, "No person"):
            tracking._union_box(api, Mock(), range(1))

    def test_exact_limit_no_partial_frames_or_silent_truncation(self):
        self.assertEqual(
            list(tracking._read_frames(io.BytesIO(b"abcdef"), 3, 2)), [b"abc", b"def"]
        )
        for data in (b"", b"ab", b"abcd", b"abcdefghi"):
            with self.subTest(data=data), self.assertRaises(ValueError):
                list(tracking._read_frames(io.BytesIO(data), 3, 2))

    def test_skipped_detections_keep_source_numbers(self):
        pipeline = Mock()
        pipeline.track_base.side_effect = [(1, {}, 1), (None, None, None), (3, {}, 3)]
        records = list(tracking._detections(pipeline, range(3), None, "speech"))
        self.assertEqual([r[0] for r in records], ["frame_000000", "frame_000002"])
        pipeline.track_base.side_effect = [(1, {}, 1), (2, {}, 2), (3, {}, 3)]
        sampled = list(
            tracking._detections(
                pipeline, range(9), None, "speech", draft=True, stride=4
            )
        )
        self.assertEqual(
            [r[0] for r in sampled], ["frame_000000", "frame_000004", "frame_000008"]
        )
        self.assertTrue(
            all(call.args[2] is None for call in pipeline.track_base.call_args_list)
        )

    def test_no_missing_holdout_or_photo(self):
        pipeline = Mock()
        pipeline.track_base.return_value = (None, None, None)
        for name in ("holdout", "photo-0"):
            with (
                self.subTest(name=name),
                self.assertRaisesRegex(ValueError, "missing frame 0"),
            ):
                list(tracking._detections(pipeline, range(1), None, name))


class CaptureTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.gettempdir()) / f"tracking-{uuid4()}"
        self.root.mkdir()
        self.addCleanup(shutil.rmtree, self.root)
        self.source = self.root / "source"
        self.output = self.root / "output"
        self.source.mkdir()
        self.output.mkdir()

        def media(slot):
            name = f"privat & $({slot}) ü"
            data = slot.encode()
            (self.source / name).write_bytes(data)
            return {"file": name, "sha256": hashlib.sha256(data).hexdigest()}

        self.capture = {
            "version": 1,
            "clips": {slot: media(slot) for slot in (*LEARNING, "holdout")},
            "photos": [media(f"photo-{i}") for i in range(4)],
        }

    @contextmanager
    def staging(self):
        # Inherit the Windows sandbox ACL instead of TemporaryDirectory's 0700.
        folder = self.root / str(uuid4())
        folder.mkdir()
        try:
            yield folder
        finally:
            shutil.rmtree(folder)

    def test_separate_verified_copies_and_relative_index(self):
        seen = set()

        def check_copy(api, path, info, folder, photo):
            self.assertNotIn(path.parent, seen)
            seen.add(path.parent)
            self.assertEqual(path.name, "photo.png" if photo else "clip.mp4")
            self.assertEqual(path.read_bytes(), folder.name.encode())
            self.assertFalse(path.samefile(self.source / info["file"]))
            self.assertEqual(list(path.parent.iterdir()), [path])
            self.assertEqual(folder.parent, self.output)
            return 1 if photo else 600

        with (
            patch.object(tracking, "_runtime"),
            patch.object(tracking, "_process", check_copy),
            patch.object(tracking, "TemporaryDirectory", self.staging),
        ):
            index = tracking.track(self.source, self.capture, self.output)
        self.assertEqual(len(seen), 9)
        self.assertFalse(any(path.exists() for path in seen))
        raw = (self.output / "index.json").read_text(encoding="utf-8")
        self.assertNotIn("privat", raw)
        self.assertEqual(json.loads(raw), index)
        for slot, info in self.capture["clips"].items():
            self.assertEqual(
                index["clips"][slot],
                {
                    "dataPath": slot,
                    "sourceSha256": info["sha256"],
                    "frames": 600,
                },
            )
        self.assertEqual(
            [p["dataPath"] for p in index["photos"]], [f"photo-{i}" for i in range(4)]
        )

    def test_reject_changed_copy_and_traversal_before_tracking(self):
        info = self.capture["clips"]["speech"]
        (self.source / info["file"]).write_bytes(b"changed")
        with (
            patch.object(tracking, "_runtime"),
            patch.object(tracking, "_process") as run,
            patch.object(tracking, "TemporaryDirectory", self.staging),
        ):
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                tracking.track(self.source, self.capture, self.output)
            info["file"] = "../outside"
            with self.assertRaisesRegex(ValueError, "local filename"):
                tracking.track(self.source, self.capture, self.output)
            run.assert_not_called()
        self.assertEqual(list(self.output.iterdir()), [])

    def test_chest_up_auto_detected_before_tracking(self):
        clips = self.capture["clips"]
        clips["idle_expr"] = clips.pop("gesturesA")
        del clips["gesturesB"]
        with (
            patch.object(tracking, "_runtime") as runtime,
            patch.object(tracking, "_track_one", return_value=1) as run,
        ):
            with self.assertRaises(ValueError):
                tracking.track(self.source, self.capture, self.output, with_hands=True)
            runtime.assert_not_called()
            index = tracking.track(self.source, self.capture, self.output, quality=True)
        self.assertEqual(tuple(index["clips"]), (*CHEST_UP, "holdout"))
        self.assertFalse(run.call_args.args[0].with_hands)
        self.assertTrue(index["quality"])

    def test_quality_chest_up_needs_no_hand_scores(self):
        api = MagicMock()
        session = tracking.TrackingSession(api, quality=True, with_hands=False)
        session.reference = {}
        pipeline = session.pipeline
        pipeline.cfg.min_frames = 1
        record = {
            "flame_coeffs": {"shape_params": None},
            "smplx_coeffs": {"shape": None},
            "left_mano_coeffs": {"betas": None},
            "right_mano_coeffs": {"betas": None},
        }
        images = {"body_image": Mock(ndim=3), "body_mask": Mock(ndim=3)}
        pipeline.track_base.return_value = images, record, {}
        for optimizer in (pipeline.flame_opt, pipeline.ehm_opt):
            optimizer.run.return_value = {"frame_000000": {}}, {}
        folder = self.output / "idle_expr"
        folder.mkdir()
        with (
            patch.object(
                tracking, "_frames", side_effect=lambda *args: (i for i in [0])
            ),
            patch.object(tracking, "_union_box"),
        ):
            self.assertEqual(tracking._process(session, None, {}, folder, False), 1)
        self.assertTrue((folder / "videos_info.json").is_file())
        self.assertFalse((folder / "hands.json").exists())
        api.np.stack.assert_not_called()

    def test_reject_duplicate_holdout_and_existing_output(self):
        self.capture["clips"]["holdout"] = self.capture["clips"]["speech"]
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            tracking.track(self.source, self.capture, self.output)
        existing = self.output / "index.json"
        existing.write_bytes(b"keep")
        with self.assertRaisesRegex(ValueError, "empty"):
            tracking.track(self.source, self.capture, self.output)
        self.assertEqual(existing.read_bytes(), b"keep")

    def test_no_index_after_incomplete_run(self):
        with (
            patch.object(tracking, "_runtime"),
            patch.object(
                tracking, "_process", side_effect=[600, RuntimeError("failed")]
            ),
            patch.object(tracking, "TemporaryDirectory", self.staging),
            self.assertRaisesRegex(RuntimeError, "failed"),
        ):
            tracking.track(self.source, self.capture, self.output)
        self.assertFalse((self.output / "index.json").exists())
        self.assertEqual(set(self.root.iterdir()), {self.source, self.output})
