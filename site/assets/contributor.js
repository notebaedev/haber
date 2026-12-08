"use strict";
document.addEventListener("DOMContentLoaded", async () => {
  const u = param("u") || "";
  try {
    const c = await getJSON(`/api/contributors/${encodeURIComponent(u)}`);
    document.title = `haber: @${c.login}`;
    $("#title").textContent = `@${c.login}`;
    const accepted = c.submissions.filter((s) => s.verdict === "accepted").length;
    const card = (v, k) => `<div class="card"><div class="big">${esc(v)}</div><div class="mut">${esc(k)}</div></div>`;
    $("#stats").innerHTML = card(c.points, "Points") + card(accepted, "Accepted submissions") + card(new Date(c.firstSeen).toISOString().slice(0, 10), "First seen");
    $("#subs tbody").innerHTML = rows(c.submissions.map((s) => `<tr><td>${esc(s.task_id)}</td><td><a href="/campaigns/?id=${esc(s.campaign_id)}">${esc(s.campaign_id)}</a></td><td>${esc(s.verdict)}</td><td>${s.label ? `<span class="badge">${esc(s.label)}</span>` : ""}</td><td>${esc(s.model)}</td><td>${prLink(s.pr_url)}</td></tr>`).join(""), 6, "No submissions yet.");
  } catch (e) {
    const el = $("#error"); el.hidden = false;
    el.textContent = e.status === 404 || e.status === 400 ? "No such contributor." : "Contributor data is unavailable right now.";
  }
});
