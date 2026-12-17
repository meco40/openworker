"""Fit the local Master preview's small spatial residual network on CUDA.

Inputs are a neutral reference, synthetic oral cross sections and optionally
an aligned reference clip. Only parameters leave the training directory.
"""
import argparse
import json
import math
import time
from pathlib import Path

import numpy as np
from PIL import Image
import torch
from torch import nn
from torch.nn import functional as F


def mouths(n):
    """Randomised enamel boundaries, curved lip edges, cavity and tongue."""
    y, x = torch.meshgrid(torch.arange(96), torch.arange(192), indexing="ij")
    x, y = x / 3 - 32, y / 3 - 16

    def rand():
        return torch.rand(n, 1, 1)

    x = x + 5 * rand() - 2.5
    y = y + 2 * rand() - 1 + x * (rand() - 0.5) * 0.15
    width = 17 + 10 * rand()
    arch = (x / width).square()
    opening = (1 + 6 * rand()) * (1 - arch).clamp(min=0)
    y = y + arch * 2
    lip = (y.abs() - opening).clamp(min=0)
    tongue = torch.sigmoid((y - 2 - 3 * rand()) * 1.8)
    bottom = y - 0.4 + 0.5 * arch
    # Upper and lower teeth differ in alignment, length and illumination.
    pitch = torch.where(bottom < 0, 7 + 4 * rand(), 5 + 2.5 * rand())
    u = x / pitch + torch.where(bottom < 0, 0.08 * rand(), 0.4 * rand())
    groove = (u - u.round()).abs()
    edge = 0.6 - 1.4 * torch.exp(-groove * 18)
    enamel = torch.sigmoid((edge - bottom + 1.7 * rand() - 1) * 9)
    enamel += (1 - enamel) * torch.sigmoid((bottom - 2 - 5 * rand() + edge) * 8)
    enamel *= torch.sigmoid((0.58 - arch) * 11)
    value = (0.67 + 0.21 * rand()) * (1 - 0.52 * arch.clamp(max=1))
    value *= 1 - 0.32 * torch.exp(-groove * 29)
    value *= torch.where(bottom < 0, 1., 0.68)
    value *= 0.65 + 0.35 * torch.sigmoid((opening - y.abs() - 1.1) * 1.8)
    inner = torch.stack([0.17 + 0.30 * tongue, 0.055 + 0.12 * tongue, 0.06 + 0.13 * tongue], 1)
    teeth = torch.stack([value, value * 0.955, value * 0.88], 1)
    inner = torch.lerp(inner, teeth, enamel[:, None])
    contour = torch.sigmoid((y.abs() - opening) * 6)[:, None]
    lips = torch.tensor([0.77, 0.43, 0.41])[None, :, None, None]
    lips = lips * (0.58 + 0.45 * torch.sigmoid(lip - 1.1))[:, None]
    return F.avg_pool2d(torch.lerp(inner, lips, contour), 3)


def pairs(clean, oral, dental=False):
    # Model the low pass of projected splats at several pixel footprints.
    groups = []
    for sigma in (0.58, 0.85, 1.12, 1.35):
        axis = torch.arange(-4, 5)
        kernel = torch.softmax(-axis.square() / (2 * sigma**2), dim=0)
        kernel = torch.outer(kernel, kernel).expand(3, 1, 9, 9)
        low = F.conv2d(clean, kernel, padding=4, groups=3)
        if dental:
            neutral = (low[:, :1] - low[:, 1:2]).abs()
            low *= 1 - 0.12 * torch.sigmoid((0.075 - neutral) * 60)
        low = (low + 0.003 * torch.randn_like(low)).clamp(0, 1)
        centre = low[:, :, 6:-6, 6:-6]
        avg = F.avg_pool2d(low, 3, 1)[:, :, 5:-5, 5:-5]
        grey = (low[:, :1] * 0.25 + low[:, 1:2] * 0.625 + low[:, 2:] * 0.125)
        patch = F.unfold(grey[:, :, 4:-4, 4:-4], 5)
        detail = (patch - patch[:, 12:13]) * 4
        features = torch.cat([detail, centre.flatten(2), (centre - avg).flatten(2) * 12,
                              torch.full_like(detail[:, :1], float(oral))], 1)
        residual = (clean[:, :, 6:-6, 6:-6] - centre).flatten(2) * 8
        groups.append(torch.cat([features, residual], 1).transpose(1, 2).reshape(-1, 35))
    return torch.cat(groups)


def dataset(portrait, validation):
    # Disjoint regions for validation, including a different eye. Coordinates
    # in the 3712 x 4608 reference. Split before downsampling and blurring.
    regions = [(1850, 905, 2350, 1210), (1865, 1470, 2150, 1750)] if validation else [
        (1310, 905, 1810, 1210), (1550, 1470, 1830, 1750)]
    data = {}
    for name, box in zip(('eye', 'lip'), regions):
        x, y, x2, y2 = box
        crop = portrait[:, :, y:y2, x:x2]
        data[name] = torch.cat([
            pairs(F.interpolate(crop, scale_factor=1 / scale, mode='area'), name == 'lip')
            for scale in (3.5, 5, 6.5, 8, 10)])
    data['oral'] = pairs(mouths(12 if validation else 96), True, True)
    return data


def clip_data(folder, validation):
    rows = json.loads((folder / 'landmarks.json').read_text())
    raw = np.memmap(folder / 'face.rgb', mode='r', dtype=np.uint8).reshape(-1, 288, 288, 3)
    if not 96 <= len(rows) <= 480 or len(rows) != len(raw) or any(row['i'] != i for i, row in enumerate(rows)):
        raise ValueError('Missing reference frames')
    # Split by time, before sampling. Keep half a second out of both sets.
    split = len(rows) - max(36, len(rows) // 4)
    frames = rows[split:] if validation else rows[:split-12]
    regions = {'videoEye': [], 'videoLip': [], 'videoOpen': []}
    for row in frames:
        image = raw[row['i']]
        for x, y in row['eyes']:
            regions['videoEye'].append(image[y-25:y+25, x-38:x+38])
        x, y = np.mean(row['mouth'], axis=0).round().astype(int)
        regions['videoLip'].append(image[y-30:y+30, x-56:x+56])
        if row['gap'] >= 10:
            regions['videoOpen'].append(image[y-13:y+15, x-29:x+29])
    return {key: pairs(torch.tensor(np.stack(values), dtype=torch.float32).permute(0, 3, 1, 2) / 255,
                       key != 'videoEye') for key, values in regions.items() if values}


@torch.no_grad()
def evaluate(model, test):
    scores = {}
    for key, data in test.items():
        residual = data[:, 32:] / 8
        contrast = data[:, :25].square().sum(1, keepdim=True)
        t = ((contrast - 0.15) / 1.4).clamp(0, 1)
        gain = 0.17 + 0.65 * t.square() * (3 - 2 * t)
        inferred = (model(data[:, :32]) / 8).clamp(-0.11, 0.11) * gain
        errors = [float(x.square().mean()) for x in (residual, residual - inferred)]
        scores[key] = [round(-10 * math.log10(e), 3) for e in errors]
    return scores


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('portrait', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--clip', type=Path, help='Directory produced by track-lam-reference.mjs')
    parser.add_argument('--base', type=Path, help='Existing detail weights for adaptation')
    parser.add_argument('--check-clip', type=Path, help='Report on an earlier clip without fitting it')
    parser.add_argument('--replay-clip', type=Path, help='Retain a prior recording using its training split only')
    args = parser.parse_args()
    if bool(args.clip) != bool(args.base):
        parser.error('Supply --clip and --base together')
    if args.check_clip and not args.clip:
        parser.error('--check-clip requires adaptation')
    if args.replay_clip and not args.clip:
        parser.error('--replay-clip requires adaptation')
    if args.check_clip and args.replay_clip and args.check_clip.resolve() == args.replay_clip.resolve():
        parser.error('Use separate clips for replay and independent checks')
    start = time.monotonic()
    torch.manual_seed(516)
    torch.set_default_device('cuda')
    with Image.open(args.portrait) as source:
        if source.size != (3712, 4608):
            raise ValueError('Recalibrate crops for this reference')
        portrait = torch.tensor(np.asarray(source.convert('RGB')), dtype=torch.float32)
    portrait = portrait.permute(2, 0, 1)[None] / 255
    train = dataset(portrait, False)
    test = dataset(portrait, True)
    model = nn.Sequential(nn.Linear(32, 24), nn.ReLU(), nn.Linear(24, 16), nn.ReLU(), nn.Linear(16, 3))
    before = {}
    if args.clip:
        weights = json.loads(args.base.read_text().split('export const detailWeights = ')[1].strip().rstrip(';'))
        if len(weights) != sum(p.numel() for p in model.parameters()):
            raise ValueError('Incompatible detail weights')
        nn.utils.vector_to_parameters(torch.tensor(weights, dtype=torch.float32), model.parameters())
        train.update(clip_data(args.clip, False))
        test.update(clip_data(args.clip, True))
        if args.check_clip:
            test.update({'previous_' + k: v for k, v in clip_data(args.check_clip, True).items()})
        if args.replay_clip:
            test.update({'replay_' + k: v for k, v in clip_data(args.replay_clip, True).items()})
            train.update({'replay_' + k: v for k, v in clip_data(args.replay_clip, False).items()})
        before = evaluate(model, test)
    opt = torch.optim.AdamW(model.parameters(), lr=0.00035 if args.clip else 0.003, fused=True)
    steps = 700 if args.clip else 2800
    # Keep the studio reference dominant when lighting and compression change.
    def batch_size(name):
        if name.startswith('replay_'):
            return 1536
        if name.startswith('video'):
            return 768 if args.replay_clip else 2048
        return 4096

    for i in range(steps):
        if i == 2200:
            opt.param_groups[0]['lr'] = 0.0006
        # Retain clean eye detail and enamel boundaries. A short compressed
        # clip has many adjacent samples with nearly identical texture.
        batch = torch.cat([data[torch.randint(len(data), (batch_size(name),))]
                           for name, data in train.items()])
        opt.zero_grad(set_to_none=True)
        loss = F.smooth_l1_loss(model(batch[:, :32]), batch[:, 32:], beta=0.25)
        loss.backward()
        opt.step()
        if i % 700 == 0:
            print(i, loss.item(), flush=True)
    with torch.no_grad():
        scores = evaluate(model, test)
        report = dict(gpu=torch.cuda.get_device_name(), seconds=round(time.monotonic()-start, 2),
                      steps=steps, samples={k: len(v) for k, v in train.items()}, baseline=before, psnr=scores)
        print(json.dumps(report), flush=True)
        if not all(b > a for a, b in scores.values()):
            raise ValueError('Validation did not improve every region')
        weights = [round(x, 6) for p in model.parameters() for x in p.flatten().tolist()]
        args.output.write_text('// Generated by scripts/avatar/train-lam-detail.py\n'
                               '// prettier-ignore\nexport const detailWeights = ' +
                               json.dumps(weights, separators=(',', ':')) + ';\n', encoding='utf8')


if __name__ == '__main__':
    main()
