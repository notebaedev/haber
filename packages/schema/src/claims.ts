// Claim state machine and label derivation (architecture s8.3).
// Labels derive from evidence fields only, never from agent text.
export type Novelty = "unknown" | "known" | "novel_candidate";
export type LabStatus = "none" | "requested" | "in_test" | "confirmed" | "refuted" | "inconclusive";

export interface ClaimEvidence {
  kind: string;
  structural_ok: boolean;   // tier 0
  balance_ok: boolean;      // tier 1
  citations_ok: boolean;    // tier 2
  recompute_ok: boolean;    // tier 3
  retro_score: number | null; // tier 4
  novelty: Novelty | null;  // tier 5
  reviewed?: boolean;       // human review where the hazard class requires it
  lab_status: LabStatus;
  confirming_labs: number;  // count of independent labs reporting "confirmed"
}

export type ClaimState =
  | "proposed" | "structurally_valid" | "computationally_supported" | "retro_scored" | "dossier_ready"
  | "in_lab_test" | "lab_confirmed" | "lab_refuted" | "lab_inconclusive" | "replicated";

export type ClaimLabel =
  | "extracted" | "known-route-reproduced" | "retrodiction-only" | "novel-route-proposed"
  | "lab-confirmed" | "lab-refuted" | "replicated";

export function claimState(e: ClaimEvidence): ClaimState {
  if (e.lab_status === "confirmed") return e.confirming_labs >= 2 ? "replicated" : "lab_confirmed";
  if (e.lab_status === "refuted") return "lab_refuted";
  if (e.lab_status === "inconclusive") return "lab_inconclusive";
  if (e.lab_status === "requested" || e.lab_status === "in_test") return "in_lab_test";
  if (!(e.structural_ok && e.balance_ok)) return "proposed";
  if (!e.recompute_ok) return "structurally_valid";
  if (e.retro_score === null) return "computationally_supported";
  if (e.novelty === null || !e.reviewed) return "retro_scored";
  return "dossier_ready";
}

export function labelFor(e: ClaimEvidence): ClaimLabel | null {
  if (e.lab_status === "confirmed") return e.confirming_labs >= 2 ? "replicated" : "lab-confirmed";
  if (e.lab_status === "refuted") return "lab-refuted";
  const t012 = e.structural_ok && e.balance_ok && e.citations_ok;
  // Retrodiction is a gate on the campaign (its method), not a score each proposal carries.
  if (e.novelty === "novel_candidate" && t012 && e.recompute_ok) return "novel-route-proposed";
  if (e.novelty === "known" && e.recompute_ok) return "known-route-reproduced";
  if (e.retro_score !== null) return "retrodiction-only";
  if (["extract_recipe", "reconcile", "audit", "known_already"].includes(e.kind) && t012) return "extracted";
  return null;
}

/** Evidence from a verifier verdict's `checks` object. A skipped tier (null) counts as not blocking for tiers 1-2. */
export function evidenceFromChecks(kind: string, checks: Record<string, unknown>): ClaimEvidence {
  const okOrSkipped = (v: unknown) => v === true || v === null || v === undefined;
  return {
    kind,
    structural_ok: checks["0"] === true,
    balance_ok: checks["0"] === true && okOrSkipped(checks["1"]),
    citations_ok: checks["2"] === true,
    recompute_ok: checks["3"] === true,
    retro_score: typeof checks["4"] === "number" ? checks["4"] : null,
    novelty: (["unknown", "known", "novel_candidate"] as const).find((n) => n === checks["5"]) ?? null,
    lab_status: "none",
    confirming_labs: 0,
  };
}

/** Words that must not appear in UI strings below lab-confirmed. */
export const FORBIDDEN_UI_WORDS = /\b(discovered|discovery|verified|proven)\b/i;
