"""Use the offline worker image with a disposable tmpfs for synthetic fixtures."""

import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path

from avatar_package import seal_package, validate_package

PERSONA = "p_87ff"
MODELS = {
    "guava": {"version": "2.0+local", "sha256": "a" * 64, "license": "private"},
    "other": {"version": "v1", "sha256": "b" * 64, "license": "commercial-cleared"},
}
TENSORS = ("gaussians.safetensors", "refiner.safetensors")
OBJECTS = ("gestures.json", "calibration.json", "report.json")


def tensor(header, data=b"\x01\x02"):
    header += b" " * (-len(header) % 8)
    return len(header).to_bytes(8, "little") + header + data


class AvatarPackageTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "pkg"
        self.root.mkdir()
        self.manifest = self.root / "manifest.json"
        for name, shape in zip(TENSORS, ([2], [1, 2]), strict=True):
            entry = {"dtype": "U8", "shape": shape, "data_offsets": [0, 2]}
            (self.root / name).write_bytes(tensor(json.dumps({name: entry}).encode()))
        for name in OBJECTS:
            (self.root / name).write_bytes(b'{"approved":false}\n')

    def seal(self):
        return seal_package(self.root, PERSONA, "custom-rig", MODELS)

    def reject(self, manifest):
        self.manifest.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaises(ValueError):
            validate_package(self.root, PERSONA)

    def test_round_trip_and_exclusive_creation(self):
        m = self.seal()
        self.assertEqual(m, validate_package(self.root, PERSONA))
        self.assertEqual(m["models"], MODELS)
        self.assertEqual(m["rig"], "custom-rig")
        self.assertEqual(m["personaId"], PERSONA)
        self.assertEqual(m["version"], 1)
        self.assertTrue(m["generatorVersion"])
        self.assertEqual(
            m["files"],
            {
                name: hashlib.sha256((self.root / name).read_bytes()).hexdigest()
                for name in TENSORS + OBJECTS
            },
        )
        before = self.manifest.read_bytes()
        with self.assertRaises(ValueError):
            seal_package(self.root, PERSONA, "different", MODELS)
        self.assertEqual(self.manifest.read_bytes(), before)
        with self.assertRaises(ValueError):
            validate_package(self.root, PERSONA.upper())

    def test_all_five_digests_even_when_format_stays_valid(self):
        self.seal()
        for name in TENSORS + OBJECTS:
            path = self.root / name
            data = path.read_bytes()
            path.write_bytes(data[:-1] + (b"\x03" if name in TENSORS else b" "))
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "SHA-256"):
                validate_package(self.root, PERSONA)
            path.write_bytes(data)

    def test_manifest_is_closed_and_limits_cannot_be_raised(self):
        m = self.seal()
        for key in m:
            self.reject({k: v for k, v in m.items() if k != key})
        for patch in (
            {"version": True},
            {"version": 2},
            {"version": 1.0},
            {"approved": True},
            {"rig": "../x"},
            {"generatorVersion": ""},
            {"models": {}},
            {"files": {**m["files"], "../extra": "0" * 64}},
            {"files": {**m["files"], "report.json": "A" * 64}},
            {"limits": {**m["limits"], "maxJsonBytes": 2**40}},
        ):
            with self.subTest(patch=patch):
                self.reject(m | patch)
        data = json.dumps(m).encode()
        for bad in (
            b'{"version":1,' + data[1:],
            data + b" " * m["limits"]["maxManifestBytes"],
        ):
            self.manifest.write_bytes(bad)
            with self.assertRaises(ValueError):
                validate_package(self.root, PERSONA)

    def test_seal_rejects_invalid_provenance_without_writing(self):
        model = MODELS["guava"]
        for models in (
            None,
            {},
            {"../x": model},
            {"x": []},
            {str(i): model for i in range(65)},
        ):
            with self.assertRaises(ValueError):
                seal_package(self.root, PERSONA, "rig", models)
        for patch in (
            {"license": "public"},
            {"version": ""},
            {"sha256": "z" * 64},
            {"sha256": "a" * 64 + "\n"},
            {"path": "weights.pkl"},
        ):
            with self.assertRaises(ValueError):
                seal_package(self.root, PERSONA, "rig", {"x": model | patch})
        for bad in ("", "..", "p/x", "p\\x", "a@b.c", "x" * 129):
            with self.assertRaises(ValueError):
                seal_package(self.root, bad, "rig", MODELS)
        self.assertFalse(self.manifest.exists())

    def test_json_even_with_matching_hash(self):
        m = self.seal()
        for name in OBJECTS:
            for data in (
                b"[]",
                b'{"a":{"x":1,"\\u0078":2}}',
                b'{"x":[NaN]}',
                b'{"x":Infinity}',
                b'{"x":1e9999}',
                b'{"x":"\xff"}',
                b'{"x":"\\ud800"}',
                b'{"x":' + b"[" * 32 + b"]" * 32 + b"}",
                b"{}" + b" " * m["limits"]["maxJsonBytes"],
            ):
                with self.subTest(name=name, prefix=data[:32]):
                    (self.root / name).write_bytes(data)
                    m["files"][name] = hashlib.sha256(data).hexdigest()
                    self.reject(m)
            (self.root / name).write_bytes(b"{}")
            m["files"][name] = hashlib.sha256(b"{}").hexdigest()

    def test_tensor_even_with_matching_hash(self):
        m = self.seal()
        bad_offset = b'{"x":{"dtype":"U8","shape":[2],"data_offsets":[0,3]}}'
        duplicate = b'{"__metadata__":{"a":"1","a":"2"},"x":{"dtype":"U8","shape":[2],"data_offsets":[0,2]}}'
        for data in (
            b"\x80\x04N.",
            tensor(b"{}", b""),
            tensor(bad_offset),
            tensor(duplicate),
            (2**60).to_bytes(8, "little"),
        ):
            with self.subTest(data=data):
                (self.root / TENSORS[1]).write_bytes(data)
                m["files"][TENSORS[1]] = hashlib.sha256(data).hexdigest()
                self.reject(m)

    def test_bad_payload_never_creates_manifest(self):
        path = self.root / TENSORS[0]
        for data in (b"\x80\x04N.", b"", tensor(b'{"x":{}}')):
            path.write_bytes(data)
            with self.assertRaises(ValueError):
                self.seal()
            self.assertFalse(self.manifest.exists())

    def test_hidden_extra_missing_and_special_files(self):
        path = self.root / ".extra"
        path.touch()
        with self.assertRaises(ValueError):
            self.seal()
        path.unlink()
        self.seal()
        path.mkdir()
        with self.assertRaises(ValueError):
            validate_package(self.root, PERSONA)
        path.rmdir()
        path = self.root / "gestures.json"
        path.unlink()
        with self.assertRaises(ValueError):
            validate_package(self.root, PERSONA)
        os.mkfifo(path)
        with self.assertRaises(ValueError):
            validate_package(self.root, PERSONA)

    def test_paths_and_links_even_to_identical_files(self):
        alias = self.root.parent / "alias"
        alias.symlink_to(self.root, target_is_directory=True)
        for root in (alias, self.root / ".." / "pkg"):
            with self.assertRaises(ValueError):
                seal_package(root, PERSONA, "rig", MODELS)
        self.seal()
        for name in ("manifest.json", *TENSORS, *OBJECTS):
            path = self.root / name
            outside = self.root.parent / name
            path.rename(outside)
            for link in (path.symlink_to, path.hardlink_to):
                link(outside)
                with self.subTest(name=name, link=link), self.assertRaises(ValueError):
                    validate_package(self.root, PERSONA)
                path.unlink()
            outside.rename(path)
