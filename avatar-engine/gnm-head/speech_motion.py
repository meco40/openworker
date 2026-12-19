"""Drive the Studio v2 GNM from Sarah/SAPI timestamps or a continuous 24 kHz voice."""

import os
import select
import time
from threading import Condition, Thread

import numpy as np
import torch
from scipy.ndimage import gaussian_filter1d
from scipy.signal import resample_poly
from torch.nn import functional as F

from live_gnm import load_weights
from live_shell import Graph

RATE = 24000
STEP = RATE // 24
MAX_PACKET = 6100000
VISEMES = ("rest", "a", "e", "i", "o", "u", "s", "sh", "f", "d", "m")
SAPI = (0, 2, 1, 4, 2, 2, 3, 5, 4, 1, 4, 1, 2, 9, 9, 6, 7, 9, 8, 9, 9, 10)
SHAPES = np.eye(len(VISEMES) + 2, dtype="f")  # plus smile and blink
HOP = 480
# Wav2Vec2 has a 600-sample receptive field on the 24 kHz clock.
CENTER = 32 * HOP + 300
HISTORY = CENTER - 960
WINDOW = CENTER + 300 + 3 * HOP
FILTER_TIMES = np.arange(-5, 4) * HOP
KERNEL = np.exp(-0.5 * (FILTER_TIMES[None, :] / np.array([[850], [480]])) ** 2)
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


class AudioModel:
    """Five frozen Wav2Vec2 layers and a local eleven-way German viseme classifier."""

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
        self.net = encoder(path)
        self.classify = Graph(self._probabilities)

    def _probabilities(self, signal):
        d = self.weights
        x = features(self.net, signal).float()
        x = F.silu(F.linear((x - d["mean"]) / d["std"], d["1.weight"], d["1.bias"]))
        return (F.linear(x, d["4.weight"], d["4.bias"]) / 0.82).softmax(1)

    @torch.inference_mode()
    def __call__(self, block):
        pcm = np.frombuffer(block, "<i2").astype("f") / 32768
        signal = resample_poly(pcm, 2, 3).astype("f")
        p = self.classify(torch.as_tensor(signal[None], device="cuda")).cpu().numpy()
        energy = pcm[CENTER - 5 * HOP - 240 : CENTER + 3 * HOP + 240].reshape(-1, HOP)
        p[np.mean(energy**2, axis=1) < 0.0018**2] = SHAPES[0, :11]
        mix = KERNEL @ p
        return seal(np.pad(mix[0], (0, 2)), mix[1, 10], 0.43)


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


def conversation(stream):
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
