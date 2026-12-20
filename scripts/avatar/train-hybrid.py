"""Train HYB2 with a trusted external hybrid.py providing Hybrid and warp."""
import argparse
import importlib.util
import json
import struct
from pathlib import Path

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hybrid-file", type=Path, required=True)
    parser.add_argument("--motion", type=Path, required=True)
    parser.add_argument("--pro", type=Path, required=True)
    args = parser.parse_args()
    module = args.hybrid_file.absolute()
    if module.name != "hybrid.py" or not module.is_file() or module.resolve() != module:
        parser.error("--hybrid-file must point directly to a trusted local hybrid.py")
    ROOT, PRO = args.motion, args.pro
    if not (ROOT / "rest.bin").is_file() or not (PRO / "wide.jpg").is_file():
        parser.error("Expected --motion/rest.bin and --pro/wide.jpg")
    spec = importlib.util.spec_from_file_location("hybrid", module)
    bench = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bench)
    if not all(callable(getattr(bench, name, None)) for name in ("Hybrid", "warp")):
        parser.error("hybrid.py must provide Hybrid and warp")
    Hybrid, warp = bench.Hybrid, bench.warp

import cv2
import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

SIZE = 176
X, Y = 420, 490
# Labelled articulation targets for this specific 25 Hz recording. Columns
# are jaw, rounding, teeth and smile (0..10). Reserve adjacent frames for
# a reconstruction check, never use them as references or loss targets.
TRAIN = {
    "rest": (0, 0, 0, 0), "n12": (10, 0, 0, 0), "s36": (5, 10, 0, 0),
    "n46": (5, 0, 10, 0), "s94": (5, 0, 10, 10), "s104": (0, 0, 0, 10),
    "n2": (0, 0, 0, 0), "n4": (0, 1, 0, 0), "n6": (7, 0, 9, 0),
    "n8": (1, 0, 0, 0), "n11": (6, 1, 0, 0), "n15": (8, 0, 0, 0),
    "n16": (4, 0, 0, 0), "n18": (2, 0, 1, 0), "n24": (1, 0, 1, 0),
    "n26": (0, 0, 0, 0), "n34": (3, 8, 0, 0), "n36": (5, 8, 0, 0),
    "n38": (5, 5, 1, 0), "n44": (5, 0, 10, 0), "n48": (4, 0, 9, 0),
    "n50": (3, 0, 6, 0), "n54": (2, 0, 5, 0), "n58": (2, 0, 4, 0),
    "n62": (5, 0, 9, 0), "n68": (1, 6, 0, 0), "n70": (2, 6, 0, 0),
    "n84": (2, 0, 4, 1), "n92": (4, 0, 8, 3), "n98": (1, 0, 3, 3),
    "s12": (10, 0, 0, 1), "s16": (5, 0, 1, 0), "s20": (3, 0, 2, 0),
    "s34": (3, 9, 0, 0), "s38": (6, 5, 2, 0), "s44": (6, 0, 10, 10),
    "s48": (5, 0, 10, 8), "s52": (3, 0, 8, 8), "s60": (3, 0, 7, 8),
    "s62": (5, 0, 9, 9), "s68": (2, 10, 0, 0), "s70": (5, 9, 0, 0),
    "s72": (3, 7, 0, 0), "s80": (1, 0, 2, 7), "s86": (3, 0, 6, 7),
    "s88": (0, 0, 0, 6), "s98": (3, 0, 6, 10), "s102": (0, 0, 0, 9),
}
CHECK = {"n14": (9, 0, 0, 0), "n20": (2, 0, 1, 0), "n35": (4, 8, 0, 0),
         "n64": (4, 0, 9, 0), "s58": (3, 0, 8, 8), "s92": (5, 0, 10, 10)}
K, RANK = 12, 4
ANCHORS = [("de", 12), ("de", 229), ("de", 140), ("smile", 226),
           ("smile", 15), ("smile", 31)]


def samples(still, name):
    raw = np.memmap(PRO / f"{name}.rgb", mode="r", dtype="uint8").reshape(-1, 512, 512, 3)
    records = json.loads((PRO / f"tr-{name}/landmarks.json").read_text())
    assert len(records) == len(raw)
    for i, rec in enumerate(records):
        # Undo the 448 and 288 crops of the training portraits. Align the eye
        # axis and nose, never the gap between the two lips.
        pts = np.array(rec["xyz"]).reshape(-1, 3)[:, :2]*288 + [112, 108]
        a, b = pts[[33, 263]]
        angle = np.arctan2(*(b-a)[::-1]) + .042
        r = cv2.getRotationMatrix2D(tuple(pts[1]), np.degrees(angle), 200/np.linalg.norm(b-a))
        r[:, 2] += [113, 91] - pts[1]
        img = cv2.warpAffine(raw[i], r, (240, 240), flags=cv2.INTER_CUBIC)[:, :, ::-1].copy()
        score = cv2.matchTemplate(img[:120], still[483:536, 456:550], cv2.TM_CCOEFF_NORMED)
        _, quality, _, (x, y) = cv2.minMaxLoc(score)
        dx, dy = x-36, y+7
        if not (quality > .8 and 0 <= dx <= 64 and 0 <= dy <= 64):
            continue
        p = pts @ r[:, :2].T + r[:, 2] - [dx, dy]
        mid = (p[13]+p[14])/2
        dx += round(mid[0]-87)
        if not 0 <= dx <= 64:
            continue
        tile = img[dy:dy+SIZE, dx:dx+SIZE]
        width = (p[291, 0]-p[61, 0])/2
        gap = max(0., (p[14, 1]-p[13, 1])/2)
        lift = mid[1]-(p[61, 1]+p[291, 1])/2
        # Estimate incisor exposure inside the lip contour, excluding skin.
        yy = round(mid[1])
        h = max(1, int(gap))
        strip = tile[yy-h:yy+h, 72:102].astype(float)
        teeth = np.mean((strip[:, :, 0] > 116) & (strip[:, :, 2]-strip[:, :, 0] < 49))
        teeth = min(1., teeth*1.65) * min(1., gap/3.)
        w = rec["weights"]
        rounding = min(w["mouthPucker"], max(0., (55-width)/9))
        smile = max((lift-3.5)/8, (w["mouthSmileLeft"]+w["mouthSmileRight"])*.9)
        jaw = (p[14, 1]-87)/21
        spread = (width-54+4*jaw)/6
        upper = (87-p[13, 1])/8
        pose = np.clip([jaw, rounding, teeth, smile, spread, upper], 0, 1)
        yield (name, i), (tile, pose, gap)


def captures():
    with (ROOT / "rest.bin").open("rb") as f:
        lids = [f.read(struct.unpack("<I", f.read(4))[0]) for _ in range(24)][20:]
    still = cv2.imdecode(np.frombuffer(lids[0], np.uint8), 1)
    assert still.shape == (1024, 1024, 3)
    images = [still[Y:Y+SIZE, X:X+SIZE]]
    for key in list(TRAIN | CHECK)[1:]:
        take = ROOT / ("neutral" if key[0] == "n" else "smile")
        image = cv2.imread(str(take / (key[1:] + ".jpg")))
        # Register on the nose, leaving articulation intact.
        score = cv2.matchTemplate(image[450:566, 420:590], still[483:536, 456:550],
                                  cv2.TM_CCOEFF_NORMED)
        _, quality, _, (u, v) = cv2.minMaxLoc(score)
        assert quality > 0.8, (key, quality)
        x, y = X + u - 36, Y + v - 33
        images.append(image[y:y+SIZE, x:x+SIZE])
    # Preserve the labelled contacts, particularly the fully sealed smile.
    poses = [[j/10, r/10, t/10, s/10, t/14, t/20] for j,r,t,s in (TRAIN | CHECK).values()]
    rows = list(zip(images, poses))
    data = dict(samples(still, "de")) | dict(samples(still, "smile"))
    refs = [data.pop(key)[:2] for key in ANCHORS]
    train = rows[:6] + refs + rows[6:len(TRAIN)]
    train.extend(v[:2] for (_, i), v in data.items() if v[2] > .7 or i % 8 == 0)
    validation = [v[:2] for _, v in samples(still, "en") if v[2] > .7]
    print("training", len(train), "held-out English open mouths", len(validation))
    print("Pro anchors", np.array([v[1] for v in refs]).round(2))
    images, poses = zip(*(train + rows[len(TRAIN):] + validation))
    return lids, np.stack(images), np.stack(poses), len(train)


class Mouth(nn.Module):
    """Factorize the reference warp so its spatial bases can be cached."""
    def __init__(self, refs):
        super().__init__()
        bench = Hybrid(SIZE)
        self.ref, self.flow = bench.ref, bench.flow
        self.mix = nn.Sequential(nn.Linear(6, 64), nn.SiLU(), nn.Linear(64, K*(RANK+1)))
        self.register_buffer("refs", refs)
        self.register_buffer("grid", bench.grid)
        # One spatial condition for each reference and basis direction.
        self.codes = nn.Parameter(torch.randn(K*RANK, 30, 1, 1) * 0.35)
        self.register_buffer("xy", bench.small_grid.permute(0, 3, 1, 2))

    def bases(self):
        features = self.ref(self.refs).repeat_interleave(RANK, 0)
        condition = self.codes.expand(-1, -1, SIZE//4, SIZE//4)
        xy = self.xy.expand(K*RANK, -1, -1, -1)
        flow = self.flow(torch.cat((features, condition, xy), dim=1))
        return 0.2 * flow.tanh().view(K, RANK, -1)

    def forward(self, pose):
        mix = self.mix(pose * 4).reshape(-1, K, RANK+1)
        probs = mix[:, :, 0].softmax(1)
        flow = torch.einsum("bkr,krp->bkp", mix[:, :, 1:].tanh(), self.bases())
        flow = flow.reshape(-1, 2, SIZE//4, SIZE//4)
        up = F.interpolate(flow, scale_factor=4, mode="bilinear", align_corners=False)
        aligned = warp(self.refs.repeat(len(pose), 1, 1, 1), self.grid, up)
        return (aligned.view(len(pose), K, 3, SIZE, SIZE) *
                probs[:, :, None, None, None]).sum(1), flow, probs


def export(model, lids, images):
    # HYB2 adds spread, upper lip lift, six Pro references and the torso.
    a, _, b = model.mix
    with (PRO / "hybrid.bin").open("wb") as f:
        f.write(b"HYB2")
        for value in (a.weight * 4, a.bias, b.weight, b.bias,
                      model.bases().view(K, RANK, 2, -1).permute(0, 2, 3, 1)):
            assert torch.isfinite(value).all()
            f.write(value.cpu().numpy().astype("<f4").tobytes())
        atlas = cv2.imencode(".png", np.vstack(images[:K]))[1].tobytes()
        for image in lids + [atlas, (PRO / "wide.jpg").read_bytes()]:
            f.write(struct.pack("<I", len(image)))
            f.write(image)


def main():
    torch.manual_seed(6)
    cv2.setNumThreads(1)
    lids, images, controls, split = captures()
    targets = torch.tensor(images, device="cuda").permute(0, 3, 1, 2).float()/255
    poses = torch.tensor(controls, device="cuda", dtype=torch.float32)
    model = Mouth(targets[:K]).cuda()
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.004)
    # Inner lip contact and teeth dominate the reconstruction objective.
    x, y = model.grid.unbind(-1)
    mask = torch.exp(-((x/.57)**2 + (y/.28)**2)*1.3).unsqueeze(1)
    def error(pred, target):
        return ((pred - target).abs() * mask).mean() / mask.mean()
    for step in range(1601):
        ids = torch.randint(split, (8,), device="cuda")
        ids[0] = step % K
        # Keep the original labelled articulations represented in every batch.
        ids[1:3] = torch.randint(len(TRAIN) + len(ANCHORS), (2,), device="cuda")
        pred, flow, probs = model(poses[ids])
        loss = error(pred, targets[ids])
        smooth = flow.diff(dim=2).abs().mean() + flow.diff(dim=3).abs().mean()
        objective = loss + 0.24*smooth + 0.08*flow.square().mean()
        objective += 0.002*(1-probs.square().sum(1)).mean()
        objective -= 0.003*probs[0, step % K].clamp_min(1e-6).log()
        optimizer.zero_grad(set_to_none=True)
        objective.backward()
        optimizer.step()
        if step == 1200:
            optimizer.param_groups[0]["lr"] = 0.001
        if step % 400 == 0:
            with torch.no_grad():
                rendered = torch.cat([model(batch)[0] for batch in poses[split:].split(8)])
                truth = targets[split:]
                n = len(CHECK)
                print(step, "Lite MAE", error(rendered[:n], truth[:n]).item(),
                      "Pro EN MAE", error(rendered[n:], truth[n:]).item(),
                      "still EN", error(targets[:1], truth[n:]).item())
                matrix = torch.cat((truth, rendered), dim=2).permute(0, 2, 3, 1)
                subset = torch.cat((matrix[:n], matrix[n:][::max(1,(len(matrix)-n)//6)][:6]))
                cv2.imwrite(str(PRO / "check.png"), np.vstack([
                    np.hstack((batch*255).byte().cpu().numpy()) for batch in subset.split(6)]))
                if step:
                    export(model, lids, images)


if __name__ == "__main__":
    main()
