// Source-ingestion console. Talks to /api/admin/ingest/* with the admin token from the admin page.
// Everything shown comes from third-party data or the API and is escaped before it reaches the DOM.
"use strict";
const TOKEN = sessionStorage.getItem("haber_admin") || "";
let SOURCE = null, RUN = null, EXPORT = null, timer = null;

const showError = (msg) => { const e = $("#error"); e.textContent = msg || ""; e.hidden = !msg; if (msg) e.scrollIntoView({ block: "nearest" }); };
const me = () => $("#me").value.trim();
const when = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace("T", " ") : "");
const size = (n) => (n == null ? "?" : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} kB`);
const table = (sel, obj, empty) => { $(`${sel} tbody`).innerHTML = rows(Object.entries(obj || {}).sort().map(([k, v]) => `<tr><td>${esc(k)}</td><td class="n">${esc(v)}</td></tr>`).join(""), 2, empty); };
const REASONS = {
  licence_not_stated_by_repository: "the repository states no licence", repository_not_checked_yet: "the repository has not been checked yet",
  each_article_needs_its_own_approval: "each article needs its own approval", not_approved: "no reviewer has approved it", licence_ambiguous: "sources disagree about the licence",
  source_marked_restricted: "held back in the source registry", approved_artifact_changed: "the files changed after approval", noncommercial: "noncommercial licence",
  no_derivatives: "no-derivatives licence", source_denied: "denied in the source registry", private_review_run: "this was a private-review run",
  export_withdrawn: "this release was withdrawn", approval_changed_since_export: "the approval changed after this export was built", manifest_changed: "the manifest was altered",
};
const why = (codes) => (codes || []).map((c) => REASONS[c] || c).join("; ");

async function call(path, opts = {}) {
  const r = await fetch(`/api/admin/ingest${path}`, { ...opts, cache: "no-store",
    headers: { Authorization: `Bearer ${TOKEN}`, ...(opts.body ? { "Content-Type": "application/json" } : {}) } });
  if (opts.raw && r.ok) return r;
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { $("#app").hidden = true; $("#signin").hidden = false; throw new Error("Not signed in."); }
  if (!r.ok && !(opts.allowBlocked && r.status === 409 && data.blockers)) {
    const ERR = { licence_gate: "This source cannot be run yet", run_in_progress: "A run for this source is already in progress", evidence_incomplete: "That evidence is incomplete", scope_mismatch: "That evidence does not cover this kind of source", licence_ambiguous: "The licence is ambiguous", not_discovered: "Check the repository first", unrecognised_licence: "That licence was not recognised", invalid_body: "Some fields are missing or too short" };
    throw new Error(`${ERR[data.error] || data.error || `HTTP ${r.status}`}${data.detail ? `: ${data.detail}` : ""}${data.blockers ? ` (${why(data.blockers)})` : ""}`);
  }
  return data;
}
const send = (path, body, allowBlocked = false) => call(path, { method: "POST", body: JSON.stringify(body), allowBlocked });
function named() { if (me().length < 2) { showError("Enter your name at the top first."); $("#me").focus(); return false; } sessionStorage.setItem("haber_name", me()); return true; }

async function loadSources() {
  const { sources } = await call("/sources");
  $("#sources tbody").innerHTML = sources.map((s) => `<tr><td>${esc(s.title)}<br><span class="mut">${esc(s.id)}</span></td><td>${esc(s.repository)}</td>
    <td>${esc(s.licence.state)}${s.licence.spdx ? ` <span class="mut">${esc(s.licence.spdx)}</span>` : ""}${s.note ? `<br><span class="mut">${esc(s.note)}</span>` : ""}</td>
    <td class="n">${s.checked ? esc(s.artifacts) : ""}</td><td>${s.last_run ? `${esc(s.last_run.status)} <span class="mut">${esc(when(s.last_run.started_at))}</span>` : ""}</td>
    <td><button class="alt" data-source="${esc(s.id)}">Open</button></td></tr>`).join("");
}

async function loadSource(id) {
  const d = await call(`/sources/${encodeURIComponent(id)}`);
  SOURCE = d;
  $("#detail").hidden = false;
  $("#dtitle").textContent = d.config.title;
  const l = d.licence;
  $("#dlicence").innerHTML = `Licence: <b>${esc(l.state)}</b>${l.spdx ? ` (${esc(l.spdx)})` : ""}${l.blockers.length ? `. Not publishable: ${esc(why(l.blockers))}.` : ". Publishable."}`;
  $("#dnotes").textContent = [d.config.licensing.note, ...(d.listing?.notes || []), d.release ? `Checked ${when(d.release.discovered_at)}, version ${d.release.version ?? "unpinned"}.` : "Not checked yet."].filter(Boolean).join(" ");
  $("#files tbody").innerHTML = rows((d.listing?.artifacts || []).map((a) => `<tr><td>${esc(a.name)}</td><td class="n">${esc(size(a.size))}</td><td class="mut">${esc(a.checksum || "none published")}</td><td>${a.selected ? "yes" : `no: ${esc(a.skip_reason)}`}</td></tr>`).join(""), 4, d.release ? "No files are listed for this release." : "Check the repository to list this release's files.");
  const arts = d.articles.map((a) => a.doi);
  $("#evart").innerHTML = (arts.length ? arts : ["*"]).map((a) => `<option value="${esc(a)}">${a === "*" ? "the whole release" : esc(a)}</option>`).join("");
  $("#evscope").value = d.config.licensing.scope;
  $("#evidence tbody").innerHTML = rows(d.evidence.map((e) => `<tr><td>${e.origin === "reviewer" ? `Recorded by ${esc(e.recorded_by)}` : "Repository metadata"}<br><span class="mut">${esc(when(e.retrieved_at))}</span></td>
    <td>${esc(e.spdx || "none stated")}</td><td>${esc(e.scope)}${e.artifact !== "*" ? `<br><span class="mut">${esc(e.artifact)}</span>` : ""}</td><td>${esc((e.quotation || "").slice(0, 300))}<br><span class="mut">${esc(e.evidence_url)}</span></td>
    <td>${e.spdx ? `<button data-approve="${esc(e.id)}" data-artifact="${esc(e.artifact)}">Approve</button>` : ""}</td></tr>`).join(""), 5, "No evidence yet.");
  $("#approvals tbody").innerHTML = rows(d.approvals.map((a) => `<tr><td>${esc(a.id)}<br><span class="mut">${esc(when(a.approved_at))}</span></td><td>${esc(a.spdx)}</td><td>${a.artifact === "*" ? "whole release" : esc(a.artifact)}</td><td>${esc(a.reviewer)}</td><td>${esc(a.status)}${a.invalid_reason ? ` <span class="mut">${esc(a.invalid_reason)}</span>` : ""}</td></tr>`).join(""), 5, "No approvals.");
  $("#runs tbody").innerHTML = rows(d.runs.map((r) => `<tr><td>${esc(r.id)}${r.private_review ? ' <span class="mut">private</span>' : ""}</td><td>${esc(r.status)}${r.error ? `<br><span class="mut">${esc(r.error)}</span>` : ""}</td><td>${esc(r.stage)}</td><td>${esc(when(r.started_at))}</td><td>${esc(r.started_by)}</td><td><button class="alt" data-run="${esc(r.id)}">Open</button></td></tr>`).join(""), 6, "No runs yet.");
}

async function loadRun(id) {
  clearTimeout(timer);
  const r = await call(`/runs/${encodeURIComponent(id)}`);
  RUN = r;
  $("#runview").hidden = false;
  $("#rid").textContent = r.id;
  $("#rstatus").innerHTML = `<b>${esc(r.status)}</b> at stage ${esc(r.stage)}${r.private_review ? " (private review)" : ""}${r.error ? `. ${esc(r.error)}` : ""}`;
  table("#rcounts", r.counts, "Nothing yet.");
  table("#rscreen", { ...r.screening, ...Object.fromEntries(Object.entries(r.reasons).map(([k, v]) => [`reason: ${k}`, v])) }, "Not screened yet.");
  table("#rcands", r.candidates, "No candidates yet.");
  if (r.status === "queued" || r.status === "running") timer = setTimeout(() => loadRun(id).catch((e) => showError(e.message)), 3000);
  $("#exportview").hidden = !r.export;
  if (r.export) await loadExport(r.export);
}

async function loadExport(id) {
  const x = await call(`/exports/${encodeURIComponent(id)}`);
  EXPORT = x;
  $("#xid").textContent = x.id;
  const t = x.tasks || {};
  $("#xstatus").innerHTML = `<b>${esc(x.status)}</b>. ${x.blockers.length ? `Cannot be published: ${esc(why(x.blockers))}.` : "Ready to publish."} Live tasks from this release: ${esc(t.open || 0)} open, ${esc(t.done || 0)} done, ${esc(t.retired || 0)} retired.`;
  $("#xfiles").innerHTML = x.files.map((f) => `<a href="#" data-file="${esc(f)}">${esc(f)}</a>`).join(" · ");
  $("#publish").disabled = x.blockers.length > 0;
}

async function list(kind) {
  const isCand = kind === "candidates";
  const data = await call(isCand ? `/runs/${encodeURIComponent(RUN.id)}/candidates` : `/runs/${encodeURIComponent(RUN.id)}/records?status=${kind}`);
  const items = isCand ? data.candidates.map((c) => [c.id, `${c.kind}: ${c.title}`, `${c.input_mode}, ${c.status}`, c.id]) : data.records.map((r) => [r.id, `${r.target || r.kind}${r.paper_doi ? ` (${r.paper_doi})` : ""}`, JSON.parse(r.reasons).join(", "), ""]);
  $("#rlist").hidden = false; $("#preview").hidden = true;
  $("#rlist tbody").innerHTML = rows(items.map(([id, what, reason, cand]) => `<tr><td class="mut">${esc(id)}</td><td>${esc(what)}</td><td>${esc(reason)}</td><td>${cand ? `<button class="alt" data-cand="${esc(cand)}">Preview</button>` : ""}</td></tr>`).join(""), 4, "None (first 50 shown).");
}

async function publish(confirmIt) {
  if (!named()) return;
  let left = Math.min(Math.max(Number($("#plimit").value) || 0, 1), 5000), done = 0;
  const kinds = $("#pkind").value ? [$("#pkind").value] : undefined, msg = $("#pmsg");
  if (!confirmIt) {
    const r = await send(`/exports/${EXPORT.id}/publish`, { actor: me(), kinds }, true);
    msg.textContent = r.blockers.length ? `Blocked: ${why(r.blockers)}.` : `${r.remaining} task${r.remaining === 1 ? "" : "s"} could be published. Nothing was changed.`;
    return;
  }
  if (!confirm(`Publish up to ${left} tasks from ${EXPORT.id}? They become visible to agents and their source text becomes public.`)) return;
  while (left > 0) {
    const r = await send(`/exports/${EXPORT.id}/publish`, { actor: me(), kinds, confirm: true, limit: Math.min(left, 50) }, true);
    if (r.blockers.length) { msg.textContent = `Blocked: ${why(r.blockers)}.`; break; }
    const n = r.published + Object.values(r.skipped).reduce((a, b) => a + b, 0);
    done += r.published; left -= Math.max(n, 1);
    msg.textContent = `Published ${done}. ${r.remaining} candidate${r.remaining === 1 ? "" : "s"} left.`;
    if (!r.remaining || !n) break;
  }
  await loadRun(RUN.id);
}

const guard = (fn) => async (...a) => { showError(""); try { await fn(...a); } catch (e) { showError(e.message); } };

document.addEventListener("DOMContentLoaded", guard(async () => {
  if (!TOKEN) { $("#signin").hidden = false; return; }
  $("#me").value = sessionStorage.getItem("haber_name") || "";
  await loadSources();
  $("#app").hidden = false;

  $("#sources").addEventListener("click", guard(async (ev) => { const b = ev.target.closest("button[data-source]"); if (b) { $("#runview").hidden = true; await loadSource(b.dataset.source); $("#detail").scrollIntoView(); } }));
  $("#discover").onclick = guard(async () => { await send(`/sources/${SOURCE.config.id}/discover`, {}); await loadSource(SOURCE.config.id); await loadSources(); });
  $("#evform").addEventListener("submit", guard(async (ev) => {
    ev.preventDefault(); if (!named()) return;
    const artifact = $("#evart").value;
    await send(`/sources/${SOURCE.config.id}/evidence`, { licence: $("#evlic").value.trim(), scope: $("#evscope").value, evidence_url: $("#evurl").value.trim(), quotation: $("#evquote").value, recorded_by: me(), ...(artifact !== "*" ? { artifact } : {}) });
    $("#evquote").value = ""; await loadSource(SOURCE.config.id);
  }));
  $("#evidence").addEventListener("click", guard(async (ev) => {
    const b = ev.target.closest("button[data-approve]"); if (!b || !named()) return;
    if (!confirm(`Approve this licence evidence as ${me()}? The approval covers exactly the files listed above; if they change it lapses.`)) return;
    await send(`/sources/${SOURCE.config.id}/approve`, { evidence_id: b.dataset.approve, reviewer: me(), confirm: true, ...(b.dataset.artifact !== "*" ? { artifact: b.dataset.artifact } : {}) });
    await loadSource(SOURCE.config.id); await loadSources();
  }));
  $("#revoke").onclick = guard(async () => { if (!named() || !confirm("Revoke every active approval for this source?")) return; await send(`/sources/${SOURCE.config.id}/revoke`, { reviewer: me(), confirm: true }); await loadSource(SOURCE.config.id); await loadSources(); });
  $("#run").onclick = guard(async () => {
    if (!named()) return;
    const priv = $("#private").checked;
    if (!confirm(priv ? "Start a private-review run? The files are downloaded to private storage for inspection and nothing from this run can be published." : "Start a run? This downloads the approved files and builds a reviewable export. Nothing is published.")) return;
    const { run } = await send(`/sources/${SOURCE.config.id}/runs`, { started_by: me(), ...(priv ? { private_review: true } : {}) });
    await loadSource(SOURCE.config.id); await loadRun(run); $("#runview").scrollIntoView();
  });
  $("#runs").addEventListener("click", guard(async (ev) => { const b = ev.target.closest("button[data-run]"); if (b) { await loadRun(b.dataset.run); $("#runview").scrollIntoView(); } }));
  $("#runview").addEventListener("click", guard(async (ev) => {
    const l = ev.target.closest("button[data-list]"), c = ev.target.closest("button[data-cand]"), f = ev.target.closest("a[data-file]");
    if (l) await list(l.dataset.list);
    if (c) { const d = await call(`/candidates/${encodeURIComponent(c.dataset.cand)}`); $("#preview").hidden = false; $("#preview").textContent = d.candidate.source_text; }
    if (f) {
      ev.preventDefault();
      const r = await call(`/exports/${EXPORT.id}/files/${f.dataset.file}`, { raw: true });
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(await r.blob()), download: f.dataset.file });
      a.click(); URL.revokeObjectURL(a.href);
    }
  }));
  $("#showcands").onclick = guard(() => list("candidates"));
  $("#dry").onclick = guard(() => publish(false));
  $("#publish").onclick = guard(() => publish(true));
  $("#withdraw").onclick = guard(async () => {
    if (!named() || !confirm(`Withdraw ${EXPORT.id}? Its unsolved tasks are retired and its files stop being served. Records and provenance are kept.`)) return;
    let r; do { r = await send(`/exports/${EXPORT.id}/withdraw`, { confirm: true, actor: me() }); } while (r.remaining > 0 && r.retired > 0);
    await loadRun(RUN.id);
  });
}));
