import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { z } from "zod";
import { ImportManifest, INGEST_TASK_KINDS, IngestionTask, NormalizedRecord, SourceConfig, TASK_KINDS, validateCampaign } from "../src";

const root = join(import.meta.dirname, "../../..");
const yamls = (dir: string) => readdirSync(join(root, dir)).filter((f) => f.endsWith(".yaml")).map((f) => [f, YAML.parse(readFileSync(join(root, dir, f), "utf8"))] as const);

describe("ingestion contracts", () => {
  it("uses only task kinds the desk API and join.txt already know", () => {
    for (const k of INGEST_TASK_KINDS) expect(TASK_KINDS).toContain(k);
  });

  it("accepts every source in the registry, and each maps its task kinds to a campaign that takes them", () => {
    const campaigns = new Map(yamls("campaigns").map(([, c]) => { const r = validateCampaign(c); if (!r.ok) throw new Error(r.errors.join()); return [r.campaign.id, r.campaign]; }));
    const sources = yamls("sources/registry");
    expect(sources.length).toBe(8);
    for (const [file, raw] of sources) {
      const s = SourceConfig.parse(raw);
      expect(`${s.id}.yaml`).toBe(file);
      for (const [kind, cid] of Object.entries(s.tasks.campaigns)) expect(campaigns.get(cid!)?.task_kinds, `${s.id} ${kind}`).toContain(kind);
      // Sources with no verified data licence are held back in the registry itself.
      if (s.licensing.declared_spdx === null && s.adapter !== "papers") expect(s.licensing.status).toBe("restricted");
    }
  });

  it("cannot be approved from the repo, and rejects unknown keys", () => {
    const base = yamls("sources/registry")[0]![1];
    expect(SourceConfig.safeParse({ ...base, licensing: { ...base.licensing, status: "approved" } }).success).toBe(false);
    expect(SourceConfig.safeParse({ ...base, force: true }).success).toBe(false);
    expect(SourceConfig.safeParse({ ...base, access: { ...base.access, allowed_hosts: ["http://x"] } }).success).toBe(false);
  });

  it("keeps the generated JSON Schema files in step with the definitions", () => {
    for (const [name, schema] of Object.entries({ source: SourceConfig, "normalized-record": NormalizedRecord, "ingestion-task": IngestionTask, "import-manifest": ImportManifest })) {
      const onDisk = JSON.parse(readFileSync(join(root, "packages/schema/schemas", `${name}.schema.json`), "utf8"));
      expect(onDisk, `${name}: run pnpm gen`).toEqual(JSON.parse(JSON.stringify(z.toJSONSchema(schema))));
    }
  });
});
