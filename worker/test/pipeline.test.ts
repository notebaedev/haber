import { createMessageBatch, getQueueResult, createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import type { QueuedEvent } from "../src/env";
import { api, doStub, fresh, post, seed, signedEvent, verdictEvent, VIEW, who } from "./helpers";

beforeEach(fresh);

let n = 0;
async function deliver(payload: unknown, event = "haber_verdict") {
  const batch = createMessageBatch<QueuedEvent>("haber-gh-events", [{ id: `m${++n}`, timestamp: new Date(), attempts: 1, body: { delivery: `d${n}`, event, payload } }]);
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  return getQueueResult(batch, ctx);
}
/**
 * The local queue really delivers what the webhook enqueues, a moment later. A test that enqueues
 * waits here for that delivery, or it lands in whichever test runs next.
 */
async function until(ok: () => Promise<boolean>, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await ok()) return;
  throw new Error("the queued event was not delivered in time");
}
const contributor = (login: string) => env.DB.prepare("SELECT * FROM contributor WHERE github_login=?").bind(login)
  .first<{ points: number; strikes: number; suspended: number; github_id: number }>();

describe("webhook intake", () => {
  it("rejects unsigned, mis-signed and replayed events; accepts and dedupes signed ones", async () => {
    const ev = verdictEvent({ pr: 1, login: "octocat", id: 1, task: "ox-9999" }); // no such task: delivery is dropped
    expect((await post("/webhooks/github", ev, { "X-GitHub-Event": "haber_verdict", "X-GitHub-Delivery": "delivery-x1" })).status).toBe(401);
    expect((await signedEvent("haber_verdict", ev, { secret: "wrong" })).status).toBe(401);
    expect((await signedEvent("haber_verdict", { ...ev, sent_at: Date.now() - 3_600_000 })).status).toBe(400);
    expect((await signedEvent("haber_verdict", { ...ev, sent_at: undefined })).status).toBe(400);
    expect((await signedEvent("ping", { zen: "ok" })).status).toBe(200);
    expect((await signedEvent("issues", {})).status).toBe(202);

    const first = await signedEvent("haber_verdict", ev, { delivery: "delivery-same" });
    expect(first.status).toBe(202);
    const again = await signedEvent("haber_verdict", ev, { delivery: "delivery-same" });
    expect(await again.json()).toEqual({ duplicate: true });
    await until(async () => ((await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='event_dropped'").first<{ n: number }>())?.n ?? 0) >= 1);
  });
  it("needs a delivery id", async () => {
    expect((await signedEvent("haber_verdict", verdictEvent({ pr: 1, login: "octocat", id: 1 }), { delivery: "x" })).status).toBe(400);
  });
});

describe("verdict consumer", () => {
  it("accepted: records the submission and claim, credits the PR author, completes the task, stops siblings", async () => {
    await seed();
    for (let i = 1; i <= 3; i++) await doStub().next(who(i), VIEW, Date.now()); // one agent on each task, ox-0003 included
    const r = await deliver(verdictEvent({ pr: 7, login: "OctoCat", id: 583231, task: "ox-0003" }));
    expect((await doStub().summary()).agents).toBe(2); // the lease on the solved task no longer counts as live work
    expect(r.explicitAcks).toHaveLength(1);

    expect(await contributor("octocat")).toMatchObject({ points: 20, strikes: 0, suspended: 0, github_id: 583231 }); // difficulty 2
    const sub = await env.DB.prepare("SELECT * FROM submission").first<Record<string, unknown>>();
    expect(sub).toMatchObject({ id: "pr7-aaaaaaaaaaaa", task_id: "ox-0003", verdict: "accepted", label: "extracted", tier_reached: 2, github_login: "octocat" });
    const claim = await env.DB.prepare("SELECT * FROM claim").first<Record<string, unknown>>();
    expect(claim).toMatchObject({ target: "BaTiO3", structural_ok: 1, balance_ok: 1, citations_ok: 1, recompute_ok: 0, lab_status: "none", novelty: null });
    expect((await env.DB.prepare("SELECT status FROM task WHERE id='ox-0003'").first<{ status: string }>())?.status).toBe("done");
    expect((await doStub().board("ox-0003")).task?.status).toBe("done");

    const live = (await (await api("/live.json")).json()) as any;
    expect(live.stats).toEqual([{ k: "Open tasks", v: 2 }, { k: "Accepted submissions", v: 1 }, { k: "Dossiers ready", v: 0 }, { k: "Lab-confirmed", v: 0 }]);
    expect(live.progress).toEqual({ done: 1, total: 3 });
    expect(live.leaders.contributor).toMatchObject([{ key: "@octocat", score: 20, n: 1 }]);
    expect(live.leaders.model).toMatchObject([{ key: "model-a", score: 20, n: 1 }]);
    expect(live.feed).toMatchObject([{ who: "@octocat", what: "extract_recipe accepted", campaign: "oxide-recipes", url: "https://github.com/notebaedev/haber/pull/7" }]);
    expect(live.browse).toMatchObject([{ campaign: "oxide-recipes", label: "extracted", by: "@octocat" }]);
    expect(live.today).toMatchObject({ sent: 1, accepted: 1, rejected: 0 });
    expect(live.campaigns.map((c: any) => c.id).sort()).toEqual(["oxide-recipes", "unit-audit"]);
  });
  it("is idempotent: replaying an event never double-credits", async () => {
    await seed();
    const ev = verdictEvent({ pr: 7, login: "octocat", id: 1 });
    await deliver(ev); await deliver(ev); await deliver({ ...ev, verdict: { ...ev.verdict, verdict: "rejected" } });
    expect((await contributor("octocat"))?.points).toBe(10);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM submission").first<{ n: number }>())?.n).toBe(1);
    expect((await env.DB.prepare("SELECT verdict FROM submission").first<{ verdict: string }>())?.verdict).toBe("accepted");
  });
  it("rejected and fault verdicts give no points and no strikes; a fault can later be decided", async () => {
    await seed();
    await deliver(verdictEvent({ pr: 1, login: "octocat", id: 1, verdict: "rejected" }));
    await deliver(verdictEvent({ pr: 2, login: "octocat", id: 1, verdict: "fault", hash: "b".repeat(12) }));
    expect(await contributor("octocat")).toMatchObject({ points: 0, strikes: 0 });
    await deliver(verdictEvent({ pr: 2, login: "octocat", id: 1, hash: "b".repeat(12) }));
    expect(await contributor("octocat")).toMatchObject({ points: 10, strikes: 0 });
  });
  it("three safety rejections suspend the handle: no session, no leaderboard, audit trail", async () => {
    await seed();
    await deliver(verdictEvent({ pr: 1, login: "badactor", id: 9, task: "ox-0002" }));
    for (let i = 0; i < 3; i++) {
      const ev = verdictEvent({ pr: 10 + i, login: "badactor", id: 9, verdict: "safety_rejected", hash: String(i).repeat(12) });
      await deliver(ev); await deliver(ev); // replays must not add strikes
    }
    expect(await contributor("badactor")).toMatchObject({ strikes: 3, suspended: 1 });
    expect((await post("/session", { handle: "BadActor", agent: "a", model: "m" })).status).toBe(403);
    const live = (await (await api("/live.json")).json()) as any;
    expect(live.leaders.contributor).toEqual([]);
    expect((await api("/contributors/badactor")).status).toBe(404);
    const actions = (await env.DB.prepare("SELECT action FROM audit_log ORDER BY id").all<{ action: string }>()).results.map((r) => r.action);
    expect(actions.filter((a) => a === "safety_strike")).toHaveLength(3);
    expect(actions).toContain("suspended");
  });
  it("a safety rejection that names no real task is still a strike (once)", async () => {
    await seed();
    const ev = verdictEvent({ pr: 5, login: "octocat", id: 1, verdict: "safety_rejected" });
    ev.verdict.task_id = null as never;
    await deliver(ev); await deliver(ev);
    expect(await contributor("octocat")).toMatchObject({ strikes: 1, suspended: 0 });
  });
  it("drops malformed events, unknown tasks and identity conflicts without retrying or crediting", async () => {
    await seed();
    for (const bad of [null, {}, { ...verdictEvent({ pr: 1, login: "octocat", id: 1 }), pr_url: "https://evil.example/x" },
      { ...verdictEvent({ pr: 1, login: "octocat", id: 1 }), author_login: "<script>" }]) {
      const r = await deliver(bad);
      expect(r.explicitAcks).toHaveLength(1);
      expect(r.retryMessages).toHaveLength(0);
    }
    await deliver(verdictEvent({ pr: 1, login: "octocat", id: 1, task: "ox-9999" }));
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM submission").first<{ n: number }>())?.n).toBe(0);
    await deliver(verdictEvent({ pr: 2, login: "octocat", id: 1 }));
    await deliver(verdictEvent({ pr: 3, login: "octocat", id: 2, task: "ox-0002" })); // same login, different GitHub id
    expect((await contributor("octocat"))?.points).toBe(10);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='event_dropped'").first<{ n: number }>())?.n).toBe(6);
  });
  it("ignores events of other types", async () => {
    const r = await deliver({ anything: true }, "issues");
    expect(r.explicitAcks).toHaveLength(1);
  });
  it("end to end: signed webhook -> queue -> credit on the contributor page", async () => {
    await seed();
    expect((await signedEvent("haber_verdict", verdictEvent({ pr: 42, login: "octocat", id: 1 }))).status).toBe(202);
    await until(async () => (await contributor("octocat"))?.points === 10); // the queue hop
    const page = (await (await api("/contributors/OctoCat")).json()) as any;
    expect(page).toMatchObject({ login: "octocat", points: 10 });
    expect(page.submissions).toMatchObject([{ task_id: "ox-0001", verdict: "accepted", label: "extracted" }]);
  });
});

describe("dossier gating", () => {
  async function addDossier(id: string, hazard: number, access: string) {
    await seed();
    await deliver(verdictEvent({ pr: 100 + hazard, login: "octocat", id: 1, task: "ox-0001", hash: String(hazard).repeat(12) }));
    const claim = await env.DB.prepare("SELECT id FROM claim LIMIT 1").first<{ id: string }>();
    await env.ARTIFACTS.put(`dossiers/${hazard}/${id}.md`, `# protocol ${id}`);
    await env.DB.prepare("INSERT INTO dossier (id, claim_id, hazard_class, access, r2_key, equipment, ppe, created_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(id, claim!.id, hazard, access, `dossiers/${hazard}/${id}.md`, "tube furnace", "gloves, goggles", Date.now()).run();
  }
  it("H1 is public", async () => {
    await addDossier("d1", 1, "public");
    const d = (await (await api("/dossiers/d1")).json()) as any;
    expect(d).toMatchObject({ access: "public", requirementsBanner: false, contentPath: "/api/dossiers/d1/content" });
    expect(await (await api("/dossiers/d1/content")).text()).toBe("# protocol d1");
    expect((await post("/dossiers/d1/request", { email: "a@b.org", affiliation: "Lab", intended_use: "replication study" })).status).toBe(409);
  });
  it("H2 is public with the equipment/PPE banner", async () => {
    await addDossier("d2", 2, "public_with_requirements");
    expect(await (await api("/dossiers/d2")).json()).toMatchObject({ requirementsBanner: true, equipment: "tube furnace", ppe: "gloves, goggles" });
  });
  it("H3 exposes only a request form, even if the row is mislabelled public", async () => {
    await addDossier("d3", 3, "public");
    const d = (await (await api("/dossiers/d3")).json()) as any;
    expect(d.access).toBe("gated");
    expect(d).not.toHaveProperty("contentPath");
    expect(d).not.toHaveProperty("equipment");
    expect(JSON.stringify(d)).not.toContain("r2");
    expect((await api("/dossiers/d3/content")).status).toBe(403);
    const list = (await (await api("/dossiers")).json()) as any;
    expect(list.dossiers[0]).not.toHaveProperty("contentPath");

    expect((await post("/dossiers/d3/request", { email: "nope", affiliation: "Lab", intended_use: "replication study" })).status).toBe(400);
    const ok = await post("/dossiers/d3/request", { email: "Pi@Uni.example", affiliation: "Uni lab", intended_use: "replication study" });
    expect(ok.status).toBe(202);
    const row = await env.DB.prepare("SELECT * FROM dossier_request").first<Record<string, string>>();
    expect(row!.status).toBe("pending");
    expect(row!.email_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(row)).not.toMatch(/uni\.example/i); // only the salted hash is stored
  });
  it("lab report intake is not implemented yet", async () => {
    expect((await post("/lab/report", {})).status).toBe(501);
  });
});
