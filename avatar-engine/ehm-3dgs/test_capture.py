import hashlib
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from capture import CHEST_UP, LEARNING, inspect_capture, learning_roles


class CaptureTest(unittest.TestCase):
    def setUp(self):
        # Inherit the Windows sandbox ACL. TemporaryDirectory's 0700 denies the test process.
        self.root = Path(tempfile.gettempdir()) / f"capture-{uuid4()}"
        self.root.mkdir()
        self.addCleanup(shutil.rmtree, self.root)
        self.manifest = self.root / "capture.json"
        slots = ("speech", "turns", "gesturesA", "gesturesB", "holdout")
        self.clips = {slot: f"{slot}.mp4" for slot in slots}
        self.photos = [f"Bild {i}.jpg" for i in range(6)]
        for name in [*self.clips.values(), *self.photos]:
            (self.root / name).write_bytes(name.encode())
        self.video = {
            "codec_type": "video",
            "width": 1920,
            "height": 1080,
            "avg_frame_rate": "30000/1001",
        }
        self.holdout = {"nb_read_frames": "600"}
        self.photo = {
            "codec_type": "video",
            "width": 900,
            "height": 1200,
            "nb_read_frames": "1",
        }
        self.frames = []
        self.audio = {"speech.mp4", "holdout.mp4"}
        self.run = self.enterContext(
            patch("capture.subprocess.run", side_effect=self.probe)
        )

    def probe(self, args, *, stdin, timeout, check, capture_output):
        self.assertTrue(check and capture_output and 0 < timeout <= 30)
        self.assertEqual(args[args.index("-protocol_whitelist") + 1], "fd")
        self.assertEqual(args[-1], "fd:")
        self.assertEqual(stdin.tell(), 0)
        name = Path(stdin.name).name
        entries = args[args.index("-show_entries") + 1]
        self.assertIn("stream_side_data=rotation", entries)
        if name.endswith(".jpg"):
            self.assertIn("-count_frames", args)
            self.assertIn("frame_tags=Orientation", entries)
            data = {"streams": [self.photo], "frames": self.frames}
        else:
            self.assertNotIn("frame_tags", entries)
            data = {"streams": [self.video], "format": {"duration": "20.02"}}
            if name == "holdout.mp4":
                self.assertIn("-count_frames", args)
                data["streams"][0] = self.video | self.holdout
            if name in self.audio:
                data["streams"].append({"codec_type": "audio"})
        return subprocess.CompletedProcess(args, 0, json.dumps(data).encode(), b"")

    def inspect(self, *, draft=False, with_hands=None, **changes):
        data = {"version": 1, "clips": self.clips, "photos": self.photos, **changes}
        self.manifest.write_text(json.dumps(data), encoding="utf-8")
        return inspect_capture(self.root, draft=draft, with_hands=with_hands)

    def test_chest_up_and_legacy_roles(self):
        clips = {
            name: name + ".mp4" for name in ("holdout", "idle_expr", "turns", "speech")
        }
        (self.root / "idle_expr.mp4").write_bytes(b"idle")
        for w, h in ((1280, 720), (720, 1280)):
            self.video.update(width=w, height=h)
            report = self.inspect(clips=clips)
            self.assertEqual(tuple(report["clips"]), (*CHEST_UP, "holdout"))
            self.assertEqual(learning_roles(report), ("speech", "turns", "idle_expr"))
            self.assertEqual(report["clips"]["idle_expr"]["width"], w)
            self.assertEqual(self.inspect(clips=clips, with_hands=False), report)
        self.assertEqual(learning_roles(self.inspect(with_hands=True)), LEARNING)
        self.run.reset_mock()
        for roles, mode in (
            (clips, True),
            (self.clips, False),
            (clips | self.clips, None),
        ):
            with self.assertRaises(ValueError):
                self.inspect(clips=roles, with_hands=mode)
        self.run.assert_not_called()

    def test_orientation_must_be_baked_into_pixels(self):
        for draft in (False, True):
            for change in (
                {"tags": {"rotate": "90"}},
                {"side_data_list": [{"rotation": -90}]},
            ):
                with (
                    patch.dict(self.video, change),
                    self.assertRaisesRegex(ValueError, "rotation"),
                ):
                    self.inspect(draft=draft)
        self.video["side_data_list"] = [{"rotation": 0}]
        self.frames = [{"tags": {"Orientation": "1"}}]
        self.inspect()
        for frame in (
            {"tags": {"Orientation": "6"}},
            {"side_data_list": [{"rotation": 180}]},
            {
                "side_data_list": [
                    {"rotation": 0, "displaymatrix": "0: 65536 0 0\n1: 0 -65536 0"}
                ]
            },
        ):
            self.frames = [frame]
            with self.assertRaisesRegex(ValueError, r"photos\[0\]"):
                self.inspect()

    def test_native_frame_rates(self):
        self.video.update(width=1280, height=720)
        for rate, fps in (
            ("2397/100", 23.97),
            ("24000/1001", 24000 / 1001),
            ("24/1", 24),
            ("2403/100", 24.03),
            ("30/1", 30),
        ):
            with self.subTest(rate=rate):
                self.video["avg_frame_rate"] = rate
                self.assertEqual(self.inspect()["clips"]["holdout"]["fps"], fps)

    def test_regular_holdout_frame_minimum(self):
        self.holdout.update(avg_frame_rate="24/1")
        for seconds, frames in ((16, 384), (17, 408), (22, 528)):
            self.holdout.update(duration=str(seconds), nb_read_frames=str(frames))
            self.assertEqual(
                self.inspect()["clips"]["holdout"]["durationSeconds"], seconds
            )
        for seconds in ("15.99", "22.01"):
            self.holdout.update(duration=seconds)
            with self.assertRaisesRegex(ValueError, "holdout: .*16–22"):
                self.inspect()
        self.holdout.update(duration="17", nb_frames="408", nb_read_frames="383")
        with self.assertRaisesRegex(ValueError, "holdout: .*384"):
            self.inspect()
        del self.holdout["nb_read_frames"]
        with self.assertRaisesRegex(ValueError, "holdout: .*384"):
            self.inspect()

    def test_draft_frame_limits(self):
        self.video.update(width=640, height=360, duration="12", avg_frame_rate="60/1")
        self.inspect(draft=True)
        for change in ({"duration": "13"}, {"nb_frames": "721"}):
            with (
                patch.dict(self.video, change),
                self.assertRaisesRegex(ValueError, "720"),
            ):
                self.inspect(draft=True)
        self.holdout["nb_read_frames"] = "384"
        self.inspect(draft=True)
        self.holdout["nb_read_frames"] = "383"
        with self.assertRaisesRegex(ValueError, "holdout"):
            self.inspect(draft=True)
        self.video["nb_frames"] = "3"
        with self.assertRaisesRegex(ValueError, "speech"):
            self.inspect(draft=True)

    def test_metadata_and_order(self):
        for count in (4, 5, 6):
            report = self.inspect(photos=self.photos[:count])
            self.assertEqual(report["version"], 1)
            self.assertEqual(report["clips"].keys(), self.clips.keys())
            self.assertEqual([p["file"] for p in report["photos"]], self.photos[:count])
            self.assertEqual(report["photos"][0]["height"], 1200)
            self.assertFalse(report["clips"]["turns"]["hasAudio"])
            self.assertEqual(
                report["clips"]["holdout"],
                {
                    "file": "holdout.mp4",
                    "sha256": hashlib.sha256(b"holdout.mp4").hexdigest(),
                    "width": 1920,
                    "height": 1080,
                    "durationSeconds": 20.02,
                    "fps": 30000 / 1001,
                    "hasAudio": True,
                },
            )

    def test_closed_manifest(self):
        for changes in (
            {"version": True},
            {"version": 2},
            {"extra": 0},
            {"photos": "abcd"},
            {"photos": self.photos[:3]},
            {"photos": self.photos + ["7.jpg"]},
            {"clips": dict(list(self.clips.items())[:-1])},
            {"clips": dict(self.clips, extra="x")},
        ):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.inspect(**changes)
        self.manifest.write_text('{"version":1,"version":1}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "Duplicate JSON"):
            inspect_capture(self.root)
        for raw in ("{", " " * 65537):
            self.manifest.write_text(raw, encoding="utf-8")
            with self.assertRaises(ValueError):
                inspect_capture(self.root)
        self.run.assert_not_called()

    def test_paths_and_hardlinks(self):
        for name in (
            None,
            "",
            "..",
            "./speech.mp4",
            r"..\x",
            "/x",
            r"C:\x",
            r"\\host\x",
            "x:stream",
            "NUL.mp4",
            "speech.mp4.",
            "speech.mp4 ",
            "a\0b",
        ):
            with (
                self.subTest(name=name),
                self.assertRaisesRegex(ValueError, "filename"),
            ):
                self.inspect(clips=dict(self.clips, speech=name))
        (self.root / "alias").hardlink_to(self.root / "speech.mp4")
        with self.assertRaisesRegex(ValueError, "hard links"):
            self.inspect()
        self.run.assert_not_called()

    def test_links_on_manifest_and_media(self):
        try:
            self.manifest.symlink_to(self.root / "speech.mp4")
        except OSError as error:
            self.skipTest(str(error))
        with self.assertRaisesRegex(ValueError, "Links"):
            inspect_capture(self.root)
        self.manifest.unlink()
        (self.root / "alias.mp4").symlink_to(self.root / "speech.mp4")
        with self.assertRaisesRegex(ValueError, "Links"):
            self.inspect(clips=dict(self.clips, speech="alias.mp4"))
        self.run.assert_not_called()

    def test_duplicates_across_all_inputs(self):
        for target in ("holdout.mp4", self.photos[-1]):
            path = self.root / target
            path.write_bytes(b"speech.mp4")
            with self.assertRaisesRegex(ValueError, "Duplicate"):
                self.inspect()
            path.write_bytes(target.encode())
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            self.inspect(photos=[self.photos[0]] * 4)

    def test_clip_limits_and_audio(self):
        for change in (
            {"duration": "17.9"},
            {"duration": "22.1"},
            {"duration": "nan"},
            {"width": 1279},
            {"height": 719},
            {"avg_frame_rate": "0/0"},
            {"avg_frame_rate": "2396/100"},
            {"avg_frame_rate": "2404/100"},
            {"avg_frame_rate": "25/1"},
            {"avg_frame_rate": "60/1"},
            {"disposition": {"attached_pic": 1}},
        ):
            with (
                self.subTest(change=change),
                patch.dict(self.video, change),
                self.assertRaises(ValueError),
            ):
                self.inspect()
        for name in self.audio.copy():
            self.audio.remove(name)
            with self.assertRaisesRegex(
                ValueError, f"{Path(name).stem}: Missing audio"
            ):
                self.inspect()
            self.audio.add(name)

    def test_photo_requires_one_decoded_frame(self):
        for count in (None, "0", "2"):
            self.photo["nb_read_frames"] = count
            with self.assertRaisesRegex(ValueError, r"photos\[0\].*decoded"):
                self.inspect()

    def test_probe_errors(self):
        for error in (
            FileNotFoundError(),
            subprocess.TimeoutExpired("ffprobe", 15),
            subprocess.CalledProcessError(1, "ffprobe"),
        ):
            self.run.side_effect = error
            with self.assertRaises(ValueError):
                self.inspect()
        self.run.side_effect = None
        for output in (b"{}", b"invalid", b'{"streams":null}'):
            self.run.return_value = subprocess.CompletedProcess([], 0, output, b"")
            with self.assertRaises(ValueError):
                self.inspect()
