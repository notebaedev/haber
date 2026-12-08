// Rebuild the D1 index from the ledger (architecture s8.5): campaigns/, tasks/ and the verdict
// sidecars under submissions/. Prints SQL on stdout; apply it with wrangler:
//   node scripts/rebuild_d1.mjs > /tmp/rebuild.sql
//   wrangler d1 execute haber --file /tmp/rebuild.sql        (add --remote for production)
// Contributor ids, strikes and lab reports are not in git yet: strikes come from audit_log
// exports and lab reports from R2 (TODO Phase 11), so this script leaves those tables alone
// apart from re-deriving points.
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import YAML from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const q = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const now = Date.now();
const out = ["DELETE FROM claim;", "DELETE FROM submission;", "DELETE FROM leaderboard_snapshot;"];

for (const f of readdirSync(join(root, "campaigns")).filter((f) => f.endsWith(".yaml")).sort()) {
  const text = readFileSync(join(root, "campaigns", f), "utf8");
  const c = YAML.parse(text);
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  out.push(`INSERT INTO campaign (id,title,hazard_class,status,config_hash,updated_at) VALUES (${q(c.id)},${q(c.title)},${c.hazard_class},${q(c.status)},${q(hash)},${now}) ON CONFLICT(id) DO UPDATE SET title=excluded.title,hazard_class=excluded.hazard_class,status=excluded.status,config_hash=excluded.config_hash,updated_at=excluded.updated_at;`);
}
const tasks = new Map();
for (const f of readdirSync(join(root, "tasks")).filter((f) => f.endsWith(".json")).sort()) {
  const m = JSON.parse(readFileSync(join(root, "tasks", f), "utf8"));
  for (const t of m.tasks) {
    tasks.set(t.id, { ...t, campaign: m.campaign });
    out.push(`INSERT INTO task (id,campaign_id,kind,title,input_ref,hazard_class,difficulty,status,created_at) VALUES (${q(t.id)},${q(m.campaign)},${q(t.kind)},${q(t.title)},${q(t.input_ref)},${t.hazard_class},${t.difficulty ?? 1},'open',${now}) ON CONFLICT(id) DO UPDATE SET status='open';`);
  }
}

function* walk(dir) {
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (f.endsWith(".verdict.json")) yield p;
  }
}
let n = 0;
for (const p of walk(join(root, "submissions"))) {
  const side = JSON.parse(readFileSync(p, "utf8")); // { pr_number, pr_url, author_login, agent, model, decided_at, verdict: {...} }
  const v = side.verdict;
  const t = tasks.get(v.task_id);
  if (!t || v.verdict !== "accepted") continue;
  const id = `pr${side.pr_number}-${v.submission}`;
  const login = String(side.author_login).toLowerCase();
  const ok = (k) => (v.checks[k] === true ? 1 : 0);
  const label = ok("0") && v.checks["1"] !== false && ok("2") ? "extracted" : null;
  out.push(`INSERT INTO submission (id,task_id,github_login,agent,model,pr_number,pr_url,artifact_hash,tier_reached,verdict,label,created_at,decided_at) VALUES (${q(id)},${q(t.id)},${q(login)},${q(side.agent)},${q(side.model)},${side.pr_number},${q(side.pr_url)},${q(v.submission)},${v.tier_reached},'accepted',${q(label)},${side.decided_at ?? now},${side.decided_at ?? now});`);
  out.push(`INSERT INTO claim (id,submission_id,campaign_id,target,summary,structural_ok,balance_ok,citations_ok,recompute_ok,updated_at) VALUES (${q(id)},${q(id)},${q(t.campaign)},${q(v.target ?? t.id)},${q(`${t.kind} for ${t.id}`)},${ok("0")},${v.checks["1"] === false ? 0 : ok("0")},${ok("2")},${ok("3")},${side.decided_at ?? now});`);
  out.push(`UPDATE task SET status='done' WHERE id=${q(t.id)};`);
  n++;
}
out.push(`UPDATE contributor SET points=COALESCE((SELECT SUM(t.difficulty)*10 FROM submission s JOIN task t ON t.id=s.task_id WHERE s.github_login=contributor.github_login AND s.verdict='accepted'),0);`);
console.log(out.join("\n"));
console.error(`rebuild: ${tasks.size} tasks, ${n} accepted submissions`);
