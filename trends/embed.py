"""Embed papers with one of three models, cached on disk.

    minilm    sentence-transformers/all-MiniLM-L6-v2   general-purpose, the encoder the rest of the site uses (384-d)
    specter2  allenai/specter2_base + proximity adapter trained on scientific papers and their citations (768-d)
    openai    text-embedding-3-large                    OpenAI API, paid (~$0.13 per 1M tokens) (3072-d)

Every vector is L2-normalised, so a dot product is the cosine similarity.
"""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache" / "trends"
MODELS = ("minilm", "specter2", "openai")
OPENAI_MODEL = "text-embedding-3-large"
LAST_COST = 0.0               # dollars spent by the last OpenAI embedding call


def env(name: str) -> str:
    """An env var, else a NAME=value line from a .env in this checkout or the main checkout (never committed)."""
    if os.environ.get(name):
        return os.environ[name]
    roots = [ROOT]
    try:
        common = subprocess.run(["git", "rev-parse", "--git-common-dir"], cwd=ROOT, capture_output=True, text=True).stdout.strip()
        if common:
            roots.append((ROOT / common).resolve().parent)
    except OSError:
        pass
    for r in roots:
        f = r / ".env"
        if f.exists():
            for line in f.read_text().splitlines():
                k, _, v = line.partition("=")
                if k.strip() == name and v.strip():
                    return v.strip().strip("'\"")
    return ""


def text(p: dict) -> str:
    return f"{p['title']}. {p['abstract']}"


def _device():
    import torch
    return "mps" if torch.backends.mps.is_available() else ("cuda" if torch.cuda.is_available() else "cpu")


def _minilm(papers: list[dict]) -> np.ndarray:
    from sentence_transformers import SentenceTransformer
    m = SentenceTransformer("sentence-transformers/all-MiniLM-L6-v2", device=_device())
    return m.encode([text(p) for p in papers], batch_size=64, show_progress_bar=len(papers) > 500, normalize_embeddings=True)


_specter = None


def _specter2(papers: list[dict]) -> np.ndarray:
    import torch
    from adapters import AutoAdapterModel
    from transformers import AutoTokenizer
    global _specter
    if _specter is None:
        tok = AutoTokenizer.from_pretrained("allenai/specter2_base")
        model = AutoAdapterModel.from_pretrained("allenai/specter2_base")
        # keep the adapter's own name ([PRX]): renaming it with load_as left the base model running without it
        name = model.load_adapter("allenai/specter2", source="hf", set_active=True)
        model.set_active_adapters(name)
        dev = _device()
        _specter = (tok, model.to(dev).eval(), dev)
    tok, model, dev = _specter
    out = []
    for i in range(0, len(papers), 32):
        batch = papers[i:i + 32]
        enc = tok([p["title"] + tok.sep_token + p["abstract"] for p in batch], padding=True, truncation=True,
                  max_length=384, return_tensors="pt", return_token_type_ids=False).to(dev)
        with torch.no_grad():
            out.append(model(**enc).last_hidden_state[:, 0, :].float().cpu().numpy())
        if len(papers) > 500 and i % 1600 == 0:
            print(f"  specter2 {i}/{len(papers)}")
    v = np.concatenate(out)
    return v / np.linalg.norm(v, axis=1, keepdims=True)


def _openai(papers: list[dict]) -> np.ndarray:
    from openai import OpenAI
    key = env("OPENAI_API_KEY")
    if not key:
        raise RuntimeError("OPENAI_API_KEY is not set (env or .env)")
    client = OpenAI(api_key=key)
    out, tokens = [], 0
    for i in range(0, len(papers), 200):
        r = client.embeddings.create(model=OPENAI_MODEL, input=[text(p)[:6000] for p in papers[i:i + 200]])
        out += [d.embedding for d in r.data]
        tokens += r.usage.total_tokens
    print(f"  openai: {tokens:,} tokens ≈ ${tokens / 1e6 * 0.13:.3f}")
    global LAST_COST
    LAST_COST = round(tokens / 1e6 * 0.13, 3)
    v = np.asarray(out, dtype=np.float32)
    return v / np.linalg.norm(v, axis=1, keepdims=True)


FN = {"minilm": _minilm, "specter2": _specter2, "openai": _openai}


def embed(model: str, papers: list[dict], cache: bool = True) -> np.ndarray:
    """Vectors for `papers` in order; only papers missing from the cache are embedded."""
    path = CACHE / f"{model}.npz"
    have: dict[str, np.ndarray] = {}
    if cache and path.exists():
        z = np.load(path, allow_pickle=False)
        have = dict(zip(z["ids"].tolist(), z["vecs"]))
    todo = [p for p in papers if p["id"] not in have]
    if todo:
        print(f"{model}: embedding {len(todo)} papers ({len(papers) - len(todo)} cached)")
        for p, v in zip(todo, FN[model](todo)):
            have[p["id"]] = np.asarray(v, dtype=np.float32)
        if cache:
            CACHE.mkdir(parents=True, exist_ok=True)
            ids = list(have)
            np.savez(path, ids=np.array(ids), vecs=np.stack([have[i] for i in ids]))
    return np.stack([have[p["id"]] for p in papers])
