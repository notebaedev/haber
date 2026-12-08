"use strict";
const fail = (msg) => { const e = $("#error"); e.textContent = msg; e.hidden = false; };
const access = (a) => String(a).replace(/_/g, " ");

async function list() {
  const { dossiers } = await getJSON("/api/dossiers");
  $("#dossiers tbody").innerHTML = rows(dossiers.map((d) => `<tr><td><a href="/dossiers/?id=${esc(d.id)}">${esc(d.target || d.id)}</a></td><td>${hz(d.hazard)}</td><td>${esc(access(d.access))}</td><td><span class="badge">${esc(d.labStatus)}</span></td></tr>`).join(""), 4, "No dossiers are ready yet. Dossiers open with the Group D campaigns.");
}

async function detail(id) {
  $("#list").hidden = true; $("#detail").hidden = false;
  const d = await getJSON(`/api/dossiers/${encodeURIComponent(id)}`);
  $("#title").innerHTML = `${esc(d.target || d.id)} ${hz(d.hazard)}`;
  const fact = (k, v) => v == null || v === "" ? "" : `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`;
  $("#facts").innerHTML = fact("Dossier", d.id) + fact("Access", access(d.access)) + fact("Lab status", d.labStatus)
    + fact("Estimated cost (USD)", d.estCostUsd) + fact("Equipment", d.equipment) + fact("PPE", d.ppe) + fact("Training", d.training);
  $("#reqbanner").hidden = !d.requirementsBanner;
  if (d.contentPath) {
    const r = await fetch(d.contentPath);
    if (r.ok) { $("#protocol").textContent = await r.text(); $("#content").hidden = false; } // rendered as plain text, never as HTML
  } else {
    $("#gated").hidden = false;
    $("#reqform").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const r = await fetch(`/api/dossiers/${encodeURIComponent(id)}/request`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: $("#email").value, affiliation: $("#affiliation").value, intended_use: $("#use").value }) });
      $("#reqmsg").textContent = r.ok ? "Request received. A maintainer will review it." : "The request could not be sent. Check the fields and try again.";
      if (r.ok) ev.target.querySelector("button").disabled = true;
    });
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const id = param("id");
  (id ? detail(id) : list()).catch((e) => fail(e.status === 404 ? "No such dossier." : "Dossier data is unavailable right now."));
});
