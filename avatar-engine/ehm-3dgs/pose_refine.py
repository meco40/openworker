"""Per-frame camera-space and pose corrections for learning clips only."""

import torch
from torch import nn
from torch.nn import functional as F


@torch.no_grad()
def _pixel_budget(inputs, points, anchors):
    rig, _, camera = inputs
    rigid = rig[anchors]
    xyz = (rigid[:, :, :3] @ points[..., None]).squeeze(-1) + rigid[:, :, 3]
    depth = xyz[:, 2].amin()
    if not depth > 0:
        raise ValueError("Reference face must be in front of the camera")
    # Rotation moves a point by at most angle * radius. Bound perspective
    # magnification even if the displacement also reduces camera depth.
    radius = xyz.norm(dim=1).amax()
    focal = camera[:2, :2].abs().sum(dim=1).amax()
    slope = (xyz[:, :2] / xyz[:, 2:]).norm(dim=1).amax()
    budget = 0.75 * depth / (focal * (1 + slope) + 0.75)
    return torch.stack((radius, budget))


class PoseRefine(nn.Module):
    def __init__(self, banks, pairs, *, face=None):
        super().__init__()
        if not banks or len(banks) != len(pairs) or not all(banks):
            raise ValueError("Expected one pair list per nonempty learning clip")
        self.deltas = nn.ParameterList()
        self._pairs = []
        self.bounded = face is not None
        for bank, starts in zip(banks, pairs, strict=True):
            if any(type(i) is not int or not 0 <= i < len(bank) - 1 for i in starts):
                raise ValueError("Invalid consecutive pair start")
            self._pairs.append(frozenset(starts))
            (_, pose, _), _, _ = bank[0]
            self.deltas.append(nn.Parameter(torch.zeros(len(bank), 6 + len(pose))))
            if face is not None:
                limits = torch.stack(
                    [_pixel_budget(sample[0], *face) for sample in bank]
                )
                self.register_buffer(
                    f"limits_{len(self.deltas) - 1}", limits, persistent=False
                )

    def _frame(self, role: int, j: int):
        if not 0 <= role < len(self.deltas) or not 0 <= j < len(self.deltas[role]):
            raise IndexError("Unknown learning frame")
        return self.deltas[role][j]

    def forward(self, role: int, j: int, sample):
        (transforms, pose, camera), pixels, mask = sample
        delta = self._frame(role, j)
        delta_rot, delta_trans, delta_pose = delta.split((3, 3, len(pose)))
        if self.bounded:
            radius, budget = getattr(self, f"limits_{role}")[j].unbind()
            motion = delta_rot.norm() * radius + delta_trans.norm()
            scale = budget / motion.clamp_min(budget)
            delta_rot, delta_trans = delta_rot * scale, delta_trans * scale
        transforms = transforms.to(delta)
        # Rodrigues in camera space rotates all four columns, including t.
        # sinc keeps the derivative at zero without normalizing a zero axis.
        angle = delta_rot.norm() / torch.pi
        axis = delta_rot.view(1, 3, 1)
        first = torch.linalg.cross(axis, transforms, dim=1)
        second = torch.linalg.cross(axis, first, dim=1)
        corrected = (
            transforms
            + torch.sinc(angle) * first
            + 0.5 * torch.sinc(angle / 2).square() * second
            + F.pad(delta_trans[:, None], (3, 0))
        )
        return (corrected, pose.to(delta) + delta_pose, camera), pixels, mask

    def penalty(self, role: int, j: int):
        """Squared L2 to the tracker plus mean squared distance to true neighbors."""
        delta = self._frame(role, j)
        starts = self._pairs[role]
        loss = 0.05 * delta.square().sum()
        neighbors = []
        if j - 1 in starts:
            neighbors.append(self.deltas[role][j - 1])
        if j in starts:
            neighbors.append(self.deltas[role][j + 1])
        if neighbors:
            loss = loss + 0.05 * (torch.stack(neighbors) - delta).square().sum(1).mean()
        return loss
