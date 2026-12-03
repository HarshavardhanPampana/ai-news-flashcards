"""Research radar: which AI research topics are rising or cooling, measured on months of arXiv papers.

Method (BERTopic-style):
  1. embed every paper (title + abstract) with an encoder        trends/embed.py
  2. UMAP to 5 dimensions, then HDBSCAN finds dense topic clusters (no fixed number of topics; outliers allowed)
  3. outliers join the nearest topic only if they are as close to it as its own typical member
  4. c-TF-IDF picks each topic's keywords; an LLM names and summarises it from keywords + typical papers
  5. each topic's share of every week's papers; a Cochran-Armitage trend test over all weeks, with Benjamini-Hochberg
     false-discovery-rate control across topics, says which shares really move; the first-8 vs last-8-week ratio says by how much

    python -m trends.radar --compare            # which encoder groups papers best (MiniLM vs SPECTER2 vs OpenAI)
    python -m trends.radar --build specter2     # cluster, name topics, write docs/radar.json + data/trends/topics.json
    python -m trends.radar --update             # weekly: assign new papers to the existing topics, refresh trends
"""
from __future__ import annotations

import argparse
import json
import math
import re
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from trends import arxiv
from trends import embed as embed_mod
from trends.embed import MODELS, embed, env

ROOT = Path(__file__).resolve().parent.parent
TOPICS = ROOT / "data" / "trends" / "topics.json"
OUT = ROOT / "docs" / "radar.json"
EVAL = ROOT / "data" / "trends" / "compare.json"
CARDS = ROOT / "docs" / "cards.json"

WINDOW = 8                   # weeks in each of the "early" and "recent" windows
MIN_CLUSTER = 45             # HDBSCAN: smallest group of papers that counts as a topic
MIN_SAMPLES = 5
SELECTION = "leaf"           # finer topics than "eom", which merged ~19% of papers into one 'LLM agents' blob
SEED = 42
RISE = 1.25                  # a topic is "rising" if its recent share is >= 1.25x its early share (and the trend is significant)
ALPHA = 0.05                 # false discovery rate across topics


# ---------------------------------------------------------------- weeks
def week_of(p: dict) -> str:
    d = date.fromisoformat(p.get("fetched_for") or p["date"])
    return (d - timedelta(days=d.weekday())).isoformat()         # Monday of that week


def full_weeks(papers: list[dict], per_day: int = arxiv.PER_DAY) -> list[str]:
    """Weeks with (nearly) all 7 days fetched; a half-fetched week would skew every share."""
    fetched: dict[str, set] = {}
    for p in papers:
        fetched.setdefault(week_of(p), set()).add(p.get("fetched_for") or p["date"])
    return sorted(w for w, ds in fetched.items() if len(ds) >= 6)


# ---------------------------------------------------------------- clustering
def reduce(vecs: np.ndarray, dims: int = 5):
    import umap
    return umap.UMAP(n_components=dims, n_neighbors=15, min_dist=0.0, metric="cosine", random_state=SEED).fit(vecs)


def cluster(vecs: np.ndarray, min_size: int = MIN_CLUSTER) -> tuple[np.ndarray, object]:
    from sklearn.cluster import HDBSCAN
    red = reduce(vecs)
    labels = HDBSCAN(min_cluster_size=min_size, min_samples=MIN_SAMPLES, cluster_selection_method=SELECTION).fit_predict(red.embedding_)
    return labels, red


def centroids(vecs: np.ndarray, labels: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Unit centroid per topic, and each topic's join threshold: the 10th percentile of its members' similarity."""
    ks = sorted(set(labels) - {-1})
    C, thr = [], []
    for k in ks:
        m = vecs[labels == k]
        c = m.mean(0)
        c /= np.linalg.norm(c)
        C.append(c)
        thr.append(float(np.percentile(m @ c, 10)))
    return np.array(C, dtype=np.float32), np.array(thr, dtype=np.float32)


def assign(vecs: np.ndarray, C: np.ndarray, thr: np.ndarray) -> np.ndarray:
    """Nearest topic if the paper is at least as close as that topic's typical member, else -1 (no topic)."""
    sims = vecs @ C.T
    best = sims.argmax(1)
    ok = sims[np.arange(len(vecs)), best] >= thr[best]
    return np.where(ok, best, -1)


# ---------------------------------------------------------------- keywords (c-TF-IDF)
STOP_EXTRA = {"paper", "propose", "proposed", "method", "methods", "approach", "approaches", "results", "show", "model",
              "models", "based", "using", "use", "new", "novel", "task", "tasks", "performance", "existing", "work",
              "study", "framework", "achieves", "demonstrate", "experiments", "large", "language", "learning", "data",
              "state", "art", "significantly", "improves", "outperforms", "introduce", "address", "key", "including"}


def keywords(papers: list[dict], labels: np.ndarray, n: int = 8) -> dict[int, list[str]]:
    from sklearn.feature_extraction.text import ENGLISH_STOP_WORDS, CountVectorizer
    ks = sorted(set(labels) - {-1})
    docs = [" ".join(papers[i]["title"] + " " + papers[i]["abstract"] for i in np.where(labels == k)[0]) for k in ks]
    # one document per topic, so min_df would drop exactly the words unique to a topic; filter on total count instead
    cv = CountVectorizer(ngram_range=(1, 2), stop_words=list(ENGLISH_STOP_WORDS | STOP_EXTRA),
                         token_pattern=r"(?u)\b[a-zA-Z][a-zA-Z0-9\-]+\b")
    tf = cv.fit_transform(docs).toarray().astype(float)
    common = tf.sum(0) >= 5
    tf = tf[:, common]
    tf = tf / np.maximum(tf.sum(1, keepdims=True), 1)
    idf = np.log(1 + tf.shape[0] / (tf > 0).sum(0))           # c-TF-IDF: frequent in this topic, rare in others
    score = tf * idf
    vocab = np.array(cv.get_feature_names_out())[common]
    out = {}
    for row, k in zip(score, ks):
        words = []
        for w in vocab[row.argsort()[::-1]]:
            if any(w in x or x in w for x in words):           # skip "agent" when "agents" is already there
                continue
            words.append(w)
            if len(words) == n:
                break
        out[k] = words
    return out


# ---------------------------------------------------------------- trend statistics
def trend_test(x: list[int], n: list[int]) -> tuple[float, float]:
    """Cochran-Armitage test for a steady rise or fall in a share across ordered weeks: z and two-sided p.
    Uses every week (not just the first and last few), so it can see gradual trends the endpoints miss."""
    N, X = sum(n), sum(x)
    if not N or X in (0, N):
        return 0.0, 1.0
    p = X / N
    t = range(len(n))
    T = sum(ti * (xi - ni * p) for ti, xi, ni in zip(t, x, n))
    var = p * (1 - p) * (sum(ni * ti * ti for ti, ni in zip(t, n)) - sum(ni * ti for ti, ni in zip(t, n)) ** 2 / N)
    z = T / math.sqrt(var) if var > 0 else 0.0
    return z, math.erfc(abs(z) / math.sqrt(2))


def fdr(ps: list[float], q: float = ALPHA) -> list[bool]:
    """Benjamini-Hochberg: which tests stay significant when we accept a q share of false discoveries among them."""
    order = sorted(range(len(ps)), key=lambda i: ps[i])
    cut = 0
    for rank, i in enumerate(order, 1):
        if ps[i] <= rank / len(ps) * q:
            cut = rank
    keep = set(order[:cut])
    return [i in keep for i in range(len(ps))]


def trends(weeks: list[str], wk: list[str], labels: np.ndarray, ks: list[int], window: int = WINDOW) -> dict[int, dict]:
    """Weekly counts and shares per topic; a trend test over all weeks (FDR-controlled across topics) decides
    significance, and the early-vs-recent ratio decides whether the change is big enough to call."""
    window = min(window, len(weeks) // 2)
    totals = Counter(wk)
    n = [totals[w] for w in weeks]
    early, recent = set(weeks[:window]), set(weeks[-window:])
    n1 = sum(totals[w] for w in early)
    n2 = sum(totals[w] for w in recent)
    out = {}
    for k in ks:
        c = Counter(w for w, l in zip(wk, labels) if l == k)
        counts = [c[w] for w in weeks]
        x1 = sum(c[w] for w in early)
        x2 = sum(c[w] for w in recent)
        z, p = trend_test(counts, n)
        ratio = (x2 + 0.5) / n2 / ((x1 + 0.5) / n1)
        out[k] = {"counts": counts, "share": [round(c[w] / totals[w], 4) if totals[w] else 0 for w in weeks],
                  "early": round(x1 / n1, 4), "recent": round(x2 / n2, 4), "ratio": round(ratio, 3), "z": round(z, 2),
                  "p": float(f"{p:.2g}"), "status": "steady", "papers": int(sum(counts))}
    sig = fdr([out[k]["p"] for k in ks])
    for k, s in zip(ks, sig):
        r = out[k]
        if s and r["z"] > 0 and r["ratio"] >= RISE:
            r["status"] = "rising"
        elif s and r["z"] < 0 and r["ratio"] <= 1 / RISE:
            r["status"] = "cooling"
        elif r["p"] < ALPHA and r["z"] > 0 and r["ratio"] >= RISE:
            r["status"] = "possible_rise"          # significant on its own, but not once all topics are corrected for
        elif r["p"] < ALPHA and r["z"] < 0 and r["ratio"] <= 1 / RISE:
            r["status"] = "possible_decline"
    return out


# ---------------------------------------------------------------- LLM
def chat(messages: list[dict], want_json: bool = True) -> tuple[dict | str, str]:
    """OpenAI if a key is set (TRENDS_LLM picks the model), else Groq's gpt-oss-120b. Returns (reply, model)."""
    from openai import OpenAI
    tries = []
    if env("OPENAI_API_KEY"):
        tries.append((OpenAI(api_key=env("OPENAI_API_KEY")), env("TRENDS_LLM") or "gpt-5.4-mini"))   # ~$0.75 / $4.50 per 1M tokens
    if env("GROQ_API_KEY"):
        tries.append((OpenAI(api_key=env("GROQ_API_KEY"), base_url="https://api.groq.com/openai/v1"), "openai/gpt-oss-120b"))
    if not tries:
        raise RuntimeError("set OPENAI_API_KEY or GROQ_API_KEY")
    last = None
    for client, model in tries:
        for attempt in range(3):
            try:
                kw = {"response_format": {"type": "json_object"}} if want_json else {}
                if model.startswith("gpt-5"):
                    kw["reasoning_effort"] = "low"        # naming a cluster needs little thinking; keeps the cost down
                r = client.chat.completions.create(model=model, messages=messages, **kw)
                txt = r.choices[0].message.content or ""
                chat.usage[model] = chat.usage.get(model, 0) + (r.usage.total_tokens if r.usage else 0)
                return (json.loads(txt) if want_json else txt.strip()), model
            except Exception as e:
                last = e
                print(f"  {model}: {e!r}")
                time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"all LLMs failed: {last!r}")


chat.usage = {}

NAME_PROMPT = """You name research topics for a site that tracks where AI research is heading.
Below are the keywords and the most typical papers of ONE cluster of recent arXiv papers.
Reply with JSON: {"name": "...", "summary": "..."}
- name: 2 to 5 words, specific (e.g. "LLM agents for software engineering", not "Machine learning"). No quotes or trailing period.
- summary: 2 sentences in plain English for a student: what these papers work on and what they typically try to improve.
Do not invent facts that the titles and abstracts don't support."""


def name_topic(words: list[str], examples: list[dict]) -> tuple[dict, str]:
    ex = "\n".join(f"- {p['title']}: {p['abstract'][:300]}" for p in examples)
    msg = [{"role": "system", "content": NAME_PROMPT},
           {"role": "user", "content": f"Keywords: {', '.join(words)}\n\nTypical papers:\n{ex}"}]
    return chat(msg)


SUMMARY_PROMPT = """You write the 3-sentence "what's moving" note at the top of a research radar page.
You get topics whose share of new AI papers moved between the first and last {w} weeks of the data. Status "rising" or
"cooling" passed a trend test corrected for testing many topics (strong evidence); "possible_rise" or "possible_decline"
passed only uncorrected (weaker evidence) and must be described as tentative ("may be", "early signs").
Write 3 plain sentences: the clearest rise(s), the clearest decline(s), and one careful takeaway. Quote the numbers you are
given (shares as percentages, changes as "x times"). Do not claim causes the data cannot show. Reply with JSON: {{"note": "..."}}"""


def write_note(rows: list[dict]) -> tuple[str, str]:
    lines = [f"{r['name']}: {r['early'] * 100:.1f}% -> {r['recent'] * 100:.1f}% of papers ({r['ratio']:.2f}x, {r['status']})" for r in rows]
    msg = [{"role": "system", "content": SUMMARY_PROMPT.format(w=WINDOW)}, {"role": "user", "content": "\n".join(lines)}]
    out, model = chat(msg)
    return out.get("note", ""), model


# ---------------------------------------------------------------- comparison of encoders
def compare(models: list[str], sample: int = 0) -> dict:
    """Which encoder groups papers best? Scored against arXiv's own primary categories (a signal no model saw)."""
    from sklearn.metrics import adjusted_rand_score, normalized_mutual_info_score
    papers = [p for p in arxiv.load() if p["primary"]]
    if sample:
        rng = np.random.default_rng(SEED)
        papers = [papers[i] for i in sorted(rng.choice(len(papers), sample, replace=False))]
    cats = np.array([p["primary"] for p in papers])
    common = {c for c, n in Counter(cats).items() if n >= 30}             # tiny categories make the score noisy
    keep = np.array([c in common for c in cats])
    freq = np.array(list(Counter(cats[keep]).values())) / keep.sum()
    res = {"papers": len(papers), "scored": int(keep.sum()), "categories": len(common),
           "chance_knn": round(float((freq ** 2).sum()), 4), "models": {}}
    per_paper: dict[str, np.ndarray] = {}
    prev = json.loads(EVAL.read_text()).get("models", {}) if EVAL.exists() else {}
    for m in models:
        try:
            t0 = time.time()
            V = embed(m, papers)
            secs = time.time() - t0
        except Exception as e:
            print(f"{m}: skipped ({e})")
            continue
        S = V[keep] @ V[keep].T
        np.fill_diagonal(S, -1)
        nn = np.argsort(-S, axis=1)[:, :10]
        ck = cats[keep]
        per = (ck[nn] == ck[:, None]).mean(1)                       # each paper's share of same-category neighbours
        knn = float(per.mean())
        rng = np.random.default_rng(SEED)
        boot = [per[rng.integers(0, len(per), len(per))].mean() for _ in range(1000)]
        per_paper[m] = per
        labels, _ = cluster(V)
        C, thr = centroids(V, labels)
        full = labels.copy()
        full[labels == -1] = assign(V[labels == -1], C, thr)
        lab = full[keep]
        has = lab != -1
        res["models"][m] = {
            "dims": int(V.shape[1]), "knn_same_category": round(knn, 4),
            "knn_ci95": [round(float(np.percentile(boot, 2.5)), 4), round(float(np.percentile(boot, 97.5)), 4)],
            "topics": int(len(C)), "unassigned": round(float((full == -1).mean()), 4),
            "nmi": round(float(normalized_mutual_info_score(ck[has], lab[has])), 4),
            "ari": round(float(adjusted_rand_score(ck[has], lab[has])), 4),
            "embed_seconds": round(secs, 1) if secs > 5 else prev.get(m, {}).get("embed_seconds"),   # cached run: keep the real time
            "cost_usd": (embed_mod.LAST_COST or prev.get(m, {}).get("cost_usd", 0)) if m == "openai" else 0,
        }
        print(m, res["models"][m])
    # paired bootstrap: is the best encoder's lead over each other encoder real, or noise? (same papers, same resamples)
    if per_paper:
        best = max(per_paper, key=lambda m: per_paper[m].mean())
        rng = np.random.default_rng(SEED)
        idx = [rng.integers(0, len(per_paper[best]), len(per_paper[best])) for _ in range(1000)]
        res["best_knn"] = best
        res["paired"] = {}
        for m, per in per_paper.items():
            if m == best:
                continue
            d = per_paper[best] - per
            ds = [d[i].mean() for i in idx]
            res["paired"][m] = {"diff": round(float(d.mean()), 4), "ci95": [round(float(np.percentile(ds, 2.5)), 4),
                                                                          round(float(np.percentile(ds, 97.5)), 4)]}
        print("paired vs", best, res["paired"])
    EVAL.parent.mkdir(parents=True, exist_ok=True)
    EVAL.write_text(json.dumps(res, indent=1))
    return res


# ---------------------------------------------------------------- build / update
def card_links() -> dict[str, str]:
    """arXiv id -> card id, for papers that are also flashcards in the deck."""
    try:
        cards = json.loads(CARDS.read_text())
    except (OSError, ValueError):
        return {}
    cards = cards.get("cards", cards) if isinstance(cards, dict) else cards
    out = {}
    for c in cards:
        m = re.search(r"(\d{4}\.\d{4,5})", " ".join(str(c.get(k, "")) for k in ("url", "source_url", "link", "id")))
        if m:
            out[m.group(1)] = c.get("id")
    return out


def paper_row(p: dict, links: dict) -> dict:
    r = {"id": p["id"], "title": p["title"], "date": p["date"], "authors": p.get("authors", [])}
    if p["id"] in links:
        r["card"] = links[p["id"]]
    return r


def publish(papers: list[dict], labels: np.ndarray, topics: list[dict], model: str, llm: str, note: str) -> dict:
    """Write docs/radar.json from per-paper topic labels and the stored topic names."""
    weeks = full_weeks(papers)
    inwin = [i for i, p in enumerate(papers) if week_of(p) in set(weeks)]
    wk = [week_of(papers[i]) for i in inwin]
    lab = labels[inwin]
    ks = [t["k"] for t in topics]
    tr = trends(weeks, wk, lab, ks)
    links = card_links()
    rows = []
    for t in topics:
        idx = [inwin[j] for j in range(len(inwin)) if lab[j] == t["k"]]
        recent = sorted(idx, key=lambda i: papers[i]["date"], reverse=True)[:6]
        rows.append({**{k: t[k] for k in ("k", "name", "summary", "keywords")}, **tr[t["k"]],
                     "typical": [paper_row(papers[i], links) for i in t["typical"]],
                     "latest": [paper_row(papers[i], links) for i in recent]})
    rows.sort(key=lambda r: -r["ratio"])
    totals = Counter(wk)
    out = {
        "updated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "weeks": weeks, "week_totals": [totals[w] for w in weeks], "window": min(WINDOW, len(weeks) // 2),
        "papers": len(inwin), "assigned": round(float((lab != -1).mean()), 4),
        "categories": list(arxiv.CATS), "per_day": arxiv.PER_DAY,
        "embedding": model, "llm": llm, "note": note, "topics": rows,
        "method": {"min_cluster": MIN_CLUSTER, "min_samples": MIN_SAMPLES, "selection": SELECTION, "rise": RISE, "fdr": ALPHA, "test": "Cochran-Armitage trend test, Benjamini-Hochberg FDR"},
    }
    if EVAL.exists():
        out["compare"] = json.loads(EVAL.read_text())
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
    return out


def build(model: str) -> dict:
    papers = arxiv.load()
    V = embed(model, papers)
    labels, _ = cluster(V)
    C, thr = centroids(V, labels)
    full = labels.copy()
    full[labels == -1] = assign(V[labels == -1], C, thr)
    ks = sorted(set(labels) - {-1})
    remap = {k: i for i, k in enumerate(ks)}
    full = np.array([remap.get(l, -1) for l in full])
    words = keywords(papers, full)
    topics, llm = [], ""
    for i in range(len(ks)):
        idx = np.where(full == i)[0]
        sims = V[idx] @ C[i]
        typical = idx[np.argsort(-sims)[:8]].tolist()
        meta, llm = name_topic(words[i], [papers[j] for j in typical])
        topics.append({"k": i, "name": meta.get("name", ", ".join(words[i][:3])).strip().rstrip("."),
                       "summary": meta.get("summary", ""), "keywords": words[i], "typical": typical[:5]})
        print(f"  topic {i:2d} ({len(idx):4d} papers): {topics[-1]['name']}")
    for p, l in zip(papers, full):
        p["topic"] = int(l)
    arxiv.save(papers)
    TOPICS.parent.mkdir(parents=True, exist_ok=True)
    store = {"model": model, "built": datetime.now(timezone.utc).isoformat(timespec="seconds"),
             "topics": [{**{k: t[k] for k in ("k", "name", "summary", "keywords")},
                         "typical_ids": [papers[j]["id"] for j in t["typical"]],
                         "threshold": round(float(thr[t["k"]]), 4),
                         "centroid": [round(float(x), 5) for x in C[t["k"]]]} for t in topics]}
    TOPICS.write_text(json.dumps(store, separators=(",", ":")))
    rows = sorted(trends(full_weeks(papers), [week_of(p) for p in papers], full, list(range(len(ks)))).items(), key=lambda kv: -kv[1]["ratio"])
    moved = [{"name": topics[k]["name"], **v} for k, v in rows if v["status"] != "steady"]
    note, _ = write_note(moved[:5] + moved[-5:] if len(moved) > 10 else moved) if moved else ("", llm)
    out = publish(papers, full, topics, model, llm, note)
    print(f"LLM tokens: {chat.usage}")
    return out


def update() -> dict:
    """Weekly: fetch the last days of papers, put each in its nearest existing topic, refresh the trends."""
    store = json.loads(TOPICS.read_text())
    papers = arxiv.load()
    new = [p for p in papers if "topic" not in p]
    if new:
        C = np.array([t["centroid"] for t in store["topics"]], dtype=np.float32)
        thr = np.array([t["threshold"] for t in store["topics"]], dtype=np.float32)
        for p, l in zip(new, assign(embed(store["model"], new), C, thr)):
            p["topic"] = int(l)
        arxiv.save(papers)
    weeks = full_weeks(papers)
    keep = set(weeks[-26:])
    papers_win = [p for p in papers if week_of(p) in keep]
    labels = np.array([p.get("topic", -1) for p in papers_win])
    by_id = {p["id"]: i for i, p in enumerate(papers_win)}
    topics = []
    for t in store["topics"]:
        typ = [by_id[i] for i in t["typical_ids"] if i in by_id][:5]
        topics.append({**{k: t[k] for k in ("k", "name", "summary", "keywords")}, "typical": typ})
    tr = trends(full_weeks(papers_win), [week_of(p) for p in papers_win], labels, [t["k"] for t in topics])
    moved = sorted(({"name": t["name"], **tr[t["k"]]} for t in topics if tr[t["k"]]["status"] != "steady"), key=lambda r: -r["ratio"])
    note, llm = ("", "")
    if moved:
        try:
            note, llm = write_note(moved[:5] + moved[-5:] if len(moved) > 10 else moved)
        except RuntimeError as e:
            print(f"note skipped: {e}")
    if not note and OUT.exists():
        note = json.loads(OUT.read_text()).get("note", "")
    return publish(papers_win, labels, topics, store["model"], llm or json.loads(OUT.read_text()).get("llm", ""), note)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--compare", nargs="*", metavar="MODEL")
    ap.add_argument("--sample", type=int, default=0)
    ap.add_argument("--build", metavar="MODEL", choices=MODELS)
    ap.add_argument("--update", action="store_true")
    a = ap.parse_args()
    if a.compare is not None:
        compare(a.compare or list(MODELS), a.sample)
    if a.build:
        build(a.build)
    if a.update:
        update()


if __name__ == "__main__":
    main()
