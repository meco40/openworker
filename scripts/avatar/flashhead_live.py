"""One local FlashHead worker. Binary PCM in, length-prefixed JPEG frames out."""
import hashlib
import os
import select
import struct
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import local

# Keep all model and CUDA diagnostics away from the frame pipe.
pipe = os.fdopen(os.dup(1), "wb")
os.dup2(2, 1)
sys.path[:0] = ["/data/src", "/data/pro-motion"]

import cv2
import numpy as np
import torch
from flash_head import inference as api
from flash_head.src.modules import flash_head_model
from flashhead_pro import DenoisingGraph
from scipy.signal import resample_poly


def ramp(t):
    t = np.clip(t, 0, 1)
    return t * t * (3 - 2 * t)


class Portrait:
    """Reinsert the live crop into the registered stage inside the worker."""

    face_path = "/data/portrait6/face.png"
    region = np.s_[153:808, 181:836]
    side = 655

    def __init__(self):
        self.stage = cv2.imread("/data/portrait6/portrait.png")
        face = cv2.imread(self.face_path)
        base = cv2.imread("/data/input.png")
        if (self.stage is None or self.stage.shape != (1024, 1024, 3)
                or face is None or face.shape != (512, 512, 3)):
            raise ValueError("Invalid portrait dimensions")
        for source, target in [(self.stage, base), (self.stage[self.region], face)]:
            small = cv2.resize(source, (512, 512), interpolation=cv2.INTER_AREA)
            if cv2.absdiff(small, target).mean() > 3:
                raise ValueError("Mismatched portrait registration")

        # Smooth vertical streaks from the extended first scanline above the hair.
        self.stage[:124] = cv2.blur(self.stage[:124], (41, 1))
        self.reference = self.gray(face)
        self.thread = local()
        y, x = np.indices(self.stage.shape[:2], dtype=np.float32)
        self.grid = cv2.merge([x, y])
        # Define the transition in the original portrait. It moves with the
        # temples and jaw instead of cutting through the moving hairline.
        radius = np.hypot((x - 512) / 167, (y - 457) / 218)
        self.mask = ramp((1.17 - radius) / 0.23)

        # The model only sees the inner 655 px. Continue the motion of the
        # roots out to the full silhouette, fading toward the tips and collar.
        y, x = np.indices((256, 256), dtype=np.float32) * 4 + 1.5
        u, v = (x - 181) * 164 / self.side, (y - 153) * 164 / self.side
        self.sample = cv2.merge([u, v]) - 0.5
        self.local_weight = (ramp((np.minimum(u, 164 - u) - 17) / 18)
                             * ramp((v - 12) / 13) * ramp((147 - v) / 17))
        crown = 1 - ramp((v - 12) / 53)
        right = ramp((u - 34) / 96)
        self.anchors = np.stack([crown, (1 - crown) * (1 - right), (1 - crown) * right], axis=2)
        falloff = (ramp((y - 16) / 100) * ramp((950 - y) / 420)
                   * ramp(np.minimum(x, 1024 - x) / 130))
        self.gain = cv2.merge([falloff, falloff]) * (self.side / 164)

    @staticmethod
    def gray(image):
        return cv2.resize(cv2.cvtColor(image, cv2.COLOR_BGR2GRAY), (164, 164),
                          interpolation=cv2.INTER_AREA)

    def compose(self, image):
        # Inverse optical flow follows the hairline and neck as the head moves.
        # Each thread owns its DIS buffers. No pose is shared between turns.
        if not hasattr(self.thread, "tracker"):
            self.thread.tracker = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_FAST)
        flow = self.thread.tracker.calc(self.gray(image), self.reference, None)
        roots = np.array([cv2.mean(patch)[:2] for patch in
                          (flow[15:28, 62:102], flow[32:76, 33:47], flow[32:76, 117:131])],
                         dtype=np.float32)
        broad = cv2.transform(self.anchors, roots.T)
        inner = cv2.remap(cv2.GaussianBlur(flow, (15, 15), 3), self.sample, None, cv2.INTER_LINEAR)
        motion = cv2.blendLinear(inner, broad, self.local_weight, 1 - self.local_weight)
        coords = cv2.add(self.grid, cv2.resize(motion * self.gain, (1024, 1024)))
        result = cv2.remap(self.stage, coords, None, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        mask = cv2.remap(self.mask, coords[self.region], None, cv2.INTER_LINEAR)
        live = cv2.resize(image, (self.side, self.side), interpolation=cv2.INTER_CUBIC)
        cv2.blendLinear(live, result[self.region], mask, 1 - mask, result[self.region])
        return result


def smile_direction(model, close):
    # Two calibration samples with the same Lite decoder, seed and framing.
    # Subtracting the neutral reconstruction limits the extra codec/identity shift.
    size = 512 * 512 * 3
    with open("/data/study2/graph4.rgb", "rb") as source:
        neutral = source.read(size)
        source.seek(158 * size)
        smile = source.read(size)
    # Provision the trusted digest of the two RGB frames alongside the local rig.
    expected = Path("/data/study2/graph4.sha256").read_text("ascii").strip().lower()
    if len(smile) != size or hashlib.sha256(neutral + smile).hexdigest() != expected:
        raise ValueError("Unexpected expression calibration")

    def encode(data):
        image = np.frombuffer(data, np.uint8).reshape(512, 512, 3)
        if close:
            # The calibration frames use the half-size, wide coordinate system.
            wide = cv2.resize(image, (1024, 1024), interpolation=cv2.INTER_CUBIC)
            image = cv2.resize(wide[Portrait.region], (512, 512), interpolation=cv2.INTER_AREA)
        frame = torch.tensor(image, device=model.device, dtype=model.param_dtype)
        frame = frame.permute(2, 0, 1) / 255 * 2 - 1
        return model.vae.encode(frame[None, :, None].repeat(1, 1, model.frame_num, 1, 1))

    delta = encode(smile) - encode(neutral)
    if close:
        # Keep the low-resolution calibration out of the pupils and forehead.
        y = torch.arange(delta.shape[-2], device=delta.device, dtype=delta.dtype)
        weight = ((y - 6) / 2).clamp(0, 1) * ((14 - y) / 2).clamp(0, 1)
        delta = delta * weight[:, None]
    return delta


@torch.no_grad()
def main():
    torch.set_num_threads(5)
    cv2.setNumThreads(1)
    stage = Portrait() if os.path.isfile(Portrait.face_path) else None
    pool = ThreadPoolExecutor(max_workers=6)

    def jpeg(frame):
        image = cv2.cvtColor(frame, cv2.COLOR_RGB2BGR)
        if stage:
            image = stage.compose(image)
        ok, data = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 96])
        if not ok:
            raise RuntimeError("frame encoding failed")
        return struct.pack("<I", data.size) + data.tobytes()

    model = api.get_pipeline(
        1, "/data/models/SoulX-FlashHead-1_3B", "lite", "/data/models/wav2vec2-base-960h"
    )
    flash_head_model.USE_LOSSY_ACCEL = flash_head_model.FUSED_RMSNORM_ROPE_AVAILABLE
    model.model = DenoisingGraph(model.model)
    config = api.get_infer_params()
    assert config["frame_num"] - config["motion_frames_num"] == 24 and config["sample_steps"] == 4
    torch.manual_seed(42)
    api.get_base_data(model, stage.face_path if stage else "/data/input.png", 42, False)
    portrait = model.ref_img_latent
    expressive = Path("/data/study2/graph4.sha256").is_file()
    if not expressive:
        print("No graph4.sha256 calibration digest. Smile control disabled.", file=sys.stderr)
    direction = None
    strength = 0.0
    cache = np.zeros(128000, np.float32)
    source = sys.stdin.buffer
    while select.select([source], [], [], 180)[0]:
        request = source.read(46081)
        if len(request) != 46081:
            break
        if request[0] & 1:
            model.reset_person_name()
            # Lite: one silent reset supplies registered open,
            # intermediate and closed lids (20..23) for the local idle rig.
            model.generator.manual_seed(2 if stage and not any(request[1:]) else 42)
            cache.fill(0)
            strength = 0.0
        target = (request[0] >> 1) / 10 if expressive else 0.0
        if target and direction is None:
            direction = smile_direction(model, stage is not None)
        if target or strength:
            # Two context positions, then three new intervals of 8 frames.
            # Ease in and out without changing the PCM or overwriting generated lips.
            weights = [strength, strength, strength + (target - strength) * 0.45,
                       strength + (target - strength) * 0.94, target]
            curve = portrait.new_tensor(weights)[None, :, None, None]
            model.ref_img_latent = portrait + direction * curve
        else:
            model.ref_img_latent = portrait
        strength = target
        pcm = np.frombuffer(request, "<i2", offset=1).astype(np.float32) / 32768
        chunk = resample_poly(pcm, 2, 3)
        cache = np.concatenate((cache[len(chunk):], chunk))
        emb = api.get_audio_embedding(model, cache, 200 - config["frame_num"], 200)
        frames = api.run_pipeline(model, emb)[-24:].byte().cpu().numpy()
        assert frames.shape == (24, 512, 512, 3)
        result = b"".join(pool.map(jpeg, frames))
        pipe.write(struct.pack("<I", len(result)))
        pipe.write(result)
        pipe.flush()


if __name__ == "__main__":
    main()
