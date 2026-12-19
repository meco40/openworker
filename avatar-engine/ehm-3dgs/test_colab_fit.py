"""Offline checks for the three A100 runs."""

import os
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import colab_fit
import training


class ColabFitTests(unittest.TestCase):
    def test_details_is_a_separate_teacher_only_action(self):
        with patch("colab_fit.fit") as fit:
            colab_fit.main(["details"])
            fit.assert_called_once_with(
                Path.cwd(), "avatar-local", 28000, False, False, False, anatomy=True
            )
            for option in ("--student", "--resume", "--preview", "--draft"):
                with patch("sys.stderr"), self.assertRaises(SystemExit):
                    colab_fit.main(["details", option])

    def test_student_cannot_preview_or_resume_teacher_training(self):
        for pair in (("--preview", "--student"), ("--resume", "--student")):
            with (
                self.subTest(pair=pair),
                patch("sys.stderr"),
                patch("colab_fit.fit") as fit,
                self.assertRaises(SystemExit) as error,
            ):
                colab_fit.main(["fit", *pair])
            self.assertEqual(error.exception.code, 2)
            fit.assert_not_called()

    def test_resume_before_preview_keeps_the_early_stop(self):
        with patch("colab_fit.fit") as fit:
            colab_fit.main(["fit", "--resume", "--preview"])
        fit.assert_called_once_with(
            Path.cwd(), "avatar-local", 28000, True, False, True
        )

    def test_student_requires_teacher(self):
        with (
            patch.object(Path, "is_file", autospec=True, return_value=False) as exists,
            self.assertRaisesRegex(FileNotFoundError, "fitted.safetensors"),
        ):
            colab_fit.main(["fit", "--student"])
        exists.assert_called_once_with(Path.cwd() / "result" / "fitted.safetensors")

    def test_preview_resume_and_student_use_distinct_inputs(self):
        output = Path.cwd() / "result"
        capture = {"clips": {"holdout": {"sha256": "held-out"}}}
        with (
            patch.dict(os.environ),
            patch.object(Path, "is_file", return_value=True),
            patch.object(Path, "mkdir") as mkdir,
            patch("torch.cuda.get_device_name", return_value="A100"),
            patch(
                "torch.cuda.get_device_properties",
                return_value=Mock(total_memory=40 * 1024**3),
            ),
            patch("colab_fit.capture_digest", return_value="key"),
            patch(
                "colab_fit.read_object",
                side_effect=[capture, {"captureSha256": "key"}] * 3,
            ),
            patch("training.train") as train,
        ):
            for mode in ("--preview", "--resume", "--student"):
                colab_fit.main(["fit", mode])
                kwargs = train.call_args.kwargs
                self.assertTrue(kwargs["fit_only"])
                self.assertEqual(kwargs["preview"], mode == "--preview")
                self.assertEqual(kwargs["student"], mode == "--student")
                self.assertEqual(
                    kwargs["resume"], output if mode == "--resume" else None
                )
                self.assertEqual(
                    kwargs["fitted"], output if mode == "--student" else None
                )
            self.assertEqual(mkdir.call_count, 2)

    def test_student_only_restores_freezes_and_distills(self):
        output = Path("result")
        info = {
            "version": 1,
            "captureSha256": "key",
            "synthetic": False,
            "draft": False,
            "models": training.MODELS,
            "poseDim": 3,
            "priorSha256": "prior",
            "quality": True,
        }
        receipt = {"draft": False, "modelSha256": training._MODEL_SHA256}
        checkpoints, premium, student, gate = Mock(), Mock(), Mock(), Mock()
        checkpoints.read_checkpoint.return_value = {"avatar": "weights"}
        gate.report_digest.return_value = "binding"
        teacher = premium.restore.return_value
        with (
            patch.dict(
                "sys.modules",
                training_checkpoint=checkpoints,
                premium_fit=premium,
                student=student,
                quality_gate=gate,
            ),
            patch("training.read_object", return_value=info),
            patch("training.learning_roles", return_value=()),
            patch("training._metadata"),
            patch(
                "training._load",
                return_value={"means": [0], "anchors": Mock(max=Mock(return_value=0))},
            ),
            patch("training.PersonalAvatar"),
            patch("training.digest", side_effect=["tracks", "teacher-hash"]),
            patch("training.torch.manual_seed"),
            patch("training.torch.cuda.synchronize"),
            patch("training._render") as render,
        ):
            training.train(
                Path(),
                {},
                "key",
                Path(),
                receipt,
                Path(),
                output,
                "avatar",
                28000,
                quality=True,
                premium=True,
                fitted=output,
                fit_only=True,
                student=True,
            )
        self.assertEqual(gate.report_digest.call_args.args[0]["version"], 6)
        checkpoints.read_checkpoint.assert_called_once_with(
            output / "fitted.safetensors", "binding"
        )
        premium.fit_premium.assert_not_called()
        teacher.requires_grad_.assert_called_once_with(False)
        teacher.eval.assert_called_once_with()
        student.fit_student.assert_called_once_with(teacher, [], 4000)
        checkpoints.save_checkpoint.assert_called_once()
        path, binding, payload = checkpoints.save_checkpoint.call_args.args
        self.assertEqual((path, binding), (output / "student.safetensors", "binding"))
        self.assertEqual(payload["teacher"], "teacher-hash")
        render.assert_not_called()
