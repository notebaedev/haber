import { CampaignConfig } from "./types";
import { HAZARD_POLICY, isHazardClass, type Mode } from "./hazard";

export type ValidationResult =
  | { ok: true; campaign: CampaignConfig }
  | { ok: false; errors: string[] };

const MODE_KINDS: Record<Mode, readonly string[]> = {
  extract: ["extract_recipe", "reconcile", "known_already"],
  audit: ["audit"],
  score: ["retrodict"],
  propose: ["propose_route"],
  dossier: ["write_dossier"],
};

/** CampaignRegistry.validate: schema plus the hazard rules of architecture s10. */
export function validateCampaign(raw: unknown): ValidationResult {
  const errors: string[] = [];
  const hz = (raw as { hazard_class?: unknown } | null)?.hazard_class;
  if (!isHazardClass(hz)) {
    return { ok: false, errors: [`hazard_class is required and must be 0-3 (got ${JSON.stringify(hz)}); HX is never valid`] };
  }
  const parsed = CampaignConfig.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  const c = parsed.data;
  const policy = HAZARD_POLICY[c.hazard_class];

  for (const m of c.modes) {
    if (!policy.allowedModes.includes(m)) errors.push(`mode "${m}" is not allowed at ${policy.label}`);
  }
  if (c.modes.includes("propose") && c.hazard_class > 1) {
    errors.push("open-proposal mode requires hazard_class <= 1");
  }
  if (c.hazard_class === 3 && c.dossier.access !== "gated" && c.dossier.access !== "none") {
    errors.push("H3 campaigns must use dossier.access = gated");
  }
  if (c.hazard_class === 2 && c.dossier.access === "public") {
    errors.push("H2 dossiers must be public_with_requirements or gated");
  }
  const allowedKinds = new Set(c.modes.flatMap((m) => MODE_KINDS[m]));
  for (const k of c.task_kinds) {
    if (!allowedKinds.has(k)) errors.push(`task kind "${k}" is not covered by modes [${c.modes.join(", ")}]`);
  }
  if (!c.verification_tiers.includes("S")) errors.push("verification_tiers must include the safety screen S");
  if (!c.verification_tiers.includes(0)) errors.push("verification_tiers must include tier 0");

  return errors.length ? { ok: false, errors } : { ok: true, campaign: c };
}

/** A task's hazard may never exceed its campaign's. */
export function taskAllowedInCampaign(taskHazard: number, taskKind: string, c: CampaignConfig): boolean {
  return isHazardClass(taskHazard) && taskHazard <= c.hazard_class && (c.task_kinds as string[]).includes(taskKind);
}

/** Cross-campaign rules: every prerequisite exists, and nothing is open ahead of a prerequisite that is still a draft. */
export function validateCampaignSet(campaigns: readonly CampaignConfig[]): string[] {
  const byId = new Map(campaigns.map((c) => [c.id, c]));
  const errors: string[] = [];
  for (const c of campaigns) {
    for (const id of c.requires ?? []) {
      const dep = byId.get(id);
      if (id === c.id) errors.push(`${c.id}: cannot require itself`);
      else if (!dep) errors.push(`${c.id}: requires unknown campaign "${id}"`);
      else if (c.status === "open" && dep.status === "draft") errors.push(`${c.id}: cannot be open while required campaign "${id}" is a draft`);
    }
  }
  return errors;
}
