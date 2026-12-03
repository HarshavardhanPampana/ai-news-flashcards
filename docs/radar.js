// Research radar: reads radar.json (written by trends/radar.py) and draws the note, the rising-topics chart,
// the topic list and the encoder comparison. No libraries.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = (x, d = 1) => `${(x * 100).toFixed(d)}%`;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const wk = (iso) => { const [, m, d] = iso.split("-").map(Number); return `${MON[m - 1]} ${d}`; };
const roll = (a, n = 3) => a.map((_, i) => { const s = a.slice(Math.max(0, i - n + 1), i + 1); return s.reduce((x, y) => x + y, 0) / s.length; });
const MODEL = { minilm: "MiniLM (all-MiniLM-L6-v2)", specter2: "SPECTER2 (scientific papers)", openai: "OpenAI text-embedding-3-large" };
const STATUS = { rising: "↑ Rising", possible_rise: "↗ Possible rise", cooling: "↓ Cooling", possible_decline: "↘ Possible decline", steady: "Steady" };
const UP = (x) => x.status === "rising" || x.status === "possible_rise", DOWN = (x) => x.status === "cooling" || x.status === "possible_decline";
let D, filter = "all", query = "";

fetch(`radar.json?t=${Date.now()}`).then((r) => r.json()).then((d) => { D = d; render(); })
  .catch(() => { $("note").textContent = "The radar hasn't been built yet."; });

function render() {
  const t = D.topics, rising = t.filter((x) => x.status === "rising"), cooling = t.filter((x) => x.status === "cooling");
  const maybe = t.filter((x) => x.status.startsWith("possible")).length;
  const first = D.weeks[0], last = D.weeks[D.weeks.length - 1];
  $("updated").textContent = `${D.papers.toLocaleString()} arXiv papers · ${wk(first)} – ${wk(last)} · updated ${new Date(D.updated).toLocaleDateString()}`;
  $("note").innerHTML = D.note
    ? `${esc(D.note)}<small>Written by ${esc(D.llm || "an LLM")} from the measured numbers below: first ${D.window} weeks vs last ${D.window} weeks, trend tested across all ${D.weeks.length} weeks.</small>`
    : "The trends below compare each topic's share of new papers in the first and last weeks of the data.";
  const stat = (b, s) => `<div class="stat"><b>${b}</b><span>${s}</span></div>`;
  $("stats").innerHTML = stat(D.papers.toLocaleString(), "papers analysed") + stat(D.weeks.length, "weeks of arXiv")
    + stat(t.length, "topics found, unnamed in advance") + stat(rising.length, "rising (strong evidence)")
    + stat(cooling.length, "cooling (strong evidence)") + stat(maybe, "possible shifts (weaker evidence)");
  chart();
  list();
  compare();
  $("mEmbed").textContent = `Each title and abstract becomes a vector with ${MODEL[D.embedding] || D.embedding}. Three encoders were compared (below) and the best one is used.`;
  if (D.llm) $("mName").textContent = `c-TF-IDF picks each topic's distinctive words, and ${D.llm} names and summarises it from those words and its most typical papers.`;
  $("caveat").textContent = `A sample, not all of arXiv: the newest ${D.per_day} papers per day from ${D.categories.join(", ")}. `
    + "Shares show what researchers are writing about, not why. Topic names are written by an LLM and can be imprecise.";
}

// ---------- chart: share of papers over time for the fastest-rising topics ----------
function chart() {
  const pool = D.topics.filter(UP);
  const series = (pool.length ? pool : [...D.topics]).sort((a, b) => b.ratio - a.ratio).slice(0, 3)
    .map((x, i) => ({ ...x, c: `var(--s${i + 1})`, line: roll(x.share) }));
  if (!pool.length) $("chartLead").textContent = "No topic rose significantly; these three grew the most. Lines are a 3-week rolling average of each topic's share of new papers.";
  else $("chartLead").textContent = "The topics growing fastest. Each line is a topic's share of all new AI papers that week (3-week rolling average; faint lines are the raw weekly values).";
  $("legend").innerHTML = series.map((s) => `<li style="--c:${s.c}"><i></i>${esc(s.name)} <span class="muted">${s.ratio.toFixed(2)}×</span></li>`).join("");
  const box0 = $("chart").clientWidth || 760, narrow = box0 < 560;
  const W = Math.max(300, Math.min(760, box0)), H = narrow ? 240 : 300, L = 40, R = narrow ? 12 : 150, T = 12, B = 28, n = D.weeks.length;
  const max = Math.max(...series.flatMap((s) => s.share)) * 1.1 || 0.01;
  const x = (i) => L + (i / (n - 1)) * (W - L - R), y = (v) => T + (1 - v / max) * (H - T - B);
  const step = max > 0.08 ? 0.02 : max > 0.04 ? 0.01 : 0.005;
  let g = "";
  for (let v = 0; v <= max; v += step) g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${pct(v, step < 0.01 ? 1 : 0)}</text>`;
  let ax = "";
  const every = Math.ceil(n / (narrow ? 4 : 7));
  D.weeks.forEach((w, i) => { if ((i % every === 0 && n - 1 - i >= every * 0.6) || i === n - 1) ax += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${wk(w)}</text>`; });
  const path = (a) => a.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  // end labels: keep at least 15px apart
  const ends = series.map((s) => ({ s, ly: y(s.line[n - 1]) })).sort((a, b) => a.ly - b.ly);
  ends.forEach((e, i) => { if (i && e.ly - ends[i - 1].ly < 15) e.ly = ends[i - 1].ly + 15; });
  const short = (s) => (s.length > 20 ? `${s.slice(0, 19)}…` : s);
  $("chart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Weekly share of papers for ${series.map((s) => esc(s.name)).join(", ")}">
    <g class="grid axis">${g}</g><g class="axis">${ax}</g>
    ${series.map((s) => `<g class="series" style="--c:${s.c}"><path class="raw" d="${path(s.share)}"/><path d="${path(s.line)}"/></g>`).join("")}
    ${ends.map((e) => `<g style="--c:${e.s.c}"><circle class="end" cx="${x(n - 1)}" cy="${y(e.s.line[n - 1])}" r="4"/>${narrow ? "" : `<text class="lab" x="${x(n - 1) + 10}" y="${e.ly + 4}">${esc(short(e.s.name))}</text>`}</g>`).join("")}
    <g id="hover" style="display:none"><line class="cross" y1="${T}" y2="${H - B}"/>${series.map((s) => `<circle class="dot" r="4" style="--c:${s.c}"/>`).join("")}</g>
    <rect id="hit" x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent" tabindex="0" aria-label="Chart: use left and right arrows to read each week"/>
  </svg>`;
  const svg = $("chart").querySelector("svg"), hit = $("hit"), hov = $("hover"), tip = $("tip");
  let cur = n - 1;
  const show = (i) => {
    cur = Math.max(0, Math.min(n - 1, i));
    hov.style.display = "";
    hov.querySelector("line").setAttribute("x1", x(cur)); hov.querySelector("line").setAttribute("x2", x(cur));
    hov.querySelectorAll("circle").forEach((c, k) => { c.setAttribute("cx", x(cur)); c.setAttribute("cy", y(series[k].line[cur])); });
    tip.innerHTML = `<b>Week of ${wk(D.weeks[cur])}</b>` + series.map((s) => `<div><span><i style="--c:${s.c}"></i>${esc(short(s.name))}</span><span>${pct(s.line[cur])}</span></div>`).join("")
      + `<div class="muted"><span>Papers that week</span><span>${D.week_totals[cur]}</span></div>`;
    tip.hidden = false;
    const box = svg.getBoundingClientRect(), panel = $("chart").parentElement.getBoundingClientRect();
    const px = box.left - panel.left + (x(cur) / W) * box.width;
    tip.style.left = `${Math.min(px + 14, panel.width - tip.offsetWidth - 8)}px`;
    tip.style.top = `${box.top - panel.top + 10}px`;
  };
  const hide = () => { hov.style.display = "none"; tip.hidden = true; };
  hit.addEventListener("pointermove", (e) => {
    const box = svg.getBoundingClientRect(), sx = ((e.clientX - box.left) / box.width) * W;
    show(Math.round(((sx - L) / (W - L - R)) * (n - 1)));
  });
  hit.addEventListener("pointerleave", hide);
  hit.addEventListener("focus", () => show(cur));
  hit.addEventListener("blur", hide);
  hit.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); show(cur + (e.key === "ArrowRight" ? 1 : -1)); }
  });
}

let lastW = 0;
addEventListener("resize", () => { const w = $("chart").clientWidth; if (D && Math.abs(w - lastW) > 40) { lastW = w; chart(); } });

// ---------- topic list ----------
function spark(t) {
  const a = roll(t.share), n = a.length, W = 130, H = 30, max = Math.max(...a) || 1;
  const x = (i) => (i / (n - 1)) * W, y = (v) => H - 2 - (v / max) * (H - 4);
  const w0 = x(n - D.window);
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" aria-hidden="true"><rect class="w" x="${w0}" y="0" width="${W - w0}" height="${H}"/>
    <path d="${a.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("")}"/></svg>`;
}

function paperLi(p) {
  const card = p.card ? `<a class="card-link" href="./?card=${encodeURIComponent(p.card)}">Open card →</a>` : "";
  const who = (p.authors || []).join(", ");
  return `<li><a href="https://arxiv.org/abs/${esc(p.id)}" target="_blank" rel="noopener">${esc(p.title)}</a>${card}<small>${esc(who)}${who ? " · " : ""}${esc(p.date)}</small></li>`;
}

function list() {
  const RANK = { rising: 0, possible_rise: 1, steady: 2, possible_decline: 3, cooling: 4 };
  let t = [...D.topics].sort((a, b) => RANK[a.status] - RANK[b.status] || b.ratio - a.ratio);
  if (filter === "rising") t = t.filter(UP);
  if (filter === "cooling") t = t.filter(DOWN).sort((a, b) => a.ratio - b.ratio);
  if (filter === "big") t.sort((a, b) => b.papers - a.papers);
  if (query) t = t.filter((x) => `${x.name} ${x.summary} ${x.keywords.join(" ")}`.toLowerCase().includes(query));
  $("topics").innerHTML = t.length ? t.map((x) => `
    <div class="topic" role="listitem">
      <button type="button" aria-expanded="false" data-k="${x.k}">
        <span class="t-name">${esc(x.name)}<small>${esc(x.keywords.slice(0, 4).join(" · "))}</small></span>
        ${spark(x)}
        <span class="t-share">${pct(x.early)} → ${pct(x.recent)}<small>${x.ratio.toFixed(2)}× · ${x.papers} papers</small></span>
        <span class="pill ${x.status}">${STATUS[x.status]}</span>
      </button>
      <div class="t-body" hidden>
        <p>${esc(x.summary)}</p>
        <ul class="kw">${x.keywords.map((k) => `<li>${esc(k)}</li>`).join("")}</ul>
        <p class="t-stats">Share of new papers: ${pct(x.early, 2)} in the first ${D.window} weeks, ${pct(x.recent, 2)} in the last ${D.window} · ${x.ratio.toFixed(2)}× · trend z = ${x.z}, ${x.p < 0.0001 ? "p < 0.0001" : `p = ${x.p}`}${x.status.startsWith("possible") ? " · significant on its own, not after correcting for all topics" : ""}</p>
        <div class="t-cols"><div><h4>Most typical papers</h4><ul>${x.typical.map(paperLi).join("")}</ul></div>
          <div><h4>Latest papers</h4><ul>${x.latest.map(paperLi).join("")}</ul></div></div>
      </div>
    </div>`).join("") : `<p class="empty">No topics match.</p>`;
}

$("topics").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-k]");
  if (!b) return;
  const open = b.getAttribute("aria-expanded") === "true";
  b.setAttribute("aria-expanded", String(!open));
  b.nextElementSibling.hidden = open;
});
document.querySelector(".radar-filters").addEventListener("click", (e) => {
  const b = e.target.closest("[data-f]");
  if (!b) return;
  filter = b.dataset.f;
  document.querySelectorAll(".radar-filters [data-f]").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-pressed", String(x === b)); });
  list();
});
$("tq").addEventListener("input", (e) => { query = e.target.value.trim().toLowerCase(); list(); });

// ---------- encoder comparison ----------
function compare() {
  const c = D.compare;
  if (!c) { $("compare").hidden = true; return; }
  const ci = (r) => (r.knn_ci95 ? `<small class="ci">95% CI ${pct(r.knn_ci95[0])}–${pct(r.knn_ci95[1])}</small>` : "");
  const rows = Object.entries(c.models).map(([m, r]) => `<tr class="${m === D.embedding ? "best" : ""}"><td>${esc(MODEL[m] || m)}</td>
    <td>${r.dims}</td><td>${pct(r.knn_same_category)}${ci(r)}</td><td>${r.nmi.toFixed(3)}</td><td>${r.topics}</td><td>${pct(r.unassigned, 0)}</td>
    <td>${r.cost_usd ? `$${r.cost_usd.toFixed(2)}` : "free"}</td></tr>`).join("");
  const short = (m) => esc((MODEL[m] || m).split(" (")[0]);
  const pts = (v) => (v * 100).toFixed(1);
  const paired = Object.entries(c.paired || {}).map(([m, v]) => `${pts(v.diff)} points ahead of ${short(m)} (95% CI ${pts(v.ci95[0])} to ${pts(v.ci95[1])})`).join(" and ");
  $("compare").innerHTML = `<h3>Which encoder groups papers best?</h3>
    <div class="table-scroll"><table class="cmp-t"><thead><tr><th>Encoder</th><th>Dims</th><th>Neighbours in same arXiv category</th><th>NMI vs categories</th><th>Topics</th><th>Unassigned</th><th>Cost</th></tr></thead>
    <tbody>${rows}</tbody></table></div>
    <p class="muted">Scored on ${c.scored.toLocaleString()} papers against arXiv's own primary categories (${c.categories} categories), which no encoder saw.
    "Neighbours" is how often a paper's 10 closest papers share its category (random: ${pct(c.chance_knn)}). NMI (0 to 1) is how well the topics line up
    with those categories. Categories are broad, so neither number should be near 100%: topics are meant to be finer than categories.</p>
    ${paired ? `<p><b>Result:</b> ${short(c.best_knn)} is ${paired}, from a paired bootstrap over the same papers. The paid 3,072-dimension
    OpenAI model did <i>not</i> group papers better than the two free encoders.</p>` : ""}`;
}
