"""Audio briefing: story choice, script and timeline (no TTS model needed)."""
from gen import briefing as b


def card(i, imp, added, **kw):
    return {"id": f"c{i}", "headline": f"Headline {i}", "tldr": f"First fact {i}. Second fact {i}.",
            "source": "Src", "importance": imp, "added": added, **kw}


def test_pick_takes_latest_day_by_importance_and_skips_placeholders():
    cards = [card(1, 3, "2026-12-02T15:00:00+00:00"), card(2, 5, "2026-12-02T09:00:00+00:00"),
             card(3, 5, "2026-12-01T20:00:00+00:00"),                       # the day before: not in this edition
             card(4, 5, "2026-12-02T10:00:00+00:00", no_llm=True)]
    top, latest = b.pick(cards)
    assert [c["id"] for c in top] == ["c2", "c1"]
    assert latest == "2026-12-02T15:00:00+00:00"


def test_pick_keeps_order_within_a_star_level_and_caps_at_n():
    cards = [card(i, 4, f"2026-12-02T{20 - i:02d}:00:00+00:00") for i in range(8)]
    top, _ = b.pick(cards)
    assert [c["id"] for c in top] == ["c0", "c1", "c2", "c3", "c4"]


def test_sentences_do_not_split_decimals():
    assert b.sentences("It raised $1.5 billion. Then it  shipped!") == ["It raised $1.5 billion.", "Then it shipped!"]


def test_speakable_cleans_quotes_dashes_and_hyphens():
    assert b.speakable("“AI‑focused” chips — finally") == "AI-focused chips, finally"
    assert b.speakable("to ‘fundamentally shift’ Search") == "to 'fundamentally shift' Search"
    assert b.speakable("up to 2.6× more, 12x faster, 4 x86 servers") == "up to 2.6 times more, 12 times faster, 4 x86 servers"


def test_script_shape():
    top = [card(1, 5, "2026-12-02T15:00:00+00:00"), card(2, 4, "2026-12-02T14:00:00+00:00")]
    segs = b.script(top, top[0]["added"])
    assert segs[0] == {"story": -1, "text": "AI News Flashcards, Wednesday, December 2. Here are the top two stories."}
    assert segs[1]["text"] == "Story one, from Src. Headline 1."
    assert [s["story"] for s in segs] == [-1, 0, 0, 0, 1, 1, 1, 2]
    assert segs[-1]["text"].startswith("That's the briefing")


def test_layout_puts_longer_pauses_before_stories():
    segs = [{"story": -1}, {"story": 0}, {"story": 0}, {"story": 1}]
    b.layout(segs, [2.0, 3.0, 1.0, 2.0], gap=0.3, story_gap=0.75, lead=0.2)
    assert [(s["start"], s["end"]) for s in segs] == [(0.2, 2.2), (2.95, 5.95), (6.25, 7.25), (8.0, 10.0)]


def test_key_changes_with_the_words():
    a = [{"story": 0, "text": "x"}]
    assert b.key_of(a) == b.key_of([{"story": 0, "text": "x"}]) != b.key_of([{"story": 0, "text": "y"}])
