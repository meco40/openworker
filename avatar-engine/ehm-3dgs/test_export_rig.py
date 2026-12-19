import math
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from capture import CHEST_UP, LEARNING
from export_rig import _crossact, _indices, _intrinsics, _motion, _save_clip, export_rig
from worker import capture_digest


class RigMathTests(unittest.TestCase):
    def setUp(self):
        self.camera = [[1, 0, 0, 10], [0, 1, 0, 7], [0, 0, 1, 22], [0, 0, 0, 1]]
        self.parts = [[0.0] * n for n in (3, 63, 45, 45, 50, 3, 6, 2)]
        self.parts[0][0] = math.pi  # Frontal SMPL-X in OpenCV.

    def test_project_in_original_image(self):
        affine = [[1.5, 0, 192], [0, 1.5, -228], [0, 0, 1]]
        k = _intrinsics(affine, 1024, 24)
        self.assertEqual(k, [[18432, 0, 960], [0, 18432, 540], [0, 0, 1]])
        # A ray halfway to the right edge, a quarter above the crop centre.
        self.assertEqual(k[0][2] + k[0][0] / 48, 192 + 1.5 * 768)
        self.assertEqual(k[1][2] - k[1][1] / 96, -228 + 1.5 * 384)

    def test_reject_unsupported_camera(self):
        for row in ([0, 0, 0], [-1, 0, 0], [1, 0.1, 0], [1, 0, math.nan]):
            with self.subTest(row=row), self.assertRaises(ValueError):
                _intrinsics([row, [0, 1, 0], [0, 0, 1]], 1024, 24)
        with self.assertRaises(ValueError):
            _intrinsics([row[:3] for row in self.camera[:3]], 512, 0)

    def test_spine_neck_head_and_camera_rotations(self):
        self.assertAlmostEqual(_motion(self.parts, self.camera)[1], 0)
        for sign in (-1, 1):
            for joint in (3, 6, 9, 12, 15):
                self.parts[1][3 * (joint - 1) + 1] = sign * math.radians(9)
            self.parts[1][3 * 20] = 1  # Wrist is outside the chain.
            self.assertAlmostEqual(_motion(self.parts, self.camera)[1], -sign * 45)
        c = math.sqrt(0.5)
        self.camera[0][:3], self.camera[2][:3] = [c, 0, c], [-c, 0, c]
        self.assertAlmostEqual(_motion(self.parts, self.camera)[1], 0)

    def test_noncommuting_rotations_and_undefined_yaw(self):
        self.parts[1][14 * 3 + 1] = math.pi / 4
        self.parts[1][11 * 3 + 2] = math.pi / 2
        self.assertAlmostEqual(_motion(self.parts, self.camera)[1], 0)
        self.parts[1][14 * 3 + 1] = math.pi / 2
        with self.assertRaisesRegex(ValueError, "yaw"):
            _motion(self.parts, self.camera)

    def test_pose_dimension_order_bounds_and_nonfinite(self):
        self.parts[2][0], self.parts[4][0], self.parts[7][-1] = -20, 0.5, 20
        pose, _ = _motion(self.parts, self.camera)
        self.assertEqual(len(pose), 217)
        self.assertEqual((pose[66], pose[156], pose[-1]), (-1, math.tanh(0.5), 1))
        self.assertTrue(all(-1 <= v <= 1 for v in pose))
        self.parts[2][0] = math.inf
        with self.assertRaisesRegex(ValueError, "finite"):
            _motion(self.parts, self.camera)
        self.parts[2].pop()
        self.parts[3].append(0)
        with self.assertRaisesRegex(ValueError, "dimensions"):
            _motion(self.parts, self.camera)

    def test_crossact_replaces_only_identity(self):
        identity = dict.fromkeys(
            ("shape", "joints_offset", "head_scale", "hand_scale"), 1
        )
        source = {"smplx_coeffs": identity, "flame_coeffs": {"shape_params": 2}}
        target = {
            "smplx_coeffs": {"shape": 0, "body_pose": 3},
            "flame_coeffs": {"shape_params": 0, "jaw_params": 4},
        }
        body, face = _crossact(target, source)
        self.assertEqual(body, {**identity, "body_pose": 3})
        self.assertEqual(face, {"shape_params": 2, "jaw_params": 4})
        self.assertEqual(target["smplx_coeffs"]["shape"], 0)
        self.assertEqual(target["flame_coeffs"]["shape_params"], 0)


class FrameTests(unittest.TestCase):
    def setUp(self):
        self.video = {"frames_num": 2, "frames_keys": ["frame_000000", "frame_000002"]}
        self.record = {"dataPath": "turns", "sourceSha256": "abc", "frames": 2}

    def test_decoder_indices_and_compacted_upstream(self):
        info = {"turns": self.video}
        self.assertEqual(_indices(info, "turns", 3, self.record, "abc"), [0, 2])
        with self.assertRaisesRegex(ValueError, "incomplete"):
            _indices(
                {"holdout": self.video},
                "holdout",
                3,
                dict(self.record, dataPath="holdout"),
                "abc",
            )
        with self.assertRaises(ValueError):
            _indices(info, "turns", 3, None, "abc")
        self.video["frames_keys"][1] = "frame_000001"
        with self.assertRaises(ValueError):
            _indices(info, "turns", 3, None, "abc")
        self.assertEqual(_indices(info, "turns", 2, None, "abc"), [0, 1])

    def test_tracker_receipt_must_match_source(self):
        for change in ({"frames": 3}, {"dataPath": "holdout"}, {"sourceSha256": "def"}):
            with (
                self.subTest(change=change),
                self.assertRaisesRegex(ValueError, "source mismatch"),
            ):
                _indices({"turns": self.video}, "turns", 3, self.record | change, "abc")

    def test_idle_expr_keeps_decoder_indices_within_frame_cap(self):
        record = dict(self.record, dataPath="idle_expr")
        info = {"idle_expr": self.video}
        self.assertEqual(_indices(info, "idle_expr", 720, record, "abc"), [0, 2])
        with self.assertRaisesRegex(ValueError, "frame count"):
            _indices(info, "idle_expr", 721, record, "abc")

    def test_only_legacy_quality_learning_clips_export_hands(self):
        root = Path(tempfile.gettempdir()) / f"export-{uuid4()}"
        root.mkdir()
        self.addCleanup(shutil.rmtree, root)
        for roles, slot, quality, hands in (
            (CHEST_UP, "speech", True, False),
            (CHEST_UP, "idle_expr", True, False),
            (CHEST_UP, "holdout", True, False),
            (LEARNING, "holdout", True, False),
            (LEARNING, "gesturesA", False, False),
            (LEARNING, "speech", True, True),
        ):
            path = root / slot
            db = path / "img_lmdb"
            db.mkdir(parents=True)
            (db / "data.mdb").touch()
            with (
                self.subTest(slot=slot, roles=roles, quality=quality),
                patch("export_rig.read_object_hand_scores") as scores,
                patch("export_rig._save", side_effect=["pose", "hands"]) as save,
            ):
                receipt = _save_clip(
                    path,
                    root,
                    {"frameIndex": [0, 2]},
                    "abc",
                    roles=roles,
                    quality=quality,
                )
                expected = {"sourceSha256": "abc", "sha256": "pose"}
                if hands:
                    scores.assert_called_once_with(path / "hands.json", 2)
                    expected["handsSha256"] = "hands"
                    self.assertEqual(
                        save.call_args.args[0], root / "speech-hands.safetensors"
                    )
                else:
                    scores.assert_not_called()
                    save.assert_called_once()
                self.assertEqual(receipt, expected)
                self.assertFalse(db.exists())
                self.assertTrue(path.is_dir())

    def test_invalid_key_order_count_or_slot(self):
        video = self.video
        video["frames_keys"][0] = "frame_000001"
        for key in (
            "frame_000000",
            "frame_000001",
            "frame_000003",
            "2",
            "frame_000002x",
        ):
            video["frames_keys"][1] = key
            with self.subTest(key=key), self.assertRaises(ValueError):
                _indices({"turns": video}, "turns", 3, self.record, "abc")
        video["frames_keys"][1] = "frame_000002"
        with self.assertRaises(ValueError):
            _indices({"speech": video}, "turns", 3, self.record, "abc")
        video["frames_num"] = 3
        with self.assertRaises(ValueError):
            _indices({"turns": video}, "turns", 3, self.record, "abc")

    def test_mismatched_capture_or_paths_fail_before_model_load(self):
        clips = {name: {"sha256": name} for name in (*LEARNING, "holdout")}
        capture = {"clips": clips, "photos": [{"sha256": str(i)} for i in range(4)]}
        paths = {
            name: Path(name) for name in (*clips, *(f"photo-{i}" for i in range(4)))
        }
        with self.assertRaises(ValueError):
            export_rig(paths, capture, "wrong", {}, Path("."))
        with self.assertRaisesRegex(ValueError, "with_hands"):
            export_rig(
                paths, capture, capture_digest(capture), {}, Path("."), with_hands=False
            )
        paths["turns"] = paths["holdout"]
        with self.assertRaises(ValueError):
            export_rig(paths, capture, capture_digest(capture), {}, Path("."))
