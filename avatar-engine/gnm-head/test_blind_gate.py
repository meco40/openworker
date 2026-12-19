import hashlib
import json
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import torch
from blind_gate import (
    STUDIO_FRAMES,
    _check_media,
    _encoder,
    _preview,
    _rvm_mask,
    _splats,
    _summary,
)
from triangle_splats import TriangleSplats


class BlindGateTest(unittest.TestCase):
    @patch("learning_pack._media")
    def test_decoded_frames_and_cadence_override_container_claims(self, media):
        self.assertEqual(STUDIO_FRAMES, 408)
        video = {
            "codec_type": "video",
            "width": 720,
            "height": 1280,
            "avg_frame_rate": "24/1",
            "time_base": "1/1000",
            "nb_frames": "408",
            "pix_fmt": "gray",
        }
        audio = {"codec_type": "audio", "codec_name": "aac"}
        frames = [
            {"media_type": "video", "pts": round(i * 1000 / 24)} for i in range(529)
        ]

        def check(count, expected=408, mask=False):
            media.return_value = json.dumps(
                {"streams": [video, audio], "frames": frames[:count]}
            )
            _check_media(Path("input"), expected, mask=mask)

        check(408)
        check(408, mask=True)
        for n in (384, 528):
            check(n, n)
        for count, expected in ((383, 383), (529, 529), (407, 408), (409, 408)):
            with self.subTest(count=count), self.assertRaises(ValueError):
                check(count, expected)
        video["duration"] = "18"
        with self.assertRaisesRegex(ValueError, "decoded"):
            check(408)
        video["duration"] = "17"
        video["avg_frame_rate"] = "24000/1001"
        with self.assertRaisesRegex(ValueError, "24 fps"):
            check(408)
        video["avg_frame_rate"] = "24/1"
        audio["codec_name"] = "mp3"
        with self.assertRaisesRegex(ValueError, "AAC"):
            check(408)
        frames[200]["pts"] = frames[199]["pts"]
        with self.assertRaisesRegex(ValueError, "decoded"):
            check(408, mask=True)

    @patch("blind_gate._stream")
    @patch("blind_gate._runtime")
    def test_rvm_checks_bytes_before_runtime_and_requires_full_clip(
        self, runtime, stream
    ):
        fixture = Path(__file__).resolve()
        dest = MagicMock()
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            _rvm_mask(fixture, fixture, dest, 408)
        runtime.assert_not_called()
        weights = fixture.read_bytes()
        runtime.return_value = ("np", "session")
        stream.side_effect = [407, 408]
        with patch("blind_gate._MODEL_SHA256", hashlib.sha256(weights).hexdigest()):
            with self.assertRaisesRegex(ValueError, "408"):
                _rvm_mask(fixture, fixture, dest, 408)
            _rvm_mask(fixture, fixture, dest, 408)
        runtime.assert_called_with(weights)
        self.assertEqual(stream.call_args.args[:2], ("np", "session"))
        self.assertEqual(
            stream.call_args.args[4], {"width": 720, "height": 1280, "fps": 24}
        )
        self.assertFalse(stream.call_args.kwargs["photo"])

    def test_preview_adds_only_missing_background_to_premultiplied_colour(self):
        self.assertEqual(_preview(0, 0), 128 / 255)
        self.assertAlmostEqual(_preview(0.25, 0.5), 0.25 + 64 / 255)
        self.assertEqual(_preview(0.8, 1), 0.8)

    def test_strict_snapshot_preserves_fitted_colour_and_features(self):
        model = TriangleSplats(
            torch.tensor([[0, 1, 2]], dtype=torch.int32),
            torch.tensor([6], dtype=torch.uint8),
            torch.tensor([0]),
            torch.tensor([[0.2, 0.3, 0.5]]),
            torch.zeros(1, 3),
            torch.ones(1, 3),
            torch.zeros(1, 3),
            torch.tensor([True]),
        )
        state = model.state_dict()
        state["rgb"][0] = torch.tensor([-0.2, 0.5, 1.1])
        state["features"].fill_(0.35)
        restored = _splats(state)
        self.assertFalse(restored.training)
        for key, value in restored.state_dict().items():
            self.assertTrue(torch.equal(value, state[key]), key)
        with self.assertRaises(RuntimeError):
            _splats({**state, "unexpected": torch.ones(1)})
        del state["sh"]
        with self.assertRaises(RuntimeError):
            _splats(state)

    def test_means_exclude_unmeasurable_crops(self):
        missing = {"ssim": None, "lpips": None, "reason": "not_visible"}
        good = {"ssim": 1.0, "lpips": 0.0}
        poor = {"ssim": 0.5, "lpips": 0.25}
        result = _summary(
            [
                {"left_eye": good, "right_eye": missing, "mouth": good},
                {"left_eye": missing, "right_eye": missing, "mouth": poor},
            ]
        )
        self.assertEqual(result["left_eye"], dict(valid=1, missing=1, **good))
        self.assertEqual(
            result["right_eye"], {"valid": 0, "missing": 2, "ssim": None, "lpips": None}
        )
        self.assertEqual(
            result["mouth"], {"valid": 2, "missing": 0, "ssim": 0.75, "lpips": 0.125}
        )

    @patch("blind_gate.subprocess.Popen")
    def test_lossless_video_uses_only_render_and_original_audio(self, popen):
        proc = popen.return_value.__enter__.return_value
        proc.wait.return_value = 1
        with (
            self.assertRaisesRegex(RuntimeError, "encoding failed"),
            _encoder(Path("holdout.mp4"), Path("result.mkv")),
        ):
            pass
        args = popen.call_args.args[0]
        self.assertEqual(
            [args[i + 1] for i, a in enumerate(args) if a == "-map"], ["0:v:0", "1:a:0"]
        )
        self.assertEqual(args[args.index("-c:a") + 1], "copy")
        self.assertEqual(args[args.index("-c:v") + 1], "ffv1")
        self.assertEqual(args[args.index("-framerate") + 1], "24")
        self.assertEqual(args[args.index("-s") + 1], "720x1280")

    @patch("blind_gate.subprocess.Popen")
    def test_mp4_uses_only_render_and_copies_original_audio(self, popen):
        popen.return_value.__enter__.return_value.wait.return_value = 0
        with _encoder(Path("input.mp4"), Path("holdout.mp4")):
            pass
        args = popen.call_args.args[0]
        self.assertEqual(
            [args[i + 1] for i, a in enumerate(args) if a == "-map"], ["0:v:0", "1:a:0"]
        )
        self.assertEqual(args[args.index("-c:a") + 1], "copy")
        self.assertEqual(args[args.index("-c:v") + 1], "libx264")
        self.assertEqual(
            [args[i + 1] for i, a in enumerate(args) if a == "-pix_fmt"],
            ["rgb24", "yuv420p"],
        )


if __name__ == "__main__":
    unittest.main()
