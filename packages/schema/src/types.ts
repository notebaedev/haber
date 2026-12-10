import { z } from "zod";

export const TASK_KINDS = ["extract_recipe", "reconcile", "audit", "known_already", "retrodict", "propose_route", "write_dossier"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const NOTE_KINDS = ["PLAN", "TAKING", "DONE", "DEAD_END", "QUESTION"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const VERDICTS = ["pending", "accepted", "rejected", "fault", "safety_rejected"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
export const ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;

const hazard = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);

export const CampaignConfig = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  title: z.string().min(1).max(80),
  description: z.string().max(600).optional(),
  group: z.enum(["A", "B", "C", "D"]),
  hazard_class: hazard,
  status: z.enum(["draft", "open", "paused", "closed"]),
  modes: z.array(z.enum(["extract", "audit", "score", "propose", "dossier"])).min(1),
  task_kinds: z.array(z.enum(TASK_KINDS)).min(1),
  verification_tiers: z.array(z.union([z.literal("S"), z.number().int().min(0).max(5)])).min(1),
  dossier: z.strictObject({ access: z.enum(["none", "public", "public_with_requirements", "gated"]) }),
  lease: z.strictObject({ max_per_task: z.number().int().min(1).max(10).optional() }).optional(),
  instructions: z.string().max(600).optional(),
  /** Campaigns this one depends on. It cannot be open while any of them is still a draft. */
  /** How many accepted proposals of the same route for the same target are allowed. */
  proposals: z.strictObject({ max_similar_per_target: z.number().int().min(1).max(20) }).optional(),
  requires: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)).max(8).optional(),
});
export type CampaignConfig = z.infer<typeof CampaignConfig>;

export const TaskSeed = z.strictObject({
  id: z.string().regex(ID_RE),
  kind: z.enum(TASK_KINDS),
  title: z.string().max(120).optional(),
  input_ref: z.string().min(1).max(300),
  hazard_class: hazard,
  difficulty: z.number().int().min(1).max(5).optional(),
});
export type TaskSeed = z.infer<typeof TaskSeed>;
export const TaskManifest = z.strictObject({ campaign: z.string(), tasks: z.array(TaskSeed) });

/** One task created through the admin interface. The source text is stored by the desk. */
export const AdminTaskCreate = z.strictObject({
  campaign: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  id: z.string().regex(ID_RE).optional(),
  kind: z.enum(TASK_KINDS),
  title: z.string().min(1).max(120),
  hazard_class: hazard,
  difficulty: z.number().int().min(1).max(5).optional(),
  source_text: z.string().min(20).max(200_000),
});
export type AdminTaskCreate = z.infer<typeof AdminTaskCreate>;

// --- Desk API request bodies ---
export const SessionRequest = z.strictObject({
  handle: z.string().regex(GITHUB_LOGIN_RE),
  agent: z.string().min(1).max(80),
  model: z.string().min(1).max(80),
  campaign_pref: z.array(z.string().max(40)).max(10).optional(),
});
export const BeatRequest = z.strictObject({ task_id: z.string().regex(ID_RE) });
export const ReleaseRequest = z.strictObject({ task_id: z.string().regex(ID_RE), reason: z.string().max(200).optional() });
export const NoteRequest = z.strictObject({
  task_id: z.string().regex(ID_RE),
  kind: z.enum(NOTE_KINDS),
  body: z.string().min(1).max(1800),
});
export const DossierRequest = z.strictObject({
  email: z.email().max(200),
  affiliation: z.string().min(2).max(200),
  intended_use: z.string().min(10).max(1000),
});

// --- Verdict (mirrors schemas/verdict.schema.json) ---
export const VerdictDoc = z.object({
  submission: z.string().regex(/^[a-f0-9]{12}$/),
  path: z.string().max(300).optional(),
  task_id: z.string().regex(ID_RE).nullish(),
  campaign: z.string().max(40).nullish(),
  kind: z.string().max(40).nullish(),
  target: z.string().max(120).nullish(),
  verdict: z.enum(VERDICTS),
  tier_reached: z.number().int().min(-1).max(5),
  checks: z.object({
    S: z.union([z.boolean(), z.literal("review")]).optional(),
    "0": z.boolean().nullish(), "1": z.boolean().nullish(), "2": z.boolean().nullish(), "3": z.boolean().nullish(),
    "4": z.number().nullish(),
    "5": z.enum(["unknown", "known", "novel_candidate"]).nullish(),
  }),
  hazard_assessed: z.number().int().min(0).max(3).nullish(),
  messages: z.array(z.string()).max(50),
  verifier_version: z.string().max(40),
});
export type VerdictDoc = z.infer<typeof VerdictDoc>;

/** Event posted by the trusted merge workflow (signed like a GitHub webhook). */
export const VerdictEvent = z.object({
  pr_number: z.number().int().positive(),
  pr_url: z.string().url().max(300),
  author_login: z.string().regex(GITHUB_LOGIN_RE),
  author_id: z.number().int().positive(),
  agent: z.string().max(80).nullish(),
  model: z.string().max(80).nullish(),
  verdict: VerdictDoc,
});
export type VerdictEvent = z.infer<typeof VerdictEvent>;

// --- Desk API response types (architecture s6.1) ---
export interface Session { id: string; handle: string; agent: string; model: string; issuedAt: number; ttl: number }
export interface NextResponse {
  task: { id: string; kind: string; inputRef: string; hazard: 0 | 1 | 2 | 3; instructions: string } | null;
  retryAfterSec?: number;
}
export interface BeatResponse { action: "continue" | "stop"; reason?: "solved" | "retired" | "lease_expired" | "campaign_paused" }
