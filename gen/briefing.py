"""Audio briefing: a text-to-speech model (Kokoro-82M) reads the latest edition's top 5 stories.

Made once per update by the pipeline instead of in every visitor's browser: in the browser the same model
runs on one CPU thread at about 0.6x real time (measured), so it can't keep up with playback; here onnxruntime
makes speech about 5x faster than real time. The site plays one small file and can start, pause and skip instantly.

  cards.json -> top 5 of the latest day (by importance) -> script (intro, source + headline + TL;DR, sign-off)
  -> [Kokoro-82M] one clip per sentence -> joined with short pauses -> AAC .m4a
  -> docs/briefing.m4a + docs/briefing.json (cards, and when each sentence starts, for the player)

run: python -m gen.briefing          (needs: pip install -r requirements-brief.txt; downloads ~350 MB of model once)
"""
import hashlib
import json
import os
import re
import time
import urllib.request
from datetime import datetime
from pathlib import Path

CARDS = Path("docs/cards.json")
OUT_JSON = Path("docs/briefing.json")
OUT_AUDIO = Path("docs/briefing.m4a")
CACHE = Path(os.environ.get("KOKORO_CACHE", ".cache/kokoro"))
RELEASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
MODEL = os.environ.get("BRIEF_MODEL", "kokoro-v1.0.onnx")      # full precision; kokoro-v1.0.int8.onnx is 3.5x smaller
VOICES = "voices-v1.0.bin"
VOICE = os.environ.get("BRIEF_VOICE", "af_heart")              # the best-rated American English voice
N = 5
BITRATE = 32_000                  # mono speech: ~240 KB a minute
GAP = 0.3                         # seconds of silence between sentences...
STORY_GAP = 0.75                  # ...and before each story
NUM = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]


def _ts(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None


def pick(cards, n=N):
    """The latest day's most important stories (same rule as the site's "Catch up on today's top 10")."""
    real = [c for c in cards if not c.get("no_llm") and _ts(c.get("added"))]
    if not real:
        return [], None
    latest = max(real, key=lambda c: _ts(c["added"]))
    day = _ts(latest["added"]).date()
    today = [c for c in real if _ts(c["added"]).date() == day]
    today.sort(key=lambda c: -(c.get("importance") or 1))       # stable: newest first within a star level
    return today[:n], latest["added"]


def speakable(s):
    s = re.sub(r"\s+", " ", str(s or ""))
    s = re.sub(r"\s[–—]\s", ", ", s)
    s = s.replace("\u2011", "-").replace("\u2010", "-")              # non-breaking hyphens ("AI‑focused")
    s = re.sub(r"(\d)\s?[×x](?=\W|$)", r"\1 times", s)       # "2.6×" -> "2.6 times"
    return s.replace("“", "").replace("”", "").replace('"', "").replace("‘", "'").replace("’", "'").strip()


def sentences(s):
    return [x.strip() for x in re.findall(r".+?(?:[.!?]+(?=\s|$)|$)", speakable(s)) if x.strip()]


def script(top, latest_added):
    """-> [{"story": -1 intro | 0..n-1 | n sign-off, "text": ...}]"""
    d = _ts(latest_added)
    day = f"{d:%A}, {d:%B} {d.day}"
    n = len(top)
    segs = [{"story": -1, "text": f"AI News Flashcards, {day}. Here "
             + (f"are the top {NUM[n - 1]} stories." if n > 1 else "is the top story.")}]
    for k, c in enumerate(top):
        head = speakable(c.get("headline"))
        head = head if head[-1:] in ".!?" else head + "."
        segs.append({"story": k, "text": f"Story {NUM[k]}, from {speakable(c.get('source'))}. {head}"})
        segs += [{"story": k, "text": t} for t in sentences(c.get("tldr"))]
    segs.append({"story": n, "text": "That's the briefing. Flip the cards to study the key points."})
    return segs


def layout(segs, durations, gap=GAP, story_gap=STORY_GAP, lead=0.2):
    """Place the clips on one timeline. Mutates segs (adds start/end); returns [(silence before, clip index)]."""
    t, plan = lead, []
    for i, (s, d) in enumerate(zip(segs, durations)):
        pause = (lead if i == 0 else story_gap if s["story"] != segs[i - 1]["story"] else gap)
        if i:
            t += pause
        s["start"], s["end"] = round(t, 2), round(t + d, 2)
        plan.append((pause if i else lead, i))
        t += d
    return plan


def key_of(segs):
    return hashlib.sha1(json.dumps([MODEL, VOICE, [s["text"] for s in segs]]).encode()).hexdigest()[:12]


def _download():
    CACHE.mkdir(parents=True, exist_ok=True)
    for f in (MODEL, VOICES):
        p = CACHE / f
        if not p.exists():
            print(f"[briefing] downloading {f}…")
            tmp = p.with_suffix(".part")
            urllib.request.urlretrieve(RELEASE + f, tmp)
            tmp.rename(p)
    return CACHE / MODEL, CACHE / VOICES


def synthesize(segs):
    """-> (float32 mono samples, sample rate), and adds start/end to every segment."""
    import numpy as np
    from kokoro_onnx import Kokoro
    model, voices = _download()
    tts = Kokoro(str(model), str(voices))
    clips, sr = [], 24000
    for s in segs:
        samples, sr = tts.create(s["text"], voice=VOICE, speed=1.0, lang="en-us")
        clips.append(np.asarray(samples, dtype=np.float32))
    plan = layout(segs, [len(c) / sr for c in clips])
    parts = []
    for pause, i in plan:
        parts += [np.zeros(int(round(pause * sr)), np.float32), clips[i]]
    parts.append(np.zeros(int(0.4 * sr), np.float32))
    return np.concatenate(parts), sr


def encode_m4a(samples, sr, path, bitrate=BITRATE):
    """AAC in an .m4a (plays in every browser, Safari included). PyAV bundles ffmpeg's encoder."""
    import av
    import numpy as np
    tmp = path.with_name(path.stem + ".tmp" + path.suffix)
    with av.open(str(tmp), "w", format="mp4", options={"movflags": "faststart"}) as out:
        st = out.add_stream("aac", rate=sr, layout="mono")
        st.bit_rate = bitrate
        fs = st.codec_context.frame_size or 1024
        x = np.clip(samples, -1, 1).astype(np.float32)
        for k in range(0, len(x), fs):
            fr = av.AudioFrame.from_ndarray(x[k:k + fs].reshape(1, -1), format="fltp", layout="mono")
            fr.sample_rate, fr.pts = sr, k
            for p in st.encode(fr):
                out.mux(p)
        for p in st.encode(None):
            out.mux(p)
    tmp.replace(path)


def main():
    cards = json.loads(CARDS.read_text(encoding="utf-8"))
    top, latest_added = pick(cards)
    if not top:
        print("[briefing] no cards; nothing to read")
        return
    segs = script(top, latest_added)
    key = key_of(segs)
    old = json.loads(OUT_JSON.read_text(encoding="utf-8")) if OUT_JSON.exists() else {}
    if old.get("key") == key and OUT_AUDIO.exists():
        if old.get("latest_added") != latest_added:            # same stories, newer update: just say so
            old["latest_added"] = latest_added
            OUT_JSON.write_text(json.dumps(old, indent=1, ensure_ascii=False), encoding="utf-8")
        print("[briefing] top stories unchanged; keeping the audio")
        return
    t = time.time()
    samples, sr = synthesize(segs)
    secs = time.time() - t
    encode_m4a(samples, sr, OUT_AUDIO)
    data = OUT_AUDIO.read_bytes()
    dur = round(len(samples) / sr, 2)
    OUT_JSON.write_text(json.dumps({
        "key": key, "made": datetime.now().astimezone().isoformat(timespec="seconds"),
        "latest_added": latest_added, "model": "Kokoro-82M (" + MODEL + ")", "voice": VOICE,
        "file": f"{OUT_AUDIO.name}?v={hashlib.sha1(data).hexdigest()[:10]}", "bytes": len(data),
        "duration": dur, "generate_seconds": round(secs, 1),
        "cards": [c["id"] for c in top], "segments": segs,
    }, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"[briefing] {len(segs)} sentences, {dur:.0f}s of speech in {secs:.0f}s, {len(data) / 1e3:.0f} KB")


if __name__ == "__main__":
    main()
