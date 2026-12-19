import hashlib
import stat
import subprocess
import sys
import unittest
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory
from types import MappingProxyType
from unittest.mock import patch

import prepare_models as models


class PrepareModelsHelpTest(unittest.TestCase):
    def test_help_discloses_bundled_vposer_license(self):
        help_text = subprocess.check_output(
            [sys.executable, "-B", models.__file__, "--help"], text=True
        )
        text = " ".join(help_text.split())
        self.assertIn("tracker.zip includes VPoser (vposer_v1_0 and V02_05)", text)
        self.assertIn("MPG) license", text)
        self.assertIn("no commercial rights", text)
        self.assertEqual(models.MODELS["tracker"]["license"], "private")


class PrepareModelsTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.source = self.root / "source"
        self.target = self.root / "new"
        (self.source / "mask2former").mkdir(parents=True)
        self.archive(
            "guava-source.zip", "GUAVA-rev/", "GUAVA-rev/assets/", "GUAVA-rev/main.py"
        )
        self.archive("tracker-source.zip", "Tracker-rev/track.py")
        self.archive("dinov2-source.zip", "Dino-rev/hubconf.py")
        self.archive("guava.zip", "checkpoints/", "checkpoints/best_160000.pt")
        self.archive("tracker.zip", "pretrained/weights/x=1.ckpt")
        self.archive(
            "FLAME2020.zip", "FLAME2020/generic_model.pkl", "FLAME2020/male_model.pkl"
        )
        for name in models.SHA256:
            if not name.endswith(".zip"):
                (self.source / name).write_bytes(name.encode())

    def archive(self, name, *entries):
        with zipfile.ZipFile(self.source / name, "w", zipfile.ZIP_DEFLATED) as archive:
            for entry in entries:
                data = (
                    b""
                    if isinstance(entry, zipfile.ZipInfo) or entry.endswith("/")
                    else entry.encode()
                )
                archive.writestr(entry, data)

    def pin(self):
        pins = {
            name: hashlib.sha256((self.source / name).read_bytes()).hexdigest()
            for name in models.SHA256
        }
        self.enterContext(patch.object(models, "SHA256", MappingProxyType(pins)))

    def reject(self, error=ValueError):
        with self.assertRaises(error):
            models.prepare_models(self.source, self.target)
        self.assertFalse(self.target.exists())

    def test_exact_layout_and_opaque_payloads(self):
        self.pin()
        expected = {
            "guava/main.py": "GUAVA-rev/main.py",
            "tracker/track.py": "Tracker-rev/track.py",
            "guava/assets/GUAVA/checkpoints/best_160000.pt": "checkpoints/best_160000.pt",
            "tracker/pretrained/weights/x=1.ckpt": "pretrained/weights/x=1.ckpt",
            "hub/facebookresearch_dinov2_main/hubconf.py": "Dino-rev/hubconf.py",
            "hub/checkpoints/dinov2_vitb14_pretrain.pth": "dinov2_vitb14_pretrain.pth",
            "hub/checkpoints/resnet50-0676ba61.pth": "resnet50-0676ba61.pth",
            "mask2former/config.json": "mask2former/config.json",
            "mask2former/model.safetensors": "mask2former/model.safetensors",
            "rvm_mobilenetv3_fp32.onnx": "rvm_mobilenetv3_fp32.onnx",
        }
        for base in ("guava/assets", "tracker/assets"):
            expected[f"{base}/SMPLX/SMPLX_NEUTRAL_2020.npz"] = "SMPLX_NEUTRAL_2020.npz"
            expected[f"{base}/FLAME/FLAME2020/generic_model.pkl"] = (
                "FLAME2020/generic_model.pkl"
            )
            expected[f"{base}/SMPLX/flame_generic_model.pkl"] = (
                "FLAME2020/generic_model.pkl"
            )
        size = models.prepare_models(self.source, self.target)
        actual = {
            p.relative_to(self.target).as_posix(): p.read_bytes().decode()
            for p in self.target.rglob("*")
            if p.is_file()
        }
        self.assertEqual(expected, actual)
        self.assertEqual(size, sum(map(len, expected.values())))
        self.assertEqual(set(self.root.iterdir()), {self.source, self.target})

    def test_training_pins_match_fetch_vision_and_stay_out_of_manifest(self):
        script = Path(models.__file__).with_name("fetch-vision.ps1").read_text("utf-8")
        self.assertEqual(
            set(models.TRAINING_ASSETS), {"vgg16-397923af.pth", "lpips-vgg-v0.1.pth"}
        )
        self.assertTrue(models.SHA256.keys().isdisjoint(models.TRAINING_ASSETS))
        for name, (size, digest) in models.TRAINING_ASSETS.items():
            entry = script.split(f"Name = '{name}'", 1)[1].split("}", 1)[0]
            self.assertIn(f"Size = {size}", entry)
            self.assertIn(f"Hash = '{digest}'", entry)
            self.assertNotIn(digest, {m["sha256"] for m in models.MODELS.values()})

    def pin_training(self):
        self.pin()
        assets = {}
        for name in models.TRAINING_ASSETS:
            data = name.encode()
            (self.source / name).write_bytes(data)
            assets[name] = (len(data), hashlib.sha256(data).hexdigest())
        self.enterContext(patch.object(models, "TRAINING_ASSETS", assets))

    def test_training_pair_is_copied_to_hub_checkpoints(self):
        self.pin_training()
        size = models.prepare_models(self.source, self.target)
        for name in models.TRAINING_ASSETS:
            self.assertEqual(
                (self.target / "hub/checkpoints" / name).read_bytes(), name.encode()
            )
        self.assertEqual(
            size, sum(p.stat().st_size for p in self.target.rglob("*") if p.is_file())
        )

    def test_incomplete_or_invalid_training_pair_rejected_before_zip(self):
        self.pin_training()
        with patch.object(models, "_archive_plan", side_effect=AssertionError):
            for name in models.TRAINING_ASSETS:
                with self.subTest(name=name):
                    path = self.source / name
                    path.unlink()
                    self.reject()
                    path.write_bytes(b"x")
                    with self.assertRaisesRegex(ValueError, "Size mismatch"):
                        models.prepare_models(self.source, self.target)
                    path.write_bytes(b"x" * len(name))
                    with self.assertRaisesRegex(ValueError, "SHA-256"):
                        models.prepare_models(self.source, self.target)
                    path.write_bytes(name.encode())
        self.assertFalse(self.target.exists())

    def test_all_hashes_checked_before_first_zip(self):
        with self.assertRaises(TypeError):
            models.SHA256["extra"] = "bad"
        self.pin()
        with patch.object(models, "_archive_plan", side_effect=AssertionError):
            for name in models.SHA256:
                with self.subTest(name=name):
                    path = self.source / name
                    original = path.read_bytes()
                    path.write_bytes(b"broken")
                    with self.assertRaisesRegex(ValueError, "SHA-256"):
                        models.prepare_models(self.source, self.target)
                    path.write_bytes(original)
        self.assertFalse(self.target.exists())

    def test_inventory_and_hardlinks(self):
        self.pin()
        model = self.source / "mask2former/config.json"
        extra = self.root / "copy"
        extra.hardlink_to(model)
        self.reject()
        extra.unlink()
        model.rename(self.source / "mask2former/other")
        self.reject()

    def test_never_merge_or_write_into_source(self):
        self.pin()
        self.target.mkdir()
        marker = self.target / "keep"
        marker.write_bytes(b"untouched")
        for path in (self.target, marker, self.source / "new"):
            with self.assertRaises(FileExistsError):
                models.prepare_models(self.source, path)
        self.assertEqual(marker.read_bytes(), b"untouched")
        self.assertEqual(list(self.target.iterdir()), [marker])

    def test_unsafe_names_and_collisions(self):
        for path in (
            "../escape",
            "/absolute",
            "C:/file",
            r"\\host\share",
            r"dir\file",
            "x/../y",
            "x/./y",
            "x//y",
            "x/file:stream",
            "x/NUL.txt",
            "x/foo.",
            "x/dir /file",
            "x/MAIN.py",
            "other/file",
        ):
            with self.subTest(path=path):
                self.archive("guava-source.zip", "x/main.py", path)
                self.pin()
                self.reject()

    def test_no_links_even_in_skipped_flame_entries(self):
        for attr in (
            stat.S_IFLNK << 16,
            stat.S_IFIFO << 16,
            stat.FILE_ATTRIBUTE_REPARSE_POINT,
        ):
            info = zipfile.ZipInfo("FLAME2020/link")
            info.external_attr = attr
            self.archive("FLAME2020.zip", "FLAME2020/generic_model.pkl", info)
            self.pin()
            self.reject()

    def test_limits_and_weight_root(self):
        self.pin()
        for limit in ("MAX_FILE", "MAX_TOTAL", "MAX_ENTRIES"):
            with self.subTest(limit=limit), patch.object(models, limit, 1):
                self.reject()
        self.archive("tracker.zip", "elsewhere/model")
        self.pin()
        self.reject()

    def test_cross_archive_conflict_leaves_no_partial_tree(self):
        self.archive("tracker-source.zip", "root/pretrained/weights/x=1.ckpt")
        self.pin()
        self.reject(FileExistsError)
        self.assertEqual(list(self.root.iterdir()), [self.source])

    def test_change_after_verification_is_not_published(self):
        self.pin()
        plan = models._plan

        def changed(files, stack):
            yield from plan(files, stack)
            path = self.source / "mask2former/config.json"
            path.write_bytes(b"x" * path.stat().st_size)

        with patch.object(models, "_plan", changed):
            self.reject()
        self.assertEqual(list(self.root.iterdir()), [self.source])

    def test_corrupt_zip_does_not_publish(self):
        path = self.source / "tracker.zip"
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("pretrained/test", b"before")
        path.write_bytes(path.read_bytes().replace(b"before", b"broken"))
        self.pin()
        self.reject(zipfile.BadZipFile)
        self.assertEqual(list(self.root.iterdir()), [self.source])
