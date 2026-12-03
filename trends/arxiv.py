"""Fetch a daily sample of new AI papers from the arXiv API (cs.AI, cs.CL, cs.LG).

The research radar needs months of papers, not just the 14 days the deck keeps. Each day we take the newest
PER_DAY submissions, so every week has the same number of papers and topic *shares* are comparable week to week.

    python -m trends.arxiv --days 182          # backfill ~6 months (about 10 minutes: arXiv asks for 3 s between calls)
    python -m trends.arxiv --days 9            # weekly top-up; days already in the file are skipped
"""
from __future__ import annotations

import argparse
import gzip
import json
import re
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import feedparser
import requests

API = "https://export.arxiv.org/api/query"
CATS = ("cs.AI", "cs.CL", "cs.LG")
PER_DAY = 50
PAUSE = 5.0                       # arXiv API terms ask for >= 3 s between requests; it rate-limits bursts, so stay well clear
ROOT = Path(__file__).resolve().parent.parent
WEEKS = ROOT / "data" / "trends" / "weeks"              # committed: one small file per week, no abstracts
FULL = ROOT / ".cache" / "trends" / "abstracts.jsonl.gz"  # local only: abstracts, needed just to re-find topics
SLIM = ("id", "title", "primary", "cats", "authors", "date", "fetched_for", "topic")
UA = {"User-Agent": "ai-news-flashcards research radar (https://github.com/HarshavardhanPampana/ai-news-flashcards)"}


def clean(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def parse(entry) -> dict:
    pid = entry.id.rsplit("/abs/", 1)[-1]
    pid = re.sub(r"v\d+$", "", pid)
    return {
        "id": pid,
        "title": clean(entry.title),
        "abstract": clean(entry.summary),
        "primary": entry.get("arxiv_primary_category", {}).get("term", ""),
        "cats": [t["term"] for t in entry.get("tags", [])],
        "authors": [a.get("name", "") for a in entry.get("authors", [])][:3],
        "date": entry.published[:10],
    }


def fetch_day(day: date, n: int = PER_DAY, tries: int = 4) -> list[dict]:
    d = day.strftime("%Y%m%d")
    q = "(" + " OR ".join(f"cat:{c}" for c in CATS) + f") AND submittedDate:[{d}0000 TO {d}2359]"
    params = {"search_query": q, "start": 0, "max_results": n, "sortBy": "submittedDate", "sortOrder": "descending"}
    for i in range(tries):
        try:
            r = requests.get(API, params=params, headers=UA, timeout=60)
            r.raise_for_status()
            feed = feedparser.parse(r.text)
            return [parse(e) for e in feed.entries if getattr(e, "summary", "")]
        except Exception as e:  # arXiv is occasionally slow, or returns 503 / 429 when busy: back off hard
            print(f"  {d}: {type(e).__name__} {getattr(getattr(e, 'response', None), 'status_code', '')}, retry {i + 1}")
            time.sleep(30 * (i + 1))
    return []


def _monday(p: dict) -> str:
    d = date.fromisoformat(p.get("fetched_for") or p["date"])
    return (d - timedelta(days=d.weekday())).isoformat()


def load() -> list[dict]:
    """Every paper from the weekly files, with its abstract attached when the local cache has it."""
    papers = []
    for f in sorted(WEEKS.glob("*.jsonl")):
        papers += [json.loads(line) for line in f.read_text(encoding="utf-8").splitlines() if line.strip()]
    if FULL.exists():
        with gzip.open(FULL, "rt", encoding="utf-8") as f:
            abstracts = dict(json.loads(line) for line in f if line.strip())
        for p in papers:
            p.setdefault("abstract", abstracts.get(p["id"], ""))
    return papers


def save(papers: list[dict]) -> None:
    """One file per week (only changed weeks show up in git) plus the local abstract cache."""
    papers = sorted({p["id"]: p for p in papers}.values(), key=lambda p: (p.get("fetched_for") or p["date"], p["id"]))
    WEEKS.mkdir(parents=True, exist_ok=True)
    by_week: dict[str, list[str]] = {}
    for p in papers:
        by_week.setdefault(_monday(p), []).append(json.dumps({k: p[k] for k in SLIM if k in p}, ensure_ascii=False))
    for w, lines in by_week.items():
        f = WEEKS / f"{w}.jsonl"
        text = "\n".join(lines) + "\n"
        if not f.exists() or f.read_text(encoding="utf-8") != text:
            f.write_text(text, encoding="utf-8")
    old = {}
    if FULL.exists():
        with gzip.open(FULL, "rt", encoding="utf-8") as fh:
            old = dict(json.loads(line) for line in fh if line.strip())
    old.update({p["id"]: p["abstract"] for p in papers if p.get("abstract")})
    FULL.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(FULL, "wt", encoding="utf-8") as fh:
        for k, v in old.items():
            fh.write(json.dumps([k, v], ensure_ascii=False) + "\n")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=9)
    ap.add_argument("--per-day", type=int, default=PER_DAY)
    a = ap.parse_args()
    papers = load()
    have = {p["fetched_for"] for p in papers if "fetched_for" in p}
    today = datetime.now(timezone.utc).date()
    days = [today - timedelta(days=i) for i in range(2, a.days + 2)]   # arXiv lists papers a day or two late
    todo = [d for d in sorted(days) if d.isoformat() not in have]
    print(f"{len(papers)} papers on file; fetching {len(todo)} days")
    for i, d in enumerate(todo, 1):
        got = fetch_day(d, a.per_day)
        for p in got:
            p["fetched_for"] = d.isoformat()
        papers += got
        print(f"[{i}/{len(todo)}] {d}: {len(got)} papers")
        if i % 10 == 0:
            save(papers)
        time.sleep(PAUSE)
    save(papers)
    print(f"saved {len({p['id'] for p in papers})} papers to {WEEKS}")


if __name__ == "__main__":
    main()
