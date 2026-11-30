"""Hype detector at run time: a fine-tuned MiniLM encoder scores how clickbait-y a headline is.

The model is trained by `python -m train.hype` and shipped as int8 ONNX in docs/models/hype-minilm/
(the same files the website loads with transformers.js). Here it runs with onnxruntime and
tokenizers, which fastembed already installs, so the scraper needs no PyTorch.
"""
from pathlib import Path

import numpy as np

MODEL_DIR = Path("docs/models/hype-minilm")
MAX_LEN = 40
THRESHOLD = 0.5          # probability >= this -> labelled "hype"

_session = None
_tok = None


def available():
    return (MODEL_DIR / "onnx" / "model_quantized.onnx").exists() and (MODEL_DIR / "tokenizer.json").exists()


def reset():
    global _session, _tok
    _session = _tok = None


def _load():
    global _session, _tok
    if _session is None:
        import onnxruntime as ort
        from tokenizers import Tokenizer
        _tok = Tokenizer.from_file(str(MODEL_DIR / "tokenizer.json"))
        _tok.enable_truncation(MAX_LEN)
        _tok.enable_padding()
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        _session = ort.InferenceSession(str(MODEL_DIR / "onnx" / "model_quantized.onnx"), opts,
                                        providers=["CPUExecutionProvider"])
    return _session, _tok


def score(texts, bs=128):
    """List of headlines -> numpy array of P(hype), 0..1."""
    if not texts:
        return np.zeros(0, dtype=np.float32)
    sess, tok = _load()
    wanted = {i.name for i in sess.get_inputs()}
    out = []
    for i in range(0, len(texts), bs):
        enc = tok.encode_batch([str(t) for t in texts[i:i + bs]])
        feed = {"input_ids": np.array([e.ids for e in enc], dtype=np.int64),
                "attention_mask": np.array([e.attention_mask for e in enc], dtype=np.int64),
                "token_type_ids": np.array([e.type_ids for e in enc], dtype=np.int64)}
        logits = sess.run(["logits"], {k: v for k, v in feed.items() if k in wanted})[0].astype(np.float64)
        e = np.exp(logits - logits.max(1, keepdims=True))
        out.append((e[:, 1] / e.sum(1)).astype(np.float32))
    return np.concatenate(out)


def label(p):
    return "hype" if p >= THRESHOLD else "normal"


def annotate(cards, titles=None):
    """Add card["hype"] to cards that lack it. Mutates cards.

    titles: optional {card id: the outlet's original title}. When we have it we score that (what the
    outlet wrote) and also the LLM's rewritten headline, so the site can show whether the LLM calmed
    a hyped title down. Older cards only have the LLM headline, so they're scored on that alone."""
    titles = titles or {}
    todo = [c for c in cards if "hype" not in c and c.get("headline")]
    if not todo:
        return 0
    head = score([c["headline"] for c in todo])
    with_title = [c for c in todo if titles.get(c["id"])]
    orig = dict(zip([c["id"] for c in with_title], score([titles[c["id"]] for c in with_title])))
    for c, h in zip(todo, head):
        if c["id"] in orig:
            c["hype"] = {"score": round(float(orig[c["id"]]), 3), "headline": round(float(h), 3), "scored": "title"}
            if titles[c["id"]] != c["headline"]:
                c["source_title"] = titles[c["id"]][:200]
        else:
            c["hype"] = {"score": round(float(h), 3), "headline": round(float(h), 3), "scored": "headline"}
    return len(todo)


def summary(cards):
    """Numbers for stats.json / the "How it works" page."""
    scored = [c for c in cards if c.get("hype")]
    if not scored:
        return None
    by_src = {}
    for c in scored:
        by_src.setdefault(c.get("source", "?"), []).append(c["hype"]["score"])
    pairs = [c["hype"] for c in scored if c["hype"].get("scored") == "title"]
    return {
        "cards": len(scored),
        "hype_share": round(sum(c["hype"]["score"] >= THRESHOLD for c in scored) / len(scored), 3),
        "mean_score": round(float(np.mean([c["hype"]["score"] for c in scored])), 3),
        "by_source": sorted(({"source": s, "cards": len(v), "mean": round(float(np.mean(v)), 3),
                              "hype_share": round(sum(x >= THRESHOLD for x in v) / len(v), 3)}
                             for s, v in by_src.items()), key=lambda r: -r["mean"]),
        "title_vs_headline": {
            "cards": len(pairs),
            "mean_title": round(float(np.mean([p["score"] for p in pairs])), 3) if pairs else None,
            "mean_headline": round(float(np.mean([p["headline"] for p in pairs])), 3) if pairs else None,
            "llm_calmer": round(sum(p["headline"] < p["score"] for p in pairs) / len(pairs), 3) if pairs else None,
        },
    }
