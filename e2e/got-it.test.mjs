// End-to-end check of the "Got it" flow, the way a person uses it:
// open the site, flip a card, read the back, click "Got it", then confirm the card is
// marked done everywhere it should be (card badge, progress bar, saved progress, review
// schedule, status filter, after a reload, in study mode, and from the keyboard).
//
// Run:   cd e2e && npm install && npm test
// Watch: npm run test:headed
// Chrome: uses your installed Google Chrome. Set CHROME_PATH to use another one.

import puppeteer from "puppeteer-core";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, "../docs");
const SHOTS = path.join(HERE, "screenshots");
const CHROME = process.env.CHROME_PATH || {
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  linux: "/usr/bin/google-chrome",
  win32: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
}[process.platform];
const DAY = 86400 * 1000;

// ---------- a tiny static server for docs/ ----------
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".webmanifest": "application/manifest+json" };
function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    let file = path.join(SITE, decodeURIComponent(url.pathname));
    if (!file.startsWith(SITE)) { res.writeHead(403); return res.end(); }
    if (file.endsWith(path.sep)) file = path.join(file, "index.html");
    fs.readFile(file, (err, body) => {
      if (err) { res.writeHead(404); return res.end("not found"); }
      res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
      res.end(body);
    });
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

// ---------- reporting ----------
let passed = 0, failed = 0;
function check(ok, label, detail = "") {
  if (ok) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${label}`); }
  else { failed++; console.log(`  \x1b[31m✗ ${label}\x1b[0m${detail ? `  (${detail})` : ""}`); }
}
const eq = (actual, expected, label) => check(actual === expected, label, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

// ---------- page helpers ----------
async function freshPage(browser, base, query = "") {
  const ctx = await browser.createBrowserContext();            // clean storage for every scenario
  const page = await ctx.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(e.message));
  await page.goto(base + "/" + query, { waitUntil: "networkidle0" });
  await page.waitForSelector("#grid .card:not(.skel)");
  return page;
}
const text = (page, sel) => page.$eval(sel, (el) => el.textContent.trim());
const storage = (page) => page.evaluate(() => ({
  progress: JSON.parse(localStorage.getItem("progress") || "{}"),
  srs: JSON.parse(localStorage.getItem("srs") || "{}"),
}));
const cardSel = (id) => `#grid .card[data-id="${id}"]`;
// text and background contrast of an element, computed in the page (WCAG formula)
const contrastOf = (page, sel) => page.$eval(sel, (el) => {
  const rgb = (c) => c.match(/[\d.]+/g).slice(0, 3).map(Number);
  const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
    return .2126 * r + .7152 * g + .0722 * b; };
  const cs = getComputedStyle(el), a = lum(cs.color), b = lum(cs.backgroundColor);
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
});
// no summary on the first cards is sliced through the middle of a line or runs under the tags
const summariesWhole = (page) => page.$$eval("#grid .card", (els) => els.slice(0, 12).filter((el) => {
  const t = el.querySelector(".tldr"), tags = el.querySelector(".tags");
  const r = t.getBoundingClientRect(), lh = parseFloat(getComputedStyle(t).lineHeight);
  const lines = r.height / lh, overflows = t.scrollHeight > t.clientHeight + 1;
  return (overflows && Math.abs(lines - Math.round(lines)) > .15) || r.bottom > tags.getBoundingClientRect().top + 1;
}).map((el) => el.dataset.id.slice(0, 6)));
async function cardState(page, id) {
  return page.$eval(cardSel(id), (el) => ({
    got: el.classList.contains("st-got"),
    again: el.classList.contains("st-again"),
    flipped: el.classList.contains("flipped"),
    badge: el.querySelector(".badge-state").textContent,
    badgeShown: getComputedStyle(el.querySelector(".badge-state")).display !== "none",
    nextReview: el.querySelector(".next-review")?.textContent || "",
    duePill: !!el.querySelector(".due-pill"),
  }));
}
// Flip a card and scroll through its back, like someone reading it
async function readCard(page, id) {
  await page.click(cardSel(id));
  await page.waitForFunction((s) => document.querySelector(s).classList.contains("flipped"), {}, cardSel(id));
  await new Promise((r) => setTimeout(r, 900));                 // let the flip animation finish
  return page.$eval(cardSel(id), async (el) => {
    const scroll = el.querySelector(".back .scroll");
    for (let y = 0; y <= scroll.scrollHeight; y += 80) { scroll.scrollTop = y; await new Promise((r) => setTimeout(r, 40)); }
    return {
      backReachable: !el.querySelector(".back").inert,
      frontHidden: el.querySelector(".front").inert,
      keyPoints: [...el.querySelectorAll(".back ul li")].map((li) => li.textContent.trim()).filter(Boolean).length,
      whyItMatters: [...el.querySelectorAll(".back h4")].some((h) => h.textContent === "Why it matters"),
      readToBottom: Math.ceil(scroll.scrollTop + scroll.clientHeight) >= scroll.scrollHeight - 2,
    };
  });
}
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name + ".png") });

// ---------- scenarios ----------
async function readThenGotIt(browser, base) {
  console.log("\nRead a card, then click “Got it”");
  const page = await freshPage(browser, base);
  const id = await page.$eval("#grid .card:not(.hero)", (el) => el.dataset.id);   // first regular card
  const total = await page.evaluate(() => cards.length);
  const heights = await page.$$eval("#time, #gotFilter, #filterPanel summary",
    (els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
  check(new Set(heights).size === 1, "filter row controls are all the same height", heights.join(" / "));
  const modes = await page.$$eval(".search-mode button", (bs) => bs.map((b) => [b.textContent.trim(), b.getAttribute("aria-pressed")]));
  eq(JSON.stringify(modes), JSON.stringify([["Keywords", "true"], ["AI search", "false"]]), "search offers “Keywords” (on) and “AI search”");
  await page.click("#semToggle");
  eq(await page.$eval("#semToggle", (b) => b.getAttribute("aria-pressed")), "true", "clicking “AI search” selects it");
  await page.click("#kwToggle");
  eq(await page.$eval("#kwToggle", (b) => b.getAttribute("aria-pressed")), "true", "clicking “Keywords” switches back");
  check(await page.$eval("#semStatus", (el) => el.hidden), "switching back to Keywords hides the AI-model loading note");
  await page.evaluate(() => { document.activeElement.blur(); scrollTo(0, 0); });
  // the Filters & sort panel opens above everything under it (the pinned section heading included)
  await page.click("#filterPanel summary");
  const covered = await page.$$eval("#filterPanel .sel:not([hidden]) select", (sels) => sels.filter((el) => {
    const r = el.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return !el.contains(hit) && hit !== el.closest("label");
  }).map((el) => el.id));
  eq(covered.join(","), "", "every control in the open Filters & sort panel is visible, none covered");
  await shot(page, "0-filters-open");
  await page.click("#filterPanel summary");
  const clipped = await page.$$eval("#grid .card:not(.hero)", (els) => els.slice(0, 12).filter((el) => {
    const face = el.querySelector(".front").getBoundingClientRect();
    const tags = el.querySelector(".tags").getBoundingClientRect(), foot = el.querySelector(".foot").getBoundingClientRect();
    return tags.height < 18 || tags.bottom > foot.top + 1 || foot.bottom > face.bottom + 1;
  }).length);
  eq(clipped, 0, "no card has its tags or footer cut off");
  eq((await summariesWhole(page)).join(","), "", "no summary is cut through a line, the lead story included");
  const flipRight = await page.$$eval("#grid .card:not(.hero)", (els) => els.slice(0, 12).every((el) =>
    el.querySelector(".foot").getBoundingClientRect().right - el.querySelector(".flip-hint").getBoundingClientRect().right < 2));
  check(flipRight, "“Flip” sits at the right edge of every card");

  const before = await cardState(page, id);
  check(!before.got && !before.badgeShown, "card starts unmarked");
  eq(await text(page, "#progress"), `0 / ${total} learned`, "progress starts at 0");

  const read = await readCard(page, id);
  check(read.backReachable && read.frontHidden, "flipping shows the back and hides the front from Tab");
  check(read.keyPoints > 0, `back has key points (${read.keyPoints})`);
  check(read.whyItMatters, "back has “Why it matters”");
  check(read.readToBottom, "scrolled through the whole back");

  await page.click(`${cardSel(id)} .back button[data-mark="got"]`);
  const after = await cardState(page, id);
  check(after.got, "card gets the “got it” state");
  check(after.badgeShown && after.badge === "✓", "✓ badge appears on the card");
  const btnBg = await page.$eval(`${cardSel(id)} .back button[data-mark="got"]`, (b) => getComputedStyle(b).backgroundColor);
  const goodBg = await page.evaluate(() => {
    const probe = document.createElement("span"); probe.style.color = "var(--good)"; document.body.append(probe);
    const c = getComputedStyle(probe).color; probe.remove(); return c;
  });
  eq(btnBg, goodBg, "“Got it” button shows as selected");
  eq(await text(page, "#progress"), `1 / ${total} learned`, "progress counter goes to 1");
  eq(await text(page, "#deckBox .deck-n span"), "1 learned", "“Your deck” in the masthead shows 1 learned");
  eq(after.nextReview, "Next review tomorrow", "card says when it comes back");
  check(await page.$eval(cardSel(id), (el) => {        // visible without scrolling the back
    const r = el.querySelector(".next-review").getBoundingClientRect();
    const box = (el.querySelector(".back .scroll").contains(el.querySelector(".next-review"))
      ? el.querySelector(".back .scroll") : el.querySelector(".back")).getBoundingClientRect();
    return r.height > 0 && r.top >= box.top && r.bottom <= box.bottom;
  }), "“Next review” line is visible right after the click");

  const saved = await storage(page);
  eq(saved.progress[id], "got", "saved as “got” in the browser");
  const dueIn = saved.srs[id]?.due - Date.now();
  check(dueIn > 0.95 * DAY && dueIn < 1.05 * DAY, "scheduled for review in about 1 day", `${(dueIn / 3600000).toFixed(1)}h`);
  eq(saved.srs[id]?.step, 0, "review schedule starts at step 0");
  await shot(page, "1-got-it-clicked");

  console.log("  …after a reload");
  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForSelector(cardSel(id));
  const reloaded = await cardState(page, id);
  check(reloaded.got && reloaded.badge === "✓", "still marked after reload");
  eq(await text(page, "#progress"), `1 / ${total} learned`, "progress still 1 after reload");

  await page.evaluate(() => scrollTo(0, 0));          // reload restores the scroll; the filters row must not sit under the pinned toolbar
  await page.click("#filterPanel summary");
  check(await page.$eval("#filterPanel", (d) => d.open), "“Filters & sort” opens");
  await page.select("#review", "got");
  await page.waitForFunction(() => document.querySelectorAll("#grid .card").length === 1);
  check(!!(await page.$(cardSel(id))), "“Got it” status filter shows exactly this card");
  await page.select("#review", "todo");
  await page.waitForFunction(() => !document.querySelector("#grid .empty") && document.querySelectorAll("#grid .card").length > 1);
  check(!(await page.$(cardSel(id))), "“Not reviewed” filter leaves it out");
  await page.select("#review", "");
  await page.keyboard.press("Escape");

  console.log("  …the “Got it” filter button");
  eq(await text(page, "#gotFilter"), "✓ Got it 1", "button shows 1 card got");
  await page.click("#gotFilter");
  await page.waitForFunction(() => document.querySelectorAll("#grid .card").length === 1);
  check(!!(await page.$(cardSel(id))), "clicking it shows only the got-it card");
  eq(await page.$eval("#gotFilter", (b) => b.getAttribute("aria-pressed")), "true", "button shows as on");
  await page.hover("#gotFilter"); await new Promise((r) => setTimeout(r, 400));   // let the hover transition finish
  const on = await contrastOf(page, "#gotFilter");
  check(on >= 4.5, "the “on” button is readable under the pointer", on.toFixed(2));
  check((await text(page, "#grid .sec .sec-meta")).includes("1 matching card"), "the day heading counts matching cards, not cards added",
    await text(page, "#grid .sec .sec-meta"));
  await new Promise((r) => setTimeout(r, 900)); await shot(page, "3-got-it-filter-on");
  eq(await page.$eval("#semToggle", (b) => b.getAttribute("aria-pressed")), "false", "AI search stays off");
  await page.click("#gotFilter");
  await page.waitForFunction(() => document.querySelectorAll("#grid .card").length > 1);
  check(true, "clicking it again shows all cards");
  eq(await page.$eval("#gotFilter", (b) => b.getAttribute("aria-pressed")), "false", "button shows as off");

  console.log("  …clicking “Got it” again");
  await page.waitForSelector(cardSel(id));
  await readCard(page, id);
  await page.click(`${cardSel(id)} .back button[data-mark="got"]`);
  const undone = await cardState(page, id);
  check(!undone.got && !undone.badgeShown, "second click clears the mark");
  check(await page.waitForFunction(() => $("bar").getBoundingClientRect().width === 0, { timeout: 2000 }).then(() => true, () => false),
    "progress bar back to empty");
  eq(await text(page, "#progress"), `0 / ${total} learned`, "progress back to 0");
  eq((await storage(page)).progress[id], undefined, "removed from saved progress");
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}

async function keyboardGotIt(browser, base) {
  console.log("\n“Got it” from the keyboard");
  const page = await freshPage(browser, base);
  await page.keyboard.press("j");
  const id = await page.evaluate(() => document.activeElement.dataset.id);
  check(!!id, "J focuses the first card");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement.classList.contains("flipped"));
  check(true, "Enter flips it");
  await page.keyboard.press("g");
  const st = await cardState(page, id);
  check(st.got && st.badge === "✓", "G marks it “Got it”");
  eq((await storage(page)).progress[id], "got", "saved as “got”");
  await page.keyboard.press("Escape");
  await page.keyboard.press("s");                      // study the whole list: 1000 cards
  await page.waitForSelector("#studyView:not([hidden]) #studyStage .card");
  check(await page.$eval("#studyBar", (b) => b.getBoundingClientRect().width > 0), "study progress strip shows card 1 of 1000");
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}

async function studyModeGotIt(browser, base) {
  console.log("\n“Got it” in study mode");
  // a link that narrows the list to two cards, so the deck can be finished. The pair is
  // found in the data that's loaded, since the pipeline replaces the cards every run.
  const probe = await freshPage(browser, base);
  const query = await probe.evaluate(() => {
    for (const imp of [5, 4, 3, 2])
      for (const cat of new Set(cards.map((c) => c._cat)))
        if (cards.filter((c) => c._cat === cat && (c.importance || 1) >= imp).length === 2) return `?cat=${cat}&imp=${imp}`;
    return "";
  });
  await probe.browserContext().close();
  check(!!query, "the data has a category + star filter that leaves two cards", query);
  const page = await freshPage(browser, base, query);
  const ids = await page.$$eval("#grid .card", (els) => els.map((e) => e.dataset.id));
  eq(ids.length, 2, "shared link opens a two-card view");
  await page.keyboard.press("s");
  await page.waitForSelector("#studyView:not([hidden]) #studyStage .card");
  eq(await text(page, "#studyPos"), "Card 1 of 2 · 0 learned", "study opens on card 1");
  check(await page.$eval("#studyBar", (b) => b.getBoundingClientRect().width > 0), "progress strip shows card 1");
  check(await page.$eval("#studyStage .card", (c) => c.getBoundingClientRect().height >= 600),
    "study card uses the available height on a desktop screen");
  const first = await page.$eval("#studyStage .card", (el) => el.dataset.id);
  await page.keyboard.press(" ");
  await page.waitForFunction(() => document.querySelector("#studyStage .card").classList.contains("flipped"));
  check(true, "Space flips the card to read the back");
  await new Promise((r) => setTimeout(r, 900));
  const visibleMarks = await page.$$eval("#studyView .study-nav button, #studyView .card button[data-mark]", (bs) => bs
    .filter((b) => /Got it|again/i.test(b.textContent) && b.getBoundingClientRect().width > 0).length);
  eq(visibleMarks, 2, "one “Got it” and one “Again” button on screen (no duplicates on the card)");
  await page.click("#got");
  await page.waitForFunction(() => document.querySelector("#studyPos").textContent.startsWith("Card 2"));
  eq(await text(page, "#studyPos"), "Card 2 of 2 · 1 learned", "moves on and counts 1 learned");
  eq((await storage(page)).progress[first], "got", "first card saved as “got”");
  await page.click("#got");
  await page.waitForSelector(".study-done");
  const tally = await page.$$eval(".tally li", (lis) => lis.map((li) => li.textContent.replace(/\s+/g, " ").trim()));
  eq(tally[0], "2 got it", "finished screen shows 2 got it");
  await shot(page, "2-study-finished");
  await page.click('.study-done [data-do="close"]');
  await page.waitForSelector("#studyView[hidden]", { hidden: true });
  for (const id of ids) check((await cardState(page, id)).got, `grid shows card ${id.slice(0, 6)}… as got`);
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}

async function dueReviewGotIt(browser, base) {
  console.log("\n“Got it” on a card that's due for review");
  const page = await freshPage(browser, base);
  const id = await page.$eval("#grid .card:not(.hero)", (el) => el.dataset.id);
  await page.evaluate((id) => {                 // pretend it was learned yesterday and is due now
    localStorage.setItem("progress", JSON.stringify({ [id]: "got" }));
    localStorage.setItem("srs", JSON.stringify({ [id]: { step: 0, due: Date.now() - 60000 } }));
  }, id);
  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForSelector(cardSel(id));
  eq(await text(page, "#dueLink"), "1 due for review", "due link shows 1 card");
  check((await cardState(page, id)).duePill, "card shows “Review due”");
  await readCard(page, id);
  await page.click(`${cardSel(id)} .back button[data-mark="got"]`);
  const st = await cardState(page, id);
  check(st.got && !st.duePill, "still got it, “Review due” label gone");
  eq(st.nextReview, "Next review in 3 days", "next review moves out to 3 days");
  eq((await storage(page)).srs[id].step, 1, "schedule advances to step 1");
  check(await page.$eval("#dueLink", (b) => b.hidden), "due link disappears");
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}

async function forYouRecommendations(browser, base) {
  console.log("\n“For you” recommends cards like the ones you got");
  const page = await freshPage(browser, base);
  await page.click('#time button[data-v="foryou"]');
  await page.waitForSelector("#grid .empty");
  check((await text(page, "#grid .empty")).includes("Mark a few cards"), "before marking anything, it says how to get recommendations");

  // mark two hardware stories as "Got it"
  await page.click('#time button[data-v="all"]');
  await page.click('.chip[data-cat="hardware"]');
  await page.waitForFunction(() => state.cat === "hardware");
  const liked = await page.$$eval("#grid .card", (els) => els.slice(0, 2).map((e) => e.dataset.id));
  for (const id of liked) { await readCard(page, id); await page.click(`${cardSel(id)} .back button[data-mark="got"]`); }
  await page.evaluate(() => scrollTo(0, 0));     // the category row tucks away while you're scrolled down
  await page.click('.chip[data-cat=""]');

  await page.click('#time button[data-v="foryou"]');
  await page.waitForFunction(() => document.querySelectorAll("#grid .card").length > 0, { timeout: 10000 });
  const recs = await page.$$eval("#grid .card", (els) => els.map((e) => e.dataset.id));
  check(recs.length >= 5, `recommends cards (${recs.length})`);
  check(!recs.some((id) => liked.includes(id)), "leaves out the cards you already got");
  const related = await page.evaluate((liked) => liked.flatMap((id) => cards.find((c) => c.id === id).related || []), liked);
  check(recs.slice(0, 8).some((id) => related.includes(id)), "top picks include the stories most similar to yours");
  check(((await page.$eval("#grid .card .because", (el) => el.textContent).catch(() => "")) || "").startsWith("Like “"),
    "each pick says which of your cards it's like");
  eq(new URL(page.url()).searchParams.get("time"), "foryou", "the view is in the address bar");
  eq(await text(page, "#grid .card.hero .ribbon"), "Top pick for you", "first card is labelled as your top pick");
  await new Promise((r) => setTimeout(r, 1500)); await shot(page, "4-for-you");
  eq((await summariesWhole(page)).join(","), "", "no summary is cut through a line on “For you”");
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}

async function daySections(browser, base) {
  console.log("\n“Top first” ranks every story; “Newest first” splits the grid by day");
  // Top first (the default): one ranked list, so the illustrated top stories fill the first page
  const top = await freshPage(browser, base);
  const ill = await top.evaluate(() => {
    const n = document.querySelectorAll("#grid .card").length;
    const ranked = cards.slice().sort((a, b) => (b.importance || 1) - (a.importance || 1));
    const cut = ranked[Math.min(n, ranked.length) - 1]?.importance || 1;
    return { n, all: cards.filter((c) => c._img).length,
      shown: document.querySelectorAll("#grid .thumb img").length,
      lowest: Math.min(...[...document.querySelectorAll("#grid .card")].map((el) => byId.get(el.dataset.id)?.importance || 1)),
      cut, title: document.querySelector("#grid .sec h2")?.textContent };
  });
  eq(ill.title, "Top stories", "“Top first” opens with one “Top stories” section");
  eq(ill.lowest, ill.cut, `the first page holds the ${ill.n} most important stories`);
  check(ill.shown > 0 && ill.shown <= ill.all, `illustrated top stories show their pictures (${ill.shown} of ${ill.all})`);
  await top.browserContext().close();

  const page = await freshPage(browser, base, "?sort=new");
  const layout = () => page.$$eval("#grid > *", (els) => els.map((el) =>
    el.classList.contains("sec") ? { sec: el.dataset.sec, title: el.querySelector("h2").textContent }
      : el.classList.contains("card") ? { id: el.dataset.id, hero: el.classList.contains("hero"),
          day: new Date(byId.get(el.dataset.id).added).setHours(0, 0, 0, 0) } : {}));
  let items = await layout();
  check(items[0].sec && items[0].sec !== "due", "the grid opens with a day heading", JSON.stringify(items[0]));
  check(items[1]?.hero, "the lead story opens the newest day");
  const heads = items.filter((x) => x.sec);
  const nDays = await page.evaluate(() => new Set(view.map(sectionOf)).size);
  check(nDays >= 2, `the deck spans several day sections (${nDays})`);
  let cur = null, wrong = 0;
  for (const x of items) { if (x.sec) cur = +x.sec; else if (x.id && x.day !== cur) wrong++; }
  eq(wrong, 0, "every card sits under the day it was added");
  const days = heads.map((h) => +h.sec);
  check(days.every((d, i) => !i || d < days[i - 1]), "days run newest first, no day repeats");

  // scrolling into the next day: its heading pins under the toolbar
  await page.evaluate(async () => {
    while (document.querySelectorAll("#grid .sec").length < 2 && shown < view.length) appendPage();
    const sec = document.querySelectorAll("#grid .sec")[1];
    scrollTo(0, sec.getBoundingClientRect().top + scrollY + 500);
  });
  await new Promise((r) => setTimeout(r, 300));
  const pinned = await page.evaluate(() => {
    const y = document.getElementById("toolbar").getBoundingClientRect().bottom + 20;
    const el = document.elementFromPoint(400, y)?.closest(".sec");
    return el && { title: el.querySelector("h2").textContent, key: el.dataset.sec,
      second: document.querySelectorAll("#grid .sec")[1].dataset.sec };
  });
  check(pinned && pinned.key === pinned.second, "the day you're reading stays pinned under the toolbar", JSON.stringify(pinned));
  await shot(page, "5-sections-pinned");
  await page.evaluate(() => scrollTo(0, 0));

  // lighter cards: two tags; "Flip" only on hover except on the lead story
  const tags = await page.$$eval("#grid .card:not(.hero) .tags", (els) => els.slice(0, 12).map((t) =>
    [...t.children].filter((s) => getComputedStyle(s).display !== "none").length));
  check(tags.every((n) => n <= 2), "regular cards show at most two tags", tags.join(","));
  const flipOpacity = (sel) => page.$eval(sel, (el) => +getComputedStyle(el).opacity);
  eq(await flipOpacity("#grid .card.hero .flip-hint"), 1, "the lead story always shows “Flip”");
  const reg = await page.$eval("#grid .card:not(.hero)", (el) => el.dataset.id);
  eq(await flipOpacity(`${cardSel(reg)} .flip-hint`), 0, "other cards hide “Flip” until you point at them");
  await page.hover(`${cardSel(reg)} h3`);
  await page.waitForFunction((s) => +getComputedStyle(document.querySelector(s)).opacity === 1, {}, `${cardSel(reg)} .flip-hint`);
  check(true, "pointing at a card shows its “Flip”");
  await page.mouse.move(0, 0);

  // a card that is due for review goes to a "Due for review" section at the top
  const id = items.find((x) => x.id && !x.hero).id;
  await page.evaluate((id) => {
    localStorage.setItem("progress", JSON.stringify({ [id]: "got" }));
    localStorage.setItem("srs", JSON.stringify({ [id]: { step: 0, due: Date.now() - 60000 } }));
  }, id);
  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForSelector("#grid .sec");
  items = await layout();
  eq(items[0].sec, "due", "“Due for review” comes first");
  eq(items[1].id, id, "the due card is in it");
  check(items[2].sec && items[2].sec !== "due", "then the days start");
  eq((await layout()).filter((x) => x.id === id).length, 1, "the due card isn't repeated under its day");
  await shot(page, "5-sections");
  await page.evaluate(() => scrollTo(0, 0));   // a reload keeps the scroll, where a later day's heading covers this one
  eq(await text(page, "#deckBox .btn"), "Study the 1 due", "“Your deck” offers to study the due card");
  await page.click('#grid .sec [data-do="study-due"]');
  await page.waitForSelector("#studyView:not([hidden]) #studyStage .card");
  eq(await page.$eval("#studyStage .card", (el) => el.dataset.id), id, "“Study these” opens the due card in study mode");
  eq(await text(page, "#studyPos"), "Card 1 of 1 · 1 learned", "study deck holds just the due cards");
  await page.keyboard.press("Escape");

  // phones keep the plain grid
  await page.setViewport({ width: 390, height: 844 });
  await page.waitForFunction(() => !document.querySelector("#grid .sec"));
  check(true, "no section headings on a phone");
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}

async function mastheadRules(browser, base) {
  console.log("\nThe masthead's rules carry the edition's data");
  const page = await freshPage(browser, base);
  const m = await page.evaluate(() => {
    const day = new Date(latestAdded).setHours(0, 0, 0, 0);
    const ed = cards.filter((c) => new Date(ts(c.added)).setHours(0, 0, 0, 0) === day);
    const want = {}; ed.forEach((c) => (want[c._cat] = (want[c._cat] || 0) + 1));
    const segs = [...document.querySelectorAll("#editionMix span")].map((s) => ({
      cat: s.dataset.cat, n: +s.dataset.n, w: s.getBoundingClientRect().width }));
    const total = segs.reduce((a, x) => a + x.w, 0);
    return { want, segs, total, n: ed.length,
      title: document.getElementById("editionName").textContent,
      weekday: new Date(day).toLocaleDateString(undefined, { weekday: "long" }),
      dateline: document.getElementById("dateline").textContent.replace(/\s+/g, " "),
      label: document.getElementById("editionMix").getAttribute("aria-label") };
  });
  check(m.title === m.weekday || ["Today", "Yesterday"].includes(m.title) || /\d/.test(m.title), "the headline is the edition's day", m.title);
  check(m.dateline.includes(`${m.n} new cards`), "the dateline between the top rules gives the count", m.dateline);
  eq(JSON.stringify(Object.fromEntries(m.segs.map((x) => [x.cat, x.n]).sort())), JSON.stringify(Object.fromEntries(Object.entries(m.want).sort())),
    "the strip has one segment per category, with the right counts");
  const big = m.segs[0];
  check(m.segs.every((x) => x.n <= big.n), "the biggest category comes first");
  check(Math.abs(big.w / m.total - big.n / m.n) < 0.03, "segment widths follow each category's share",
    `${(big.w / m.total).toFixed(3)} vs ${(big.n / m.n).toFixed(3)}`);
  check(/Paper|Product|Policy|Other/.test(m.label || ""), "the strip has a text label for screen readers", m.label);
  const secMix = await page.$$eval("#grid .sec:not(.sec-due)", (els) => els.map((e) => e.querySelectorAll(".mix span").length));
  check(secMix.length > 0 && secMix.every((n) => n > 0), "each day heading has its own mix strip", secMix.join(","));
  await shot(page, "6-masthead");
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}

async function deckAndPolish(browser, base) {
  console.log("\nCatch up, streak, forecast, covers, compact toolbar, polish");
  const page = await freshPage(browser, base);

  // 1. catch up on the edition's top stories
  const want = await page.evaluate(() => {
    const day = new Date(latestAdded).setHours(0, 0, 0, 0);
    return cards.filter((c) => new Date(ts(c.added)).setHours(0, 0, 0, 0) === day)
      .sort((a, b) => (b.importance || 1) - (a.importance || 1)).slice(0, 10).map((c) => c.id);
  });
  check(/^Catch up on .+’s top 10$|^Catch up on today’s top 10$/.test(await text(page, '#deckBox [data-do="catch-up"]')),
    "“Your deck” offers to catch up on the edition’s top 10", await text(page, '#deckBox [data-do="catch-up"]'));
  await page.click('#deckBox [data-do="catch-up"]');
  await page.waitForSelector("#studyView:not([hidden]) #studyStage .card");
  eq(await text(page, "#studyPos"), "Card 1 of 10 · 0 learned", "it opens study mode with 10 cards");
  const firstImp = await page.$eval("#studyStage .card", (el) => byId.get(el.dataset.id).importance);
  eq(firstImp, await page.evaluate((id) => byId.get(id).importance, want[0]), "starting with the most important story");
  check(await page.evaluate((w) => deck.every((c) => w.includes(c.id)), want), "all 10 come from the latest edition");
  await page.keyboard.press("Escape");

  // 2. text-only cards get a typographic cover, so headlines line up across a row
  const cov = await page.$$eval("#grid .card:not(.hero)", (els) => els.slice(0, 30).map((el) => ({
    img: !!el.querySelector(".thumb img"), cover: el.querySelector(".thumb.cover")?.textContent.trim() || "",
    h3: Math.round(el.querySelector("h3").getBoundingClientRect().top - el.getBoundingClientRect().top) })));
  const noImg = await page.$$eval("#grid .card:not(.hero)", (els) => els.filter((el) => !el.querySelector(".thumb img"))
    .map((el) => ({ cover: el.querySelector(".thumb.cover")?.textContent.trim() || "" })));
  check(noImg.length > 0 && noImg.every((x) => x.cover), `text-only cards show a cover with their topic (${noImg.length})`);
  await page.evaluate(() => document.querySelector("#grid .thumb.cover").closest(".card").scrollIntoView({ block: "center" }));
  await new Promise((r) => setTimeout(r, 900)); await shot(page, "7-covers");
  await page.evaluate(() => scrollTo(0, 0)); await new Promise((r) => setTimeout(r, 200));
  check(new Set(cov.map((x) => x.h3)).size === 1, "every card's headline starts at the same height", [...new Set(cov.map((x) => x.h3))].join(","));

  // 3. the category row tucks away while scrolling down, and comes back on the way up
  const chipsShown = () => page.$eval("#chips", (el) => el.getBoundingClientRect().height > 10);
  check(await chipsShown(), "categories show at the top of the page");
  for (let i = 0; i < 8; i++) { await page.evaluate(() => scrollBy(0, 300)); await new Promise((r) => setTimeout(r, 60)); }
  await page.waitForFunction(() => document.body.classList.contains("bar-tucked"), { timeout: 2000 }).catch(() => {});
  check(!(await chipsShown()), "scrolling down tucks the categories away");
  for (let i = 0; i < 2; i++) { await page.evaluate(() => scrollBy(0, -200)); await new Promise((r) => setTimeout(r, 60)); }
  await page.waitForFunction(() => !document.body.classList.contains("bar-tucked"), { timeout: 2000 }).catch(() => {});
  check(await chipsShown(), "scrolling up brings them back");
  await page.evaluate(() => scrollTo(0, 0));

  // 4 + 5. streak and review forecast
  const id = await page.$eval("#grid .card:not(.hero)", (el) => el.dataset.id);
  await readCard(page, id);
  await page.click(`${cardSel(id)} .back button[data-mark="got"]`);
  await page.waitForFunction(() => /1 day in a row/.test(document.getElementById("deckBox").textContent));
  check(true, "marking a card starts a 1-day streak");
  check((await text(page, "#deckBox")).includes("1 due tomorrow"), "the forecast says 1 due tomorrow", await text(page, "#deckBox"));
  await page.evaluate(() => {                     // studied on the two days before today as well
    const k = (d) => new Date(Date.now() - d * 864e5).toLocaleDateString("en-CA");
    localStorage.setItem("studyDays", JSON.stringify([k(2), k(1), k(0)]));
  });
  await page.reload({ waitUntil: "networkidle0" });
  check((await text(page, "#deckBox")).includes("3 days in a row"), "three days running shows a 3-day streak", await text(page, "#deckBox"));

  await page.evaluate(() => scrollTo(0, 0)); await new Promise((r) => setTimeout(r, 300));   // a reload keeps the scroll
  await shot(page, "7-deck-streak");
  // 6 + 7. polish
  eq(await page.$eval("#grid .card h3", (el) => getComputedStyle(el).textWrap), "balance", "headlines wrap in balanced lines");
  const credit = await page.$eval(".image-credit", (el) => parseFloat(getComputedStyle(el).fontSize));
  check(credit >= 11, "the image credit is at least 11px", String(credit));

  // 8. the About page wears the same masthead rules
  await page.goto(base + "/about.html", { waitUntil: "networkidle0" });
  const dl = await page.$eval("#aboutDateline", (el) => ({ t: el.textContent.replace(/\s+/g, " "), h: el.getBoundingClientRect().height,
    top: getComputedStyle(el.parentElement).borderTopWidth }));
  check(dl.h > 0 && dl.t.includes("Pipeline last ran"), "About has a dateline saying when the pipeline last ran", dl.t);
  eq(dl.top, "3px", "under the same heavy rule as the front page");
  await shot(page, "8-about");
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}

async function conceptExplorer(browser, base) {
  console.log("\nConcept Explorer: the terms in each story, explained and linked");
  const page = await freshPage(browser, base);
  await page.waitForFunction(() => window.conceptsById && conceptsById.size > 0, { timeout: 10000 });
  // a card that has concepts
  const id = await page.$$eval("#grid .card:not(.hero)", (els) => els.map((e) => e.dataset.id).find((i) => (conceptsOf(i) || []).length));
  check(!!id, "cards on the first page have concepts");
  const want = await page.evaluate((i) => conceptsOf(i).map((c) => c.term), id);
  await readCard(page, id);
  const shown = await page.$$eval(`${cardSel(id)} .back [data-concept]`, (bs) => bs.map((b) => b.textContent.trim()));
  eq(JSON.stringify(shown), JSON.stringify(want), "flipping shows the card's concepts on the back");

  await page.click(`${cardSel(id)} .back [data-concept]`);
  await page.waitForSelector("#conceptView:not([hidden])");
  const c = await page.evaluate((i) => { const x = conceptsOf(i)[0]; return { id: x.id, term: x.term, n: x.count, def: x.definition, cards: x.cards }; }, id);
  eq(await text(page, "#conceptTitle"), c.term, "the panel is titled with the concept");
  check((await text(page, "#conceptMeta")).includes(`${c.n} card`), "it says how many cards mention it", await text(page, "#conceptMeta"));
  const def = await text(page, "#conceptDef");
  check(c.def ? def === c.def : /not defined yet/i.test(def), "it shows the definition, or says honestly there isn't one yet", def);
  const listed = await page.$$eval("#conceptCards [data-card]", (bs) => bs.map((b) => b.dataset.card));
  check(listed.length > 0 && listed.length <= 8 && listed.every((x) => c.cards.includes(x)), `it lists up to 8 of its cards (${listed.length})`);
  check(new URL(page.url()).searchParams.get("concept") === c.id, "the concept is in the address bar, so it can be shared");
  await shot(page, "9-concept");

  await page.keyboard.press("Escape");
  await page.waitForSelector("#conceptView", { hidden: true });
  check(!new URL(page.url()).searchParams.has("concept"), "Esc closes it and clears the address bar");

  // a shared link opens straight to the concept, and "Study all" studies its cards
  await page.goto(`${base}/?concept=${c.id}`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#conceptView:not([hidden])");
  eq(await text(page, "#conceptTitle"), c.term, "a ?concept= link opens that concept");
  await page.click('#conceptView [data-do="study-concept"]');
  await page.waitForSelector("#studyView:not([hidden]) #studyStage .card");
  check(await page.evaluate((ids) => deck.length === ids.length && deck.every((d) => ids.includes(d.id)), c.cards),
    `“Study all” opens study mode with its ${c.n} cards`);
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}

async function factCheckAndHype(browser, base) {
  console.log("\nFact check and hype detector (from feature/fact-checker)");
  const page = await freshPage(browser, base);
  // the dialog: header button and the F key open it, Esc closes it
  await page.click("#hypeOpen");
  await page.waitForSelector("#hypeView:not([hidden])");
  eq(await text(page, "#hypeTitle"), "Fact check", "the header button opens the Fact check dialog");
  const ex = await page.$$eval("#hypeExamples .fc-example", (bs) => bs.map((b) => b.dataset.example));
  check(ex.length >= 2 && ex.includes("Apple acquires OpenAI for $500 billion"), `it offers example claims (${ex.length})`);
  check(await page.evaluate(() => document.activeElement === document.querySelector("#hypeInput")), "the claim box has focus");
  await shot(page, "10-fact-check");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#hypeView", { hidden: true });
  check(true, "Esc closes it");
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press("f");
  await page.waitForSelector("#hypeView:not([hidden])");
  check(true, "F opens it from the keyboard");
  eq(await page.$eval("#hypeInput", (t) => t.value), "", "without typing the “f” into the claim box");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#hypeView", { hidden: true });

  // hype scores come from the pipeline; give two cards one, the way scraper/hype.py writes them
  const ids = await page.evaluate(() => {
    const [a, b] = cards.slice(0, 2);
    a.hype = { score: 0.82, headline: 0.21, scored: "title" }; a.source_title = "You won't believe this";
    b.hype = { score: 0.12, headline: 0.1, scored: "headline" };
    syncHypeUI(); render(); return [a.id, b.id];
  });
  eq(await page.$eval(cardSel(ids[0]), (el) => el.querySelector(".hype-badge")?.textContent.trim() || ""), "Hype 82%",
    "a hyped card shows a Hype badge");
  check(await page.$eval(cardSel(ids[1]), (el) => !el.querySelector(".hype-badge")), "a calm card shows none");
  const back = await page.$eval(cardSel(ids[0]), (el) => el.querySelector(".back").textContent.replace(/\s+/g, " "));
  check(back.includes("Original title") && back.includes("Hype 82% → 21% after LLM"), "the back shows the original title and the hype before / after the LLM");
  await page.select("#tone", "hype");
  await page.waitForFunction(() => document.querySelectorAll("#grid .card").length === 1);
  eq(await page.$eval("#grid .card", (el) => el.dataset.id), ids[0], "“Hype only” leaves just the hyped card");
  eq(new URL(page.url()).searchParams.get("tone"), "hype", "the tone is in the address bar");
  eq(await text(page, "#filterBadge"), "1", "the Filters & sort badge counts it");
  await page.select("#tone", "calm");
  await page.waitForFunction(() => document.querySelectorAll("#grid .card").length === 1);
  eq(await page.$eval("#grid .card", (el) => el.dataset.id), ids[1], "“Calm only” leaves just the calm card");
  await page.click("#clearAll");
  await page.waitForFunction(() => document.querySelectorAll("#grid .card").length > 2);
  eq(await page.$eval("#tone", (s) => s.value), "", "Clear filters resets the tone");
  await page.evaluate(() => openHype());
  check((await text(page, "#hypeDeck")).startsWith("Hype in this deck: 1 of 2 cards"), "the dialog summarises hype in the deck");
  await page.click("#hypeShow");
  await page.waitForSelector("#hypeView", { hidden: true });
  eq(await page.$eval("#tone", (s) => s.value), "hype", "“Show them” filters the grid to hyped cards");

  if (process.env.FACTCHECK_LIVE) {                // downloads ~130 MB of models, so only on request
    await page.evaluate(() => openHype());
    await page.type("#hypeInput", "Apple acquires OpenAI for $500 billion");
    await page.click("#fcGo");
    await page.waitForSelector("#fcResult:not([hidden])", { timeout: 240000 });
    check(await page.$eval("#fcResult", (el) => el.classList.contains("v-unverified")), "a made-up claim is “Not found”");
    check(!(await page.$eval("#hypeResult", (el) => el.hidden)), "and gets a hype reading");
    eq(await text(page, "#fcResult .fc-icon"), "?", "the verdict shows its symbol");
    check(await contrastOf(page, "#fcResult .fc-icon") >= 3, "and the symbol is readable on its circle");
    await shot(page, "10-fact-check-result");
  }
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();

  const about = await freshAbout(browser, base);
  check(await about.$eval("#fcTable", (el) => !!el.querySelector("table")), "About shows the fact checker's measured results");
  check(await about.$eval("#hypeTable", (el) => !!el.querySelector("table")), "and the hype detector's model comparison");
  check(await about.$$eval("#hypeCurve .bar, #hypeCurve .bars > *", (b) => b.length) > 0, "and its training curve");
  await about.$eval("#factcheck", (el) => el.scrollIntoView());
  await shot(about, "11-about-factcheck");
  check(about.errors.length === 0, "no JavaScript errors on About", about.errors.join(" | "));
  await about.browserContext().close();
}
async function askTheNews(browser, base) {
  console.log("\nAsk the news (retrieval over the cards + Groq answer with citations)");
  const page = await freshPage(browser, base);
  if (!process.env.ASK_LIVE) {
    // offline and deterministic: the search model can't load (keyword fallback), and Groq is answered by a stub
    await page.evaluate(() => { tfLib = Promise.reject(new Error("offline test")); tfLib.catch(() => {}); });
  }
  await page.evaluate(() => {
    window.groqCalls = [];
    window.groqReply = { status: 200, text: "" };
    const real = window.fetch;
    window.fetch = async (url, opts) => {
      if (!String(url).startsWith("https://api.groq.com/")) return real(url, opts);
      window.groqCalls.push({ url: String(url), auth: opts.headers.authorization, body: JSON.parse(opts.body) });
      const { status, text } = window.groqReply;
      return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status });
    };
  });
  await page.click("#askOpen");
  await page.waitForSelector("#askView:not([hidden])");
  eq(await text(page, "#askTitle"), "Ask the news", "the header button opens Ask the news");
  check(await page.evaluate(() => document.activeElement === document.querySelector("#askInput")), "the question box has focus");
  const ex = await page.$$eval("#askExamples .fc-example", (bs) => bs.map((b) => b.dataset.example));
  check(ex.length >= 3 && ex.some((x) => / this week\?$/.test(x)), `it offers example questions (${ex.length})`);
  await page.keyboard.press("Escape");
  await page.waitForSelector("#askView", { hidden: true });
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press("q");
  await page.waitForSelector("#askView:not([hidden])");
  eq(await page.$eval("#askInput", (t) => t.value), "", "Q opens it, without typing the “q”");

  // retrieval: dates and company names narrow the deck before ranking
  const r = await page.evaluate(async () => {
    const co = Object.entries(cards.flatMap((c) => c.companies || []).reduce((n, x) => ((n[x] = (n[x] || 0) + 1), n), {}))
      .sort((a, b) => b[1] - a[1])[0][0];
    const a = await askRetrieve(`What did ${co} announce this week?`);
    const t = await askRetrieve("What happened today?");
    const lc = co.toLowerCase();
    return { co, n: a.hits.length, aboutCo: a.hits.every((h) => (h.card.companies || []).some((x) => x.toLowerCase() === lc) || h.card._text.includes(lc)),
      week: a.hits.every((h) => latestAdded - ts(h.card.added) < 7 * DAY), applied: a.applied.join(" · "),
      today: t.hits.length > 0 && t.hits.every((h) => latestAdded - ts(h.card.added) < DAY) };
  });
  check(r.n > 0 && r.aboutCo, `a question about ${r.co} only uses cards about ${r.co}`, JSON.stringify(r));
  check(r.week && /this week/.test(r.applied), "“this week” keeps it to the last 7 days", r.applied);
  check(r.today, "“today” keeps it to the latest day");

  // no key: quotes from the top cards, with citations
  await page.evaluate(() => localStorage.removeItem("groqKey"));
  await page.type("#askInput", `What did ${r.co} announce this week?`);
  await page.click("#askGo");
  await page.waitForSelector("#askResult:not([hidden])", { timeout: process.env.ASK_LIVE ? 120000 : 15000 });
  check(await page.$$eval("#askResult .ask-quotes .fc-quote", (q) => q.length) >= 1, "without a key it quotes the most relevant lines");
  check((await text(page, "#askResult .ask-note")).includes("No Groq key"), "and says a key gives a written answer");
  eq(await page.evaluate(() => window.groqCalls.length), 0, "and never calls Groq");

  // with a key: the LLM's answer, its citations turned into buttons, and uncited sentences flagged
  await page.click("#askResult [data-ask-do=key]");
  await page.type("#askKey", "gsk_test_1234");
  await page.click("#askKeySave");
  eq(await page.evaluate(() => JSON.parse(localStorage.getItem("groqKey"))), "gsk_test_1234", "the key is saved in this browser");
  check((await text(page, "#askKeyState")).includes("…1234"), "and the panel shows only its last 4 characters");
  await page.evaluate(() => { window.groqReply.text = "They shipped a new model [1]. It also signed a deal. [2] Rivals reacted quickly."; });
  await page.click("#askGo");
  await page.waitForSelector("#askResult .ask-answer .cite");
  const call = await page.evaluate(() => window.groqCalls.at(-1));
  eq(call.auth, "Bearer gsk_test_1234", "the key goes only in the Groq request header");
  eq(call.body.model, "openai/gpt-oss-120b", "it asks gpt-oss-120b first");
  check(call.body.messages[1].content.includes("[1] ") && call.body.messages[1].content.includes(`QUESTION: What did ${r.co}`),
    "the prompt holds the numbered cards and the question");
  eq(await page.$$eval("#askResult .ask-answer .cite", (b) => b.length), 2, "both citations become buttons");
  eq(await page.$$eval("#askResult .uncited", (s) => s.length), 1, "the sentence with no citation is flagged");
  eq(await page.$$eval("#askResult .ask-src .fc-tag.sup", (s) => s.length), 2, "the cited cards are marked in the list");
  await shot(page, "12-ask-the-news");
  const cid = await page.$eval("#askResult .ask-answer .cite", (b) => b.dataset.askOpen);
  await page.click("#askResult .ask-answer .cite");
  await page.waitForSelector("#studyView:not([hidden])");
  eq(await page.$eval("#studyStage .card", (el) => el.dataset.id), cid, "clicking a citation opens that card");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#studyView", { hidden: true });

  // errors: a rejected key, and every model out of quota
  await page.evaluate(() => { window.groqReply = { status: 401, text: "" }; openAsk(); });
  await page.click("#askGo");
  await page.waitForFunction(() => /didn't accept this key/.test(document.getElementById("askStatus").textContent));
  check(true, "a rejected key gets a clear message");
  await page.evaluate(() => { window.groqReply = { status: 429, text: "" }; window.groqCalls = []; });
  await page.click("#askGo");
  await page.waitForFunction(() => /couldn't answer right now/.test(document.getElementById("askStatus").textContent));
  eq(await page.evaluate(() => window.groqCalls.length), 3, "when rate limited it tries the next models, then says so");
  await page.click("#askKeyBox summary");
  await page.click("#askKeyForget");
  eq(await page.evaluate(() => localStorage.getItem("groqKey")), null, "Forget removes the key");
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}
// a stand-in for Kokoro: each sentence becomes a short silent WAV, and we record what it was asked to say
const fakeTTS = (secs) => {
  const wav = (sec, rate = 8000) => {
    const n = Math.round(sec * rate), b = new ArrayBuffer(44 + n * 2), v = new DataView(b);
    const w = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
    w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, n * 2, true);
    return new Blob([b], { type: "audio/wav" });
  };
  window.said = []; window.busy = 0; window.maxBusy = 0; window.loads = 0;
  briefLoadTTS = async (progress) => {
    window.loads++;
    progress({ status: "progress", name: "kokoro", file: "model_quantized.onnx", loaded: 46e6, total: 92e6 });
    progress({ status: "done", name: "kokoro", file: "model_quantized.onnx" });
    return { generate: async (text) => {
      window.busy++; window.maxBusy = Math.max(window.maxBusy, window.busy);
      await new Promise((r) => setTimeout(r, 30));
      window.busy--; window.said.push(text);
      return { toBlob: () => wav(secs) };
    } };
  };
};
async function audioBriefing(browser, base) {
  console.log("\nAudio briefing, live in the browser (no pre-made audio)");
  const page = await freshPage(browser, base);
  await page.evaluate(() => { briefFile = null; briefFileLoading = Promise.resolve(null); syncBriefButton(); });
  await page.evaluate(fakeTTS, 0.7);
  const btn = await page.$eval("#briefPlay", (b) => ({ hidden: b.hidden, label: b.textContent.trim() }));
  check(!btn.hidden && /^Play .+ briefing$/.test(btn.label), "the masthead offers the briefing", btn.label);
  const top = await page.evaluate(() => briefCards().map((c) => ({ id: c.id, headline: c.headline })));
  eq(top.length, 5, "it covers the edition's top 5 stories");

  await page.click("#briefPlay");
  await page.waitForSelector("#briefBar:not([hidden])");
  await page.waitForFunction(() => /^Story 1 of 5$/.test(document.getElementById("briefPos").textContent), { timeout: 20000 });
  check(true, "the player opens and reaches story 1");
  const said = await page.evaluate(() => window.said.slice());
  check(/top five stories/.test(said[0]), "it opens with an intro", said[0]);
  check(said[1].startsWith("Story one, from ") && said[1].includes(top[0].headline.replace(/[“”"]/g, "").slice(0, 25)),
    "then reads story one's source and headline", said[1]);
  eq(await text(page, "#briefTitle"), top[0].headline, "the player shows the story being read");
  check((await text(page, "#briefVoice")).includes("Kokoro-82M"), "and names the voice model");
  check(await page.evaluate(() => !document.getElementById("briefAudio").paused), "audio is playing");
  const lit = await page.evaluate((id) => document.querySelector(`#grid .card[data-id="${id}"]`)?.classList.contains("briefing-now") ?? null, top[0].id);
  check(lit !== false, "the card being read is highlighted in the grid");
  await shot(page, "13-audio-briefing");

  // controls: pause, B, next, previous
  await page.click("#briefToggle");
  check(await page.evaluate(() => document.getElementById("briefAudio").paused), "Pause pauses it");
  eq(await page.$eval("#briefToggle", (b) => b.getAttribute("aria-label")), "Play", "and the button becomes Play");
  const before = await page.evaluate(() => window.said.length);
  await new Promise((r) => setTimeout(r, 1200));
  eq(await text(page, "#briefPos"), "Story 1 of 5", "while paused it stays on the story");
  check(await page.evaluate((n) => window.said.length <= n + 1, before), "and doesn't race ahead making speech");
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press("b");
  await page.waitForFunction(() => !document.getElementById("briefAudio").paused);
  check(true, "B resumes it");
  await page.click("#briefNext");
  await page.waitForFunction(() => document.getElementById("briefPos").textContent === "Story 2 of 5");
  eq(await text(page, "#briefTitle"), top[1].headline, "Next skips to story 2");
  await page.click("#briefPrev");
  await page.waitForFunction(() => document.getElementById("briefPos").textContent === "Story 1 of 5");
  check(true, "Previous goes back to story 1");
  check(await page.evaluate(() => window.maxBusy) === 1, "speech is generated one sentence at a time");
  eq(await page.evaluate(() => window.loads), 1, "the voice model loads once");

  // open the story being read: study mode opens above, the player stays
  await page.click("#briefTitle");
  await page.waitForSelector("#studyView:not([hidden])");
  eq(await page.$eval("#studyStage .card", (el) => el.dataset.id), top[0].id, "clicking the headline opens that card");
  check(await page.$eval("#briefBar", (b) => !b.hidden), "and the briefing keeps going");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#studyView", { hidden: true });

  // to the end
  for (let k = 0; k < 5; k++) { await page.click("#briefNext"); await new Promise((r) => setTimeout(r, 150)); }
  await page.waitForFunction(() => document.getElementById("briefPos").textContent === "Briefing finished", { timeout: 15000 });
  check((await page.evaluate(() => window.said.at(-1))).startsWith("That's the briefing"), "it signs off at the end");
  eq(await page.$eval("#briefToggle", (b) => b.getAttribute("aria-label")), "Play again", "then offers to play again");
  await page.click("#briefClose");
  check(await page.$eval("#briefBar", (b) => b.hidden), "✕ closes the player");
  check(await page.evaluate(() => !document.querySelector(".card.briefing-now") && !document.body.classList.contains("briefing")),
    "and clears the highlight");
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();

  // the AI voice can't load: the browser's own voice reads the same script
  const p2 = await freshPage(browser, base);
  await p2.evaluate(() => {
    briefFile = null; briefFileLoading = Promise.resolve(null); syncBriefButton();
    window.spoken = [];
    briefLoadTTS = async () => { throw new Error("offline test"); };
    briefSpeak = (t) => { window.spoken.push(t); return new Promise((r) => { B.stop = r; setTimeout(r, 40); }); };
  });
  await p2.click("#briefPlay");
  await p2.waitForFunction(() => window.spoken.length >= 3);
  check((await text(p2, "#briefVoice")).includes("browser's voice"), "if the AI voice can't load, the browser's voice reads it");
  check(/top five stories/.test(await p2.evaluate(() => window.spoken[0])), "with the same script");
  await p2.waitForFunction(() => document.getElementById("briefPos").textContent === "Briefing finished", { timeout: 15000 });
  check(true, "to the end");
  check(p2.errors.length === 0, "no JavaScript errors", p2.errors.join(" | "));
  await p2.browserContext().close();

  if (process.env.BRIEF_LIVE) {                    // the real Kokoro model (~92 MB download)
    const p3 = await freshPage(browser, base);
    await p3.evaluate(() => { briefFile = null; briefFileLoading = Promise.resolve(null); syncBriefButton(); });
    await p3.click("#briefPlay");
    await p3.waitForFunction(() => !document.getElementById("briefAudio").paused && /Kokoro/.test(document.getElementById("briefVoice").textContent),
      { timeout: 300000 });
    check(true, "the real Kokoro model loads and speaks");
    const dur = await p3.waitForFunction(() => { const d = document.getElementById("briefAudio").duration; return isFinite(d) && d; }).then((h) => h.jsonValue());
    check(dur > 1, `the intro is real speech (${dur.toFixed(1)} s)`);
    check(p3.errors.length === 0, "no JavaScript errors", p3.errors.join(" | "));
    await p3.browserContext().close();
  }
}
async function briefingFromPipeline(browser, base) {
  console.log("\nAudio briefing, voiced by the pipeline (docs/briefing.m4a)");
  const page = await freshPage(browser, base);
  await page.evaluate(fakeTTS, 0.5);                  // counts any use of the in-browser model (there should be none)
  const f = await page.evaluate(async () => { await loadBriefFile(); return briefFile && { n: briefFile.list.length, dur: briefFile.duration,
    segs: briefFile.segments, ids: briefFile.cards, heads: briefFile.list.map((c) => c.headline) }; });
  check(!!f, "the pipeline's briefing matches stories in the deck");
  if (!f) return page.browserContext().close();
  check(/^Play .+ briefing · \d+ min$/.test(await text(page, "#briefPlay")), "the button says how long it is", await text(page, "#briefPlay"));
  const t0 = Date.now();
  await page.click("#briefPlay");
  await page.waitForFunction(() => { const a = document.getElementById("briefAudio"); return !a.paused && a.currentTime > 0; }, { timeout: 5000 });
  check(Date.now() - t0 < 3000, `it starts playing at once (${Date.now() - t0} ms)`);
  eq(await page.evaluate(() => window.loads), 0, "without loading the voice model in the browser");
  check((await text(page, "#briefVoice")).includes("voiced by the pipeline"), "and says the pipeline voiced it");
  const dur = await page.evaluate(() => document.getElementById("briefAudio").duration);
  check(Math.abs(dur - f.dur) < 1, `the file is the whole briefing (${dur.toFixed(1)} s)`);
  // skipping moves the playhead, instantly
  await page.click("#briefNext");
  await page.waitForFunction(() => document.getElementById("briefPos").textContent === "Story 1 of " + briefFile.list.length);
  await page.click("#briefNext");
  await page.waitForFunction(() => document.getElementById("briefPos").textContent === "Story 2 of " + briefFile.list.length);
  const s2 = f.segs.find((x) => x.story === 1);
  const at = await page.evaluate(() => document.getElementById("briefAudio").currentTime);
  check(Math.abs(at - s2.start) < 0.6, `Next jumps to story 2's start (${at.toFixed(1)} s, sentence at ${s2.start} s)`);
  eq(await text(page, "#briefTitle"), f.heads[1], "and shows its headline");
  // the playhead drives the highlight: seek into story 3 and the player follows
  const s3 = f.segs.find((x) => x.story === 2);
  await page.evaluate((t) => { document.getElementById("briefAudio").currentTime = t; }, s3.start + 1);
  await page.waitForFunction(() => document.getElementById("briefPos").textContent === "Story 3 of " + briefFile.list.length);
  eq(await text(page, "#briefLine"), s3.text, "the sentence line follows the audio");
  await page.click("#briefToggle");
  check(await page.evaluate(() => document.getElementById("briefAudio").paused), "Pause is instant");
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press("b");
  await page.waitForFunction(() => !document.getElementById("briefAudio").paused);
  check(true, "and so is resume (B)");
  await shot(page, "14-briefing-pipeline");
  await page.evaluate((t) => { document.getElementById("briefAudio").currentTime = t; }, f.dur - 0.6);
  await page.waitForFunction(() => document.getElementById("briefPos").textContent === "Briefing finished", { timeout: 8000 });
  check(true, "it finishes at the end of the file");
  await page.click("#briefClose");
  // a broken file falls back to the voice model in the browser
  await page.evaluate(() => { briefFile.file = "missing.m4a"; document.getElementById("briefAudio").removeAttribute("src"); });
  await page.click("#briefPlay");
  await page.waitForFunction(() => /on your device/.test(document.getElementById("briefVoice").textContent), { timeout: 8000 });
  check(await page.evaluate(() => window.loads) === 1, "if the file can't play, the in-browser voice takes over");
  await page.click("#briefClose");
  check(page.errors.length === 0, "no JavaScript errors", page.errors.join(" | "));
  await page.browserContext().close();
}
async function freshAbout(browser, base) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(e.message));
  await page.goto(base + "/about.html", { waitUntil: "networkidle0" });
  return page;
}

// ---------- run ----------
fs.mkdirSync(SHOTS, { recursive: true });
const server = await serve();
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await puppeteer.launch({ executablePath: CHROME, headless: !process.env.HEADED, slowMo: process.env.HEADED ? 40 : 0 });
try {
  for (const scenario of [readThenGotIt, keyboardGotIt, studyModeGotIt, dueReviewGotIt, forYouRecommendations, daySections, mastheadRules, deckAndPolish, conceptExplorer, factCheckAndHype, askTheNews, briefingFromPipeline, audioBriefing]) {
    try { await scenario(browser, base); }
    catch (e) { failed++; console.log(`  \x1b[31m✗ ${scenario.name} crashed: ${e.message}\x1b[0m`); }
  }
} finally {
  await browser.close();
  server.close();
}
console.log(`\n${passed} passed, ${failed} failed  (screenshots in e2e/screenshots/)`);
process.exit(failed ? 1 : 0);
