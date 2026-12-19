import hashlib
import json
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import survey


class SurveyTest(unittest.TestCase):
    def setUp(self):
        # Inherit the Windows sandbox ACL, as in test_capture.
        self.root = Path(tempfile.gettempdir()) / f"survey-{uuid4()}"
        self.root.mkdir()
        self.addCleanup(shutil.rmtree, self.root)

    def ffmpeg(self, *args):
        return subprocess.run(
            ["ffmpeg", "-v", "error", "-nostdin", *args],
            cwd=self.root,
            check=True,
            stdout=subprocess.PIPE,
            timeout=20,
        ).stdout

    def test_remux_and_silent_copy_count_once(self):
        self.ffmpeg(
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=64x48:r=25:d=1",
            "-f",
            "lavfi",
            "-i",
            "sine=d=1",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            "a.mp4",
        )
        self.ffmpeg("-i", "a.mp4", "-c", "copy", "b.mov")
        self.ffmpeg("-i", "a.mp4", "-c", "copy", "-an", "c.mov")
        self.ffmpeg(
            "-f", "lavfi", "-i", "color=s=64x48:r=30:d=1", "-c:v", "libvpx", "d.webm"
        )

        report = survey.survey(self.root)
        first, other = report["clips"]
        remux, silent = report["duplicates"]
        self.assertEqual(first["file"], "a.mp4")
        self.assertEqual(other["file"], "d.webm")
        self.assertNotEqual(first["videoSha256"], other["videoSha256"])
        self.assertEqual(
            first["sha256"],
            hashlib.sha256((self.root / "a.mp4").read_bytes()).hexdigest(),
        )
        self.assertEqual(
            first["warnings"],
            ["duration_outside_16_22s", "below_720p", "fps_outside_24_or_29_31"],
        )
        for copy in (remux, silent):
            self.assertNotEqual(first["sha256"], copy["sha256"])
            self.assertEqual(copy["duplicateOf"], "a.mp4")
            self.assertEqual(copy["videoSha256"], first["videoSha256"])
        self.assertEqual(first["audioSha256"], remux["audioSha256"])
        self.assertTrue(first["hasAudio"])
        self.assertFalse(silent["hasAudio"])
        self.assertIsNone(silent["audioSha256"])
        self.assertIn("missing_audio", silent["warnings"])
        for key, stream, fmt in (
            ("videoSha256", "0:v", "rawvideo"),
            ("audioSha256", "0:a", "f32le"),
        ):
            raw = self.ffmpeg("-i", "a.mp4", "-map", stream, "-f", fmt, "pipe:1")
            self.assertEqual(first[key], hashlib.sha256(raw).hexdigest())

    def test_cli_photos_and_no_recursion(self):
        names = ["a.JPG", "b.png", "c.webp"]
        for name in names:
            self.ffmpeg("-f", "lavfi", "-i", "color=s=48x32", "-frames:v", "1", name)
        (self.root / "sub").mkdir()
        (self.root / "sub" / "hidden.mp4").touch()
        (self.root / "ignored.txt").touch()
        result = subprocess.run(
            [sys.executable, "-B", survey.__file__, self.root],
            check=True,
            capture_output=True,
            timeout=30,
        )
        self.assertEqual(result.stderr, b"")
        self.assertEqual(
            json.loads(result.stdout),
            {
                "clips": [],
                "duplicates": [],
                "photos": [
                    {
                        "file": name,
                        "width": 48,
                        "height": 32,
                        "sha256": hashlib.sha256(
                            (self.root / name).read_bytes()
                        ).hexdigest(),
                    }
                    for name in names
                ],
            },
        )

    def test_limits_and_links_before_probe(self):
        path = self.root / "a.mp4"
        path.write_bytes(b"x")
        with patch("survey.subprocess.run") as run:
            for mode, attrs in (
                (stat.S_IFLNK, 0),
                (stat.S_IFDIR, stat.FILE_ATTRIBUTE_REPARSE_POINT),
            ):
                info = SimpleNamespace(st_mode=mode, st_file_attributes=attrs)
                with (
                    patch.object(Path, "lstat", return_value=info),
                    self.assertRaisesRegex(ValueError, "Links"),
                ):
                    survey.survey(self.root)
            (self.root / "link").hardlink_to(path)
            with self.assertRaisesRegex(ValueError, "hard links"):
                survey.survey(self.root)
            for i in range(survey._MAX_FILES):
                (self.root / f"{i}.jpg").touch()
            with self.assertRaisesRegex(ValueError, "at most"):
                survey.survey(self.root)
            run.assert_not_called()

    def test_fd_boundaries_and_streamhash_v1(self):
        (self.root / "a.mov").write_bytes(b"x")
        video = {"codec_type": "video", "width": 720, "height": 1280}
        data = {
            "streams": [video, {"codec_type": "audio"}],
            "format": {"duration": "18"},
        }
        valid = f"0,v,SHA256={'a' * 64}\n1,a,SHA256={'b' * 64}\nout_time_us=18000000\n"
        output = valid

        def run(args, *, stdin, timeout, check, capture_output):
            self.assertTrue(check and capture_output and 0 < timeout <= 180)
            self.assertEqual(args[args.index("-i") + 1], "fd:")
            self.assertEqual(args[args.index("-protocol_whitelist") + 1], "fd")
            self.assertNotIn(str(stdin.name), args)
            self.assertTrue(stdin.seekable())
            self.assertEqual(stdin.read(), b"x")
            result = json.dumps(data) if args[0] == "ffprobe" else output
            return subprocess.CompletedProcess(args, 0, result.encode(), b"")

        with patch("survey.subprocess.run", side_effect=run) as calls:
            for duration, rate, fps in (
                ("16", "30/1", 30),
                ("17", "24/1", 24),
                ("18", "24/1", 24),
                ("20", "24000/1001", 24000 / 1001),
                ("20", "30/1", 30),
                ("18", "29/1", 29),
                ("22", "31/1", 31),
                ("20", "30000/1001", 30000 / 1001),
            ):
                video.update(duration=duration, avg_frame_rate=rate)
                (clip,) = survey.survey(self.root)["clips"]
                self.assertEqual(clip["warnings"], [])
                self.assertEqual(clip["fps"], fps)
                self.assertEqual(clip["durationSeconds"], float(duration))
                self.assertEqual(clip["audioSha256"], "b" * 64)
            video.update(width=1280, height=720, avg_frame_rate="25/1")
            (clip,) = survey.survey(self.root)["clips"]
            self.assertEqual(clip["warnings"], ["fps_outside_24_or_29_31"])
            for output in (
                "out_time_us=20000000\n",
                valid.replace("18000000", "61000000"),
            ):
                with self.assertRaises(ValueError):
                    survey.survey(self.root)
            for duration in ("nan", "0", "61"):
                video["duration"] = duration
                calls.reset_mock()
                with self.assertRaises(ValueError):
                    survey.survey(self.root)
                self.assertEqual(calls.call_count, 1)
