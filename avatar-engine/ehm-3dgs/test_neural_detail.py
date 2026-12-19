"""Only synthetic local inputs. No pretrained assets or video required."""

import unittest
from unittest.mock import Mock, patch

import torch
from neural_detail import REGIONS, NeuralRefiner, load_decoder_state, surface_regions
from playback import _capture
from torch import nn
from training import _detail_loss


def _refiner():
    decoder = nn.Module()
    decoder.conv_body_first = nn.Conv2d(32, 3, 1)
    decoder.stylegan_decoder = nn.Module()
    for name in ("to_rgbs", "style_convs", "normal_convs"):
        blocks = nn.ModuleList(nn.Conv2d(3, 3, 1) for _ in range(3))
        setattr(decoder.stylegan_decoder, name, blocks)
    with patch.dict(
        "sys.modules", guava_styleunet=Mock(StyleUNet=Mock(return_value=decoder))
    ):
        return NeuralRefiner()


class DetailTests(unittest.TestCase):
    def test_premium_thaws_only_last_two_spatial_and_rgb_blocks(self):
        model = _refiner()
        params = model.enable_quality(premium=True, with_hands=False)
        generator = model.decoder.stylegan_decoder
        expected = {
            p
            for blocks in (
                generator.to_rgbs,
                generator.style_convs,
                generator.normal_convs,
            )
            for p in blocks[-2:].parameters()
        }
        self.assertEqual(
            {p for p in model.decoder.parameters() if p.requires_grad}, expected
        )
        self.assertEqual(
            set(params),
            expected
            | set(model.correction.parameters())
            | set(model.full_frame.parameters()),
        )

    @torch.no_grad()
    def test_premium_premultiplies_once_and_preserves_v3_wisps(self):
        features = torch.full((32, 3, 5), 0.5)
        alpha = torch.tensor([0.0, 0.0625, 0.25, 0.5, 1.0]).repeat(3, 1)
        model = _refiner()
        model.enable_quality()
        model.correction[-1].bias.fill_(0.125)
        model.full_frame.out.bias.fill_(0.125)
        with patch.object(model, "decode", return_value=features[:3]):
            legacy = 0.5 * (alpha * 8).clamp_max(1) + alpha * 0.25
            self.assertTrue(
                torch.equal(model(features, alpha), legacy.expand_as(features[:3]))
            )
            model.enable_quality(premium=True, with_hands=False)
            model.personal = Mock()
            model.personal.enhance.side_effect = lambda _, rgb, *_args: rgb
            rgb = model(features, alpha)
            self.assertIs(model.personal.enhance.call_args.args[-1], alpha)
            self.assertTrue(torch.equal(rgb, legacy.minimum(alpha).expand_as(rgb)))
            features[:3].fill_(0.025)
            expected = (0.025 + alpha * 0.25).minimum(alpha)
            torch.testing.assert_close(model(features, alpha), expected.expand_as(rgb))
            model.full_frame.out.bias.fill_(1)
            white = model(features, alpha) + (1 - alpha)
            self.assertTrue(torch.equal(white, torch.ones_like(white)))
            model.personal.hands.enhance.assert_not_called()

    def test_premium_combined_hand_correction_cannot_exceed_alpha(self):
        model = _refiner()
        model.enable_quality(premium=True)
        features = torch.full((34, 3, 5), 0.5)
        features[32].zero_()
        alpha = torch.full((3, 5), 0.25)
        model.personal = Mock()
        model.personal.enhance.return_value = (alpha * 0.75).expand(3, -1, -1)
        model.personal.hands.enhance.return_value = alpha.expand(3, -1, -1)
        # A half-grey foreground over black leaves room for both corrections.
        with patch.object(model, "decode", return_value=features[:3] * alpha):
            rgb = model(features, alpha)
        self.assertTrue(torch.equal(rgb, alpha.expand_as(rgb)))
        self.assertTrue(
            torch.equal(model.personal.hands.enhance.call_args.args[-1], features[33])
        )

    @unittest.skipUnless(torch.cuda.is_available(), "CUDA required")
    @torch.inference_mode()
    def test_only_premium_converts_both_correction_branches_to_bf16(self):
        if not torch.cuda.is_bf16_supported():
            self.skipTest("BF16 required")
        for premium in (False, True):
            model = _refiner().cuda()
            model.enable_quality(premium=premium)
            model.prepare_inference()
            dtype = torch.bfloat16 if premium else torch.float32
            for layer in (model.correction[0], model.full_frame.context[0]):
                self.assertEqual(layer.weight.dtype, dtype)
                self.assertTrue(
                    layer.weight.is_contiguous(memory_format=torch.channels_last)
                )
            features = torch.rand(32, 7, 5, device="cuda")
            with patch.object(model, "_decode", side_effect=lambda x: x[:, :3]):
                rgb = model(features, torch.ones_like(features[0]))
            self.assertEqual(rgb.dtype, torch.float32)
            self.assertTrue(torch.isfinite(rgb).all())

    def test_quality_reuses_decoder_and_strictly_reloads(self):
        model = _refiner()
        decoder = model.decoder
        self.assertFalse(any(p.requires_grad for p in decoder.parameters()))
        legacy = model.state_dict()
        self.assertTrue(all(k.startswith(("decoder.", "correction.")) for k in legacy))
        _refiner().load_state_dict(legacy, strict=True)
        params = model.enable_quality()
        self.assertIs(model.decoder, decoder)
        blocks = decoder.stylegan_decoder.to_rgbs
        expected = set(blocks[-2:].parameters())
        self.assertEqual({p for p in decoder.parameters() if p.requires_grad}, expected)
        expected.update(model.correction.parameters())
        expected.update(model.full_frame.parameters())
        self.assertCountEqual(params, list(expected))
        self.assertEqual(params, model.enable_quality())
        restored = _refiner()
        restored.enable_quality()
        restored.load_state_dict(model.state_dict(), strict=True)

    def test_quality_native_padding_and_legacy_limit(self):
        model = _refiner()
        x = torch.rand(32, 13, 1280)
        with patch.object(model, "_decode", side_effect=lambda t: t[:, :3]) as decode:
            model.decode(x)
            self.assertEqual(decode.call_args.args[0].shape[-2:], (128, 896))
            model.enable_quality()
            for features in (x, x.transpose(1, 2)):
                self.assertTrue(torch.equal(model.decode(features), features[:3]))
                self.assertEqual(decode.call_args.args[0].numel(), 32 * 128 * 1280)
            self.assertEqual(
                model.decode(torch.rand(32, 1301, 13)).shape, (3, 1301, 13)
            )
            self.assertEqual(decode.call_args.args[0].shape[-2:], (1408, 128))

    def test_quality_skip_reaches_foreground_edges_only(self):
        model = _refiner()
        model.enable_quality()
        x = torch.zeros(32, 15, 11)
        x[0, -1, -1] = 0.5
        alpha = torch.ones(15, 11)
        alpha[-1, -2] = 0
        with patch.object(model, "decode", return_value=torch.full_like(x[:3], 0.5)):
            base = model(x, alpha)
            self.assertTrue(torch.equal(base, (alpha * 0.5).expand_as(base)))
            base[0, -1, -1].backward()
            out = model.full_frame.out
            self.assertGreater(out.weight.grad[0, -6].item(), 0)
            with torch.no_grad():
                out.weight[0, -6] = 1
            result = model(x, alpha)
            self.assertEqual(result[0, -1, -1].item(), 0.875)
            self.assertTrue((result[:, -1, -2] == 0).all())

    def test_only_quality_adds_hand_delta_from_base_to_face(self):
        model = _refiner()
        x = torch.full((34, 7, 5), 0.5)
        alpha = torch.ones(7, 5)
        model.personal = Mock()
        model.personal.enhance.side_effect = lambda _, rgb, *_args: rgb + 0.125
        model.personal.hands.enhance.side_effect = lambda _, rgb, *_args: rgb * 0.5
        with patch.object(model, "decode", return_value=x[:3]):
            self.assertTrue(torch.equal(model(x, alpha), (x[:3] + 0.125) * 0.5))
            model.enable_quality()
            self.assertTrue(torch.equal(model(x, alpha), x[:3] * 0.5 + 0.125))

    @unittest.skipUnless(torch.cuda.is_available(), "CUDA graph required")
    @torch.inference_mode()
    def test_graph_uses_current_pose_and_reuses_allocation(self):
        x = torch.arange(64, device="cuda", dtype=torch.float32)
        apply = _capture(lambda a, b: a + b.square(), x, x)
        original = apply(x, x)
        torch.testing.assert_close(original, x + x.square())
        current = apply(-x, x * 2)
        self.assertEqual(original.data_ptr(), current.data_ptr())
        torch.testing.assert_close(current, -x + (2 * x).square())

    def test_masks_follow_all_triangle_corners(self):
        prior = {
            "means": torch.zeros(4, 3),
            "uvTriangles": torch.tensor([[0, 1, 2]]),
            "uvBary": torch.tensor([[0.5, 0.3, 0.2]]),
        }
        regions = {key: torch.tensor([2]) for key in REGIONS}
        regions["face"] = torch.tensor([0])
        regions["leftHand"] = regions["rightHand"] = torch.tensor([1])
        mask = surface_regions(prior, regions)
        torch.testing.assert_close(mask[-1], torch.tensor([0.3, 0.5, 0.2]))
        for invalid in (torch.tensor([-1]), torch.tensor([3]), torch.tensor([[2]])):
            with self.assertRaises(ValueError):
                surface_regions(prior, dict(regions, face=invalid))

    def test_local_loss_keeps_gradients_at_odd_sizes(self):
        x = torch.rand(3, 35, 29, requires_grad=True)
        weights = torch.ones(35, 29)
        self.assertAlmostEqual(
            float(_detail_loss(x.detach(), x.detach(), weights)), 0.0, places=5
        )
        loss = _detail_loss(x, torch.rand_like(x), weights)
        loss.backward()
        self.assertTrue(torch.isfinite(x.grad).all())
        self.assertGreater(float(x.grad.abs().max()), 0.0)

    def test_decoder_parameters_reject_missing_and_nonfinite(self):
        layer = torch.nn.Linear(3, 4)
        state = layer.state_dict()
        load_decoder_state(layer, state)
        for invalid in (
            {},
            dict(state, bias=state["bias"].double()),
            dict(state, weight=state["weight"] * torch.nan),
        ):
            with self.assertRaises(ValueError):
                load_decoder_state(layer, invalid)

    @unittest.skipUnless(torch.cuda.is_available(), "CUDA required for StyleUNet")
    def test_decoder_geometry_and_deterministic_neural_detail(self):
        model = NeuralRefiner().eval().cuda()
        # The reference code samples random noise even during eval. Its fresh
        # model weights each such term by zero.
        with torch.inference_mode():
            x = torch.rand(1, 32, 512, 512, device="cuda")
            expected = model.decoder(x)
            torch.testing.assert_close(model._decode(x), expected, rtol=1e-4, atol=1e-4)
            x = torch.rand(32, 231, 141, device="cuda")
            alpha = torch.ones(231, 141, device="cuda")
            alpha[0] = 0
            with patch.object(model, "_decode", wraps=model._decode) as decode:
                a = model(x, alpha)
                self.assertEqual(decode.call_args.args[0].shape, (1, 32, 256, 256))
            self.assertEqual(a.shape, (3, 231, 141))
            self.assertTrue((a[:, 0] == 0).all())
            self.assertTrue(torch.equal(a, model(x, alpha)))
            self.assertTrue(torch.isfinite(a).all())
