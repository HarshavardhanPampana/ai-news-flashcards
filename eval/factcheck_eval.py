"""Evaluate the fact checker: retrieve evidence with MiniLM, then judge it with an NLI Transformer.

The fact checker on the site answers "do trusted sources back this claim?" in three steps:
  1. retrieve   embed the claim with MiniLM and take the 5 most similar cards (trusted outlets)
  2. verify     split each card into sentences (headline, TL;DR, key points); an NLI cross-encoder
                reads every (sentence, claim) pair and says entailment / neutral / contradiction.
                Sentence-level checking is how FEVER-style fact checkers work: NLI models are trained
                on short premises and get confused by long ones.
  3. verdict    a sentence entails the claim                          -> Supported
                else a sentence about the same thing as the claim
                (sentence similarity >= 0.4 and at least 50% of the claim's words
                in the sentence) contradicts it                       -> Contradicted
                     ... or states a different number for the same thing
                     (same unit, e.g. "$8 billion" vs "$81.3 billion")  -> Contradicted
                else                                                  -> Not found in trusted sources

This script builds a test set from the live deck and compares NLI models, running the same int8
ONNX files the browser downloads (onnxruntime here, transformers.js on the site).

  SUPPORTED     a key point from a card whose facts (numbers, companies, most words) are also stated in
                the card's headline or TL;DR. The key point itself is hidden from the evidence, so the
                model must match a paraphrase, not copy text.
  CONTRADICTED  the same kind of key point with one fact changed (a number, or the company), also hidden,
                so the contradiction has to be found in the headline / TL;DR wording.
  UNVERIFIED    made-up AI news that no outlet reported (data/factcheck_fabricated.json, hand-written).

The generated claims are split in half by card: thresholds are chosen on the DEV half, accuracy is reported on
the TEST half. A third set, data/factcheck_real.json, has 36 claims written by hand the way a person would type
them (true paraphrases, false variants, made-up news); it is the closest to real use.

  python -m eval.factcheck_eval              # reuse data/factcheck_eval.json if present
  python -m eval.factcheck_eval --regen      # rebuild the claim set from the current cards

Writes docs/factcheck.json (metrics + examples for the "How it works" page).
"""
import argparse
import json
import random
import re
import time
from pathlib import Path

import numpy as np

CARDS = Path("docs/cards.json")
CLAIMS = Path("data/factcheck_eval.json")
FABRICATED = Path("data/factcheck_fabricated.json")
REAL = Path("data/factcheck_real.json")
OUT = Path("docs/factcheck.json")
CACHE = Path(".cache/nli")

MODELS = {   # browser-ready ONNX conversions of public NLI cross-encoders
    "Xenova/mobilebert-uncased-mnli": "MobileBERT (MNLI)",
    "Xenova/distilbert-base-uncased-mnli": "DistilBERT (MNLI)",
    "Xenova/nli-deberta-v3-xsmall": "DeBERTa-v3-xsmall (MNLI + SNLI)",
}
SHIPPED = "Xenova/nli-deberta-v3-xsmall"   # keep in sync with NLI_MODEL in docs/app.js
TOP_K = 5
MIN_SIM = 0.36       # same cut-off the site's search by meaning uses
P_MIN = 0.5          # an NLI label needs at least this probability to count
# MNLI models call unrelated text "contradiction", so only a sentence about the same thing as the claim may
# contradict it: its card must be about the same story and the sentence itself close to the claim (MiniLM cosine).
# Word overlap is the strongest of the three: a contradiction describes the same event with one detail changed,
# while an unrelated story that merely mentions the same company shares few words.
# Chosen on the dev half (see README): requiring the whole story to be >= 0.5 similar blocked real contradictions
# and added nothing once word overlap is required, so it is off (= MIN_SIM).
CONTRA_CARD_SIM = MIN_SIM
CONTRA_SIM = 0.4
CONTRA_OVERLAP = 0.5
SWAP_TO = ["OpenAI", "Google", "Anthropic", "Nvidia", "Microsoft", "Meta", "Amazon", "Apple", "Alibaba", "DeepSeek",
           "Mistral", "xAI", "IBM", "Samsung", "Intel", "AMD"]
STOP = set("a an the of to in on for and or with by from at as is are was were be been its it this that these those "
           "than over into new up out via per vs".split())


def sentences(card, hide=None):
    """The evidence units for one card. `hide` drops one key point (the claim itself, in the test set)."""
    return [s for s in [card.get("headline", ""), card.get("tldr", "")] + list(card.get("key_points") or [])
            if s and s != hide]


# ---------------- claim set ----------------
NUM = re.compile(r"(\$?)(\d+(?:\.\d+)?)(\s?(?:billion|million|trillion|B|M|K|%|x|×|-fold| percent))", re.I)


def words(t):
    return {w for w in re.findall(r"[a-z0-9$.%]+", t.lower().replace("‑", "-")) if w not in STOP and len(w) > 1}


def stated_elsewhere(card, kp):
    """True if the key point's facts are also in the headline / TL;DR: every number and company it
    mentions, and at least half of its other words. Then 'supported' really is the right answer."""
    rest = f'{card.get("headline", "")} {card.get("tldr", "")}'
    if not (NUM.search(kp) or any(len(c) > 2 and c in kp for c in card.get("companies") or [])):
        return False                                                  # no concrete fact to check
    if any(m.group(2) not in rest for m in NUM.finditer(kp)):
        return False
    if any(len(c) > 2 and c in kp and c not in rest for c in card.get("companies") or []):
        return False
    w = words(kp)
    return len(w) >= 3 and len(w & words(rest)) / len(w) >= 0.5


UNIT = {"b": "billion", "bn": "billion", "m": "million", "k": "thousand", "x": "x", "×": "x", "times": "x",
        "percent": "%", "tokens": "token", "parameters": "parameter", "gpus": "gpu", "seconds": "second"}
QTY = re.compile(r"(\$)?(\d[\d,]*(?:\.\d+)?)\s?(billion|million|trillion|thousand|bn|b|m|k|%|x|×|times|percent|"
                 r"tokens?|parameters?|gpus?|seconds?)?(?![\w.])", re.I)


def quantities(text):
    """Numbers with a unit: "$81.3 billion" -> (81.3, "$billion"), "12×" -> (12.0, "x"). Bare numbers are skipped."""
    out = []
    for m in QTY.finditer(text.replace("‑", "-")):
        unit = (m.group(3) or "").lower()
        unit = UNIT.get(unit, unit)
        if m.group(1) or unit:
            out.append((float(m.group(2).replace(",", "")), (m.group(1) or "") + unit))
    return out


def number_conflict(claim, sentence):
    """True if the sentence gives a different number for something the claim quantifies in the same unit."""
    cq, sq = quantities(claim), quantities(sentence)
    for v, u in cq:
        same_unit = [x for x, y in sq if y == u]
        if same_unit and not any(abs(x - v) <= 0.01 * max(abs(v), 1e-9) for x in same_unit):
            return True
    return False


def overlap(claim, sentence):
    """Share of the claim's content words that also appear in the sentence (same rule as docs/app.js)."""
    w = words(claim)
    return len(w & words(sentence)) / len(w) if w else 0.0


def swap_number(text, rng):
    m = NUM.search(text)
    if not m:
        return None
    v = float(m.group(2))
    new = v * rng.choice([3, 5, 10]) if v < 50 else v / rng.choice([4, 5, 10])
    new = f"{new:.0f}" if new >= 10 or new == int(new) else f"{new:.1f}"
    if new == m.group(2):
        return None
    return text[:m.start()] + m.group(1) + new + m.group(3) + text[m.end():]


def swap_company(card, rng, text):
    for c in card.get("companies") or []:
        if len(c) > 2 and re.search(rf"\b{re.escape(c)}\b", text):
            mentioned = {x.lower() for x in card.get("companies") or []} | {w.lower() for w in re.findall(r"\w+", text)}
            choices = [x for x in SWAP_TO if x.lower() not in mentioned]
            if choices:
                return re.sub(rf"\b{re.escape(c)}\b", rng.choice(choices), text, count=1), c
    return None, None


def build_claims(cards, n_each=60, seed=0):
    """Supported and contradicted claims come from different cards, one claim per card."""
    rng = random.Random(seed)
    pool = []
    for c in cards:
        if c.get("no_llm"):
            continue
        kps = [k for k in c.get("key_points") or [] if stated_elsewhere(c, k)]
        if kps:
            pool.append((c, rng.choice(kps)))
    rng.shuffle(pool)
    sup, contra = [], []
    for c, kp in pool:
        if len(sup) < n_each and (len(sup) <= len(contra)):
            sup.append({"claim": kp, "gold": "supported", "card": c["id"], "how": "paraphrase of the card"})
            continue
        if len(contra) >= n_each:
            if len(sup) >= n_each:
                break
            sup.append({"claim": kp, "gold": "supported", "card": c["id"], "how": "paraphrase of the card"})
            continue
        new, how = swap_number(kp, rng), "number changed"
        if not new:
            new, old = swap_company(c, rng, kp)
            how = f"company swapped ({old})" if new else None
        if new and new != kp:
            contra.append({"claim": new, "gold": "contradicted", "card": c["id"], "how": how, "original": kp})
    fab = json.loads(FABRICATED.read_text(encoding="utf-8")) if FABRICATED.exists() else []
    return sup + contra + [{"claim": x, "gold": "unverified", "card": None, "how": "made up"} for x in fab]


# ---------------- models ----------------
def load_nli(repo):
    import onnxruntime as ort
    from huggingface_hub import snapshot_download
    from tokenizers import Tokenizer
    path = Path(snapshot_download(repo, cache_dir=str(CACHE),
                                  allow_patterns=["config.json", "tokenizer.json", "onnx/model_quantized.onnx"]))
    cfg = json.loads((path / "config.json").read_text())
    labels = {int(k): v.lower() for k, v in cfg["id2label"].items()}
    tok = Tokenizer.from_file(str(path / "tokenizer.json"))
    tok.enable_truncation(256)
    tok.enable_padding()
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    sess = ort.InferenceSession(str(path / "onnx" / "model_quantized.onnx"), opts, providers=["CPUExecutionProvider"])
    size = (path / "onnx" / "model_quantized.onnx").stat().st_size
    return sess, tok, labels, size


def nli(model, pairs, bs=32):
    """pairs: [(premise, hypothesis)] -> list of {"entailment": p, "neutral": p, "contradiction": p}."""
    sess, tok, labels, _ = model
    wanted = {i.name for i in sess.get_inputs()}
    out = []
    for i in range(0, len(pairs), bs):
        enc = tok.encode_batch(pairs[i:i + bs])
        feed = {"input_ids": np.array([e.ids for e in enc], dtype=np.int64),
                "attention_mask": np.array([e.attention_mask for e in enc], dtype=np.int64),
                "token_type_ids": np.array([e.type_ids for e in enc], dtype=np.int64)}
        logits = sess.run(None, {k: v for k, v in feed.items() if k in wanted})[0].astype(np.float64)
        e = np.exp(logits - logits.max(1, keepdims=True))
        p = e / e.sum(1, keepdims=True)
        out += [{labels[j]: float(row[j]) for j in range(len(row))} for row in p]
    return out


def verdict(evidence):
    """evidence: list of {"sentence", "similarity", "entailment", "contradiction", ...} for every sentence
    of every retrieved card -> (verdict, index of the deciding sentence or None)."""
    if not evidence:
        return "unverified", None
    e = max(range(len(evidence)), key=lambda i: evidence[i]["entailment"])
    if evidence[e]["entailment"] >= P_MIN:
        return "supported", e
    same = [i for i in range(len(evidence))
            if evidence[i]["similarity"] >= CONTRA_CARD_SIM and evidence[i]["sentence_similarity"] >= CONTRA_SIM
            and evidence[i]["overlap"] >= CONTRA_OVERLAP]
    c = max(same, key=lambda i: evidence[i]["contradiction"], default=None)
    if c is not None and evidence[c]["contradiction"] >= P_MIN:
        return "contradicted", c
    nums = [i for i in same if evidence[i].get("number_conflict")]       # rule: same thing, different number
    if nums:
        return "contradicted", max(nums, key=lambda i: evidence[i]["overlap"])
    return "unverified", None


# ---------------- run ----------------
def retrieve(claims, cards):
    from scraper import embed
    store = embed.load_store()
    ids = [c["id"] for c in cards if c["id"] in store]
    m = np.stack([store[i] for i in ids])
    q = embed.embed([r["claim"] for r in claims])
    sims = q @ m.T
    by_id = {c["id"]: c for c in cards}
    out = []
    for row in sims:
        top = np.argsort(-row)[:TOP_K]
        out.append([(by_id[ids[j]], float(row[j])) for j in top if row[j] >= MIN_SIM])
    return out


_sim_cache = {}


def sentence_sims(pairs):
    """MiniLM cosine similarity of each (sentence, claim) pair (cached: it's the same for every NLI model)."""
    from scraper import embed
    todo = sorted({t for pair in pairs for t in pair} - _sim_cache.keys())
    for t, v in zip(todo, embed.embed(todo)):
        _sim_cache[t] = v
    return [float(_sim_cache[a] @ _sim_cache[b]) for a, b in pairs]


def evaluate(model, claims, retrieved):
    pairs, meta = [], []
    for k, (claim, hits) in enumerate(zip(claims, retrieved)):
        hide = claim.get("original", claim["claim"])
        for card, sim in hits:     # the claim's own key point is never part of the evidence
            for s in sentences(card, hide if card["id"] == claim["card"] else None):
                pairs.append((s, claim["claim"]))
                meta.append((k, card, sim, s))
    t = time.time()
    probs = nli(model, pairs)
    ms = (time.time() - t) * 1000 / max(1, len(pairs))
    ssim = sentence_sims(pairs)
    ev = [[] for _ in claims]
    for (k, card, sim, s), p, ss in zip(meta, probs, ssim):
        ev[k].append({"card": card["id"], "headline": card["headline"], "source": card.get("source"),
                      "sentence": s, "similarity": round(sim, 3), "sentence_similarity": round(ss, 3),
                      "overlap": round(overlap(claims[k]["claim"], s), 3),
                      "number_conflict": number_conflict(claims[k]["claim"], s),
                      **{lab: round(x, 3) for lab, x in p.items()}})
    preds = []
    for e in ev:
        v, idx = verdict(e)
        preds.append({"verdict": v, "evidence": e, "decided_by": idx})
    return preds, ms, len(pairs) / max(1, len(claims))


def metrics(claims, preds):
    labs = ["supported", "contradicted", "unverified"]
    gold = [c["gold"] for c in claims]
    pred = [p["verdict"] for p in preds]
    conf = {g: {p: sum(1 for a, b in zip(gold, pred) if a == g and b == p) for p in labs} for g in labs}
    per = {g: round(conf[g][g] / max(1, sum(conf[g].values())), 3) for g in labs}
    binary = np.mean([(a == "supported") == (b == "supported") for a, b in zip(gold, pred)])
    tp = conf["supported"]["supported"]
    fp = sum(conf[g]["supported"] for g in labs if g != "supported")
    return {"accuracy_3way": round(float(np.mean([a == b for a, b in zip(gold, pred)])), 3),
            "accuracy_supported_vs_not": round(float(binary), 3),
            "precision_supported": round(tp / max(1, tp + fp), 3),
            "recall_by_class": per, "confusion": conf}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--regen", action="store_true", help="rebuild the claim set from the current cards")
    ap.add_argument("--n", type=int, default=60, help="claims per class (supported / contradicted)")
    args = ap.parse_args()
    cards = json.loads(CARDS.read_text(encoding="utf-8"))
    if args.regen or not CLAIMS.exists():
        CLAIMS.write_text(json.dumps(build_claims(cards, args.n), indent=1, ensure_ascii=False), encoding="utf-8")
    claims = json.loads(CLAIMS.read_text(encoding="utf-8"))
    live = {c["id"] for c in cards}
    claims = [c for c in claims if c["card"] is None or c["card"] in live]   # cards expire after 14 days
    counts = {g: sum(c["gold"] == g for c in claims) for g in ("supported", "contradicted", "unverified")}
    print(f"[claims] {len(claims)}: {counts}")

    import hashlib
    half = lambda c: "dev" if c["card"] and int(hashlib.md5(c["card"].encode()).hexdigest(), 16) % 2 else "test"
    fab = [c for c in claims if not c["card"]]
    split = {"dev": [c for c in claims if c["card"] and half(c) == "dev"] + fab[::2],
             "test": [c for c in claims if c["card"] and half(c) == "test"] + fab[1::2]}
    real = [dict(r, card=None, how="hand-written") for r in json.loads(REAL.read_text(encoding="utf-8"))] if REAL.exists() else []
    if real:
        split["real"] = real
    print("[claims] " + ", ".join(f"{k} {len(v)}" for k, v in split.items()))

    retrieved = {k: retrieve(v, cards) for k, v in split.items()}   # step 1 is the same for every NLI model
    with_card = [(c, r) for c, r in zip(split["test"], retrieved["test"]) if c["card"]]
    recall = float(np.mean([any(card["id"] == c["card"] for card, _ in r) for c, r in with_card]))
    print(f"[retrieve] source card in top {TOP_K} (test): {recall:.1%}")

    results, shipped_preds = [], None
    for repo, name in MODELS.items():
        print(f"[nli] {repo}")
        model = load_nli(repo)
        row = {"repo": repo, "name": name, "int8_mb": round(model[3] / 1e6, 1), "shipped": repo == SHIPPED}
        for k in split:
            preds, ms, per_claim = evaluate(model, split[k], retrieved[k])
            m = metrics(split[k], preds)
            print(f"  {k:5s} supported-vs-not {m['accuracy_supported_vs_not']}  precision(supported) {m['precision_supported']}  "
                  f"3-way {m['accuracy_3way']}  recall {m['recall_by_class']}")
            if k == "test":
                row.update(m, cpu_ms_per_pair=round(ms, 1), pairs_per_claim=round(per_claim, 1))
                if repo == SHIPPED:
                    shipped_preds = preds
            else:
                row[k] = m
        results.append(row)
    claims = split["test"]
    counts = {g: sum(c["gold"] == g for c in claims) for g in ("supported", "contradicted", "unverified")}

    examples = []                                 # two right and one wrong per class, for the About page
    for want in ("supported", "contradicted", "unverified"):
        both = list(zip(claims, shipped_preds))
        right = [x for x in both if x[0]["gold"] == want and x[1]["verdict"] == want][:2]
        wrong = [x for x in both if x[0]["gold"] == want and x[1]["verdict"] != want][:1]
        for c, p in right + wrong:
            ev = p["evidence"][p["decided_by"]] if p["decided_by"] is not None else None
            examples.append({**{k: c.get(k) for k in ("claim", "gold", "how", "original")}, "verdict": p["verdict"],
                             "evidence": ev})
    OUT.write_text(json.dumps({
        "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "claims": counts, "top_k": TOP_K, "min_similarity": MIN_SIM, "p_min": P_MIN, "contra_card_similarity": CONTRA_CARD_SIM, "contra_sentence_similarity": CONTRA_SIM, "contra_overlap": CONTRA_OVERLAP,
        "retrieval_recall_at_k": round(recall, 3), "shipped": SHIPPED, "models": results, "examples": examples,
        "dev_claims": len(split["dev"]), "real_claims": {g: sum(c["gold"] == g for c in real) for g in counts} if real else None,
    }, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"[done] wrote {OUT}")


if __name__ == "__main__":
    main()
