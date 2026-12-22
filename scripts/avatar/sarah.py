"""Local speech worker: Nicole (Qwen3-TTS 0.6B voice clone) or Kartoffel-TinyVoca v0.4.

Only the socket client reads and writes speech on stdio.
"""
import re
import socket
import struct
import sys
import textwrap
from pathlib import Path

SOCKET = "/tmp/sarah.sock"
RATE = 24000
LIMIT = 120 * RATE


def receive(stream):
    with stream.makefile("rb") as reader:
        return reader.read(6_100_000)


def request():
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(55)
        client.connect(SOCKET)
        # Forward stdin chunks immediately so the server can start synthesis
        # as soon as the text prefix arrives, overlapping SAPI alignment.
        while chunk := sys.stdin.buffer.read1(65536):
            client.sendall(chunk)
        client.shutdown(socket.SHUT_WR)
        result = receive(client)
        if not result:
            raise SystemExit(1)
        sys.stdout.buffer.write(result)


if __name__ == "__main__" and sys.argv[1:] == ["request"]:
    request()
    raise SystemExit

import numpy as np
from scipy.fft import dct
from scipy.spatial.distance import cdist

HOP = 360  # 15 ms


def features(audio):
    # Speaker-normalized spectral envelope, energy and acoustic transitions.
    frames = np.lib.stride_tricks.sliding_window_view(np.pad(audio, 360), 720)[::HOP]
    energy = np.log(1e-5 + np.mean(frames**2, axis=1))
    spectrum = np.abs(np.fft.rfft(frames * np.hanning(720), 1024))
    edges = 700 * np.expm1(np.linspace(0, np.log1p(7600/700), 34))
    ramps = (edges[:-1, None] - np.fft.rfftfreq(1024, 1/RATE)) / np.diff(edges)[:, None]
    filters = np.maximum(0, np.minimum(-ramps[:-1], ramps[1:] + 1))
    mel = np.log(.01 + spectrum @ filters.T)
    cepstra = dct(mel, norm="ortho")[:, 1:14]
    cepstra = (cepstra - cepstra.mean(0)) / np.maximum(.3, cepstra.std(0))
    energy = np.clip((energy - np.percentile(energy, 85)) / 3, -2.5, 1)
    return np.column_stack((cepstra, .5*np.gradient(cepstra, axis=0), energy*2))


def time_map(source, target):
    # Banded dynamic time warping. A global ratio would shift every consonant
    # after a differently timed breath or sentence break.
    a, b = features(source), features(target)
    n, m = len(a), len(b)
    width = max(80, int(.1*m))
    prev = np.full(m+1, np.inf)
    prev[0] = 0
    path = np.zeros((n, m), dtype=np.uint8)
    for i, frame in enumerate(a):
        middle = i*m//n
        lo, hi = max(0, middle-width), min(m, middle+width+1)
        cost = cdist(frame[None], b[lo:hi])[0]
        diagonal, up = prev[lo:hi], prev[lo+1:hi+1] + 1.5
        best = np.minimum(diagonal, up) + cost
        # Vectorize consecutive horizontal steps using a running minimum.
        prefix = np.cumsum(cost + 1.5)
        row = np.minimum.accumulate(best - prefix) + prefix
        path[i, lo:hi] = np.where(row < best-1e-6, 2, up < diagonal)
        prev.fill(np.inf)
        prev[lo+1:hi+1] = row
    i, j = n-1, m-1
    mapping = np.zeros(n)
    while i >= 0 and j >= 0:
        move = path[i, j]
        mapping[i] = j
        if move != 2:
            i -= 1
        if move != 1:
            j -= 1
    # Smooth the staircase without crossing neighbouring marks.
    return np.convolve(np.pad(mapping, 2, mode="edge"), [.1,.2,.4,.2,.1], mode="valid") * HOP


def align(reference, audio):
    count, = struct.unpack_from("<I", reference)
    marks = np.frombuffer(reference, dtype="<u4", count=count, offset=4).reshape(-1, 3).copy()
    source = np.frombuffer(reference, dtype="<i2", offset=4+count*4).astype(float)/32768
    if not HOP <= len(source) <= LIMIT or not HOP <= len(audio) <= LIMIT:
        raise ValueError("Invalid duration")
    mapping = time_map(source, audio)
    pos = np.arange(len(mapping)) * HOP
    starts = marks[:, 0].astype(float)
    ends = starts + marks[:, 1]
    # Keep quiet consonants and breaths. Remove only long leading/trailing
    # padding, shifting marks by exactly the same number of samples.
    peak = np.max(np.abs(audio))
    audible = np.flatnonzero(np.abs(audio) > max(.001, peak*.012))
    if not audible.size or not np.isfinite(peak):
        raise ValueError("No speech")
    offset = max(0, audible[0] - RATE//10)
    audio = audio[offset:audible[-1] + RATE//5]
    onset = (np.interp(starts, pos, mapping).round() - offset).clip(0, len(audio))
    end = (np.interp(ends, pos, mapping).round() - offset).clip(0, len(audio))
    marks[:, 0] = onset
    marks[:, 1] = end - onset
    pcm = (audio * min(2., .9/peak) * 32767).round().astype("<i2")
    return struct.pack("<I", count) + marks.tobytes() + pcm.tobytes()


def generate(synthesize, text):
    # Bound attention memory for long replies, retaining punctuation and word boundaries.
    audio = []
    size = 0
    parts = (part for sentence in re.split(r"(?<=[.!?])\s+", text)
             for part in textwrap.wrap(sentence, width=180, break_on_hyphens=False))
    for part in parts:
        if not any(c.isalnum() for c in part):
            continue
        wav = synthesize(part)
        size += len(wav)
        if size > LIMIT:
            raise ValueError("Invalid duration")
        audio.append(wav)
    if not audio:
        raise ValueError("Empty speech")
    return np.concatenate(audio)


def read_exact(reader, count):
    data = reader.read(count)
    if len(data) != count:
        raise ValueError("Incomplete request")
    return data


def load_nicole():
    # Voice clone from a Take1 reference clip. faster-qwen3-tts caches the
    # reference prompt after the first call and replays CUDA graphs per step.
    from faster_qwen3_tts import FasterQwen3TTS
    model = FasterQwen3TTS.from_pretrained("/qwen", local_files_only=True)
    model.warmup()
    reference = "/voice/ref.wav"
    reference_text = Path("/voice/ref.txt").read_text(encoding="utf-8").strip()

    def synthesize(part):
        wavs, rate = model.generate_voice_clone(
            text=part, language="German", ref_audio=reference, ref_text=reference_text)
        if rate != RATE:
            raise RuntimeError("Unexpected sample rate")
        return np.asarray(wavs[0], dtype=np.float32).reshape(-1)
    return synthesize, "Nicole Qwen3-TTS 0.6B"


def load_tinyvoca(device):
    from kartoffel_tinyvoca_v4 import KartoffelTinyVocaV4
    model = KartoffelTinyVocaV4.from_pretrained("/model", device=device.lower(), frontend="own")
    if model.cfg.sample_rate != RATE:
        raise RuntimeError("Unexpected sample rate")
    return (lambda part: model.synthesize(part, voice="s05")), "Kartoffel-TinyVoca v0.4 s05"


def serve(device):
    synthesize, name = load_nicole() if device == "NICOLE" else load_tinyvoca(device)
    generate(synthesize, "Guten Tag.")
    with socket.socket(socket.AF_UNIX) as server:
        Path(SOCKET).unlink(missing_ok=True)
        server.bind(SOCKET)
        server.listen(1)
        print(name, "ready", device, flush=True)
        while True:
            client, _ = server.accept()
            with client:
                try:
                    client.settimeout(20)
                    with client.makefile("rb") as reader:
                        (length,) = struct.unpack("<I", read_exact(reader, 4))
                        if length == 0 or length > 16384:
                            raise ValueError("Invalid text length")
                        text = read_exact(reader, length).decode("utf-8")
                        audio = generate(synthesize, text)
                        guide = reader.read(6_100_000)
                    client.sendall(align(guide, audio))
                except Exception as exc:  # noqa: BLE001 - isolate each request without logging private text
                    # Never log spoken text, reference audio or the client payload.
                    print("Synthesis failed", type(exc).__name__, flush=True)


if __name__ == "__main__":
    serve(sys.argv[1])
