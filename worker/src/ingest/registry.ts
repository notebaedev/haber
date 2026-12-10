import { SourceConfig } from "@haber/schema";
import bundledSources from "../generated/sources.json";
import bundledSafety from "../generated/safety.json";
import { getCampaign } from "../lib/campaigns";

// Compiled in from sources/registry/*.yaml and safety/ (scripts/build_campaigns.mjs) and validated
// at load, like campaigns: an invalid source can never be run.
const sources = new Map<string, SourceConfig>();
/** Validate and register one source. Called for every bundled config at load (and by tests). */
export function registerSource(raw: unknown): SourceConfig {
  const r = SourceConfig.safeParse(raw);
  if (!r.success) throw new Error(`invalid source config ${(raw as { id?: string }).id}: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const s = r.data;
  for (const kind of s.tasks.enabled) {
    const cid = s.tasks.campaigns[kind];
    if (cid && !getCampaign(cid)?.task_kinds.includes(kind)) throw new Error(`source ${s.id}: campaign ${cid} does not take ${kind} tasks`);
  }
  if (!scopePolicy(s.screening.policy)) throw new Error(`source ${s.id}: unknown screening policy ${s.screening.policy}`);
  sources.set(s.id, s);
  return s;
}
for (const raw of bundledSources as unknown[]) registerSource(raw);

export const getSource = (id: string): SourceConfig | undefined => sources.get(id);
export const listSources = (): SourceConfig[] => [...sources.values()];

export interface ScopePolicy {
  id: string; version: number; max_hazard_class: number;
  routes: { eligible: string[]; excluded: string[] };
  procedure_terms: Record<string, string[]>;
  reactive_elemental_precursors: string[];
  excluded_atmospheres: string[];
}
export interface SafetyData {
  denylist: { version: number; phrases: string[]; short_terms: string[]; cas: string[]; denied_elements: string[] };
  allowlist: { version: number; elements: string[] };
  policy: { version: number; reclassify: Record<string, string[]>; reclassify_atmosphere: Record<string, string[]> };
  scopes: ScopePolicy[];
}
export const safetyData = bundledSafety as unknown as SafetyData;
export function scopePolicy(id: string): ScopePolicy | undefined {
  return (bundledSafety as unknown as SafetyData).scopes.find((s) => s.id === id);
}
