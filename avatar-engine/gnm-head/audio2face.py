"""NVIDIA Audio2Face-3D v3.0. Project Claire's mesh deltas on the audio clock."""

from itertools import islice
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import torch
from scipy.signal import resample_poly

from model_cache import A2F, CLAIRE, verify
from plate_motion import _rotation

NETWORK = Path("/a2f/network.onnx")
# The network hash fixes both topology and order. Only these markers leave CUDA.
SKIN = [
    12,
    6094,
    8861,
    13,
    2424,
    3807,
    1986,
    15704,
    17083,
    17580,
    14766,
    11973,
    20422,
    17485,
    9136,
]
TIP = [1096, 2951, 2957, 1098, 992, 447, 2965]
MOUTH = 7
CHANNELS = 15
EMOTIONS = (
    "amazement",
    "anger",
    "cheekiness",
    "disgust",
    "fear",
    "grief",
    "joy",
    "outofbreath",
    "pain",
    "sadness",
)


def jaw_travel(neutral, delta):
    """Fit the five rigid anchors and measure incisor travel in Claire's jaw frame."""
    target = neutral + delta
    centered = neutral - neutral.mean(0)
    center = target.mean(1, keepdims=True)
    rotation = _rotation(centered[None], target - center)
    return (centered[-1] @ rotation) + center[:, 0] - neutral[-1]


def observations(points, neutral):
    """Signed displacements in cm, plus binocular gaze in degrees."""
    x, y, z = points[:, :-19].reshape(len(points), -1, 3).transpose(2, 0, 1)
    upper = y[:, :3].mean(1)
    tip = y[:, 15:21].mean(1)
    jaw = jaw_travel(neutral, points[:, -19:-4].reshape(-1, 5, 3))
    right_x, right_y, left_x, left_y = points[:, -4:].T
    return np.column_stack(
        (
            y[:, 0] - y[:, 3],
            x[:, 6] - x[:, 7],
            -upper,
            z[:, :6].mean(1),
            y[:, 6:8].mean(1),
            -jaw[:, 1],
            -jaw[:, 2],
            y[:, 8:11].mean(1),
            y[:, 11:13].mean(1),
            y[:, 13:15].mean(1),
            (right_y + left_y) / 2,
            (right_x + left_x) / 2,
            z[:, 15:21].mean(1),
            tip,
            tip - y[:, 21],
        )
    )


def fit(track, signals):
    """Ridge map from the enrolled voice to the same person's GNM lip measurements."""
    x = track[:, :MOUTH].astype("d")
    y = signals[:, :MOUTH]
    mean = x.mean(0)
    scale = x.std(0).clip(0.01)
    x = (x - mean) / scale
    weights = (
        np.linalg.solve(x.T @ x + 0.08 * len(x) * np.eye(MOUTH), x.T @ (y - y.mean(0)))
        / scale[:, None]
    )
    return np.vstack((weights, y.mean(0) - mean @ weights))


def joy(times, expression):
    if expression == 1:  # automatic greeting, fade before the rest of the answer
        return 0.42 * np.clip((2.8 - times) / 1.3, 0, 1)
    if expression == 2:
        return np.full_like(times, 0.60)
    if expression != 0:
        raise ValueError("Invalid expression")
    return np.zeros_like(times)


PRESETS = {
    3: {"amazement": 0.78, "joy": 0.20},
    4: {"sadness": 0.65},
    5: {"cheekiness": 0.72, "joy": 0.45},
    6: {"amazement": 0.18, "sadness": 0.20},
}


def emotion_curve(times, expression):
    """Map preset code (0..6) or named emotion intensities to the 10 Claire channels."""
    curve = np.zeros((len(times), len(EMOTIONS)), dtype="f")
    if isinstance(expression, dict):
        for name, level in expression.items():
            if name not in EMOTIONS:
                raise ValueError(f"Unknown emotion: {name}")
            value = float(level)
            if not np.isfinite(value):
                raise ValueError("Nonfinite emotion level")
            curve[:, EMOTIONS.index(name)] = np.clip(value, 0.0, 1.0)
        return curve
    if expression in PRESETS:
        # Ease in gently over 0.35 s so mood changes never pop on frame 0.
        envelope = np.clip((times + 0.15) / 0.35, 0.0, 1.0).astype("f")
        for name, level in PRESETS[expression].items():
            curve[:, EMOTIONS.index(name)] = level * envelope
        return curve
    curve[:, 6] = joy(times, expression)
    return curve


class Audio2Face:
    def __init__(self):
        self.net = None
        data = NETWORK.with_name("model_data_Claire.npz")
        verify(data, CLAIRE)
        with np.load(data) as archive:
            self.jaw = archive["neutral_jaw"]

    def _load(self):
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        options.log_severity_level = 3
        cuda = {
            "cudnn_conv_algo_search": "HEURISTIC",
            "user_compute_stream": str(torch.cuda.current_stream().cuda_stream),
        }
        # Read the Windows mount once. Verify and parse the same private tmpfs copy.
        with TemporaryDirectory() as tmp:
            local = Path(tmp) / NETWORK.name
            verify(NETWORK, A2F, copy_to=local)
            self.net = ort.InferenceSession(
                str(local),
                sess_options=options,
                providers=[("CUDAExecutionProvider", cuda)],
            )
        if self.net.get_providers()[0] != "CUDAExecutionProvider":
            raise RuntimeError("Audio2Face requires ONNX Runtime CUDA")
        self.io = self.net.io_binding()
        self.buffers = {}
        for ports, bind in (
            (self.net.get_inputs(), self.io.bind_input),
            (self.net.get_outputs(), self.io.bind_output),
        ):
            for port in ports:
                shape = [d if isinstance(d, int) else 1 for d in port.shape]
                data = torch.zeros(shape, dtype=torch.float32, device="cuda")
                self.buffers[port.name] = data
                bind(port.name, "cuda", 0, np.float32, shape, data.data_ptr())
        self.buffers["identity"][0, 0] = 1
        ids = np.r_[SKIN, np.array(TIP) + 24002]
        self.indices = torch.as_tensor(
            np.r_[(ids[:, None] * 3 + np.arange(3)).ravel(), 88812:88831], device="cuda"
        )

    @torch.inference_mode()
    def stream(self, audio, *, marked=False, expression=0):
        """One recurrent sequence per turn, even across Studio pose blocks."""
        if self.net is None:
            self._load()
        audio = iter(audio)
        buf = self.buffers
        buf["input_latents"].zero_()
        noise = torch.Generator(device=buf["noise"].device).manual_seed(77)
        half = bytes(24000)
        previous = half
        pending = []
        samples_seen = sent = 0
        # Measured offsets in 60 Hz frames. Sarah/SAPI closures already lead the sound.
        lead = -1.25 if marked else 3.75
        # Window zero warms the GRU on silence. Retain the centre 30 of each 60 poses.
        step = 0
        while True:
            chunk = b"" if step == 0 else b"".join(islice(audio, 12))
            if step and not chunk and sent * 1000 >= samples_seen:
                return
            if len(chunk) > len(half) or len(chunk) % 2:
                raise ValueError("Invalid 24 kHz audio block")
            samples_seen += len(chunk) // 2
            current = chunk.ljust(len(half), b"\0")
            samples = np.frombuffer(previous + current, "<i2").astype("f") / 32768
            previous = current
            times = (step * 30 + np.arange(30) - 45) / 60
            buf["window"][0].copy_(torch.from_numpy(resample_poly(samples, 2, 3)))
            buf["noise"].normal_(generator=noise)
            buf["emotion"][0].copy_(torch.from_numpy(emotion_curve(times, expression)))
            self.net.run_with_iobinding(self.io)
            buf["input_latents"].copy_(buf["output_latents"])
            step += 1
            if step == 1:
                continue
            data = buf["prediction"][0, 15:45].index_select(1, self.indices)
            pending.append(data)
            if step < 3:
                continue
            # Emit at most 12 x 1000 samples. The second half-window supplies look-ahead.
            n = min((samples_seen + 999) // 1000 - sent, 12)
            positions = (np.arange(n) + 0.5) * 2.5 - 0.5 + lead + 15
            # Keep even the final fractional frame inside the available speech.
            positions = np.minimum(
                positions, 15 + max(0, samples_seen / 400 - sent * 2.5 - 1)
            )
            index = positions.astype(int)
            alpha = (positions - index).astype("f")[:, None]
            track = torch.cat(pending).cpu().numpy()
            pending = [data]
            if not np.isfinite(track).all():
                raise ValueError("Nonfinite Audio2Face motion")
            sent += n
            yield from observations(
                track[index] + alpha * (track[index + 1] - track[index]), self.jaw
            )

    @torch.inference_mode()
    def step_pcm(self, pcm, *, expression=0):
        """Low-latency sliding-window inference for live 24 kHz microphone frames."""
        if self.net is None:
            self._load()
        if not hasattr(self, "_live_ring"):
            self._live_ring = np.zeros(24000, dtype="f")
            self._live_noise = torch.Generator(
                device=self.buffers["noise"].device
            ).manual_seed(77)
            self._live_t = 0.0
            self.buffers["input_latents"].zero_()
        samples = np.frombuffer(pcm, "<i2").astype("f") / 32768
        n = min(len(samples), len(self._live_ring))
        if n:
            self._live_ring = np.roll(self._live_ring, -n)
            self._live_ring[-n:] = samples[-n:]
        buf = self.buffers
        buf["window"][0].copy_(
            torch.from_numpy(resample_poly(self._live_ring, 2, 3))
        )
        buf["noise"].normal_(generator=self._live_noise)
        times = self._live_t + np.arange(30, dtype="f") / 60
        self._live_t += max(n, 1000) / 24000
        buf["emotion"][0].copy_(torch.from_numpy(emotion_curve(times, expression)))
        self.net.run_with_iobinding(self.io)
        buf["input_latents"].copy_(buf["output_latents"])
        # Sample the latest stable causal frame near the end of the center window.
        frame = buf["prediction"][0, 44:45].index_select(1, self.indices).cpu().numpy()
        if not np.isfinite(frame).all():
            raise ValueError("Nonfinite Audio2Face live motion")
        return observations(frame, self.jaw)[0]
