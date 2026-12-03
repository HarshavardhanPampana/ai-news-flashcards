"use strict";
const $ = (id) => document.getElementById(id);

const CAT_LABEL = {
  model_release: "Model release", paper: "Paper", product: "Product", funding: "Funding",
  acquisition: "Acquisition", policy: "Policy", hardware: "Hardware", open_source: "Open source", other: "Other",
};
const catName = (c) => CAT_LABEL[c] || String(c || "other").replace(/_/g, " ");
const catKey = (c) => (CAT_LABEL[c] ? c : "other");

// ---------- per-browser storage (always optional) ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
let progress = store.get("progress", {});
let picks = store.get("picks", {});          // id -> "keep" | "skip"
const state = { cat: "", time: "all", q: "", minImp: 1, review: "", sort: "top", semantic: false, tone: "" };
Object.assign(state, store.get("filters", {}), { q: "" });
if (state.time === "new") state.time = "foryou";    // "New for you" became "For you"

// ---------- shareable URLs: filters and search live in the address bar ----------
// A link like ?cat=policy&q=nvidia opens the same view; ?card=<id> opens one card.
const DEFAULTS = { cat: "", time: "all", q: "", minImp: 1, review: "", sort: "top", tone: "" };
const URL_KEYS = { cat: "cat", time: "time", q: "q", minImp: "imp", review: "status", sort: "sort", tone: "tone" };
const ALLOWED = {
  time: ["all", "foryou", "today", "week"], minImp: [1, 3, 4, 5],
  review: ["", "picked", "due", "todo", "again", "got"], sort: ["top", "new"], tone: ["", "calm", "hype"],
};
function urlToState() {
  const sp = new URLSearchParams(location.search);
  if (![...Object.values(URL_KEYS), "sem"].some((k) => sp.has(k))) return false;
  Object.assign(state, DEFAULTS, { semantic: sp.get("sem") === "1" });
  for (const [k, p] of Object.entries(URL_KEYS)) {
    if (!sp.has(p)) continue;
    const v = k === "minImp" ? +sp.get(p) : sp.get(p);
    if (!ALLOWED[k] || ALLOWED[k].includes(v)) state[k] = v;
  }
  return true;
}
let pushNext = false;          // the next render adds a history entry (so Back undoes a filter change)
function stateToURL() {
  const u = new URL(location.href);
  for (const [k, p] of Object.entries(URL_KEYS)) {
    const v = k === "q" ? state.q.trim() : state[k];
    if (String(v) === String(DEFAULTS[k])) u.searchParams.delete(p); else u.searchParams.set(p, v);
  }
  if (state.semantic && state.q.trim()) u.searchParams.set("sem", "1"); else u.searchParams.delete("sem");
  const push = pushNext; pushNext = false;
  if (u.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", u);
}
urlToState();

// Hype detector (fine-tuned MiniLM, run by the pipeline): card.hype = { score, headline, scored }
const HYPE_MIN = 0.5;   // the hype detector's threshold (same as scraper/hype.py)
const hypeOf = (c) => (c.hype ? c.hype.score : null);
const pct = (p) => Math.round(p * 100) + "%";
// Hype scores appear once the pipeline has run with the hype model. Until then the Tone filter
// would only ever show an empty list, so it stays hidden (and a remembered tone is dropped).
function syncHypeUI() {
  const has = cards.some((c) => c.hype);
  $("tone").closest(".sel").hidden = !has;
  if (!has) state.tone = "";
}

// "New since last visit": a visit = a session separated by 30+ minutes
const now = Date.now();
const visits = store.get("visits", { current: 0, previous: 0 });
if (now - visits.current > 30 * 60 * 1000) { visits.previous = visits.current; visits.current = now; }
store.set("visits", visits);
const lastVisit = visits.previous;

let cards = [];
let view = [];
let byId = new Map();
let latestAdded = 0;          // when the pipeline last added cards; time filters count back from here
const DAY = 86400 * 1000;

// ---------- spaced repetition ----------
// "Got it" brings a card back after 1 day, then 3, 7, 14, 30 and 60 days. "Again" makes it due now.
const INTERVALS = [1, 3, 7, 14, 30, 60];
const srs = store.get("srs", {});            // id -> { step, due }
for (const [id, st] of Object.entries(progress))   // cards marked before scheduling existed
  if (!srs[id]) srs[id] = { step: 0, due: st === "got" ? now + DAY : now };
const isDue = (c) => !!progress[c.id] && (srs[c.id]?.due ?? 0) <= Date.now();
function saveReview() { store.set("progress", progress); store.set("srs", srs); updateProgress(); }
function review(id, how) {
  const prev = srs[id] || { step: 0, due: 0 };
  if (how === "got") {
    if (progress[id] === "got" && prev.due > Date.now()) return;     // already scheduled, not due yet
    const step = progress[id] === "got" ? Math.min(prev.step + 1, INTERVALS.length - 1) : 0;
    srs[id] = { step, due: Date.now() + INTERVALS[step] * DAY };
  } else srs[id] = { step: 0, due: Date.now() };
  progress[id] = how;
  const days = store.get("studyDays", []), today = dayKey();
  if (!days.includes(today)) store.set("studyDays", [...days, today].slice(-90));
  saveReview();
}
const dayKey = (t = Date.now()) => new Date(t).toLocaleDateString("en-CA");   // YYYY-MM-DD, local
function nextReviewText(id) {
  if (progress[id] === "again") return "Due for review now";
  if (progress[id] !== "got" || !srs[id]) return "";
  const d = srs[id].due;
  if (d <= Date.now()) return "Due for review now";
  const days = Math.round((d - Date.now()) / DAY);
  return `Next review ${days <= 1 ? "tomorrow" : `in ${days} days`}`;
}

// ---------- helpers ----------
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "#");
const ts = (d) => { const t = Date.parse(d || ""); return isNaN(t) ? 0 : t; };
function ago(d) {
  const t = ts(d); if (!t) return "";
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + "m ago";
  if (s < 86400) return Math.round(s / 3600) + "h ago";
  if (s < 86400 * 7) return Math.round(s / 86400) + "d ago";
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
let images = {};
const shortModel = (m) => String(m || "LLM").split("/").pop().replace(/-instruct$/i, "");
const isNew = (c) => lastVisit && ts(c.added) > lastVisit;
const stars = (n) => { n = Math.max(1, Math.min(5, n || 1)); return "★".repeat(n) + `<span class="off">${"★".repeat(5 - n)}</span>`; };

// ---------- load ----------
async function load() {
  $("grid").innerHTML = Array.from({ length: 6 }, () =>
    `<div class="card skel"><div class="inner"><div class="face"></div></div></div>`).join("");
  try {
    const res = await fetch("cards.json?t=" + Date.now()); // bypass cache
    cards = await res.json();
    try {                                                   // diffusion cover images (optional)
      const im = await fetch("images.json?t=" + Date.now()).then((r) => (r.ok ? r.json() : {}));
      images = im.images || {};
    } catch { images = {}; }
  } catch {
    $("grid").innerHTML = `<div class="empty"><b>Couldn't load cards.json</b>Serve this folder over http (not file://).</div>`;
    $("updated").textContent = "";
    return;
  }
  cards.forEach((c) => {
    c._cat = catKey(c.category); c._img = images[c.id] || "";
    c._text = [c.headline, c.tldr, c.why_it_matters, c.source, ...(c.key_points || []), ...(c.tags || []),
      ...(c.companies || []), c.category].join(" ").toLowerCase();
  });
  byId = new Map(cards.map((c) => [c.id, c]));
  syncSem();
  $("search").value = state.q;
  const latest = latestAdded = Math.max(0, ...cards.map((c) => ts(c.added)));
  const fresh = cards.filter(isNew).length;
  $("updated").innerHTML = latest
    ? `Updated ${esc(ago(new Date(latest).toISOString()))}<span class="hide-sm"> · updates about every 6 hours</span>` + (fresh ? ` · ${fresh} new since your last visit` : "")
    : "No cards yet";
  // The masthead dates the edition by the last pipeline run, not by today's date
  if (latest) {
    const ed = new Date(latest);
    $("editionDate").textContent = ed.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    if (ed.toDateString() === new Date().toDateString()) $("editionTitle").textContent = "Today in AI.";
  }
  editionHTML(latest, fresh);
  syncBriefButton();
  loadBriefFile().then(syncBriefButton);
  $("editionCount").textContent = `${cards.length.toLocaleString()} cards from ${new Set(cards.map(c => c.source).filter(Boolean)).size} sources`;
  syncHypeUI();
  buildChips();
  syncControls();
  render();
  if (state.semantic && state.q.trim()) runSemantic(state.q);
  $("firstTip").hidden = !cards.length || store.get("tipSeen", false);
  loadConcepts().then(() => {
    const cid = new URLSearchParams(location.search).get("concept");
    if (cid && conceptsById.has(cid)) openConcept(cid);
  });
  const linked = byId.get(new URLSearchParams(location.search).get("card"));
  if (linked) openStudy([linked, ...(linked.related || []).map((id) => byId.get(id)).filter(Boolean)]);
}

// Desktop masthead: the day in large type, its date and numbers in the dateline between the
// top rules, and a bottom rule coloured by the edition's category mix
const PLURAL = { paper: "papers", product: "product stories", policy: "policy stories", funding: "funding stories",
  open_source: "open-source releases", model_release: "model releases", hardware: "hardware stories",
  acquisition: "acquisitions", other: "other stories" };
function catMix(list) {
  const n = {};
  list.forEach((c) => (n[c._cat] = (n[c._cat] || 0) + 1));
  return Object.entries(n).sort((a, b) => b[1] - a[1]);
}
// a strip of category colours, each segment as wide as that category's share
function mixSpans(mix) {
  return mix.map(([k, v]) => `<span data-cat="${k}" data-n="${v}" style="--c:var(--c-${k});flex-grow:${v}" title="${esc(catName(k))}: ${v}"></span>`).join("");
}
const mixLabel = (mix) => "Stories by category: " + mix.map(([k, v]) => `${catName(k)} ${v}`).join(", ");
let editionWhose = "", editionTop = [];
function editionHTML(latest, fresh) {
  if (!latest) return;
  const day = new Date(latest).setHours(0, 0, 0, 0), d = new Date(day);
  const daysOld = Math.round((new Date().setHours(0, 0, 0, 0) - day) / DAY);
  $("editionName").textContent = daysOld === 0 ? "Today" : daysOld === 1 ? "Yesterday"
    : daysOld < 7 ? d.toLocaleDateString(undefined, { weekday: "long" })
    : d.toLocaleDateString(undefined, { month: "long", day: "numeric" });
  const added = cards.filter((c) => new Date(ts(c.added)).setHours(0, 0, 0, 0) === day);
  const top = added.filter((c) => (c.importance || 1) >= 5).length;
  const sources = new Set(cards.map((c) => c.source).filter(Boolean)).size;
  $("dateline").innerHTML =
    `<span>${d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}</span>
     <span><b>${added.length}</b> new cards${top ? ` · <b>${top}</b> rated five stars` : ""} · ${sources} sources</span>
     <span>Updated ${esc(ago(new Date(latest).toISOString()))} · updates about every 6 hours</span>`;
  editionWhose = daysOld === 0 ? "today’s" : daysOld === 1 ? "yesterday’s"
    : daysOld < 7 ? `${$("editionName").textContent}’s` : `the ${$("editionName").textContent}`;
  editionTop = added.slice().sort((x, y) => (y.importance || 1) - (x.importance || 1)).slice(0, 10);
  const mix = catMix(added);
  const [a, b] = mix;
  $("editionFacts").textContent = !a ? ""
    : (a[1] * 2 > added.length ? `Mostly ${PLURAL[a[0]]}: ${a[1]} of the ${added.length} new cards.`
      : `Led by ${PLURAL[a[0]]}${b ? ` and ${PLURAL[b[0]]}` : ""}.`)
    + (fresh ? ` ${fresh} new since your last visit.` : "");
  $("editionMix").innerHTML = mixSpans(mix);
  $("editionMix").setAttribute("aria-label", mixLabel(mix));
}

// Desktop masthead: what you've learned, what's due and coming up, your streak, and a
// one-click way into the due cards or the edition's top stories
function streakDays() {
  const days = new Set(store.get("studyDays", []));
  let n = 0, t = Date.now();
  if (!days.has(dayKey(t))) t -= DAY;                 // not studied yet today: yesterday's streak still counts
  while (days.has(dayKey(t))) { n++; t -= DAY; }
  return { n, today: days.has(dayKey()) };
}
function forecastText() {
  const now_ = Date.now(), endTomorrow = new Date(now_ + DAY).setHours(24, 0, 0, 0);
  const upcoming = Object.entries(srs).filter(([id, r]) => progress[id] && r.due > now_).map(([, r]) => r.due);
  const tomorrow = upcoming.filter((d) => d < endTomorrow).length;
  const week = upcoming.filter((d) => d < now_ + 7 * DAY).length;
  if (tomorrow) return `${tomorrow} due tomorrow${week > tomorrow ? ` · ${week} this week` : ""}`;
  if (week) return `${week} due this week`;
  if (upcoming.length) return `Next review in ${Math.ceil((Math.min(...upcoming) - now_) / DAY)} days`;
  return "";
}
function deckHTML() {
  const got = cards.filter((c) => progress[c.id] === "got").length;
  const due = cards.filter(isDue).length;
  const catchUp = editionTop.length
    ? `<button type="button" class="btn${due ? "" : " primary"}" data-do="catch-up">Catch up on ${editionWhose} top ${editionTop.length}</button>` : "";
  if (!Object.keys(progress).length) {
    $("deckBox").innerHTML = `<h3>Your deck</h3><p>Nothing learned yet. Flip a card and mark it <b>Got it</b> to start.</p>${catchUp}`;
    return;
  }
  const { n, today } = streakDays();
  const soon = forecastText();
  $("deckBox").innerHTML = `<h3>Your deck</h3>
    <p class="deck-n"><span><b>${got}</b> learned</span><span><b>${due}</b> due</span></p>
    ${n ? `<p class="streak"><b>${n} day${n > 1 ? "s" : ""} in a row</b>${today ? "" : " · study today to keep it"}</p>` : ""}
    ${soon ? `<p>${soon}</p>` : due ? "" : `<p>Nothing due right now.</p>`}
    <div class="deck-actions">${due ? `<button type="button" class="btn primary" data-do="study-due">Study the ${due} due</button>` : ""}${catchUp}</div>`;
}
$("deckBox").addEventListener("click", (e) => {
  if (e.target.closest('[data-do="study-due"]')) openStudy(cards.filter(isDue));
  if (e.target.closest('[data-do="catch-up"]')) openStudy(editionTop);
});

// Back / Forward restore the filters from the address bar
addEventListener("popstate", () => {
  if (!urlToState()) Object.assign(state, DEFAULTS);
  $("search").value = state.q; simById = new Map(); simQuery = "";
  buildChips(); syncControls(); syncSem();
  if (state.semantic && state.q.trim()) runSemantic(state.q); else render();
});

// One-time tip for first-time visitors: goes away when dismissed or after the first flip
function dismissTip() {
  if ($("firstTip").hidden) return;
  $("firstTip").hidden = true;
  store.set("tipSeen", true);
}
$("firstTipClose").addEventListener("click", dismissTip);

function buildChips() {
  const counts = {};
  cards.forEach((c) => { counts[c._cat] = (counts[c._cat] || 0) + 1; });
  const cats = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  if (state.cat && !counts[state.cat]) state.cat = "";
  $("chips").innerHTML =
    `<button type="button" class="chip${state.cat ? "" : " on"}" data-cat="">All <span class="n">${cards.length}</span></button>` +
    cats.map((c) => `<button type="button" class="chip${state.cat === c ? " on" : ""}" data-cat="${c}" style="--c:var(--c-${c})">
      <span class="dot"></span>${esc(catName(c))} <span class="n">${counts[c]}</span></button>`).join("");
}

function syncControls() {
  $("importance").value = String(state.minImp);
  $("review").value = state.review;
  $("tone").value = state.tone || "";
  $("sort").value = state.sort;
  document.querySelectorAll("#time button").forEach((b) => b.classList.toggle("on", b.dataset.v === state.time));
}

// ---------- filter + render ----------
function filtered(opts = {}) {
  const review = opts.ignorePicked && state.review === "picked" ? "" : state.review;
  const q = state.q.trim().toLowerCase();
  // "Last 24 hours" and "This week" count back from the latest update, not from the
  // current time, so they still show the newest cards when the pipeline hasn't run lately
  const ref = latestAdded || now;
  const fy = state.time === "foryou" ? forYouScores() : null;
  return cards
    .filter((c) => !state.cat || c._cat === state.cat)
    .filter((c) => (c.importance || 1) >= state.minImp)
    .filter((c) => !state.tone || (hypeOf(c) != null &&
      (state.tone === "hype" ? hypeOf(c) >= HYPE_MIN : hypeOf(c) < HYPE_MIN)))
    .filter((c) => !review ||
      (review === "picked" ? picks[c.id] === "keep"
        : review === "due" ? isDue(c)
        : review === "todo" ? !progress[c.id] : progress[c.id] === review))
    .filter((c) => state.time === "all" ||
      (state.time === "foryou" ? !!fy?.has(c.id) : ref - ts(c.added) < (state.time === "today" ? DAY : 7 * DAY)))
    .filter((c) => !q || (semanticOn() ? (simById.get(c.id) ?? -1) >= SIM_MIN
      : q.split(/\s+/).every((w) => c._text.includes(w))))
    .sort((a, b) => semanticOn() ? (simById.get(b.id) ?? -1) - (simById.get(a.id) ?? -1)
      : fy ? fy.get(b.id).score - fy.get(a.id).score
      : state.sort === "new"
      ? ts(b.added) - ts(a.added) || ts(b.date) - ts(a.date)
      : (b.importance || 1) - (a.importance || 1) || ts(b.added) - ts(a.added));
}

function becauseHTML(c) {
  const why = state.time === "foryou" && forYou?.get(c.id);
  const like = why && byId.get(why.likeId);
  if (!like) return "";
  const short = like.headline.length > 34 ? like.headline.slice(0, 32).trimEnd() + "…" : like.headline;
  return `<span class="because" title="Recommended because it's like “${esc(like.headline)}”, which you chose">Like “${esc(short)}”</span>`;
}

// Card back, under the key points: how many of the LLM's points the article confirmed (pipeline grounding step)
function groundHTML(c) {
  const g = c.grounding;
  if (!g || !g.checked) return "";
  return `<p class="ai-ground ${g.supported === g.checked ? "all" : ""}" title="Each key point the LLM wrote was compared with the article's sentences by the MiniLM encoder; points the article doesn't support are removed">
      ${ICON.check}<span><b>${g.supported} of ${g.checked}</b> key points confirmed by the article${g.dropped ? ` · ${g.dropped} unsupported ${g.dropped === 1 ? "point" : "points"} removed` : ""}</span></p>`;
}
// Card back, after "Why it matters": the MLP's guess, made from the raw story before the LLM read it,
// next to the LLM's own rating
function vsHTML(c) {
  const m = c.mlp;
  if (!m) return "";
  const llmCat = catKey(c.category), mlpCat = catKey(m.category);
  const starsSame = (m.importance || 1) === (c.importance || 1), catSame = mlpCat === llmCat;
  const verdict = starsSame && catSame ? "The MLP agreed with the LLM"
    : !starsSame && !catSame ? "Stars and topic differ" : !starsSame ? "Stars differ" : "Topic differs";
  return `<h4>The MLP vs the LLM</h4><div class="ai-vs" role="table" aria-label="MLP prediction compared with the LLM">
      <div role="row"><span role="rowheader">${ICON.llm}LLM</span><span role="cell">★${c.importance || 1}</span><span role="cell">${esc(catName(llmCat))}</span></div>
      <div role="row"><span role="rowheader">${ICON.mlp}MLP</span><span role="cell" class="${starsSame ? "" : "off"}">★${m.importance}</span><span role="cell" class="${catSame ? "" : "off"}">${esc(catName(mlpCat))}</span></div>
    </div>
    <p class="ai-vs-note ${starsSame && catSame ? "same" : ""}">${verdict} · guessed before the LLM read the story</p>`;
}
const ICON = {
  hype: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10v4h3l6 5V5L6 10zm13.5 2A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>`,
  llm: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 2h6v2h3a2 2 0 0 1 2 2v3h2v6h-2v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-3H2V9h2V6a2 2 0 0 1 2-2h3zm0 8a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm-6 5v2h6v-2z"/></svg>`,
  mlp: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm0 7a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm0 7a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm14-10a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm0 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM6.6 5.6l11 2.6-.4 1.6-11-2.6zm0 6.9 11-3 .4 1.5-11 3zm0 1 11 1 .1 1.6-11-1zm0 5.4 11-3.4.5 1.5-11 3.4z"/></svg>`,
  link: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.6 13.4a1 1 0 0 1 0-1.4l3.5-3.5a1 1 0 1 1 1.4 1.4L12 13.4a1 1 0 0 1-1.4 0zM8.5 20a4.5 4.5 0 0 1-3.2-7.7l2.1-2.1a1 1 0 1 1 1.4 1.4l-2.1 2.1a2.5 2.5 0 0 0 3.5 3.5l2.1-2.1a1 1 0 0 1 1.4 1.4l-2.1 2.1A4.5 4.5 0 0 1 8.5 20zm7.4-6.8a1 1 0 0 1-.7-1.7l2.1-2.1a2.5 2.5 0 0 0-3.5-3.5l-2.1 2.1a1 1 0 1 1-1.4-1.4l2.1-2.1a4.5 4.5 0 0 1 6.4 6.4l-2.1 2.1a1 1 0 0 1-.8.2z"/></svg>`,
  check: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 16.2 5.3 12l-1.4 1.4 5.6 5.6L20.1 8.4 18.7 7z"/></svg>`,
  again: `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v4.5h-4.5"/></svg>`,
  ext: `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 5h5v5M19 5l-8 8M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4"/></svg>`,
  party: `<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M8 42 18 14l16 16zM22 8l2 6M34 10l-4 6M40 22l-6 2M38 36l-4-3" stroke-width="3" stroke-linecap="round" fill="none"/></svg>`,
  stack: `<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M8 16h32v24H8zM12 10h24M16 4h16" stroke-width="3" fill="none" stroke-linecap="round"/></svg>`,
};

function cardHTML(c, layout = "") {
  const st = progress[c.id];
  const rel = (c.related || []).map((id) => byId.get(id)).filter(Boolean).slice(0, 3);
  const sim = semanticOn() ? simById.get(c.id) : null;
  // desktop grid: a card without an illustration gets a cover with its topic, so every headline lines up
  const cover = !c._img && layout === "pre" && wide.matches;
  const topic = String((c.tags || [])[0] || catName(c._cat)).replace(/_/g, " ");
  return `
  <div class="card ${layout} ${st ? "st-" + st : ""}${st === "got" && isDue(c) ? " is-due" : ""}${c._img || cover ? " has-img" : ""}" data-id="${esc(c.id)}" style="--c:var(--c-${c._cat})"
       tabindex="0" role="button" aria-label="${esc(c.headline)}. Press Enter to flip.">
    <span class="badge-state" aria-hidden="true">${st === "got" ? "✓" : st === "again" ? "↻" : ""}</span>
    <div class="inner">
      <div class="face front">
        ${c._img ? `<div class="thumb"><img src="${esc(c._img)}" alt="" loading="lazy" decoding="async"><span class="image-credit">AI-generated illustration</span></div>`
          : cover ? `<div class="thumb cover" aria-hidden="true"><span>${esc(topic)}</span></div>` : ""}
        <div class="meta">
          ${layout.includes("hero") ? `<span class="ribbon">${state.time === "foryou" ? "Top pick for you" : "Lead story"}</span>` : ""}
          <span class="cat">${esc(catName(c._cat))}</span>
          ${isNew(c) ? `<span class="new">New</span>` : ""}
          ${st === "got" && isDue(c) ? `<span class="due-pill">Review due</span>` : ""}
          ${becauseHTML(c)}
          ${picks[c.id] === "keep" ? `<span class="picked-heart" title="In your picks">♥</span>` : ""}
          ${sim != null ? `<span class="match" title="How close this card is in meaning to your search">${Math.round(sim * 100)}% match</span>` : ""}
          ${hypeOf(c) != null && hypeOf(c) >= HYPE_MIN ? `<span class="hype-badge" title="The hype detector (a fine-tuned MiniLM encoder) rates the ${c.hype.scored === "title" ? "outlet's original title" : "headline"} ${pct(hypeOf(c))} clickbait / hype">Hype ${pct(hypeOf(c))}</span>` : ""}
          <span class="stars" title="Importance ${c.importance || 1}/5">${stars(c.importance)}</span>
        </div>
        <h3>${esc(c.headline)}</h3>
        <p class="tldr">${esc(c.tldr)}</p>
        <div class="tags">${(c.tags || []).slice(0, 4).map((t) => `<span>${esc(t)}</span>`).join("")}</div>
        <div class="foot">
          <span class="src">${esc(c.source)}</span><span>· ${esc(ago(c.date) || ago(c.added))}</span>
          <span class="flip-hint"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 1l4 4-4 4V6H7a3 3 0 0 0-3 3v1H2V9a5 5 0 0 1 5-5h10zM7 23l-4-4 4-4v3h10a3 3 0 0 0 3-3v-1h2v1a5 5 0 0 1-5 5H7z"/></svg>Flip</span>
        </div>
      </div>
      <div class="face back" inert>
        <div class="scroll">
          ${(c.key_points || []).length ? `<h4>Key points</h4><ul>${c.key_points.map((k) => `<li>${esc(k)}</li>`).join("")}</ul>${groundHTML(c)}` : ""}
          ${c.why_it_matters ? `<h4>Why it matters</h4><p>${esc(c.why_it_matters)}</p>` : ""}
          ${vsHTML(c)}
          ${c.source_title ? `<h4>Original title</h4><p class="orig-title">${esc(c.source_title)}</p>` : ""}
          ${(c.companies || []).length ? `<p class="companies">${c.companies.map(esc).join(" · ")}</p>` : ""}
          <div class="concepts-slot"></div>
          ${rel.length ? `<h4>Related stories</h4><div class="rel">${rel.map((r) =>
            `<button type="button" data-rel="${esc(r.id)}" style="--c:var(--c-${r._cat})">${esc(r.headline)}</button>`).join("")}</div>` : ""}
          <div class="ai-labels">
            <span title="This card was written and rated by this LLM">${ICON.llm}Written by ${esc(shortModel(c.model))}</span>
            ${c.hype ? `<span title="Fine-tuned MiniLM hype detector: chance the ${c.hype.scored === "title" ? "outlet's original title" : "headline"} is clickbait / hype${c.hype.scored === "title" ? ", then the LLM's rewritten headline" : ""}">${ICON.hype}Hype ${pct(c.hype.score)}${c.hype.scored === "title" ? ` → ${pct(c.hype.headline)} after LLM` : ""}</span>` : ""}
          </div>
        </div>
        <p class="next-review">${esc(nextReviewText(c.id))}</p>
        <div class="actions">
          <a href="${esc(safeUrl(c.url))}" target="_blank" rel="noopener">Read source${ICON.ext}</a>
          <button type="button" class="mark copy" data-copy title="Copy a link to this card (C)" aria-label="Copy a link to this card">${ICON.link}</button>
          <button type="button" class="mark" data-mark="got">${ICON.check}<span>Got it</span></button>
          <button type="button" class="mark" data-mark="again">${ICON.again}<span>Again</span></button>
        </div>
      </div>
    </div>
  </div>`;
}

// Draw cards a page at a time so the page stays fast with hundreds of cards
const PAGE = 60;
let shown = PAGE;

// The first card is drawn as the lead story
let leadId = null;
const layoutFor = (c) => (c.id === leadId ? "pre hero" : "pre");

// With the default "Top first" sort, lead with the most important story from the day
// before the latest update, so the edition doesn't open on an older story
function pickLead(list) {
  if (state.sort !== "top" || semanticOn() || state.time === "foryou" || list.length < 4) return list;
  const i = list.findIndex((c) => latestAdded - ts(c.added) < DAY);
  if (i <= 0) return list;
  return [list[i], ...list.slice(0, i), ...list.slice(i + 1)];
}
// On desktop the grid is split into sections: "Due for review" first, then either one
// "Top stories" section (sort: Top first, ranked by importance across all days, so the
// illustrated top stories lead) or one section per day the pipeline added cards (Newest first).
const wide = matchMedia("(min-width: 641px)");
wide.addEventListener("change", () => render(true));
const sectioned = () => wide.matches && !semanticOn() && state.time !== "foryou";
const sectionOf = (c) => (isDue(c) ? Infinity : state.sort === "top" ? 0 : new Date(ts(c.added)).setHours(0, 0, 0, 0));
let secSize = new Map();
// Desktop: the category row tucks away while you scroll down through the cards and comes
// back as soon as you scroll up. A small dead zone keeps it from flickering.
let tuckY = 0;
addEventListener("scroll", () => {
  const y = scrollY, tucked = document.body.classList.contains("bar-tucked");
  if (!wide.matches || y < $("grid").offsetTop) { if (tucked) document.body.classList.remove("bar-tucked"); tuckY = y; return; }
  if (Math.abs(y - tuckY) < 80) return;
  const down = y > tuckY;
  tuckY = y;
  if (down !== tucked) {
    document.body.classList.toggle("bar-tucked", down);
    requestAnimationFrame(() => (tuckY = scrollY));   // the page may shift a little as the row hides
  }
}, { passive: true });
// the day headings pin just below the toolbar, so they need to know how tall it is
new ResizeObserver(() => document.documentElement.style.setProperty("--toolbar-h", $("toolbar").offsetHeight + "px")).observe($("toolbar"));
function sectionHTML(key) {
  const n = secSize.get(key), count = `${n} card${n > 1 ? "s" : ""}`;
  if (key === Infinity) return `<div class="sec sec-due" data-sec="due"><h2>Due for review</h2>
    <span class="sec-meta">${count} to look at again</span>
    <button type="button" class="linkbtn" data-do="study-due">Study these</button></div>`;
  const filteredView = view.length !== cards.length;   // under a filter, count what matches, not what was added
  if (key === 0) {
    const mix = catMix(view.filter((c) => !isDue(c)));
    return `<div class="sec" data-sec="top"><h2>Top stories</h2>
      <span class="sec-meta">${n} ${filteredView ? `matching card${n > 1 ? "s" : ""}` : `card${n > 1 ? "s" : ""}`}, most important first</span>
      <span class="mix mix-sm" role="img" aria-label="${esc(mixLabel(mix))}">${mixSpans(mix)}</span></div>`;
  }
  const d = new Date(key), days = Math.round((new Date().setHours(0, 0, 0, 0) - key) / DAY);
  const long = { month: "long", day: "numeric", ...(d.getFullYear() !== new Date().getFullYear() && { year: "numeric" }) };
  const title = days === 0 ? "Today" : days === 1 ? "Yesterday" : days < 7 ? d.toLocaleDateString(undefined, { weekday: "long" })
    : d.toLocaleDateString(undefined, long);
  const date = days < 7 ? d.toLocaleDateString(undefined, long) + " · " : "";
  const mix = catMix(view.filter((c) => sectionOf(c) === key));
  const what = filteredView ? `${n} matching card${n > 1 ? "s" : ""}` : `${count} added`;
  return `<div class="sec" data-sec="${key}"><h2>${title}</h2><span class="sec-meta">${date}${what}</span>
    <span class="mix mix-sm" role="img" aria-label="${esc(mixLabel(mix))}">${mixSpans(mix)}</span></div>`;
}
const gridCards = (from, to) => view.slice(from, to).map((c, k) => {
  const i = from + k, key = secSize.size && sectionOf(c);
  const head = secSize.size && (i === 0 || sectionOf(view[i - 1]) !== key) ? sectionHTML(key) : "";
  return head + cardHTML(c, layoutFor(c));
}).join("");

function moreHTML() {
  const left = view.length - shown;
  return left > 0
    ? `<div class="more"><button type="button" class="btn" id="more">Show ${Math.min(PAGE, left)} more · ${left} left</button></div>`
    : "";
}
function updateCount() {
  const filteredOut = view.length !== cards.length;
  $("count").textContent = !cards.length ? ""
    : `Showing ${Math.min(shown, view.length)} of ${view.length}${filteredOut ? " matching" : ""} cards${semanticOn() ? " by meaning" : ""}`
      + (filteredOut ? ` (${cards.length} total)` : "");
}
function render(keepPage = false) {
  if (state.time === "foryou" && !vecs && likedIds().length)
    loadVectors().then(() => { if (state.time === "foryou") render(); }, () => render());
  if (sectioned()) {
    const key = new Map(cards.map((c) => [c.id, sectionOf(c)]));
    view = pickLead(filtered()).sort((a, b) => key.get(b.id) - key.get(a.id));   // stable, so the ranking holds inside a section
    secSize = new Map();
    view.forEach((c) => secSize.set(key.get(c.id), (secSize.get(key.get(c.id)) || 0) + 1));
    leadId = view.length > 3 ? view.find((c) => !isDue(c))?.id : null;   // the lead story opens the newest day
  } else {
    view = pickLead(filtered());
    secSize = new Map();
    leadId = view.length > 3 ? view[0].id : null;
  }
  if (!keepPage) shown = PAGE;
  $("grid").innerHTML = view.length ? gridCards(0, shown) + moreHTML() : emptyHTML();
  observeCards();
  watchMore();
  stateToURL();
  updateCount();
  updateProgress();
  updateFilterUI();
  store.set("filters", { cat: state.cat, time: state.time, minImp: state.minImp, review: state.review, sort: state.sort, semantic: state.semantic, tone: state.tone });
}

// Infinite scroll: the next page loads as the "Show more" row nears the viewport
// (the button stays as a fallback and for keyboard users)
function appendPage() {
  const m = $("grid").querySelector(".more");
  if (!m || shown >= view.length) return;
  const from = shown; shown += PAGE;
  m.remove();
  $("grid").insertAdjacentHTML("beforeend", gridCards(from, shown) + moreHTML());
  observeCards(); updateCount(); watchMore();
}
const moreIO = "IntersectionObserver" in window
  ? new IntersectionObserver((en) => { if (en.some((x) => x.isIntersecting)) appendPage(); }, { rootMargin: "0px 0px 900px 0px" })
  : null;
function watchMore() {
  if (!moreIO) return;
  moreIO.disconnect();
  const m = $("grid").querySelector(".more");
  if (m) moreIO.observe(m);
}

function emptyHTML() {
  if (!cards.length) return `<div class="empty"><b>No cards yet</b>The deck updates about every 6 hours. Check back soon.</div>`;
  if (state.review === "picked" && !Object.values(picks).includes("keep"))
    return `<div class="empty"><b>No picks yet</b>Press <b>Pick</b> (or <kbd>P</kbd>) and swipe right on the cards you want.</div>`;
  if (state.review === "due")
    return `<div class="empty"><b>Nothing due for review</b><p>Cards you mark “Got it” come back here after 1, 3, 7 days and so on.</p><button type="button" class="btn" id="reset">Show all cards</button></div>`;
  if (state.time === "foryou" && !likedIds().length)
    return `<div class="empty"><b>Nothing to recommend yet</b><p>Mark a few cards “Got it”, or keep them in <b>Pick cards</b>, and stories like them show up here.</p><button type="button" class="btn" id="reset">Show all cards</button></div>`;
  if (state.time === "foryou" && !vecs)
    return `<div class="empty"><b>Finding stories for you…</b></div>`;
  const why = state.time === "foryou" ? "No close matches for your cards yet"
    : state.q.trim() ? `No cards match “${esc(state.q.trim())}”` : "No cards match these filters";
  const how = state.q.trim() && !state.semantic ? "Try fewer words, or switch to <b>AI search</b> to find cards about the topic." : "Clear the filters to see every card.";
  return `<div class="empty"><b>${why}</b><p>${how}</p><button type="button" class="btn" id="reset">Clear filters</button></div>`;
}

// Filters inside the "Filters & sort" panel are remembered between visits, so the panel
// shows how many are on, and a "Clear filters" link appears whenever anything narrows the list
function updateFilterUI() {
  const hidden = (state.minImp > 1) + !!state.review + !!state.tone;
  $("filterBadge").hidden = !hidden;
  $("filterBadge").textContent = hidden;
  $("clearAll").hidden = !(hidden || state.cat || state.time !== "all" || state.q.trim());
  $("gotFilter").setAttribute("aria-pressed", state.review === "got");
}
function resetFilters() {
  Object.assign(state, { cat: "", time: "all", q: "", minImp: 1, review: "", tone: "" });
  $("search").value = ""; simById = new Map(); simQuery = "";
  buildChips(); syncControls(); render();
}

// After a filter change while scrolled down the list, bring the top of the results
// back up under the pinned toolbar
function toResults() {
  const top = document.querySelector(".controls").getBoundingClientRect().top + scrollY - $("toolbar").offsetHeight;
  if (scrollY > top) scrollTo({ top });
}

function updateProgress() {
  const got = cards.filter((c) => progress[c.id] === "got").length;
  const pct = cards.length ? (got / cards.length) * 100 : 0;
  $("bar").style.width = got ? `max(4px, ${pct.toFixed(2)}%)` : "0";   // the first card learned always shows
  $("progress").textContent = `${got} / ${cards.length} learned`;
  $("gotFilter").querySelector(".n").textContent = got;
  const due = cards.filter(isDue).length;
  $("dueLink").hidden = !due || state.review === "due";
  $("dueLink").textContent = `${due} due for review`;
  deckHTML();
}

// Grid buttons toggle: pressing the same mark again clears it, unless the card is due for
// review, in which case "Got it" counts as a review and pushes the next one further out
function mark(id, how) {
  const c = byId.get(id);
  if (progress[id] === how && (how === "again" || !(c && isDue(c)))) {
    delete progress[id]; delete srs[id]; saveReview();
  } else review(id, how);
  return progress[id];
}

function applyMarkClass(el, st) {
  el.classList.remove("st-got", "st-again");
  if (st) el.classList.add("st-" + st);
  const b = el.querySelector(".badge-state");
  if (b) b.textContent = st === "got" ? "✓" : st === "again" ? "↻" : "";
  const n = el.querySelector(".next-review");
  if (n) n.textContent = nextReviewText(el.dataset.id);
  const due = st === "got" && isDue(byId.get(el.dataset.id));
  el.classList.toggle("is-due", due);
  if (!due) el.querySelector(".due-pill")?.remove();
}
// Mark a grid card; if a status filter is on, redraw (it may drop out) and keep keyboard focus
function markCard(card, how) {
  applyMarkClass(card, mark(card.dataset.id, how));
  if (!state.review) return;
  const id = card.dataset.id, hadFocus = card.contains(document.activeElement);
  setTimeout(() => {
    render(true);
    if (hadFocus) ($("grid").querySelector(`.card[data-id="${CSS.escape(id)}"]`) || $("grid").querySelector(".card"))?.focus();
  }, 250);
}

// Copy a link that opens this card
async function copyLink(btn, id) {
  const u = new URL(location.href); u.search = ""; u.hash = ""; u.searchParams.set("card", id);
  try { await navigator.clipboard.writeText(u.href); } catch { prompt("Copy this link:", u.href); return; }
  btn.innerHTML = ICON.check; btn.classList.add("copied"); btn.setAttribute("aria-label", "Link copied");
  setTimeout(() => { btn.innerHTML = ICON.link; btn.classList.remove("copied"); btn.setAttribute("aria-label", "Copy a link to this card"); }, 1600);
}

// ---------- events: grid ----------
$("grid").addEventListener("click", (e) => {
  if (e.target.closest("#reset")) return resetFilters();
  if (e.target.closest("#more")) return appendPage();
  const con = e.target.closest("[data-concept]");
  if (con) return openConcept(con.dataset.concept);
  if (e.target.closest('[data-do="study-due"]')) return openStudy(view.filter(isDue));
  const card = e.target.closest(".card");
  if (!card || card.classList.contains("skel") || e.target.closest("a")) return;
  const relBtn = e.target.closest("[data-rel]");
  if (relBtn) {                          // open the related story (and its own related ones) in study mode
    const r = byId.get(relBtn.dataset.rel);
    if (r) openStudy([r, ...(r.related || []).map((id) => byId.get(id)).filter(Boolean)]);
    return;
  }
  const copy = e.target.closest("[data-copy]");
  if (copy) return copyLink(copy, card.dataset.id);
  const btn = e.target.closest("button[data-mark]");
  if (btn) return markCard(card, btn.dataset.mark);
  flipOnly(card);
});
$("grid").addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target.classList.contains("card")) {
    e.preventDefault(); flipOnly(e.target);
  }
});
// Flip a card, and make the face that is turned away unreachable by Tab and screen readers
function flip(card, on = !card.classList.contains("flipped")) {
  if (!card) return;
  card.classList.toggle("flipped", on);
  card.classList.remove("turning"); void card.offsetWidth; card.classList.add("turning");   // replay the lift
  const front = card.querySelector(".front"), back = card.querySelector(".back");
  if (front) front.inert = on;
  if (back) back.inert = !on;
  if (on) fillConcepts(card);
}
// Only one card is flipped at a time: flipping a card turns any other flipped card back to its front
function flipOnly(card) {
  $("grid").querySelectorAll(".card.flipped").forEach((c) => { if (c !== card) flip(c, false); });
  flip(card);
  dismissTip();
}

// ---------- events: controls ----------
$("chips").addEventListener("click", (e) => {
  const chip = e.target.closest(".chip"); if (!chip) return;
  state.cat = chip.dataset.cat;
  document.querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", c === chip));
  pushNext = true; render(); toResults();
});
$("time").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  state.time = b.dataset.v; syncControls(); pushNext = true; render(); toResults();
});
let searchTimer;
$("search").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = e.target.value;
    if (state.semantic) runSemantic(state.q); else { render(); toResults(); }
  }, state.semantic ? 300 : 120);
});
$("importance").addEventListener("change", (e) => { state.minImp = +e.target.value; pushNext = true; render(); toResults(); });
$("review").addEventListener("change", (e) => { state.review = e.target.value; pushNext = true; render(); toResults(); });
$("tone").addEventListener("change", (e) => { state.tone = e.target.value; pushNext = true; render(); toResults(); });
$("sort").addEventListener("change", (e) => { state.sort = e.target.value; pushNext = true; render(); toResults(); });
$("clearAll").addEventListener("click", () => { pushNext = true; resetFilters(); $("search").focus(); });
$("gotFilter").addEventListener("click", () => {      // one-click toggle for Status → Got it
  state.review = state.review === "got" ? "" : "got"; syncControls(); pushNext = true; render(); toResults();
});
$("dueLink").addEventListener("click", () => {
  state.review = "due"; syncControls(); pushNext = true; render(); toResults();
});
// close the filter popover on an outside click or Escape
document.addEventListener("click", (e) => {
  if ($("filterPanel").open && !e.target.closest("#filterPanel")) $("filterPanel").open = false;
});
$("filterPanel").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { $("filterPanel").open = false; $("filterPanel").querySelector("summary").focus(); }
});

$("theme").addEventListener("click", () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === "dark"
    : matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.theme = dark ? "light" : "dark";
  try { localStorage.setItem("theme", root.dataset.theme); } catch {}
});

// ---------- study mode ----------
let si = 0, deck = [];
function openStudy(list) {
  // cards due for review first, then unreviewed ones, then cards not due yet
  const rank = (c) => (isDue(c) ? 0 : !progress[c.id] ? 1 : 2);
  deck = Array.isArray(list) ? list : filtered().slice().sort((a, b) => rank(a) - rank(b));
  if (!deck.length) return;
  si = 0;
  $("studyView").hidden = false;
  document.body.classList.add("studying");
  showStudy("");
}
const studyDone = () => si >= deck.length;
function closeStudy() {
  const u = new URL(location.href);                  // a ?card= link has done its job
  if (u.searchParams.has("card")) { u.searchParams.delete("card"); history.replaceState(null, "", u); }
  $("studyView").hidden = true;
  document.body.classList.remove("studying");
  render();
  $("study").focus();
}
function showStudy(dir) {
  const learned = deck.filter((d) => progress[d.id] === "got").length;
  $("studyBar").style.width = `max(4px, ${((Math.min(si + 1, deck.length) / deck.length) * 100).toFixed(2)}%)`;
  $("studyView").classList.toggle("done", studyDone());
  if (studyDone()) return showStudyDone(learned);
  const c = deck[si];
  $("studyStage").innerHTML = cardHTML(c);
  const el = $("studyStage").firstElementChild;
  if (dir) el.classList.add(dir === "next" ? "slide-l" : "slide-r");
  el.classList.add("deck-" + Math.min(2, deck.length - si - 1));   // how many cards peek out behind
  el.focus({ preventScroll: true });   // so Space flips the card, not a focused button
  $("studyPos").textContent = `Card ${si + 1} of ${deck.length} · ${learned} learned`;
  $("prev").disabled = si === 0;
  $("next").textContent = si === deck.length - 1 ? "Finish" : "Next →";
}
// End of the deck: say how it went and offer the obvious next step
function showStudyDone(learned) {
  const again = deck.filter((d) => progress[d.id] === "again").length;
  const todo = deck.length - learned - again;
  $("studyPos").textContent = `Deck finished · ${deck.length} card${deck.length > 1 ? "s" : ""}`;
  $("studyStage").innerHTML = `<div class="study-done">
    <h3>Deck finished</h3>
    <ul class="tally">
      <li><b>${learned}</b> got it</li>
      <li><b>${again}</b> to review again</li>
      <li><b>${todo}</b> not marked</li>
    </ul>
    <div class="row">
      ${again ? `<button type="button" class="btn primary" data-do="again">Review the ${again} again</button>` : ""}
      <button type="button" class="btn${again ? "" : " primary"}" data-do="restart">Start over</button>
      <button type="button" class="btn" data-do="close">Back to cards</button>
    </div></div>`;
  $("studyStage").querySelector(".btn").focus();
}
function step(d) {
  const n = si + d;
  if (n > deck.length || n < 0) return n > deck.length ? closeStudy() : undefined;
  si = n; showStudy(d > 0 ? "next" : "prev");
}
function studyMark(how) {
  if (studyDone()) return;
  const el = $("studyStage").firstElementChild;
  if (el.classList.contains("leave-got") || el.classList.contains("leave-again")) return;   // already on its way out
  review(deck[si].id, how);
  applyMarkClass(el, how);
  el.classList.add("leave-" + how);   // the marked card leaves the top of the deck
  setTimeout(() => step(1), 220);
}
$("study").addEventListener("click", () => openStudy());
$("studyClose").addEventListener("click", closeStudy);
$("prev").addEventListener("click", () => step(-1));
$("next").addEventListener("click", () => step(1));
$("got").addEventListener("click", () => studyMark("got"));
$("again").addEventListener("click", () => studyMark("again"));
$("studyStage").addEventListener("click", (e) => {
  const con = e.target.closest("[data-concept]");
  if (con) return openConcept(con.dataset.concept);
  const act = e.target.closest(".study-done [data-do]");
  if (act) {
    const what = act.dataset.do;
    if (what === "close") return closeStudy();
    if (what === "again") return openStudy(deck.filter((d) => progress[d.id] === "again"));
    return openStudy(deck);
  }
  const card = e.target.closest(".card"); if (!card || e.target.closest("a")) return;
  const copy = e.target.closest("[data-copy]");
  if (copy) return copyLink(copy, card.dataset.id);
  const relBtn = e.target.closest("[data-rel]");
  if (relBtn) {                       // jump to a related story: insert it right after this card
    const r = byId.get(relBtn.dataset.rel);
    if (r) {
      const cur = deck[si];
      deck = deck.filter((d) => d !== r); si = deck.indexOf(cur);
      deck.splice(si + 1, 0, r); step(1);
    }
    return;
  }
  const btn = e.target.closest("button[data-mark]");
  if (btn) return studyMark(btn.dataset.mark);
  flip(card);
});
// swipe on touch screens
let tx = null, ty = null;
$("studyStage").addEventListener("touchstart", (e) => { tx = e.touches[0].clientX; ty = e.touches[0].clientY; }, { passive: true });
$("studyStage").addEventListener("touchend", (e) => {
  if (tx == null) return;
  const dx = e.changedTouches[0].clientX - tx, dy = e.changedTouches[0].clientY - ty;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
  tx = ty = null;
});

// ---------- keyboard ----------
document.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || "");
  if (!$("conceptView").hidden) {
    if (e.key === "Escape") { e.preventDefault(); closeConcept(); }
    else if (e.key === "Tab") {                       // keep focus inside the panel
      const f = [...$("conceptView").querySelectorAll("button")];
      const i = f.indexOf(document.activeElement);
      e.preventDefault(); f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
    }
    return;
  }
  if (!$("keysView").hidden) {
    if (e.key === "Escape" || e.key === "?") { e.preventDefault(); closeKeys(); }
    else if (e.key === "Tab") { e.preventDefault(); $("keysClose").focus(); }   // keep focus in the dialog
    return;
  }
  if (!$("hypeView").hidden) { if (e.key === "Escape") closeHype(); return; }
  if (!$("askView").hidden) { if (e.key === "Escape") closeAsk(); return; }
  if (!$("pickView").hidden) {
    if (e.key === "Escape") closePick();
    else if (e.key === "ArrowRight") decide(1);
    else if (e.key === "ArrowLeft") decide(-1);
    else if (e.key.toLowerCase() === "z" || e.key === "Backspace") { e.preventDefault(); undo(); }
    else if (e.key === " " || e.key === "Enter") {
      if (document.activeElement?.closest?.(".pick-nav, .study-top, .actions, .pick-done")) return;
      e.preventDefault(); flip(topCard());
    }
    return;
  }
  if (!$("studyView").hidden) {
    if (e.key === "Escape") closeStudy();
    else if (e.key === "ArrowRight") step(1);
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key === " " || e.key === "Enter") {
      if (studyDone() || document.activeElement?.closest?.(".study-nav, .study-top, .actions")) return;
      e.preventDefault(); flip($("studyStage").firstElementChild);
    }
    else if (e.key === "1") studyMark("got");
    else if (e.key === "2") studyMark("again");
    return;
  }
  if (typing) {
    if (e.key === "Escape") {
      const s = $("search");
      if (document.activeElement === s && s.value) { s.value = ""; s.dispatchEvent(new Event("input")); }
      else document.activeElement.blur();
    }
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const card = document.activeElement?.closest?.("#grid .card");
  const move = { ArrowRight: "next", ArrowLeft: "prev", ArrowDown: "down", ArrowUp: "up", l: "next", h: "prev", j: "down", k: "up" }[k];
  if (move && (card || k.length === 1)) {            // arrows only take over once a card has focus
    e.preventDefault(); return moveFocus(move, card);
  }
  if (card && !e.target.closest("a, button:not(.card)")) {
    if (k === "g" || k === "1") return markCard(card, "got");
    if (k === "a" || k === "2") return markCard(card, "again");
    if (k === "o") return window.open(byId.get(card.dataset.id)?.url, "_blank", "noopener");
    if (k === "c") return copyLink(card.querySelector("[data-copy]"), card.dataset.id);
  }
  if (k === "Escape" && card) {
    if (card.classList.contains("flipped")) { flip(card, false); card.focus(); } else card.blur();
    return;
  }
  if (k === "/") { e.preventDefault(); $("search").focus(); }
  else if (k === "?") { e.preventDefault(); openKeys(); }
  else if (k === "s") openStudy();
  else if (k === "p") openPick();
  else if (k === "f") { e.preventDefault(); openHype(); }   // so the "f" isn't typed into the claim box
  else if (k === "q") { e.preventDefault(); openAsk(); }
  else if (k === "b") briefToggle();
});

// ---------- keyboard navigation in the grid ----------
const gridCardEls = () => [...$("grid").querySelectorAll(".card:not(.skel)")];
function focusCard(el) {
  if (!el) return;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: "nearest", behavior: motionOK ? "smooth" : "auto" });
}
function moveFocus(dir, cur) {
  const els = gridCardEls();
  if (!els.length) return;
  if (!cur) {                        // start from the first card below the pinned toolbar
    const top = $("toolbar").getBoundingClientRect().bottom;
    return focusCard(els.find((el) => el.getBoundingClientRect().bottom > top + 40) || els[0]);
  }
  const i = els.indexOf(cur);
  if ((dir === "next" || dir === "down") && i >= els.length - 6 && shown < view.length) {
    appendPage();                    // load the next page before the keyboard runs off the end
    return moveFocus(dir, cur);
  }
  if (dir === "next") return focusCard(els[i + 1]);
  if (dir === "prev") return focusCard(els[i - 1]);
  // up / down: the card in the row above or below whose centre is closest horizontally
  const r = cur.getBoundingClientRect(), cx = r.left + r.width / 2;
  const rows = els.map((el) => ({ el, b: el.getBoundingClientRect() }))
    .filter(({ b }) => (dir === "down" ? b.top >= r.bottom - 1 : b.bottom <= r.top + 1));
  if (!rows.length) return;
  const rowTop = dir === "down" ? Math.min(...rows.map((x) => x.b.top)) : Math.max(...rows.map((x) => x.b.top));
  const row = rows.filter((x) => Math.abs(x.b.top - rowTop) < 2);
  row.sort((a, b) => Math.abs(a.b.left + a.b.width / 2 - cx) - Math.abs(b.b.left + b.b.width / 2 - cx));
  focusCard(row[0].el);
}

// ---------- shortcuts dialog ----------
let keysReturn = null;
function openKeys() {
  keysReturn = document.activeElement;
  $("keysView").hidden = false;
  document.body.classList.add("studying");
  $("keysClose").focus();
}
function closeKeys() {
  $("keysView").hidden = true;
  document.body.classList.remove("studying");
  keysReturn?.focus?.();
}
$("keysClose").addEventListener("click", closeKeys);
$("keysView").addEventListener("click", (e) => { if (e.target === $("keysView")) closeKeys(); });

// ---------- concept explorer ----------
// docs/concepts.json: the technical terms across the cards, merged by the pipeline, each with a
// definition (filled in a few per run) and the cards that mention it
let conceptsById = new Map(), conceptsByCard = new Map(), conceptsLoading = null, conceptReturn = null;
window.conceptsById = conceptsById;
function loadConcepts() {
  conceptsLoading ||= fetch("concepts.json?t=" + Date.now()).then((r) => (r.ok ? r.json() : { concepts: [] }))
    .then((d) => {
      for (const c of d.concepts || []) {
        conceptsById.set(c.id, c);
        for (const id of c.cards) (conceptsByCard.get(id) || conceptsByCard.set(id, []).get(id)).push(c);
      }
      document.querySelectorAll(".card.flipped").forEach(fillConcepts);   // cards flipped while it loaded
    }).catch(() => {});
  return conceptsLoading;
}
// a card's concepts: defined ones first (they're the useful ones to click), then most widely used (at most 4)
const conceptsOf = (id) => (conceptsByCard.get(id) || []).slice()
  .sort((a, b) => !!b.definition - !!a.definition || b.count - a.count).slice(0, 4);
// Until the pipeline has defined a term, show how a story uses it: a full sentence that names it
function usageOf(c) {
  const names = [c.term, ...(c.aliases || [])].filter((n) => n && n.length > 1)
    .map((n) => new RegExp(`(^|[^\\w])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`, "i"));
  let best = null;
  for (const id of c.cards) {
    const x = byId.get(id);
    if (!x) continue;
    for (const s of [x.tldr, ...(x.key_points || []), x.why_it_matters]) {
      if (!s || s.length > 260 || !names.some((re) => re.test(s))) continue;
      const score = (s.length >= 60 ? 1000 : 0) - Math.abs(s.length - 120);   // a full sentence, about 120 chars
      if (!best || score > best.score) best = { s, card: x, score };
    }
  }
  return best;
}
function fillConcepts(card) {
  const slot = card.querySelector(".concepts-slot");
  const list = conceptsOf(card.dataset.id);
  if (!slot || slot.childElementCount || !list.length) return;
  slot.innerHTML = `<h4>Concepts</h4><div class="concepts">${list.map((c) =>
    `<button type="button" data-concept="${esc(c.id)}" title="What is ${esc(c.term)}?">${esc(c.term)}</button>`).join("")}</div>`;
}
const shortDate = (t) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
function openConcept(cid) {
  const c = conceptsById.get(cid);
  if (!c) return;
  if ($("conceptView").hidden) conceptReturn = document.activeElement;
  $("conceptTitle").textContent = c.term;
  $("conceptAlias").hidden = !c.aliases.length;
  $("conceptAlias").textContent = c.aliases.length ? `Also called ${c.aliases.join(", ")}` : "";
  const use = c.definition ? null : usageOf(c);
  $("conceptDef").innerHTML = c.definition ? esc(c.definition)
    : (use ? `<span class="concept-use-label">How it's used</span><q class="concept-use">${esc(use.s)}</q>
        <cite class="concept-use-src">${esc(use.card.source)} · ${esc(ago(use.card.date) || ago(use.card.added))}</cite>` : "")
      + `<span class="concept-pending">Not defined yet. Each pipeline run defines a few more terms, the most-mentioned first.</span>`;
  $("conceptDef").classList.toggle("pending", !c.definition);
  $("conceptMeta").textContent = `In ${c.count} card${c.count > 1 ? "s" : ""} · first seen ${shortDate(c.first_seen)}, latest ${shortDate(c.last_seen)}`;
  $("conceptCards").innerHTML = c.cards.slice(0, 8).map((id) => byId.get(id)).filter(Boolean).map((x) =>
    `<button type="button" data-card="${esc(x.id)}" style="--c:var(--c-${x._cat})"><span>${esc(x.headline)}</span><small>${esc(x.source)} · ${esc(ago(x.date) || ago(x.added))}</small></button>`).join("");
  $("conceptView").querySelector('[data-do="study-concept"]').textContent = `Study all ${c.count}`;
  $("conceptView").hidden = false;
  document.body.classList.add("studying");
  const u = new URL(location.href); u.searchParams.set("concept", cid); history.replaceState(null, "", u);
  $("conceptClose").focus();
}
function closeConcept() {
  $("conceptView").hidden = true;
  if ($("studyView").hidden) document.body.classList.remove("studying");
  const u = new URL(location.href); u.searchParams.delete("concept"); history.replaceState(null, "", u);
  conceptReturn?.focus?.();
}
function studyConcept(c, startId) {
  const list = c.cards.map((id) => byId.get(id)).filter(Boolean);
  const i = Math.max(0, list.findIndex((x) => x.id === startId));
  closeConcept();
  openStudy([...list.slice(i), ...list.slice(0, i)]);
}
$("conceptClose").addEventListener("click", closeConcept);
$("conceptView").addEventListener("click", (e) => {
  if (e.target === $("conceptView")) return closeConcept();
  const c = conceptsById.get(new URL(location.href).searchParams.get("concept"));
  if (!c) return;
  const one = e.target.closest("[data-card]");
  if (one) return studyConcept(c, one.dataset.card);
  if (e.target.closest('[data-do="study-concept"]')) studyConcept(c);
});

// ---------- pick mode: swipe right = keep, left = skip ----------
let pdeck = [], pi = 0, phist = [];
const topCard = () => $("pickStage").querySelector(".card.top");

function openPick() {
  if (!$("studyView").hidden) return;
  pdeck = filtered({ ignorePicked: true }).filter((c) => !picks[c.id]);
  pi = 0; phist = [];
  $("pickView").hidden = false;
  document.body.classList.add("studying");
  renderPick();
}
function closePick() {
  $("pickView").hidden = true;
  document.body.classList.remove("studying");
  render();
  $("pick").focus();
}
const keptCount = () => Object.values(picks).filter((v) => v === "keep").length;

function renderPick() {
  const stage = $("pickStage");
  $("pickUndo").disabled = !phist.length;
  if (pi >= pdeck.length) {
    const n = keptCount();
    const pool = filtered({ ignorePicked: true }).length;
    $("pickPos").textContent = `♥ ${n} kept`;
    $("pickSkip").disabled = $("pickKeep").disabled = true;
    stage.innerHTML = `<div class="pick-done">
      <div class="big">${n ? ICON.party : ICON.stack}</div>
      <h3>${pdeck.length ? "All done!" : "You've already sorted these"}</h3>
      <p class="muted">${n ? `You've kept <b>${n}</b> card${n > 1 ? "s" : ""} to study.` : "You haven't kept any cards yet."}
        ${pool ? `(${pool} card${pool > 1 ? "s" : ""} match your current filters.)` : ""}</p>
      <div class="row">
        ${n ? `<button type="button" class="btn primary" data-do="study">▶ Study my picks</button>
               <button type="button" class="btn" data-do="show">See my picks</button>` : ""}
        <button type="button" class="btn" data-do="restart">↺ Sort again</button>
      </div></div>`;
    stage.querySelector(".pick-done .btn")?.focus();
    return;
  }
  $("pickSkip").disabled = $("pickKeep").disabled = false;
  $("pickPos").textContent = `${pi + 1} of ${pdeck.length} · ♥ ${keptCount()} kept`;
  const layers = pdeck.slice(pi, pi + 3);
  stage.innerHTML = layers.map((c, i) => cardHTML(c)
      .replace('class="card', `class="card ${["top", "under", "under2"][i]}`)
      .replace('<div class="inner">', i === 0
        ? '<span class="stamp keep">KEEP</span><span class="stamp skip">SKIP</span><div class="inner">'
        : '<div class="inner">'))
    .reverse().join("");          // top card last so it sits on top
  const el = topCard();
  el.setAttribute("aria-label", el.getAttribute("aria-label").replace("Press Enter to flip.", "Right arrow keeps, left arrow skips."));
  el.focus({ preventScroll: true });
}

function decide(dir) {
  const el = topCard();
  if (!el || el.dataset.gone) return;
  el.dataset.gone = "1";
  const c = pdeck[pi];
  picks[c.id] = dir > 0 ? "keep" : "skip";
  store.set("picks", picks);
  phist.push(c.id);
  el.style.transform = `translateX(${dir * 140}%) rotate(${dir * 24}deg)`;
  el.style.opacity = "0";
  el.querySelector(`.stamp.${dir > 0 ? "keep" : "skip"}`).style.opacity = "1";
  setTimeout(() => { pi++; renderPick(); }, 260);
}
function undo() {
  if (!phist.length) return;
  delete picks[phist.pop()];
  store.set("picks", picks);
  pi = Math.max(0, pi - 1);
  renderPick();
}

// drag / swipe (mouse and touch via pointer events)
let drag = null;
$("pickStage").addEventListener("pointerdown", (e) => {
  const el = e.target.closest(".card.top");
  if (!el || el.dataset.gone || e.target.closest("a, button") || e.button > 0) return;
  drag = { el, x: e.clientX, y: e.clientY, dx: 0, dy: 0 };
  el.classList.add("dragging");
  el.setPointerCapture(e.pointerId);
});
$("pickStage").addEventListener("pointermove", (e) => {
  if (!drag) return;
  drag.dx = e.clientX - drag.x; drag.dy = e.clientY - drag.y;
  drag.el.style.transform = `translate(${drag.dx}px, ${drag.dy * 0.25}px) rotate(${drag.dx / 16}deg)`;
  const k = Math.min(1, Math.abs(drag.dx) / 110);
  drag.el.querySelector(".stamp.keep").style.opacity = drag.dx > 0 ? k : 0;
  drag.el.querySelector(".stamp.skip").style.opacity = drag.dx < 0 ? k : 0;
});
function endDrag() {
  if (!drag) return;
  const { el, dx, dy } = drag; drag = null;
  el.classList.remove("dragging");
  if (Math.abs(dx) > 110) return decide(dx > 0 ? 1 : -1);
  el.style.transform = "";
  el.querySelectorAll(".stamp").forEach((s) => (s.style.opacity = 0));
  if (Math.abs(dx) < 6 && Math.abs(dy) < 6) flip(el);   // a tap flips
}
$("pickStage").addEventListener("pointerup", endDrag);
$("pickStage").addEventListener("pointercancel", endDrag);

$("pickStage").addEventListener("click", (e) => {
  const act = e.target.closest("[data-do]");
  if (act) {
    const what = act.dataset.do;
    if (what === "restart") {
      filtered({ ignorePicked: true }).forEach((c) => delete picks[c.id]);
      store.set("picks", picks);
      return openPick();
    }
    state.review = "picked";
    closePick(); syncControls(); render();
    if (what === "study") openStudy();
    return;
  }
  const copy = e.target.closest("[data-copy]");
  if (copy) return copyLink(copy, copy.closest(".card").dataset.id);
  const btn = e.target.closest("button[data-mark]");
  if (btn) { const card = btn.closest(".card"); applyMarkClass(card, mark(card.dataset.id, btn.dataset.mark)); }
});
$("pick").addEventListener("click", openPick);
$("pickClose").addEventListener("click", closePick);
$("pickKeep").addEventListener("click", () => decide(1));
$("pickSkip").addEventListener("click", () => decide(-1));
$("pickUndo").addEventListener("click", undo);


// ---------- AI search by meaning (same MiniLM encoder as the pipeline, running in your browser) ----------
const SIM_MIN = 0.36;   // below this, a card is not really about your query
let encoder = null, encLoading = null, vecIds = [], vecs = null, dim = 384;
let simById = new Map(), simQuery = "";
const semanticOn = () => state.semantic && state.q.trim() && simQuery === state.q.trim() && simById.size > 0;
const setSemStatus = (t) => { $("semStatus").textContent = t; $("semStatus").hidden = !t; };
const SEM_LOADING = "Loading the AI search model (about 23 MB, first time only)…";
function syncSem() {
  if (encLoading && !encoder) setSemStatus(state.semantic ? SEM_LOADING : "");   // it keeps loading in the background either way
  $("semToggle").classList.toggle("on", !!state.semantic);
  $("semToggle").setAttribute("aria-pressed", state.semantic ? "true" : "false");
  $("kwToggle").setAttribute("aria-pressed", state.semantic ? "false" : "true");
  $("search").placeholder = state.semantic ? "Describe a topic… e.g. “cheaper AI chips”, “AI in medicine”"
    : "Search headlines, companies, tags…";
}
// The stored card embeddings (no model needed): one 384-number "meaning" vector per card
let vecLoading = null, rowById = new Map();
function loadVectors() {
  if (!vecLoading) {
    vecLoading = fetch("embeddings.json?t=" + Date.now()).then((r) => r.json()).then((emb) => {
      vecIds = emb.ids || []; dim = emb.dim || 384;
      const raw = Uint8Array.from(atob(emb.vecs || ""), (ch) => ch.charCodeAt(0));
      const q8 = new Int8Array(raw.buffer);
      vecs = new Float32Array(q8.length);
      for (let r = 0; r < vecIds.length; r++) {          // int8 -> float, re-normalize each row
        let n = 0;
        for (let k = 0; k < dim; k++) { const v = q8[r * dim + k] / 127; vecs[r * dim + k] = v; n += v * v; }
        n = Math.sqrt(n) || 1;
        for (let k = 0; k < dim; k++) vecs[r * dim + k] /= n;
      }
      rowById = new Map(vecIds.map((id, r) => [id, r]));
      return emb;
    }).catch((e) => { vecLoading = null; throw e; });
  }
  return vecLoading;
}

// ---------- "For you": unmarked cards most like the ones you marked "Got it" or kept ----------
const FOR_YOU_MIN = 0.3;      // below this, a card isn't really like anything you chose
let forYou = null, forYouKey = "";
const likedIds = () => cards.filter((c) => progress[c.id] === "got" || picks[c.id] === "keep").map((c) => c.id);
function forYouScores() {     // id -> { score, likeId }; recomputed only when your choices change
  if (!vecs) return null;
  const liked = likedIds().filter((id) => rowById.has(id));
  const key = liked.join();
  if (key === forYouKey && forYou) return forYou;
  forYou = new Map(); forYouKey = key;
  for (const c of cards) {
    if (progress[c.id] || picks[c.id] === "keep" || !rowById.has(c.id)) continue;
    const o = rowById.get(c.id) * dim;
    let best = -1, likeId = "";
    for (const id of liked) {
      const l = rowById.get(id) * dim;
      let d = 0;
      for (let k = 0; k < dim; k++) d += vecs[o + k] * vecs[l + k];
      if (d > best) { best = d; likeId = id; }
    }
    if (best >= FOR_YOU_MIN) forYou.set(c.id, { score: best, likeId });
  }
  return forYou;
}

// transformers.js, shared by search and the fact checker. Models are looked up in ./models/ first
// (the fine-tuned hype detector lives there), then on the Hugging Face hub.
let tfLib = null;
// Model downloads, so loading screens can say how far along they are (file -> bytes loaded / total)
const downloads = new Map(), downloadWatchers = new Set();
const mb = (b) => Math.max(1, Math.round(b / 1e6));
function trackDownload(p) {
  const key = `${p.name}/${p.file}`;
  if (p.status === "progress" && p.total) downloads.set(key, { loaded: p.loaded, total: p.total });
  else if (p.status === "done" && downloads.has(key)) downloads.get(key).loaded = downloads.get(key).total;
  else return;
  let loaded = 0, total = 0;
  downloads.forEach((d) => { loaded += d.loaded; total += d.total; });
  downloadWatchers.forEach((f) => f(loaded, total));
}
function loadTransformers() {
  if (!tfLib) {
    tfLib = import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1").then((lib) => {
      lib.env.allowLocalModels = true;
      lib.env.localModelPath = new URL("models/", location.href).href;
      return lib;
    }).catch((e) => { tfLib = null; throw e; });
  }
  return tfLib;
}

function ensureEncoder() {
  if (encoder) return Promise.resolve(encoder);
  if (!encLoading) {
    encLoading = (async () => {
      setSemStatus(SEM_LOADING);
      const [lib, emb] = await Promise.all([loadTransformers(), loadVectors()]);
      const watch = (l, t) => { if (state.semantic && !encoder) setSemStatus(`Loading the AI search model (first time only): ${mb(l)} of ${mb(t)} MB…`); };
      downloadWatchers.add(watch);
      encoder = await lib.pipeline("feature-extraction", emb.browser_model || "Xenova/all-MiniLM-L6-v2",
        { dtype: "q8", progress_callback: trackDownload }).finally(() => downloadWatchers.delete(watch));
      setSemStatus("");
      return encoder;
    })().catch((e) => {
      console.warn("semantic search unavailable", e);
      encLoading = null; state.semantic = false; syncSem();
      setSemStatus("Couldn't load AI search right now. Using keyword search.");
      setTimeout(() => setSemStatus(""), 5000);
      throw e;
    });
  }
  return encLoading;
}
async function runSemantic(q) {
  q = q.trim();
  if (!q) { simById = new Map(); simQuery = ""; render(); return; }
  try { await ensureEncoder(); } catch { render(); return; }
  const out = await encoder(q, { pooling: "mean", normalize: true });
  const qv = out.data;
  const m = new Map();
  for (let r = 0; r < vecIds.length; r++) {
    let d = 0; const o = r * dim;
    for (let k = 0; k < dim; k++) d += vecs[o + k] * qv[k];
    m.set(vecIds[r], d);
  }
  if (state.q.trim() !== q || !state.semantic) return;   // user typed more meanwhile
  simById = m; simQuery = q; render();
}
// Desktop shows two tabs (Keywords | AI search); phones show one AI-search toggle
const searchTabs = () => $("kwToggle").offsetParent !== null;
$("kwToggle").addEventListener("click", () => {
  if (state.semantic) { state.semantic = false; syncSem(); render(); }
  $("search").focus();
});
$("semToggle").addEventListener("click", () => {
  if (searchTabs() && state.semantic) return $("search").focus();
  state.semantic = !state.semantic; syncSem();
  if (state.semantic) { ensureEncoder().catch(() => {}); runSemantic(state.q); } else render();
  $("search").focus();
});


const motionOK = !matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---------- cascade in: cards rise into view as you scroll ----------
const io = motionOK && "IntersectionObserver" in window
  ? new IntersectionObserver((entries) => entries.forEach((en) => {
      if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); }
    }), { rootMargin: "0px 0px -30px 0px" })
  : null;
function observeCards() {
  if (!io) { $("grid").querySelectorAll(".card.pre").forEach((c) => c.classList.remove("pre")); return; }
  let k = 0;
  $("grid").querySelectorAll(".card.pre:not(.watched)").forEach((c) => {
    c.classList.add("watched");
    c.style.setProperty("--d", (k++ % 6) * 55 + "ms");
    io.observe(c);
  });
  // safety net: never leave a card invisible if the observer or animations don't run
  clearTimeout(observeCards.t);
  observeCards.t = setTimeout(() => {
    $("grid").querySelectorAll(".card.pre:not(.in)").forEach((c) => {
      const r = c.getBoundingClientRect();
      if (r.top < innerHeight && r.bottom > 0) c.classList.remove("pre", "watched");
    });
  }, 2000);
}
$("grid").addEventListener("animationend", (e) => {
  if (e.target.classList?.contains("in")) e.target.classList.remove("pre", "in", "watched");
});

load();


// ---------- Fact check: retrieve evidence (MiniLM) -> verify it (NLI Transformer) -> verdict, plus a hype score ----------
// Same rules and thresholds as eval/factcheck_eval.py, where they are measured.
const NLI_MODEL = "Xenova/nli-deberta-v3-xsmall";
const FC = { topK: 5, minSim: 0.36, pMin: 0.5, contraCardSim: 0.36, contraSim: 0.4, contraOverlap: 0.5 };
const FC_STOP = new Set(("a an the of to in on for and or with by from at as is are was were be been its it this that these those " +
  "than over into new up out via per vs").split(" "));
const fcWords = (t) => new Set((String(t).toLowerCase().replace(/‑/g, "-").match(/[a-z0-9$.%]+/g) || [])
  .filter((w) => w.length > 1 && !FC_STOP.has(w)));
function overlap(claim, sentence) {          // share of the claim's words that the sentence also uses
  const w = fcWords(claim), s = fcWords(sentence);
  let n = 0; w.forEach((x) => { if (s.has(x)) n++; });
  return w.size ? n / w.size : 0;
}
// numbers with a unit ("$81.3 billion", "12×"); a different number in the same unit is a contradiction
const QUNIT = { b: "billion", bn: "billion", m: "million", k: "thousand", x: "x", "×": "x", times: "x", percent: "%",
  tokens: "token", parameters: "parameter", gpus: "gpu", seconds: "second" };
const QRE = /(\$)?(\d[\d,]*(?:\.\d+)?)\s?(billion|million|trillion|thousand|bn|b|m|k|%|x|×|times|percent|tokens?|parameters?|gpus?|seconds?)?(?![\w.])/gi;
function quantities(t) {
  const out = [];
  for (const m of String(t).replace(/‑/g, "-").matchAll(QRE)) {
    let u = (m[3] || "").toLowerCase(); u = QUNIT[u] || u;
    if (m[1] || u) out.push([parseFloat(m[2].replace(/,/g, "")), (m[1] || "") + u]);
  }
  return out;
}
function numberConflict(claim, sentence) {
  const sq = quantities(sentence);
  return quantities(claim).some(([v, u]) => {
    const same = sq.filter(([, y]) => y === u).map(([x]) => x);
    return same.length && !same.some((x) => Math.abs(x - v) <= 0.01 * Math.max(Math.abs(v), 1e-9));
  });
}
// a sentence may contradict the claim only if it is about the same thing (MNLI models call unrelated text "contradiction")
const canContradict = (e, claim) => e.sim >= FC.contraCardSim && e.ssim >= FC.contraSim && overlap(claim, e.sentence) >= FC.contraOverlap;
let hypeClf = null, nli = null, fcLoading = null, fcSeq = 0;
const fcStatus = (t) => { $("hypeStatus").textContent = t; };
function ensureChecker() {
  if (hypeClf && nli && encoder) return Promise.resolve();
  if (!fcLoading) {
    fcLoading = (async () => {
      fcStatus("Loading three AI models: search encoder, fact checker and hype detector (about 130 MB, first time only)…");
      const bar = $("fcProgress");
      const watch = (l, t) => {
        bar.hidden = false; bar.style.setProperty("--p", Math.min(100, (l / t) * 100).toFixed(1) + "%");
        fcStatus(`Downloading the fact-check models (first time only): ${mb(l)} of ${mb(t)} MB…`);
      };
      downloadWatchers.add(watch);
      const opts = { dtype: "q8", progress_callback: trackDownload };
      const lib = await loadTransformers();
      const [, clf, tok, model] = await Promise.all([
        ensureEncoder(),
        lib.pipeline("text-classification", "hype-minilm", opts),
        lib.AutoTokenizer.from_pretrained(NLI_MODEL, { progress_callback: trackDownload }),
        lib.AutoModelForSequenceClassification.from_pretrained(NLI_MODEL, opts),
      ]).finally(() => { downloadWatchers.delete(watch); bar.hidden = true; });
      hypeClf = clf; nli = { tok, model, labels: model.config.id2label };
      fcStatus("Models ready · everything runs on your device.");
    })().catch((e) => {
      console.warn("fact checker unavailable", e);
      fcLoading = null;
      fcStatus("Couldn't load the models. Check your connection and try again.");
      throw e;
    });
  }
  return fcLoading;
}
async function embedTexts(texts) {
  const out = await encoder(texts, { pooling: "mean", normalize: true });
  const d = out.dims[1];
  return texts.map((_, i) => out.data.subarray(i * d, (i + 1) * d));
}
const dot = (a, b) => { let s = 0; for (let k = 0; k < a.length; k++) s += a[k] * b[k]; return s; };
async function nliBatch(premises, claim) {
  const enc = nli.tok(premises, { text_pair: premises.map(() => claim), padding: true, truncation: true, max_length: 256 });
  const { logits } = await nli.model(enc);
  const [n, k] = logits.dims, L = logits.data, out = [];
  for (let i = 0; i < n; i++) {
    const row = Array.from(L.slice(i * k, (i + 1) * k)), m = Math.max(...row);
    const e = row.map((x) => Math.exp(x - m)), s = e.reduce((a, b) => a + b, 0);
    const p = {}; e.forEach((x, j) => { p[String(nli.labels[j]).toLowerCase()] = x / s; });
    out.push(p);
  }
  return out;
}
function sentencesOf(c) { return [c.headline, c.tldr, ...(c.key_points || [])].filter(Boolean); }
async function factCheck(claim) {
  // 1) retrieve: the most similar cards from trusted outlets
  const [qv] = await embedTexts([claim]);
  const sims = vecIds.map((id, r) => [id, dot(vecs.subarray(r * dim, (r + 1) * dim), qv)]);
  const hits = sims.filter(([, s]) => s >= FC.minSim).sort((a, b) => b[1] - a[1]).slice(0, FC.topK)
    .map(([id, s]) => ({ card: byId.get(id), sim: s })).filter((h) => h.card);
  // 2) verify: NLI on every (sentence, claim) pair
  const ev = [];
  hits.forEach((h) => sentencesOf(h.card).forEach((s) => ev.push({ card: h.card, sim: h.sim, sentence: s })));
  if (ev.length) {
    const [probs, svecs] = await Promise.all([nliBatch(ev.map((e) => e.sentence), claim), embedTexts(ev.map((e) => e.sentence))]);
    ev.forEach((e, i) => Object.assign(e, probs[i], { ssim: dot(svecs[i], qv) }));
  }
  // 3) verdict
  let best = null, verdict = "unverified";
  const be = ev.reduce((a, e) => (!a || e.entailment > a.entailment ? e : a), null);
  if (be && be.entailment >= FC.pMin) { verdict = "supported"; best = be; }
  else {
    const bc = ev.filter((e) => canContradict(e, claim))
      .reduce((a, e) => (!a || e.contradiction > a.contradiction ? e : a), null);
    if (bc && bc.contradiction >= FC.pMin) { verdict = "contradicted"; best = bc; }
    else {                                                 // rule: same thing, different number
      const bn = ev.filter((e) => canContradict(e, claim) && numberConflict(claim, e.sentence))
        .reduce((a, e) => (!a || overlap(claim, e.sentence) > overlap(claim, a.sentence) ? e : a), null);
      if (bn) { verdict = "contradicted"; best = bn; best.byNumber = true; }
    }
  }
  return { verdict, best, hits, ev };
}
async function hypeScore(text) {
  const out = await hypeClf(text, { top_k: 2 });
  return (out.find((o) => o.label === "hype") || { score: 0 }).score;
}
function fcExamples() {
  // a real fact from the deck, and the same fact with its number changed (should be caught as a contradiction)
  const ex = [];
  const NUMRE = /(\$?)(\d+(?:\.\d+)?)(\s?(?:billion|million|%|B|M))/i;
  const top = cards.filter((c) => !c.no_llm).slice().sort((a, b) => (b.importance || 1) - (a.importance || 1) || ts(b.added) - ts(a.added));
  for (const c of top) {
    const kp = (c.key_points || []).find((k) => NUMRE.test(k) && (c.companies || []).some((x) => k.includes(x)) && k.length < 110);
    if (!kp) continue;
    const m = NUMRE.exec(kp), v = parseFloat(m[2]);
    const nv = v >= 50 ? Math.round(v / 8) : Math.round(v * 6 * 10) / 10;
    ex.push(["True", kp], ["Wrong number", kp.slice(0, m.index) + m[1] + nv + m[3] + kp.slice(m.index + m[0].length)]);
    break;
  }
  ex.push(["Made up", "Apple acquires OpenAI for $500 billion"], ["Clickbait", "You Won't Believe What This New AI Model Can Do"]);
  return ex;
}
const VERDICT = {
  supported: ["✓", "Supported by trusted sources", "A story in the deck states this."],
  contradicted: ["✕", "Contradicted by trusted sources", "A story about the same thing says something different."],
  unverified: ["?", "Not found in trusted sources", "No story in the last 14 days of coverage backs this up."],
};
async function runCheck() {
  const text = $("hypeInput").value.trim();
  const seq = ++fcSeq;
  if (!text) { $("hypeResult").hidden = true; $("fcResult").hidden = true; return; }
  $("fcGo").disabled = true;
  try {
    await ensureChecker();
    fcStatus("Checking…");
    const t = performance.now();
    const [fc, p] = await Promise.all([factCheck(text), hypeScore(text)]);
    if (seq !== fcSeq) return;                                  // a newer check started meanwhile
    const [icon, title, sub] = VERDICT[fc.verdict];
    const b = fc.best;
    $("fcResult").hidden = false;
    $("fcResult").className = "fc-result v-" + fc.verdict;
    $("fcResult").innerHTML = `<div class="fc-verdict"><span class="fc-icon" aria-hidden="true">${icon}</span>
        <div><b>${title}</b><span>${sub}${fc.verdict === "unverified" && p >= HYPE_MIN ? " It is also written like clickbait, so be extra careful." : ""}</span></div></div>
      ${b ? `<blockquote class="fc-quote">“${esc(b.sentence)}”<cite>${esc(b.card.source)} · ${esc(ago(b.card.date) || ago(b.card.added))} ·
        ${b.byNumber ? "different number" : `${pct(fc.verdict === "supported" ? b.entailment : b.contradiction)} ${fc.verdict === "supported" ? "entailment" : "contradiction"}`}</cite></blockquote>` : ""}
      ${fc.hits.length ? `<p class="fc-h">Closest stories checked</p><ul class="fc-ev">${fc.hits.map((h) => {
        const mine = fc.ev.filter((e) => e.card === h.card);
        const e = Math.max(0, ...mine.map((x) => x.entailment)), c = Math.max(0, ...mine.filter((x) => canContradict(x, text)).map((x) => x.contradiction));
        const num = mine.some((x) => canContradict(x, text) && numberConflict(text, x.sentence));
        const tag = e >= FC.pMin ? ["sup", "supports"] : c >= FC.pMin || num ? ["con", "contradicts"] : ["neu", "doesn't say"];
        return `<li><button type="button" data-fc-open="${esc(h.card.id)}" style="--c:var(--c-${h.card._cat})">${esc(h.card.headline)}</button>
          <span class="fc-tag ${tag[0]}">${tag[1]}</span><small class="muted">${esc(h.card.source)} · ${Math.round(h.sim * 100)}% similar</small></li>`;
      }).join("")}</ul>` : `<p class="muted fc-none">No story in the deck is close enough to this claim to check it against.</p>`}`;
    const isHype = p >= HYPE_MIN, r = $("hypeResult");
    r.hidden = false;
    r.classList.toggle("is-hype", isHype);
    r.style.setProperty("--p", (p * 100).toFixed(1) + "%");
    $("hypePct").textContent = pct(p);
    $("hypeLabel").textContent = "Hype: " + (isHype ? (p > 0.9 ? "pure clickbait" : "reads as hype") : (p < 0.1 ? "plain news" : "mostly neutral"));
    fcStatus(`Checked against ${fc.hits.length} ${fc.hits.length === 1 ? "story" : "stories"} (${fc.ev.length} sentences) in ${Math.round(performance.now() - t)} ms on your device.`);
  } catch (e) {
    console.warn(e);
  } finally {
    if (seq === fcSeq) $("fcGo").disabled = false;
  }
}
function hypeDeckSummary() {
  const scored = cards.filter((c) => c.hype);
  if (!scored.length) return "";
  const n = scored.filter((c) => hypeOf(c) >= HYPE_MIN).length;
  return `Hype in this deck: <b>${n}</b> of ${scored.length} cards (${pct(n / scored.length)}) read as hype.` +
    (n ? ` <button type="button" class="linkbtn" id="hypeShow">Show them →</button>` : "");
}
function openHype() {
  $("hypeView").hidden = false; document.body.classList.add("studying");
  $("hypeDeck").innerHTML = hypeDeckSummary();
  $("hypeExamples").innerHTML = fcExamples().map(([label, x]) =>
    `<button type="button" class="fc-example" data-example="${esc(x)}"><b>${esc(label)}</b>${esc(x)}</button>`).join("");
  $("hypeInput").focus();
  ensureChecker().catch(() => {});
}
function closeHype() { $("hypeView").hidden = true; document.body.classList.remove("studying"); $("hypeOpen").focus(); }
$("hypeOpen").addEventListener("click", openHype);
// pointing at the button is a strong hint the checker is next: start the download then
for (const ev of ["pointerenter", "focus"]) $("hypeOpen").addEventListener(ev, () => ensureChecker().catch(() => {}), { once: true });
$("hypeClose").addEventListener("click", closeHype);
$("fcGo").addEventListener("click", runCheck);
$("hypeInput").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); runCheck(); } });
$("hypeView").addEventListener("click", (e) => {
  if (e.target === $("hypeView")) return closeHype();
  if (e.target.id === "hypeShow") {
    closeHype(); state.tone = "hype"; pushNext = true; syncControls(); render(); toResults();
    return;
  }
  const ex = e.target.closest("[data-example]");
  if (ex) { $("hypeInput").value = ex.dataset.example; return runCheck(); }
  const open = e.target.closest("[data-fc-open]");
  if (open) {                                     // open the story (and its related ones) in study mode
    const c = byId.get(open.dataset.fcOpen);
    closeHype();
    if (c) openStudy([c, ...(c.related || []).map((id) => byId.get(id)).filter(Boolean)]);
  }
});


// ---------- Ask the news: retrieve cards (date + company filters, MiniLM by meaning) -> LLM answer that cites them ----------
// The LLM is Groq's gpt-oss-120b (the model that writes the cards), called from the browser with the visitor's own key.
// Without a key the answer is the most relevant line from each of the top cards, quoted.
const ASK = {
  k: 6, minSim: 0.25, quotes: 3,
  models: ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "openai/gpt-oss-20b"],   // next one on 404 / 429 / 5xx
  url: "https://api.groq.com/openai/v1/chat/completions",
};
// [pattern, from, to (age since the latest update), label]; counted from the latest update like the time filters
const ASK_TIME = [
  [/\b(today|last 24 hours|past day)\b/i, 0, DAY, "from the latest day"],
  [/\byesterday\b/i, DAY, 2 * DAY, "from the day before"],
  [/\b(this|past|last) week\b|\blast (7|seven) days\b/i, 0, 7 * DAY, "from this week"],
];
// question words -> categories that get a small boost (they don't filter: "release" can be a product or a model)
const ASK_CATS = [
  [/\b(releas\w*|launch\w*|unveil\w*|announc\w*|ship\w*|new models?)\b/i, ["model_release", "product", "open_source"]],
  [/\b(fund\w*|rais\w*|invest\w*|valuation|round)\b/i, ["funding"]],
  [/\b(acqui\w*|buys?|bought|merg\w*)\b/i, ["acquisition"]],
  [/\b(laws?|regulat\w*|polic\w*|govern\w*|bans?|courts?|lawsuits?|congress|senate)\b/i, ["policy"]],
  [/\b(chips?|gpus?|hardware|data ?cent\w*)\b/i, ["hardware"]],
  [/\b(papers?|research\w*|stud(y|ies)|arxiv)\b/i, ["paper"]],
  [/\bopen[- ]?(source|weights?)\b/i, ["open_source"]],
];
const ASK_STOP = new Set("what which who whom whose when where why how did does do done has have had any about there tell me us happened happening new news latest recent recently week today yesterday".split(" "));
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
let askCompanyList = null;
const askCompanies = () => (askCompanyList ||= [...new Set(cards.flatMap((c) => c.companies || [])
  .map((s) => s.toLowerCase().trim()).filter((s) => s.length > 1))]);

async function askRetrieve(q) {
  const ref = latestAdded || Date.now(), lower = q.toLowerCase();
  let pool = cards.filter((c) => !c.no_llm);
  const applied = [];
  const time = ASK_TIME.find(([re]) => re.test(q));
  if (time) {
    const p = pool.filter((c) => { const age = ref - ts(c.added); return age >= time[1] && age < time[2]; });
    if (p.length) { pool = p; applied.push(time[3]); }
  }
  const names = askCompanies().filter((n) => new RegExp(`(^|[^a-z0-9])${reEsc(n)}([^a-z0-9]|$)`).test(lower));
  if (names.length) {
    const p = pool.filter((c) => names.some((n) => (c.companies || []).some((x) => x.toLowerCase() === n) || c._text.includes(n)));
    if (p.length) {
      pool = p;
      const shown = names.filter((n) => !names.some((m) => m !== n && m.includes(n)));   // "google deepmind", not also "google"
      applied.push("about " + shown.map((n) => (cards.flatMap((c) => c.companies || []).find((x) => x.toLowerCase() === n) || n)).join(" / "));
    }
  }
  const cats = new Set(ASK_CATS.filter(([re]) => re.test(q)).flatMap(([, c]) => c));
  // meaning: the same MiniLM encoder as AI search; if it can't load, fall back to shared words
  let qv = null;
  try {
    await ensureEncoder();
    [qv] = await embedTexts([q]);
  } catch { qv = null; }
  const words = [...fcWords(q)].filter((w) => !ASK_STOP.has(w));
  const kw = (c) => (words.length ? words.filter((w) => c._text.includes(w)).length / words.length : 0) * 0.6;
  const scored = pool.map((c) => {
    const r = rowById.get(c.id);
    const sim = qv && r != null ? dot(vecs.subarray(r * dim, (r + 1) * dim), qv) : kw(c);
    return { card: c, sim, score: sim + (cats.has(c._cat) ? 0.08 : 0) + 0.02 * (c.importance || 1) };
  }).sort((a, b) => b.score - a.score);
  // once a date or company has narrowed the deck, its best cards are the answer; otherwise they must be close in meaning
  const hits = (applied.length ? scored : scored.filter((h) => h.sim >= (qv ? ASK.minSim : 0.2))).slice(0, ASK.k);
  applied.push(qv ? `${hits.length} closest by meaning` : `${hits.length} best keyword matches`);
  return { hits, qv, applied };
}

const isoDay = (c) => new Date(ts(c.date) || ts(c.added)).toISOString().slice(0, 10);
function askMessages(q, hits) {
  const ctx = hits.map((h, i) => {
    const c = h.card;
    return `[${i + 1}] ${c.headline} (${c.source}, ${isoDay(c)})\nTL;DR: ${c.tldr}\nKey points: ${(c.key_points || []).join(" | ")}`;
  }).join("\n\n");
  return [
    { role: "system", content: `You answer questions about recent AI news using ONLY the numbered news cards given.
Rules:
- At most 4 short sentences, under 110 words. Plain text: no markdown, no lists, no headings.
- End every sentence with the numbers of the cards it uses, in square brackets, like [1] or [2][4].
- Use only facts stated in the cards. Never add facts, numbers or dates from your own knowledge.
- If the cards don't answer the question, reply exactly: The deck doesn't cover that.
- Don't talk about "the cards" or "the sources"; just state what happened.` },
    { role: "user", content: `Latest update: ${new Date(latestAdded || Date.now()).toISOString().slice(0, 10)}\n\nCARDS:\n${ctx}\n\nQUESTION: ${q}` },
  ];
}
class AskError extends Error {}
async function askGroq(messages, key) {
  let last = "";
  for (const model of ASK.models) {
    let r;
    try {
      r = await fetch(ASK.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages, temperature: 0.2, max_completion_tokens: 1024,
          ...(model.includes("gpt-oss") ? { reasoning_effort: "low" } : {}) }),   // fewer thinking tokens, as in the pipeline
      });
    } catch { throw new AskError("Couldn't reach Groq. Check your connection."); }
    if (r.status === 401 || r.status === 403) throw new AskError("Groq didn't accept this key. Check it, or save a new one below.");
    if (r.status === 404 || r.status === 429 || r.status >= 500) { last = r.status === 429 ? "out of free quota or rate limited" : `HTTP ${r.status}`; continue; }
    if (!r.ok) throw new AskError(`Groq returned an error (HTTP ${r.status}).`);
    const text = (await r.json())?.choices?.[0]?.message?.content?.trim();
    if (text) return { text, model };
    last = "an empty answer";
  }
  throw new AskError(`Groq couldn't answer right now (${last}). Try again in a minute.`);
}

// "[2]", "[1, 3]" -> card numbers that exist
const CITE_RE = /\[(\d+(?:\s*[,;]\s*\d+)*)\]/g;
const citeNums = (g, n) => g.split(/[\s,;]+/).filter(Boolean).map(Number).filter((x) => x >= 1 && x <= n);
const citeBtn = (n, h) => `<button type="button" class="cite" data-ask-open="${esc(h.card.id)}" title="${esc(h.card.headline)}" aria-label="Source ${n}: ${esc(h.card.headline)}">${n}</button>`;
function askAnswerHTML(text, hits) {
  const cited = new Set();
  const parts = (text.replace(/\s+/g, " ").match(/.+?(?:[.!?]+(?:\s*\[[\d\s,;]+\])*(?=\s|$)|$)/g) || [text]).map((s) => s.trim()).filter(Boolean);
  const html = parts.map((s) => {
    const nums = [...s.matchAll(CITE_RE)].flatMap((m) => citeNums(m[1], hits.length));
    nums.forEach((n) => cited.add(n));
    const body = esc(s).replace(CITE_RE, (_, g) => citeNums(g, hits.length).map((n) => citeBtn(n, hits[n - 1])).join(""));
    return nums.length || /doesn.t cover that/i.test(s) ? body : `<span class="uncited" title="No card is cited for this sentence">${body}</span>`;
  }).join(" ");
  return { html, cited, uncited: html.split('class="uncited"').length - 1 };
}
function askSourcesHTML(hits, cited) {
  const row = (h, i) => `<li><button type="button" data-ask-open="${esc(h.card.id)}" style="--c:var(--c-${h.card._cat})">
      <span class="ask-n">${i + 1}</span>${esc(h.card.headline)}</button>
      ${cited.has(i + 1) ? `<span class="fc-tag sup">cited</span>` : `<span class="fc-tag">checked</span>`}
      <small class="muted">${esc(h.card.source)} · ${esc(ago(h.card.date) || ago(h.card.added))}</small></li>`;
  return `<p class="fc-h">Cards used</p><ul class="fc-ev ask-src">${hits.map(row).join("")}</ul>`;
}
// no key: the line of each top card that is closest to the question
async function askQuotesHTML(qv, q, hits) {
  const top = hits.slice(0, ASK.quotes);
  const lines = top.map((h) => [h.card.tldr, ...(h.card.key_points || [])].filter(Boolean));
  let best;
  if (qv) {
    const flat = lines.flat(), v = await embedTexts(flat);
    let k = 0;
    best = lines.map((ls) => { let b = 0, bs = -2; ls.forEach((_, j) => { const s = dot(v[k + j], qv); if (s > bs) { bs = s; b = j; } }); k += ls.length; return ls[b]; });
  } else best = lines.map((ls) => ls.slice().sort((a, b) => overlap(q, b) - overlap(q, a))[0]);
  return `<div class="ask-quotes">${top.map((h, i) => `<blockquote class="fc-quote">“${esc(best[i])}” ${citeBtn(i + 1, h)}
      <cite>${esc(h.card.source)} · ${esc(ago(h.card.date) || ago(h.card.added))}</cite></blockquote>`).join("")}</div>`;
}

let askSeq = 0;
const askStatus = (t) => { $("askStatus").textContent = t; };
const askKey = () => store.get("groqKey", "");
function syncAskKey() {
  const k = askKey();
  $("askKeyState").textContent = k ? `Groq key saved in this browser (…${k.slice(-4)})` : "Add a Groq key for written answers";
  $("askKeyForget").hidden = !k;
  $("askKey").value = "";
}
async function runAsk() {
  const q = $("askInput").value.trim();
  const seq = ++askSeq;
  if (!q) { $("askResult").hidden = true; return; }
  $("askGo").disabled = true;
  const bar = $("askProgress");
  const watch = (l, t) => { bar.hidden = false; bar.style.setProperty("--p", Math.min(100, (l / t) * 100).toFixed(1) + "%");
    askStatus(`Loading the search model (first time only): ${mb(l)} of ${mb(t)} MB…`); };
  try {
    const t0 = performance.now();
    askStatus(encoder ? "Finding the cards that answer this…" : "Loading the search model (about 23 MB, first time only)…");
    downloadWatchers.add(watch);
    const { hits, qv, applied } = await askRetrieve(q).finally(() => { downloadWatchers.delete(watch); bar.hidden = true; });
    if (seq !== askSeq) return;
    const out = $("askResult");
    const how = `<p class="ask-how">Looked at cards ${applied.map(esc).join(" · ")}</p>`;
    if (!hits.length) {
      out.hidden = false;
      out.innerHTML = `${how}<p class="ask-answer">Nothing in the deck is close enough to answer that. It only covers the last 14 days of AI news.</p>`;
      askStatus("");
      return;
    }
    const key = askKey();
    if (!key) {
      out.hidden = false;
      out.innerHTML = `${how}<p class="ask-note">No Groq key saved, so here are the most relevant lines from the top cards.
        <button type="button" class="linkbtn" data-ask-do="key">Add a key</button> for a written answer.</p>
        ${await askQuotesHTML(qv, q, hits)}${askSourcesHTML(hits, new Set(hits.slice(0, ASK.quotes).map((_, i) => i + 1)))}`;
      askStatus(`Found ${hits.length} cards in ${Math.round(performance.now() - t0)} ms on your device.`);
      return;
    }
    askStatus(`Asking ${shortModel(ASK.models[0])} about ${hits.length} cards…`);
    const { text, model } = await askGroq(askMessages(q, hits), key);
    if (seq !== askSeq) return;
    const a = askAnswerHTML(text, hits);
    out.hidden = false;
    out.innerHTML = `${how}<p class="ask-answer">${a.html}</p>
      ${a.uncited ? `<p class="ask-note warn">${a.uncited} sentence${a.uncited > 1 ? "s" : ""} (underlined) ${a.uncited > 1 ? "cite" : "cites"} no card. Treat ${a.uncited > 1 ? "them" : "it"} with care.</p>` : ""}
      ${askSourcesHTML(hits, a.cited)}`;
    askStatus(`Answered by ${shortModel(model)} from ${hits.length} cards in ${((performance.now() - t0) / 1000).toFixed(1)} s.`);
  } catch (e) {
    if (seq !== askSeq) return;
    askStatus(e instanceof AskError ? e.message : "Something went wrong. Try again.");
    if (!(e instanceof AskError)) console.warn(e);
  } finally {
    if (seq === askSeq) $("askGo").disabled = false;
  }
}
function askExamples() {
  const ref = latestAdded || Date.now(), week = cards.filter((c) => ref - ts(c.added) < 7 * DAY);
  const n = {};
  week.forEach((c) => (c.companies || []).forEach((x) => (n[x] = (n[x] || 0) + 1)));
  const [co = "OpenAI", co2 = "Nvidia"] = Object.entries(n).sort((a, b) => b[1] - a[1]).map(([x]) => x);
  return [`What did ${co} release this week?`, `What's new with ${co2}?`, "Which AI companies raised money this week?", "What happened in AI policy today?"];
}
function openAsk() {
  $("askView").hidden = false; document.body.classList.add("studying");
  $("askExamples").innerHTML = askExamples().map((x) => `<button type="button" class="fc-example" data-example="${esc(x)}">${esc(x)}</button>`).join("");
  syncAskKey();
  $("askInput").focus();
  ensureEncoder().catch(() => {});        // start loading the search model while they type
}
function closeAsk() { $("askView").hidden = true; document.body.classList.remove("studying"); $("askOpen").focus(); }
$("askOpen").addEventListener("click", openAsk);
$("askClose").addEventListener("click", closeAsk);
$("askGo").addEventListener("click", runAsk);
$("askInput").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); runAsk(); } });
$("askKeySave").addEventListener("click", () => {
  const k = $("askKey").value.trim();
  if (!k) return $("askKey").focus();
  store.set("groqKey", k); syncAskKey(); $("askKeyBox").open = false;
  askStatus("Key saved in this browser."); $("askInput").focus();
});
$("askKey").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("askKeySave").click(); } });
$("askKeyForget").addEventListener("click", () => {
  try { localStorage.removeItem("groqKey"); } catch {}
  syncAskKey(); askStatus("Key removed from this browser.");
});
$("askView").addEventListener("click", (e) => {
  if (e.target === $("askView")) return closeAsk();
  if (e.target.closest('[data-ask-do="key"]')) { $("askKeyBox").open = true; return $("askKey").focus(); }
  const ex = e.target.closest("[data-example]");
  if (ex) { $("askInput").value = ex.dataset.example; return runAsk(); }
  const open = e.target.closest("[data-ask-open]");
  if (open) {                                     // open the cited story (and its related ones) in study mode
    const c = byId.get(open.dataset.askOpen);
    closeAsk();
    if (c) openStudy([c, ...(c.related || []).map((id) => byId.get(id)).filter(Boolean)]);
  }
});


// ---------- Audio briefing: a text-to-speech model (Kokoro-82M) reads the edition's top 5 stories ----------
// Normally the pipeline has already voiced it (gen/briefing.py -> briefing.m4a + briefing.json with each sentence's start
// time), so it plays at once and pause / skip are instant. Without that file the same model runs here in the browser,
// one sentence ahead of playback; it is slower than real time on one CPU thread (measured ~0.6x), so expect pauses.
// If even that can't load, the browser's built-in voice reads it.
const BRIEF = { n: 5, voice: "af_heart", model: "onnx-community/Kokoro-82M-v1.0-ONNX",
  lib: "https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js" };
const NUM_WORD = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
// loading, playing and speaking are swappable so the e2e test can run without the 92 MB model or real audio
let briefLoadTTS = async (progress_callback) => {
  const { KokoroTTS } = await import(BRIEF.lib);
  return KokoroTTS.from_pretrained(BRIEF.model, { dtype: "q8", device: "wasm", progress_callback });
};
let briefTTS = null, briefTTSLoading = null;
const briefDl = new Map();
function briefProgress(p) {
  const key = `${p.name}/${p.file}`;
  if (p.status === "progress" && p.total) briefDl.set(key, { loaded: p.loaded, total: p.total });
  else if (p.status === "done" && briefDl.has(key)) briefDl.get(key).loaded = briefDl.get(key).total;
  else return;
  let l = 0, t = 0;
  briefDl.forEach((d) => { l += d.loaded; t += d.total; });
  const bar = $("briefProgress");
  bar.hidden = !B.on || l >= t;
  bar.style.setProperty("--p", Math.min(100, (l / t) * 100).toFixed(1) + "%");
  if (B.on && !B.engine) $("briefLine").textContent = `Downloading the AI voice (first time only): ${mb(l)} of ${mb(t)} MB…`;
}
function ensureTTS() {
  if (briefTTS) return Promise.resolve(briefTTS);
  briefTTSLoading ||= briefLoadTTS(briefProgress).then((t) => (briefTTS = t))
    .catch((e) => { briefTTSLoading = null; throw e; });
  return briefTTSLoading;
}

// the script: an intro, then for each story its number, source, headline and TL;DR, then a sign-off
const speakable = (s) => String(s || "").replace(/\s+/g, " ").replace(/\s[–—]\s/g, ", ").replace(/[\u2010\u2011]/g, "-").replace(/(\d)\s?[×x](?=\W|$)/g, "$1 times").replace(/[“”"]/g, "").replace(/[‘’]/g, "'").trim();
const spokenSentences = (s) => (speakable(s).match(/.+?(?:[.!?]+(?=\s|$)|$)/g) || []).map((x) => x.trim()).filter(Boolean);
// the pipeline's briefing: used while every story in it is still in the deck (also just after an update, before
// the next one is voiced)
let briefFile = null, briefFileLoading = null;
let briefLoadFile = () => fetch("briefing.json?t=" + Date.now()).then((r) => (r.ok ? r.json() : null)).catch(() => null);
function validBrief(d) {
  if (!d || !d.file || !Array.isArray(d.cards) || !Array.isArray(d.segments) || !d.segments.length) return null;
  const list = d.cards.map((id) => byId.get(id));
  return list.length && list.every(Boolean) ? { ...d, list } : null;
}
function loadBriefFile() {
  briefFileLoading ||= briefLoadFile().then((d) => (briefFile = validBrief(d)));
  return briefFileLoading;
}
function briefCards() {
  if (briefFile) return briefFile.list;
  const list = editionTop.length ? editionTop : cards.filter((c) => !c.no_llm).slice()
    .sort((a, b) => (b.importance || 1) - (a.importance || 1) || ts(b.added) - ts(a.added));
  return list.slice(0, BRIEF.n);
}
function briefScript(list) {
  const day = new Date(latestAdded || Date.now()).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  const segs = [{ story: -1, text: `AI News Flashcards, ${day}. Here ${list.length > 1 ? `are the top ${NUM_WORD[list.length - 1]} stories` : "is the top story"}.` }];
  list.forEach((c, k) => {
    segs.push({ story: k, text: `Story ${NUM_WORD[k]}, from ${speakable(c.source)}. ${speakable(c.headline).replace(/([^.!?])$/, "$1.")}` });
    spokenSentences(c.tldr).forEach((t) => segs.push({ story: k, text: t }));
  });
  segs.push({ story: list.length, text: "That's the briefing. Flip the cards to study the key points." });
  return segs;
}

const B = { on: false, done: false, paused: false, engine: "", list: [], segs: [], i: 0, run: 0, session: 0,
  clips: new Map(), ready: new Set(), q: Promise.resolve(), stop: null, inClip: false };
function clip(i) {                 // -> Promise<blob URL>; generations run one at a time (one ONNX session)
  if (i >= B.segs.length) return null;
  if (!B.clips.has(i)) {
    const text = B.segs[i].text;
    const p = B.q.then(() => briefTTS.generate(text, { voice: BRIEF.voice })).then((a) => {
      B.ready.add(i);
      return URL.createObjectURL(a.toBlob());
    });
    B.q = p.catch(() => {});
    B.clips.set(i, p);
  }
  return B.clips.get(i);
}
let briefPlayClip = (url) => new Promise((res, rej) => {
  const a = $("briefAudio");
  a.onended = () => { B.inClip = false; res(); };
  a.onerror = () => { B.inClip = false; rej(new Error("audio playback failed")); };
  B.stop = () => { B.inClip = false; res(); };
  B.inClip = true;
  a.src = url;
  if (!B.paused) a.play().catch((e) => { if (e.name !== "AbortError") { B.inClip = false; rej(e); } });
});
let briefSpeak = (text) => new Promise((res, rej) => {
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-US";
  u.onend = () => res();
  u.onerror = (e) => (e.error === "interrupted" || e.error === "canceled" ? res() : rej(new Error(e.error)));
  B.stop = res;
  speechSynthesis.speak(u);
  if (B.paused) speechSynthesis.pause();
});

async function briefLoop(run) {
  while (run === B.run && B.i < B.segs.length) {
    const i = B.i;
    briefShow(i);
    try {
      if (B.engine === "kokoro") {
        if (!B.ready.has(i)) $("briefVoice").textContent = " · generating speech…";
        const url = await clip(i);
        clip(i + 1);                                        // the next sentence is made while this one plays
        if (run !== B.run) return;
        briefVoiceLabel();
        await briefPlayClip(url);
      } else await briefSpeak(B.segs[i].text);
    } catch (e) {
      if (run !== B.run) return;
      console.warn("briefing", e);
      if (B.engine === "kokoro" && "speechSynthesis" in window) { B.engine = "browser"; briefVoiceLabel(); continue; }
      return briefStop();
    }
    if (run !== B.run) return;
    B.i++;
  }
  if (run === B.run) briefFinish();
}

function briefStoryStart(k) {          // index of story k's first sentence (the outro for k = number of stories)
  const i = B.segs.findIndex((s) => s.story >= k);
  return i < 0 ? B.segs.length - 1 : i;
}
function briefHalt() {                 // end whatever is playing now
  B.run++;
  const a = $("briefAudio");
  a.pause();
  if (B.engine === "browser") speechSynthesis.cancel();
  const s = B.stop; B.stop = null; s?.();
}
function briefJump(i) {
  i = Math.max(0, Math.min(i, B.segs.length - 1));
  if (B.engine === "file") {            // one file: just move the playhead
    const a = $("briefAudio");
    B.i = i; B.done = false;
    briefShow(i);
    a.currentTime = B.segs[i].start;
    if (!B.paused) a.play().catch(() => {});
    return briefSync();
  }
  briefHalt();
  B.i = i;
  B.done = false;
  briefShow(B.i);
  if (B.engine) briefLoop(B.run);       // still loading the voice: it starts from here once ready
}
// pipeline audio: the playhead says which sentence is being read
function briefTrack() {
  const t = $("briefAudio").currentTime + 0.05;
  let i = 0;
  while (i + 1 < B.segs.length && B.segs[i + 1].start <= t) i++;
  if (i !== B.i) { B.i = i; briefShow(i); }
}
// The whole file (~0.5 MB) is fetched and played from memory: seeking in a file streamed from the server needs
// HTTP range requests, which some static servers (python -m http.server) don't support, and then skips go nowhere.
let briefBlob = { file: "", url: null };
function loadBriefAudio(f) {
  if (briefBlob.file !== f.file) briefBlob = { file: f.file, url: fetch(f.file)
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.blob(); })
    .then((b) => URL.createObjectURL(b))
    .catch((e) => { briefBlob = { file: "", url: null }; throw e; }) };
  return briefBlob.url;
}
async function briefPlayFile(f) {
  const a = $("briefAudio"), session = B.session;
  const fallBack = () => {              // the file is gone or broken: read it with the voice model instead
    if (B.engine !== "file" || !B.on || session !== B.session) return;
    console.warn("briefing audio failed to play; using the live voice");
    briefFile = null; briefFileLoading = Promise.resolve(null); B.engine = "";
    briefStart();
  };
  let url;
  try { url = await loadBriefAudio(f); } catch { return fallBack(); }
  if (session !== B.session || !B.on) return;
  a.onended = () => { if (B.engine === "file" && B.on) briefFinish(); };
  a.onerror = fallBack;
  a.ontimeupdate = () => { if (B.engine === "file" && B.on && !B.done) briefTrack(); };
  if (a.getAttribute("src") !== url) a.src = url;
  a.currentTime = B.segs[B.i].start;
  B.inClip = true;
  if (!B.paused) a.play().catch((e) => { if (e.name !== "AbortError") console.warn(e); });
}
async function briefStart() {
  await loadBriefFile();
  const f = briefFile, list = briefCards();
  if (!list.length) return;
  briefHalt();
  B.clips.forEach((p) => p.then((u) => URL.revokeObjectURL(u), () => {}));
  if (f) B.engine = "file"; else if (B.engine === "file") B.engine = "";
  Object.assign(B, { on: true, done: false, paused: false, list, segs: f ? f.segments : briefScript(list), i: 0, clips: new Map(), ready: new Set() });
  const session = ++B.session;
  $("briefBar").hidden = false;
  document.body.classList.add("briefing");
  $("briefDots").innerHTML = list.map((c) => `<span style="--c:var(--c-${c._cat})"></span>`).join("");
  briefShow(0); briefSync();
  if (f) { briefVoiceLabel(); return briefPlayFile(f); }
  if (!B.engine) {
    $("briefLine").textContent = briefTTS ? "" : "Loading the AI voice (about 92 MB, first time only)…";
    $("briefVoice").textContent = "";
    try { await ensureTTS(); B.engine = "kokoro"; }
    catch (e) {
      console.warn("AI voice unavailable", e);
      if (session !== B.session) return;
      if (!("speechSynthesis" in window)) { $("briefLine").textContent = "Couldn't load the AI voice. Check your connection and try again."; return; }
      B.engine = "browser";
    }
    if (session !== B.session || !B.on) return;
    $("briefProgress").hidden = true;
  }
  briefVoiceLabel();
  briefShow(B.i);
  briefLoop(B.run);
}
function briefFinish() {
  B.done = true;
  $("briefPos").textContent = "Briefing finished";
  document.querySelectorAll(".card.briefing-now").forEach((el) => el.classList.remove("briefing-now"));
  briefSync();
}
function briefStop() {
  briefHalt();
  B.session++;
  B.on = B.done = B.paused = false;
  $("briefAudio").removeAttribute("src");
  $("briefBar").hidden = true;
  $("briefProgress").hidden = true;
  document.body.classList.remove("briefing");
  document.querySelectorAll(".card.briefing-now").forEach((el) => el.classList.remove("briefing-now"));
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "none";
}
function briefToggle() {
  if (!B.on || B.done) return briefStart();
  B.paused = !B.paused;
  if (B.engine === "kokoro" || B.engine === "file") { if (B.paused) $("briefAudio").pause(); else if (B.inClip) $("briefAudio").play().catch(() => {}); }
  else if (B.engine === "browser") { if (B.paused) speechSynthesis.pause(); else speechSynthesis.resume(); }
  briefSync();
}
const briefStory = () => B.segs[B.i]?.story ?? -1;
const briefPrev = () => {
  const k = briefStory(), first = briefStoryStart(Math.max(0, k));
  briefJump(B.i > first || k <= 0 ? first : briefStoryStart(k - 1));   // like a music player: restart, then go back
};
const briefNext = () => briefJump(briefStoryStart(Math.min(briefStory() + 1, B.list.length)));

function briefVoiceLabel() {
  $("briefVoice").textContent = B.engine === "file" ? " · Kokoro-82M, voiced by the pipeline"
    : B.engine === "kokoro" ? " · Kokoro-82M on your device (slower than real time, so expect pauses)"
    : B.engine === "browser" ? " · your browser's voice (the AI voice couldn't load)" : "";
}
function briefSync() {
  const playing = B.on && !B.paused && !B.done;
  $("briefToggle").classList.toggle("is-paused", !playing);
  $("briefToggle").setAttribute("aria-label", B.done ? "Play again" : playing ? "Pause" : "Play");
  $("briefPlay").classList.toggle("on", B.on && !B.done);
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : B.on ? "paused" : "none";
}
function briefShow(i) {
  const seg = B.segs[i]; if (!seg) return;
  const k = seg.story, c = B.list[k];
  $("briefPos").textContent = k < 0 ? `Today's briefing · ${B.list.length} stories` : c ? `Story ${k + 1} of ${B.list.length}` : "Wrapping up";
  $("briefTitle").textContent = c ? c.headline : "The top stories of the latest edition";
  $("briefTitle").disabled = !c;
  $("briefTitle").dataset.card = c ? c.id : "";
  $("briefLine").textContent = seg.text;
  $("briefDots").querySelectorAll("span").forEach((d, j) => { d.classList.toggle("now", j === k); d.classList.toggle("past", j < k); });
  $("briefPrev").disabled = i === 0;
  $("briefNext").disabled = k >= B.list.length;
  document.querySelectorAll(".card.briefing-now").forEach((el) => { if (el.dataset.id !== c?.id) el.classList.remove("briefing-now"); });
  if (c) $("grid").querySelector(`.card[data-id="${CSS.escape(c.id)}"]`)?.classList.add("briefing-now");
  if ("mediaSession" in navigator && typeof MediaMetadata === "function")
    navigator.mediaSession.metadata = new MediaMetadata({ title: c ? c.headline : "Today's AI briefing", artist: c ? c.source : "AI News Flashcards", album: "AI News Flashcards · briefing" });
}
function dayWhose(t) {                 // "today’s", "yesterday’s", "Monday’s", "the November 28"
  const day = new Date(t).setHours(0, 0, 0, 0), d = new Date(day);
  const n = Math.round((new Date().setHours(0, 0, 0, 0) - day) / DAY);
  return n === 0 ? "today’s" : n === 1 ? "yesterday’s" : n < 7 ? d.toLocaleDateString(undefined, { weekday: "long" }) + "’s"
    : "the " + d.toLocaleDateString(undefined, { month: "long", day: "numeric" });
}
function syncBriefButton() {
  const n = briefCards().length, f = briefFile;
  $("briefPlay").hidden = !n;
  $("briefPlay").querySelector("span").textContent = f
    ? `Play ${dayWhose(ts(f.latest_added))} briefing · ${Math.max(1, Math.round(f.duration / 60))} min`
    : `Play ${editionWhose || "today’s"} briefing`;
}

$("briefPlay").addEventListener("click", () => (B.on && !B.done ? briefToggle() : briefStart()));
// pointing at the button is a strong hint: if there's no pre-made audio, start downloading the voice model then
for (const ev of ["pointerenter", "focus"])
  $("briefPlay").addEventListener(ev, () => loadBriefFile().then((f) => (f ? loadBriefAudio(f) : ensureTTS())).catch(() => {}), { once: true });
$("briefToggle").addEventListener("click", briefToggle);
$("briefPrev").addEventListener("click", briefPrev);
$("briefNext").addEventListener("click", briefNext);
$("briefClose").addEventListener("click", briefStop);
$("briefTitle").addEventListener("click", () => {         // open the story being read; the briefing keeps playing
  const c = byId.get($("briefTitle").dataset.card);
  if (c) openStudy([c, ...(c.related || []).map((id) => byId.get(id)).filter(Boolean)]);
});
if ("mediaSession" in navigator) {
  const on = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
  on("play", () => { if (B.paused) briefToggle(); });
  on("pause", () => { if (!B.paused) briefToggle(); });
  on("nexttrack", briefNext);
  on("previoustrack", briefPrev);
  on("stop", briefStop);
}
// study mode and dialogs sit above the page; keep their bottom row clear of the player
new ResizeObserver(() => document.documentElement.style.setProperty("--brief-h", $("briefBar").offsetHeight + "px")).observe($("briefBar"));
