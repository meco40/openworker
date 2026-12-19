import hashlib
import io
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch
from uuid import uuid4

import matting


def digest(data):
    return hashlib.sha256(data).hexdigest()


class MattingTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.gettempdir()) / f"matting-{uuid4()}"
        self.root.mkdir()
        self.addCleanup(shutil.rmtree, self.root)
        self.output = self.root / "masks"
        self.output.mkdir()
        self.model = self.root / "rvm_mobilenetv3_fp32.onnx"
        self.model.write_bytes(b"weights")
        self.enterContext(patch.object(matting, "_MODEL_SHA256", digest(b"weights")))

        def media(name):
            (self.root / name).write_bytes(name.encode())
            return {
                "file": name,
                "width": 2,
                "height": 1,
                "sha256": digest(name.encode()),
            }

        clips = {
            s: dict(media(s + ".mp4"), fps=29.97)
            for s in ("speech", "turns", "gesturesA", "gesturesB")
        }
        clips["holdout"] = {"file": "never-open.mp4"}
        self.capture = {
            "version": 1,
            "clips": clips,
            "photos": [media("a.jpg"), media("b.jpg")],
        }
        self.states = []
        np, session = MagicMock(), MagicMock()
        np.zeros.return_value = 0
        np.rint.return_value.astype.return_value.tobytes.return_value = b"\x00\xff"
        session.run.side_effect = self.infer
        self.runtime = self.enterContext(
            patch.object(matting, "_runtime", return_value=(np, session))
        )
        self.video = bytes(12)
        self.encoder_status = 0
        self.popen = self.enterContext(
            patch("matting.subprocess.Popen", side_effect=self.ffmpeg)
        )

    def infer(self, outputs, feed):
        self.assertEqual(outputs, ["pha", "r1o", "r2o", "r3o", "r4o"])
        self.states.append([feed[f"r{i}i"] for i in range(1, 5)])
        return MagicMock(shape=(1, 1, 1, 2)), 1, 2, 3, 4

    def ffmpeg(self, args, stdin, stdout):
        process = MagicMock()
        process.__enter__.return_value = process
        process.wait.return_value = 0
        if stdout == matting.subprocess.PIPE:
            self.assertEqual(stdin.tell(), 0)
            self.assertEqual(args[args.index("-i") + 1], "fd:")
            self.assertEqual(args[args.index("-protocol_whitelist") + 1], "fd")
            self.assertIn("-noautorotate", args)
            self.assertIn("-frames:v", args)
            process.stdin = None
            process.stdout = io.BytesIO(
                self.video if stdin.name.endswith(".mp4") else bytes(6)
            )
        else:
            process.wait.return_value = self.encoder_status
            self.assertIn("gray", args)
            self.assertIn("2x1", args)
            self.assertIn("ffv1" if stdout.name.endswith(".mkv") else "png", args)
            process.stdin.write.side_effect = stdout.write
        return process

    def run_matte(self):
        return matting.matte(self.root, self.capture, self.model, self.output)

    def test_training_only_and_recurrent_state(self):
        index = self.run_matte()
        self.runtime.assert_called_once_with(b"weights")
        zero = [0] * 4
        self.assertEqual(self.states, [zero, [1, 2, 3, 4]] * 4 + [zero, zero])
        self.assertEqual(
            set(index["clips"]), {"speech", "turns", "gesturesA", "gesturesB"}
        )
        self.assertEqual(
            index["clips"]["speech"],
            {
                "file": "speech.mkv",
                "sourceSha256": digest(b"speech.mp4"),
                "maskSha256": digest(b"\x00\xff" * 2),
                "frames": 2,
            },
        )
        self.assertEqual([p["frames"] for p in index["photos"]], [1, 1])
        self.assertEqual(
            {p.name for p in self.output.iterdir()},
            {f"{s}.mkv" for s in index["clips"]} | {"photo-0.png", "photo-1.png"},
        )

    def test_model_and_source_integrity(self):
        self.model.write_bytes(b"wrong")
        with self.assertRaisesRegex(ValueError, "model SHA"):
            self.run_matte()
        self.runtime.assert_not_called()
        self.model.write_bytes(b"weights")
        (self.root / "speech.mp4").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "Capture SHA"):
            self.run_matte()
        self.popen.assert_not_called()

    def test_chest_up_only_masks_learning_media(self):
        clips = self.capture["clips"]
        clips["idle_expr"] = clips.pop("gesturesA")
        del clips["gesturesB"]
        with self.assertRaises(ValueError):
            matting.matte(
                self.root, self.capture, self.model, self.output, with_hands=True
            )
        self.runtime.assert_not_called()
        index = self.run_matte()
        self.assertEqual(tuple(index["clips"]), ("speech", "turns", "idle_expr"))
        self.assertEqual(index["clips"]["idle_expr"]["file"], "idle_expr.mkv")
        self.assertFalse((self.output / "holdout.mkv").exists())

    def test_output_must_be_empty(self):
        existing = self.output / "speech.mkv"
        existing.write_bytes(b"keep")
        with self.assertRaisesRegex(ValueError, "empty"):
            self.run_matte()
        self.assertEqual(existing.read_bytes(), b"keep")
        self.runtime.assert_not_called()

    def test_frame_limit_rejects_truncation(self):
        with (
            patch.object(matting, "MAX_FRAMES", 1),
            self.assertRaisesRegex(ValueError, "limit"),
        ):
            self.run_matte()
        self.assertEqual(len(self.states), 1)

    def test_partial_frame(self):
        self.video = bytes(5)
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            self.run_matte()

    def test_failed_encoder_aborts_before_next_clip(self):
        self.encoder_status = 1
        with self.assertRaisesRegex(RuntimeError, "FFmpeg"):
            self.run_matte()
        self.assertEqual(self.popen.call_count, 2)
