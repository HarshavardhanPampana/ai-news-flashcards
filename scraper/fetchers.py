import functools
import hashlib
import re
import warnings
from datetime import datetime, timedelta, timezone

import feedparser
import requests
from urllib import robotparser
from urllib.parse import urljoin, urlparse
from bs4 import BeautifulSoup, MarkupResemblesLocatorWarning

from .config import USER_AGENT

warnings.filterwarnings("ignore", category=MarkupResemblesLocatorWarning)
HEADERS = {"User-Agent": USER_AGENT}


def make_item(title, url, source, published, text, category, extra=None):
    return {
        "id": hashlib.sha1(url.encode()).hexdigest()[:16],
        "title": " ".join((title or "").split()),
        "url": url,
        "source": source,
        "published": published or "",
        "text": " ".join(BeautifulSoup(text or "", "html.parser").get_text(" ").split())[:4000],
        "category": category,
        "extra": extra or {},
    }


def _parse_feed(url, timeout=20):
    # Fetch with requests (timeout + UA), then let feedparser parse the bytes.
    r = requests.get(url, headers=HEADERS, timeout=timeout)
    r.raise_for_status()
    return feedparser.parse(r.content)


# for general tech feeds (src["ai_only"]): keep only stories that are about AI
AI_TERMS = re.compile(r"\b(ai|a\.i\.|artificial intelligence|machine learning|llms?|chatbots?|generative|openai|"
                      r"anthropic|deepmind|gemini|chatgpt|claude|copilot|nvidia|neural|algorithm|ai act)\b", re.I)


def is_about_ai(title, text=""):
    """AI in the title, or at least two different AI terms in the summary (one passing mention isn't enough)."""
    if AI_TERMS.search(title):
        return True
    return len({m.lower() for m in AI_TERMS.findall(text)}) >= 2


def fetch_rss(src):
    feed = _parse_feed(src["url"])
    items = [make_item(e.get("title"), e.get("link"), src["name"],
                       e.get("published", e.get("updated")), e.get("summary"), src["category"])
             for e in feed.entries[:30] if e.get("link")]
    if src.get("ai_only"):
        items = [it for it in items if is_about_ai(it["title"], it["text"][:600])]
    return items


# re-uploads of someone else's model (quantised, merged, "uncensored"...) are not news
DERIVATIVE = re.compile(r"gguf|gptq|awq|exl2|mlx|bnb|fp8|int4|int8|4bit|8bit|quant|abliterat|uncensor|merge|lora|"
                        r"distill-|-q\d", re.I)


def model_card_text(model_id, limit=3000):
    """First part of a model's README, without the YAML header or markdown clutter."""
    try:
        r = requests.get(f"https://huggingface.co/{model_id}/raw/main/README.md", headers=HEADERS, timeout=15)
        if r.status_code != 200:
            return ""
        t = re.sub(r"^---.*?---", "", r.text, flags=re.S)               # YAML front matter
        t = re.sub(r"<[^>]+>|!\[[^\]]*\]\([^)]*\)|```.*?```", " ", t, flags=re.S)   # html, images, code
        t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)                 # links -> their text
        return " ".join(t.replace("#", " ").split())[:limit]
    except requests.RequestException:
        return ""


def fetch_hf_models(n=8, max_age_days=21):
    """Open-weight models trending on Hugging Face, released in the last few weeks (original uploads only)."""
    r = requests.get("https://huggingface.co/api/models", params={"sort": "trendingScore", "direction": -1, "limit": 60},
                     headers=HEADERS, timeout=20)
    r.raise_for_status()
    cutoff = datetime.now(timezone.utc) - timedelta(days=max_age_days)
    out, seen_names = [], set()
    for m in r.json():
        mid = m.get("id", "")
        try:
            created = datetime.fromisoformat(m.get("createdAt", "").replace("Z", "+00:00"))
        except ValueError:
            continue
        name = mid.split("/")[-1].lower()
        if created < cutoff or DERIVATIVE.search(mid) or name in seen_names:
            continue
        seen_names.add(name)
        org = mid.split("/")[0]
        task = (m.get("pipeline_tag") or "").replace("-", " ")
        title = f"{org} releases {mid.split('/')[-1]}, an open {task + ' ' if task else ''}model trending on Hugging Face"
        text = model_card_text(mid) or title
        out.append(make_item(title, f"https://huggingface.co/{mid}", "HF Trending Models", m.get("createdAt"),
                             text, "open_source", {"likes": m.get("likes", 0), "trending": m.get("trendingScore", 0)}))
        if len(out) >= n:
            break
    return out


def fetch_arxiv(categories, n=60):
    q = "+OR+".join(f"cat:{c}" for c in categories)
    url = ("https://export.arxiv.org/api/query?search_query=" + q +
           f"&sortBy=submittedDate&sortOrder=descending&max_results={n}")
    feed = _parse_feed(url, timeout=60)   # arXiv API is often slow
    return [make_item(e.title, e.link, "arXiv", e.get("published"), e.get("summary"), "paper")
            for e in feed.entries]


def fetch_hf_daily():
    r = requests.get("https://huggingface.co/api/daily_papers", headers=HEADERS, timeout=20)
    r.raise_for_status()
    out = []
    for d in r.json():
        paper = d.get("paper", {})
        if not paper.get("id"):
            continue
        url = f"https://huggingface.co/papers/{paper['id']}"
        out.append(make_item(paper.get("title"), url, "HF Daily Papers", d.get("publishedAt"),
                             paper.get("summary"), "paper", {"upvotes": paper.get("upvotes", 0)}))
    return out


def fetch_hn(keywords, min_points=80):
    r = requests.get("https://hn.algolia.com/api/v1/search",
                     params={"tags": "front_page", "hitsPerPage": 50}, headers=HEADERS, timeout=20)
    r.raise_for_status()
    out = []
    for h in r.json()["hits"]:
        title = (h.get("title") or "").lower()
        if (h.get("points") or 0) >= min_points and any(k in title for k in keywords):
            url = h.get("url") or f"https://news.ycombinator.com/item?id={h['objectID']}"
            out.append(make_item(h["title"], url, "Hacker News", h.get("created_at"), "",
                                 "community", {"points": h.get("points", 0)}))
    return out


@functools.lru_cache(maxsize=256)
def _robots(base):
    """robots.txt is read once per site per run (not once per page)."""
    rp = robotparser.RobotFileParser(base + "/robots.txt")
    try:
        rp.read()
        return rp
    except Exception:
        return None


def allowed_by_robots(url):
    base = f"{urlparse(url).scheme}://{urlparse(url).netloc}"
    rp = _robots(base)
    return bool(rp) and rp.can_fetch(USER_AGENT, url)


def fetch_html_list(name, page_url, link_selector, category="company"):
    """Fallback for sites with no feed. Inspect the page in DevTools to find link_selector."""
    if not allowed_by_robots(page_url):
        print(f"[skip] robots.txt disallows {page_url}")
        return []
    html = requests.get(page_url, headers=HEADERS, timeout=20).text
    soup = BeautifulSoup(html, "html.parser")
    out = []
    for a in soup.select(link_selector)[:20]:
        url = urljoin(page_url, a.get("href", ""))
        out.append(make_item(a.get_text(" ", strip=True), url, name, "", "", category))
    return out


def fetch_article_text(url, limit=6000, max_bytes=2_000_000):
    """Download a story's page and extract the main article text (trafilatura).

    Respects robots.txt, stops reading after max_bytes, and returns "" on any problem
    (paywall, blocked, not HTML), so the caller can fall back to the feed snippet."""
    m = re.match(r"https?://huggingface\.co/papers/(\d{4}\.\d{4,5})", url)
    if m:                                  # HF paper pages are mostly script-rendered; read the arXiv page instead
        url = f"https://arxiv.org/abs/{m.group(1)}"
    if not allowed_by_robots(url):
        return ""
    import trafilatura
    with requests.get(url, headers=HEADERS, timeout=15, stream=True) as r:
        if r.status_code != 200 or "html" not in r.headers.get("content-type", ""):
            return ""
        chunks, size = [], 0
        for chunk in r.iter_content(64 * 1024):
            chunks.append(chunk); size += len(chunk)
            if size >= max_bytes:
                break
        html = b"".join(chunks).decode(r.encoding or "utf-8", errors="replace")
    text = trafilatura.extract(html, include_comments=False, include_tables=False, favor_precision=True) or ""
    return " ".join(text.split())[:limit]


def fetch_page_text(url, limit=3000):
    """For items with no body text (e.g. Hacker News): grab the page's <p> text."""
    if not allowed_by_robots(url):
        return ""
    r = requests.get(url, headers=HEADERS, timeout=15)
    if "html" not in r.headers.get("content-type", ""):
        return ""
    soup = BeautifulSoup(r.text, "html.parser")
    text = " ".join(p.get_text(" ", strip=True) for p in soup.find_all("p"))
    return " ".join(text.split())[:limit]
