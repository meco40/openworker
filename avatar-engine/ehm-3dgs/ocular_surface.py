"""Projected GUAVA / EHM-Tracker eye geometry, no image or model access.

SMPL-X base vertex IDs keyed by anatomical side (right is viewer left).
Gather one row before projection. Both rows use the same zero-based layout:
0 iris pole (FLAME 4051 left, 4597 right), 1:5 outer iris, 5:9 inner
iris (pupil proxy), 9:13 globe equator, 13 posterior pole. Each quartet
is image left, right, top, bottom in the neutral frontal view. 14:30 and
30:46 trace upper and lower lid from image left to right, corners shared.
The lid paths follow mesh edges within the respective FLAME eyelid mask.
"""

import torch

# fmt: off
EYE_INDICES = {
    "left": [
        9503, 9385, 9449, 9417, 9481, 9383, 9447, 9415, 9479,
        9517, 9725, 9621, 9830, 9798,
        9285, 1336, 1329, 1331, 1340, 1343, 9307, 1344,
        1218, 1216, 1202, 1201, 1200, 1195, 1175, 1170,
        9285, 1357, 1355, 1354, 828, 827, 991, 994,
        995, 814, 807, 822, 1093, 1096, 1113, 1170,
    ],
    "right": [
        10049, 9931, 9995, 9963, 10027, 9929, 9993, 9961, 10025,
        10063, 10271, 10167, 10376, 10344,
        2436, 2437, 2447, 2448, 2449, 2450, 2451, 2453,
        2495, 9141, 2494, 2491, 2486, 2485, 2487, 9084,
        2436, 2406, 2403, 2402, 2271, 2264, 2267, 2359,
        2358, 2355, 2276, 2277, 2505, 2506, 2508, 9084,
    ],
}
# fmt: on


def _lid_height(lid, x):
    # Keep the contour single-valued when foreshortening folds a corner.
    xs = lid[..., 0].cummax(dim=1).values
    i = torch.searchsorted(xs, x.flatten(1)).clamp(1, 15)
    a, b = xs.gather(1, i - 1), xs.gather(1, i)
    t = ((x.flatten(1) - a) / (b - a).clamp_min(1e-4)).clamp(0, 1)
    ys = lid[..., 1]
    return torch.lerp(ys.gather(1, i - 1), ys.gather(1, i), t).view_as(x)


def _ellipse(ring, delta):
    # Invert the projected pair of diameters, retaining tilt and foreshortening.
    left, right, top, bottom = ring[:, :, None, None].unbind(1)
    ax, ay = ((right - left) * 0.5).unbind(-1)
    bx, by = ((bottom - top) * 0.5).unbind(-1)
    dx, dy = delta.unbind(-1)
    area = (ax * by - ay * bx).abs()
    radial = ((dx * by - dy * bx).square() + (dy * ax - dx * ay).square() + 1e-8).sqrt()
    scale = (ax.square() + ay.square() + bx.square() + by.square() + 1e-6).sqrt()
    return torch.sigmoid(4 * (area - radial) / scale) * area.clamp(max=1)


def ocular_maps(xy, height, width):
    """[B,46,2] local pixel centres (x right, y down, origin 0,0) per eye.

    Returns float32 [B,4,H,W] in [0,1]: visible iris including pupil,
    visible pupil, visible globe between lids, both lid lines. Use unmirrored
    projections. The pupil is a geometric proxy without independent dilation.
    """
    if xy.ndim != 3 or xy.shape[1:] != (46, 2):
        raise ValueError("Expected one eye per sample [B,46,2]")
    xy = xy.float()
    x = torch.arange(width, device=xy.device, dtype=xy.dtype)
    y = torch.arange(height, device=xy.device, dtype=xy.dtype)
    grid = torch.stack(torch.meshgrid(x, y, indexing="xy"), -1)

    # Measure signed lid separation normal to the line joining the corners.
    origin = xy[:, 14:15]
    axis = xy[:, 29:30] - origin
    span = axis.norm(dim=-1, keepdim=True)
    tangent = axis / span.clamp_min(1e-4)
    normal = torch.stack((-tangent[..., 1], tangent[..., 0]), -1)
    lids = xy[:, 14:] - origin
    local = torch.stack(((lids * tangent).sum(-1), (lids * normal).sum(-1)), -1)
    pixels = grid - origin[:, None]
    u = (pixels * tangent[:, None]).sum(-1)
    v = (pixels * normal[:, None]).sum(-1)
    upper = _lid_height(local[:, :16], u)
    lower = _lid_height(local[:, 16:], u)
    ends = torch.sigmoid(3 * torch.minimum(u, span - u)) * span.clamp(max=1)
    gap = (torch.sigmoid(3 * (v - upper)) - torch.sigmoid(3 * (v - lower))).relu()
    # FLAME can drive the upper edge past the lower one at full closure.
    mid = (upper + lower) * 0.5
    distance = ((v - mid).abs() - (lower - upper).relu() * 0.5).abs()
    lines = ends * torch.exp(-0.5 * distance.square())

    # Three projected orthogonal radii recover globe size even as gaze rotates.
    globe = xy[:, 9:13]
    centre = globe.mean(1, keepdim=True)
    equator = (globe[:, 1::2] - globe[:, ::2]) * 0.5
    radii = torch.cat((equator, xy[:, 13:14] - centre), 1)
    radius = radii.flatten(1).norm(dim=1)[:, None, None] * (0.5**0.5)
    visible = (
        ends * gap * torch.sigmoid(3 * (radius - (grid - centre[:, None]).norm(dim=-1)))
    )
    delta = grid - xy[:, None, :1]
    iris = visible * _ellipse(xy[:, 1:5], delta)
    pupil = iris * _ellipse(xy[:, 5:9], delta)
    return torch.stack((iris, pupil, visible, lines), 1)
