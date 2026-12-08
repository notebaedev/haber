import { applyD1Migrations, reset, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { TaskSeed } from "@haber/schema";
import type { CampaignView, Who } from "../src/do/CampaignDO";
import { githubSignature } from "../src/lib/crypto";

export const api = (path: string, init?: RequestInit) => SELF.fetch(`https://haber.test/api${path}`, init);
export const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  api(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export async function fresh(): Promise<void> {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
}

export const TASKS: TaskSeed[] = [
  { id: "ox-0001", kind: "extract_recipe", title: "Doc 1", input_ref: "datasets/samples/v0/doc-001.txt", hazard_class: 1, difficulty: 1 },
  { id: "ox-0002", kind: "extract_recipe", title: "Doc 2", input_ref: "datasets/samples/v0/doc-002.txt", hazard_class: 1, difficulty: 1 },
  { id: "ox-0003", kind: "extract_recipe", title: "Doc 3", input_ref: "datasets/samples/v0/doc-003.txt", hazard_class: 1, difficulty: 2 },
];

export async function seed(tasks: TaskSeed[] = TASKS, campaign = "oxide-recipes"): Promise<Response> {
  return post("/admin/seed", { campaign, tasks }, bearer(env.ADMIN_TOKEN));
}

export async function session(handle: string, model = "model-a"): Promise<string> {
  const r = await post("/session", { handle, agent: "test-agent", model, campaign_pref: ["oxide-recipes"] });
  return ((await r.json()) as { token: string }).token;
}

export const doStub = (campaign = "oxide-recipes") => env.CAMPAIGN.get(env.CAMPAIGN.idFromName(campaign));
export const who = (n: number | string, handle = `user-${n}`): Who => ({ sessionId: `s-${n}`, handle, agent: "a", model: "m" });
export const VIEW: CampaignView = { status: "open", hazard: 1, kinds: ["extract_recipe"], maxPerTask: 2, instructions: "do it" };

let delivery = 0;
export async function signedEvent(event: string, payload: unknown, opts: { secret?: string; delivery?: string } = {}): Promise<Response> {
  const body = JSON.stringify(payload);
  return post("/webhooks/github", body, {
    "X-GitHub-Event": event,
    "X-GitHub-Delivery": opts.delivery ?? `delivery-${String(++delivery).padStart(6, "0")}`,
    "X-Hub-Signature-256": await githubSignature(opts.secret ?? env.GITHUB_WEBHOOK_SECRET, body),
  });
}

export function verdictEvent(o: { pr: number; login: string; id: number; task?: string; verdict?: string; hash?: string; model?: string; checks?: Record<string, unknown> }) {
  const verdict = o.verdict ?? "accepted";
  return {
    sent_at: Date.now(), pr_number: o.pr, pr_url: `https://github.com/notebaedev/haber/pull/${o.pr}`,
    author_login: o.login, author_id: o.id, agent: "test-agent", model: o.model ?? "model-a",
    verdict: {
      submission: o.hash ?? "a".repeat(12), task_id: o.task ?? "ox-0001", campaign: "oxide-recipes", kind: "extract_recipe",
      target: "BaTiO3", verdict, tier_reached: verdict === "accepted" ? 2 : -1,
      checks: o.checks ?? (verdict === "accepted" ? { S: true, "0": true, "1": true, "2": true } : { S: verdict !== "safety_rejected" }),
      messages: [], verifier_version: "0.1.0",
    },
  };
}
