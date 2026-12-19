"""Synthetic CPU fixtures for masked detail measurements."""

import json
import math
import unittest

import torch
from detail_metrics import measure_region


class DetailMetricsTests(unittest.TestCase):
    def test_masked_rgb_error_and_psnr(self):
        target = torch.zeros(3, 1, 3)
        rgb = target.clone()
        rgb[0, 0, 0] = 0.5
        rgb[:, 0, 1] = torch.nan
        result = measure_region(rgb, target, torch.tensor([[True, False, True]]))
        self.assertEqual(result["pixels"], 2)
        self.assertAlmostEqual(result["mae"], 0.5 / 6)
        self.assertAlmostEqual(result["psnrDb"], 10 * math.log10(24), places=5)
        self.assertEqual(result["gradientMae"], 0)
        self.assertEqual(result["gradientRatio"], 1)
        json.dumps(result, allow_nan=False)

    def test_only_internal_pairs_with_equal_weight_in_both_axes(self):
        mask = torch.tensor([[True, True, True], [True, False, False]])
        target = torch.tensor([[0.0, 1.0, 1.0], [0.5, 1.0, 1.0]]).expand(3, -1, -1)
        result = measure_region(target * 0.5, target, mask)
        self.assertEqual(result["pixels"], 4)
        self.assertAlmostEqual(result["gradientMae"], 0.25)
        self.assertAlmostEqual(result["gradientRatio"], 0.5)

    def test_reversed_edge_has_equal_strength_but_opposite_sign(self):
        target = torch.tensor([[0.0, 1.0]]).expand(3, -1, -1)
        mask = torch.ones(1, 2, dtype=torch.bool)
        result = measure_region(1 - target, target, mask)
        self.assertEqual(result["gradientMae"], 2)
        self.assertEqual(result["gradientRatio"], 1)
        flat = torch.zeros_like(target)
        self.assertEqual(measure_region(flat, target, mask)["gradientRatio"], 0)
        added = measure_region(target, flat, mask)
        self.assertGreater(added["gradientRatio"], 1)
        json.dumps(added, allow_nan=False)

    def test_constant_and_empty_regions(self):
        image = torch.ones(3, 2, 2)
        mask = torch.ones(2, 2, dtype=torch.bool)
        result = measure_region(image, image, mask)
        self.assertEqual(
            result,
            {
                "pixels": 4,
                "mae": 0,
                "psnrDb": 120,
                "gradientMae": 0,
                "gradientRatio": 1,
            },
        )
        empty = measure_region(image, image, ~mask)
        self.assertEqual(empty, dict.fromkeys(result, 0))
        json.dumps([result, empty], allow_nan=False)

    def test_reject_invalid_masked_values(self):
        target = torch.zeros(3, 1, 1)
        mask = torch.ones(1, 1, dtype=torch.bool)
        for value in (torch.nan, torch.inf, -0.1, 1.1):
            invalid = torch.full_like(target, value)
            for pair in ((invalid, target), (target, invalid)):
                with self.subTest(value=value), self.assertRaises(ValueError):
                    measure_region(*pair, mask)

    def test_reject_incompatible_inputs(self):
        image = torch.zeros(3, 2, 2)
        mask = torch.ones(2, 2, dtype=torch.bool)
        for args in (
            (image[:1], image, mask),
            (image, image.double(), mask),
            (image, image, mask[:1]),
            (image, image, mask.float()),
            (image, image, mask.to("meta")),
        ):
            with self.assertRaises(ValueError):
                measure_region(*args)
