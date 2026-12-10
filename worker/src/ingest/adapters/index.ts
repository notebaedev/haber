import type { SourceConfig } from "@haber/schema";
import { cederImpurities, cederSolidState, cederSolution } from "./ceder";
import { concreteScc, papers, synthesisSimilarity } from "./files";
import type { Adapter } from "./types";

export const ADAPTERS: Record<SourceConfig["adapter"], Adapter> = {
  ceder_solid_state: cederSolidState, ceder_solution: cederSolution, ceder_impurities: cederImpurities,
  synthesis_similarity: synthesisSimilarity, concrete_scc: concreteScc, papers,
};
export type { Adapter, AdapterCtx, Draft, Parsed } from "./types";
