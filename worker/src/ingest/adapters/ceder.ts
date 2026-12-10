// Adapters for the Ceder-group text-mined synthesis datasets (solid-state, solution, impurities).
// Every field is read defensively and anything unexpected becomes a warning that shows up in the
// run report, so a change in the pinned schema is visible instead of silently mis-parsed.
import type { Material, Operation, Quantity } from "@haber/schema";
import { emptyOutcome, material, normDoi, operationType, quantity } from "../normalize";
import { arr, clean, isObj } from "../util";
import type { AdapterCtx, Draft, ElementAdapter, Parsed } from "./types";

const KNOWN = new Set(["doi", "paragraph_string", "synthesis_type", "type", "reaction_string", "reaction", "targets_string", "target", "precursors", "operations", "quantities", "solvents", "other_materials",
  "impurity_phases", "impurities", "phase_pure", "paper_conditions", "id", "reaction_id"]);

function mat(v: unknown, pointer: string, warnings: string[]): Material | null {
  if (typeof v === "string") return material(v, v, pointer);
  if (!isObj(v)) return null;
  const phase = clean(v.phase, 80);
  const m = material(v.material_string ?? v.material_formula ?? v.material_name ?? v.formula ?? v.name, v.material_formula ?? v.formula, pointer, {
    name: clean(v.material_name ?? v.name, 200),
    ...(phase ? { phase } : {}),
    // mp_id is the source's database lookup for the formula. It is a mapping, not an observed structure.
    structure_mapping: clean(v.mp_id, 40) ? { database: "Materials Project", id: clean(v.mp_id, 40)! } : null,
  });
  for (const key of ["amount", "quantity", "concentration", "mass", "volume"] as const) {
    if (v[key] === undefined || v[key] === null || m.amount) continue;
    const q = v[key];
    const role: Quantity["role"] = key === "concentration" ? "concentration" : key === "mass" ? "batch_mass" : "other";
    m.amount = isObj(q) ? quantity(role, q.value ?? q, q.unit ?? q.units, `${pointer}/${key}`) : quantity(role, q, null, `${pointer}/${key}`);
  }
  if (v.is_acronym === true) warnings.push("target_is_acronym");
  return m;
}

function ops(v: unknown, pointer: string): { operations: Operation[]; order: Draft["operation_order"] } {
  const list = arr(v).filter(isObj);
  const operations = list.map((o, index): Operation => {
    const p = `${pointer}/${index}`;
    const c = isObj(o.conditions) ? o.conditions : {};
    const conditions: Quantity[] = [];
    for (const [key, role] of [["heating_temperature", "temperature"], ["heating_time", "time"], ["temperature", "temperature"], ["time", "time"]] as const) {
      arr(c[key]).forEach((q, i) => conditions.push(quantity(role, q, isObj(q) ? q.units : null, `${p}/conditions/${key}/${i}`)));
    }
    const raw = clean(o.type, 80);
    return {
      index, type: operationType(raw), raw_type: raw, raw_token: clean(o.token ?? o.string, 120), conditions,
      atmosphere: arr(c.heating_atmosphere ?? c.atmosphere).map((a) => clean(a, 60)).filter((a): a is string => a !== null),
      media: [c.mixing_media, c.mixing_device, c.solvent].flatMap((x) => (Array.isArray(x) ? x : [x])).map((a) => clean(a, 80)).filter((a): a is string => a !== null),
      source_pointer: p,
    };
  });
  // Text-mined order is token order in the paragraph. A "start" marker after the first step means
  // the paragraph describes more than one sequence, so the order is marked rather than guessed.
  const order = operations.length === 0 ? "absent" : operations.slice(1).some((o) => o.type === "start") ? "ambiguous" : "reported";
  return { operations, order };
}

const ROUTES: [RegExp, string][] = [[/hydrothermal/i, "hydrothermal"], [/solvothermal/i, "solvothermal"], [/solid[-_ ]?state/i, "solid-state"], [/sol[-_ ]?gel/i, "sol-gel"], [/precipitat/i, "precipitation"]];
const routeOf = (raw: string | null): string => ROUTES.find(([re]) => raw !== null && re.test(raw))?.[1] ?? "unknown";

function base(elem: unknown, pointer: string, defaultRoute: string | null): { draft: Draft; private: Record<string, unknown>; warnings: string[]; e: Record<string, unknown> } | null {
  if (!isObj(elem)) return null;
  const warnings = Object.keys(elem).filter((k) => !KNOWN.has(k)).map((k) => `unknown_field:${k.slice(0, 40)}`);
  const targets = (Array.isArray(elem.target) ? elem.target : [elem.target]).map((t, i) => mat(t, `${pointer}/target${Array.isArray(elem.target) ? `/${i}` : ""}`, warnings)).filter((m): m is Material => m !== null);
  const precursors = arr(elem.precursors).map((p, i) => mat(p, `${pointer}/precursors/${i}`, warnings)).filter((m): m is Material => m !== null);
  const { operations, order } = ops(elem.operations, `${pointer}/operations`);
  const rawType = clean(elem.synthesis_type ?? elem.type, 80);
  const quantities: Quantity[] = [];
  const rx = isObj(elem.reaction) ? elem.reaction : {};
  for (const side of ["left_side", "right_side"] as const) {
    arr(rx[side]).filter(isObj).forEach((x, i) => quantities.push(quantity("stoichiometric_coefficient", x.amount, null, `${pointer}/reaction/${side}/${i}/amount`,
      { label: clean(x.material, 120) ?? undefined, origin: "source_generated" })));
  }
  const doi = normDoi(elem.doi);
  const equation = clean(elem.reaction_string, 600);
  const draft: Draft = {
    source_pointer: pointer, source_native_id: clean(elem.id ?? elem.reaction_id, 80), paper_doi: doi, kind: "recipe",
    synthesis_type: { raw: rawType, route: rawType ? routeOf(rawType) : defaultRoute ?? "unknown" },
    targets, precursors, quantities, operations, operation_order: order, conditions: [],
    // These datasets describe what was done, not what came out: the outcome is "not reported".
    outcomes: emptyOutcome(),
    // The equation is generated by the dataset's authors from the extracted materials. It is not an observation.
    equations: equation ? [{ raw: equation, origin: "source_generated", source_pointer: `${pointer}/reaction_string` }] : [],
    citations: doi ? [{ doi }] : [],
    flags: [...(warnings.includes("target_is_acronym") ? ["target_is_acronym"] : []), ...(doi ? [] : ["no_source_doi"])],
  };
  return { draft, private: { paragraph: clean(elem.paragraph_string, 20_000) }, warnings, e: elem };
}

export const cederSolidState: ElementAdapter = {
  version: "ceder_solid_state-1", mode: "elements",
  parse(elem, pointer): Parsed {
    const b = base(elem, pointer, "solid-state");
    if (!b) return { skip: "not_an_object" };
    return { draft: b.draft, private: b.private, warnings: b.warnings };
  },
};

export const cederSolution: ElementAdapter = {
  version: "ceder_solution-1", mode: "elements",
  parse(elem, pointer, ctx: AdapterCtx): Parsed {
    const b = base(elem, pointer, null);
    if (!b) return { skip: "not_an_object" };
    const wanted = arr(ctx.cfg.adapter_options?.select_types).map(String);
    const route = b.draft.synthesis_type.route;
    // A record whose type is missing or unrecognised is kept and sent to review, never assumed to be the wanted type.
    if (route !== "unknown" && !wanted.includes(route)) return { skip: `route_not_selected:${route}` };
    arr(b.e.solvents ?? b.e.other_materials).forEach((s, i) => {
      const name = clean(isObj(s) ? s.material_string ?? s.name : s, 120);
      if (name) b.draft.quantities.push(quantity("other", isObj(s) ? s.amount ?? null : null, isObj(s) ? s.unit ?? null : null, `${pointer}/solvents/${i}`, { label: `solvent:${name}` }));
    });
    if (b.draft.precursors.length && b.draft.precursors.every((p) => !p.amount || p.amount.normalization_status === "absent")) b.draft.flags!.push("missing_quantity");
    return { draft: b.draft, private: b.private, warnings: b.warnings };
  },
};

/**
 * Impurity-phase dataset. Publication is blocked (no licence has been confirmed), and this adapter has only
 * been exercised on synthetic fixtures: check the field names against the real file in a
 * private-review run before relying on it.
 */
export const cederImpurities: ElementAdapter = {
  version: "ceder_impurities-1", mode: "elements",
  parse(elem, pointer): Parsed {
    const b = base(elem, pointer, "solid-state");
    if (!b) return { skip: "not_an_object" };
    const d = b.draft;
    d.kind = "phase_outcome";
    const listed = b.e.impurity_phases ?? b.e.impurities;
    const impurities = arr(listed).map((x) => clean(isObj(x) ? x.material_string ?? x.formula ?? x.name ?? "unspecified" : x, 120) ?? "unspecified");
    // Three different situations, kept apart: impurities listed; purity explicitly claimed; nothing said.
    if (impurities.length) d.outcomes = { status: "reported_impurity", phases: [], impurities, scope: "reaction" };
    else if (b.e.phase_pure === true) d.outcomes = { status: "explicit_purity_report", phases: d.targets.map((t) => t.raw), impurities: [], scope: "reaction" };
    else if (listed !== undefined && !Array.isArray(listed)) d.outcomes = { status: "ambiguous", phases: [], impurities: [], notes: "impurity field present but not a list" };
    // Conditions given for the paper as a whole are not attached to any one reaction.
    const pc = isObj(b.e.paper_conditions) ? b.e.paper_conditions : {};
    for (const [key, role] of [["temperature", "temperature"], ["time", "time"]] as const) {
      arr(pc[key]).forEach((q, i) => d.conditions.push(quantity(role, q, isObj(q) ? q.units : null, `${pointer}/paper_conditions/${key}/${i}`, { label: "paper_level" })));
    }
    return { draft: d, private: b.private, warnings: b.warnings };
  },
};
