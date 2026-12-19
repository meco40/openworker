"""Only exercise scheduling with a synthetic one-pixel decoder."""

import sys
import unittest
from unittest.mock import Mock, patch

import numpy as np
import run
import torch


class StreamTest(unittest.TestCase):
    def test_wall_fades_from_30_to_78_on_the_1280_scale(self):
        for height, step in ((641, 2), (1281, 1)):
            frame = torch.zeros(1, 1, height, 1)
            out = run._anchor(frame, torch.ones_like(frame))
            rows = torch.tensor([30, 54, 78, 100]) // step
            torch.testing.assert_close(
                out[0, 0, rows, 0], torch.tensor([0.895, 0.475, 0.055, 0.055])
            )

    def test_full_height_anchor_is_strongest_on_the_wall(self):
        frame = torch.zeros(4, 3, 80, 2)
        reference = torch.ones(4, 13, 80, 2)
        out = run._anchor(frame, reference)
        torch.testing.assert_close(
            out[0, 0, [0, 20, -1], 0], torch.tensor([0.895, 0.055, 0.575])
        )
        self.assertFalse(frame.any())

    def test_single_keeps_all_425_frames_in_order(self):
        for mode in ("once", "stream"):
            for latents, strength in ((2, 1.0), (3, 0.0)):
                with self.subTest(mode=mode, latents=latents):
                    self.check_single(mode, latents, strength)

    def test_frontal_keeps_all_500_frames_in_order(self):
        for mode in ("stream", "once"):
            with self.subTest(mode=mode):
                self.check_single(mode, 2, 1.0, frontal=True)

    def test_longer_blocks_preserve_all_500_frames(self):
        self.check_single("once", 2, 1.0, frontal=True, block=49)

    def test_24fps_keeps_all_480_frames_in_order(self):
        for latents, overlap in ((2, 5), (3, 9)):
            with self.subTest(overlap=overlap):
                self.check_single("once", latents, 1.0, frontal=True, block=49, fps=24)

    def test_full_frame_uses_uncropped_photo_and_original_pose_coordinates(self):
        poses = [[360, 300 + i, 2] for i in range(480)]
        with (
            patch.object(run.Path, "read_text", return_value=run.json.dumps(poses)),
            patch.object(run, "_head_reference") as reference,
        ):
            self.check_single(
                "once", 3, 1.0, frontal=True, block=49, fps=24, height=1280
            )
        self.assertEqual(reference.call_args.args[1].tolist(), poses)

    def test_studio_padding_pose_and_fades_leave_original_poses_intact(self):
        poses = torch.tensor([[360.0, 300.0, 0.0]]).repeat(14, 1)
        # Frame 9 sees a 94 px translation on both axes and a 90 degree turn.
        poses[5:] += torch.tensor([100, 100, 90 / 0.94])
        original = poses.clone()
        for w, h in ((384, 640), (720, 1280), (720, 896)):
            photo = torch.zeros(1, 1, 1, h, w)
            with patch.object(
                torch.nn.functional,
                "grid_sample",
                wraps=torch.nn.functional.grid_sample,
            ) as sample:
                run._head_reference(photo, poses, 9, 1, fps=24)
            self.assertTrue(torch.equal(poses, original))
            grid = sample.call_args.args[1][0]
            if w == 384:
                points = grid[[150, 370, 150], [192, 192, 13]]
                # Full motion, half shoulder fade, and smoothstep(13 / 65).
                expected = [[145, 197], [278.5, 283.5], [26.728, 173.504]]
            else:
                points = grid[300, 360]
                expected = [266, 394]
            pixels = (points + 1) * torch.tensor([w - 1, h - 1]) / 2
            torch.testing.assert_close(
                pixels, torch.tensor(expected).float(), atol=1e-4, rtol=0
            )

    def test_motion_steps_through_frames_12_and_13_without_rounding(self):
        photo = torch.zeros(1, 1, 1, 2, 301)
        poses = torch.zeros(24, 3)
        poses[:, 0] = 150 + torch.arange(24)
        for fps, step in ((24, 0.94), (25, 0.94 * 24 / 25)):
            with (
                self.subTest(fps=fps),
                patch.object(
                    torch.nn.functional,
                    "grid_sample",
                    wraps=torch.nn.functional.grid_sample,
                ) as sample,
            ):
                run._head_reference(photo, poses, 11, 4, fps)
                # Measure the center before bicubic sampling changes the pixel values.
                x = sample.call_args.args[1][:, 0, 150, 0] * 150
                torch.testing.assert_close(
                    -x.diff(), torch.full((3,), step), rtol=0, atol=5e-5
                )

    def test_motion_reference_shares_overlap_and_keeps_collar_still(self):
        photo = torch.linspace(-1, 1, 300).expand(1, 1, 1, 896, -1)
        poses = torch.zeros(480, 3)
        poses[:, 0] = torch.arange(480) * 0.8 + 150
        poses[:, 1] = 360
        a = run._head_reference(photo, poses, 26, 4)
        b = run._head_reference(photo, poses, 28, 4)
        torch.testing.assert_close(a[:, :, 2:], b[:, :, :2])
        torch.testing.assert_close(
            b[0, 0, 0, 880], photo[0, 0, 0, 880], atol=1e-5, rtol=0
        )
        self.assertLess(float(b[0, 0, 0, 360, 150]), -0.08)

    def check_single(
        self, mode, latents, strength, frontal=False, block=33, fps=25, height=896
    ):
        image, wav, seconds = (
            ("first20.png", "../profront/voice.wav", 20)
            if frontal
            else ("input/front.png", "input/holdout.wav", 17)
        )
        frames = seconds * fps
        self.assertEqual((run.RATE, run.FPS), (16000, 25))
        api = Mock()
        api.infer_params = {
            "width": 512,
            "height": 512,
            "sample_steps": 4,
            "frame_num": 33,
            "cached_audio_duration": 8,
            "sample_rate": run.RATE,
            "tgt_fps": run.FPS,
        }

        def build(**kwargs):
            self.assertEqual(kwargs["model_type"], "pro")
            cfg = api.infer_params
            self.assertEqual(cfg["tgt_fps"], fps)
            self.assertEqual(cfg["motion_frames_latent_num"], latents)
            self.assertEqual(cfg["color_correction_strength"], strength)
            cfg["motion_frames_num"] = (latents - 1) * 4 + 1
            return api.get_pipeline.return_value

        api.get_pipeline.side_effect = build
        api.get_infer_params.side_effect = api.infer_params.copy
        audio = Mock()
        samples = np.arange(seconds * run.RATE) * fps // run.RATE + 1
        audio.load.return_value = samples, run.RATE

        def embed(pipeline, data, start=0, end=None):
            # Two channels preserve unique frame IDs above 255. Zero marks padding.
            # Sample frame centers even when a frame spans a fractional sample count.
            centers = (np.arange(len(data) * fps // run.RATE) + 0.5) * run.RATE / fps
            ids = data[centers.astype(int)][start:end].astype(np.int64)
            return torch.from_numpy(np.stack(divmod(ids, 256), axis=-1)).view(
                1, -1, 1, 1, 2
            )

        api.get_audio_embedding.side_effect = embed
        api.run_pipeline.side_effect = lambda pipeline, embedding: embedding[0]
        argv = [
            "run.py",
            "--single",
            "--audio-mode",
            mode,
            "--output",
            "quality",
            "--width",
            "720",
            "--height",
            str(height),
            "--seed",
            "73",
            "--steps",
            "6",
        ]
        if frontal:
            argv.append("--frontal")
        if height == 1280:
            image = "../profront/frame0.png"
            argv.extend(["--head-motion", "pose.json"])
            api.get_pipeline.return_value.device = "cpu"
            api.get_pipeline.return_value.latent_motion_frames = torch.zeros(
                1, 3, 16, 1
            )
            api.get_pipeline.return_value.vae.encode.return_value = torch.ones(
                1, 13, 16, 1
            )
        if fps != 25:
            argv.extend(["--fps", str(fps)])
        if block != 33:
            argv.extend(["--block-frames", str(block)])
        if latents == 3:
            argv.extend(
                ["--motion-latents", str(latents), "--color-strength", str(strength)]
            )
        with (
            patch.object(sys, "argv", argv),
            patch.object(sys, "path", sys.path.copy()),
            patch.dict(
                sys.modules, {"librosa": audio, "flash_head": Mock(inference=api)}
            ),
            patch.object(torch, "cuda") as gpu,
            patch.object(run.Path, "exists", return_value=False),
            patch.object(run.Path, "write_text") as write,
            patch.object(run, "save", return_value={}) as save,
            patch("builtins.print"),
        ):
            gpu.get_device_name.return_value = "mock"
            gpu.max_memory_allocated.return_value = (
                gpu.max_memory_reserved.return_value
            ) = 0
            run.main()
        api.get_base_data.assert_called_once_with(
            api.get_pipeline.return_value, image, base_seed=73, use_face_crop=False
        )
        audio.load.assert_called_once_with(wav, sr=None, mono=False)
        self.assertEqual(save.call_args.kwargs["clip"], (image, wav, seconds))
        self.assertEqual(save.call_args.kwargs["fps"], fps)
        if mode == "once":
            api.get_audio_embedding.assert_called_once()
            padded = api.get_audio_embedding.call_args.args[1]
            np.testing.assert_array_equal(padded[: len(samples)], samples)
            if fps == 24:
                self.assertEqual(len(padded), 326000)
                np.testing.assert_array_equal(padded[len(samples) :], 0)
                self.assertEqual(
                    api.run_pipeline.call_count, 11 if latents == 2 else 12
                )
            else:
                self.assertEqual(
                    api.run_pipeline.call_count,
                    12 if block == 49 else 18 if frontal or latents == 3 else 15,
                )
        batches, path = save.call_args.args
        if fps == 24:
            tail = [44] * 9 + [35] if latents == 2 else [40] * 10 + [31]
            self.assertEqual([len(b) for b in batches], [49] + tail)
        self.assertEqual(path, run.Path("quality/flash.mp4"))
        ids = np.concatenate(batches).reshape(-1, 2) @ [256, 1]
        np.testing.assert_array_equal(ids, np.arange(1, frames + 1))
        report = run.json.loads(write.call_args.args[0])
        self.assertEqual(report["fps"], fps)
        first = block if mode == "once" else (28 if latents == 2 else 24)
        self.assertEqual(report["block_frames"], block)
        self.assertEqual(report["single"]["first_batch_frames"], first)
        self.assertEqual(
            (report["motion_latents"], report["color_strength"]), (latents, strength)
        )
        self.assertEqual(
            (report["width"], report["height"], report["steps"]), (720, height, 6)
        )

    def test_invalid_options(self):
        for option, value in (
            ("--fps", "24"),
            ("--fps", "23"),
            ("--motion-latents", "4"),
            ("--color-strength", "-0.1"),
            ("--color-strength", "1.1"),
            ("--color-strength", "nan"),
        ):
            with (
                self.subTest(value=value),
                patch.object(sys, "argv", ["run.py", option, value]),
                patch("sys.stderr"),
                self.assertRaises(SystemExit) as error,
            ):
                run.main()
            self.assertEqual(error.exception.code, 2)

    def test_stream_rejects_24fps_before_decoding(self):
        api, audio = Mock(), Mock()
        api.get_infer_params.return_value = {
            "sample_rate": run.RATE,
            "tgt_fps": 24,
            "motion_frames_num": 5,
            "frame_num": 49,
        }
        audio.load.return_value = np.zeros(run.RATE * run.SECONDS), run.RATE
        with (
            patch.dict(
                sys.modules, {"librosa": audio, "flash_head": Mock(inference=api)}
            ),
            patch.object(torch, "cuda"),
            self.assertRaisesRegex(ValueError, "Streaming needs 25 fps"),
        ):
            run.stream(None, 0, keep=False, fps=24)
        api.run_pipeline.assert_not_called()

    def test_continuous_sampling_and_final_partial_chunk(self):
        for repeats in (1, 2, 36):
            api = Mock()
            api.get_infer_params.return_value = {
                "motion_frames_num": 5,
                "frame_num": 33,
                "cached_audio_duration": 8,
                "sample_rate": run.RATE,
                "tgt_fps": run.FPS,
            }
            audio = Mock()
            audio.load.return_value = np.zeros(run.RATE * run.SECONDS), run.RATE
            frames = iter(range(0, run.FRAMES * repeats, 28))

            def decode(*_, sequence=frames):
                start = next(sequence)
                return torch.arange(start - 5, start + 28).view(33, 1, 1, 1)

            api.run_pipeline.side_effect = decode
            with (
                self.subTest(repeats=repeats),
                patch.dict(
                    sys.modules, {"librosa": audio, "flash_head": Mock(inference=api)}
                ),
                patch.object(torch, "cuda") as gpu,
            ):
                batches, result = run.stream(None, 0, keep=True, repeats=repeats)
                expected = np.arange(
                    0, run.FRAMES * repeats, 1 if repeats == 1 else run.FPS
                )
                np.testing.assert_array_equal(
                    np.concatenate(batches).ravel(), expected.astype(np.uint8)
                )
                api.get_base_data.assert_called_once()
                self.assertEqual(result["first_batch_frames"], 28)
                self.assertEqual(
                    gpu.synchronize.call_count, 1 + (run.FRAMES * repeats + 27) // 28
                )
                self.assertEqual(
                    sum(len(memoryview(b).cast("B")) for b in batches), len(expected)
                )
