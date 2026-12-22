"""Camera-driven Studio v2 GNM head and 3D Gaussian hair/torso shell."""

import argparse
import json
import subprocess as sp
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Condition, Thread

import cv2 as cv
import numpy as np
import torch
from gsplat import rasterization
from safetensors.torch import load_file
from torch.nn import functional as F

from blind_gate import _splats
from camera_rig import Camera
from live_shell import FastFit, Fitter, Graph, avg, ease, project_points, tensor
from teacher_detail import StyleUNet, render_detail


def compact_features(net, features):
    # The first 1x1 projection commutes with alpha compositing. Keep its bias after rasterization.
    layer = net.full_res
    proj = layer.weight[:, :, 0, 0]
    compact = torch.nn.Conv2d(20, 16, 1, device=proj.device)
    compact.weight[:, :, 0, 0].copy_(
        torch.cat((proj[:, :4], torch.eye(16, device=proj.device)), 1)
    )
    compact.bias.copy_(layer.bias)
    net.full_res = compact
    return features @ proj[:, 4:].T


def validate(data):
    n = len(data["map_norm"])
    m = len(data["bank"])
    shapes = {
        "bank": (m, 3600),
        "anchors": (m, 19680, 3),
        "k": (3, 3),
        "color": (m, 921600, 3),
        "points": (m, 320, 180, 4),
        "weight": (m, 320, 180, 1),
        "lag": (m, 320, 180, 1),
        "background": (1280, 2, 3),
        "map_mean": (59040,),
        "map_center": (958,),
        "map_weights": (958, 48),
        "map_ref": (n, 958),
        "map_local": (n, 48),
        "map_norm": (n,),
        "map_basis": (48, 59040),
    }
    if (
        not 2 <= m <= 32
        or not 48 <= n <= 1024
        or any(data[k].shape != shape for k, shape in shapes.items())
    ):
        raise ValueError("Invalid Studio v2 calibration")
    if "photo" in data and (
        data["photo"].shape != (m,)
        or data["photo"].dtype != torch.bool
        or data["photo"][-1]
    ):
        raise ValueError("Invalid photo view metadata")
    skin = data["skin"]
    if (
        skin.ndim != 1
        or not len(skin)
        or skin.dtype not in (torch.int32, torch.int64)
        or skin.min() < 0
        or skin.max() >= 17821
        or data["color"].dtype != torch.uint8
        or data["points"][..., 2].min() <= 0
        or data["anchors"][..., 2].min() <= 0
        or not torch.allclose(
            data["k"],
            torch.tensor([[1280.0, 0.0, 360.0], [0.0, 1280.0, 640.0], [0.0, 0.0, 1.0]]),
        )
    ):
        raise ValueError("Invalid geometry or intrinsics")


def shader(channels=13):
    model = StyleUNet()
    model.full_res = torch.nn.Conv2d(channels, 16, 1)
    return model.cuda().to(memory_format=torch.channels_last)


def shade(net, x):
    with torch.autocast("cuda", dtype=torch.bfloat16):
        delta = net((x - 0.4) * 4)
    return (x[:, :3] + delta.float().tanh() * 0.35).clamp(0, 1)


def connected_background(gray):
    # Stop at the first silhouette edge, even if the nose matches the backdrop farther in.
    panels = torch.stack((gray[:720, :260], gray[:720, -260:].flip(1)))
    panels = F.avg_pool2d(panels, 3, 1, 1, count_include_pad=False)
    reference = panels[:, :, :12].mean(2, keepdim=True)
    grad = F.pad((panels[:, :, 4:] - panels[:, :, :-4]).abs(), (4, 0))
    edge = (grad > 6) | ((panels - reference).abs() > 21)
    mask = (edge.int().cumsum(2) == 0) & (reference > 98) & (reference < 166)
    band = torch.cat((mask[0], torch.zeros_like(mask[0, :, :200]), mask[1].flip(1)), 1)
    return avg(band[None].float(), 3)[0]


def load_weights(root, name):
    state = load_file(root / (name + ".safetensors"))
    # Integral colour banks cannot contain NaNs. A full-size boolean mask
    # would temporarily allocate another 422 MiB for the Studio RGB bank.
    if any(
        (t.is_floating_point() or t.is_complex()) and not t.isfinite().all()
        for t in state.values()
    ):
        raise ValueError(f"Nonfinite {name} weights")
    return state


class GaussianPortrait:
    @torch.inference_mode()
    def __init__(self, root, data):
        self.idx = -1
        k = data["k"].cuda()
        self.model = model = _splats(load_weights(root, "splats")).cuda()
        self.net = StyleUNet().cuda().eval().to(memory_format=torch.channels_last)
        self.net.load_state_dict(load_weights(root, "detail"))
        tri, r = model.triangles.cpu().numpy(), model.regions.cpu().numpy()
        self.tri, self.labels = tri, r
        anatomy = torch.zeros(data["anchors"].shape[1], device="cuda")
        anatomy[data["skin"]] = 1
        anatomy[np.unique(tri[(r > 0) & (r <= 6)])] = 1
        features = compact_features(self.net, model.features)
        membership = (anatomy[model.triangles[model.face_ids]] * model.bary).sum(
            1, keepdim=True
        )
        # Use the nearest skin vertex of the frontal speech calibration as the nose tip.
        frontal = data["anchors"][-1].cuda()
        skin = frontal[data["skin"]]
        tip = skin[skin[:, 2].argmin()]
        nose = (frontal[model.triangles[model.face_ids]].mean(1) - tip).norm(dim=1)
        self.features = torch.cat(
            (
                features,
                ease((membership - 0.82) / 0.18),
                torch.maximum(
                    ((model.labels >= 1) & (model.labels <= 6)).float(),
                    ease((0.044 - nose) / 0.016),
                )[:, None],
            ),
            1,
        )
        self.k = k
        self.inv = torch.linalg.inv(k).T
        self.quat = F.pad(torch.zeros((921600, 3), device="cuda"), (1, 0), value=1)
        self.opacity = torch.full((921600,), 0.999, device="cuda")
        self.hair = None
        self.foreground = None
        self.wall = None  # TurnRig: static backdrop share per lattice cell
        self.crop = k.clone()

        y, x = torch.meshgrid(
            torch.arange(1280, device="cuda"),
            torch.arange(720, device="cuda"),
            indexing="ij",
        )
        self.pixels = torch.stack((x, y), -1).float()
        self.last = tensor(np.eye(3, 4))
        self.half = tensor([216, 256])
        self.grid = self.pixels[:512, :432] + 0.5
        self.luma = tensor([0.299, 0.587, 0.114])
        x, y = self.grid.unbind(2)
        self.feather = ease(
            torch.minimum(torch.minimum(y, 512 - y), torch.minimum(x, 432 - x)) / 20
        )
        x, y = self.pixels[::2, ::2].unbind(-1)
        self.border = ease((360 - (x + 0.5 - 360).abs()) / 38)
        self.bottom = ease((640 - (y + 0.5 - 640).abs()) / 65)
        self.inward = torch.sign(360 - x)
        self.slope = (
            torch.where(x < 360, 1.14, -0.34)
            * ease((y - 590) / 80)
            * ease((880 - y) / 75)
        )

    def shell(self, head, body, motion, light):
        if self.hair is not None:
            bound = self.hair.bound
        else:
            p = self.points
            h = (p @ head.T).lerp(p @ self.last.T, self.lag)
            bound = (p @ body.T).lerp(h, self.weight)
        if self.wall is not None:
            # Wall cells keep their rest depth, so the head turn does not move their splats.
            bound = bound.lerp(self.points[..., :3], self.wall[..., None])
        # Preserve outward motion. Only pin the solid sleeve below the shoulder
        # edge (y > 690) so wall and upper hair move freely without comb tearing.
        dx, dy = motion.unbind(-1)
        y_half = self.pixels[::2, ::2, 1]
        pin = (1 - self.border) * ease((y_half - 690) / 30)
        edge = torch.where(dx * self.inward > 0, dx * pin, 0)
        flow = torch.stack((dx - edge, (dy + edge * self.slope) * self.bottom), -1)
        low = torch.cat(
            [
                flow,
                F.interpolate(
                    bound[..., 2][None, None],
                    scale_factor=2,
                    mode="bilinear",
                    align_corners=False,
                )[0, 0, :, :, None],
            ],
            -1,
        )
        full = F.interpolate(
            low.permute(2, 0, 1)[None],
            (1280, 720),
            mode="bilinear",
            align_corners=False,
        )[0].permute(1, 2, 0)
        # gsplat samples half-integer pixel centres, OpenCV flow uses integers.
        uv = self.pixels + 0.5 + full[..., :2]
        xyz = (F.pad(uv, (0, 1), value=1) @ self.inv * full[..., 2:]).reshape(-1, 3)
        dv, du = torch.gradient(uv, dim=(0, 1))
        # On the 7 px stretched shirt border, expand splats isotropically to
        # match the local step so no background stripes leak through gaps.
        edge_full = F.interpolate(
            pin[None, None],
            (1280, 720),
            mode="bilinear",
            align_corners=False,
        )[0, 0, :, :, None]
        blend_edge = ease((edge_full - 0.05) / 0.25)
        raw_spread = torch.stack((du.norm(dim=-1), dv.norm(dim=-1)), dim=-1).clamp_min(1)
        iso = raw_spread.amax(-1, keepdim=True).clamp_max(8.0)
        spread = raw_spread.clamp_max(2.4).lerp(iso, blend_edge)
        radii = self.hair.radii if self.hair is not None else 0.368
        if self.hair is not None:
            radii = radii.lerp(torch.full_like(radii, 0.42), blend_edge)
        scale = (
            xyz[:, 2:]
            * F.pad((radii * spread).reshape(-1, 2), (0, 1), value=0.15)
            / self.k[0, 0]
        )
        color = self.color + light
        if self.foreground is not None:
            color = torch.cat((color * self.foreground, self.foreground), 1)
        quat = self.hair.quat if self.hair is not None else self.quat
        if self.hair is not None:
            quat = quat.lerp(self.quat, blend_edge.reshape(-1, 1))
        pix, mask, _ = rasterization(
            xyz.contiguous(),
            quat,
            scale,
            self.opacity,
            color.clamp(0, 1),
            viewmats=self.model.view,
            Ks=self.k[None],
            width=720,
            height=1280,
            packed=False,
            render_mode="RGB+ED",
            eps2d=0.018,
        )
        alpha = mask[0]
        # Close subpixel gaps in colour and expected depth together.
        rgb = pix[0, ..., :3]
        if self.foreground is not None:
            # Reconstruct foreground contrast relative to the stationary plate.
            # Subpixel coverage tending to zero must not darken the backdrop.
            rgb = rgb - self.shoulders.plate * pix[0, ..., 3:4]
        packed = torch.cat((rgb, pix[0, ..., -1:] * alpha, alpha), -1)
        local = avg(packed.permute(2, 0, 1), 5).permute(1, 2, 0)
        covered = local.lerp(packed, ease((alpha - 0.025) / 0.19))
        result = covered[:, :, :4] / covered[:, :, 4:].clamp_min(0.001)
        rgb = result[..., :3]
        if self.foreground is not None:
            rgb = rgb + self.shoulders.plate
        return rgb.contiguous(), result[..., 3]

    def fit_shift(self, proxy, occ, target):
        lum = (proxy[0] @ self.luma) * 255 / occ[0, :, :, 0].clamp_min(0.02)
        conf = ease((occ[0, :, :, 0] - 0.85) / 0.14)

        shift = None
        for k, r in [(25, 6), (15, 5), (9, 4)]:
            if shift is None:
                est = target
            else:
                fine = F.interpolate(
                    shift[None], lum.shape, mode="bilinear", align_corners=False
                )[0].permute(1, 2, 0)
                est = F.grid_sample(
                    target[None, None],
                    ((self.grid + fine) / self.half - 1)[None],
                    padding_mode="border",
                    align_corners=False,
                )[0, 0]
            gy, gx = torch.gradient(lum * 0.65 + est * 0.35)
            e = (est - lum).clamp(-40, 40)
            dx2, xy, dy2, xe, ye = F.avg_pool2d(
                conf * torch.stack([gx * gx, gx * gy, gy * gy, gx * e, gy * e]),
                k,
                4,
                k // 2,
            )
            det = (dx2 + r) * (dy2 + r) - xy.square()
            update = (
                torch.stack([xy * ye - (dy2 + r) * xe, xy * xe - (dx2 + r) * ye]) / det
            )
            shift = (
                update.clamp(-2, 2)
                if shift is None
                else shift + 0.88 * update.clamp(-1.6, 1.6)
            )
        return shift

    def apply_shift(self, m, shift):
        uv = project_points(m, self.crop)
        delta = F.grid_sample(
            shift[None],
            ((uv + 1.5) / self.half - 1)[None, None],
            align_corners=False,
        )[0, :, 0].T
        return m[:, :2] + 0.95 * delta.clamp(-4.3, 4.3) * m[:, 2:] / self.k[0, 0]


class Studio(GaussianPortrait):
    @torch.inference_mode()
    def __init__(self, root, learning=False):
        self.learning = learning
        self.align = Graph(self._align)
        self.finish = Graph(self._finish)
        self.relight = Graph(self._expose)
        self.cast = tensor([[-0.55, 0.32, -0.46], [-2.07, 1.16, -1.5]])

        data = load_weights(root, "live")
        validate(data)
        self.photos = (
            data["photo"].tolist() if "photo" in data else [False] * len(data["bank"])
        )
        if not learning:
            self.shader = shader().eval()
            self.shader.load_state_dict(load_weights(root, "shader"))
        self.skins = []
        for i in range(len(data["bank"])):
            color = data["color"][i].cuda().float() / 255
            self.skins.append(
                (
                    color,
                    *(data[name][i].cuda() for name in ("points", "weight", "lag")),
                    Fitter(color),
                )
            )
        self.color = self.skins[0][0]
        self.fit = FastFit(self.color)
        atlas = self.color.reshape(1280, 720, 3)
        x = torch.arange(720, device="cuda")[None]
        y = torch.arange(1280, device="cuda")[:, None]
        colors = data["background"].cuda()
        self.bg = colors[:, :1].lerp(colors[:, 1:], ease((x - 210) / 300)[..., None])
        self.shirt = atlas[1000:1100, 280:460].mean((0, 1))
        hair = atlas[38:80, 290:418].mean((0, 1))
        self.ink = hair.lerp(self.shirt, ease((y - 645) / 200)[..., None])
        side = (x - 360).abs()
        self.outline = torch.maximum(
            torch.maximum(ease((side - 232) / 42), ease((113 - y) / 43)),
            ease((y - 931) / 85),
        )
        self.outline = torch.maximum(
            self.outline, ease((side - 174) / 43) * ease((y - 404) / 80)
        )
        self.neck = (
            ease((y - 490) / 96) * ease((774 - y) / 124) * ease((260 - side) / 85)
        )
        self.plate = self.bg.mean(2) * 255
        self.cloth = self.ink.mean(2) * 255
        super().__init__(root, data)
        self.enamel = tensor([0.034, 0, -0.094])[:, None, None]
        self.skin_tone = tensor([0.20, -0.048, -0.288])

        self.track = Camera(
            {n: t.numpy() for n, t in data.items()},
            self.tri,
            self.labels,
            root / "face_landmarker.task",
        )

    def warmup(self):
        self.render(self.track(self.track.motions[-1].base))
        # Never bridge from the calibration portrait into a live frame.
        self.idx = -1
        self.track.landmarks.last = self.track.prev = None
        self.track.landmarks.lost = self.track.landmarks.recovered = 0
        self.track.missing = self.track.bridged = 0

    @torch.inference_mode()
    def render(self, tracked):
        v, h, b, gray, flow, i, (x, y), zones = tracked
        self.color, self.points, self.weight, self.lag, params = self.skins[i]
        head = tensor(h)
        if i != self.idx:
            self.fit.select(params)
            self.last = head
            self.idx = i
        self.viewrect = (slice(y, y + 512), slice(x, x + 432))
        self.crop[:2, 2] = self.k[:2, 2] - tensor([x, y])
        image = tensor(gray)
        surface, z = self.shell(head, tensor(b), *self.fit(image, tensor(flow)))
        self.last = head
        pigment = surface
        surface = self.relight(surface, image)
        rgb = self.face(tensor(v), surface, z, image, tensor(zones))
        if self.learning:
            return rgb
        mask = connected_background(image)
        delta = avg((image[:720] - self.plate[:720]).clamp(-12, 12)[None], 5)[0]
        rgb[:720].lerp_(self.bg[:720] + delta[..., None] / 255, mask[..., None])
        if self.photos[i]:
            rgb = self.profile_tint(rgb, image, pigment)
        return rgb.mul_(255).round_().clamp_(0, 255).byte().contiguous().cpu().numpy()

    def profile_tint(self, rgb, image, pigment):
        base = 255 * (pigment @ self.luma)
        tint = pigment - base[..., None] / 255
        out = 255 * (rgb @ self.luma)
        bias = rgb - out[..., None] / 255
        strength = (tint - bias).abs().amax(2)
        observed = avg((image - base).abs()[None], 7)[0]
        reliable = 1 - ease((observed - 6) / 26)
        fresh = tint.lerp(avg(tint.permute(2, 0, 1), 3).permute(1, 2, 0), 0.35)
        color = bias.lerp(
            fresh,
            (reliable * (0.58 + 0.42 * ease((strength - 0.017) / 0.06)))[..., None],
        )
        # Projected reference colours stay reliable when the edge of the portrait cuts through skin.
        level = out + (base - out) * reliable * ease(((image - out).abs() - 6) / 23)
        return level[..., None] / 255 + color

    def _expose(self, surface, image):
        # The observed clothing silhouette determines where background is disoccluded.
        bg = self.plate
        cloth = self.cloth
        matte = avg(image[None], 3)[0]
        frac = ((matte - cloth) / (bg - cloth)).clamp(0, 1)
        matte = ease((frac - 0.04) / 0.92)
        est = (surface.mean(-1) * 255 - cloth) / (bg - cloth)
        border = ease((torch.maximum(matte, est) - 0.30) / 0.17)
        matte = matte.lerp(frac, border * 0.77)
        blend = (
            ease(((est - matte).abs() - 0.08 + 0.055 * border) / (0.25 - 0.11 * border))
            * self.outline
        )
        surface = surface.lerp(
            self.ink.lerp(self.bg, matte[..., None]), blend[..., None]
        )
        # Refine the local tonal response, especially under dim curls.
        y = (surface @ self.luma) * 255
        err = (image - y).clamp(-45, 45)
        u, e, u2, cross = avg(torch.stack([y, err, y * y, y * err]), 3)
        gain = ((cross - u * e) / (u2 - u.square() + 11)).clamp(-0.74, 0.7)
        diff = (e * 1.04 + gain * (y - u)).clamp(-30, 30)
        chroma = surface - y[..., None] / 255
        dark = ease((66 - y) / 50)
        tint = chroma.lerp(
            avg(chroma.permute(2, 0, 1), 7).permute(1, 2, 0), 0.67 * dark[..., None]
        )
        # Meter the black level on the central dark clothing.
        cast = self.cast[0].lerp(
            self.cast[1], ease((12.6 - image[1060:, 210:440].mean()) / 3.9)
        )
        # Follow skin visible between narrow locks at the neck.
        color = tint + ((y + diff)[..., None] + dark[..., None] * cast) / 255
        warmth = (color[:, :, 0] - color[:, :, 2]) * 255
        skin = F.max_pool2d(ease((warmth - 32) / 16)[None], 8, 8)
        prior = F.interpolate(
            avg(skin, 17)[None], (1280, 720), mode="bilinear", align_corners=False
        )[0, 0]
        mix = (
            self.neck
            * ease((prior - 0.045) / 0.28)
            * ease((y + diff - 34) / 39)
            * ease((32 - warmth) / 25)
        )
        return (
            color + (self.skin_tone / 255) * ((y + diff).clamp(0, 110) * mix)[..., None]
        )

    def face(self, v, image, z, gray, zones):
        m, q, sc, a, c = self.model._geometry(v)
        # Fit the projected 3D centres to the expression, retaining learned RGB.
        proxy, occ, _ = rasterization(
            m,
            q,
            sc,
            a,
            c,
            viewmats=self.model.view,
            Ks=self.crop[None],
            width=432,
            height=512,
            packed=False,
        )
        roi = self.viewrect
        m[:, :2].copy_(self.align(m, proxy, occ, gray[roi]))
        out, mask, _ = rasterization(
            m,
            q,
            sc,
            a,
            torch.cat((c, self.features), 1),
            viewmats=self.model.view,
            Ks=self.crop[None],
            width=432,
            height=512,
            packed=False,
            render_mode="RGB+ED",
        )
        rgb = self.finish(
            out,
            mask,
            image[roi],
            z[roi],
            gray[roi],
            zones,
            self.pixels[roi][..., 1],
            self.plate[roi],
            self.bg[roi],
            self.cloth[roi[0]],
            self.ink[roi[0]],
        )
        if self.learning:
            return rgb
        image[roi].copy_(rgb)
        return image

    def _align(self, m, proxy, occ, target):
        return self.apply_shift(m, self.fit_shift(proxy, occ, target))

    def _finish(
        self, out, mask, region, z, target, zones, coord_y, plate, bg, cloth, ink
    ):
        ch = out[0].permute(2, 0, 1)
        a = mask[0].permute(2, 0, 1)
        rgb = render_detail(self.net, ch[:3], a, ch[3:19])
        alpha = a.clamp_min(1e-5)
        member = ease((ch[19] / alpha - 0.46) / 0.51)
        core = avg(member * ease((a - 0.41) / 0.46), 19)
        outline = avg(ease((core - 0.75) / 0.22), 29)
        interior = ease((outline - 0.69) / 0.26)
        depth = ease((z - ch[21] + 0.006 + 0.076 * interior) / 0.021)
        weight = ease((outline - 0.19) / 0.78) * ease((a - 0.34) / 0.5) * depth
        weight *= ease((coord_y - 115) / 53)
        # Re-evaluate the residual after deformation on the composited 3DGS.
        texture = (rgb / alpha).clamp(0, 1)
        err = (
            target
            - (texture[0] * 0.299 + texture[1] * 0.587 + texture[2] * 0.114) * 255
        )
        # Adjust contrast and exposure using local statistics instead of
        # amplifying specular noise on moving eyelids and teeth.
        pred = target - err
        bounded = err.clamp(-90, 90)
        lp, delta, lp2, corr = avg(
            torch.stack([pred, bounded, pred * pred, pred * bounded]), 3
        )
        contrast = ((corr - lp * delta) / (lp2 - lp.square() + 18)).clamp(-0.90, 0.35)
        light = (delta.clamp(-58, 58) + contrast * (pred - lp)).clamp(-75, 75)
        # Feather weakly supervised silhouette and under-chin areas.
        weight *= ease((0.665 + 0.046 * interior - ch[21]) / 0.045)
        residual = avg(err.abs()[None], 15)
        weight *= 1 - ease((residual - 10) / 20) * (1 - interior)
        vital = ease(avg((ch[20] / alpha).clamp(0, 1), 15) / 0.15)
        weight = torch.maximum(
            weight, vital * ease((a - 0.2) / 0.4) * ease((core - 0.40) / 0.55)
        )
        face = (texture + light / 255).clamp(0, 1)
        local = avg(face, 3)
        face = face.lerp(
            local,
            ease(((face - local).abs().mean(0, keepdim=True) - 0.045) / 0.09) * 0.8,
        )
        body = region.permute(2, 0, 1)
        # A rotating nose can reveal skin where the reference shell still shows hair.
        shell_error = (target - 255 * (region @ self.luma)).abs()
        better = ease((avg((shell_error - err.abs())[None], 7) - 6) / 20)
        cover = better * ease((core - 0.10) / 0.30) * ease((a - 0.08) / 0.62)
        weight = torch.maximum(weight, cover)
        # Keep projected facial colour over newly disoccluded shell regions.
        cover = torch.maximum(
            cover,
            vital
            * ease((core - 0.24) / 0.50)
            * ease((a - 0.22) / 0.58)
            * ease((0.09 - (body[0] - body[2])) / 0.07),
        )
        body = body.lerp(face, cover)
        # Outside the projected head, fill newly exposed gaps with the calibrated hair matte.
        open_edge = ease((shell_error - 22) / 29) * ease((0.35 - core) / 0.29)
        coverage = (
            (avg(target[None], 3)[0] - cloth) / (plate - cloth).clamp_min(10)
        ).clamp(0, 1)
        matte = ink.lerp(bg, coverage[..., None])
        body.lerp_(matte.permute(2, 0, 1), open_edge)
        comp = body.lerp(face, weight)
        attr = torch.cat(
            (comp, avg(target[None], 3) / 255, body, texture, weight, vital, core), 0
        ).clamp(0, 1)
        if self.learning:
            return attr
        face = shade(self.shader, attr[None])[0]
        # Restrict enamel correction to the visible aperture between the inner lips.
        luma = (face * self.luma[:, None, None]).sum(0)
        zone, lid = avg(zones, 9)
        # Suppress iris tint only on closing eyelids.
        lid = avg(lid[None], 19)[0] / 255
        warmth = face[0] - face[2]
        correction = ease((lid - 0.12) / 0.74) * ease((0.175 - warmth) / 0.19)
        face.lerp_(
            luma + self.skin_tone[:, None, None] * luma.clamp(0.10, 0.52),
            correction * 0.84,
        )
        upper = F.pad(zone[:-10], (0, 0, 10, 0))
        tooth = ease((zone - 0.13) / 0.53) * ease((target - 64 - upper * 60) / 62)
        face.lerp_(luma + self.enamel, 0.94 * tooth)
        error = target - 255 * luma
        face.add_(avg(error[None].clamp(-48, 48), 3)[0] * 0.85 / 255)
        chroma = face - face.mean(0)
        face.add_(0.74 * (avg(chroma, 9) - chroma) * ease((error.abs() - 3) / 13))
        return comp.lerp(face, self.feather).permute(1, 2, 0)


def read_raw(stream):
    buf = np.empty((1280, 720), np.uint8)
    pending = memoryview(buf).cast("B")
    while pending:
        size = stream.readinto(pending)
        if not size:
            if len(pending) == buf.nbytes:
                return None
            raise ValueError("Incomplete grayscale frame")
        pending = pending[size:]
    return buf


class CameraFrames:
    """Drain the camera during GPU warmup and keep only a complete, current frame."""

    def __init__(self, stream):
        self.ready = Condition()
        self.latest = self.error = None
        self.closed = False
        self.dropped = 0
        self.reader = Thread(target=self._capture, args=(stream,), daemon=True)
        self.reader.start()

    def _capture(self, stream):
        try:
            while (frame := read_raw(stream)) is not None:
                with self.ready:
                    self.dropped += int(self.latest is not None)
                    self.latest = frame
                    self.ready.notify()
        except (OSError, ValueError, MemoryError) as exc:
            self.error = exc
        finally:
            with self.ready:
                self.closed = True
                self.ready.notify()

    def __call__(self):
        with self.ready:
            self.ready.wait_for(lambda: self.latest is not None or self.closed)
            if self.error:
                raise self.error
            frame, self.latest = self.latest, None
            return frame


def input_frames(args, parser):
    if args.realtime:
        if args.video or getattr(args, "track", None):
            parser.error("--realtime requires a raw camera stream")
        # A daemon blocked on BufferedReader would hold its lock during shutdown.
        return CameraFrames(sys.stdin.buffer.raw)
    return lambda: read_raw(sys.stdin.buffer)


def pump(studio, read, output, *, pace_audio=False):
    def process():
        start = time.perf_counter()
        frame = read()
        if frame is None:
            return None
        return studio.track(frame), start

    timings = []
    count = 0
    previous = time.perf_counter()
    due = previous

    def write(rgb, start):
        nonlocal previous, count, due
        if pace_audio:
            # 20 ms audio packets arrive in uneven pairs at 24 Hz. Delay only
            # early frames, by at most one packet, without blocking the next render.
            now = time.perf_counter()
            due = min(now + 0.020, max(now - 0.006, due + 1 / 24))
            if due > now:
                time.sleep(due - now)
        pending = memoryview(rgb).cast("B")
        while pending:
            written = output.write(pending)
            if not written:
                raise BrokenPipeError("Frame output closed")
            pending = pending[written:]
        now = time.perf_counter()
        count += 1
        if count > 10 and len(timings) < 10000:
            timings.append((now - previous, now - start))
        previous = now

    # Overlap the 2.76 MB stdout transfer with the next CUDA render. Only one write in flight.
    with ThreadPoolExecutor(2) as pool:
        job = pool.submit(process)
        writer = None
        while True:
            result = job.result()
            if result is None:
                break
            tracked, start = result
            job = pool.submit(process)
            rgb = studio.render(tracked)
            if writer:
                writer.result()
            writer = pool.submit(write, rgb, start)
        if writer:
            writer.result()
    if not count:
        raise ValueError("No frames")
    metrics = {"frames": count}
    if isinstance(read, CameraFrames):
        metrics["dropped"] = read.dropped
    if timings:
        cadence, latency = np.array(timings).T
        metrics.update(
            fps=1 / cadence.mean(),
            p95_interval_ms=np.percentile(cadence, 95) * 1000,
            max_interval_ms=cadence.max() * 1000,
            p95_latency_ms=np.percentile(latency, 95) * 1000,
            measured=len(cadence),
        )
    return metrics


def render_file(studio, source, output):
    if output.exists():
        raise FileExistsError(output)
    meta = json.loads(
        sp.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height,avg_frame_rate,nb_frames",
                "-of",
                "json",
                str(source),
            ]
        )
    )["streams"][0]
    if (meta["width"], meta["height"], meta["avg_frame_rate"]) != (720, 1280, "24/1"):
        raise ValueError("Expected 720x1280 24 fps video")
    expected = int(meta["nb_frames"])
    decode = [
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-noautorotate",
        "-i",
        str(source),
        "-map",
        "0:v:0",
        "-an",
        "-fps_mode",
        "passthrough",
        "-pix_fmt",
        "gray",
        "-f",
        "rawvideo",
        "pipe:1",
    ]
    with sp.Popen(decode, stdout=sp.PIPE) as cap, cap.stdout:
        report = encode_file(
            studio, lambda: read_raw(cap.stdout), output, expected, source
        )
        if cap.wait():
            raise RuntimeError("Video decoding failed")
        return report


def encode_file(studio, read, output, expected, source=None):
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-n",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        "720x1280",
        "-r",
        "24",
        "-i",
        "-",
        *(
            ["-i", str(source), "-map", "0:v", "-map", "1:a:0?", "-c:a", "copy"]
            if source
            else []
        ),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "3",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        str(output),
    ]
    with sp.Popen(cmd, stdin=sp.PIPE) as encoder:
        with encoder.stdin:
            report = pump(studio, read, encoder.stdin)
        if encoder.wait() or report["frames"] != expected:
            raise RuntimeError("Incomplete export")
    count = sp.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=nb_frames",
            "-of",
            "csv=p=0",
            str(output),
        ]
    )
    if int(count) != expected:
        raise RuntimeError("Encoded frame count differs from source")
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("--video", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--realtime", action="store_true")
    args = parser.parse_args()
    if bool(args.video) != bool(args.output):
        parser.error("--video and --output belong together")
    read = input_frames(args, parser)
    cv.setNumThreads(6)
    studio = Studio(args.model)
    try:
        if args.realtime:
            studio.warmup()
        if args.video:
            report = render_file(studio, args.video, args.output)
        else:
            report = pump(studio, read, sys.stdout.buffer)
        report.update(
            bridged=studio.track.bridged,
            recovered=studio.track.landmarks.recovered,
            missing=studio.track.missing,
            peak_reserved_mib=torch.cuda.max_memory_reserved() / 2**20,
        )
    finally:
        studio.track.close()
    print(json.dumps(report), file=sys.stderr)


if __name__ == "__main__":
    main()
