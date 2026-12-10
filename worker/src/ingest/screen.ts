// Scope screening for imported records. Uses the same policy data as the verifier's safety screen
// (safety/*.yaml, compiled in), with the same text normalisation as verifier/haber_verifier/safety.py,
// then the ingestion scope rules in safety/ingestion/. The result places a record inside or outside
// the task pool's scope. It is not a safety certification.
import type { NormalizedRecord, SourceConfig } from "@haber/schema";
import { safetyData, scopePolicy, type ScopePolicy } from "./registry";

const HOMOGLYPHS: Record<string, string> = {
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y", "і": "i", "ј": "j", "ѕ": "s",
  "к": "k", "м": "m", "н": "h", "т": "t", "в": "b", "г": "r", "ԁ": "d", "ո": "n", "ս": "u",
  "α": "a", "β": "b", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x",
};
const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", "$": "s", "!": "i", "|": "l" };
const map = (s: string, m: Record<string, string>): string => [...s].map((c) => m[c] ?? c).join("");

export function fold(text: string): string {
  const t = text.normalize("NFKC").normalize("NFKD").replace(/[\p{Mn}\p{Me}]/gu, "").replace(/(?![\n\t ])[\p{Cf}\p{Cc}]/gu, "");
  return map(t.toLowerCase(), HOMOGLYPHS);
}
export const squash = (folded: string): string => folded.replace(/[^a-z0-9]+/g, "");
export function tokens(folded: string): string[] {
  const out: string[] = [];
  let run = "";
  for (const t of folded.split(/[^a-z0-9]+/).filter(Boolean)) {
    if (t.length === 1) { run += t; continue; }
    if (run) { out.push(run); run = ""; }
    out.push(t);
  }
  if (run) out.push(run);
  return out;
}

const deny = safetyData.denylist;
const PHRASES = [...new Set(deny.phrases.map((p) => squash(fold(String(p)))).filter(Boolean))];
const SHORT = new Set(deny.short_terms.map((t) => squash(fold(String(t)))));
const CAS = new Set(deny.cas.map((c) => String(c).replace(/\D/g, "")));
const DENIED_ELEMENTS = new Set(deny.denied_elements.map(String));
const ALLOWED_ELEMENTS = new Set(safetyData.allowlist.elements.map(String));
const CAS_RE = /(?<!\d)\d{2,7}[\s.\-‐-―]+\d{2}[\s.\-‐-―]+\d(?!\d)/g;

export function textDenied(text: string): boolean {
  const f = fold(text);
  for (const v of new Set([f, map(f, LEET)])) {
    const sq = squash(v);
    if (PHRASES.some((p) => sq.includes(p))) return true;
    if (tokens(v).some((t) => SHORT.has(t))) return true;
  }
  for (const m of text.normalize("NFKC").matchAll(CAS_RE)) if (CAS.has(m[0].replace(/\D/g, ""))) return true;
  return false;
}

/** A term matches as a substring of the squashed text, or as a whole token when it is too short for that. */
function termHit(term: string, sq: string, toks: Set<string>): boolean {
  const t = squash(fold(term));
  return t.length <= 3 ? toks.has(t) : sq.includes(t);
}

/** Screen a block of article text against the denylist and a scope policy. Elements are not assessed here. */
export function screenText(text: string, scope: ScopePolicy): { status: "eligible" | "excluded"; reasons: string[] } {
  const reasons = new Set<string>();
  if (textDenied(text)) reasons.add("hx_denylist");
  const folded = fold(text);
  const sq = squash(folded), toks = new Set(tokens(folded));
  for (const [code, terms] of Object.entries(scope.procedure_terms)) if (terms.some((t) => termHit(t, sq, toks))) reasons.add(code);
  for (const [level, terms] of Object.entries(safetyData.policy.reclassify)) {
    if (Number(level) > scope.max_hazard_class && terms.some((t) => termHit(t, sq, toks))) reasons.add(`hazard_class_h${level}_term`);
  }
  return { status: reasons.size ? "excluded" : "eligible", reasons: [...reasons].sort() };
}

function strings(node: unknown, out: string[]): void {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const v of node) strings(v, out);
  else if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) if (k !== "provenance" && k !== "licence_refs" && k !== "id") strings(v, out);
}

export interface Decision { status: "eligible" | "excluded" | "needs_review"; reasons: string[]; policy: string }
export const policyVersion = (p: ScopePolicy): string => `${p.id}@${p.version}+denylist@${deny.version}+allowlist@${safetyData.allowlist.version}+policy@${safetyData.policy.version}`;

export function screenRecord(r: NormalizedRecord, privateText: unknown, cfg: SourceConfig): Decision {
  const scope = scopePolicy(cfg.screening.policy)!;
  const policy = policyVersion(scope);
  const parts: string[] = [];
  strings(r, parts);
  strings(privateText, parts);
  const exclude = new Set<string>(), review = new Set<string>();

  if (parts.some(textDenied) || textDenied(parts.join(" "))) exclude.add("hx_denylist");
  const materials = [...r.targets, ...r.precursors];
  const elements = new Set(materials.flatMap((m) => m.elements));
  if ([...elements].some((e) => DENIED_ELEMENTS.has(e))) exclude.add("denied_element");

  const folded = fold(parts.join(" "));
  const sq = squash(folded), toks = new Set(tokens(folded));
  for (const [code, terms] of Object.entries(scope.procedure_terms)) if (terms.some((t) => termHit(t, sq, toks))) exclude.add(code);
  for (const [level, terms] of Object.entries(safetyData.policy.reclassify)) {
    if (Number(level) > scope.max_hazard_class && terms.some((t) => termHit(t, sq, toks))) exclude.add(`hazard_class_h${level}_term`);
  }
  const atmospheres = new Set(r.operations.flatMap((o) => o.atmosphere).map((a) => fold(a).trim()));
  const badAtm = new Set([...scope.excluded_atmospheres, ...Object.entries(safetyData.policy.reclassify_atmosphere).flatMap(([l, v]) => (Number(l) > scope.max_hazard_class ? v : []))].map((a) => fold(String(a)).trim()));
  if ([...atmospheres].some((a) => badAtm.has(a))) exclude.add("atmosphere_excluded");
  // Only the element on its own (the metal) counts. Li2CO3 or NaCl contain an alkali element and are fine.
  const reactive = new Set(scope.reactive_elemental_precursors);
  if (r.precursors.some((m) => m.formula_status === "parsed" && m.elements.length === 1 && reactive.has(m.elements[0]!) && /^[A-Z][a-z]?$/.test((m.formula ?? "").trim()))) exclude.add("reactive_alkali_metal");

  const route = r.synthesis_type.route;
  if (scope.routes.excluded.includes(route)) exclude.add("route_excluded");
  else if (!scope.routes.eligible.includes(route) && cfg.screening.reject_unknown_route) review.add("route_unknown");
  if ([...elements].some((e) => !ALLOWED_ELEMENTS.has(e) && !DENIED_ELEMENTS.has(e))) review.add("element_outside_allowlist");
  if (r.kind !== "paper" && r.kind !== "mixture" && r.targets.some((m) => m.formula_status === "unparsed" || m.formula_status === "absent")) review.add("target_formula_unresolved");
  if ((r.kind === "recipe" || r.kind === "phase_outcome") && r.targets.length === 0) review.add("no_target");

  if (exclude.size) return { status: "excluded", reasons: [...exclude].sort(), policy };
  if (review.size) return { status: "needs_review", reasons: [...review].sort(), policy };
  return { status: "eligible", reasons: [], policy };
}
