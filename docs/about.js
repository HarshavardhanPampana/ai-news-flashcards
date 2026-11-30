"use strict";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const pct = (x) => (x == null ? "–" : Math.round(x * 100) + "%");
const getJSON = (f) => fetch(f + "?t=" + Date.now()).then((r) => (r.ok ? r.json() : null)).catch(() => null);
const shortModel = (m) => String(m || "").split("/").pop();
const stat = (v, label) => `<div class="stat"><b>${v}</b><span>${label}</span></div>`;
const bar = (label, v, cls = "", text) =>
  `<div class="barrow"><span>${label}</span><div class="track"><div class="fill ${cls}" style="width:${Math.round((v || 0) * 100)}%"></div></div><b>${text ?? pct(v)}</b></div>`;

async function main() {
  const [stats, images, compare, cards, hype, fc] = await Promise.all(
    ["stats.json", "images.json", "compare.json", "cards.json", "hype.json", "factcheck.json"].map(getJSON));
  renderFactcheck(fc);
  renderHype(hype, stats?.hype, cards || []);
  const runs = stats?.runs || [];
  const nImg = Object.keys(images?.images || {}).length;

  // headline numbers
  const total = cards?.length ?? stats?.cards ?? 0;
  const sem = runs.reduce((a, r) => a + (r.semantic_removed || 0), 0);
  $("heroStats").innerHTML = [
    stat(total.toLocaleString(), "flashcards live"),
    stat(runs.length ? Math.round(runs.slice(0, 8).reduce((a, r) => a + r.collected, 0) / Math.min(8, runs.length)) : "–", "stories scanned per run"),
    stat(sem, "extra duplicates caught by meaning"),
    stat(stats?.mlp?.category ? pct(stats.mlp.category.accuracy) : "–", "MLP ↔ LLM category agreement"),
    stat(nImg, "AI-generated cover images"),
    stat("$0", "running cost"),
  ].join("");
  if (stats?.updated) $("updated").textContent = "Pipeline last ran " + new Date(stats.updated).toLocaleString();

  // model details
  const apiModels = new Set(runs.flatMap((r) => r.models || []));
  if (apiModels.size) $("apiModel").textContent = [...apiModels].map(shortModel).join(", ");
  if (stats?.mlp?.category?.params) $("mlpParams").textContent =
    `${stats.mlp.category.params.toLocaleString()} weights · scikit-learn · retrained every run on the LLM's own labels`;
  if (images?.model) $("imgModel").textContent = shortModel(images.model);
  if (images?.last_run) $("imgInfo").textContent =
    `${images.last_run.steps} denoising step · about ${images.last_run.avg_seconds}s per image on a free CPU · 448×280 WebP`;

  // MLP panel
  const m = stats?.mlp;
  if (m?.category) {
    const ag = stats.agreement;
    $("mlpPanel").innerHTML = `<h3>Does the MLP agree with the LLM?</h3>
      <p class="caveat">The LLM's labels are the reference here, not the truth: this shows how well the MLP imitates
      gpt-oss, not whether either one is right.</p><div class="bars fnn">
      ${bar("Category, MLP", m.category.accuracy)}
      ${bar("Category, always-guess-most-common", m.category.baseline_majority, "base")}
      ${bar("Stars exactly right", m.importance.accuracy)}
      ${bar("Stars within ±1", m.importance.within_1_star)}
      </div>
      <p class="note">Held-out test on ${m.category.n_test} cards (trained on ${m.category.n_train}). The LLM's labels are the
      "answers". The MLP has ${m.category.params.toLocaleString()} weights, about <b>2 million times smaller</b> than the
      120B-parameter LLM, and predicts in microseconds, so ranking uses it to choose what's worth an LLM call.
      ${ag ? `<br>On ${ag.cards} live cards scored before the LLM saw them: category ${pct(ag.category)}, stars within ±1 ${pct(ag.importance_within_1)}.` : ""}</p>`;
  } else {
    $("mlpPanel").innerHTML = `<h3>Does the MLP agree with the LLM?</h3><p class="empty-note">Appears after the next pipeline run.</p>`;
  }

  // dedupe panel
  const ex = stats?.semantic_examples || [];
  $("dedupePanel").innerHTML = `<h3>Duplicates caught by meaning</h3>
    ${ex.length ? `<ul class="dups">${ex.slice(0, 5).map((d) =>
      `<li><span class="sim">${d.similarity.toFixed(2)}</span>${esc(d.new)}<span class="vs">≈ ${esc(d.matches)}</span></li>`).join("")}</ul>`
      : `<p class="empty-note">Examples appear as the pipeline catches them.</p>`}
    <p class="note">Fuzzy title matching already catches near-identical titles. The encoder catches what it can't:
    the <b>same story from different outlets in different words</b>, like the pairs above. The 0.80 threshold was tuned
    on 131 real stories with known matches (<code>eval/dedupe_eval.py</code>): it catches 87% of true duplicates and
    flags about 2% of other stories, many of which turn out to be cross-outlet duplicates too.</p>`;

  // runs table
  $("runsPanel").innerHTML = `<h3>Recent runs</h3>${runs.length ? `<table class="runs"><thead><tr>
      <th>When</th><th>Scanned</th><th>After fuzzy</th><th>After semantic</th><th>Cards added</th><th>Seconds</th></tr></thead><tbody>
      ${runs.slice(0, 10).map((r) => `<tr><td>${new Date(r.time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</td>
        <td>${r.collected}</td><td>${r.after_fuzzy}</td><td>${r.after_semantic}</td><td>${r.cards_added}</td><td>${r.seconds}</td></tr>`).join("")}
      </tbody></table>` : `<p class="empty-note">The table fills in after the next pipeline run.</p>`}`;

  // decoder comparison (accepts the old single-model format too)
  let items = compare?.items || [];
  let models = compare?.local_models || (compare?.local_model ? [compare.local_model] : []);
  let summary = compare?.summary || {};
  if (compare?.local_model && !compare.local_models) {           // old format
    items = items.map((x) => ({ ...x, locals: x.locals || { [compare.local_model]: { ...x.local, tldr_similarity: x.tldr_similarity } } }));
    summary = { [compare.local_model]: { n: items.length, json_valid_rate: summary.json_valid_rate, avg_seconds: summary.avg_seconds_local,
      avg_tokens_per_second: summary.avg_tokens_per_second, category_agreement: summary.category_agreement,
      importance_within_1: summary.importance_within_1, avg_tldr_similarity: summary.avg_tldr_similarity } };
  }
  if (!items.length || !models.length) {
    $("compareItems").innerHTML = `<p class="empty-note">The weekly comparison hasn't run yet.</p>`;
    return;
  }
  if (models.length) $("localModel").textContent = models.map(shortModel).join(" + ");
  const size = (m) => { const x = /(\d+(?:\.\d+)?)B/i.exec(m); return x ? x[1] + "B" : shortModel(m); };
  const ci = (c) => (c ? ` <span class="ci">${Math.round(c[0] * 100)}–${Math.round(c[1] * 100)}%</span>` : "");
  const cell = (v, c) => (v == null ? "–" : pct(v) + ci(c));
  const nStories = Math.max(...models.map((m) => summary[m]?.n || 0));
  $("compareSummary").outerHTML = `<div class="panel wide" id="compareSummary">
    <h3>Results by model <span class="muted" style="font-weight:400;font-size:13px">· ${nStories} stories so far, growing every week</span></h3>
    <table class="runs cmp-table"><thead><tr><th>Model</th><th>Stories</th><th>Valid card JSON</th><th>Same category as 120B</th>
      <th>Stars within ±1</th><th>TL;DR similarity</th><th>Speed (CPU)</th></tr></thead><tbody>
    ${models.map((m) => { const s = summary[m] || {}; return `<tr>
      <td><b>${esc(shortModel(m))}</b></td><td>${s.n ?? 0}</td>
      <td>${cell(s.json_valid_rate, s.json_valid_ci)}</td><td>${cell(s.category_agreement, s.category_ci)}</td>
      <td>${cell(s.importance_within_1, s.importance_ci)}</td>
      <td>${s.avg_tldr_similarity == null ? "–" : s.avg_tldr_similarity.toFixed(2)}</td>
      <td>${s.avg_seconds ?? "–"}s · ${s.avg_tokens_per_second ?? "–"} tok/s</td></tr>`; }).join("")}
    <tr class="ref"><td><b>${esc(shortModel(compare.api_model))}</b> (reference)</td><td>–</td><td>100%</td><td>–</td><td>–</td><td>1.00</td><td>API</td></tr>
    </tbody></table>
    <p class="note">Small grey ranges are 95% confidence intervals: with only a few stories they're wide, and they
      narrow as the weekly runs add more. Agreement is measured only on cards where the local model returned valid JSON.</p></div>`;

  const side = (who, cls, c, meta, bad) => `<div class="side ${cls}"><span class="who">${who}</span>
    ${bad != null ? `<p class="bad">Didn't return valid card JSON</p><p class="meta2">${esc(bad)}</p>` : `
    <h4>${esc(c.headline)}</h4><p>${esc(c.tldr)}</p>
    ${(c.key_points || []).length ? `<ul>${c.key_points.slice(0, 4).map((k) => `<li>${esc(k)}</li>`).join("")}</ul>` : ""}`}
    <p class="meta2">${meta}</p></div>`;
  const shown = items.filter((x) => models.some((m) => x.locals[m])).slice(0, 6);
  $("compareItems").innerHTML = shown.map((x) => `<div class="cmp" style="--cols:${1 + models.length}">
      <div class="cmp-head">${esc(x.title)} <a href="${/^https?:/.test(x.url) ? esc(x.url) : "#"}" target="_blank" rel="noopener">source ↗</a></div>
      ${side("API · " + esc(shortModel(x.api.model) || shortModel(compare.api_model)), "llm", x.api,
        `★${x.api.importance} · ${esc(x.api.category)}`)}
      ${models.map((m, k) => { const l = x.locals[m];
        if (!l) return `<div class="side dec${k ? " dec2" : ""}"><span class="who">Local · ${esc(size(m))}</span><p class="meta2">Not run on this story yet</p></div>`;
        return side("Local · " + esc(shortModel(m)), "dec" + (k ? " dec2" : ""), l.card,
          `★${l.card.importance} · ${esc(l.card.category)} · ${l.seconds}s on CPU` +
          (l.tldr_similarity != null ? ` · similarity ${l.tldr_similarity.toFixed(2)}` : ""),
          l.valid_json ? null : (l.raw || "").slice(0, 160)); }).join("")}
    </div>`).join("");
}
main();

// ---------- palette: exact Sanzo Wada colours used on the site ----------
(function swatches() {
  const P = [   // [role, light name, light hex, dark name, dark hex]
    ["Model release", "Blue", "#006eb8", "Yellow", "#fff200"],
    ["Paper", "Violet", "#4f4086", "Lilac", "#b984af"],
    ["Product", "Antwarp Blue", "#007190", "Calamine Blue", "#78cdd0"],
    ["Funding", "Cossack Green", "#437742", "Light Green", "#87c540"],
    ["Acquisition", "Rosolanc Purple", "#b73f74", "Yellow Orange", "#f99d1b"],
    ["Policy", "Carmine", "#cc1236", "Peach Red", "#f15a30"],
    ["Hardware", "Brick Red", "#a84222", "Eosine Pink", "#f37f94"],
    ["Open source", "Dusky Green", "#004f46", "Sea Green", "#00b49b"],
    ["Other", "Slate Color", "#34454c", "Neutral Gray", "#b6bfc1"],
    ["Accent", "Carmine", "#cc1236", "Peach Red", "#f15a30"],
    ["Ink / NEW", "Black", "#111314", "Yellow", "#fff200"],
  ];
  const el = document.getElementById("swatches");
  if (!el) return;
  const dark = () => document.documentElement.dataset.theme !== "light";   // dark is the default
  const draw = () => {
    const d = dark();
    el.innerHTML = P.map(([role, ln, lh, dn, dh]) => {
      const [n, h] = d ? [dn, dh] : [ln, lh];
      return `<div class="sw"><span class="chip-c" style="background:${h}"></span><b>${esc(n)}</b><span>${h} · ${esc(role)}</span></div>`;
    }).join("");
  };
  draw();
  new MutationObserver(draw).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
})();


// ---------- hype detector: model comparison, per-source scores, training curve ----------
const pct1 = (x) => (x == null ? "–" : (x * 100).toFixed(1) + "%");
function renderHype(h, live, cards) {
  if (!h?.models?.length) {
    $("hypeTable").innerHTML = `<p class="empty-note">Run <code>python -m train.hype</code> to train the hype detector.</p>`;
    return;
  }
  const num = (v) => (v == null ? "–" : v.toFixed(3));
  const params = (n) => (!n ? "–" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "K" : n);
  const shipped = h.models.find((m) => m.shipped);
  if (shipped) $("hypeModelInfo").innerHTML =
    `${params(shipped.trainable_params)} params, every weight fine-tuned · test F1 ${num(shipped.test.f1)} · ` +
    `${shipped.onnx_int8_mb} MB int8 ONNX · pipeline <i>and</i> browser`;
  $("hypeTable").innerHTML = `<h3>Held-out test set <span class="muted" style="font-weight:400;font-size:13px">· ${h.dataset.test.toLocaleString()} headlines
      from <a href="${esc(h.dataset.url)}" target="_blank" rel="noopener">${esc(h.dataset.name)}</a></span></h3>
    <div class="table-scroll"><table class="runs"><thead><tr><th>Model</th><th>Type</th><th class="num">Trainable params</th>
      <th class="num">Accuracy</th><th class="num">Precision</th><th class="num">Recall</th><th class="num">F1</th><th class="num">AUC</th>
      ${h.ai_examples ? `<th class="num">AI headlines acc.</th>` : ""}<th class="num">Train time</th></tr></thead><tbody>
    ${h.models.map((m) => `<tr class="${m.shipped ? "ship" : ""}"><td><b>${esc(m.name)}</b>${m.shipped ? `<span class="ship-tag">on the site</span>` : ""}</td>
      <td>${esc(m.kind)}</td><td class="num">${params(m.trainable_params)}</td>
      <td class="num">${pct1(m.test.accuracy)}</td><td class="num">${num(m.test.precision)}</td><td class="num">${num(m.test.recall)}</td>
      <td class="num"><b>${num(m.test.f1)}</b></td><td class="num">${num(m.test.auc)}</td>
      ${h.ai_examples ? `<td class="num">${m.ai_examples ? pct(m.ai_examples.accuracy) : "–"}</td>` : ""}
      <td class="num">${m.train_seconds != null ? Math.round(m.train_seconds) + "s" : "–"}</td></tr>`).join("")}
    </tbody></table></div>
    <p class="note">The <b>MLP on frozen MiniLM</b> uses the same input features as the pipeline's importance MLP: the encoder
      stays fixed and only a small network on top learns. <b>Fine-tuning</b> updates every weight of the encoder, so it can learn
      what hype <i>sounds</i> like (second person, teasers, superlatives) rather than what the story is <i>about</i>.
      ${h.ai_examples ? `"AI headlines" is a small check of ${h.ai_examples} headlines we wrote ourselves in the style of AI news
      (half hype, half plain) to see how the model does outside the training data's domain. It's illustrative, not a benchmark.` : ""}
      ${shipped?.onnx_agrees_with_pytorch != null ? `<br>The site runs an int8 version: ${shipped.onnx_int8_mb} MB, agrees with the full model on
      ${pct1(shipped.onnx_agrees_with_pytorch)} of test headlines, about ${shipped.cpu_ms_per_headline} ms per headline on a CPU.` : ""}</p>`;

  // per-source (from stats.json if the pipeline has run with the model, else computed from cards.json)
  let src = live?.by_source;
  if (!src) {
    const g = {};
    cards.filter((c) => c.hype).forEach((c) => (g[c.source] ||= []).push(c.hype.score));
    src = Object.entries(g).map(([s, v]) => ({ source: s, cards: v.length, mean: v.reduce((a, b) => a + b, 0) / v.length,
      hype_share: v.filter((x) => x >= 0.5).length / v.length })).sort((a, b) => b.mean - a.mean);
  }
  const tvh = live?.title_vs_headline;
  $("hypeSources").innerHTML = `<h3>Hype by source</h3>${src.length ? `<div class="bars hype">
    ${src.filter((r) => r.cards >= 3).slice(0, 9).map((r) => bar(`${esc(r.source)} <span class="muted">(${r.cards})</span>`, r.hype_share)).join("")}</div>
    <p class="note">Share of each source's cards the detector calls hype (score ≥ 50%).
    ${tvh?.cards ? `On ${tvh.cards} cards where we kept the outlet's original title, the average hype score was
      ${pct(tvh.mean_title)} for the title and ${pct(tvh.mean_headline)} for the LLM's headline: the LLM's version was calmer
      ${pct(tvh.llm_calmer)} of the time.` : ""}</p>` : `<p class="empty-note">Appears after the next pipeline run.</p>`}`;

  const ft = h.models.filter((m) => m.history);
  $("hypeCurve").innerHTML = `<h3>Training</h3>${ft.map((m) => `<p><b>${esc(m.name)}</b> <span class="muted">· ${esc(m.base)} ·
      ${m.epochs} epochs · lr ${m.lr} · batch ${m.batch_size} · ${esc(m.device)}</span></p>
    <div class="bars hype">${m.history.map((e) => bar(`Epoch ${e.epoch} <span class="muted">loss ${e.train_loss.toFixed(3)}</span>`,
      e.val_f1, "", e.val_f1.toFixed(3))).join("")}</div>`).join("")}
    <p class="note">Bars show validation F1 after each epoch. The best epoch is kept (early stopping). Data split 80/10/10
      (${h.dataset.train.toLocaleString()} / ${h.dataset.val.toLocaleString()} / ${h.dataset.test.toLocaleString()}), stratified, fixed seed.</p>`;
}


// ---------- fact checker: NLI model comparison, confusion matrix, examples ----------
function renderFactcheck(f) {
  if (!f?.models?.length) {
    $("fcTable").innerHTML = `<p class="empty-note">Run <code>python -m eval.factcheck_eval</code> to measure the fact checker.</p>`;
    return;
  }
  const n = f.claims.supported + f.claims.contradicted + f.claims.unverified;
  const ship = f.models.find((m) => m.shipped) || f.models[0];
  $("nliModel").textContent = ship.name.split(" (")[0];
  $("nliInfo").innerHTML = `Natural language inference · ${ship.int8_mb} MB int8 ONNX · when it says "supported" it's right
    ${pct(ship.precision_supported)} of the time · runs in your browser`;
  const rc = f.real_claims, nReal = rc ? rc.supported + rc.contradicted + rc.unverified : 0;
  $("fcTable").innerHTML = `<h3>Test set <span class="muted" style="font-weight:400;font-size:13px">· ${n} generated claims
      (${f.claims.supported} supported, ${f.claims.contradicted} contradicted, ${f.claims.unverified} made up)${rc ? ` + ${nReal} hand-written` : ""}</span></h3>
    <div class="table-scroll"><table class="runs"><thead><tr><th>NLI model</th><th class="num">Size</th>
      <th class="num">Supported vs not</th><th class="num">"Supported" precision</th><th class="num">3-way accuracy</th>
      <th class="num">Finds supported</th><th class="num">Finds contradicted</th><th class="num">Fakes not supported</th>
      ${f.real_claims ? `<th class="num">Hand-written claims, fully correct</th>` : ""}<th class="num">ms / sentence</th></tr></thead><tbody>
    ${f.models.map((m) => { const fake = f.claims.unverified ? 1 - m.confusion.unverified.supported / f.claims.unverified : null; return `<tr class="${m.shipped ? "ship" : ""}">
      <td><b>${esc(m.name)}</b>${m.shipped ? `<span class="ship-tag">on the site</span>` : ""}</td><td class="num">${m.int8_mb} MB</td>
      <td class="num"><b>${pct(m.accuracy_supported_vs_not)}</b></td><td class="num">${pct(m.precision_supported)}</td>
      <td class="num">${pct(m.accuracy_3way)}</td><td class="num">${pct(m.recall_by_class.supported)}</td>
      <td class="num">${pct(m.recall_by_class.contradicted)}</td><td class="num">${pct(fake)}</td>
      ${f.real_claims ? `<td class="num"><b>${m.real ? pct(m.real.accuracy_3way) : "–"}</b></td>` : ""}<td class="num">${m.cpu_ms_per_pair}</td></tr>`; }).join("")}
    </tbody></table></div>
    <p class="note"><b>How the claims were made.</b> <i>Supported</i>: a key point from a card whose facts (numbers, companies,
      most words) also appear in that card's headline or TL;DR. The key point itself is hidden, so the model has to match a
      paraphrase. <i>Contradicted</i>: the same kind of key point with one number or company changed. <i>Made up</i>: ${f.claims.unverified}
      fake AI headlines we wrote ourselves. Thresholds were chosen on a separate dev half (${f.dev_claims} claims) and the table
      reports the other half. ${rc ? `<i>Hand-written</i>: ${nReal} claims typed the way a person would (${rc.supported} true paraphrases,
      ${rc.contradicted} with a wrong fact, ${rc.unverified} made up). This is the closest to real use, but we wrote them ourselves after reading the deck,
      so it's optimistic. The generated claims (long technical sentences) are harder.` : ""} Retrieval finds the claim's own story in the top ${f.top_k}
      ${pct(f.retrieval_recall_at_k)} of the time. Same rules as the site: "supported" needs ≥ ${pct(f.p_min)} entailment; a sentence
      may only contradict a claim if it's about the same thing (sentence similarity ≥ ${f.contra_sentence_similarity} and
      ≥ ${pct(f.contra_overlap)} shared words). Otherwise MNLI models call any unrelated sentence a "contradiction". A rule also
      flags a <b>different number in the same unit</b> ("$8 billion" vs "$81.3 billion") as a contradiction.</p>`;

  const labs = ["supported", "contradicted", "unverified"], name = { supported: "Supported", contradicted: "Contradicted", unverified: "Not found" };
  const c = ship.confusion;
  $("fcConfusion").innerHTML = `<h3>Where it goes wrong <span class="muted" style="font-weight:400;font-size:13px">· ${esc(ship.name.split(" (")[0])}</span></h3>
    <div class="table-scroll"><table class="runs conf nli"><thead><tr><th>True ↓ / verdict →</th>${labs.map((l) => `<th class="num">${name[l]}</th>`).join("")}</tr></thead><tbody>
    ${labs.map((g) => `<tr><td><b>${g === "unverified" ? "Made up" : name[g]}</b></td>${labs.map((p) =>
      `<td class="num ${g === p ? "hit" : ""}">${c[g][p]}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
    <p class="note">It is <b>cautious</b>: it never called a made-up claim "supported", and most mistakes are true or false claims
      it couldn't confirm ("not found") rather than wrong verdicts. Changed numbers inside long technical sentences are the
      hardest case for small NLI models.</p>`;

  const vlabel = { supported: "✅ Supported", contradicted: "❌ Contradicted", unverified: "❓ Not found" };
  $("fcExamples").innerHTML = `<h3>Examples</h3><ul class="fc-ex">${(f.examples || []).map((e) => `<li>
      <span class="v ${e.verdict === e.gold ? "ok" : "bad"}">${vlabel[e.verdict]}${e.verdict === e.gold ? "" : " ✗"}</span>${esc(e.claim)}
      ${e.how && e.gold === "contradicted" ? ` <span class="muted">(${esc(e.how)})</span>` : ""}
      ${e.evidence ? `<q>${esc(e.evidence.sentence)} · ${esc(e.evidence.source || "")}</q>` : ""}</li>`).join("")}</ul>`;
}
