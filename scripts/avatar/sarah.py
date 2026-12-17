"""Local Supertonic 3 worker. Only the socket client reads and writes speech on stdio."""
import socket
import struct
import sys
from pathlib import Path

SOCKET = "/tmp/sarah.sock"
RATE = 24000
LIMIT = 120 * RATE
QUALITY_STEPS = 16  # Maximum of the Supertonic 3 demo's Quality slider.


def receive(stream):
    with stream.makefile("rb") as reader:
        return reader.read(6_100_000)


def request():
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(55)
        client.connect(SOCKET)
        client.sendall(sys.stdin.buffer.read())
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
from scipy.signal import resample_poly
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


def serve(device):
    from supertonic import TTS, loader
    provider = device + "ExecutionProvider"
    loader.DEFAULT_ONNX_PROVIDERS = [provider]
    tts = TTS(model_dir="/model", auto_download=False, intra_op_num_threads=6 if device == "CPU" else 1,
              inter_op_num_threads=1)
    for session in (tts.model.dp_ort, tts.model.text_enc_ort, tts.model.vector_est_ort, tts.model.vocoder_ort):
        if session.get_providers()[0] != provider:
            raise RuntimeError("Requested speech device unavailable")
    voice = tts.get_voice_style("F1")

    def generate(text):
        _, unsupported = tts.model.text_processor.validate_text(text)
        text = text.translate(dict.fromkeys(map(ord, unsupported), " ")).strip()
        if not text:
            raise ValueError("Empty speech")
        wav, _ = tts.synthesize(text, voice, lang="de", total_steps=QUALITY_STEPS, speed=1.)
        return resample_poly(wav[0], RATE, tts.sample_rate)

    generate("Guten Tag.")
    with socket.socket(socket.AF_UNIX) as server:
        Path(SOCKET).unlink(missing_ok=True)
        server.bind(SOCKET)
        server.listen(1)
        print("Sarah F1 ready", provider, f"steps={QUALITY_STEPS}", flush=True)
        while True:
            client, _ = server.accept()
            with client:
                try:
                    client.settimeout(10)
                    payload = receive(client)
                    length, = struct.unpack_from("<I", payload)
                    text = payload[4:4+length].decode("utf-8")
                    client.sendall(align(payload[4+length:], generate(text)))
                except Exception as exc:
                    # Never log spoken text, reference audio or the client payload.
                    print("Synthesis failed", type(exc).__name__, flush=True)


if __name__ == "__main__":
    serve(sys.argv[1])
