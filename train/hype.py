"""Hype detector: fine-tune a BERT-style encoder to spot clickbait / hype headlines.

Trains on the public clickbait corpus of Chakraborty et al. (2016): 16,000 clickbait headlines
(BuzzFeed, Upworthy, ...) and 16,000 normal news headlines (NYT, The Hindu, Wikinews, ...).

Compares four models on the same held-out test split:
  1. keyword baseline       a list of hype words ("you won't believe", "insane", ...)
  2. MLP on frozen MiniLM   the pipeline's existing approach: fixed embeddings + small FNN
  3. fine-tuned MiniLM-L6   22M-parameter encoder, every weight updated   <- shipped to the site
  4. fine-tuned DistilBERT  66M-parameter encoder, every weight updated

The shipped model is exported to ONNX and quantised to int8, so the pipeline scores headlines
with onnxruntime (no PyTorch on the runner) and the website runs it in the browser with
transformers.js ("Check a headline" box).

  pip install torch transformers onnx onnxruntime        # plus requirements.txt
  python -m train.hype                    # train MiniLM + DistilBERT, write metrics, export MiniLM
  python -m train.hype --skip distilbert  # faster: only the shipped model and baselines
  python -m train.hype --epochs 1 --limit 4000            # quick smoke test

Outputs:
  docs/models/hype-minilm/   ONNX model + tokenizer in transformers.js layout
  docs/hype.json             metrics for the comparison table on the "How it works" page
"""
import argparse
import gzip
import json
import random
import re
import shutil
import time
import urllib.request
from pathlib import Path

import numpy as np

DATA_DIR = Path("data/hype")
URL = "https://raw.githubusercontent.com/bhargaviparanjape/clickbait/master/dataset/{}.gz"
AI_EXAMPLES = DATA_DIR / "ai_examples.json"
OUT_DIR = Path("docs/models/hype-minilm")
METRICS = Path("docs/hype.json")
MAX_LEN = 40          # headlines are short; 40 word pieces covers >99% of them

BASES = {
    "minilm": "sentence-transformers/all-MiniLM-L6-v2",
    "distilbert": "distilbert-base-uncased",
}

HYPE_WORDS = [
    "you won't believe", "will blow your mind", "mind-blowing", "insane", "shocking", "jaw-dropping",
    "game changer", "game-changer", "changes everything", "this is why", "here's why", "here's what",
    "things you", "reasons why", "ways to", "what happens next", "can't stop", "amazing", "incredible",
    "unbelievable", "everyone is talking", "need to know", "you need", "secret", "hack", "omg", "wow",
    "literally", "ultimate", "epic", "crazy", "which ", "quiz", "is here", "revolutionary", "!",
]


# ---------------- data ----------------
def load_corpus(limit=None, seed=0):
    """-> list of (headline, label) with label 1 = clickbait/hype, 0 = normal news."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    rows = []
    for name, label in (("clickbait_data", 1), ("non_clickbait_data", 0)):
        path = DATA_DIR / f"{name}.gz"
        if not path.exists():
            print(f"[data] downloading {name}")
            urllib.request.urlretrieve(URL.format(name), path)
        with gzip.open(path, "rt", encoding="utf-8", errors="ignore") as f:
            rows += [(line.strip(), label) for line in f if line.strip()]
    rng = random.Random(seed)
    rng.shuffle(rows)
    if limit:
        rows = rows[:limit]
    return rows


def split(rows, seed=0):
    """Stratified 80 / 10 / 10 train / validation / test."""
    from sklearn.model_selection import train_test_split
    y = [r[1] for r in rows]
    train, rest = train_test_split(rows, test_size=0.2, random_state=seed, stratify=y)
    val, test = train_test_split(rest, test_size=0.5, random_state=seed, stratify=[r[1] for r in rest])
    return train, val, test


def load_ai_examples():
    if not AI_EXAMPLES.exists():
        return []
    return [(r["headline"], int(r["hype"])) for r in json.loads(AI_EXAMPLES.read_text(encoding="utf-8"))]


# ---------------- metrics ----------------
def scores(y_true, prob, threshold=0.5):
    from sklearn.metrics import accuracy_score, f1_score, precision_score, recall_score, roc_auc_score
    y_true = np.asarray(y_true)
    prob = np.asarray(prob, dtype=float)
    pred = (prob >= threshold).astype(int)
    out = {
        "accuracy": round(float(accuracy_score(y_true, pred)), 4),
        "precision": round(float(precision_score(y_true, pred, zero_division=0)), 4),
        "recall": round(float(recall_score(y_true, pred, zero_division=0)), 4),
        "f1": round(float(f1_score(y_true, pred, zero_division=0)), 4),
    }
    if len(set(y_true.tolist())) == 2 and len(set(prob.tolist())) > 2:
        out["auc"] = round(float(roc_auc_score(y_true, prob)), 4)
    return out


# ---------------- 1) keyword baseline ----------------
def keyword_prob(texts):
    out = []
    for t in texts:
        low = t.lower()
        hits = sum(w in low for w in HYPE_WORDS)
        hits += bool(re.match(r"^\d+\s", t))          # "17 things ..." listicles
        out.append(min(1.0, hits / 2))
    return np.array(out)


# ---------------- 2) MLP on frozen embeddings ----------------
def mlp_frozen(train, test, ai):
    from sklearn.neural_network import MLPClassifier
    from scraper import embed
    t = time.time()
    xtr = embed.embed([r[0] for r in train])
    xte = embed.embed([r[0] for r in test])
    clf = MLPClassifier(hidden_layer_sizes=(128,), alpha=1e-3, max_iter=200, early_stopping=True, random_state=0)
    clf.fit(xtr, [r[1] for r in train])
    res = scores([r[1] for r in test], clf.predict_proba(xte)[:, 1])
    if ai:
        res_ai = scores([r[1] for r in ai], clf.predict_proba(embed.embed([r[0] for r in ai]))[:, 1])
    else:
        res_ai = None
    params = int(sum(w.size for w in clf.coefs_) + sum(b.size for b in clf.intercepts_))
    return res, res_ai, {"trainable_params": params, "train_seconds": round(time.time() - t, 1)}


# ---------------- 3/4) fine-tuning ----------------
def device():
    import torch
    if torch.cuda.is_available():
        return "cuda"
    if torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def predict(model, tok, texts, dev, bs=256):
    import torch
    model.eval()
    out = []
    with torch.no_grad():
        for i in range(0, len(texts), bs):
            enc = tok(texts[i:i + bs], padding=True, truncation=True, max_length=MAX_LEN, return_tensors="pt").to(dev)
            out.append(torch.softmax(model(**enc).logits.float(), -1)[:, 1].cpu().numpy())
    return np.concatenate(out) if out else np.zeros(0)


def finetune(base, train, val, epochs=3, lr=5e-5, bs=32, seed=0):
    import torch
    from transformers import AutoModelForSequenceClassification, AutoTokenizer, get_linear_schedule_with_warmup
    torch.manual_seed(seed)
    dev = device()
    tok = AutoTokenizer.from_pretrained(base)
    model = AutoModelForSequenceClassification.from_pretrained(
        base, num_labels=2, id2label={0: "normal", 1: "hype"}, label2id={"normal": 0, "hype": 1}).to(dev)
    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=0.01)
    steps = epochs * ((len(train) + bs - 1) // bs)
    sched = get_linear_schedule_with_warmup(opt, int(0.06 * steps), steps)
    rng = random.Random(seed)
    best, best_state, history = -1.0, None, []
    t0 = time.time()
    for ep in range(epochs):
        model.train()
        rows = train[:]
        rng.shuffle(rows)
        total = 0.0
        for i in range(0, len(rows), bs):
            batch = rows[i:i + bs]
            enc = tok([r[0] for r in batch], padding=True, truncation=True, max_length=MAX_LEN,
                      return_tensors="pt").to(dev)
            loss = model(**enc, labels=torch.tensor([r[1] for r in batch], device=dev)).loss
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            sched.step()
            opt.zero_grad()
            total += loss.item() * len(batch)
        v = scores([r[1] for r in val], predict(model, tok, [r[0] for r in val], dev))
        history.append({"epoch": ep + 1, "train_loss": round(total / len(rows), 4), "val_f1": v["f1"],
                        "val_accuracy": v["accuracy"]})
        print(f"  epoch {ep + 1}: loss {total / len(rows):.4f}  val acc {v['accuracy']}  f1 {v['f1']}")
        if v["f1"] > best:                    # keep the best epoch (early stopping by validation F1)
            best = v["f1"]
            best_state = {k: t.detach().cpu().clone() for k, t in model.state_dict().items()}
    model.load_state_dict(best_state)
    params = sum(p.numel() for p in model.parameters())
    return model.to(dev), tok, {"trainable_params": int(params), "train_seconds": round(time.time() - t0, 1),
                                "epochs": epochs, "lr": lr, "batch_size": bs, "history": history, "device": dev}


# ---------------- export ----------------
def export_onnx(model, tok, out_dir=OUT_DIR):
    """ONNX + int8 dynamic quantisation, in the folder layout transformers.js expects."""
    import torch
    from onnxruntime.quantization import QuantType, quantize_dynamic
    if out_dir.exists():
        shutil.rmtree(out_dir)
    (out_dir / "onnx").mkdir(parents=True)
    model = model.to("cpu").eval()
    model.config.save_pretrained(out_dir)
    tok.save_pretrained(out_dir)
    for f in ("vocab.txt", "special_tokens_map.json"):           # tokenizer.json is all the runtime needs
        (out_dir / f).unlink(missing_ok=True)
    enc = tok(["example headline"], return_tensors="pt")
    names = [n for n in ("input_ids", "attention_mask", "token_type_ids") if n in enc]
    fp32 = out_dir / "onnx" / "model.onnx"

    class Wrap(torch.nn.Module):                              # return plain logits, not a ModelOutput
        def __init__(self, m):
            super().__init__()
            self.m = m

        def forward(self, *args):
            return self.m(**dict(zip(names, args))).logits

    dyn = {n: {0: "batch", 1: "sequence"} for n in names}
    dyn["logits"] = {0: "batch"}
    torch.onnx.export(Wrap(model), tuple(enc[n] for n in names), str(fp32), input_names=names,
                      output_names=["logits"], dynamic_axes=dyn, opset_version=17, dynamo=False)
    quantize_dynamic(str(fp32), str(out_dir / "onnx" / "model_quantized.onnx"), weight_type=QuantType.QInt8)
    fp32.unlink()                                              # only ship the int8 model
    size = (out_dir / "onnx" / "model_quantized.onnx").stat().st_size
    print(f"[export] {out_dir}/onnx/model_quantized.onnx  {size / 1e6:.1f} MB")
    return size


def check_onnx(test, model_prob):
    """Make sure the int8 ONNX model agrees with the PyTorch one (what the site actually runs)."""
    from scraper import hype
    hype.reset()
    t = time.time()
    p = hype.score([r[0] for r in test])
    ms = (time.time() - t) * 1000 / max(1, len(test))
    agree = float(np.mean((p >= 0.5) == (np.asarray(model_prob) >= 0.5)))
    return scores([r[1] for r in test], p), round(agree, 4), round(ms, 2)


# ---------------- main ----------------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--epochs", type=int, default=3)
    ap.add_argument("--limit", type=int, default=None, help="use only N headlines (quick test)")
    ap.add_argument("--skip", nargs="*", default=[], choices=["distilbert", "mlp"])
    ap.add_argument("--no-export", action="store_true")
    args = ap.parse_args()

    rows = load_corpus(args.limit)
    train, val, test = split(rows)
    ai = load_ai_examples()
    print(f"[data] {len(rows)} headlines: train {len(train)}, val {len(val)}, test {len(test)}; "
          f"{len(ai)} hand-written AI headlines")
    yte = [r[1] for r in test]
    results = []

    def add(name, kind, test_scores, ai_scores, extra):
        results.append({"name": name, "kind": kind, "test": test_scores, "ai_examples": ai_scores, **extra})
        print(f"[{name}] test {test_scores}" + (f"  AI examples {ai_scores}" if ai_scores else ""))

    add("Keyword list", "rules", scores(yte, keyword_prob([r[0] for r in test])),
        scores([r[1] for r in ai], keyword_prob([r[0] for r in ai])) if ai else None,
        {"trainable_params": 0, "words": len(HYPE_WORDS)})

    if "mlp" not in args.skip:
        print("[mlp] embedding with frozen MiniLM, then training a 384-128-2 MLP")
        r, r_ai, extra = mlp_frozen(train, test, ai)
        add("MLP on frozen MiniLM", "feedforward", r, r_ai, extra)

    shipped = None
    for key in ("minilm", "distilbert"):
        if key in args.skip:
            continue
        print(f"[fine-tune] {BASES[key]}")
        model, tok, extra = finetune(BASES[key], train, val, epochs=args.epochs)
        dev = extra["device"]
        prob = predict(model, tok, [r[0] for r in test], dev)
        r_ai = scores([r[1] for r in ai], predict(model, tok, [r[0] for r in ai], dev)) if ai else None
        label = "Fine-tuned MiniLM-L6" if key == "minilm" else "Fine-tuned DistilBERT"
        add(label, "encoder", scores(yte, prob), r_ai, {"base": BASES[key], **extra})
        if key == "minilm" and not args.no_export:
            size = export_onnx(model, tok)
            onnx_scores, agree, ms = check_onnx(test, prob)
            results[-1].update({"shipped": True, "onnx_int8_mb": round(size / 1e6, 1), "onnx_test": onnx_scores,
                                "onnx_agrees_with_pytorch": agree, "cpu_ms_per_headline": ms})
            print(f"[onnx] int8 test {onnx_scores}, agrees with PyTorch on {agree:.1%}, {ms} ms/headline")
            shipped = label
        del model

    METRICS.write_text(json.dumps({
        "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "dataset": {"name": "Clickbait headlines (Chakraborty et al., 2016)", "size": len(rows),
                    "train": len(train), "val": len(val), "test": len(test),
                    "url": "https://github.com/bhargaviparanjape/clickbait"},
        "ai_examples": len(ai),
        "shipped": shipped,
        "models": results,
    }, indent=1), encoding="utf-8")
    print(f"[done] wrote {METRICS}")


if __name__ == "__main__":
    main()
