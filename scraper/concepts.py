"""Concepts: the technical terms that appear across the cards, merged into one index.

Runs after the cards are written:
  cards (LLM "concepts" field, or tags for older cards) -> normalise + merge duplicates
  -> docs/concepts.json  (term, aliases, definition, the cards that mention it)

Definitions come from two places, and are kept across runs:
  - the card-writing LLM call returns 1-3 concepts per new card, each with a definition
  - concepts without one (e.g. built from older cards' tags) are defined in a few batched
    LLM calls per run, most-mentioned first, so the backlog fills in over several runs

  python -m scraper.concepts          # rebuild docs/concepts.json from docs/cards.json (no LLM)
"""
import json
import re
from datetime import datetime, timezone
from pathlib import Path

CARDS = Path("docs/cards.json")
INDEX = Path("docs/concepts.json")

# tags too broad to be worth explaining
GENERIC = {
    "ai", "artificial intelligence", "a i", "ml", "machine learning", "research", "technology", "tech",
    "news", "startup", "startups", "funding", "investment", "business", "industry", "policy", "regulation",
    "product", "products", "launch", "release", "paper", "papers", "open source", "opensource", "model",
    "models", "ai model", "ai models", "update", "announcement", "partnership", "acquisition", "hardware",
    "software", "data", "science", "innovation", "company", "companies", "enterprise", "government",
    "security", "safety", "ethics", "deep learning", "neural networks", "neural network", "automation",
    "efficiency", "performance", "benchmark", "benchmarks", "evaluation", "dataset", "datasets",
    # topics, not technical terms
    "leadership", "finance", "privacy", "healthcare", "health", "medicine", "education", "legal", "law",
    "lawsuit", "copyright", "jobs", "employment", "hiring", "economy", "market", "markets", "stock market",
    "ipo", "valuation", "revenue", "earnings", "energy", "climate", "sports", "music", "art", "media",
    "marketing", "advertising", "retail", "politics", "elections", "military", "defense", "trade",
    "tariffs", "china", "europe", "eu", "us", "india", "uk", "ceo", "executive", "executives",
}
MIN_CARDS_FROM_TAGS = 2      # a tag must appear on at least this many cards to count as a concept
DEFINE_BATCH = 20            # terms per definition call
DEFINE_CALLS_PER_RUN = 3     # keeps the free-tier LLM budget for the cards themselves

DEFINE_PROMPT = """You explain AI and machine-learning terms to a curious newcomer.
For each term below, write one or two plain sentences saying what it is and why it matters.
No marketing, no story-specific details, no invented facts. Keep each under 45 words.
Return ONLY a JSON object: {{"definitions": {{"<term exactly as given>": "<definition>"}}}}
TERMS:
{terms}
"""


def slug(term):
    """'Mixture-of-Experts' / 'mixture_of_experts' -> 'mixture of experts'."""
    s = re.sub(r"[_\-/]+", " ", str(term).lower())
    s = re.sub(r"[^a-z0-9+.# ]+", "", s)
    return re.sub(r"\s+", " ", s).strip(" .")


def initials(s):
    words = s.split()
    return "".join(w[0] for w in words) if len(words) >= 2 else ""


def _display(variants, s):
    """Pick how to show a term: its most common spelling, with separators turned into spaces.
    Spellings folded in from an alias ('LLM') don't count, so the full term is the heading."""
    own = {v: n for v, n in variants.items() if slug(v) in (s, s + "s")} or variants
    best = max(own.items(), key=lambda kv: (kv[1], kv[0] != kv[0].lower()))[0]
    best = re.sub(r"_+", " ", best).strip()
    return best[:1].upper() + best[1:] if best.islower() else best


def collect(cards):
    """-> {slug: {"variants": {spelling: n}, "cards": [ids], "llm": bool, "aliases": set, "definition": str}}"""
    found = {}
    for c in cards:
        companies = {slug(x) for x in c.get("companies", [])}
        terms = [(x.get("term", ""), x.get("aliases", []), x.get("definition", ""), True)
                 for x in c.get("concepts", []) if isinstance(x, dict)]
        terms += [(t, [], "", False) for t in c.get("tags", [])]
        for term, aliases, definition, from_llm in terms:
            s = slug(term)
            if not s or s in GENERIC or s in companies or len(s) < 2 or s.isdigit():
                continue
            e = found.setdefault(s, {"variants": {}, "cards": [], "llm": False, "aliases": set(), "definition": ""})
            e["variants"][term] = e["variants"].get(term, 0) + 1
            if c["id"] not in e["cards"]:
                e["cards"].append(c["id"])
            e["llm"] = e["llm"] or from_llm
            e["aliases"].update(a for a in (aliases or []) if isinstance(a, str) and a.strip())
            if definition and not e["definition"]:
                e["definition"] = definition
    return found


def merge(found):
    """Fold duplicates into one entry: aliases the LLM gave, acronyms ('moe' -> 'mixture of experts')
    and plurals ('llm agents' -> 'llm agent')."""
    def fold(src, dst):
        a, b = found[src], found[dst]
        for k, v in a["variants"].items():
            b["variants"][k] = b["variants"].get(k, 0) + v
        b["cards"] += [i for i in a["cards"] if i not in b["cards"]]
        b["llm"] = b["llm"] or a["llm"]
        b["aliases"] |= a["aliases"] | {max(a["variants"], key=a["variants"].get)}
        b["definition"] = b["definition"] or a["definition"]
        del found[src]

    # aliases named by the LLM
    for s in list(found):
        if s not in found:
            continue
        for alias in list(found[s]["aliases"]):
            a = slug(alias)
            if a in found and a != s:
                fold(a, s)
    # plurals (first, so 'large language models' and '... model' are one entry)
    for s in list(found):
        if s in found and s.endswith("s") and s[:-1] in found:
            fold(s, s[:-1])
    # acronyms: a one-word term equal to the initials of a longer one
    long_by_initials = {}
    for s in found:
        if initials(s):
            long_by_initials.setdefault(initials(s), []).append(s)
    for s in list(found):
        if s in found and " " not in s and len(long_by_initials.get(s, [])) == 1:
            fold(s, long_by_initials[s][0])
    return found


def build(cards, old_index=None, now=None):
    """Cards -> the concepts index (a dict ready for json.dumps)."""
    now = now or datetime.now(timezone.utc).isoformat(timespec="seconds")
    added = {c["id"]: c.get("added", "") for c in cards}
    old = {}
    for o in (old_index or {}).get("concepts", []):
        old[o["id"]] = o
        for a in o.get("aliases", []):
            old.setdefault(slug(a).replace(" ", "-"), o)
    out = []
    for s, e in merge(collect(cards)).items():
        if not e["llm"] and len(e["cards"]) < MIN_CARDS_FROM_TAGS:
            continue
        cid = s.replace(" ", "-")
        prev = old.get(cid, {})
        term = _display(e["variants"], s)
        same = {s, s + "s", s[:-1] if s.endswith("s") else s, slug(term)}   # spellings of the term itself
        aliases = sorted({a for a in e["aliases"] | set(prev.get("aliases", [])) if slug(a) not in same}, key=str.lower)
        ids = sorted(e["cards"], key=lambda i: added.get(i, ""), reverse=True)
        out.append({
            "id": cid, "term": term, "aliases": aliases,
            "definition": prev.get("definition") or e["definition"],
            "cards": ids, "count": len(ids),
            "first_seen": min(added.get(i, "") for i in ids), "last_seen": max(added.get(i, "") for i in ids),
        })
    out.sort(key=lambda o: (-o["count"], o["term"].lower()))
    return {"updated": now, "concepts": out}


def define_missing(index, ask, batch=DEFINE_BATCH, calls=DEFINE_CALLS_PER_RUN):
    """Fill in definitions for the most-mentioned undefined concepts. `ask(prompt)` returns parsed
    JSON or None. Returns how many definitions were added."""
    todo = [o for o in index["concepts"] if not o.get("definition")]
    added = 0
    for k in range(calls):
        chunk = todo[k * batch:(k + 1) * batch]
        if not chunk:
            break
        reply = ask(DEFINE_PROMPT.format(terms="\n".join(o["term"] for o in chunk))) or {}
        defs = reply.get("definitions", {}) if isinstance(reply, dict) else {}
        by_slug = {slug(t): d for t, d in defs.items() if isinstance(d, str) and d.strip()}
        for o in chunk:
            d = by_slug.get(slug(o["term"]))
            if d:
                o["definition"] = d.strip()[:400]
                added += 1
    return added


def update(cards, ask=None):
    """Rebuild docs/concepts.json from the cards, keep earlier definitions, define a few more."""
    old = json.loads(INDEX.read_text(encoding="utf-8")) if INDEX.exists() else None
    index = build(cards, old)
    added = define_missing(index, ask) if ask else 0
    INDEX.write_text(json.dumps(index, indent=1, ensure_ascii=False), encoding="utf-8")
    defined = sum(bool(o.get("definition")) for o in index["concepts"])
    print(f"[concepts] {len(index['concepts'])} concepts, {defined} defined (+{added} this run)")
    return index


if __name__ == "__main__":
    update(json.loads(CARDS.read_text(encoding="utf-8")))
