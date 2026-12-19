"""CPU-only checks for FlashHead's native FP8 adapter."""

import unittest
from unittest.mock import patch

import pro_accel
import torch
from torch import nn


class ProAccelTest(unittest.TestCase):
    def test_cpu_rejected_before_replacement(self):
        model = nn.Module()
        model.blocks = nn.ModuleList([nn.Linear(16, 16)])
        with self.assertRaisesRegex(RuntimeError, "RTX"):
            pro_accel.enable_fp8_gemm(model)
        self.assertIsInstance(model.blocks[0], nn.Linear)

    def test_device_gate(self):
        device = torch.device("cuda:1")
        for name, capability in (
            ("RTX 3090", (8, 6)),
            ("H100", (9, 0)),
            ("RTX 4090", (8, 9)),
        ):
            with (
                self.subTest(name=name),
                patch.object(torch.cuda, "is_available", return_value=True),
                patch.object(
                    torch.cuda, "get_device_capability", return_value=capability
                ),
                patch.object(torch.cuda, "get_device_name", return_value=name),
            ):
                if name == "RTX 4090":
                    pro_accel._check_device(device)
                else:
                    with self.assertRaises(RuntimeError):
                        pro_accel._check_device(device)

    @patch.object(pro_accel, "_check_device")
    def test_pro_block_count_and_scope(self, check):
        def attention():
            return nn.ModuleDict({key: nn.Linear(16, 16) for key in "qkvo"})

        model = nn.Module()
        model.head = nn.Linear(16, 16)
        model.blocks = nn.ModuleList(
            nn.ModuleDict(
                {
                    "self_attn": attention(),
                    "cross_attn": attention(),
                    "ffn": nn.Sequential(
                        nn.Linear(16, 32), nn.GELU(), nn.Linear(32, 16)
                    ),
                }
            )
            for _ in range(30)
        )
        self.assertEqual(pro_accel.enable_fp8_gemm(model), 300)
        check.assert_called_once_with(torch.device("cpu"))
        self.assertIsInstance(model.head, nn.Linear)
        self.assertFalse(list(model.blocks.parameters()))
        self.assertEqual(pro_accel.enable_fp8_gemm(model), 0)

    def test_kernel_error_propagates_even_for_one_token(self):
        layer = pro_accel._FP8Linear(nn.Linear(16, 16, bias=False))
        with (
            patch.object(
                torch, "_scaled_mm", side_effect=RuntimeError("kernel failed")
            ),
            self.assertRaisesRegex(RuntimeError, "kernel failed"),
        ):
            layer(torch.ones(1, 16))

    def test_scaled_mm_layout_bias_and_zero_input(self):
        def reference(a, b, scale_a, scale_b, *, bias, out_dtype):
            self.assertTrue(a.is_contiguous() and b.t().is_contiguous())
            for data, scale in ((a, scale_a), (b, scale_b)):
                self.assertEqual(data.dtype, torch.float8_e4m3fn)
                self.assertEqual(scale.dtype, torch.float32)
                self.assertEqual(scale.numel(), 1)
                self.assertGreater(scale.item(), 0)
            self.assertEqual(bias.dtype, torch.bfloat16)
            return ((a.float() @ b.float()) * scale_a * scale_b + bias).to(out_dtype)

        linear = nn.Linear(16, 32, dtype=torch.bfloat16)
        with torch.no_grad():
            linear.weight.copy_(torch.eye(32, 16) * 0.25)
            linear.bias.fill_(0.5)
        layer = pro_accel._FP8Linear(linear)
        x = torch.arange(16, dtype=torch.bfloat16).expand(2, 3, 16)
        with patch.object(torch, "_scaled_mm", side_effect=reference) as mm:
            for data in (x, torch.zeros_like(x)):
                torch.testing.assert_close(layer(data), linear(data), rtol=0.06, atol=0)
            self.assertEqual(mm.call_count, 2)
            self.assertIs(mm.call_args_list[0].args[1], mm.call_args_list[1].args[1])


if __name__ == "__main__":
    unittest.main()
