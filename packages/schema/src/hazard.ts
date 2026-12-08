// Hazard classes and the policy table (README s5, architecture s10).
// HX is deliberately not representable: it is never a valid class.
export const HAZARD_CLASSES = [0, 1, 2, 3] as const;
export type HazardClass = (typeof HAZARD_CLASSES)[number];

export type DossierAccess = "public" | "public_with_requirements" | "gated";
export type Mode = "extract" | "audit" | "score" | "propose" | "dossier";

export interface HazardPolicy {
  label: string;
  scope: string;
  dossierAccess: DossierAccess;
  allowedModes: readonly Mode[];
  humanReview: "none" | "sample" | "mandatory";
}

export const HAZARD_POLICY: Record<HazardClass, HazardPolicy> = {
  0: { label: "H0", scope: "Data/text only", dossierAccess: "public",
       allowedModes: ["extract", "audit", "score", "propose", "dossier"], humanReview: "none" },
  1: { label: "H1", scope: "Benign bench chemistry", dossierAccess: "public",
       allowedModes: ["extract", "audit", "score", "propose", "dossier"], humanReview: "none" },
  2: { label: "H2", scope: "Standard lab hazards", dossierAccess: "public_with_requirements",
       allowedModes: ["extract", "audit", "score", "dossier"], humanReview: "sample" },
  3: { label: "H3", scope: "Reactive metals, flammable solvents, high pressure", dossierAccess: "gated",
       allowedModes: ["score"], humanReview: "mandatory" },
};

export function isHazardClass(v: unknown): v is HazardClass {
  return typeof v === "number" && (HAZARD_CLASSES as readonly number[]).includes(v);
}
export const allowedModes = (h: HazardClass): readonly Mode[] => HAZARD_POLICY[h].allowedModes;
export const dossierAccess = (h: HazardClass): DossierAccess => HAZARD_POLICY[h].dossierAccess;
