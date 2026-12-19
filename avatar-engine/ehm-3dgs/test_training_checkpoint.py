"""CPU-only checkpoint round trips and rejection of malformed inputs."""

import json
import math
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import torch
import training_checkpoint as checkpoint
from safetensors import safe_open
from safetensors.torch import save
from training_checkpoint import read_checkpoint, save_checkpoint


class TrainingCheckpointTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.gettempdir()) / uuid4().hex
        self.root.mkdir()
        self.addCleanup(shutil.rmtree, self.root)
        self.path = self.root / "resume.safetensors"

    def test_training_state(self):
        param = torch.nn.Parameter(torch.ones(2))
        opt = torch.optim.Adam([param], lr=0.01)
        scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(opt, 20)
        param.grad = torch.tensor([2.0, -1.0])
        opt.step()
        scheduler.step()
        rng = torch.Generator().manual_seed(7)
        state = {
            "step": 2000,
            "optimizer": opt.state_dict(),
            "scheduler": scheduler.state_dict(),
            "rng": rng.get_state(),
        }
        save_checkpoint(self.path, "run-1", state)
        with safe_open(str(self.path), framework="pt", device="cpu") as file:
            self.assertEqual(file.metadata()["binding"], "run-1")
            self.assertTrue(file.keys())
        result = read_checkpoint(self.path, "run-1")
        self.assertEqual(result["step"], 2000)
        self.assertEqual(result["rng"].dtype, torch.uint8)
        restored = torch.Generator().set_state(result["rng"])
        self.assertTrue(
            torch.equal(torch.rand(8, generator=rng), torch.rand(8, generator=restored))
        )
        self.assertIsInstance(result["optimizer"]["param_groups"][0]["betas"], tuple)
        self.assertEqual(result["optimizer"]["state"][0]["step"].shape, ())
        other = torch.optim.Adam([torch.zeros(2)])
        later = torch.optim.lr_scheduler.CosineAnnealingLR(other, 20)
        later.load_state_dict(result["scheduler"])
        other.load_state_dict(result["optimizer"])
        self.assertEqual(later.state_dict(), scheduler.state_dict())
        torch.testing.assert_close(other.state_dict(), opt.state_dict(), rtol=0, atol=0)

    def test_keys_containers_and_tensor_views(self):
        layer = torch.nn.Linear(3, 2, dtype=torch.bfloat16)
        state = {
            0: ("ü", True, None, [1.25, -5, (), {}, []]),
            "0": {"tensor": "0", "tuple": [], "dict": None},
            "model": layer.state_dict(),
            "view": layer.weight.T,
            "empty": torch.empty(2, 0, 3),
            "mask": torch.tensor([True, False]),
        }
        save_checkpoint(self.path, "a", state)
        with torch.device("meta"):
            result = read_checkpoint(self.path, "a")
        self.assertEqual(result[0], state[0])
        self.assertIs(result[0][1], True)
        self.assertEqual(result["0"], state["0"])
        self.assertFalse(result["view"].requires_grad)
        for key in ("model", "view", "empty", "mask"):
            torch.testing.assert_close(result[key], state[key], rtol=0, atol=0)
        layer.load_state_dict(result["model"])

    def test_atomic_replacement_and_failure_cleanup(self):
        save_checkpoint(self.path, "a", {"step": 1})
        original = self.path.read_bytes()
        for call in ("fsync", "replace"):
            with (
                patch.object(os, call, side_effect=OSError("interrupted")),
                self.assertRaises(ValueError),
            ):
                save_checkpoint(self.path, "a", {"step": 2})
            self.assertEqual(self.path.read_bytes(), original)
            self.assertEqual(list(self.root.iterdir()), [self.path])
        save_checkpoint(self.path, "a", {})
        self.assertEqual(read_checkpoint(self.path, "a"), {})
        self.assertEqual(list(self.root.iterdir()), [self.path])

    def test_bad_state_and_binding(self):
        cycle = []
        cycle.append(cycle)
        for value in (
            object(),
            b"x",
            {True: 1},
            {1.5: 1},
            math.nan,
            math.inf,
            torch.tensor(-math.inf),
            cycle,
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                save_checkpoint(self.path, "a", {"x": value})
        for binding in (None, 1, "", " "):
            with self.assertRaises(ValueError):
                save_checkpoint(self.path, binding, {})
        with self.assertRaises(TypeError):
            save_checkpoint(self.path, "a", [])
        self.assertFalse(self.path.exists())
        save_checkpoint(self.path, "a", {})
        with self.assertRaisesRegex(ValueError, "binding"):
            read_checkpoint(self.path, "b")

    def test_file_limit_includes_header(self):
        save_checkpoint(self.path, "a", {"x": torch.zeros(4)})
        size = self.path.stat().st_size
        self.assertEqual(checkpoint._MAX_BYTES, 3 * 1024**3)
        with patch.object(checkpoint, "_MAX_BYTES", size):
            read_checkpoint(self.path, "a")
        with patch.object(checkpoint, "_MAX_BYTES", size - 1):
            with self.assertRaises(ValueError):
                read_checkpoint(self.path, "a")
            with self.assertRaises(ValueError):
                save_checkpoint(self.path, "a", {"x": torch.zeros(4)})
            with self.assertRaises(ValueError):
                save_checkpoint(self.path, "a", {"x": torch.zeros(1).expand(size)})
        read_checkpoint(self.path, "a")

    def test_invalid_files_and_tensor_values(self):
        save_checkpoint(self.path, "a", {"x": torch.tensor(1.0)})
        data = self.path.read_bytes()
        for bad in (
            b"",
            b"invalid",
            data[:-1],
            data + b"x",
            b"\xff" * 8,
            data.replace(b'"shape":[]', b'"shape":{}'),
            data[:-4] + b"\x00\x00\x80\x7f",
            save({"0": torch.tensor(1)}),
        ):
            self.path.write_bytes(bad)
            with self.assertRaises(ValueError):
                read_checkpoint(self.path, "a")

    def test_invalid_tree_and_tensor_references(self):
        save_checkpoint(self.path, "a", {})
        with safe_open(str(self.path), framework="pt") as file:
            meta = file.metadata()
        ref = {"tensor": "0"}
        for tree in (
            '{"dict":[],"dict":[["x",{"tensor":"0"}]]}',
            '{"dict":[["n",1e999],["x",{"tensor":"0"}]]}',
            '{"dict":[["n",NaN],["x",{"tensor":"0"}]]}',
            json.dumps(ref),
            json.dumps({"dict": []}),
            json.dumps({"dict": [[1, ref], [1, 2]]}),
            json.dumps({"dict": [[True, ref]]}),
            json.dumps({"dict": [["x", [ref, ref]]]}),
            json.dumps({"dict": [["x", {"tensor": "1"}]]}),
            json.dumps({"dict": [["x", {"unknown": ref}]]}),
            json.dumps({"dict": [["x", ref, None]]}),
        ):
            self.path.write_bytes(
                save({"0": torch.tensor(1)}, metadata={**meta, "state": tree})
            )
            with self.subTest(tree=tree), self.assertRaises(ValueError):
                read_checkpoint(self.path, "a")

    def check_link(self, alias):
        with self.assertRaises(ValueError):
            read_checkpoint(alias, "a")
        with self.assertRaises(ValueError):
            save_checkpoint(alias, "a", {})
        self.assertEqual(read_checkpoint(self.path, "a"), {"step": 1})

    def test_symlinks(self):
        save_checkpoint(self.path, "a", {"step": 1})
        alias = self.root / "alias"
        try:
            alias.symlink_to(self.path)
        except OSError as exc:
            if getattr(exc, "winerror", None) == 1314:
                self.skipTest("Windows symlink privilege unavailable")
            raise
        self.check_link(alias)
        alias.unlink()
        alias.symlink_to(self.root / "missing")
        with self.assertRaises(ValueError):
            save_checkpoint(alias, "a", {})
        alias.unlink()
        alias.symlink_to(self.root, target_is_directory=True)
        self.check_link(alias / self.path.name)

    def test_hardlinks_and_directories(self):
        save_checkpoint(self.path, "a", {"step": 1})
        alias = self.root / "alias"
        alias.hardlink_to(self.path)
        with self.assertRaises(ValueError):
            read_checkpoint(alias, "a")
        with self.assertRaises(ValueError):
            save_checkpoint(alias, "a", {})
        alias.unlink()
        self.check_link(self.root)
