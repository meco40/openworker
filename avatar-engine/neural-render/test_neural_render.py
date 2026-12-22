"""Checks that the render net starts exactly as the live detail net.

- Live input: rgb, alpha and 32 splat features (36 channels).
- Net input: rgb, alpha and 16 compact features W_f @ features, with a zero previous frame.
- The first three outputs and the composed premultiplied RGB must match the live path.
Runs on the CPU, so no GPU is needed.
"""

import unittest

import torch
from neural_core import GBUF, PREV, RenderNet, compose
from teacher_detail import StyleUNet, render_detail


def _random_live(seed=0):
    torch.manual_seed(seed)
    live = StyleUNet()
    with torch.no_grad():
        for p in live.parameters():
            p.normal_(0, 0.05)
    return live


class WarmStartTest(unittest.TestCase):
    def setUp(self):
        self.live = _random_live()
        self.state = self.live.state_dict()
        self.net = RenderNet(self.state).eval()
        torch.manual_seed(1)
        self.rgb = torch.rand(1, 3, 40, 32)
        self.alpha = torch.rand(1, 1, 40, 32)
        self.feat = torch.randn(1, 32, 40, 32)
        self.w_f = self.state["full_res.weight"][:, 4:, 0, 0]

    def test_zero_previous_frame_equals_live(self):
        live_in = torch.cat((self.rgb, self.alpha, self.feat), 1)
        compact = torch.einsum("oc,nchw->nohw", self.w_f, self.feat)
        net_in = torch.cat((self.rgb, self.alpha, compact), 1)
        prev = torch.zeros(1, PREV, 40, 32)
        with torch.no_grad():
            live_delta = self.live(live_in)
            net_delta = self.net(net_in, prev)
            pm, a = compose(self.rgb, self.alpha, net_delta)
            live_pm = render_detail(self.live, self.rgb[0], self.alpha[0], self.feat[0])
        self.assertTrue(torch.allclose(net_delta[:, :3], live_delta, atol=1e-5))
        self.assertTrue(torch.allclose(net_delta[:, 3:], torch.zeros_like(net_delta[:, 3:]), atol=1e-6))
        self.assertTrue(torch.allclose(a, self.alpha, atol=1e-6))
        self.assertTrue(torch.allclose(pm[0], live_pm, atol=1e-5))

    def test_previous_frame_is_learnable(self):
        # The previous-frame weights start at zero, so they must receive gradient.
        net_in = torch.zeros(1, GBUF, 40, 32)
        net_in[:, :4] = torch.cat((self.rgb, self.alpha), 1)
        self.net.train()
        self.net(net_in, torch.rand(1, PREV, 40, 32)).sum().backward()
        grad = self.net.unet.full_res.weight.grad[:, GBUF:]
        self.assertGreater(float(grad.abs().sum()), 0.0)


if __name__ == "__main__":
    unittest.main()
