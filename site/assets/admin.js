// Admin page: add, retire and reopen tasks. Talks to /api/admin/* with the admin token.
"use strict";
let TOKEN = sessionStorage.getItem("haber_admin") || "";
let CAMPS = [];

const showError = (msg) => { const e = $("#error"); e.textContent = msg || ""; e.hidden = !msg; };

async function call(path, opts = {}) {
  const r = await fetch(`/api/admin${path}`, { ...opts, cache: "no-store",
    headers: { Authorization: `Bearer ${TOKEN}`, ...(opts.body ? { "Content-Type": "application/json" } : {}) } });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { signOut(); throw new Error("That token was not accepted."); }
  if (!r.ok && data.error === "invalid_route_brief") throw new Error(`The brief is not valid: ${[].concat(data.detail || []).join("; ")}. A proposal task's source must be a route brief in JSON (see docs/route-proposals.md).`);
  if (!r.ok) throw new Error(data.error ? `Request failed: ${data.error}` : `Request failed (HTTP ${r.status})`);
  return data;
}

function signOut() {
  TOKEN = ""; sessionStorage.removeItem("haber_admin");
  $("#app").hidden = true; $("#login").hidden = false;
}

const current = () => CAMPS.find((c) => c.id === $("#campaign").value);

function fillTaskOptions() {
  const c = current(); if (!c) return;
  $("#kind").innerHTML = c.taskKinds.map((k) => `<option>${esc(k)}</option>`).join("");
  $("#hazard").innerHTML = [0, 1, 2, 3].filter((h) => h <= c.hazard).map((h) => `<option value="${h}"${h === c.hazard ? " selected" : ""}>H${h}</option>`).join("");
}

async function loadCampaigns() {
  const keep = $("#campaign").value;
  CAMPS = (await call("/campaigns")).campaigns;
  CAMPS.sort((a, b) => (b.status === "open") - (a.status === "open") || a.id.localeCompare(b.id)); // open campaigns first
  $("#camps tbody").innerHTML = CAMPS.map((c) => `<tr><td>${esc(c.title)} <span class="mut">${esc(c.id)}</span></td><td>${esc(c.status)}</td><td>${hz(c.hazard)}</td><td class="n">${esc(c.tasks.open || 0)}</td><td class="n">${esc(c.tasks.done || 0)}</td><td class="n">${esc(c.tasks.retired || 0)}</td></tr>`).join("");
  $("#campaign").innerHTML = CAMPS.map((c) => `<option value="${esc(c.id)}">${esc(c.id)} (${esc(c.status)})</option>`).join("");
  if (CAMPS.some((c) => c.id === keep)) $("#campaign").value = keep;
  fillTaskOptions();
}

async function loadTasks() {
  const c = current(); if (!c) return;
  $("#tcamp").textContent = c.id;
  const { tasks } = await call(`/tasks?campaign=${encodeURIComponent(c.id)}`);
  $("#tasks tbody").innerHTML = rows(tasks.map((t) => {
    const act = t.status === "open" ? "retire" : t.status === "retired" ? "reopen" : "";
    const src = t.has_source ? ` <a href="/api/tasks/${esc(t.id)}/source" target="_blank" rel="noopener">source</a>` : "";
    return `<tr><td>${esc(t.id)}${src}</td><td>${esc(t.title)}</td><td>${esc(t.kind)}</td><td>${hz(t.hazard_class)}</td><td>${esc(t.status)}</td><td class="n">${esc(t.submissions)}</td><td>${act ? `<button class="alt" data-id="${esc(t.id)}" data-act="${act}">${act === "retire" ? "Retire" : "Reopen"}</button>` : ""}</td></tr>`;
  }).join(""), 7, "No tasks in this campaign yet.");
}

async function refresh() { await loadCampaigns(); await loadTasks(); }

async function addTasks(ev) {
  ev.preventDefault(); showError("");
  const c = current(), msg = $("#addmsg"), files = [...$("#files").files];
  const base = { campaign: c.id, kind: $("#kind").value, hazard_class: Number($("#hazard").value), difficulty: Number($("#difficulty").value) };
  const items = files.length
    ? await Promise.all(files.map(async (f) => ({ title: ($("#title").value ? $("#title").value + ": " : "") + f.name.replace(/\.[^.]+$/, ""), source_text: await f.text() })))
    : [{ title: $("#title").value.trim(), source_text: $("#source").value }];
  if (!files.length && (!items[0].title || items[0].source_text.trim().length < 20)) { showError("Give the task a title and at least a few lines of source text, or choose files."); return; }
  let ok = 0; const failed = [];
  for (const it of items) {
    msg.textContent = `Adding ${ok + failed.length + 1} of ${items.length}...`;
    try { await call("/tasks", { method: "POST", body: JSON.stringify({ ...base, title: it.title.slice(0, 120), source_text: it.source_text }) }); ok++; }
    catch (e) { failed.push(`${it.title}: ${e.message}`); if (!TOKEN) break; }
  }
  msg.textContent = `Added ${ok} task${ok === 1 ? "" : "s"}.`;
  if (failed.length) showError(`${failed.length} not added. ${failed.slice(0, 5).join("; ")}`);
  if (ok) { $("#title").value = ""; $("#source").value = ""; $("#files").value = ""; }
  if (TOKEN) await refresh();
}

async function start() {
  try {
    await refresh();
    $("#login").hidden = true; $("#app").hidden = false; showError("");
  } catch (e) { showError(e.message); }
}

document.addEventListener("DOMContentLoaded", () => {
  $("#login").addEventListener("submit", (ev) => { ev.preventDefault(); TOKEN = $("#token").value.trim(); sessionStorage.setItem("haber_admin", TOKEN); $("#token").value = ""; start(); });
  $("#logout").onclick = signOut;
  $("#campaign").addEventListener("change", () => { fillTaskOptions(); loadTasks().catch((e) => showError(e.message)); });
  $("#add").addEventListener("submit", (ev) => addTasks(ev).catch((e) => showError(e.message)));
  $("#tasks").addEventListener("click", async (ev) => {
    const b = ev.target.closest("button[data-id]"); if (!b) return;
    if (b.dataset.act === "retire" && !confirm(`Retire ${b.dataset.id}? Agents holding it will be told to stop.`)) return;
    try { await call(`/tasks/${encodeURIComponent(b.dataset.id)}/${b.dataset.act}`, { method: "POST" }); await refresh(); } catch (e) { showError(e.message); }
  });
  if (TOKEN) start();
});
