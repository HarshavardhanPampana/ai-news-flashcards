"""Research radar: the statistics and topic assignment, without any model or network."""
import numpy as np

from trends import radar
from trends.arxiv import parse


def test_week_of_is_the_monday():
    assert radar.week_of({"fetched_for": "2026-11-26"}) == "2026-11-23"      # a Thursday
    assert radar.week_of({"date": "2026-11-23"}) == "2026-11-23"             # already a Monday


def test_full_weeks_drop_half_fetched_weeks():
    days = [f"2026-11-{d:02d}" for d in range(16, 30)] + ["2026-11-30"]     # two full weeks + one day of the next
    papers = [{"fetched_for": d, "date": d} for d in days]
    assert radar.full_weeks(papers) == ["2026-11-16", "2026-11-23"]


def test_trend_test_sees_a_gradual_rise_and_ignores_noise():
    n = [400] * 20
    z, p = radar.trend_test([8 + i for i in range(20)], n)          # 2% creeping up to ~7%
    assert z > 0 and p < 1e-6
    z, p = radar.trend_test([10, 12, 9, 11, 10, 9, 12, 10, 11, 10] * 2, n)
    assert p > 0.3
    assert radar.trend_test([0] * 5, [100] * 5) == (0.0, 1.0)


def test_fdr_keeps_strong_results_and_drops_weak_ones():
    assert radar.fdr([0.001, 0.008, 0.039, 0.041, 0.6]) == [True, True, False, False, False]
    assert radar.fdr([0.2, 0.5]) == [False, False]


def test_trends_labels_rising_cooling_and_steady():
    weeks = [f"w{i:02d}" for i in range(16)]
    wk, labels = [], []
    for i, w in enumerate(weeks):
        late = i >= 8
        for k, n in ((0, 30 if late else 10), (1, 10 if late else 30), (2, 20)):   # topic 0 triples, 1 drops, 2 flat
            wk += [w] * n
            labels += [k] * n
        wk += [w] * 140
        labels += [-1] * 140
    t = radar.trends(weeks, wk, np.array(labels), [0, 1, 2])
    assert t[0]["status"] == "rising" and t[0]["ratio"] > 2.5
    assert t[1]["status"] == "cooling"
    assert t[2]["status"] == "steady"
    assert len(t[0]["share"]) == 16 and abs(t[2]["share"][0] - 0.1) < 1e-9


def test_small_changes_are_not_called_rising():
    weeks = [f"w{i:02d}" for i in range(16)]
    wk, labels = [], []
    for i, w in enumerate(weeks):
        n = 11 if i >= 8 else 10                     # +10%: below the 1.25x bar even if it were significant
        wk += [w] * 200
        labels += [0] * n + [-1] * (200 - n)
    assert radar.trends(weeks, wk, np.array(labels), [0])[0]["status"] == "steady"


def test_assign_only_joins_close_enough_topics():
    C = np.array([[1, 0], [0, 1]], dtype=np.float32)
    thr = np.array([0.9, 0.9], dtype=np.float32)
    v = np.array([[0.99, 0.141], [0.6, 0.8], [0.1, 0.995]], dtype=np.float32)
    v /= np.linalg.norm(v, axis=1, keepdims=True)
    assert radar.assign(v, C, thr).tolist() == [0, -1, 1]      # the middle paper fits neither topic well


def test_centroids_and_thresholds():
    rng = np.random.default_rng(0)
    a = rng.normal([5, 0, 0], 0.3, (50, 3))
    b = rng.normal([0, 5, 0], 0.3, (50, 3))
    V = np.vstack([a, b])
    V /= np.linalg.norm(V, axis=1, keepdims=True)
    labels = np.array([0] * 50 + [1] * 50)
    C, thr = radar.centroids(V, labels)
    assert C.shape == (2, 3) and np.allclose(np.linalg.norm(C, axis=1), 1)
    assert (radar.assign(V, C, thr) == labels).mean() >= 0.85   # ~90% of members clear their own topic's 10th percentile


def test_keywords_are_distinctive():
    papers = [{"title": "Agents use tools", "abstract": "tool calling agents browse the web with tool use"}] * 3 + \
             [{"title": "Diffusion video", "abstract": "video diffusion generates video frames with diffusion"}] * 3
    kw = radar.keywords(papers, np.array([0, 0, 0, 1, 1, 1]), n=3)
    assert any("tool" in w for w in kw[0]) and any("video" in w or "diffusion" in w for w in kw[1])


def test_parse_strips_version_and_whitespace():
    class E(dict):
        __getattr__ = dict.get
    e = E(id="http://arxiv.org/abs/2611.12345v2", title="A  title\n here", summary=" Abstract ", published="2026-11-20T10:00:00Z",
          arxiv_primary_category={"term": "cs.CL"}, tags=[{"term": "cs.CL"}, {"term": "cs.AI"}],
          authors=[{"name": "A"}, {"name": "B"}, {"name": "C"}, {"name": "D"}])
    p = parse(e)
    assert p["id"] == "2611.12345" and p["title"] == "A title here" and p["primary"] == "cs.CL"
    assert p["cats"] == ["cs.CL", "cs.AI"] and p["authors"] == ["A", "B", "C"] and p["date"] == "2026-11-20"
