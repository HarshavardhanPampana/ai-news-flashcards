"""Concept index: merging duplicates, keeping definitions, batched definitions. No network."""
from scraper import concepts as cx


def card(cid, added, tags=(), concepts=(), companies=()):
    return {"id": cid, "added": added, "tags": list(tags), "concepts": list(concepts), "companies": list(companies)}


def by_id(index):
    return {o["id"]: o for o in index["concepts"]}


def test_slug_normalises_separators_and_case():
    assert cx.slug("Mixture-of-Experts") == cx.slug("mixture_of_experts") == "mixture of experts"


def test_spellings_acronyms_and_plurals_merge_into_one_concept():
    cards = [
        card("a", "2026-11-20", tags=["mixture_of_experts"]),
        card("b", "2026-11-21", tags=["Mixture-of-Experts"]),
        card("c", "2026-11-22", tags=["MoE"]),
        card("d", "2026-11-23", tags=["LLM agents"]),
        card("e", "2026-11-24", tags=["LLM agent"]),
    ]
    c = by_id(cx.build(cards))
    moe = c["mixture-of-experts"]
    assert moe["cards"] == ["c", "b", "a"]                 # newest first
    assert "MoE" in moe["aliases"]
    assert "moe" not in c                                   # folded into the long form
    assert c["llm-agent"]["count"] == 2 and "llm-agents" not in c


def test_generic_tags_company_names_and_one_off_tags_are_left_out():
    cards = [
        card("a", "2026-11-20", tags=["AI", "NVIDIA", "diffusion", "rare-thing"], companies=["NVIDIA"]),
        card("b", "2026-11-21", tags=["research", "nvidia", "diffusion"], companies=["NVIDIA"]),
    ]
    assert set(by_id(cx.build(cards))) == {"diffusion"}


def test_llm_concepts_count_even_once_and_bring_their_definition_and_aliases():
    cards = [card("a", "2026-11-20", concepts=[{"term": "Retrieval-Augmented Generation", "aliases": ["RAG"],
                                                 "definition": "Looking things up before answering."}]),
             card("b", "2026-11-21", tags=["RAG"])]
    rag = by_id(cx.build(cards))["retrieval-augmented-generation"]
    assert rag["definition"] == "Looking things up before answering."
    assert rag["count"] == 2 and rag["aliases"] == ["RAG"]


def test_definitions_survive_a_rebuild():
    cards = [card("a", "2026-11-20", tags=["diffusion"]), card("b", "2026-11-21", tags=["diffusion"])]
    first = cx.build(cards)
    first["concepts"][0]["definition"] = "Making images by removing noise step by step."
    again = cx.build(cards + [card("c", "2026-11-22", tags=["diffusion"])], old_index=first)
    assert by_id(again)["diffusion"]["definition"] == "Making images by removing noise step by step."
    assert by_id(again)["diffusion"]["count"] == 3


def test_define_missing_batches_most_mentioned_first_and_ignores_bad_replies():
    index = {"concepts": [{"id": f"t{i}", "term": f"Term {i}", "definition": ""} for i in range(5)]}
    index["concepts"][1]["definition"] = "already there"
    prompts = []

    def ask(prompt):
        prompts.append(prompt)
        return {"definitions": {"Term 0": "zero", "term 2": "two", "Term 3": "   ", "Nope": "x"}}

    added = cx.define_missing(index, ask, batch=2, calls=1)
    defs = [o["definition"] for o in index["concepts"]]
    # the batch is the first two *undefined* terms (0 and 2); matching ignores case; 3 wasn't asked
    assert added == 2 and defs[:4] == ["zero", "already there", "two", ""]
    assert len(prompts) == 1 and "Term 0" in prompts[0] and "Term 2" in prompts[0] and "Term 4" not in prompts[0]


def test_define_missing_survives_no_reply():
    index = {"concepts": [{"id": "x", "term": "X", "definition": ""}]}
    assert cx.define_missing(index, lambda p: None) == 0


def test_aliases_are_never_just_a_plural_or_spelling_of_the_term():
    cards = [card("a", "2026-11-20", tags=["AI agents"]), card("b", "2026-11-21", tags=["AI agents"]),
             card("c", "2026-11-22", tags=["AI agent"])]
    agent = by_id(cx.build(cards))["ai-agent"]
    assert agent["term"] == "AI agents" and agent["aliases"] == []


def test_non_technical_topics_are_not_concepts():
    cards = [card(i, "2026-11-2" + i, tags=["Leadership", "Finance", "privacy", "Healthcare", "diffusion"]) for i in "12"]
    assert set(by_id(cx.build(cards))) == {"diffusion"}


def test_acronym_merges_even_when_the_long_form_appears_in_singular_and_plural():
    cards = [card("a", "2026-11-20", tags=["LLM"]), card("b", "2026-11-21", tags=["large language models"]),
             card("c", "2026-11-22", tags=["Large language model"])]
    c = by_id(cx.build(cards))
    assert list(c) == ["large-language-model"] and c["large-language-model"]["count"] == 3
    assert c["large-language-model"]["aliases"] == ["LLM"]
    many = by_id(cx.build([card(i, "2026-11-2" + i, tags=["LLM"]) for i in "1234"] + cards))   # acronym far more common
    assert many["large-language-model"]["term"] == "Large language model" and many["large-language-model"]["aliases"] == ["LLM"]


# ---------- the card-writing LLM's "concepts" field ----------
def test_card_cleaner_keeps_up_to_three_well_formed_concepts():
    from scraper.summarize import _clean
    raw = {"headline": "h", "concepts": [
        {"term": " Mixture of Experts ", "aliases": "MoE", "definition": "Many small expert networks; a router picks a few."},
        {"term": "", "definition": "no term -> dropped"},
        "just a string -> kept as a term",
        {"term": "RLHF", "aliases": ["Reinforcement learning from human feedback"], "definition": "x" * 900},
        {"term": "Fourth", "definition": "over the limit"}]}
    got = _clean(raw)["concepts"]
    assert [c["term"] for c in got] == ["Mixture of Experts", "just a string -> kept as a term", "RLHF"]
    assert got[0]["aliases"] == ["MoE"] and len(got[2]["definition"]) <= 400
    assert _clean({"headline": "h", "concepts": "nonsense"})["concepts"] == []


def test_card_prompt_asks_for_concepts():
    from scraper.summarize import PROMPT
    text = PROMPT.format(source="s", title="t", text="x", title_only_note="")
    assert "concepts" in text and '"term"' in text


def test_ask_falls_through_failing_providers_and_never_raises(monkeypatch):
    from scraper import summarize as sm

    class Fake:
        def __init__(self, name, errors, answer=None):
            self.name, self.errors, self.answer, self.disabled = name, list(errors), answer, False
        def available(self):
            return not self.disabled
        def next_model(self, why):
            self.disabled = True                     # pretend it had no other model
        def generate(self, prompt):
            if self.errors:
                raise self.errors.pop(0)
            return self.answer

    a = Fake("a", [sm.ModelUnavailable("quota")])
    b = Fake("b", [ValueError("bad json")])
    c = Fake("c", [], answer={"definitions": {"X": "y"}})
    monkeypatch.setattr(sm, "_active", lambda: [a, b, c])
    assert sm.ask("p") == {"definitions": {"X": "y"}}
    monkeypatch.setattr(sm, "_active", lambda: [Fake("d", [sm.FatalLLMError("bad key")])])
    assert sm.ask("p") is None
