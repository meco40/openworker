FROM pytorch/pytorch:2.7.1-cuda12.8-cudnn9-devel
RUN pip install --no-cache-dir transformers==5.22.2 fastapi==0.121.3 uvicorn==0.38.0
ENV HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2
WORKDIR /srv
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000"]
