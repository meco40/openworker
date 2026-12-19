"""Training-only discriminator for native RGB crops."""

from torch import nn


class PatchGAN(nn.Module):
    """Return one raw logit per 70x70 receptive field, spaced 8 pixels apart."""

    def __init__(self):
        super().__init__()
        self.net = nn.Sequential(
            nn.Conv2d(3, 64, 4, stride=2, padding=1),
            nn.LeakyReLU(0.2),
            nn.Conv2d(64, 128, 4, stride=2, padding=1),
            nn.LeakyReLU(0.2),
            nn.Conv2d(128, 256, 4, stride=2, padding=1),
            nn.LeakyReLU(0.2),
            nn.Conv2d(256, 512, 4, padding=1),
            nn.LeakyReLU(0.2),
            nn.Conv2d(512, 1, 4, padding=1),
        )
        for layer in self.net:
            if isinstance(layer, nn.Conv2d):
                nn.utils.parametrizations.spectral_norm(layer)

    def forward(self, rgb):
        if (
            rgb.ndim != 4
            or rgb.shape[1] != 3
            or not rgb.shape[0]
            or min(rgb.shape[-2:]) < 24
            or not rgb.is_floating_point()
        ):
            raise ValueError("Expected float RGB NCHW crops at least 24x24")
        return self.net(rgb.to(self.net[0].weight.dtype) * 2 - 1)
