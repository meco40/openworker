import json
import unittest

import torch
from detail_score import score_frame


class StubLPIPS(torch.nn.Module):
    def forward(self, a, b):
        assert a.shape == b.shape and a.shape[:2] == (1, 3)
        assert min(a.shape[-2:]) >= 16 and not torch.is_grad_enabled()
        return (a - b).abs().mean()


class DetailScoreTest(unittest.TestCase):
    def setUp(self):
        self.K = torch.tensor([[64.0, 8.0, 48.0], [0.0, 64.0, 40.0], [0.0, 0.0, 1.0]])
        self.target = torch.linspace(0, 1, 96).expand(3, 80, 96)
        self.pred = self.target.clone()
        self.vertices, self.faces, self.labels = [], [], []
        # Both eyes lie to the right of the principal point.
        self.rect(50, 8, 66, 24, 1)
        self.rect(76, 8, 96, 24, 2)
        self.rect(54, 40, 86, 64, 6)

    def rect(self, x0, y0, x1, y1, label, z=2):
        i = len(self.vertices)
        for u, v in ((x0, y0), (x1, y0), (x1, y1), (x0, y1)):
            y = (v - 40) / 64
            self.vertices.append([(u - 48 - 8 * y) * z / 64, y * z, z])
        self.faces.extend([[i, i + 1, i + 2], [i, i + 3, i + 2]])
        self.labels.extend([label, label])

    def score(self, lpips=None):
        scores = score_frame(
            self.pred,
            self.target,
            torch.tensor(self.vertices),
            torch.tensor(self.faces, dtype=torch.int32),
            torch.tensor(self.labels, dtype=torch.uint8),
            self.K,
            lpips or StubLPIPS(),
        )
        json.dumps(scores, allow_nan=False)
        return scores

    def test_native_crops_ignore_bridge_and_rear_hair(self):
        self.rect(0, 0, 96, 80, 7, z=4)
        self.rect(0, 64, 96, 80, 8)
        self.pred[:, 8:24, 66:76] = 0
        self.pred[:, 8:24, 76:] = 0
        scores = self.score()
        self.assertEqual(scores["left_eye"]["box"], [76, 8, 96, 24])
        self.assertEqual(scores["right_eye"]["box"], [50, 8, 66, 24])
        self.assertEqual(scores["mouth"]["box"], [54, 40, 86, 64])
        self.assertLess(scores["left_eye"]["ssim"], 1.0)
        self.assertAlmostEqual(scores["left_eye"]["lpips"], 0.9, places=5)
        for name in ("mouth", "right_eye"):
            self.assertEqual(scores[name]["ssim"], 1.0)
            self.assertEqual(scores[name]["lpips"], 0.0)

    def test_hidden_and_clipped_are_not_perfect_matches(self):
        self.rect(76, 8, 96, 24, 7, z=1)
        self.rect(54, 40, 86, 56, 0, z=1)
        scores = self.score()
        self.assertEqual(scores["left_eye"]["reason"], "not_visible")
        self.assertIsNone(scores["left_eye"]["ssim"])
        self.assertEqual(scores["mouth"]["reason"], "too_small")
        self.assertIsNone(scores["mouth"]["lpips"])
        self.assertEqual(scores["right_eye"]["ssim"], 1.0)

    def test_no_split_or_projectable_mouth(self):
        self.rect(65, 8, 77, 24, 2)
        self.labels[4:6] = [0, 0]
        self.rect(10, 32, 45, 70, 3, z=-1)
        self.rect(110, 40, 150, 64, 5)
        scores = self.score()
        for name in ("left_eye", "right_eye"):
            self.assertEqual(scores[name]["reason"], "ambiguous_eyes")
        self.assertIsNone(scores["mouth"]["box"])

    def test_invalid_metric_and_blank_target(self):
        with self.assertRaisesRegex(ValueError, "Invalid detail"):
            self.score(lambda a, b: float("nan"))
        self.target = self.pred = torch.full_like(self.target, 0.5)
        for entry in self.score().values():
            self.assertEqual(entry["reason"], "flat_target")

    def test_teeth_and_tongue_without_eyes(self):
        self.labels = [0] * len(self.faces)
        for i, label in enumerate((3, 4, 5)):
            self.rect(8 * i, 48, 8 * i + 8, 68, label, z=1)
        scores = self.score()
        self.assertEqual(scores["mouth"]["box"], [0, 48, 24, 68])
        self.assertEqual(scores["mouth"]["ssim"], 1.0)
        self.assertIsNone(scores["left_eye"]["ssim"])


if __name__ == "__main__":
    unittest.main()
