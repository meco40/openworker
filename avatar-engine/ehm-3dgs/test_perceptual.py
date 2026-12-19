"""CPU tests with synthetic, center-only convolution kernels."""

import hashlib
import io
import unittest
from pathlib import Path
from unittest.mock import patch

import torch
from perceptual import _LPIPS, _SHA256, _VGG, LPIPS, PerceptualLoss
from prepare_models import MODELS

FILE = "resnet50-0676ba61.pth"


def _checkpoint():
    state = {}

    def add(conv, bn, inputs, outputs, size=1):
        kernel = torch.zeros(outputs, inputs, size, size)
        kernel[:, :, size // 2, size // 2] = 1 / inputs
        state[f"{conv}.weight"] = kernel
        state[f"{bn}.weight"] = torch.ones(outputs)
        state[f"{bn}.bias"] = torch.zeros(outputs)
        state[f"{bn}.running_mean"] = torch.zeros(outputs)
        state[f"{bn}.running_var"] = torch.full((outputs,), 1 - 1e-5)

    add("conv1", "bn1", 3, 64, 7)
    add("layer1.0.downsample.0", "layer1.0.downsample.1", 64, 256)
    for i in range(3):
        prefix = f"layer1.{i}."
        add(prefix + "conv1", prefix + "bn1", 256 if i else 64, 64)
        add(prefix + "conv2", prefix + "bn2", 64, 64, 3)
        add(prefix + "conv3", prefix + "bn3", 64, 256)
    data = io.BytesIO()
    torch.save(state, data)
    return data.getvalue()


class PerceptualTests(unittest.TestCase):
    def _loss(self):
        data = _checkpoint()
        with (
            patch("perceptual._open_file", return_value=io.BytesIO(data)),
            patch.dict(MODELS["resnet50"], sha256=hashlib.sha256(data).hexdigest()),
            patch("perceptual.torch.load", wraps=torch.load) as load,
        ):
            loss = PerceptualLoss(FILE)
        self.assertTrue(load.call_args.kwargs["weights_only"])
        self.assertEqual(load.call_args.kwargs["map_location"], "cpu")
        return loss

    def test_rejects_wrong_file_and_hash_before_loading(self):
        with (
            patch("perceptual._open_file", return_value=io.BytesIO(b"wrong")) as opened,
            patch("perceptual.torch.load") as load,
        ):
            with self.assertRaises(ValueError):
                PerceptualLoss("avatar.pth")
            opened.assert_not_called()
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                PerceptualLoss(FILE)
            load.assert_not_called()

    def test_normalization_residuals_and_gradients(self):
        loss = self._loss().train()
        self.assertFalse(any(p.requires_grad for p in loss.parameters()))
        target = torch.zeros(3, 17, 23, requires_grad=True)
        pred = (
            torch.tensor([0.714, 0.680, 0.631])[:, None, None]
            .expand_as(target)
            .requires_grad_()
        )
        self.assertEqual(loss(pred, pred).item(), 0)
        value = loss(pred, target)
        # Mean + one std gives stem 1. Each of the three residual blocks doubles it.
        torch.testing.assert_close(value, torch.tensor(4.5))
        value.backward()
        self.assertTrue(torch.isfinite(pred.grad).all())
        self.assertGreater(pred.grad.abs().max().item(), 0)
        self.assertIsNone(target.grad)

    def test_stem_receives_native_pixels(self):
        loss = self._loss()
        for shape in ((1280, 20), (20, 1280), (13, 17)):
            image = torch.zeros(3, *shape)
            with patch.object(loss.stem, "forward", wraps=loss.stem.forward) as stem:
                loss(image, image)
                self.assertEqual(stem.call_args.args[0].shape[-2:], shape)

    def test_rejects_broadcasting_and_integer_inputs(self):
        loss = self._loss()
        x = torch.zeros(3, 9, 7)
        for invalid in (x[None], x[:1], x[:, :1], x.byte()):
            with self.assertRaises(ValueError):
                loss(x, invalid)


class LPIPSTests(unittest.TestCase):
    def _loss(self):
        state = {}
        kernel = torch.zeros(3, 3, 3, 3)
        kernel[:, :, 1, 1] = torch.eye(3)
        for i in (0, 2, 5, 7, 10, 12, 14, 17, 19, 21, 24, 26, 28):
            state[f"features.{i}.weight"] = kernel
            state[f"features.{i}.bias"] = torch.zeros(3)
        linear = {
            f"lin{i}.model.1.weight": torch.arange(1.0, 4.0).view(1, 3, 1, 1) * (i + 1)
            for i in range(5)
        }
        files = {}
        for name, weights in ((_VGG, state), (_LPIPS, linear)):
            data = io.BytesIO()
            torch.save(weights, data)
            files[name] = data.getvalue()
        hashes = {k: hashlib.sha256(v).hexdigest() for k, v in files.items()}

        def opened(root, name):
            self.assertEqual(root, Path("checkpoints"))
            return io.BytesIO(files[name])

        with patch("perceptual._open_file", opened), patch.dict(_SHA256, hashes):
            return LPIPS(Path("checkpoints")).to("cpu")

    def test_native_five_layer_calibration_batch_mean_and_gradients(self):
        loss = self._loss().train()
        self.assertFalse(any(p.requires_grad for p in loss.parameters()))
        target = torch.zeros(2, 3, 16, 672)
        target[:, 0] = 0.714
        pred = target.clone()
        pred[0, 1, :, :336] = 0.680
        pred.requires_grad_()
        target.requires_grad_()
        self.assertEqual(loss(pred, pred).item(), 0)
        first = loss.blocks[0]
        with patch.object(first, "forward", wraps=first.forward) as stem:
            value = loss(pred, target)
            self.assertEqual(stem.call_args.args[0].shape, pred.shape)
        # Half of one image differs: unit (1,1,0)/sqrt(2) vs (1,0,0).
        expected = ((1 - 2**-0.5) ** 2 + 1) * sum(range(1, 6)) / 4
        torch.testing.assert_close(value, torch.tensor(expected))
        value.backward()
        self.assertTrue(torch.isfinite(pred.grad).all())
        self.assertGreater(pred.grad.abs().max().item(), 0)
        self.assertIsNone(target.grad)

    def test_rejects_bad_hash_before_deserialization(self):
        with (
            patch("perceptual._open_file", return_value=io.BytesIO(b"wrong")),
            patch("perceptual.torch.load") as load,
        ):
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                LPIPS(Path("checkpoints"))
            load.assert_not_called()

    def test_rejects_invalid_images(self):
        loss = self._loss()
        x = torch.zeros(2, 3, 16, 16)
        for invalid in (x[0], x[:, :1], x[:0], x[:, :, :15], x.byte()):
            with self.assertRaises(ValueError):
                loss(invalid, invalid)
        with self.assertRaises(ValueError):
            loss(x, x[:1])
