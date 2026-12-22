"""Shared parts of the Phase-1 render-net proof.

Scaffold: the live StudioKopf splats (TriangleSplats, GNM triangles) render a full
frame. Network: the live detail net (StyleUNet, 36 input channels), widened by a
previous-frame input. Splat loading, rendering, StyleUNet and eye/mouth visibility
are reused from gnm-head/ and ehm-3dgs/ and are not reimplemented.
"""

from pathlib import Path

import torch
from blind_gate import HEIGHT, WIDTH, _splats
from detail_score import _visible
from safetensors.torch import load_file
from teacher_detail import StyleUNet, render_detail
from torch import nn

# Head-centred crop in native OpenCV pixels of the 720x1280 frame. It covers the
# projected GNM head (x 170-611, y 65-735 at 0.1/99.9 %). The chin edge is cut at y 688.
CROP_Y, CROP_X, CROP_H, CROP_W = 48, 120, 640, 480
FEAT = 16  # compact features: the live first layer applied to the 32 splat features
GBUF = 4 + FEAT  # rgb, alpha, compact features
PREV = 5  # previous premultiplied rgb, alpha, valid flag
# Region ids of the crop: 1 eyes, 2 mouth, 3 upper head (hair zone, approximation).
REGION_WEIGHT = (1.0, 3.0, 4.0, 2.0)


def load_live(root: Path):
    """StudioKopf scaffold on the GPU, its raw state dict and the 16x32 feature map W_f."""
    state = load_file(root / "splats.safetensors")
    scaffold = _splats(state).cuda().requires_grad_(False)
    detail = load_file(root / "detail.safetensors")
    live = StyleUNet()
    live.load_state_dict(detail, strict=True)
    live = live.cuda().eval()
    # Live compact_features(): the first layer applied to the 32 splat features.
    w_f = detail["full_res.weight"][:, 4:, 0, 0].contiguous().cuda()
    return scaffold, detail, live, w_f


@torch.inference_mode()
def scaffold_frame(scaffold, vertices, K):
    """Full-frame scaffold G-buffer: premultiplied RGB [3], alpha [1], 32 features."""
    return scaffold(vertices, K, WIDTH, HEIGHT, features=True)


def crop(x):
    return x[..., CROP_Y : CROP_Y + CROP_H, CROP_X : CROP_X + CROP_W]


@torch.inference_mode()
def gbuffer(rgb, alpha, feat, w_f):
    """Network input for one frame: cropped rgb, alpha and compact features [20, H, W]."""
    compact = torch.einsum("oc,chw->ohw", w_f, crop(feat))
    return torch.cat((crop(rgb), crop(alpha), compact), 0)


@torch.inference_mode()
def live_frame(rgb, alpha, feat, live):
    """The live output for one frame (full frame, premultiplied RGB)."""
    return render_detail(live, rgb, alpha, feat)


class RenderNet(nn.Module):
    """Live StyleUNet with a previous-frame input and a fourth (alpha) output.

    Starts from the live weights. The new inputs and outputs 3-7 start at zero,
    so the untrained net equals the live detail net (test_neural_render.py).
    Outputs: 0-2 scaffold-gated RGB residual, 3 alpha residual, 4-6 free colour and
    7 free coverage. The free channels paint where the scaffold has no alpha (hair,
    shoulders); without them the network could not draw hair at all.
    """

    def __init__(self, live_state):
        super().__init__()
        self.unet = StyleUNet()
        self.unet.load_state_dict(live_state, strict=True)
        old, old_out = self.unet.full_res, self.unet.out
        self.unet.full_res = nn.Conv2d(GBUF + PREV, 16, 1)
        self.unet.out = nn.Conv2d(16, 8, 1)
        with torch.no_grad():
            full = self.unet.full_res
            full.weight.zero_()
            full.weight[:, :4] = old.weight[:, :4]
            full.weight[:, 4:GBUF, 0, 0] = torch.eye(FEAT)
            full.bias.copy_(old.bias)
            out = self.unet.out
            out.weight.zero_()
            out.bias.zero_()
            out.weight[:3] = old_out.weight
            out.bias[:3] = old_out.bias

    def forward(self, gbuf, prev):
        return self.unet(torch.cat((gbuf, prev), 1))


def compose(rgb, alpha, delta):
    """Premultiplied RGB and alpha from the scaffold and the network residuals.

    Same form as render_detail for RGB. The alpha residual is added to the scaffold alpha.
    Free coverage fills only what the scaffold leaves uncovered and is exactly zero for
    zero outputs. clamp passes the gradient at its bound, so training can start from 0.
    """
    delta = delta.float()
    free = delta[:, 7:8].tanh().clamp(0, 1) * (1 - alpha)
    a = (alpha + 0.25 * delta[:, 3:4].tanh() + free).clamp(0, 1)
    colour = 0.5 + 0.5 * delta[:, 4:7].tanh()
    pm = torch.minimum((rgb + 0.25 * alpha * delta[:, :3].tanh() + free * colour).clamp_min(0), a)
    return pm, a


def prev_input(pm, a, valid):
    """Previous output as network input. valid is [B, 1, 1, 1] with values 0 or 1."""
    return torch.cat((pm * valid, a * valid, valid.expand_as(a)), 1)


def region_weight(region):
    lut = torch.tensor(REGION_WEIGHT, device=region.device)
    return lut[region.long()]


@torch.inference_mode()
def face_masks(vertices, K, triangles, regions, h=HEIGHT, w=WIDTH):
    """Visible eye and mouth pixels of the GNM triangles (full frame, bool)."""
    projected = vertices @ K.T
    xy = projected[:, :2] / projected[:, 2:]
    valid = torch.isfinite(xy).all(1) & (projected[:, 2] > 0)
    keep = valid[triangles].all(1)
    faces, labels = triangles[keep], regions[keep]
    eyes = (labels == 1) | (labels == 2)
    mouth = (labels >= 3) & (labels <= 6)
    group = eyes.long() + 2 * mouth.long()
    return _visible(xy[faces], projected[faces, 2], group, h, w)


@torch.inference_mode()
def region_map(eye, mouth, matte):
    """Crop region ids [H, W] uint8: 1 eyes, 2 mouth, 3 upper head inside the matte.

    The upper-head zone lies above the mean eye line and is an approximation of hair.
    """
    eye, mouth = crop(eye), crop(mouth)
    rows = torch.arange(CROP_H, device=eye.device)[:, None].expand(CROP_H, CROP_W)
    region = torch.zeros((CROP_H, CROP_W), dtype=torch.uint8, device=eye.device)
    region[eye] = 1
    region[mouth] = 2
    if eye.any():
        eye_line = rows[eye].float().mean()
        hair = (crop(matte) > 127) & ~eye & ~mouth & (rows < eye_line - 20)
        region[hair] = 3
    return region
