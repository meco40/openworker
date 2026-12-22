# Qwen3-TTS Base fine-tuning and evaluation for the voice "nicole".
# Runtime matches betaclaw-sarah (faster-qwen3-tts 0.5.4 needs transformers 5.x). Training uses the
# same transformers-5 port (qwen-tts-hf, pulled in by faster-qwen3-tts) instead of the upstream
# qwen-tts 0.1.1 pin (transformers 4.57.3), so the checkpoint is loaded by the code that trained it.
ARG BASE=pytorch/pytorch:2.13.0-cuda13.0-cudnn9-runtime
FROM ${BASE}
# The base uses Debian's externally managed Python 3.12 (torch 2.13+cu130 is in its system
# site-packages). The flag only touches this image layer; the packages share torch with it.
RUN python -m pip install --no-cache-dir --break-system-packages \
        faster-qwen3-tts==0.5.4 \
        transformers==5.15.1 \
        soundfile \
        faster-whisper==1.2.1
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HF_HUB_DISABLE_TELEMETRY=1
WORKDIR /app
COPY . /app
