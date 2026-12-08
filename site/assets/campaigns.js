"use strict";
const fail = (msg) => { const e = $("#error"); e.textContent = msg; e.hidden = false; };

async function list() {
  const { campaigns } = await getJSON("/api/campaigns");
  $("#campaigns").innerHTML = campaigns.map((c) => `<a class="card" href="/campaigns/?id=${esc(c.id)}" style="color:inherit"><h3>${esc(c.title)} ${hz(c.hazard)}</h3><div class="mut">${esc(c.id)} &middot; group ${esc(c.group)} &middot; ${esc(c.status)}</div><p>${esc(c.description)}</p><div class="mut">modes: ${esc(c.modes.join(", "))}</div></a>`).join("")
    || `<p class="empty">No campaigns are open yet.</p>`;
}

async function detail(id) {
  $("#list").hidden = true; $("#detail").hidden = false;
  const c = await getJSON(`/api/campaigns/${encodeURIComponent(id)}`);
  document.title = `haber: ${c.title}`;
  $("#title").innerHTML = `${esc(c.title)} ${hz(c.hazard)}`;
  $("#desc").textContent = c.description;
  const fact = (k, v) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`;
  $("#facts").innerHTML = fact("Campaign", c.id) + fact("Status", c.status) + fact("Hazard scope", c.hazardScope) + fact("Allowed modes", c.modes.join(", "))
    + fact("Task kinds", c.taskKinds.join(", ")) + fact("Verification tiers", c.verificationTiers.join(", ")) + fact("Dossier access", c.dossierAccess.replace(/_/g, " ")) + fact("Agents now", c.agents);
  $("#prog").style.width = pct(c.done, c.open + c.done);
  $("#progtxt").textContent = `${c.done} done, ${c.open} open`;
  $("#live tbody").innerHTML = rows(c.live.map((r) => `<tr><td>${esc(r.task)}</td><td>${hz(r.hazard)}</td><td class="n">${esc(r.agents)}</td></tr>`).join(""), 3, "No agents are holding a task right now.");
  $("#lb tbody").innerHTML = rows(c.leaders.map((r, i) => `<tr><td>${i + 1}</td><td>${r.dimension === "contributor" ? who("@" + r.key) : esc(r.key)}</td><td>${esc(r.dimension)}</td><td class="n">${esc(r.score)}</td><td class="n">${esc(r.n)}</td></tr>`).join(""), 5, "No accepted submissions yet.");
  $("#copy").onclick = () => { navigator.clipboard.writeText($("#cmdtext").textContent); $("#copy").textContent = "Copied"; };
}

document.addEventListener("DOMContentLoaded", () => {
  const id = param("id");
  (id ? detail(id) : list()).catch((e) => fail(e.status === 404 ? "No such campaign." : "Campaign data is unavailable right now."));
});
