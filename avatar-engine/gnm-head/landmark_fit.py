"""Calibrated 2D-to-GNM correspondences for live skull and expression refinement."""

from hashlib import sha256

import cv2 as cv
import numpy as np
import torch

from camera_rig import INNER_LIP
from live_shell import project_points, tensor

OUTER_LIP = [
    61,
    185,
    40,
    39,
    37,
    0,
    267,
    269,
    270,
    409,
    291,
    375,
    321,
    405,
    314,
    17,
    84,
    181,
    91,
    146,
]


def marker_binding(code):
    digest = sha256(code["mean"].tobytes())
    digest.update(code["basis"].tobytes())
    return np.frombuffer(digest.digest(), np.uint8).copy()


def view_features(r):
    y, p, a = r[..., 0, 2], -r[..., 1, 2], r[..., 1, 0]
    return np.stack(
        (
            np.ones_like(y),
            y,
            p,
            a,
            y * y,
            p * p,
            p * y,
            y * y * y,
            y * y * a,
            p * a,
            p * p * p,
        ),
        -1,
    )


class Alignment:
    """Refine the skull and 32 facial modes together from visible 2D landmarks."""

    def __init__(self, data, code, k):
        shapes = {
            "bias": (51, 956),
            "precision": (478, 2),
            "depth": (1,),
            "indices": (478,),
            "binding": (32,),
        }
        if (
            set(data) != set(shapes)
            or any(
                t.shape != shapes[name]
                or t.dtype
                != {"indices": torch.int64, "binding": torch.uint8}.get(
                    name, torch.float32
                )
                for name, t in data.items()
            )
            or not np.array_equal(data["binding"], marker_binding(code))
            or data["indices"].min() < 0
            or data["indices"].max() >= 17821
            or not 300 < data["depth"].item() < 1000
            or data["precision"].min() <= 0
        ):
            raise ValueError("Invalid GNM landmark correspondence")
        self.k = k
        idx = self.indices = data["indices"].numpy()
        self.canonical = code["mean"].reshape(-1, 3)
        self.axes = code["basis"].reshape(40, -1)
        energy = np.einsum("ij,ij->i", self.axes, self.axes)
        self.depth = data["depth"].numpy()[0]
        self.scale = np.float32(np.sqrt(len(code["samples"])))
        self.gain = self.scale / energy.clip(1e-10)
        self.mean = self.canonical[idx] * 1000
        self.pivot = self.mean.mean(0) + np.float32([0, 0, 85])
        self.side = self.mean[:, 0] - self.mean[1, 0]
        b = code["basis"].reshape(40, -1, 3)[:, idx] * (1000 / self.scale)
        self.basis = np.ascontiguousarray(b.reshape(40, -1), "f")
        self.tangent = np.ascontiguousarray(
            b[-32:].transpose(2, 1, 0).reshape(3, -1), "f"
        )
        self.bias = data["bias"].numpy()
        self.slope = self.bias[-32:].T.copy()
        self.precision = data["precision"].numpy()
        self.weight = self.precision.copy()
        self.weight[INNER_LIP + OUTER_LIP] *= 1.35
        self.units = np.float32([2.5, 2.5, 12, 0.055, 0.075, 0.035])

    def project(self, vertices, pose):
        # Use the same view and expression bias as the inverse camera fit.
        r = pose[:, :3]
        local = (vertices[: len(self.canonical)] - pose[:, 3]) @ r
        scores = self.gain * (self.axes @ (local - self.canonical).ravel())
        bias = view_features(r) @ self.bias[:11] + scores @ self.bias[11:]
        uv = vertices[self.indices] @ self.k.T
        return uv[:, :2] / uv[:, 2:] + bias.reshape(-1, 2)

    def solve(self, points, pose, code):
        # Millimetres and standard deviations keep both blocks well conditioned.
        r, t = pose[:, :3], 1000 * pose[:, 3]
        z = code * self.scale
        prior = np.zeros(38, "f")
        prior[6:] = 0.28 * z[-32:]
        jac = np.empty((3, 478, 38), "f")
        jac[:, :, :3] = np.eye(3)[:, None]
        for _ in range(2):
            x = (self.mean + (z @ self.basis).reshape(-1, 3)) @ r.T + t
            if x[:, 2].min() < 150 or not np.isfinite(x).all():
                return None
            center = x.mean(0)
            rel = (x - center).T
            inv = 1 / x[:, 2:]
            scale = self.k.diagonal()[:2] * inv
            bias = view_features(r) @ self.bias[:11] + z @ self.bias[11:]
            err = points - self.k[:2, 2] - x[:, :2] * scale - bias.reshape(-1, 2)
            # Derivatives of rotation about the observed centroid, then perspective division.
            jac[0, :, 3], jac[0, :, 4], jac[0, :, 5] = 0, rel[2], -rel[1]
            jac[1, :, 3], jac[1, :, 4], jac[1, :, 5] = -rel[2], 0, rel[0]
            jac[2, :, 3], jac[2, :, 4], jac[2, :, 5] = rel[1], -rel[0], 0
            jac[:, :, 6:] = (r @ self.tangent).reshape(3, 478, 32)
            j = (
                jac[:2].transpose(1, 0, 2)
                - (x[:, :2] * inv)[:, :, None] * jac[2, :, None]
            )
            j *= scale[:, :, None]
            j[:, :, :6] *= self.units
            j = j.reshape(956, 38)
            j[:, 6:] += self.slope
            # At profile the far-side detector estimates hidden features.
            yaw = r[0, 2]
            hidden = np.clip((25 - yaw * self.side) / 65, 0, 1) * np.clip(
                (abs(yaw) - 0.20) / 0.52, 0, 1
            )
            w = (
                self.weight
                * (1 - 0.85 * hidden[:, None])
                / np.sqrt(np.sqrt(1 + (self.precision * err / 3) ** 2))
            )
            j *= w.reshape(-1, 1)
            a = j.T @ j
            a.flat[:: a.shape[0] + 1] += 18
            rhs = j.T @ (w * err).ravel() - 18 * prior
            # Anchor the rotation centre in depth when foreshortening makes scale ambiguous.
            pivot = r @ self.pivot + t
            dx, dy, _ = pivot - center
            depth = np.float32([0, 0, 1, dy, -dx, 0]) * self.units
            weight = 10 * yaw * yaw
            a[:6, :6] += weight * np.outer(depth, depth)
            rhs[:6] += (self.depth - pivot[2]) * weight * depth
            step = np.linalg.solve(a, rhs)
            if not np.isfinite(step).all() or abs(step).max() > 8:
                return None
            prior += step
            z[-32:] += step[6:]
            shift = step[:6] * self.units
            turn = cv.Rodrigues(shift[3:])[0]
            r = turn @ r
            t = turn @ (t - center) + center + shift[:3]
        return r, t * 0.001, z / self.scale


@torch.inference_mode()
def fit_alignment(points, vertices, poses, code, tri, labels, k):
    # A vertex has to agree with its landmark simultaneously across the training views.
    skin = np.unique(tri[np.isin(labels, (0, 1, 2, 6))])
    visible = project_points(tensor(vertices[:, skin]), tensor(k))
    target = tensor(points).transpose(0, 1).flatten(1)
    errors = torch.cdist(target, visible.transpose(0, 1).flatten(1))
    idx = skin[errors.argmin(1).cpu().numpy()].astype("i8")
    proj = vertices[:, idx] @ k.T
    dev = (points - proj[:, :, :2] / proj[:, :, 2:]).reshape(len(points), -1)
    r = poses[:, :, :3]
    local = (vertices[:, :17821] - poses[:, None, :, 3]) @ r
    b = code["basis"]
    scores = (local.reshape(len(points), -1) - code["mean"]) @ b.T
    scores *= np.sqrt(len(points)) / (b * b).sum(1)
    x = np.column_stack((view_features(r), scores)).astype("d")
    a = x.T @ x
    a.flat[:: a.shape[0] + 1] += np.r_[np.full(11, 0.04), np.full(40, 200.0)]
    bias = np.linalg.solve(a, x.T @ dev)
    residual = dev - x @ bias
    precision = 1 / np.sqrt((residual**2).mean(0) + 1.2)
    pivot = code["mean"].reshape(-1, 3)[idx].mean(0) + [0, 0, 0.085]
    # The first 216 views are the turn calibration at the reference distance.
    depth = (r[:216] @ pivot + poses[:216, :, 3])[:, 2]
    return {
        "binding": marker_binding(code),
        "indices": idx,
        "bias": bias.astype("f"),
        "depth": np.float32([1000 * np.median(depth)]),
        "precision": precision.reshape(478, 2).astype("f"),
    }
