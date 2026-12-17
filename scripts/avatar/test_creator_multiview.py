from pathlib import Path
import tempfile
import json
import hashlib
import unittest
from types import SimpleNamespace

import numpy as np
import torch

from benchmark_creator_multiview import anchors, benchmark, blend_weights, frame_anchors, summarize
from creator_renderer_data import FRAME_FORMAT, LANDMARKS, POSE_FORMAT, appearance

SIZE = 128
BASE = np.asarray([
    [.34,.40],[.41,.40],[.59,.40],[.66,.40],
    [.375,.385],[.375,.415],[.625,.385],[.625,.415],
    [.50,.52],[.50,.49],[.50,.24],[.50,.76],[.30,.53],[.70,.53],
    [.43,.62],[.57,.62],[.50,.611],[.50,.633],[.50,.606],[.50,.638],
    [.375,.40],[.625,.40],
], dtype=float)


def make_pose(yaw, frame, group):
    xy = BASE.copy()
    xy[[8, 9], 0] += .084 * yaw
    xy[[1, 2], 0] += .021 * yaw
    xy[12:14, 0] += .025 * yaw
    xy[14:20, 0] += .03 * yaw
    xy[17:20, 1] += .006 * np.sin(.12 * frame)
    xy[:, 1] += group * .00023
    return xy


def paint(xy, yaw):
    y, x = np.indices((SIZE,SIZE), dtype=float) / SIZE
    mask = ((x-.5)/.229)**2 + ((y-.5)/.304)**2 < 1
    bg = np.stack((16+8*x, 32+9*y, 47+9*x), axis=-1)
    tone = np.stack((168+58*yaw+20*x, 109+38*yaw+15*y, 76+28*yaw+18*x), axis=-1)
    rgb = np.where(mask[:,:,None], tone, bg)
    lip = ((x-xy[16,0])/.075)**2 + ((y-np.mean(xy[16:18,1]))/.029)**2
    rgb[lip<1] = [129 + 45*yaw, 45 + 24*yaw, 57 + 15*yaw]
    for coord in xy[[20,21]]:
        iris = (x-coord[0])**2 + (y-coord[1])**2 < .014**2
        rgb[iris] = [28, 33, 42]
    return np.round(rgb).clip(0,255).astype(np.uint8)


def prepare(root):
    data = {"format": FRAME_FORMAT, "version": 1, "kind": "appearance-fit-only", "subject": "synth",
            "width": SIZE, "height": SIZE, "landmarkIds": LANDMARKS, "clips": []}
    for clip in range(3):
        file = f"clip-{clip+1:02}.rgb"
        rows = []
        render = []
        for i in range(20):
            yaw = -.74 + (.073 + clip*.00013)*i + .0171*clip
            xy = make_pose(yaw, i, clip)
            rows.append({"ptsUs": i*40_000, "xy": xy.tolist()})
            color = paint(xy, yaw)
            # One known small fixed-background detail makes this an independent session.
            color[0, clip] = 72+clip
            render.append(color)
        packed = np.stack(render).tobytes()
        (root / file).write_bytes(packed)
        data["clips"].append({"role": "train", "rgb": file,
                              "sourceSha256": hashlib.sha256(packed).hexdigest(),
                              "rows": rows})
    path = root / "frames.json"
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


class CreatorMultiViewTests(unittest.TestCase):
    def test_smoothing_less_weight_jump_and_resets_after_missing_frames(self):
        points = np.asarray([[0, .9],[.7, 0],[0, .9],[.7, 0]], dtype=float)
        times = (0, 40_000, 80_000, 400_000)
        raw = blend_weights(points, times, stabilize=False)
        smooth = blend_weights(points, times)
        self.assertAlmostEqual(float(smooth.sum()), 4)
        self.assertLess(float(np.abs(smooth[1]-smooth[0]).sum()),
                        float(np.abs(raw[1]-raw[0]).sum()))
        self.assertTrue(np.allclose(raw[-1], smooth[-1]))
        self.assertEqual(len(anchors(np.zeros((3, 5)), np.zeros((1, 5)), 4)), 0)

    def test_manual_pose_candidate_is_bounded_and_deduplicated(self):
        with tempfile.TemporaryDirectory() as path:
            torch.set_num_threads(2)
            root = Path(path).resolve()
            data = appearance(prepare(root), "synth", fit_only=True)
            args = SimpleNamespace(device="cpu", reference_rgb=None, reference_poses=None, views=4)
            novel = make_pose(1.7, 0, 0)
            raw = root / "new.rgb"
            raw.write_bytes(paint(novel, 1.7).tobytes())
            pose = root / "new.json"
            descriptor = {"format": POSE_FORMAT, "version": 1, "subject": "synth",
                          "landmarkIds": LANDMARKS, "rows": [{"ptsUs": 0, "xy": novel.tolist()}]}
            pose.write_text(json.dumps(descriptor))
            _, _, _, _, _, origin, hashes, refs = frame_anchors(
                data.train, args, data, [(raw, pose), (raw, pose)])
            self.assertEqual(len(hashes), 1)
            self.assertEqual([x for x in origin if x.startswith("manual")], ["manual-01"])
            self.assertIn({"source": "manual", "order": 1}, refs)
            args.pin_photo = [1]
            pinned = frame_anchors(data.train, args, data, [(raw, pose)])[-1]
            self.assertIn({"source": "manual", "order": 1, "pinned": True}, pinned)
            args.pin_photo = [2]
            with self.assertRaisesRegex(ValueError, "Pinned photo missing"):
                frame_anchors(data.train, args, data, [(raw, pose)])
            args.pin_photo = []
            descriptor["subject"] = "donor"
            pose.write_text(json.dumps(descriptor))
            with self.assertRaisesRegex(ValueError, "retargeted"):
                frame_anchors(data.train, args, data, [(raw, pose)])

    def test_complete_fold_summary_cannot_hide_a_temporal_regression(self):
        both = lambda single, multi, win: {
            "single": {"face": 0.1, "mouth": 0.2, "temporal": single},
            "multiview": {"face": 0.09, "mouth": 0.18, "temporal": multi},
            "meaningfulWin": win,
        }
        total = summarize([both(.02, .015, True), both(.04, .05, False)])
        self.assertFalse(total["allFoldsMetInternalGate"])
        self.assertEqual(total["meaningfulWinningFolds"], 1)
        self.assertAlmostEqual(total["worstTemporalChangePct"], 25)

    def test_distinct_unseen_poses_and_single_view_baseline(self):
        with tempfile.TemporaryDirectory() as path:
            torch.set_num_threads(2)
            prepared = prepare(Path(path).resolve())
            data = appearance(prepared, "synth", fit_only=True)
            args = SimpleNamespace(device="cpu", reference_rgb=None, reference_poses=None, views=4)
            self.assertIsNone(data.heldout)
            outcome = benchmark(data, args, 2)
            self.assertGreaterEqual(outcome["bankViews"], 3)
            self.assertLess(outcome["multiview"]["face"], outcome["single"]["face"])
            self.assertLess(outcome["multiview"]["mouth"], outcome["single"]["mouth"])
            self.assertLessEqual(outcome["smoothedWeightVariation"], outcome["rawWeightVariation"])
            print(json.dumps(outcome))
            with self.assertRaisesRegex(ValueError, "designated target-only dataset kind"):
                appearance(prepared, "synth")
            invalid = json.loads(prepared.read_text())
            invalid["clips"][-1]["role"] = "test"
            prepared.write_text(json.dumps(invalid), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Unexpected role"):
                appearance(prepared, "synth", fit_only=True)


if __name__ == "__main__":
    unittest.main()
