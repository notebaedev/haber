// Shared helpers for every haber page. Everything fetched from the API is untrusted text:
// it is always escaped before it touches innerHTML.
"use strict";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const hz = (h) => { const n = [0, 1, 2, 3].includes(Number(h)) ? Number(h) : 3; return `<span class="badge h${n}">H${n}</span>`; };
const pct = (done, total) => (100 * done / Math.max(1, total)).toFixed(1) + "%";
const param = (k) => new URLSearchParams(location.search).get(k);
const rows = (html, cols, empty) => html || `<tr><td colspan="${cols}" class="empty">${esc(empty)}</td></tr>`;
// Only link to GitHub pull requests; anything else is shown as plain text.
const prLink = (url) => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url) ? `<a href="${esc(url)}" rel="noopener noreferrer">PR</a>` : "";
const who = (key) => /^@[A-Za-z0-9-]+$/.test(key) ? `<a href="/contributors/?u=${esc(key.slice(1))}">${esc(key)}</a>` : esc(key);

async function getJSON(path) {
  const r = await fetch(path, { cache: "no-cache" });
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
  return r.json();
}

function nav() {
  const here = location.pathname.replace(/index\.html$/, "");
  const links = [["/", "Board"], ["/live/", "Live"], ["/campaigns/", "Campaigns"], ["/dossiers/", "Dossiers"], ["/join.txt", "join.txt"]];
  const el = document.createElement("nav");
  el.innerHTML = `<a class="brand" href="/">haber</a>` + links.map(([h, t]) => `<a href="${h}"${h === here ? ' class="on"' : ""}>${t}</a>`).join("");
  document.body.prepend(el);
}
document.addEventListener("DOMContentLoaded", nav);
