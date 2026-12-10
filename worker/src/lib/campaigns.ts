import { validateCampaign, validateCampaignSet, type CampaignConfig } from "@haber/schema";
import bundled from "../generated/campaigns.json";

export type Campaign = CampaignConfig & { config_hash: string };

// CampaignRegistry: configs are compiled in from campaigns/*.yaml (scripts/build_campaigns.mjs)
// and validated again at load, so an invalid config can never be served.
const registry = new Map<string, Campaign>();
for (const raw of bundled as unknown[]) {
  const { config_hash, ...cfg } = raw as { config_hash: string };
  const r = validateCampaign(cfg);
  if (!r.ok) throw new Error(`invalid campaign config: ${r.errors.join("; ")}`);
  registry.set(r.campaign.id, { ...r.campaign, config_hash });
}
const setErrors = validateCampaignSet([...registry.values()]);
if (setErrors.length) throw new Error(`invalid campaign config: ${setErrors.join("; ")}`);

export const getCampaign = (id: string): Campaign | undefined => registry.get(id);
export const listCampaigns = (): Campaign[] => [...registry.values()];
/** Draft campaigns are not shown publicly. */
export const publicCampaigns = (): Campaign[] => listCampaigns().filter((c) => c.status !== "draft");
