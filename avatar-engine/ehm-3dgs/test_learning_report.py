"""Synthetic CPU fixtures, without rasterization or media."""

import json
import unittest

import torch
from learning_report import learning_report
from worker import LEARNING


class Avatar(torch.nn.Module):
    vertex_count = 9

    def __init__(self):
        super().__init__()
        self.means = torch.tensor(
            [
                [-2, -1, 2],
                [4, 6, 2],
                [1, 4, 2],
                [2, 5, 2],
                [0, 0, 2],
                [0.5, 1, 2],
                [3, 0, 2],
                [3.5, 1, 2],
                [-20, -20, -1],
                [100, 100, 1],
            ]
        )
        self.anchors = torch.ones(self.vertex_count, dtype=torch.long)

    def forward(self, transforms, pose, intrinsics, width, height):
        assert not self.training and not torch.is_grad_enabled()
        return torch.zeros(3, height, width), torch.zeros(height, width)


def example(value=0):
    transforms = torch.eye(3, 4).repeat(2, 1, 1)
    transforms[1, 0, 3] = 0.5
    camera = torch.tensor([[4.0, 0, 2], [0, 2, 1], [0, 0, 1]])
    pixels = torch.full((3, 9, 14), value, dtype=torch.uint8)
    alpha = torch.full((9, 14), 255, dtype=torch.uint8)
    return (transforms, torch.zeros(1), camera), pixels, alpha


class LearningReportTests(unittest.TestCase):
    def setUp(self):
        self.avatar = Avatar()
        self.regions = {
            "face": torch.tensor([0, 1, 8]),
            "lips": torch.tensor([2]),
            "teeth": torch.tensor([3]),
            "leftEye": torch.tensor([4, 5]),
            "rightEye": torch.tensor([6, 7]),
            "leftHand": torch.tensor([0]),
            "rightHand": torch.tensor([1]),
        }
        self.banks = {role: [example()] for role in LEARNING}

    def test_project_clipped_boxes_and_exclude_eye_bridge(self):
        for bank in self.banks.values():
            _, pixels, alpha = bank[0]
            pixels[:, 1, 3] = 255
            alpha[1, 3] = 127
            pixels[:, 1, 6] = 255  # Between eyes.
            pixels[:, 7, 8] = 255  # Mouth margin beyond teeth.
            pixels[:, 8, 13] = 255  # Outside the clipped face.
        report = learning_report(self.avatar, self.banks, self.regions)
        json.dumps(report, allow_nan=False)
        self.assertEqual(report["scope"], "learning")
        self.assertEqual(set(report["roles"]), set(LEARNING))
        total = report["overall"]
        self.assertEqual(total["eyes"]["samples"], 4)
        self.assertEqual(total["eyes"]["pixels"], 7)
        self.assertEqual(total["eyes"]["psnrDb"], 120)
        self.assertAlmostEqual(total["mouth"]["mae"], 1 / 20)
        self.assertAlmostEqual(total["face"]["mae"], 2 / 95)
        self.assertAlmostEqual(total["foreground"]["mae"], 3 / 125)

    def test_sample_endpoints_weight_frames_and_skip_empty_masks(self):
        white = example(255)
        white[2].zero_()
        white[2][8, 13] = 255
        self.banks["speech"] = [example(), example(), white]
        report = learning_report(self.avatar, self.banks, self.regions, per_role=2)
        speech = report["roles"]["speech"]
        self.assertEqual(speech["frames"], 2)
        self.assertEqual(speech["foreground"]["mae"], 0.5)
        self.assertEqual(speech["mouth"]["samples"], 1)
        total = report["overall"]
        self.assertEqual(total["frames"], 5)
        self.assertEqual(total["foreground"]["mae"], 0.2)
        self.assertEqual(total["foreground"]["psnrDb"], 96)
        self.assertEqual(total["eyes"]["samples"], 4)

    def test_default_limit_and_one_eye_outside_image(self):
        self.banks["speech"] *= 10
        self.avatar.means[4:6, 0] = -20
        report = learning_report(self.avatar, self.banks, self.regions)
        self.assertEqual(report["roles"]["speech"]["frames"], 8)
        self.assertEqual(report["overall"]["eyes"]["samples"], 11)
        self.assertEqual(report["overall"]["eyes"]["pixels"], 4)

    def test_no_visible_vertices_do_not_count_as_perfect(self):
        self.avatar.means[:, 2] = 0
        total = learning_report(self.avatar, self.banks, self.regions)["overall"]
        for name in ("face", "mouth", "eyes"):
            self.assertEqual(total[name], {"samples": 0})

    def test_reject_other_roles_and_invalid_inputs_before_render(self):
        for banks in (dict(self.banks, holdout=[None]), {}, dict(self.banks, turns=[])):
            with self.assertRaises(ValueError):
                learning_report(self.avatar, banks, self.regions)
        for ids in (torch.tensor([-1]), torch.tensor([9]), torch.tensor([0.0])):
            with self.assertRaises(ValueError):
                learning_report(self.avatar, self.banks, dict(self.regions, face=ids))
        with self.assertRaises(ValueError):
            learning_report(self.avatar, self.banks, self.regions, per_role=0)
        self.assertTrue(self.avatar.training)
