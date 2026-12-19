"""Motion-only local face coordinates. Pixel centres are half-integers."""

import torch
from dental_surface import dental_maps
from ocular_surface import EYE_INDICES, ocular_maps
from torch import nn
from torch.nn import functional as F

# Image left to right. Corners, seven top and seven bottom landmarks, iris.
EYE_L = (
    33,
    133,
    246,
    161,
    160,
    159,
    158,
    157,
    173,
    7,
    163,
    144,
    145,
    153,
    154,
    155,
    468,
)
EYE_R = (
    362,
    263,
    398,
    384,
    385,
    386,
    387,
    388,
    466,
    382,
    381,
    380,
    374,
    373,
    390,
    249,
    473,
)
# Inner corners, upper/lower rim, then outer lip corners, upper/lower lip.
LIPS = (
    78,
    308,
    191,
    80,
    81,
    82,
    13,
    312,
    311,
    310,
    415,
    95,
    88,
    178,
    87,
    14,
    317,
    402,
    318,
    324,
    61,
    291,
    0,
    17,
)
MARKS = EYE_L + EYE_R + LIPS
EYE_SIZE = (64, 112)
MOUTH_SIZE = (128, 192)


def pixel_grid(h, w, device):
    y = torch.arange(h, device=device) + 0.5
    x = torch.arange(w, device=device) + 0.5
    return torch.stack(torch.meshgrid(x, y, indexing="xy"), -1)


def project(xyz, camera):
    q = xyz @ camera.mT
    return q[..., :2] / q[..., 2:].clamp_min(1e-4)


class FaceProjection(nn.Module):
    """Fixed barycentric correspondence of the licensed rig, stored per package."""

    def __init__(self):
        super().__init__()
        self.register_buffer("indices", torch.zeros(len(MARKS), 3))
        self.register_buffer("bary", torch.zeros(len(MARKS), 3))
        self.register_buffer(
            "eye_ids",
            torch.tensor(EYE_INDICES["right"] + EYE_INDICES["left"]),
            persistent=False,
        )

    def eyes(self, means, transforms, camera):
        rigid = transforms.index_select(1, self.eye_ids)
        xyz = (rigid[..., :3] @ means.index_select(0, self.eye_ids)[..., None]).squeeze(
            -1
        ) + rigid[..., 3]
        return project(xyz, camera)

    def forward(self, means, transforms, camera):
        ids = self.indices.long().flatten()
        ids = torch.cat(
            (ids, torch.arange(len(means) - 120, len(means), device=means.device))
        )
        rigid = transforms.index_select(1, ids)
        xyz = (rigid[..., :3] @ means.index_select(0, ids)[..., None]).squeeze(
            -1
        ) + rigid[..., 3]
        lm = (xyz[:, :-120].reshape(len(xyz), -1, 3, 3) * self.bary[..., None]).sum(2)
        return project(torch.cat((lm, xyz[:, -120:]), 1), camera)


def frames(xy):
    left = xy[:, :2].mean(1)
    right = xy[:, 17:19].mean(1)
    mouth = (xy[:, 34] + xy[:, 35] + xy[:, 40] + xy[:, 49]) / 4
    centers = torch.stack((left, right, mouth), 1)
    axis = right - left
    length = axis.norm(dim=-1, keepdim=True).clamp_min(1e-4)
    x = axis / length
    y = torch.stack((-x[:, 1], x[:, 0]), 1)
    # Use face scale at profile views, where eye spacing alone collapses.
    down = ((mouth - (left + right) * 0.5) * y).sum(-1, keepdim=True)
    scale = torch.maximum(length / 144, down / 158).clamp(0.35, 2.5)
    return centers, torch.stack((x, y), 1) * scale[..., None]


def local_xy(xy, center, basis, size):
    relative = (xy - center[:, None]) @ basis.mT
    x, y = (
        relative / basis[:, :1].square().sum(2, keepdim=True).clamp_min(1e-6)
    ).unbind(-1)
    return torch.stack((x + size[1] / 2, y + size[0] / 2), -1)


def sample_patch(image, center, basis, size):
    h, w = size
    grid = pixel_grid(h, w, image.device).reshape(1, h * w, 2)
    grid = torch.stack((grid[..., 0] - w / 2, grid[..., 1] - h / 2), -1)
    src = grid @ basis + center[:, None]
    uv = (
        torch.stack(
            (src[..., 0] * (2 / image.shape[3]), src[..., 1] * (2 / image.shape[2])), -1
        )
        - 1
    )
    return F.grid_sample(image, uv.view(-1, h, w, 2), align_corners=False)


def normalized(xy, center, basis):
    return local_xy(xy, center, basis, (0, 0))


class Calibration(nn.Module):
    """Fit residual pose bias in face space, independently of screen position."""

    def __init__(self):
        super().__init__()
        n = len(MARKS) * 2
        self.register_buffer("center", torch.zeros(n + 11))
        self.register_buffer("delta", torch.zeros(n))
        self.register_buffer("weights", torch.zeros(n + 11, n))

    @staticmethod
    def keys(xy, pose, centers, basis):
        points = normalized(xy[:, : len(MARKS)], centers[:, :2].mean(1), basis)
        return torch.cat((points.flatten(1), pose[:, 206:217] * 45), 1)

    def forward(self, xy, pose, centers, basis):
        keys = self.keys(xy, pose, centers, basis)
        offset = (keys - self.center) @ self.weights + self.delta
        shift = offset.view(len(xy), -1, 2).clamp(-25, 25) @ basis
        return xy[:, : len(MARKS)] + shift


def eye_guides(points, globes):
    # Calibrated 3D lid landmarks constrain the aperture and the rotating iris.
    start, end = points[:, :1], points[:, 1:2]

    def lid(path):
        anchors = torch.cat((start, path, end), 1)
        return F.interpolate(anchors.mT, 16, mode="linear", align_corners=True).mT

    ring = globes[:, :9] + points[:, 16:17] - globes[:, :1]
    equator = (
        globes[:, 9:14]
        + points[:, :2].mean(1, keepdim=True)
        - globes[:, 9:13].mean(1, keepdim=True)
    )
    shape = torch.cat((ring, equator, lid(points[:, 2:9]), lid(points[:, 9:16])), 1)
    return ocular_maps(shape - 0.5, *EYE_SIZE)


def mouth_guides(points, teeth):
    from dental_surface import polygon_coverage

    contour = torch.cat(
        (points[:, :1], points[:, 2:11], points[:, 1:2], points[:, 11:20].flip(1)), 1
    )
    inside = polygon_coverage(contour[:, None], *MOUTH_SIZE).clamp(0, 1)
    shift = (points[:, :2].mean(1) + (points[:, 6] + points[:, 15]) * 0.5) * 0.5
    offset = torch.stack(
        (shift[:, 0] - MOUTH_SIZE[1] / 2, shift[:, 1] - MOUTH_SIZE[0] / 2), 1
    )
    # The jaw provides the relative rotation and separation. Align its midline
    # to the inner lip contour before resolving lip occlusion.
    shifted = teeth + offset[:, None]
    middle = (shifted[:, 35:40] + shifted[:, 50:55]).mean(1) * 0.5
    shifted = shifted + (shift - middle)[:, None]
    dental = dental_maps(shifted, *MOUTH_SIZE)
    # Track closed lips too: the area vanishes, but the contact line remains.
    grid = pixel_grid(*MOUTH_SIZE, points.device)
    x = grid[..., 0] - shift[:, None, None, 0]
    y = grid[..., 1] - shift[:, None, None, 1]
    corners = points[:, 20:22]
    span = (corners[:, 1, 0] - corners[:, 0, 0]).clamp_min(1)
    u = ((grid[..., 0] - corners[:, 0, 0, None, None]) / span[:, None, None]).clamp(
        0, 1
    )
    base = torch.lerp(corners[:, 0, 1, None, None], corners[:, 1, 1, None, None], u)
    bounds = base[:, None] + (4 * u * (1 - u))[:, None] * (
        points[:, 22:24, 1, None, None] - corners[:, :, 1].mean(1)[:, None, None, None]
    )
    lip = (
        torch.sigmoid((grid[..., 1] - bounds[:, 0]) * 0.8)
        - torch.sigmoid((grid[..., 1] - bounds[:, 1]) * 0.8)
    ).relu()
    return torch.cat(
        (
            dental,
            inside,
            dental * inside,
            lip[:, None],
            x[:, None] / 70,
            y[:, None] / 40,
        ),
        1,
    )


class LocalDetail(nn.Module):
    """Compact local decoder driven by anatomy, rendered colour and spatial position."""

    def __init__(self, channels, size):
        super().__init__()

        def block(c, n, stride=1):
            return nn.Sequential(
                nn.Conv2d(c, n, 3, stride=stride, padding=1), nn.SiLU()
            )

        self.encoder = nn.Sequential(block(channels + 5, 24), block(24, 24))
        self.down = nn.Sequential(block(24, 32, 2), block(32, 32))
        self.coarse = nn.Sequential(
            block(32, 48, 2), block(48, 48), block(48, 48), block(48, 32)
        )
        self.up = nn.Sequential(block(64, 32), block(32, 24))
        self.out = nn.Sequential(block(48, 24), nn.Conv2d(24, 3, 3, padding=1))
        nn.init.zeros_(self.out[-1].weight)
        nn.init.zeros_(self.out[-1].bias)
        grid = pixel_grid(*size, "cpu").permute(2, 0, 1)[None]
        uv = grid * torch.tensor([2 / size[1], 2 / size[0]])[None, :, None, None] - 1
        self.register_buffer("uv", uv, persistent=False)
        # Border goes to exactly zero before the unmodified full frame.
        self.register_buffer(
            "gate",
            ((0.99 - uv.abs()) * 4.5).clamp(0, 1).prod(1, keepdim=True),
            persistent=False,
        )

    def forward(self, rgb, guides):
        def join(a, b):
            return torch.cat(
                (
                    a,
                    F.interpolate(
                        b, scale_factor=2, mode="bilinear", align_corners=False
                    ),
                ),
                1,
            )

        # Feed broad illumination instead of copying the parent's iris or tooth texture.
        coarse = F.interpolate(
            F.avg_pool2d(rgb, 8, 8), rgb.shape[2:], mode="bilinear", align_corners=False
        )
        x = torch.cat((coarse * 2 - 1, guides, self.uv.expand(len(rgb), -1, -1, -1)), 1)
        x = x.to(
            dtype=self.encoder[0][0].weight.dtype, memory_format=torch.channels_last
        )
        fine = self.encoder(x)
        mid = self.down(fine)
        low = self.up(join(mid, self.coarse(mid)))
        residual = self.out(join(fine, low)).float()
        return (coarse + 0.85 * torch.tanh(residual) - rgb) * self.gate


class AnatomyDetail(nn.Module):
    def __init__(self, *, fuse_lips=False):
        super().__init__()
        self.fuse_lips = fuse_lips
        self.projection = FaceProjection()
        self.calibration = Calibration()
        self.eyes = LocalDetail(4, EYE_SIZE)
        self.mouth = LocalDetail(10, MOUTH_SIZE)

    def guides(self, xy, globes, pose, observed=None):
        centers, basis = frames(xy)
        if observed is None:
            lm = self.calibration(xy, pose, centers, basis)
        elif self.fuse_lips:
            # Keep independent gaze. Combine lip tracking with the calibrated
            # jaw to damp contour jitter while retaining the tracked expression.
            estimated = self.calibration(xy, pose, centers, basis)
            mouth = (observed[:, 34:] + estimated[:, 34:]) * 0.5
            lm = torch.cat((observed[:, :34], mouth), 1)
        else:
            lm = observed
        both = torch.cat((centers[:, 0], centers[:, 1]))
        repeat = basis.repeat(2, 1, 1)
        eye = local_xy(torch.cat((lm[:, :17], lm[:, 17:34])), both, repeat, EYE_SIZE)
        rings = local_xy(torch.cat(globes.chunk(2, dim=1)), both, repeat, EYE_SIZE)
        mouth = local_xy(lm[:, 34:], centers[:, 2], basis, MOUTH_SIZE)
        teeth = local_xy(xy[:, len(MARKS) :], centers[:, 2], basis, MOUTH_SIZE)
        return eye_guides(eye, rings), mouth_guides(mouth, teeth)

    def forward(self, rgb, alpha, means, transforms, pose, intrinsics, landmarks=None):
        tr, cam = transforms[None], intrinsics[None]
        xy = self.projection(means, tr, cam)
        globes = self.projection.eyes(means, tr, cam)
        eyes, mouth = self.guides(
            xy, globes, pose[None], None if landmarks is None else landmarks[None]
        )
        centers, basis = frames(xy)
        eye_rgb = sample_patch(
            rgb[None].expand(2, -1, -1, -1),
            centers[0, :2],
            basis.expand(2, -1, -1),
            EYE_SIZE,
        )
        mouth_rgb = sample_patch(rgb[None], centers[0, 2:], basis, MOUTH_SIZE)
        eye_delta = self.eyes(eye_rgb, eyes)
        mouth_delta = self.mouth(mouth_rgb, mouth)
        h, w = alpha.shape
        xy_full = pixel_grid(h, w, rgb.device).view(1, -1, 2)
        uv = normalized(xy_full, centers[0], basis)

        def place(delta, coords, size):
            x, y = coords.unbind(-1)
            grid = torch.stack((x * (2 / size[1]), y * (2 / size[0])), -1)
            return F.grid_sample(
                delta, grid.view(len(delta), h, w, 2), align_corners=False
            )

        combined = (
            place(eye_delta, uv[:2], EYE_SIZE).sum(0)
            + place(mouth_delta, uv[2:], MOUTH_SIZE)[0]
        )
        return (rgb + combined * alpha).clamp_min(0).minimum(alpha)


def load_face_motion(path, expected, report):
    """External motion, kept outside the trained model like the EHM track."""
    import hashlib

    from avatar_package import _object
    from capture import _open_file
    from safetensors.torch import load

    with _open_file(path.parent, path.name) as src:
        data = src.read((1 << 20) + 1)
    if len(data) > 1 << 20 or hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("Unmatched facial motion")
    meta = _object(data[8 : 8 + int.from_bytes(data[:8], "little")])
    if (
        set(meta) != {"__metadata__", "points"}
        or meta["__metadata__"].get("source") != report["holdoutSha256"]
        or meta["points"]["shape"] != [report["frames"], len(MARKS), 2]
        or meta["points"]["dtype"] != "F32"
    ):
        raise ValueError("Invalid facial motion header")
    pts = load(data)["points"]
    if (
        not torch.isfinite(pts).all()
        or pts.min() < 0
        or pts.max() > 1
        or (pts.amax((1, 2)) == 0).any()
    ):
        raise ValueError("Missing or invalid facial landmarks")
    return pts * torch.tensor([report["width"], report["height"]])
