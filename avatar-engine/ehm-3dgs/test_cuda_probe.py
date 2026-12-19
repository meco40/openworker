import json
import subprocess
import sys
import unittest
from pathlib import Path

import cuda_probe

try:
    import torch
except ModuleNotFoundError as exc:
    if exc.name != "torch":
        raise
    torch = None


class CudaProbeTests(unittest.TestCase):
    def test_cli_without_torch_fails_as_json(self):
        run = subprocess.run(
            [sys.executable, "-I", "-S", str(Path(cuda_probe.__file__))],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(run.returncode, 1, run.stderr)
        report = json.loads(run.stdout)
        self.assertIs(report["synthetic"], True)
        self.assertIs(report["ok"], False)
        self.assertIn("PyTorch", report["error"])

    @unittest.skipUnless(torch is not None, "requires PyTorch")
    def test_perspective_orientation_and_occlusion(self):
        centers = torch.tensor([[0.25, 0.0, 2.0], [0.5, 0.0, 4.0]])
        image = cuda_probe._render(centers)
        # Both centers project two pixels right. Only 20% of the far layer passes.
        torch.testing.assert_close(image[8, 10], torch.tensor([0.8, 0.0, 0.16]))
        self.assertGreater(image[9, 11, 0], image[7, 11, 0])
        self.assertLess(image[9, 11, 2], image[7, 11, 2])

    @unittest.skipUnless(
        torch is not None and torch.cuda.is_available(), "requires CUDA"
    )
    def test_cuda_step_is_repeatable(self):
        report = cuda_probe.probe()
        json.dumps(report, allow_nan=False)
        self.assertIs(report["synthetic"], True)
        self.assertIs(report["ok"], True, report)
        self.assertEqual(report["gpu"], torch.cuda.get_device_name())
        self.assertGreater(report["peakAllocatedBytes"], 0)
        self.assertGreaterEqual(report["lossAfter"], 0)
        self.assertLess(report["lossAfter"], report["lossBefore"])
        repeat = cuda_probe.probe()
        for key in ("lossBefore", "lossAfter"):
            self.assertEqual(repeat[key], report[key])
