"""Pyramidal alignment and bounded local lighting on the calibrated Gaussian shell."""

import torch
import torch.nn.functional as F


class Fitter:
    def __init__(self, color):
        self.grid = None
        self.a = (
            color.reshape(1280, 720, 3) @ color.new_tensor([0.299, 0.587, 0.114])
        ) * 255
        gy, gx = torch.gradient(self.a)
        self.dx = gx
        self.dy = gy
        self.steps = []
        for k, r, d in [(17, 4, 7), (11, 4, 4), (7, 2, 3), (5, 2, 2), (3, 2, 1.5)]:
            dx2, xy, dy2 = self.pool(torch.stack([gx * gx, gx * gy, gy * gy]), k, r)
            dx2 = dx2 + d
            dy2 = dy2 + d
            det = dx2 * dy2 - xy.square()
            self.steps.append((k, r, dy2 / det, -xy / det, dx2 / det))

    @staticmethod
    def pool(x, k, r):
        return F.avg_pool2d(x, k, r, k // 2)

    def __call__(self, b, flow):
        if self.grid is None:
            y, x = torch.meshgrid(
                torch.arange(1280, device=b.device),
                torch.arange(720, device=b.device),
                indexing="ij",
            )
            self.grid = torch.stack([x, y], 2).float() + 0.5
            self.scale = b.new_tensor([360, 640])
        f = flow.permute(2, 0, 1)[None]
        for k, r, xx, xy, yy in self.steps:
            high = F.interpolate(f, (1280, 720), mode="bilinear", align_corners=False)[
                0
            ].permute(1, 2, 0)
            pix = F.grid_sample(
                b[None, None],
                ((self.grid + high) / self.scale - 1)[None],
                padding_mode="border",
                align_corners=False,
            )[0, 0]
            error = (pix - self.a).clamp(-25, 25)
            x, y = self.pool(torch.stack([error * self.dx, error * self.dy]), k, r)
            delta = torch.stack([xx * x + xy * y, xy * x + yy * y]).clamp(-1.35, 1.35)
            f = (
                F.interpolate(f, delta.shape[-2:], mode="bilinear", align_corners=False)
                - delta[None] * 0.94
            )

        # Local exposure and contrast, estimated once per overlapping 4 x 4 block in material coordinates.
        a = self.a
        ma, me, aa, pe = F.avg_pool2d(
            torch.stack((a, error, a * a, a * error)), 4, 2, 1, count_include_pad=False
        )
        gain = ((pe - ma * me) / (aa - ma.square() + 5)).clamp(-0.52, 0.65)
        grid = torch.stack((gain, me.clamp(-15, 15) - gain * ma))
        full = F.interpolate(
            grid[None], (1280, 720), mode="bilinear", align_corners=False
        )
        # Fit subpixel depth-shell motion along local strand normals.
        fine = F.interpolate(f, (1280, 720), mode="bilinear", align_corners=False)[
            0
        ].permute(1, 2, 0)
        pix = F.grid_sample(
            b[None, None],
            ((self.grid + fine) / self.scale - 1)[None],
            padding_mode="border",
            align_corners=False,
        )[0, 0]
        target = (1 + full[0, 0]) * self.a + full[0, 1]
        gy, gx = torch.gradient(pix)
        diff = (pix - target).clamp(-12, 12)
        scale = diff / (gx.square() + gy.square() + 28)
        correction = torch.stack([gx * scale, gy * scale]).clamp(-0.65, 0.65)
        f = f - F.avg_pool2d(correction, 2, 2)[None] * 1.3
        final = F.interpolate(f, (1280, 720), mode="bilinear", align_corners=False)[
            0
        ].permute(1, 2, 0)
        obs = F.grid_sample(
            b[None, None],
            ((self.grid + final) / self.scale - 1)[None],
            padding_mode="border",
            align_corners=False,
        )[0, 0]
        # Regularize the last update on the same 2px control grid.
        gy, gx = torch.gradient(obs)
        step = (obs - target).clamp(-10, 10) / (gx.square() + gy.square() + 15)
        residual = torch.stack([gx * step, gy * step]).clamp(-0.55, 0.55)
        f = f - F.avg_pool2d(residual, 2, 2)[None]
        # A symmetric neighbourhood keeps the exposure centred. Monochrome
        # observations should not modulate the calibrated skin chroma.
        refine = avg((obs - target).clamp(-12, 12)[None], 3)[0]
        light = (target - self.a + 1.22 * refine).clamp(-24, 24)
        light = light.reshape(-1, 1) / 255
        return f[0].permute(1, 2, 0), light


class Graph:
    """Capture a fixed-shape CUDA pass. Results are valid until the next call."""

    def __init__(self, func):
        self.func = func
        self.graph = None

    def __call__(self, *args):
        if self.graph is None:
            self.data = [a.clone(memory_format=torch.contiguous_format) for a in args]
            stream = torch.cuda.Stream()
            stream.wait_stream(torch.cuda.current_stream())
            with torch.cuda.stream(stream):
                for _ in range(3):
                    self.func(*self.data)
            torch.cuda.current_stream().wait_stream(stream)
            self.graph = torch.cuda.CUDAGraph()
            with torch.cuda.graph(self.graph, stream=stream):
                self.out = self.func(*self.data)
        else:
            for a, b in zip(self.data, args, strict=True):
                if a.shape != b.shape or a.dtype != b.dtype:
                    raise ValueError("CUDA graph input changed shape or dtype")
                a.copy_(b)
        self.graph.replay()
        return self.out


class FastFit(Graph):
    def __init__(self, color):
        super().__init__(Fitter(color))

    def select(self, view):
        # A captured graph keeps tensor addresses. Only replace their contents.
        for dst, src in zip(
            (self.func.dx, self.func.dy, self.func.a), (view.dx, view.dy, view.a)
        ):
            dst.copy_(src)
        for old, new in zip(self.func.steps, view.steps, strict=True):
            for dst, src in zip(old[2:], new[2:], strict=True):
                dst.copy_(src)


def tensor(x):
    return torch.as_tensor(x, device="cuda", dtype=torch.float32)


def ease(x):
    t = x.clamp(0, 1)
    return t.square() * (3 - 2 * t)


def avg(x, k):
    return F.avg_pool2d(x, k, 1, k // 2, count_include_pad=False)


def project_points(points, k):
    uv = points @ k.T
    return uv[..., :2] / uv[..., 2:]
