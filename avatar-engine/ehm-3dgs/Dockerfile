FROM mwader/static-ffmpeg:7.1.1@sha256:11a44711684c0b9f754c047dcd64235b8b52deab251bd0e0a86f22faa160749c AS ffmpeg
FROM pytorch/pytorch:2.7.1-cuda12.8-cudnn9-devel@sha256:3d614dfd422b7e43647491cbf07d6acc516c032fc49c594a94afdebd52552fb9 AS base
FROM base AS kernels
# Build the native RTX 5060 Ti kernels once. Offline runs never install or JIT extensions.
ARG TORCH_CUDA_ARCH_LIST=12.0
ARG MAX_JOBS=3
RUN python -m pip install --no-cache-dir safetensors==0.6.2 ninja==1.11.1.4 jaxtyping==0.3.2 rich==14.0.0 && \
    python -m pip install --no-cache-dir --no-build-isolation --no-binary gsplat --no-deps gsplat==1.5.3 && \
    python -c "import torch, gsplat.csrc, safetensors.torch"
FROM base AS matting
RUN python -m pip install --no-cache-dir onnxruntime-gpu==1.23.2 safetensors==0.6.2
RUN python -m pip install --no-cache-dir rich==14.0.0 jaxtyping==0.3.2
COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
ENV HOME=/tmp CUDA_CACHE_PATH=/tmp/cuda HF_HUB_OFFLINE=1 PYTHONDONTWRITEBYTECODE=1 OMP_NUM_THREADS=2
WORKDIR /engine
COPY *.py *.schema.json fetch-vision.ps1 ./
USER 65532:65532
ENTRYPOINT ["python", "-Bu", "worker.py"]

FROM matting AS full
# The fixed decoder implementation is an image dependency, never package code.
ADD --chmod=0644 --checksum=sha256:3a90d2908079d7759b2434ac67301a62b14f9f9e0f3406b1b8b074d31547a6de https://raw.githubusercontent.com/Pixel-Talk/GUAVA/356067ad0e68521277f5b3a174944b8ea9a92874/models/modules/net_module/styleunet/styleunet.py /opt/conda/lib/python3.11/site-packages/guava_styleunet.py
ADD --chmod=0644 --checksum=sha256:a9bfb90deccea3ebd16adb287f43fe26d508c558ad9da1a85574360c64491043 https://raw.githubusercontent.com/Pixel-Talk/GUAVA/356067ad0e68521277f5b3a174944b8ea9a92874/LICENSE /usr/share/licenses/guava/LICENSE
COPY --from=kernels /opt/conda/lib/python3.11/site-packages/gsplat/ /opt/conda/lib/python3.11/site-packages/gsplat/
COPY --from=kernels /opt/conda/lib/python3.11/site-packages/gsplat-1.5.3.dist-info/ /opt/conda/lib/python3.11/site-packages/gsplat-1.5.3.dist-info/
USER root
RUN chmod 755 /usr/share/licenses /usr/share/licenses/guava
USER 65532:65532
RUN test -r /usr/share/licenses/guava/LICENSE && python -c "import torch, gsplat.csrc, onnxruntime, safetensors.torch, guava_styleunet"
