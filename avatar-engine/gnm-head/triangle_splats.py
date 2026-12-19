"""Triangle-bound Gaussians in metres, with OpenCV camera-space vertices."""

import torch
from torch import nn
from torch.nn import functional as F

_MIN_OPACITY = 0.01


def _frame_quat(frame):
    # As in ehm-3dgs/gaussian_model.py, select the largest row of 4 q q^T.
    # This avoids dividing by a vanishing scalar component at half turns.
    a, b, c, d, e, f, g, h, i = frame.flatten(1).unbind(1)
    wx, wy, wz = h - f, c - g, d - b
    xy, xz, yz = b + d, c + g, f + h
    rows = torch.stack(
        (
            torch.stack((1 + a + e + i, wx, wy, wz), 1),
            torch.stack((wx, 1 + a - e - i, xy, xz), 1),
            torch.stack((wy, xy, 1 - a + e - i, yz), 1),
            torch.stack((wz, xz, yz, 1 - a - e + i), 1),
        ),
        1,
    )
    index = rows.diagonal(dim1=1, dim2=2).argmax(1)
    return F.normalize(rows[torch.arange(len(rows), device=frame.device), index], dim=1)


def _sh2(rays, sh):
    # Real 3DGS harmonics in the triangle frame. RGB supplies the constant term.
    x, y, z = F.normalize(rays, dim=1, eps=1e-7).unbind(1)
    basis = torch.stack(
        (
            -0.4886025119 * y,
            0.4886025119 * z,
            -0.4886025119 * x,
            1.0925484306 * x * y,
            -1.0925484306 * y * z,
            0.3153915653 * (2 * z.square() - x.square() - y.square()),
            -1.0925484306 * x * z,
            0.5462742153 * (x.square() - y.square()),
        ),
        1,
    )
    return (basis[:, None] @ sh).squeeze(1)


class TriangleSplats(nn.Module):
    """Fixed face/barycentric anchors, trainable tangent/bitangent/normal offsets.

    Rebuild the optimizer whenever densify or prune returns a positive count.
    """

    def __init__(
        self, triangles, regions, face_ids, bary, offsets, scales, rgb, hair=None
    ):
        super().__init__()
        if (
            triangles.ndim != 2
            or triangles.shape[1] != 3
            or not len(triangles)
            or triangles.dtype not in (torch.int32, torch.int64)
            or triangles.min() < 0
        ):
            raise ValueError("Expected nonnegative triangle indices [F,3]")
        if (
            regions.shape != (len(triangles),)
            or regions.dtype != torch.uint8
            or regions.max() > 8
        ):
            raise ValueError("Expected uint8 regions [F] in 0..8")
        if (
            face_ids.ndim != 1
            or not len(face_ids)
            or face_ids.dtype != torch.int64
            or face_ids.min() < 0
            or face_ids.max() >= len(triangles)
        ):
            raise ValueError("Expected valid int64 face_ids [N]")
        n = len(face_ids)
        if hair is None:
            hair = torch.zeros_like(face_ids, dtype=torch.bool)
        if hair.shape != (n,) or hair.dtype != torch.bool or hair.device != rgb.device:
            raise ValueError("Expected boolean hair mask [N] on the splat device")
        for value in (triangles, regions, face_ids, bary, offsets, scales):
            if value.device != rgb.device:
                raise ValueError("Expected all inputs on one device")
        for value in (bary, offsets, scales, rgb):
            if (
                value.shape != (n, 3)
                or value.dtype != torch.float32
                or not torch.isfinite(value).all()
            ):
                raise ValueError("Expected finite float32 splat attributes [N,3]")
        if bary.min() < 0 or not torch.allclose(
            bary.sum(1), torch.ones_like(bary[:, 0])
        ):
            raise ValueError("Expected normalized barycentric weights")
        if scales.min() <= 0 or rgb.min() < 0 or rgb.max() > 1:
            raise ValueError("Expected positive scales and RGB in [0,1]")

        self.register_buffer("triangles", triangles.clone())
        self.register_buffer("regions", regions.clone())
        self.register_buffer("face_ids", face_ids.clone())
        self.register_buffer("hair", hair.clone())
        self.register_buffer("bary", bary.detach().clone())
        self.register_buffer("scales", scales.detach().clone())
        self.register_buffer("view", torch.eye(4).to(rgb)[None], persistent=False)
        self.offsets = nn.Parameter(offsets.detach().clone())
        self.quats = nn.Parameter(F.pad(rgb.new_zeros(n, 3), (1, 0), value=1))
        self.log_scale = nn.Parameter(torch.zeros_like(scales))
        self.rgb = nn.Parameter(rgb.detach().clone())
        self.sh = nn.Parameter(rgb.new_zeros(n, 8, 3))
        self.opacity_logits = nn.Parameter(rgb.new_zeros(n))
        self.features = nn.Parameter(rgb.new_zeros(n, 32))

    def optimizer_groups(self):
        # Geometry rates from quality_fit, converting centimetres to metres.
        rates = {
            "offsets": 8e-6,
            "quats": 5e-4,
            "log_scale": 1.6e-3,
            "rgb": 1e-3,
            "sh": 4e-5,
            "opacity_logits": 2e-3,
            "features": 2e-4,
        }
        return [
            {"params": [p], "lr": rates[name]}
            for name, p in self.named_parameters()
            if p.requires_grad
        ]

    def _local(self, ids=slice(None)):
        q = self.quats[ids]
        identity = self.view[0, 0]  # (1, 0, 0, 0) in gsplat wxyz order
        q = torch.where(q.norm(dim=1, keepdim=True) < 1e-7, identity, q)
        return F.normalize(q, dim=1), self.scales[ids] * self.log_scale[ids].clamp(
            -6, 1.5
        ).exp()

    def _geometry(self, vertices):
        if (
            vertices.ndim != 2
            or vertices.shape[1] != 3
            or vertices.dtype != torch.float32
            or vertices.device != self.offsets.device
            or not (
                torch.isfinite(vertices).all() & (self.triangles.max() < len(vertices))
            )
        ):
            raise ValueError("Expected finite float32 vertices [V,3] covering the mesh")
        corners = vertices[self.triangles[self.face_ids]]
        a, b, c = corners.unbind(1)
        # Google GNM compute_vertex_normals winding. Suppress collapsed faces.
        edge = b - a
        t = F.normalize(edge, dim=1, eps=1e-7)
        cross = torch.linalg.cross(t, c - a)
        valid = (edge.norm(dim=1) > 1e-7) & (cross.norm(dim=1) > 1e-7)
        normal = F.normalize(cross, dim=1, eps=1e-7)
        frame = torch.stack((t, torch.linalg.cross(normal, t), normal), 2)
        frame = torch.where(valid[:, None, None], frame, self.view[:, :3, :3])
        center = (self.bary[..., None] * corners).sum(1)
        means = center + (frame @ self.offsets[..., None]).squeeze(-1)
        q, scales = self._local()
        w, u = _frame_quat(frame).split((1, 3), 1)
        s, v = q.split((1, 3), 1)
        quats = torch.cat(
            (
                w * s - (u * v).sum(1, keepdim=True),
                w * v + s * u + torch.linalg.cross(u, v),
            ),
            1,
        )
        rays = (frame.mT @ means[..., None]).squeeze(-1)
        # A saturated SH colour still needs a gradient back into the gamut.
        raw = self.rgb + _sh2(rays, self.sh)
        colors = raw + (raw.clamp(0, 1) - raw).detach()
        return means, quats, scales, self.opacity_logits.sigmoid() * valid, colors

    def forward(self, vertices, K, width, height, *, features=True):
        """Return black-premultiplied RGB, alpha and optional 32 features in CHW."""
        if (
            K.shape != (3, 3)
            or K.dtype != torch.float32
            or K.device != self.view.device
            or not (torch.isfinite(K).all() & (K[0, 0] > 0) & (K[1, 1] > 0))
            or type(width) is not int
            or type(height) is not int
            or min(width, height) < 1
        ):
            raise ValueError(
                "Expected float32 pixel intrinsics [3,3] and positive image size"
            )
        means, quats, scales, opacity, colors = self._geometry(vertices)
        from gsplat import rasterization

        image, alpha, _ = rasterization(
            means,
            quats,
            scales,
            opacity,
            torch.cat((colors, self.features), 1) if features else colors,
            viewmats=self.view,
            Ks=K[None],
            width=width,
            height=height,
            packed=False,
        )
        channels = image[0].permute(2, 0, 1)
        return (
            channels[:3],
            alpha[0].permute(2, 0, 1),
            channels[3:] if features else None,
        )

    def _select(self, ids):
        self.face_ids = self.face_ids[ids]
        self.hair = self.hair[ids]
        self.bary = self.bary[ids]
        self.scales = self.scales[ids]
        for name, p in self.named_parameters():
            setattr(self, name, nn.Parameter(p[ids], requires_grad=p.requires_grad))

    @torch.no_grad()
    def densify(self, score, budget):
        """Split up to budget splats on their longest trained local axis."""
        n = len(self.face_ids)
        if score.shape != (n,) or not torch.isfinite(score).all():
            raise ValueError("Expected finite scores [N]")
        if type(budget) is not int or budget < 0:
            raise ValueError("Expected a nonnegative split count")
        count = min(budget, n, 1_000_000 - n)
        if count <= 0:
            return 0
        priority = score.to(self.offsets).abs()
        # Both children must survive an immediate prune.
        priority[self.opacity_logits.sigmoid() <= 1 - (1 - _MIN_OPACITY) ** 2] = 0
        values, ids = priority.topk(count)
        ids = ids[values > 0]
        if not len(ids):
            return 0
        q, scales = self._local(ids)
        length, axis = scales.max(1, keepdim=True)
        unit = torch.zeros_like(scales).scatter_(1, axis, 1)
        w, v = q.split((1, 3), 1)
        direction = unit + 2 * torch.linalg.cross(
            v, torch.linalg.cross(v, unit) + w * unit
        )
        shift = 0.6 * length * direction
        # (1 - child_alpha)^2 = 1 - parent_alpha, evaluated in logit space.
        logits = self.opacity_logits[ids]
        child = logits - F.softplus(0.5 * F.softplus(logits))
        self._select(torch.cat((torch.arange(n, device=ids.device), ids)))
        self.offsets[ids] -= shift
        self.offsets[n:] += shift
        self.scales[ids] *= 1 - 0.2 * unit
        self.scales[n:] = self.scales[ids]
        self.opacity_logits[ids] = child
        self.opacity_logits[n:] = child
        return len(ids)

    @property
    def labels(self):
        return self.regions[self.face_ids].masked_fill(self.hair, 7)

    @torch.no_grad()
    def prune(self):
        """Keep eyes, lids, both dental arches and tongue, including descendants."""
        labels = self.labels
        protected = (labels >= 1) & (labels <= 5)
        remove = (self.opacity_logits.sigmoid() < _MIN_OPACITY) & ~protected
        count = int(remove.sum())
        if count:
            self._select(torch.where(~remove)[0])
        return count
