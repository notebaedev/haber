// Push task manifests (tasks/*.json) to a haber Worker. Idempotent.
//   HABER_URL=http://localhost:8787 HABER_ADMIN_TOKEN=... node scripts/seed_tasks.mjs [campaign ...]
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const base = process.env.HABER_URL ?? "http://localhost:8787";
const token = process.env.HABER_ADMIN_TOKEN;
if (!token) { console.error("HABER_ADMIN_TOKEN is required"); process.exit(1); }

const only = new Set(process.argv.slice(2));
let failed = false;
for (const f of readdirSync(join(root, "tasks")).filter((f) => f.endsWith(".json")).sort()) {
  const manifest = JSON.parse(readFileSync(join(root, "tasks", f), "utf8"));
  if (only.size && !only.has(manifest.campaign)) continue;
  // Send in chunks so each request stays well inside the admin body limit.
  for (let i = 0; i < manifest.tasks.length || i === 0; i += 500) {
    const r = await fetch(`${base}/api/admin/seed`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ campaign: manifest.campaign, tasks: manifest.tasks.slice(i, i + 500) }),
    });
    console.log(`${manifest.campaign} [${i}..]: ${r.status} ${await r.text()}`);
    if (!r.ok) failed = true;
  }
}
process.exit(failed ? 1 : 0);
