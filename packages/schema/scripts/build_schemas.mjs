// Writes JSON Schema copies of the ingestion contracts (the Zod definitions are the source).
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { RouteBrief } from "../src/route.ts";
import { ImportManifest, IngestionTask, NormalizedRecord, SourceConfig } from "../src/ingest.ts";

const dir = join(dirname(fileURLToPath(import.meta.url)), "../schemas");
for (const [name, schema] of Object.entries({ source: SourceConfig, "normalized-record": NormalizedRecord, "ingestion-task": IngestionTask, "import-manifest": ImportManifest, "route-brief": RouteBrief })) {
  writeFileSync(join(dir, `${name}.schema.json`), JSON.stringify(z.toJSONSchema(schema), null, 2) + "\n");
}
