# AI News Flashcards

A self-updating study deck of AI news, powered by **seven kinds of AI models** and running entirely on free
infrastructure. Every few hours GitHub Actions scans about 350 new stories from 25 sources, removes duplicates
(by text *and* by meaning), predicts which ones matter, has an LLM write flashcards, flags hype and clickbait with a fine-tuned encoder, illustrates the top ones with
a diffusion model, and publishes everything to a static site on GitHub Pages.

**Live:** https://harshavardhanpampana.github.io/ai-news-flashcards/ · **How it works:** [`/about.html`](docs/about.html)

| Model family | Model | What it does here |
|---|---|---|
| **Encoder Transformer** | all-MiniLM-L6-v2 (22M params, fastembed/ONNX; transformers.js in the browser) | Semantic dedupe, related cards, search by meaning |
| **Fine-tuned encoder** | MiniLM-L6 fine-tuned for clickbait/hype detection (PyTorch → int8 ONNX; onnxruntime + transformers.js) | Hype score on every card; style signal in the fact checker |
| **NLI cross-encoder** | DeBERTa-v3-xsmall (MNLI + SNLI, int8 ONNX, transformers.js) | In-browser **fact checker**: does a trusted story support or contradict a claim? |
| **Feedforward network** | MLP 384→128→classes (scikit-learn) | Predicts stars and category *before* the LLM; ranking uses it |
| **LLM / Decoder Transformer** | gpt-oss-120b via Groq (Qwen, Gemini as automatic fallbacks) | Writes each card as strict JSON |
| **Local decoders** | Qwen2.5-0.5B and 1.5B-Instruct (transformers, CPU) | Weekly head-to-head against the 120B API model |
| **Diffusion model** | SD-Turbo (1-step Stable Diffusion, diffusers, CPU) | Cover images for the most important cards |
| **Text-to-speech** | Kokoro-82M (kokoro-onnx on onnxruntime, CPU) | Reads the latest edition's top 5 stories aloud: the audio briefing |

## Pipeline

```
fetch (RSS + APIs) ─▶ fuzzy dedupe ─▶ [Encoder] semantic dedupe ─▶ [FNN] MLP predicts stars/category
   ─▶ rank top 36 + 4 random ─▶ [LLM] write cards ─▶ [Encoder] embed + related cards ─▶ [Fine-tuned encoder] hype score
   ─▶ cards.json / embeddings.json / stats.json
                                                     └▶ (next job) [Diffusion] cover images ─▶ img/*.webp
weekly: [Local decoders] Qwen 0.5B and 1.5B vs gpt-oss-120b on the same inputs ─▶ compare.json
```

| Workflow | When | What |
|---|---|---|
| `update-flashcards` | checks hourly, runs when the deck is 5+ h old (GitHub skips some scheduled runs) | fetch → ML → LLM → commit |
| `generate-images` | after each successful update | SD-Turbo images for up to 8 new top cards |
| `generate-briefing` | after each successful update | Kokoro-82M voices the top 5 stories into `docs/briefing.m4a` (~0.5 MB, skipped if they haven't changed) |
| `compare-models` | Mondays + on demand | 0.5B and 1.5B local decoders vs API model (15 new stories each per run, results accumulate) |
| `research-radar` | Mondays + on demand | New arXiv papers join their nearest research topic; trends and the LLM note on [`radar.html`](docs/radar.html) are refreshed |
| `tests` | every push | 27 unit tests (`pytest`) |

**Design choices worth knowing**
- **Exploration picks:** the MLP ranks stories before the LLM labels them, and is retrained on those labels. On its
  own that is a feedback loop: it would only ever learn from stories it already liked. So each run 4 of the 40
  LLM slots go to random lower-ranked stories (`explore: true` on the card), which gives it labels for its mistakes.
- **Full article, then a fact check:** for each picked story the full page is fetched and its main text extracted
  (trafilatura, robots.txt respected, 2 MB cap; Hugging Face paper links are read from arXiv), and the LLM reads up
  to 4,000 characters of it instead of a 1–3 sentence feed snippet. Each key point is then compared with the
  article's sentences (MiniLM); points below 0.50 similarity are dropped (a card always keeps at least 2).
  Tested on every card in git history (`python -m eval.fulltext_eval`): full text for 1,262 of 1,791 cards (94% of
  sites that allow automated access; TechCrunch, Reddit, OpenAI and Ars Technica block it, so their snippet is used).
  Across 5,266 key points, 0.50 keeps 87.9% of real points and rejects 82.0% of points from a different story on the
  same topic and 98.8% of points from a random story. Runs also log LLM calls and tokens.
- **Follow-ups aren't duplicates:** a story ≥ 0.80 similar to a card older than 36 h is kept as a follow-up
  (`followup_to` on the card) unless it's ≥ 0.92, which really is the same article again.
- **Keep-alive:** GitHub disables scheduled workflows after 60 days without repo activity, so each update run
  re-enables all three scheduled workflows through the API.

## Results (measured on real data)

- **Hype detector (fine-tuned):** on 3,200 held-out headlines, fine-tuned MiniLM gets
  **99.4%** accuracy (F1 0.9941), vs 97.8% for an MLP on frozen
  embeddings and 72.6% for a keyword list, so fine-tuning cuts errors by about 4×. Fine-tuned
  DistilBERT (3× the size) reaches 99.3%, no better. The int8 ONNX export (23 MB) agrees with PyTorch on
  99.5% of headlines.
- **Fact checker:** on 36 hand-written claims (true paraphrases, wrong facts, made-up news) it gives the right verdict
  **94%** of the time, and "supported" is right 100% of the time. On harder generated claims (long
  technical key points, test half) it separates supported from not-supported 79% of the time with 82%
  "supported" precision. DeBERTa beats MobileBERT and DistilBERT NLI. Details below.

- **MLP vs LLM:** on a held-out 20% of ~980 cards, the MLP matches the LLM's category **80%** of the time
  (always-guess-most-common: 56%), its stars are exact **76%** and within ±1 **98%**. It has ~50K weights, about
  2 million times smaller than the LLM, and trains in about 5 s.
- **Semantic dedupe:** tuned on 131 stories with known matches (`python -m eval.dedupe_eval`). At cosine ≥ 0.80 it
  catches 87% of true duplicates and flags ~2% of other stories. Its value is cross-outlet duplicates, the same
  story in different words, which fuzzy title matching cannot catch.
- **Local 0.5B vs 120B decoder:** the small model writes valid card JSON about ⅔ of the time at ~9 tokens/s on CPU, and
  mostly disagrees on category and stars. Model size matters a lot for reliable structured output.
- **Diffusion on CPU:** ~13–17 s per 512×512 image with 1 step; ~22 KB WebP each.
- **Reliability:** the LLM step paces itself to free-tier limits, falls back across models and providers, and validates
  JSON. 50+ scheduled runs succeeded in a row.

## Local setup
```bash
python -m venv .venv
.venv\Scripts\activate            # macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
copy .env.example .env            # then add your Groq key (console.groq.com) and/or Gemini key (aistudio.google.com)
```
For images and the model comparison, also:
```bash
pip install torch --index-url https://download.pytorch.org/whl/cpu
pip install -r requirements-gen.txt
```

| Command | What it does |
|---|---|
| `python -m scraper.main` | Full pipeline: fetch, dedupe, ML, LLM, write `docs/*.json` |
| `python -m scraper.main --no-llm` / `--no-ml` | Test without the LLM / without the encoder and MLP |
| `python -m gen.images` | Diffusion cover images (`IMAGES_PER_RUN`, default 8) |
| `python -m gen.briefing` | Audio briefing (`pip install -r requirements-brief.txt`; Python 3.10+; downloads ~350 MB of model once) |
| `python -m gen.compare` | Local decoder vs API comparison (`COMPARE_N`, `LOCAL_MODEL`) |
| `python -m train.hype` | Train the hype detector (needs torch + transformers), write `docs/hype.json`, export `docs/models/hype-minilm/` |
| `python -m eval.factcheck_eval` | Measure the fact checker (3 NLI models) on claims built from the deck, write `docs/factcheck.json` |
| `python -m eval.dedupe_eval` | Measure semantic vs fuzzy dedupe on live data |
| `python -m pytest -q` | Unit tests |
| `python -m http.server 8000 --directory docs` | Preview the site at http://localhost:8000 |

Environment variables: `GROQ_API_KEY`, `GEMINI_API_KEY` (at least one), `GROQ_MODEL` / `LLM_MODEL` (optional:
force a model; blank = auto-pick from what your key can use), `LLM_ORDER` (default `groq,gemini`),
`MAX_CARDS_PER_RUN` (default 40). The site keeps the newest 1,000 cards from the last 14 days.

## Sources
25 sources, all checked for fresh items in Nov 2026:
- **Labs (RSS):** OpenAI, Google DeepMind, Google AI, Google Research, Microsoft Research, NVIDIA, Hugging Face blog,
  Apple ML Research, Meta Engineering (ML), AWS Machine Learning, BAIR
- **News (RSS):** TechCrunch AI, The Verge AI, Wired AI, MIT Technology Review, Ars Technica, IEEE Spectrum AI, The Decoder, Import AI
- **Policy (RSS):** The Guardian AI, Politico Europe Tech (filtered to AI stories with `ai_only`)
- **Research and open models (APIs):** arXiv cs.AI/LG/CL, HF Daily Papers, HF Trending Models (new original uploads from
  the last 3 weeks; quantised, merged and "uncensored" re-uploads are skipped), Hacker News (Algolia)

Edit `scraper/config.py` to change them. Not included: Anthropic and xAI disallow automated access in robots.txt, and
the scraper respects it (their news still arrives via the outlets). Mistral's and Meta AI's pages have no dates, Qwen's
blog stopped in 2025, and Reddit blocks automated feed access.

## Site features
- **Magazine layout:** the top story is a large hero card (with its key points on the front), and 4–5 star stories
  get wide feature cards; cards rise into view as you scroll
- **Living cards:** on desktop, cards tilt in 3D toward the cursor with a soft glare and image parallax, and the
  flip has a springy overshoot; on phones, cards press down. All motion is off with the reduced-motion setting.
- Flip cards (front: cover image, headline, TL;DR; back: key points, why it matters, related stories, and both the
  LLM's and the MLP's labels)
- **Search by meaning** (✨): your query is embedded *in the browser* with the same MiniLM encoder and matched
  against every card's vector, so "cheaper AI chips" finds stories that never use those words
- Category chips, time filter (All / New / Today / This week), importance, review status, sort
- **Pick mode** (`P`): swipe right to keep, left to skip, then study only your picks
- **Study mode** (`S`): one card at a time, Space flips, ← →, 1 = Got it, 2 = Review again; related stories jump in
- "How it works" page with live metrics from the pipeline
- **Tokyo neon design:** dark by default, with accent and category colours from Sanzo Wada's brightest inks
  (Peach Red, Yellow, Sea Green, Calamine Blue; values from wada-sanzo-colors.com), glowing chips and cards, and a crisp
  white light mode. Every text colour passes WCAG AA. Shippori Mincho headlines.
- **Front page:** a "Today in AI" masthead with today's top story and live stats, a scrolling ticker of the newest
  headlines, trending topic chips (tap to filter), and a footer with sources and credits
- **Scroll wheel:** the browser scrollbar is replaced by a gunmetal thumbwheel with fine ridges, drawn on a canvas at
  full screen resolution with per-ridge lighting. It rides the scrollbar's line, glides (eased every frame), rolls as
  you scroll, springs from 60% to 80% size while scrolling, tracks the page frame-for-frame, pulses at each notch, and can be dragged. On Android each
  notch also gives a tiny vibration.
- Light/dark, phone layout, add-to-home-screen; progress saved per browser

## Deploy
1. Public GitHub repo, push to `main`.
2. Settings → Secrets and variables → Actions: secret `GROQ_API_KEY` (and/or `GEMINI_API_KEY`).
3. Settings → Pages → Deploy from a branch → `main` / `/docs`.
4. Actions → update-flashcards → **Run workflow**. Images and comparisons follow automatically.

**Cost: $0.** GitHub Actions and Pages are free for public repos, Groq and Gemini have free tiers, and every model
runs on CPU. SD-Turbo's license allows personal, non-commercial use.

When you change `docs/style.css` or `docs/app.js`, bump the `?v=` number on their links in `docs/index.html`
(GitHub Pages lets browsers cache files for 10 minutes).

## Hype detector (fine-tuned encoder)

**Question:** is a headline written to inform or to get clicks? AI news has a lot of hype, so every card gets a
hype score, and the Fact check box (header button, or press `F`) also rates the wording of any claim you paste.

- **Data:** the public clickbait corpus of Chakraborty et al. (2016): 16,000 clickbait headlines (BuzzFeed, Upworthy, …)
  and 16,000 news headlines (NYT, Wikinews, …), split 80/10/10 with stratification and a fixed seed. Downloaded on first run
  into `data/hype/`. `data/hype/ai_examples.json` holds 40 AI-news-style headlines we wrote ourselves (half hype, half plain)
  as a small check outside the training domain. It's illustrative, not a benchmark.
- **Models compared** on the same test split: a keyword list, an MLP on *frozen* MiniLM embeddings (the pipeline's
  existing approach), and **full fine-tuning** of MiniLM-L6 (22M) and DistilBERT (66M) with AdamW, linear warm-up/decay,
  and early stopping on validation F1.
- **Shipped model:** fine-tuned MiniLM, exported to ONNX and quantised to int8 (~23 MB) in `docs/models/hype-minilm/`. The
  pipeline runs it with onnxruntime (no PyTorch on the runner). The browser runs the same files with transformers.js.
- **On every card:** `hype.score` is the probability that the outlet's original title is hype; `hype.headline` is the same for
  the LLM's rewritten headline. That shows whether the LLM tones hype down.
- **Limits:** it judges *style* (clickbait, sensational wording), not whether a story is true. Its training data is general
  news, not AI news.

Retrain: `pip install -r requirements.txt -r requirements-train.txt`, then `python -m train.hype` (about 15 min on an Apple M3,
or `--skip distilbert` for a faster run). Cards keep their scores; delete the `hype` keys in `docs/cards.json` to rescore.

## Fact checker (retrieval + NLI)

**Question:** do trusted sources back a claim? Press **Fact check** (or `F`) on the site and paste a claim. Everything runs
in the browser with transformers.js:

1. **Retrieve.** MiniLM embeds the claim and takes the 5 most similar cards (cosine ≥ 0.36).
2. **Verify.** Each card is split into sentences (headline, TL;DR, key points). A DeBERTa-v3-xsmall NLI cross-encoder reads
   every (sentence, claim) pair: entailment / neutral / contradiction. Checking sentence by sentence (as FEVER-style fact
   checkers do) works much better than feeding whole cards, because NLI models are trained on short premises.
3. **Verdict.** If any sentence entails the claim (p ≥ 0.5), it's **Supported**. If not, and a sentence about the *same thing*
   contradicts it, or gives a **different number in the same unit** ("$8 billion" vs "$81.3 billion"), it's **Contradicted**.
   Otherwise it's **Not found in trusted sources**. "Same thing" means sentence similarity ≥ 0.4 and ≥ 50% shared words.
   Without that check, MNLI models call any unrelated sentence a contradiction ("Apple acquires OpenAI" was "contradicted" by an
   OpenAI charity story).
4. **Style.** The fine-tuned hype detector rates the wording, so an unverified *and* clickbait-y claim gets an extra warning.

**Evaluation** (`python -m eval.factcheck_eval`). Three claim sets:
- **Generated** from the deck and split in half by card. Thresholds are chosen on the *dev* half and results reported on the *test* half.
  *Supported* claims are key points whose facts also appear in the card's headline/TL;DR, with the key point hidden, so the
  model has to match a paraphrase. *Contradicted* claims are the same with one number or company changed. *Made up* are
  20 fake headlines (`data/factcheck_fabricated.json`).
- **Hand-written** (`data/factcheck_real.json`): 36 claims typed the way a person would: 12 true paraphrases, 12 with a
  wrong fact, 12 made-up news. This is the closest to real use, but we wrote them after reading the deck, so it's optimistic.

| NLI model (int8) | Size | Supported vs not (test) | "Supported" precision (test) | Finds contradictions (test) | Hand-written, fully correct |
|---|---|---|---|---|---|
| MobileBERT (MNLI) | 27.0 MB | 70% | 59% | 29% | 89% |
| DistilBERT (MNLI) | 67.6 MB | 67% | 55% | 26% | 92% |
| DeBERTa-v3-xsmall (MNLI + SNLI) | 87.2 MB | 79% | 82% | 38% | 94% |

**What changed when we tried to improve it** (DeBERTa, same claims): searching 5 stories instead of 3 raised retrieval
recall from 71% to 79%. Searching by sentence instead of by card was worse (72%), so we didn't use it. Dropping the
story-similarity rule (chosen on dev) improved generated-test accuracy from 49% to 51% and fake-claim handling from 80% to 90%.
The wrong-number rule matters mostly when the NLI model reads a changed number as "neutral". The remaining misses are mostly
retrieval: the right story isn't among the 5 found.

**Limits:** it only knows the last 14 days of stories in the deck, so "not found" means "not reported here", not "false".
It's tuned to be cautious: most mistakes are claims it couldn't confirm, not wrong verdicts. A changed number inside a long
technical sentence is the hardest case. The claims come from the deck itself, so this is a sanity benchmark, not FEVER.
The hand-written claims were written by us after reading the deck; claims from people who haven't seen it would be a fairer test.

## Research radar (encoder + clustering + LLM)

[`radar.html`](docs/radar.html) answers "which AI research topics are rising or cooling?" from **9,100 arXiv papers**
(the newest 50 per day in cs.AI / cs.CL / cs.LG, June to November 2026), BERTopic-style:

1. **Embed** each title + abstract with **SPECTER2** (a SciBERT encoder with an adapter trained on citations).
2. **Find topics:** UMAP to 5 dimensions, then HDBSCAN (`leaf`, min 45 papers). No fixed number of topics; outliers join
   the nearest topic only if they are as close as its typical member. Result: **54 topics, 87% of papers assigned**.
3. **Name them:** c-TF-IDF keywords + the 8 most typical papers go to an LLM (`gpt-5.5`, once; Groq gpt-oss-120b as fallback).
4. **Test the trend:** a Cochran-Armitage trend test over all 25 weeks, Benjamini-Hochberg FDR at 5% across topics, and
   at least a 1.25x change between the first and last 8 weeks. Topics that pass only uncorrected are shown as *possible*.

**Which encoder groups papers best?** Scored against arXiv's own primary categories (26 categories, 8,570 papers):

| Encoder | 10 nearest neighbours in same category (95% CI) | NMI | Cost |
|---|---|---|---|
| MiniLM (all-MiniLM-L6-v2) | 46.2% (45.6–46.8) | 0.309 | free |
| **SPECTER2** (used) | **47.0%** (46.4–47.6) | 0.309 | free |
| OpenAI text-embedding-3-large (3072-d) | 43.4% (42.8–44.0) | 0.280 | $0.34 |

Paired bootstrap: SPECTER2 beats MiniLM by 0.8 points (95% CI 0.4–1.1) and OpenAI by 3.6 points (3.2–4.0). The paid,
much larger model was the worst at grouping papers by field. Random neighbours would agree 18% of the time.

```bash
pip install -r requirements-trends.txt                 # separate env: adapters needs transformers 4.x
python -m trends.arxiv --days 182                      # backfill (data/trends/weeks/*.jsonl, ~15 min)
python -m trends.radar --compare minilm specter2 openai
TRENDS_LLM=gpt-5.5 python -m trends.radar --build specter2
python -m trends.radar --update                        # what the weekly workflow runs
```

**Limits:** a small daily sample (50 papers per day, not all of arXiv), so only strong shifts pass the corrected test; shares show what
people write about, not why. Topic names are LLM-written. Weekly runs add papers to fixed topics; re-run `--build`
when the field has moved.
