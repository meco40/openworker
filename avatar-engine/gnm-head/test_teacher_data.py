import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import torch
from learning_pack import PHOTOS, VIDEOS, _sha, _video
from safetensors.torch import save_file
from teacher_data import load_data, sampling_weights
from triangle_splats import TriangleSplats


def _ffmpeg(*args):
    return subprocess.check_output(["ffmpeg", "-nostdin", "-v", "error", *args])


class TeacherDataTest(unittest.TestCase):
    def test_native_pack_cpu(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        model = TriangleSplats(
            torch.tensor([[0, 1, 2]]),
            torch.tensor([6], dtype=torch.uint8),
            torch.tensor([0]),
            torch.tensor([[1.0, 0.0, 0.0]]),
            torch.zeros(1, 3),
            torch.ones(1, 3),
            torch.zeros(1, 3),
        )
        save_file(model.state_dict(), root / "seed.safetensors")
        (root / "capture").mkdir()
        (root / "masks").mkdir()
        sources = {}
        camera = torch.tensor([[31.0, 0.0, 7.0], [0.0, 32.0, 9.0], [0.0, 0.0, 1.0]])
        for i, role in enumerate((*PHOTOS, *VIDEOS)):
            video = role in VIDEOS
            n = 17 if video else 1
            media = f"capture/{role}" + (".mp4" if video else ".png")
            mask = f"masks/{role}.mkv" if video else f"masks/photo-{i}.png"
            track = f"combined/{role}/tracks_gnm.safetensors"
            (root / track).parent.mkdir(parents=True)
            color = ["-f", "lavfi", "-i", f"color=0x{i + 1:x}00000:s=16x24:r=17:d=1"]
            black = [
                "-f",
                "lavfi",
                "-i",
                "color=black:s=16x24:r=17:d=1",
                "-pix_fmt",
                "gray",
            ]
            if video:
                src = root / f"{role}.mp4"
                _ffmpeg(*color, "-c:v", "mpeg4", src)
                raw = _ffmpeg("-i", src, "-f", "rawvideo", "-")
                digest = hashlib.sha256(raw).hexdigest()
                _video(src, root / media, digest)
                _ffmpeg(*black, "-c:v", "ffv1", root / mask)
            else:
                src = root / media
                _ffmpeg(*color, "-frames:v", "1", src)
                _ffmpeg(*black, "-frames:v", "1", root / mask)
            sha = _sha(src)
            item = {
                "file": media,
                "mask": mask,
                "tracks": track,
                "width": 16,
                "height": 24,
                "frames": n,
                "fps": 17 if video else None,
                "sourceSha256": sha,
            }
            if video:
                item["videoSha256"] = digest
            sources[role] = item
            tensors = {
                "triangles": model.triangles,
                "regions": model.regions,
                "seam": torch.ones(3),
                "vertices": torch.full((n, 3, 3), 0.6),
                "frameIndex": torch.arange(n),
                "K": camera.repeat(n, 1, 1),
                "size": torch.tensor([16, 24]),
            }
            save_file(
                tensors, root / track, metadata={"source": sha, "identity": "a" * 64}
            )

        files = {"seed.safetensors": _sha(root / "seed.safetensors")}
        for item in sources.values():
            for key in ("file", "mask", "tracks"):
                files[item[key]] = _sha(root / item[key])
        manifest = root / "manifest.json"
        doc = {"version": 1, "sources": sources, "files": files}
        manifest.write_text(json.dumps(doc))
        data = load_data(root, model, "cpu")
        self.assertEqual(set(data), {*PHOTOS, *VIDEOS})
        for role, frames in data.items():
            self.assertEqual(len(frames), 17 if role in VIDEOS else 1)
            frame = frames[-1]
            torch.testing.assert_close(frame["K"], camera)
            torch.testing.assert_close(frame["vertices"], torch.full((3, 3), 0.6))
            self.assertEqual(frame["rgb"].shape, (3, 24, 16))
            self.assertEqual(frame["rgb"].dtype, torch.uint8)
            self.assertTrue(frame["rgb"][0].any())
            torch.testing.assert_close(
                frame["alpha"], torch.zeros(1, 24, 16, dtype=torch.uint8)
            )

        model.regions.fill_(5)
        with self.assertRaisesRegex(ValueError, "topology"):
            load_data(root, model, "cpu")
        model.regions.fill_(6)
        for key, value, reason in (
            ("mask", "masks/photo-1.png", "learning entry"),
            ("file", "../holdout.mp4", "learning entry"),
            ("sourceSha256", "0" * 64, "identity"),
        ):
            original = sources["front"][key]
            sources["front"][key] = value
            manifest.write_text(json.dumps(doc))
            with self.assertRaisesRegex(ValueError, reason):
                load_data(root, model, "cpu")
            sources["front"][key] = original
        files[track] = "0" * 64
        manifest.write_text(json.dumps(doc))
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            load_data(root, model, "cpu")

    def test_projected_gaps(self):
        model = SimpleNamespace(
            triangles=torch.arange(21).view(7, 3),
            regions=torch.tensor([6, 6, 5, 2, 2, 2, 2]),
        )

        def frame(mouth, eye, tongue):
            def strip(x, y, dy):
                return [(x - 2, y, 1), (x + 2, y, 1), (x, y + dy, 1)]

            points = strip(0, 0, -1) + strip(0, mouth, 1) + strip(0, tongue, 0.5)
            for x in (-4, 4):
                points += strip(x, -6, -1) + strip(x, -6 + eye, 1)
            return {"vertices": torch.tensor(points), "K": torch.eye(3)}

        frames = [frame(0, 1, 2), frame(1, 1, 2), frame(1, 1, 0.2), frame(1, 0, 0.2)]
        weights = sampling_weights({"speech": frames}, model)["speech"]
        self.assertTrue((weights > 0).all() and (np.diff(weights) > 0).all())
