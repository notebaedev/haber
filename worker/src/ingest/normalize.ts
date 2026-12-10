// Normalisation helpers. The rule throughout: keep what the source said (raw_*), add a normalised
// value only when the conversion is unambiguous, and say so explicitly when it is not.
import type { Material, NormalizedRecord, Operation, Quantity } from "@haber/schema";
import { arr, canonical, clean, isObj, sha256Hex } from "./util";

export const NORMALIZATION_VERSION = "normalize-1";

const ELEMENTS = new Set(("H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb " +
  "Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr").split(" "));

export type Composition = Map<string, number>;
/** Parse a formula with brackets, decimals and hydrate dots. Null if it is not a plain formula. */
export function parseFormula(text: string): Composition | null {
  const parts = text.replace(/\s+/g, "").split(/[·•*]/);
  const total: Composition = new Map();
  for (const part of parts) {
    const lead = /^(\d+(?:\.\d+)?)(?=[A-Z(\[])/.exec(part);
    const mult = lead ? Number(lead[1]) : 1;
    const body = lead ? part.slice(lead[1]!.length) : part;
    if (!body) return null;
    const stack: Composition[] = [new Map()];
    let i = 0;
    while (i < body.length) {
      const ch = body[i]!;
      if (ch === "(" || ch === "[") { stack.push(new Map()); i++; continue; }
      if (ch === ")" || ch === "]") {
        if (stack.length < 2) return null;
        const m = /^\d+(?:\.\d+)?/.exec(body.slice(i + 1));
        const k = m ? Number(m[0]) : 1;
        const inner = stack.pop()!;
        for (const [el, n] of inner) stack[stack.length - 1]!.set(el, (stack[stack.length - 1]!.get(el) ?? 0) + n * k);
        i += 1 + (m ? m[0].length : 0);
        continue;
      }
      const m = /^([A-Z][a-z]?)(\d+(?:\.\d+)?)?/.exec(body.slice(i));
      if (!m || !ELEMENTS.has(m[1]!)) return null;
      const top = stack[stack.length - 1]!;
      top.set(m[1]!, (top.get(m[1]!) ?? 0) + (m[2] ? Number(m[2]) : 1));
      i += m[0].length;
    }
    if (stack.length !== 1) return null;
    for (const [el, n] of stack[0]!) total.set(el, (total.get(el) ?? 0) + n * mult);
  }
  return total.size ? total : null;
}

/** Non-stoichiometry variables (x, y, z, δ) written as subscripts: LiNi1-xCoxO2, NaxCoO2, La2CuO4+δ. */
const isVariable = (f: string): boolean => {
  const stripped = f.replace(/\s+/g, "").replace(/(?<![A-Z])[+-]?[xyzδ]/g, "");
  return stripped !== f.replace(/\s+/g, "") && parseFormula(stripped) !== null;
};
export function material(raw: unknown, formula: unknown, pointer: string, extra: Partial<Material> = {}): Material {
  const r = clean(raw, 300) ?? clean(formula, 300) ?? "";
  const f = clean(formula, 300);
  const comp = f ? parseFormula(f) : null;
  const elementsInText = f ? [...new Set((f.match(/[A-Z][a-z]?/g) ?? []).filter((e) => ELEMENTS.has(e)))].sort() : [];
  return {
    raw: r, formula: f,
    formula_status: !f ? "absent" : comp ? "parsed" : isVariable(f) ? "variable" : "unparsed",
    elements: comp ? [...comp.keys()].sort() : elementsInText,
    phase_identity: extra.phase ? "source_reported" : "unresolved",
    source_pointer: pointer, ...extra,
  };
}

/** Composition key: element fractions to 4 dp, so Fe2O3 and Fe4O6 match. Falls back to the folded text. */
export function materialKey(m: Material): string {
  const comp = m.formula && m.formula_status === "parsed" ? parseFormula(m.formula) : null;
  if (!comp) return `t:${(m.formula ?? m.raw).toLowerCase().replace(/\s+/g, "")}`;
  const sum = [...comp.values()].reduce((a, b) => a + b, 0);
  return `c:${[...comp].sort(([a], [b]) => a.localeCompare(b)).map(([el, n]) => `${el}${(n / sum).toFixed(4)}`).join("")}`;
}

type Role = Quantity["role"];
const UNITS: Record<string, { to: string; f: (x: number) => number; roles: Role[] }> = {
  "°c": { to: "C", f: (x) => x, roles: ["temperature"] }, "c": { to: "C", f: (x) => x, roles: ["temperature"] }, "℃": { to: "C", f: (x) => x, roles: ["temperature"] },
  "celsius": { to: "C", f: (x) => x, roles: ["temperature"] }, "k": { to: "C", f: (x) => x - 273.15, roles: ["temperature"] },
  "h": { to: "h", f: (x) => x, roles: ["time"] }, "hr": { to: "h", f: (x) => x, roles: ["time"] }, "hrs": { to: "h", f: (x) => x, roles: ["time"] }, "hour": { to: "h", f: (x) => x, roles: ["time"] }, "hours": { to: "h", f: (x) => x, roles: ["time"] },
  "min": { to: "h", f: (x) => x / 60, roles: ["time"] }, "mins": { to: "h", f: (x) => x / 60, roles: ["time"] }, "minutes": { to: "h", f: (x) => x / 60, roles: ["time"] },
  "s": { to: "h", f: (x) => x / 3600, roles: ["time"] }, "d": { to: "h", f: (x) => x * 24, roles: ["time"] }, "day": { to: "h", f: (x) => x * 24, roles: ["time"] }, "days": { to: "h", f: (x) => x * 24, roles: ["time"] },
  "g": { to: "g", f: (x) => x, roles: ["batch_mass"] }, "mg": { to: "g", f: (x) => x / 1000, roles: ["batch_mass"] }, "kg": { to: "g", f: (x) => x * 1000, roles: ["batch_mass"] },
  "m": { to: "mol/L", f: (x) => x, roles: ["concentration"] }, "mol/l": { to: "mol/L", f: (x) => x, roles: ["concentration"] }, "mm": { to: "mol/L", f: (x) => x / 1000, roles: ["concentration"] },
  "kg/m3": { to: "kg/m3", f: (x) => x, roles: ["mixture_fraction", "property"] }, "kg/m³": { to: "kg/m3", f: (x) => x, roles: ["mixture_fraction", "property"] },
  "%": { to: "%", f: (x) => x, roles: ["mixture_fraction", "property"] }, "wt%": { to: "wt%", f: (x) => x, roles: ["mixture_fraction"] },
};
const NUM = String.raw`[-+]?\d+(?:[.,]\d+)?(?:[eE][-+]?\d+)?`;
const num = (s: string): number => Number(s.replace(",", "."));

/**
 * Build a quantity. `value` may be a number, a string ("800-900", "<5", "5 ± 1"), or the
 * {min_value,max_value,values,units} objects some sources use. Absent stays absent: nothing is inferred.
 */
export function quantity(role: Role, value: unknown, unit: unknown, pointer: string, extra: Partial<Quantity> = {}): Quantity {
  let rawUnit = clean(unit, 40);
  let lo: number | null = null, hi: number | null = null, point: number | null = null, comparator: Quantity["comparator"] = null, uncertainty: number | null = null;
  let raw: string | null;
  if (isObj(value)) {
    rawUnit = rawUnit ?? clean(value.units ?? value.unit, 40);
    const vals = arr(value.values).filter((x): x is number => typeof x === "number");
    lo = typeof value.min_value === "number" ? value.min_value : null;
    hi = typeof value.max_value === "number" ? value.max_value : null;
    if (vals.length === 1) point = vals[0]!;
    else if (lo !== null && hi !== null && lo === hi) point = lo;
    raw = JSON.stringify({ min_value: value.min_value ?? null, max_value: value.max_value ?? null, values: value.values ?? null }).slice(0, 300);
    if (lo === null && hi === null && vals.length === 0) raw = null;
    if (vals.length > 1 && lo === null && hi === null) { lo = Math.min(...vals); hi = Math.max(...vals); }
  } else {
    raw = clean(value, 120);
    if (raw !== null) {
      const t = raw.trim();
      let m: RegExpExecArray | null;
      if ((m = new RegExp(`^(${NUM})$`).exec(t))) point = num(m[1]!);
      else if ((m = new RegExp(`^(${NUM})\\s*(?:-|–|—|to)\\s*(${NUM})$`).exec(t))) { lo = num(m[1]!); hi = num(m[2]!); }
      else if ((m = new RegExp(`^(<=|>=|≤|≥|<|>|~|≈|ca\\.?|about)\\s*(${NUM})$`, "i").exec(t))) {
        const c = m[1]!.toLowerCase();
        comparator = c === "≤" ? "<=" : c === "≥" ? ">=" : c === "<" || c === ">" || c === "<=" || c === ">=" ? c : "~";
        point = num(m[2]!);
      } else if ((m = new RegExp(`^(${NUM})\\s*(?:±|\\+/-|\\+-)\\s*(${NUM})$`).exec(t))) { point = num(m[1]!); uncertainty = num(m[2]!); }
    }
  }
  const u = rawUnit ? UNITS[rawUnit.trim().toLowerCase().replace(/\s+/g, "")] : undefined;
  const hasNumber = point !== null || lo !== null || hi !== null;
  const ok = hasNumber && (u ? u.roles.includes(role) : role === "stoichiometric_coefficient" && !rawUnit);
  const conv = (x: number | null): number | null => (x === null ? null : Number((u ? u.f(x) : x).toPrecision(10)));
  return {
    role, raw_value: raw, raw_unit: rawUnit,
    normalized_value: ok ? conv(point) : null,
    ...(lo !== null || hi !== null ? { normalized_min: ok ? conv(lo) : null, normalized_max: ok ? conv(hi) : null } : {}),
    ...(comparator ? { comparator } : {}), ...(uncertainty !== null ? { uncertainty: ok ? uncertainty : null } : {}),
    normalized_unit: ok ? (u?.to ?? null) : null,
    normalization_status: raw === null ? "absent" : ok ? "normalized" : "unresolved",
    source_pointer: pointer, ...extra,
  };
}

const OPS: [RegExp, Operation["type"]][] = [
  [/start/i, "start"], [/mix|grind|mill|stir|dissolv|add/i, "mix"], [/heat|calcin|sinter|anneal|fir/i, "heat"], [/dry/i, "dry"],
  [/shap|press|pellet/i, "shape"], [/quench/i, "quench"], [/cool/i, "cool"], [/wash|rins/i, "wash"], [/filter|centrifug/i, "filter"], [/ag(e|ing)|precipitat/i, "age"],
];
export const operationType = (raw: string | null): Operation["type"] => OPS.find(([re]) => raw !== null && re.test(raw))?.[1] ?? "other";

export const normDoi = (v: unknown): string | null => {
  const s = clean(v, 200)?.trim().toLowerCase().replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:)/, "") ?? null;
  return s && /^10\.\d{4,9}\/\S+$/.test(s) ? s : null;
};

export async function recordId(sourceId: string, artifactSha: string, pointer: string): Promise<string> {
  return `r-${(await sha256Hex(`${sourceId}|${artifactSha}|${pointer}`)).slice(0, 20)}`;
}

export interface Keys { fingerprint: string; content_key: string; target_key: string | null; tp_key: string | null; tpp_key: string | null; paper_proc_key: string | null; outcome_key: string | null }
const EXPLICIT = new Set(["explicit_purity_report", "reported_impurity", "reported_unreacted_precursor", "reported_failure"]);
const short = async (s: string): Promise<string> => (await sha256Hex(s)).slice(0, 24);

/**
 * Keys used for duplicate and relationship grouping (docs/ingestion.md "Canonicalisation"):
 * fingerprint = whole record minus its location; content_key = the same minus the paper;
 * target/tp/tpp = target, +precursor set, +ordered operation signature.
 */
export async function keysFor(r: NormalizedRecord): Promise<Keys> {
  const { id: _i, source_pointer: _p, source_native_id: _n, provenance: _v, paper_doi, citations: _c, ...content } = r;
  const strip = (v: unknown): unknown => Array.isArray(v) ? v.map(strip)
    : isObj(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "source_pointer").map(([k, x]) => [k, strip(x)])) : v;
  const body = canonical(strip(content));
  const chem = r.kind === "recipe" || r.kind === "phase_outcome"; // benchmark examples are never related: that could leak a held-out answer
  const targets = r.targets.map(materialKey).sort().join("|");
  const precursors = r.precursors.map(materialKey).sort().join("|");
  const procedure = r.operations.map((o) => `${o.type}:${o.conditions.map((q) => `${q.role}=${q.normalized_value ?? q.raw_value}${q.normalized_unit ?? q.raw_unit ?? ""}`).join(",")}`).join(">");
  const target_key = chem && targets ? await short(`t|${targets}`) : null;
  const tp_key = target_key && precursors ? await short(`tp|${targets}|${precursors}`) : null;
  const tpp_key = tp_key && procedure ? await short(`tpp|${targets}|${precursors}|${procedure}`) : null;
  return {
    fingerprint: await short(`${paper_doi ?? ""}|${body}`), content_key: await short(body), target_key, tp_key, tpp_key,
    paper_proc_key: paper_doi && tp_key ? await short(`pp|${paper_doi}|${targets}|${precursors}|${procedure}`) : null,
    outcome_key: EXPLICIT.has(r.outcomes.status) ? r.outcomes.status : null,
  };
}

/** Flags that make a record worth a human-or-agent audit. */
export const AUDIT_FLAGS = ["ambiguous_unit", "missing_quantity", "unparsed_formula", "ambiguous_operation_order"] as const;

export function qualityFlags(r: Pick<NormalizedRecord, "targets" | "precursors" | "quantities" | "operations" | "operation_order" | "conditions" | "kind">, extra: string[] = []): string[] {
  const flags = new Set(extra);
  const all = [...r.quantities, ...r.conditions, ...r.operations.flatMap((o) => o.conditions), ...[...r.targets, ...r.precursors].flatMap((m) => (m.amount ? [m.amount] : []))];
  if (all.some((q) => q.normalization_status === "unresolved")) flags.add("ambiguous_unit");
  if ([...r.targets, ...r.precursors].some((m) => m.formula_status === "unparsed")) flags.add("unparsed_formula");
  if ([...r.targets, ...r.precursors].some((m) => m.formula_status === "variable")) flags.add("variable_composition");
  if (r.operations.some((o) => o.type === "heat" && !o.conditions.some((q) => q.role === "temperature" && q.normalization_status !== "absent"))) flags.add("missing_quantity");
  if (r.operation_order === "ambiguous") flags.add("ambiguous_operation_order");
  if (r.kind === "recipe" && r.operations.length === 0) flags.add("no_operations");
  return [...flags].sort();
}

export const emptyOutcome = (): NormalizedRecord["outcomes"] => ({ status: "not_reported", phases: [], impurities: [] });
