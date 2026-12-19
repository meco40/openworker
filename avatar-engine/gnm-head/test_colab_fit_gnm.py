import contextlib
import io
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import colab_fit_gnm as cli
import torch
from PIL import Image
from safetensors.torch import load_file, save_file
from triangle_splats import TriangleSplats


def _frame(gap, turn):
    vertices = []
    for x, depth in ((-3, 5 + turn), (3, 5 - turn), (0, 5)):
        for y in (-gap, gap):
            vertices.extend([[x - 1, y, depth], [x + 1, y, depth], [x, 2 * y, depth]])
    return {
        "vertices": torch.tensor(vertices, dtype=torch.float32),
        "K": torch.eye(3),
        "alpha": torch.full((1, 8, 10), 255, dtype=torch.uint8),
        "rgb": torch.zeros(3, 8, 10, dtype=torch.uint8),
    }


class ColabFitTest(unittest.TestCase):
    def test_portrait_crop_keeps_full_preview(self):
        frame = _frame(1, 0)
        frame["fit_height"] = 5
        rgb, alpha = cli.teacher_data.training_view(frame)
        self.assertEqual(rgb.shape, (3, 5, 10))
        self.assertEqual(alpha.shape, (1, 5, 10))
        self.assertEqual(frame["rgb"].shape, (3, 8, 10))

    def setUp(self):
        # Inherit the sandbox ACL on Windows (TemporaryDirectory forces 0700).
        self.root = Path(tempfile.gettempdir()).resolve() / f"gnm-test-{uuid4().hex}"
        self.root.mkdir()
        self.addCleanup(shutil.rmtree, self.root)
        self.args = [
            "--data",
            str(self.root),
            "--output",
            str(self.root / "out"),
            "--stage",
        ]
        self.model = TriangleSplats(
            torch.arange(18).reshape(6, 3),
            torch.tensor([2, 2, 2, 2, 6, 6], dtype=torch.uint8),
            torch.arange(6),
            torch.full((6, 3), 1 / 3),
            torch.zeros(6, 3),
            torch.full((6, 3), 0.01),
            torch.full((6, 3), 0.5),
        )
        with torch.no_grad():
            self.model.rgb[0, 0] = 1.01
            self.model.sh.fill_(0.25)
        cli._save(self.model, self.root / "seed.safetensors")

    def test_strict_seed_and_resume(self):
        model = cli._load(self.root, None)
        torch.testing.assert_close(model.state_dict(), self.model.state_dict())
        path = self.root / "bad.safetensors"
        state = model.state_dict()
        state["hair"][0] = True
        save_file(state, path)
        with self.assertRaisesRegex(ValueError, "hair"):
            cli._load(self.root, path)
        del state["features"]
        save_file(state, path)
        with self.assertRaises(ValueError):
            cli._load(self.root, path)
        save_file(
            self.model.state_dict(),
            self.root / "seed.safetensors",
            metadata={"step": "250"},
        )
        with self.assertRaisesRegex(ValueError, "1000"):
            cli._load(self.root, None)

    def test_cli_guards(self):
        for args in (
            ["B"],
            ["A", "--examples", "0"],
            ["A", "--output", str(self.root)],
        ):
            with (
                self.assertRaises(SystemExit),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                cli.main(self.args + args)

    @patch.object(cli.teacher_data, "sampling_weights")
    @patch.object(cli.teacher_data, "load_data")
    @patch.object(TriangleSplats, "cuda", new=lambda model: model)
    @patch("torch.cuda.is_available", return_value=True)
    def test_stage_handoff(self, cuda, load, weights):
        output = self.root / "out"
        with patch.object(cli, "_fit_a") as fit:
            cli.main(self.args + ["A"])
            self.assertEqual(
                fit.call_args.args[1:],
                (load.return_value, weights.return_value, output, 12000),
            )
        refiner = torch.nn.Linear(2, 1)

        def fake_detail(model, data, prob, folder, examples, snapshot):
            self.assertTrue(callable(snapshot))
            self.assertEqual(
                (data, prob, folder, examples),
                (load.return_value, weights.return_value, self.root / "b", 18000),
            )
            torch.testing.assert_close(model.state_dict(), self.model.state_dict())
            with torch.no_grad():
                model.features.fill_(0.75)
            return refiner

        with (
            patch.object(cli.teacher_detail, "fit_detail", side_effect=fake_detail),
            patch.object(cli, "_preview") as preview,
        ):
            cli.main(
                self.args
                + [
                    "B",
                    "--output",
                    str(self.root / "b"),
                    "--preview",
                    "--resume",
                    str(output / "splats.safetensors"),
                ]
            )
            self.assertIs(preview.call_args.args[2], refiner)
        state = load_file(self.root / "b/splats.safetensors")
        self.model.load_state_dict(state, strict=True)
        self.assertTrue((self.model.features == 0.75).all())
        torch.testing.assert_close(
            load_file(self.root / "b/detail.safetensors"), refiner.state_dict()
        )

    @torch.no_grad()
    def test_views_and_visible_edge_error(self):
        closed, wide, mid = _frame(0, 1), _frame(1, 0), _frame(0.25, -1)
        data = {role: [mid] for role in cli.PHOTOS}
        data.update(
            idle_expr=[mid, wide, closed],
            speech=[closed, wide],
            turns=[mid, wide, closed],
        )
        views = dict(cli._views(self.model, data))
        for name, frame in (
            ("eyes_open", wide),
            ("mouth_open", wide),
            ("blink", closed),
            ("turn_min", mid),
            ("turn_max", closed),
        ):
            self.assertIs(views[name], frame)

        def render(model, vertices, k, w, h, features=True):
            rgb = torch.zeros(3, h, w)
            rgb[:, :, w // 2 :] = 1
            return (
                rgb,
                torch.ones(1, h, w),
                model.features[0].view(-1, 1, 1).expand(-1, h, w),
            )

        with patch.object(TriangleSplats, "forward", render):
            base = cli._loss(self.model, mid, torch.zeros(6, 1))
            detail = cli._loss(self.model, mid, torch.ones(6, 1))
            self.assertGreater(detail, base)
            cli._preview(self.model, data, None, self.root / "preview")
        with Image.open(self.root / "preview/eyes_open.png") as image:
            self.assertEqual(image.size, (10, 8))
            self.assertEqual(image.getpixel((9, 0)), (255, 255, 255))


if __name__ == "__main__":
    unittest.main()
