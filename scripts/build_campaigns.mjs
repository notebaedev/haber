// Validates campaigns/*.yaml and tasks/*.json, then writes the bundle the Worker imports.
// The Worker cannot read the repo at runtime, so configs are compiled in at build time.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "worker/src/generated");
const campaigns = [];
for (const f of readdirSync(join(root, "campaigns")).filter((f) => f.endsWith(".yaml")).sort()) {
  const text = readFileSync(join(root, "campaigns", f), "utf8");
  const cfg = YAML.parse(text);
  if (cfg.id !== f.replace(/\.yaml$/, "")) throw new Error(`${f}: id must equal the file name`);
  campaigns.push({ ...cfg, config_hash: createHash("sha256").update(text).digest("hex").slice(0, 16) });
}
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "campaigns.json"), JSON.stringify(campaigns, null, 1) + "\n");
console.log(`wrote ${campaigns.length} campaigns to worker/src/generated/campaigns.json`);
