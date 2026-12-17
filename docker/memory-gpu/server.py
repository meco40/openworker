"""Local CUDA inference shared by the Model Hub and Hindsight."""

import base64
from contextlib import asynccontextmanager
from threading import Lock
from typing import Literal

import torch
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from transformers import AutoModel, AutoModelForSequenceClassification, AutoTokenizer


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Initialize both CUDA paths before Compose allows Hindsight to start.
    embed(Embedding(model="BAAI/bge-m3", input="warmup"))
    rerank(Ranking(query="warmup", texts=["warmup"]))
    yield


app = FastAPI(lifespan=lifespan)
gpu = Lock()
name = "BAAI/bge-m3"
rank_name = "hindsight-ai/hs-rerank-1"
tokenizer = AutoTokenizer.from_pretrained("/bge")
encoder = AutoModel.from_pretrained("/bge", dtype=torch.float16).eval().cuda()
rank_tokenizer = AutoTokenizer.from_pretrained("/rank")
ranker = AutoModelForSequenceClassification.from_pretrained("/rank").eval().cuda()


class Embedding(BaseModel):
    model: Literal["BAAI/bge-m3"]
    input: str | list[str]
    dimensions: Literal[1024] | None = None
    encoding_format: Literal["float", "base64"] = "float"


class Ranking(BaseModel):
    query: str
    texts: list[str] = Field(max_length=256)


@app.get("/info")
def info():
    return {
        "model_id": rank_name,
        "device": torch.cuda.get_device_name(),
        "dtype": str(encoder.dtype),
        "allocated": torch.cuda.memory_allocated(),
        "peak": torch.cuda.max_memory_allocated(),
    }


@app.get("/v1/models")
def models():
    return {
        "object": "list",
        "data": [{"id": name, "object": "model", "owned_by": "BAAI"}],
    }


@app.post("/v1/embeddings")
@torch.inference_mode()
def embed(request: Embedding):
    texts = [request.input] if isinstance(request.input, str) else request.input
    if not 1 <= len(texts) <= 256:
        raise HTTPException(400, "Expected 1 to 256 inputs")
    data = []
    tokens = 0
    with gpu:
        for i in range(0, len(texts), 4):
            batch = tokenizer(
                texts[i : i + 4],
                padding=True,
                truncation=True,
                max_length=8192,
                return_tensors="pt",
            ).to("cuda")
            tokens += int(batch.attention_mask.sum())
            cls = encoder(**batch).last_hidden_state[:, 0].float()
            vectors = torch.nn.functional.normalize(cls, dim=-1).cpu()
            if not torch.isfinite(vectors).all() or (vectors.norm(dim=-1) < 0.99).any():
                raise HTTPException(500, "Invalid embedding")
            for vector in vectors:
                value = (
                    base64.b64encode(vector.numpy().tobytes()).decode()
                    if request.encoding_format == "base64"
                    else vector.tolist()
                )
                data.append(
                    {"index": len(data), "object": "embedding", "embedding": value}
                )
    return {
        "model": name,
        "object": "list",
        "data": data,
        "usage": {"prompt_tokens": tokens, "total_tokens": tokens},
    }


@app.post("/rerank")
@torch.inference_mode()
def rerank(request: Ranking):
    scores = []
    with gpu:
        for i in range(0, len(request.texts), 8):
            texts = request.texts[i : i + 8]
            batch = rank_tokenizer(
                [request.query] * len(texts),
                texts,
                padding=True,
                truncation=True,
                max_length=1024,
                return_tensors="pt",
            ).to("cuda")
            scores.extend(ranker(**batch).logits.flatten().sigmoid().tolist())
    return sorted(
        [{"index": i, "score": s} for i, s in enumerate(scores)],
        key=lambda row: row["score"],
        reverse=True,
    )
