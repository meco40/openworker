"""Learn a compact head-space correction from paired portrait scans and LAM renders.

Coordinates are relative to a 96-unit iris baseline. Depth is a monocular
estimate, not a physical measurement. The fourth recording is evaluation only.
"""
import argparse
import json
from pathlib import Path

import numpy as np
import torch

# Inner and outer canthi, bridge of the nose and forehead. No jaw or lip anchors.
RIGID = [33, 133, 362, 263, 6, 168, 197, 195, 5, 10, 151, 9]
# Centres, widths and heights of smooth local deformations, in rig mm.
BASIS = [[25, 64, 15, 15], [40, 42, 23, 24], [0, 64, 19, 14],
         [15, 50, 15, 13], [14, 86, 23, 20], [32, 16, 20, 10],
         [17, -19, 15, 11], [39, -21, 17, 12], [8, 39, 12, 12]]


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def register(points, template):
    """Rigid similarity fit with proper rotations. Preserve expression offsets."""
    p = points[:, RIGID]
    q = template[RIGID]
    centre = p.mean(1, keepdim=True)
    target = q.mean(0)
    x = p - centre
    u, _, vh = torch.linalg.svd(x.transpose(1, 2) @ (q - target))
    sign = torch.linalg.det(u @ vh).sign()
    u[:, :, -1] *= sign[:, None]
    rotation = u @ vh
    scale = ((x @ rotation) * (q - target)).sum((1, 2)) / x.square().sum((1, 2))
    aligned = ((points - centre) @ rotation) * scale[:, None, None] + target
    return aligned, rotation, centre, scale


def tensor(data):
    return torch.as_tensor(data, device="cuda", dtype=torch.float32)


def neutral(folder):
    photos = read(folder / 'photos/features.json')
    if len(photos) != 11:
        raise ValueError('Expected the eleven ordered Master portraits')
    clouds = tensor([r['norm'] for r in photos])
    # Frontal portrait 11 fixes the coordinate frame. Reject smiles and
    # large changes in perspective when fusing the neutral face.
    aligned, _, _, _ = register(clouds, clouds[10])
    indices = [i for i, p in enumerate(photos) if abs(p['yaw']) < .2 and p['smile'] < .15]
    if len(indices) < 3:
        raise ValueError('Need at least three frontal neutral portraits')
    face = aligned[indices].median(0).values
    face -= face[[468, 473]].mean(0)
    face *= 96 / torch.linalg.norm(face[468] - face[473])
    np.savez_compressed(folder / 'identity.npz', neutral=face.cpu().numpy(),
                        portraits=aligned.cpu().numpy(), selected=indices)
    return face


def scan(folder, name, template):
    rows = read(folder / name / 'landmarks.json')
    t = np.array([r['ptsUs'] for r in rows], dtype=np.int64)
    if len(rows) < 96 or not np.all(np.diff(t) > 0):
        raise ValueError(f'Bad timeline: {name}')
    cloud = tensor([r['xyz'] for r in rows]).reshape(len(rows), 478, 3)
    keys = sorted(rows[0]['weights'])
    w = tensor([[r['weights'][k] for k in keys] for r in rows])
    if not torch.isfinite(cloud).all() or len(keys) != 52 or not torch.isfinite(w).all():
        raise ValueError(f'Bad scan: {name}')
    head, rot, centre, scale = register(cloud, template)
    residual = head - template
    np.savez_compressed(folder / name / 'scan.npz', ptsUs=t, expression=residual.cpu().numpy(),
                        rotation=rot.cpu().numpy(), centre=centre.cpu().numpy(), scale=scale.cpu().numpy(),
                        weights=w.cpu().numpy(), channels=keys)
    return t, head, w, keys


def paired(folder, i, face, prefix):
    t, src, w, keys = scan(folder, 'src' + str(i), face)
    u, rendered, _, _ = scan(folder, prefix + str(i), face)
    if len(t) != len(u) or np.max(np.abs((t - t[0]) - (u - u[0]))) > 2:
        raise ValueError('Source and rendered time bases differ')
    left, right = (w[:, keys.index('mouthSmile' + side)] for side in ['Left', 'Right'])
    brow = w[:, keys.index('browInnerUp')]
    # Use the same filter as the reference driver.
    signal = torch.stack([left, right, brow], 1)
    signal = .6 * signal + .2 * (torch.cat([signal[:1], signal[:-1]]) +
                                 torch.cat([signal[1:], signal[-1:]]))
    return src, rendered, signal, w, keys


def measure(pair):
    target, actual, signal, _, _ = pair
    wide = signal[:, :2].mean(1) > .85

    def metrics(p):
        return torch.stack([p[:, [61, 291], 1].mean(1), p[:, 291, 0] - p[:, 61, 0],
                            p[:, 14, 1] - p[:, 13, 1], p[:, [159, 386], 1].mean(1)], 1)
    a, b = metrics(target), metrics(actual)
    return dict(count=len(a), wide=int(wide.sum()), mae=(a-b).abs().mean(0).tolist(),
                wideTarget=a[wide].mean(0).tolist() if wide.any() else [],
                wideRendered=b[wide].mean(0).tolist() if wide.any() else [])


def fit(pairs, face, folder):
    # Learn a full landmark animation model for offline retargeting as well
    # as a smaller correction to the deformations the existing live rig provides.
    target, base, signal, weights = [torch.cat([pair[j] for pair in pairs]) for j in range(4)]
    if not all(p[-1] == pairs[0][-1] for p in pairs):
        raise ValueError('Inconsistent channels')
    full = torch.linalg.solve(weights.T @ weights + .3 * torch.eye(52, device='cuda'),
                              weights.T @ (target-face).flatten(1))
    np.savez_compressed(folder / 'motion.npz', channels=pairs[0][-1],
                        xyz=full.reshape(52, 478, 3).cpu().numpy())

    # Fit the missing motion, not offsets due to a different camera or rest pose.
    # X is positive on the viewer's right (the subject's left).
    x, y = face[:, 0] * (64/96), face[:, 1] * (64/96)
    basis = tensor(BASIS)
    kernels = torch.exp(-(((torch.abs(x[:, None]) - basis[:, 0])/basis[:, 2])**2 +
                          ((y[:, None] - basis[:, 1])/basis[:, 3])**2))
    lr = (x/15).clamp(-1, 1)
    smile = signal[:, 0:1]*(1+lr)*.5 + signal[:, 1:2]*(1-lr)*.5
    gates = torch.stack([smile.square(), signal[:, 2:3].expand_as(smile)], 2)
    design = gates[:, :, :, None] * kernels[None, :, None, :]
    signs = torch.stack([(x/6).clamp(-1, 1), torch.ones_like(x), torch.ones_like(x)], 1)
    # Symmetric field, modulated independently by left and right expression.
    response = (target - base) * (64/96)
    importance = torch.ones_like(x)
    importance[[61, 291, 78, 308, 146, 375, 185, 409]] = 8
    importance[[13, 14, 0, 17]] = 4
    importance[468:] = 0
    coeff = torch.zeros(2, len(BASIS), 3, device='cuda', requires_grad=True)
    opt = torch.optim.Adam([coeff], lr=.12)
    lengths = [len(p[0]) for p in pairs]
    for _ in range(320):
        pred = design.flatten(2) @ coeff.flatten(0, 1) * signs
        err = pred - response
        # A per-recording intercept only removes static errors from the loss.
        err = torch.cat([e-e.mean(0) for e in err.split(lengths)])
        loss = ((torch.sqrt(err.square()+.5)-.5) * importance[None, :, None] *
                tensor([1, 1, .2])).mean() + .0007 * coeff.square().mean()
        opt.zero_grad()
        loss.backward()
        opt.step()
    c = coeff.detach().cpu().numpy()
    if not np.isfinite(c).all():
        raise ValueError('Non-finite coefficients')
    model = dict(basis=BASIS, smile=c[0].astype(float).round(4).tolist(),
                 brow=c[1].astype(float).round(4).tolist())
    (folder / 'field.json').write_text(json.dumps(model))
    (folder / 'lamScanWeights.ts').write_text(
        '// Generated by scripts/avatar/train-lam-scan.py from recordings 1–3.\n'
        '// prettier-ignore\nexport const scanField = ' + json.dumps(model) + ' as const;\n',
        encoding='utf-8')
    print('fit', lengths, 'loss', float(loss.detach()), 'device', torch.cuda.get_device_name())
    print('smile, brow in mm', c.round(2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('folder', type=Path)
    parser.add_argument('--evaluate', help='Measured replay directory prefix instead of training')
    args = parser.parse_args()
    root = args.folder
    identity = neutral(root)
    if not args.evaluate:
        train = [paired(root, i, identity, 'ref') for i in (1, 2, 3)]
        fit(train, identity, root)
    prefix = args.evaluate or 'ref'
    if not prefix.isalnum():
        raise ValueError('Invalid recording prefix')
    reports = [measure(paired(root, i, identity, prefix)) for i in range(1, 5)]
    (root / (prefix + '-scores.json')).write_text(json.dumps(reports, indent=2))
    print('MAE in head space: corner height, width, opening, upper lid')
    for s in reports:
        print(s['count'], np.round(s['mae'], 2), 'wide', s['wide'],
              np.round(s['wideTarget'], 2), np.round(s['wideRendered'], 2))
