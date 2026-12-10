import { z } from "zod";

// The brief behind one propose_route task: the target, the baseline route to beat, what is already
// known, and the phase data the verifier recomputes against. It is the task's source document.
const formula = z.string().min(1).max(120);
const reference = z.strictObject({
  doi: z.string().max(200).optional(),
  arxiv: z.string().max(40).optional(),
  note: z.string().max(300).optional(),
});
const routeStep = z.strictObject({
  op: z.enum(["mix", "mill", "heat", "cool", "anneal", "press", "wash", "dry"]),
  temp_c: z.number().min(-273.15).max(4000).nullish(),
  duration_h: z.number().min(0).max(10000).nullish(),
  atmosphere: z.string().max(80).nullish(),
});
export const KnownRoute = z.strictObject({
  precursors: z.array(formula).min(1).max(40),
  steps: z.array(routeStep).max(60).optional(),
  peak_temp_c: z.number().min(-273.15).max(4000).optional(),
  total_hold_h: z.number().min(0).max(10000).optional(),
  reaction: z.string().min(3).max(400).optional(),
  impurities: z.array(formula).max(30).optional(),
  reference: reference.optional(),
});
export const PhaseEntry = z.strictObject({
  formula,
  /** Formation enthalpy of one formula unit as written, kJ/mol. Elements in their reference state are 0. */
  h_kj_mol: z.number().min(-1e5).max(1e5),
  /** Absolute entropy of one formula unit, J/(mol K). Give it for every entry or for none. */
  s_j_mol_k: z.number().min(0).max(1e4).optional(),
  phase: z.string().max(80).optional(),
});
export const RouteBrief = z.strictObject({
  schema_version: z.literal("1"),
  target: z.strictObject({ formula, phase: z.string().max(120).nullish() }),
  baseline: KnownRoute,
  known_routes: z.array(KnownRoute).max(100).default([]),
  phase_data: z.strictObject({
    source: z.string().min(1).max(300),
    licence: z.string().max(120).optional(),
    /** A route is rejected when a competing assemblage is lower than its stated products by more than this, per mole of target. */
    margin_kj_mol: z.number().min(0).max(1000).default(10),
    entries: z.array(PhaseEntry).min(2).max(400),
  }),
  notes: z.string().max(2000).optional(),
});
export type RouteBrief = z.infer<typeof RouteBrief>;

/** What a proposal may claim to change relative to the baseline. */
export const ROUTE_DIFFERENCES = ["precursors", "step_order", "peak_temperature", "hold_time", "feedstock"] as const;
