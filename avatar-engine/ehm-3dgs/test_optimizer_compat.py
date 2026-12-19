import math
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock
from uuid import uuid4

from optimizer_compat import patch_optimizers

FLAME = """\
def optimize(track_frames, share_id=True, interval=1):
        batch_size = len(track_frames)
        for step in range(1):
            if share_id:
                temp_loss = torch.mean(torch.square(batch_flame['expression_params'][1:] - batch_flame['expression_params'][:-1]))
            else:
                temp_loss = 0
            total_loss = loss(temp_loss)
            total_loss.backward()
            temp_loss = torch.mean(torch.square(eye_pose_code[1:] - eye_pose_code[:-1])) * 1e6
            total_loss = loss(temp_loss)
            total_loss.backward()
"""

EHM = (
    """\
def optimize(track_frames):
        batch_size = len(track_frames)
        for step in range(1):
            mtn_reg_loss = 0
"""
    + "            mtn_reg_loss += self.metric(T[1:], T[:-1])\n" * 5
    + """\
            total_loss = loss_3d + loss_2d + loss_prior + mtn_reg_loss
            total_loss = loss(total_loss)
            total_loss.backward()
"""
)


class OptimizerTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.gettempdir()) / str(uuid4())
        self.root.mkdir()
        self.addCleanup(shutil.rmtree, self.root)
        folder = self.root / "src/modules/refiner"
        folder.mkdir(parents=True)
        self.flame = folder / "flame_refiner.py"
        self.ehm = folder / "ehm_refiner.py"
        self.flame.write_text(FLAME, encoding="utf-8")
        self.ehm.write_text(EHM, encoding="utf-8")

    def run_optimizer(self, path, frames, *values, **kwargs):
        values = iter(values)
        self.backward = Mock()
        losses = []

        def loss(temporal):
            losses.append(temporal)
            return SimpleNamespace(
                value=next(values) + temporal, backward=self.backward
            )

        torch = SimpleNamespace(
            isfinite=lambda t: SimpleNamespace(all=lambda: math.isfinite(t.value))
        )
        env = {
            "torch": torch,
            "loss": loss,
            "loss_3d": 0,
            "loss_2d": 0,
            "loss_prior": 0,
        }
        if frames > 1:
            sample = MagicMock()
            torch.mean = lambda x: 2
            torch.square = lambda x: x * x
            env.update(
                batch_flame={"expression_params": sample},
                eye_pose_code=sample,
                self=SimpleNamespace(metric=lambda a, b: 3),
                T=sample,
            )
        exec(path.read_text(encoding="utf-8"), env)  # noqa: S102 - only the fixtures above
        env["optimize"](range(frames), **kwargs)
        return losses

    def test_temporal_terms_only_for_sequences(self):
        patch_optimizers(self.root)
        self.assertEqual(self.run_optimizer(self.flame, 2, 1, 1, interval=10), [2, 2e5])
        for frames, face, body in ((1, [0, 0], [0]), (2, [2, 2e6], [15])):
            self.assertEqual(self.run_optimizer(self.flame, frames, 1, 1), face)
            self.assertEqual(self.backward.call_count, 2)
            self.assertEqual(self.run_optimizer(self.ehm, frames, 1), body)
            self.backward.assert_called_once()

    def test_nonfinite_stops_each_backward(self):
        patch_optimizers(self.root)
        for frames in (1, 2):
            for path, prior in ((self.flame, []), (self.flame, [1]), (self.ehm, [])):
                for bad in (math.nan, math.inf, -math.inf):
                    with self.subTest(
                        frames=frames, path=path.name, prior=prior, bad=bad
                    ):
                        with self.assertRaisesRegex(FloatingPointError, path.name):
                            self.run_optimizer(path, frames, *prior, bad)
                        self.assertEqual(self.backward.call_count, len(prior))

    def test_changed_upstream_rejected_before_writing(self):
        self.ehm.write_text(EHM.replace("self.metric", "self.other"), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "ehm_refiner"):
            patch_optimizers(self.root)
        self.assertEqual(self.flame.read_text(encoding="utf-8"), FLAME)

    def test_extra_backward_rejected(self):
        self.flame.write_text(
            FLAME + "            total_loss.backward()\n", encoding="utf-8"
        )
        with self.assertRaisesRegex(ValueError, "flame_refiner"):
            patch_optimizers(self.root)
        self.assertEqual(self.ehm.read_text(encoding="utf-8"), EHM)
