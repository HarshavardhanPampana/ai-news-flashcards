# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Two audiences, weighted equally (confirmed):

- **People keeping up with AI**: students, engineers and enthusiasts who want to stay current on AI research, model releases and industry news, and actually remember what they read. The owner is one of them.
- **Portfolio reviewers**: recruiters and interviewers evaluating the project as evidence of the owner's ML and engineering work. They judge both the study experience and the five-model pipeline behind it.

## Product Purpose

A self-updating study deck of AI news. Every few hours a pipeline collects new stories, removes duplicates, predicts which ones matter, has an LLM write each one as a flashcard (headline, TL;DR, key points, why it matters), illustrates the most important ones, and publishes them to a static site.

Success means all four of these (confirmed):

1. **Daily catch-up**: a visitor gets the important AI news in a few minutes.
2. **Real retention**: they remember it, through flipping cards, marking "Got it" / "Again", spaced review and study mode.
3. **Discovery**: they find stories they would have missed, through "For you" recommendations, related stories and AI search.
4. **Understanding the tech**: they come away understanding how the pipeline works (the "How it works" page).

## Positioning

News as flashcards, not a feed: every story is written to be learned and reviewed, not just skimmed. The whole thing runs on five kinds of AI models (encoder, feedforward network, LLM, local decoder, diffusion) on free infrastructure, and the site is open about it: each card names the model that wrote and rated it, and the "How it works" page shows measured results.

## Operating Context

- Content refreshes from a scheduled GitHub Actions pipeline (checked every hour; it runs when the deck is 5+ hours old, about 4 times a day). The site shows when it was last updated; data can be a few days old.
- About 300 stories scanned per run from 14–15 sources; about 40 cards added per run; the deck holds the latest 1,000 cards.
- Visitors browse a grid of cards, flip them, mark them, and use study mode (one card at a time) and pick mode (swipe to keep or skip).
- Current design work targets the desktop browser. The mobile layout exists and is deliberately left as it is for now.

## Capabilities and Constraints

- **Static site** in `docs/` (plain HTML, CSS and JavaScript, no framework) served by GitHub Pages; the pipeline is Python.
- **No backend and no accounts today.** Progress, review schedule, picks and filters live only in the visitor's browser (localStorage). *Open decision:* whether to stay free/static/no-sign-in or add a backend or accounts (e.g. syncing progress across devices) later. Do not assume either.
- Features in place: category, time and status filters; keyword and AI search (MiniLM running in the browser); "For you" recommendations from embeddings of the cards a visitor marked "Got it" or kept; spaced repetition (1, 3, 7, 14, 30, 60 days); study and pick modes; shareable URLs for views and single cards; keyboard shortcuts; light and dark themes.
- Terminology in use: card, flip, "Got it", "Again", "Due for review", "For you", study mode, pick cards, lead story.
- Browser end-to-end tests live in `e2e/` (Puppeteer).

## Brand Commitments

- Name: **AI News Flashcards** (short name "AI Cards").
- Voice: plain and honest about the AI involved. Images carry an "AI-generated illustration" label; cards show which model wrote and rated them.

## Evidence on Hand

- Real content: `docs/cards.json` (1,000 cards), `docs/embeddings.json`, `docs/stats.json`, and AI-generated cover images in `docs/img/`.
- Measured results in `README.md`: MLP matches the LLM's category 80% of the time (baseline 56%); semantic dedupe catches 87% of true duplicates at ~2% false flags; the local 0.5B model writes valid card JSON about two thirds of the time; 50+ scheduled runs succeeded in a row; $0 running cost.
- Live site: https://harshavardhanpampana.github.io/ai-flashcards/
- **Absent:** no user counts, testimonials, press or usage analytics. Do not invent them.

## Product Principles

1. **Learn, don't just skim.** Every feature should help a visitor remember the news, not only see it.
2. **Fast daily catch-up.** The most important recent stories are reachable in seconds; old or stale data is labelled honestly, never presented as today's.
3. **Show the machinery.** The AI behind each card is visible and explained, with measured results instead of claims.
4. **Respect the visitor's own record.** Marks, picks and review schedules belong to the visitor and drive what they see next (due cards, "For you").
5. **Works for both audiences.** A reviewer should be able to see the craft quickly; a regular should be able to use it daily without friction.

## Accessibility & Inclusion

Current practice, kept as a floor: text and background colours pass WCAG AA (4.5:1) in light and dark themes; every action is reachable by keyboard; the hidden side of a flipped card is removed from Tab order; reduced-motion preferences are respected. No stricter standard has been set.
