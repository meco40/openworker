"""Drive the Studio v2 GNM from Sarah/SAPI timestamps or a continuous 24 kHz voice."""

import os
import select
import time
from threading import Condition, Thread

import numpy as np
import torch
from scipy.ndimage import gaussian_filter1d
from scipy.signal import resample_poly
from torch import nn
from torch.nn import functional as F

from live_gnm import load_weights
from live_shell import Graph

RATE = 24000
STEP = RATE // 24
MAX_PACKET = 6100000
VISEMES = ("rest", "a", "e", "i", "o", "u", "s", "sh", "f", "d", "m", "r", "l", "k")
SAPI = (0, 2, 1, 4, 2, 2, 3, 5, 4, 1, 4, 1, 2, 11, 12, 6, 7, 9, 8, 9, 13, 10)
# R, L and K share the calibrated external D shape, but have distinct tongue poses.
VOICE_ROWS = np.r_[0:11, 9, 9, 9, 11, 12]
# Contiguous GNM v4 groups, verified against the source topology when fitting.
MANDIBLE = slice(13236, 14676)
TONGUE = slice(14676, 15609)
MAXILLA = slice(15609, 17049)
SHAPES = np.eye(len(VISEMES) + 2, dtype="f")  # plus smile and blink
HOP = 480
# Wav2Vec2 has a 600-sample receptive field on the 24 kHz clock.
CENTER = 32 * HOP + 300
HISTORY = CENTER - 960
WINDOW = CENTER + 300 + 3 * HOP
FILTER_TIMES = np.arange(-5, 4) * HOP
# Vowels lead the narrower contact window by 2.5 ms on the 24 kHz clock.
KERNEL = np.exp(
    -0.5 * ((FILTER_TIMES - np.array([[60], [0]])) / np.array([[900], [440]])) ** 2
)
KERNEL = (KERNEL / KERNEL.sum(1, keepdims=True)).astype("f")


def packet(data):
    """The same length-prefixed viseme table and mono PCM16 as scripts/avatar/sarah.py."""
    if len(data) < 6 or len(data) > MAX_PACKET or len(data) % 2:
        raise ValueError("Invalid speech packet")
    n = int.from_bytes(data[:4], "little")
    if n == 0 or n % 3 or n > 48000 or 4 + n * 4 >= len(data):
        raise ValueError("Invalid viseme count")
    marks = np.frombuffer(data, "<u4", n, 4).reshape(-1, 3).astype(np.int64)
    audio = data[4 + n * 4 :]
    if (
        len(audio) > RATE * 120 * 2
        or marks[:, 2].max() >= len(SAPI)
        or (marks[:, 0] + marks[:, 1]).max() > len(audio) // 2
    ):
        raise ValueError("Viseme outside speech packet")
    return marks, audio


def labels(marks, t):
    # SAPI can deliver adjacent or overlapping marks out of order. Use the timestamps.
    y = np.zeros(len(t), np.int64)
    for start, length, phone in marks:
        left, right = np.searchsorted(t, (start, start + length))
        y[left:right] = SAPI[phone]
        if phone in (9, 10, 11):
            mid = np.searchsorted(t, start + 0.54 * length, side="right")
            y[mid:right] = 5 if phone == 9 else 3
    return y


def seal(mix, confidence, width, minimum=0.0):
    # A shorter temporal kernel preserves M, B and P contacts inside a vowel transition.
    u = np.clip((confidence - 0.09) / width, 0, 1)
    return mix + (SHAPES[10] - mix) * np.maximum(minimum, u * u * (3 - 2 * u))


def marked_frames(data):
    marks, audio = packet(data)
    n = len(audio) // 2
    t = np.arange(0, n + 1800, 120)
    w = SHAPES[labels(marks, t)]
    mix = gaussian_filter1d(w, 7.3, axis=0, mode="nearest")
    contacts = gaussian_filter1d(w[:, 10:11], 3.9, axis=0, mode="nearest")
    # Lips start moving just ahead of the sound. One 24 fps frame spans 1000 samples.
    for j in range(0, n, STEP):
        i = (j + STEP) // 120
        cue = seal(mix[i], contacts[i], 0.69, 0.62 * w[i, 10])
        yield cue, audio[j * 2 : (j + STEP) * 2]


def encoder(path):
    if not path.is_dir():
        raise FileNotFoundError("Missing local Wav2Vec2 model for phoneme recognition")
    from transformers import Wav2Vec2ForCTC

    net = Wav2Vec2ForCTC.from_pretrained(
        path,
        local_files_only=True,
        use_safetensors=True,
        mask_time_prob=0,
        mask_feature_prob=0,
    ).wav2vec2
    net.encoder.layers = net.encoder.layers[:5]
    return net.eval().cuda().half()


@torch.no_grad()
def features(net, samples):
    x = samples - samples.mean(-1, keepdims=True)
    x = x / torch.sqrt(x.square().mean(-1, keepdims=True) + 1e-7)
    layers = net(x.half(), output_hidden_states=True).hidden_states
    return torch.cat([layers[i][:, 27:] for i in (3, 5)], -1).reshape(-1, 1536)


def audio_cue(probabilities, power):
    # Keep quiet consonants next to a voiced sound without lowering the
    # noise gate throughout a pause. Both use the same nine 20 ms windows.
    floor = 0.00025 if power.max() > 0.016**2 else 0.0018
    n = probabilities.shape[1]
    active = np.where(power[:, None] < floor**2, SHAPES[0, :n], probabilities)
    mix = KERNEL @ active
    return seal(np.pad(mix[0], (0, len(SHAPES) - n)), mix[1, 10], 0.43)


def tongue_weights(root):
    if not (root / "tongue.safetensors").is_file():
        return None
    data = load_weights(root, "tongue")
    shapes = {
        "binding": (32,),
        "modes": (3, 933, 3),
        "jaw": (2373, 3),
        "inp.weight": (96, 1536),
        "inp.bias": (96,),
        "temp.weight": (96, 96, 3),
        "temp.bias": (96,),
        "out.weight": (14, 96),
        "out.bias": (14,),
    }
    if (
        set(data) != set(shapes)
        or any(
            t.shape != shapes[k]
            or t.dtype != (torch.uint8 if k == "binding" else torch.float32)
            for k, t in data.items()
        )
        or data["modes"].abs().max() > 0.015
        or data["jaw"].abs().max() > 0.002
    ):
        raise ValueError("Invalid GNM tongue calibration")
    return data


def split_contact(lips, tongue):
    # Redistribute only D. Preserve the measured closure and vowel probabilities.
    contact = lips[..., 9:10] * tongue
    return torch.cat(
        (lips[..., :9], contact[..., :1], lips[..., 10:], contact[..., 1:]), -1
    )


def lip_probabilities(weights, x):
    hidden = F.silu(F.linear(x, weights["1.weight"], weights["1.bias"]))
    return (F.linear(hidden, weights["4.weight"], weights["4.bias"]) / 0.82).softmax(-1)


def articulation_mix(lips, logits):
    scores = logits / 0.82
    # A Python index list would trigger a host copy during CUDA graph capture.
    contact = torch.cat((scores[..., 9:10], scores[..., 11:]), -1).softmax(-1)
    return torch.lerp(scores.softmax(-1), split_contact(lips, contact), 0.30)


class Articulator(nn.Module):
    """Resolve brief tongue contacts using the same nine windows as the lip filter."""

    def __init__(self):
        super().__init__()
        self.inp = nn.Linear(1536, 96)
        self.temp = nn.Conv1d(96, 96, 3, padding=1)
        self.out = nn.Linear(96, len(VISEMES))

    def forward(self, x):
        h = F.silu(self.inp(F.dropout(x, 0.18, self.training)))
        context = self.temp(F.dropout(h, 0.16, self.training).transpose(1, 2))
        h = h + F.silu(context.transpose(1, 2))
        return self.out(F.dropout(h, 0.25, self.training))


class AudioModel:
    """Five frozen Wav2Vec2 layers with local lip and tongue classification."""

    def __init__(self, root, path):
        data = load_weights(root, "phonemes")
        shapes = {
            "mean": (1536,),
            "std": (1536,),
            "1.weight": (96, 1536),
            "1.bias": (96,),
            "4.weight": (11, 96),
            "4.bias": (11,),
        }
        if (
            set(data) != set(shapes)
            or any(
                t.shape != shapes[k] or t.dtype != torch.float32
                for k, t in data.items()
            )
            or data["std"].min() <= 0
        ):
            raise ValueError("Invalid phoneme classifier")
        self.weights = {k: t.cuda() for k, t in data.items()}
        tongue = tongue_weights(root)
        self.articulation = None
        if tongue is not None:
            self.articulation = Articulator().eval().cuda()
            self.articulation.load_state_dict(
                {k: tongue[k] for k in self.articulation.state_dict()}
            )
        self.net = encoder(path)
        self.classify = Graph(self._probabilities)

    def _probabilities(self, signal):
        d = self.weights
        x = (features(self.net, signal).float() - d["mean"]) / d["std"]
        lips = lip_probabilities(d, x)
        if self.articulation is None:
            return lips
        scores = self.articulation(x.reshape(-1, 9, 1536)).flatten(0, 1)
        return articulation_mix(lips, scores)

    @torch.inference_mode()
    def __call__(self, block):
        pcm = np.frombuffer(block, "<i2").astype("f") / 32768
        signal = resample_poly(pcm, 2, 3).astype("f")
        p = self.classify(torch.as_tensor(signal[None], device="cuda")).cpu().numpy()
        energy = pcm[CENTER - 5 * HOP - 240 : CENTER + 3 * HOP + 240].reshape(-1, HOP)
        return audio_cue(p, np.mean(energy**2, axis=1))


def pcm_frames(stream):
    """Audio2Face consumes the original voice. No second phoneme encoder is needed."""
    while chunk := stream.read(2 * STEP):
        if len(chunk) % 2:
            raise ValueError("Truncated PCM16 sample")
        yield SHAPES[0], chunk


def audio_frames(stream, predict):
    # One aligned window per 24 fps output. Include the final partial frame unchanged.
    buffer = bytes(2 * HISTORY)
    while True:
        while len(buffer) < 2 * WINDOW:
            chunk = stream.read(2 * WINDOW - len(buffer))
            if not chunk:
                break
            buffer += chunk
        if len(buffer) % 2:
            raise ValueError("Truncated PCM16 sample")
        pcm = buffer[2 * HISTORY : 2 * (HISTORY + STEP)]
        if not pcm:
            return
        yield predict(buffer.ljust(2 * WINDOW, b"\0")), pcm
        buffer = buffer[2 * STEP :]


def conversation(stream, performance=None):
    """Keep the live video clock running across Sarah requests and pauses."""
    silence = bytes(2 * STEP)
    utterance = iter(())
    pending = bytearray()
    size = 4
    started = False
    due = time.monotonic()
    while True:
        pair = next(utterance, None)
        # A readable pipe may hold only the header. Keep breathing until PCM arrives.
        while pair is None and select.select([stream], [], [], 0)[0]:
            chunk = os.read(stream.fileno(), size - len(pending))
            if not chunk:
                if pending:
                    raise ValueError("Incomplete utterance")
                if not started:
                    yield SHAPES[0], silence
                return
            pending.extend(chunk)
            if len(pending) == 4:
                length = int.from_bytes(pending, "little")
                if not 6 <= length <= MAX_PACKET:
                    raise ValueError("Invalid utterance length")
                size = length + 4
            elif len(pending) == size:
                utterance = marked_frames(bytes(memoryview(pending)[4:]))
                if performance is not None:
                    utterance = performance.plan(utterance, True)
                pending.clear()
                size = 4
                pair = next(utterance)
        cue, pcm = pair if pair is not None else (SHAPES[0], silence)
        started = True
        yield cue, pcm.ljust(len(silence), b"\0")
        now = time.monotonic()
        due = max(now, due + 1 / 24)
        time.sleep(due - now)


class Microphone:
    """Absorb short scheduling stalls without waiting for the queue to fill."""

    def __init__(self, stream):
        self.ready = Condition()
        self.pending = b""
        self.closed = False
        self.error = None
        self.dropped = 0
        self.capacity = 2 * STEP
        Thread(target=self.capture, args=(stream,), daemon=True).start()

    def start_live(self):
        with self.ready:
            self.capacity = 6 * STEP
            return self.dropped

    def capture(self, stream):
        try:
            while chunk := stream.read(1920):
                with self.ready:
                    self.pending += chunk
                    skip = max(0, len(self.pending) // 2 - self.capacity)
                    self.dropped += skip
                    self.pending = self.pending[2 * skip :]
                    self.ready.notify()
        except OSError as exc:
            self.error = exc
        finally:
            with self.ready:
                self.closed = True
                self.ready.notify()

    def read(self, n):
        with self.ready:
            self.ready.wait_for(lambda: self.pending or self.closed)
            if self.error:
                raise self.error
            out, self.pending = self.pending[:n], self.pending[n:]
            return out
