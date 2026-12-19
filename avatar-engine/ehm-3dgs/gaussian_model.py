"""Personal 3D Gaussians in neutral rig space, with distances in metres."""

import torch
from torch import nn
from torch.nn import functional as F


def _rotation_quats(rotation):
    a, b, c, d, e, f, g, h, i = rotation.flatten(1).unbind(1)
    # Rows of 4 q q^T. The largest diagonal selects a stable row even at pi.
    wx, wy, wz = h - f, c - g, d - b
    xy, xz, yz = b + d, c + g, f + h
    rows = torch.stack(
        (
            torch.stack((1 + a + e + i, wx, wy, wz), dim=1),
            torch.stack((wx, 1 + a - e - i, xy, xz), dim=1),
            torch.stack((wy, xy, 1 - a + e - i, yz), dim=1),
            torch.stack((wz, xz, yz, 1 - a - e + i), dim=1),
        ),
        dim=1,
    )
    index = rows.diagonal(dim1=1, dim2=2).argmax(1)
    return F.normalize(rows[torch.arange(len(rows), device=rows.device), index], dim=1)


def _multiply(left, right):
    w, u = left.split((1, 3), dim=1)
    s, v = right.split((1, 3), dim=1)
    return torch.cat(
        (
            w * s - (u * v).sum(1, keepdim=True),
            w * v + s * u + torch.linalg.cross(u, v),
        ),
        dim=1,
    )


def _uv_frame(vertices, triangles, bary):
    corners = vertices[triangles]
    center = (bary[..., None] * corners).sum(1)
    a, b, c = corners.unbind(1)
    # GUAVA uses the first edge, the face normal and the negative altitude axis.
    length = (b - a).norm(dim=1, keepdim=True).clamp_min(1e-10)
    edge = (b - a) / length
    normal = F.normalize(torch.linalg.cross(edge, c - a), dim=1, eps=1e-10)
    third = F.normalize(torch.linalg.cross(edge, normal), dim=1, eps=1e-10)
    height = (third * (c - a)).sum(1, keepdim=True).abs()
    return center, torch.stack((edge, normal, third), dim=2), (length + height) / 2


def _sh2(means, rotations, coefficients):
    # Camera at the origin. Express each ray in the neutral rig / UV frame.
    rays = (rotations.mT @ means.unsqueeze(-1)).squeeze(-1)
    x, y, z = F.normalize(rays, dim=1).unbind(1)
    # Real 3DGS harmonics in degree order. RGB already supplies the constant term.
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
        dim=1,
    )
    return (basis.unsqueeze(1) @ coefficients).squeeze(1)


class _Refiner(nn.Module):
    def __init__(self):
        super().__init__()
        self.net = nn.Sequential(
            nn.Conv2d(3, 8, 3, padding=1), nn.SiLU(), nn.Conv2d(8, 3, 1)
        )
        nn.init.zeros_(self.net[-1].weight)
        nn.init.zeros_(self.net[-1].bias)

    def forward(self, rgb, alpha=1.0):
        return (rgb + alpha * self.net(rgb)).clamp(0, 1)


class PersonalAvatar(nn.Module):
    def __init__(self, prior: dict, pose_dim: int):
        super().__init__()
        n = len(prior["means"])
        if n == 0 or pose_dim < 1:
            raise ValueError("Expected Gaussians and a positive pose_dim")
        shapes = {
            "means": (n, 3),
            "quats": (n, 4),
            "scales": (n, 3),
            "opacities": (n,),
            "colors": (n, 3),
            "anchors": (n,),
        }
        for name, shape in shapes.items():
            value = prior[name].detach()
            if value.shape != shape or not torch.isfinite(value).all():
                raise ValueError(f"Expected finite {name} with shape {shape}")
            if name == "anchors":
                if value.dtype != torch.int64 or value.min() < 0:
                    raise ValueError("Expected nonnegative int64 anchors")
            elif not value.is_floating_point():
                raise ValueError(f"Expected floating-point {name}")
            self.register_buffer(name, value.clone())

        if (self.quats.norm(dim=1) == 0).any() or self.scales.min() <= 0:
            raise ValueError("Expected nonzero quats and positive scales")
        if self.opacities.min() <= 0 or self.opacities.max() >= 1:
            raise ValueError("Expected opacities in (0, 1)")
        if self.colors.min() < 0 or self.colors.max() > 1:
            raise ValueError("Expected colors in [0, 1]")
        self.quats = F.normalize(self.quats, dim=1)
        self.vertex_count = n
        if "uvTriangles" in prior or "uvBary" in prior:
            triangles, bary = prior.get("uvTriangles"), prior.get("uvBary")
            if triangles is None or bary is None or triangles.shape[1:] != (3,):
                raise ValueError("Expected uvTriangles and uvBary [Nuv,3]")
            self.vertex_count = n - len(triangles)
            if (
                triangles.dtype != torch.int64
                or self.vertex_count < 1
                or (triangles < 0).any()
                or (triangles >= self.vertex_count).any()
            ):
                raise ValueError("Expected uvTriangles indexing the vertex prefix")
            if (
                bary.dtype != torch.float32
                or bary.shape != triangles.shape
                or (bary < 0).any()
                or not torch.allclose(bary.sum(1), torch.ones_like(bary[:, 0]))
            ):
                raise ValueError("Expected normalized uvBary weights")
            self.register_buffer("uvTriangles", triangles.detach().clone())
            self.register_buffer("uvBary", bary.detach().clone())
            # The neutral positions are immutable. Recomputing the same 200k
            # triangle frames on every pose wastes both training and render time.
            neutral = _uv_frame(
                self.means[: self.vertex_count], self.uvTriangles, self.uvBary
            )
            for name, value in zip(
                ("uvOrigin", "uvFrame", "uvSize"), neutral, strict=True
            ):
                self.register_buffer(name, value, persistent=False)
        self.register_buffer(
            "view", torch.eye(4).to(self.means)[None], persistent=False
        )

        self.offset = nn.Parameter(torch.zeros_like(self.means))
        self.rotation = nn.Parameter(torch.zeros_like(self.means))
        self.log_scale = nn.Parameter(torch.zeros_like(self.scales))
        self.opacity_delta = nn.Parameter(torch.zeros_like(self.opacities))
        self.color_delta = nn.Parameter(torch.zeros_like(self.colors))
        self.pose_weights = nn.Linear(pose_dim, 4, bias=False).to(self.means)
        self.basis = nn.Parameter(self.means.new_empty(n * 3, 4).normal_(std=0.01))
        self.neural = "features" in prior
        self.quality = False
        self.premium = False
        self.with_hands = True
        if self.neural:
            from neural_detail import NeuralRefiner

            for name, channels in (("features", 29), ("regions", 3)):
                value = prior[name]
                if (
                    value.shape != (n, channels)
                    or value.dtype != torch.float32
                    or not torch.isfinite(value).all()
                ):
                    raise ValueError(f"Invalid {name} buffer")
                self.register_buffer(name, value.detach().clone())
            if self.regions.min() < 0 or self.regions.max() > 1:
                raise ValueError("Invalid surface weights")
            self.refiner = NeuralRefiner()
            nn.init.zeros_(self.basis)
            # Mapped expression, jaw, gaze and eyelids drive local colour
            # variation. Arm movement must not condition the inside of the mouth.
            if pose_dim != 217:
                raise ValueError("Neural EHM requires 217 pose parameters")
            self.expression = nn.Sequential(
                nn.Linear(61, 16), nn.SiLU(), nn.Linear(16, 6), nn.Tanh()
            )
            self.tint = nn.Parameter(torch.zeros(n * 3, 6))
        else:
            self.refiner = _Refiner().to(self.means)

    def enable_quality(self, *, premium=False, with_hands=True):
        if not self.neural or self.quality:
            raise ValueError("Expected unmodified GUAVA model")
        params = self.refiner.enable_quality(premium=premium, with_hands=with_hands)
        self.quality = True
        self.premium = premium
        self.with_hands = with_hands
        self.features = nn.Parameter(self.features)
        if premium:
            self.sh = nn.Parameter(self.colors.new_zeros(len(self.means), 8, 3))
            self.vertex_delta = nn.Parameter(
                torch.zeros_like(self.means[: self.vertex_count])
            )
            self.correctives = nn.Sequential(
                nn.Linear(79, 32, bias=False), nn.SiLU(), nn.Linear(32, 10, bias=False)
            ).to(self.means)
            nn.init.zeros_(self.correctives[-1].weight)
            self._neighbors = None
        return params

    def trained_scales(self, ids=slice(None)):
        bounds = (-6.0, 1.5) if self.premium else (-8, 8)
        return self.scales[ids] * self.log_scale[ids].clamp(*bounds).exp()

    def opacity_logits(self, ids=slice(None)):
        delta = self.opacity_delta[ids]
        if self.neural and not self.quality:
            delta = torch.lerp(delta, delta.clamp(-0.15, 0.15), self.regions[ids, 0])
        return self.opacities[ids].logit() + delta

    def deform(self, transforms, pose):
        pose_dim = self.pose_weights.in_features
        if transforms.shape[1:] != (3, 4) or pose.shape != (pose_dim,):
            raise ValueError("Expected transforms [K,3,4] and pose [pose_dim]")
        k = self.vertex_count
        anchors = self.anchors[:k]
        rigid = transforms.index_select(0, anchors)
        weights = self.pose_weights(pose)
        if self.premium:
            # export_rig: root, 21 body joints, both hands, then 61 face values.
            # SMPL-X joints 12..17 are neck, collars, head and shoulders.
            state = torch.cat((pose[156:], pose[36:54]))
            motion, tint_delta = self.correctives(state).split((4, 6))
            weights = weights + motion
        # Local offsets and the four pose modes are in centimetres.
        local = self.means + 0.01 * (
            self.offset + (self.basis @ weights.tanh()).view_as(self.means)
        )
        vertices = local[:k]
        if self.premium:
            vertices = vertices + 0.01 * self.vertex_delta
        means = (rigid[:, :, :3] @ vertices[:, :, None]).squeeze(-1) + rigid[:, :, 3]
        rig_quats = _rotation_quats(transforms[:, :, :3]).index_select(0, anchors)
        scales = self.trained_scales()
        rotations = rigid[:, :, :3]
        if k < len(local):
            # Undo the neutral face transform, then apply the optimized posed face.
            center, frame, scale = _uv_frame(means, self.uvTriangles, self.uvBary)
            rotation = frame @ self.uvFrame.mT
            size = self.uvSize.clamp_min(1e-5) if self.premium else self.uvSize
            ratio = scale / size
            offset = (rotation @ (local[k:] - self.uvOrigin).unsqueeze(-1)).squeeze(-1)
            means = torch.cat((means, center + ratio * offset))
            rig_quats = torch.cat((rig_quats, _rotation_quats(rotation)))
            scales = torch.cat((scales[:k], scales[k:] * ratio))
            if self.premium:
                rotations = torch.cat((rotations, rotation))
        delta = F.pad(self.rotation, (1, 0), value=1)
        quats = F.normalize(_multiply(rig_quats, _multiply(self.quats, delta)), dim=1)
        color_delta = self.color_delta
        if self.neural:
            # Cropped wrists otherwise acquire the sleeve's colour and disappear
            # when they move in front of skin. Keep a bounded MANO residual.
            if not self.quality:
                hands = self.regions[:, 0]
                color_delta = torch.lerp(
                    color_delta, color_delta.clamp(-0.035, 0.06), hands[:, None]
                )
            expression = self.expression(pose[156:])
            region = self.regions[:, 2:3]
            if self.premium:
                expression = expression + tint_delta.tanh()
                region = torch.maximum(region, self.regions[:, 1:2])
            tint = (self.tint @ expression).view_as(self.colors)
            color_delta = color_delta + region * tint
        opacities = self.opacity_logits().sigmoid()
        if self.premium:
            color_delta = color_delta + _sh2(means, rotations, self.sh)
            if not self.with_hands:
                # Keep fixed shapes for graph replay, including mixed wrist triangles.
                opacities = opacities.masked_fill(self.regions[:, 0] > 0, 0)
        colors = (self.colors + color_delta).clamp(0, 1)
        return means, quats, scales, opacities, colors

    def _laplacian_loss(self):
        triangles = getattr(self, "uvTriangles", None)
        delta = self.vertex_delta
        if triangles is None or not len(triangles):
            self._neighbors = None
            return delta[:0].sum()
        # UV splits repeat faces. Cache unique directed edges only during training,
        # keyed by the actual buffer since pruning can restore the old row count.
        if self._neighbors is None or self._neighbors[0] is not triangles:
            k = self.vertex_count
            a, b = triangles.flatten(), triangles.roll(-1, 1).flatten()
            edges = torch.cat((a * k + b, b * k + a)).unique()
            src, dst = edges // k, edges % k
            valid = src != dst
            src, dst = src[valid], dst[valid]
            vertices, degree = torch.unique_consecutive(src, return_counts=True)
            self._neighbors = triangles, vertices, dst, degree
        _, vertices, dst, degree = self._neighbors
        if not len(vertices):
            return delta[:0].sum()
        average = torch.segment_reduce(delta[dst], "mean", lengths=degree, unsafe=True)
        return (delta[vertices] - average).square().mean()

    def regularization(self):
        penalty = sum(
            p.square().mean()
            for p in (
                self.offset,
                self.rotation,
                self.log_scale,
                self.opacity_delta,
                self.color_delta,
                self.basis,
            )
        )

        if self.premium:
            penalty = penalty + self.tint.square().mean() + self.sh.square().mean()
            penalty = penalty + self._laplacian_loss()
        return penalty

    def feature_colors(self, colors, *, separate=False):
        personal = self.refiner.personal
        if (getattr(self, "premium", False) and not self.with_hands) or (
            personal is None and not separate
        ):
            return torch.cat((colors, self.features), 1)
        # Carry visibility through the same depth ordering as the learned features.
        hands, face, details = self.regions.unbind(1)
        if separate or personal.hands is not None:
            return torch.cat(
                (
                    colors,
                    self.features,
                    torch.maximum(face, details)[:, None],
                    hands[:, None],
                ),
                1,
            )
        # Preserve the combined channel of guava-32-detail-v1 on replay.
        weight = torch.maximum(torch.maximum(face, details), 0.25 * hands)
        return torch.cat((colors, self.features, weight[:, None]), 1)

    def raster(self, transforms, pose, intrinsics, width, height, *, detail):
        *geometry, colors = self.deform(transforms, pose)
        if detail:
            colors = self.feature_colors(colors)
        elif self.neural:
            # The fourth channel is a depth-tested weight for training only.
            weight = self.regions @ self.regions.new_tensor([0.75, 1.5, 6.0])
            colors = torch.cat((colors, weight[:, None]), 1)
        return self.splat(geometry, colors, intrinsics, width, height)

    def splat(self, geometry, colors, intrinsics, width, height):
        from gsplat import rasterization

        rgb, alpha, _ = rasterization(
            *geometry,
            colors,
            viewmats=self.view,
            Ks=intrinsics[None],
            width=width,
            height=height,
            packed=False,
        )
        alpha = alpha[0, :, :, 0].clamp(0, 1)
        return rgb[0].permute(2, 0, 1), alpha

    def forward(
        self, transforms, pose, intrinsics, width: int, height: int, *, face_points=None
    ):
        features, alpha = self.raster(
            transforms, pose, intrinsics, width, height, detail=self.neural
        )
        image = self.refiner(features, alpha)
        if hasattr(self.refiner, "anatomy"):
            image = self.refiner.anatomy(
                image,
                alpha,
                self.means[: self.vertex_count],
                transforms,
                pose,
                intrinsics,
                face_points,
            )
        return image, alpha
