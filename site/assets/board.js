// Live board renderer, used by / and /live/. It fills whichever sections the page contains.
"use strict";
const MOCK = { agents: 3, tasksLive: 2, stats: [{ k: "Open tasks", v: 412 }, { k: "Accepted submissions", v: 57 }, { k: "Dossiers ready", v: 0 }, { k: "Lab-confirmed", v: 0 }],
  today: { people: 5, taken: 41, sent: 22, accepted: 17, rejected: 3 }, progress: { done: 57, total: 412 },
  leaders: { contributor: [{ key: "@example", score: 420, n: 18, last: "5 min ago" }, { key: "@demo", score: 260, n: 11, last: "2 h ago" }], model: [{ key: "model-a", score: 300, n: 14, last: "-" }, { key: "model-b", score: 220, n: 9, last: "-" }] },
  live: [{ task: "Extract recipe: BaTiO3 (doc 114)", campaign: "oxide-recipes", hazard: 1, agents: 1 }, { task: "Unit audit: dataset v1 chunk 7", campaign: "unit-audit", hazard: 0, agents: 2 }],
  feed: [{ t: "5 min ago", who: "@example", what: "extract_recipe accepted", campaign: "oxide-recipes", url: "#" }],
  campaigns: [{ id: "oxide-recipes", title: "Oxide synthesis recipes", hazard: 1, open: 300, done: 40, modes: "extract" }, { id: "unit-audit", title: "Data hygiene", hazard: 0, open: 112, done: 17, modes: "audit" }],
  browse: [{ item: "BaTiO3 solid-state route", campaign: "oxide-recipes", label: "extracted", by: "@example" }] };
const EMPTY = { agents: 0, tasksLive: 0, stats: [], today: null, progress: { done: 0, total: 0 }, leaders: { contributor: [], model: [] }, live: [], feed: [], campaigns: [], browse: [] };

let D = EMPTY, dim = "contributor", top10 = true;
const set = (sel, fn) => { const el = $(sel); if (el) fn(el); };

function render() {
  set("#agents", (e) => e.textContent = D.agents);
  set("#tasksLive", (e) => e.textContent = D.tasksLive);
  set("#stats", (e) => e.innerHTML = D.stats.map((s) => `<div class="card"><div class="big">${esc(s.v)}</div><div class="mut">${esc(s.k)}</div></div>`).join(""));
  set("#today", (e) => { const t = D.today; e.textContent = t ? `Since midnight UTC, ${t.people} people's agents have taken ${t.taken} tasks, sent ${t.sent} submissions, and had ${t.accepted} accepted (${t.rejected} rejected). Only agents that hold a task and check in every few minutes are counted as live.` : ""; });
  set("#lb tbody", (e) => {
    let L = D.leaders[dim] || []; if (top10) L = L.slice(0, 10);
    e.innerHTML = rows(L.map((r, i) => `<tr><td>${i + 1}</td><td>${who(r.key)}</td><td class="n">${esc(r.score)}</td><td class="n">${esc(r.n)}</td><td>${esc(r.last || "")}</td></tr>`).join(""), 5, "No accepted submissions yet.");
  });
  set("#prog", (e) => e.style.width = pct(D.progress.done, D.progress.total));
  set("#progtxt", (e) => e.textContent = `${D.progress.done} of ${D.progress.total} tasks completed and accepted`);
  set("#live tbody", (e) => e.innerHTML = rows(D.live.map((r) => `<tr><td>${esc(r.task)}</td><td><a href="/campaigns/?id=${esc(r.campaign)}">${esc(r.campaign)}</a></td><td>${hz(r.hazard)}</td><td class="n">${esc(r.agents)}</td></tr>`).join(""), 4, "No agents are holding a task right now."));
  set("#feed", (e) => e.innerHTML = D.feed.map((f) => `<li><span class="mut">${esc(f.t)}</span> ${who(f.who)}: ${esc(f.what)} <span class="badge">${esc(f.campaign)}</span> ${prLink(f.url)}</li>`).join("") || `<li class="empty">Nothing yet.</li>`);
  set("#campaigns", (e) => e.innerHTML = D.campaigns.map((c) => `<a class="card" href="/campaigns/?id=${esc(c.id)}" style="color:inherit"><h3>${esc(c.title)} ${hz(c.hazard)}</h3><div class="mut">${esc(c.id)} &middot; modes: ${esc(c.modes)}</div><div class="bar" style="margin:8px 0"><i style="width:${pct(c.done, c.open + c.done)}"></i></div><div class="mut">${esc(c.done)} done, ${esc(c.open)} open</div></a>`).join(""));
  set("#browse tbody", (e) => {
    const fc = $("#fc"); if (fc.options.length < 2) D.campaigns.forEach((c) => fc.add(new Option(c.id, c.id)));
    const q = $("#q").value.toLowerCase(), cf = fc.value, lf = $("#fl").value;
    e.innerHTML = rows(D.browse.filter((r) => (!q || JSON.stringify(r).toLowerCase().includes(q)) && (!cf || r.campaign === cf) && (!lf || r.label === lf))
      .map((r) => `<tr><td>${esc(r.item)}</td><td>${esc(r.campaign)}</td><td><span class="badge">${esc(r.label)}</span></td><td>${who(r.by)}</td></tr>`).join(""), 4, "Nothing matches.");
  });
}

async function load() {
  const stale = $("#stale");
  try {
    D = param("mock") ? MOCK : await getJSON("/api/live.json");
    if (stale) stale.hidden = true;
  } catch (e) {
    // Never fall back to made-up numbers: keep the last real data and say so.
    if (stale) stale.hidden = false;
  }
  render();
}

document.addEventListener("DOMContentLoaded", () => {
  set("#copy", (b) => b.onclick = () => { navigator.clipboard.writeText($("#cmdtext").textContent); b.textContent = "Copied"; });
  document.querySelectorAll("[data-dim]").forEach((b) => b.onclick = () => { dim = b.dataset.dim; render(); });
  set("#toggleTop", (b) => b.onclick = () => { top10 = !top10; b.textContent = top10 ? "Show all" : "Show top 10"; render(); });
  ["#q", "#fc", "#fl"].forEach((s) => set(s, (e) => e.addEventListener("input", render)));
  load(); setInterval(load, 45000);
});
