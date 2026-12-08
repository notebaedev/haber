import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BeatResponse, NextResponse } from "@haber/schema";
import { LEASE_MS } from "../src/env";
import { api, bearer, doStub, fresh, post, seed, session, TASKS, VIEW, who } from "./helpers";

beforeEach(fresh);
const T0 = 1_800_000_000_000;

describe("API contract", () => {
  it("tags every response as untrusted data, including errors", async () => {
    for (const r of [await api("/nope"), await api("/campaigns"), await post("/session", "{"), await api("/desk/next?campaign=x"), await api("/live.json")]) {
      expect(r.headers.get("X-Haber-Data")).toBe("untrusted");
      expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
      await r.arrayBuffer();
    }
  });
  it("enforces body limits: 16 KB in general, 2 KB for notes", async () => {
    expect((await post("/session", JSON.stringify({ handle: "a", agent: "x".repeat(17_000), model: "m" }))).status).toBe(413);
    const token = await session("octocat");
    const r = await post("/desk/note", { task_id: "ox-0001", kind: "PLAN", body: "x".repeat(2100) }, bearer(token));
    expect(r.status).toBe(413);
  });
  it("validates the session request", async () => {
    for (const bad of [{}, { handle: "-bad-", agent: "a", model: "m" }, { handle: "ok", agent: "", model: "m" }, { handle: "ok", agent: "a", model: "m", extra: 1 }]) {
      expect((await post("/session", bad)).status).toBe(400);
    }
    const r = await post("/session", { handle: "octocat", agent: "a", model: "m" });
    expect(r.status).toBe(200);
    expect(Object.keys((await r.json()) as object).sort()).toEqual(["session_id", "token", "ttl"]);
  });
  it("requires a valid session for the desk and an admin token for admin routes", async () => {
    expect((await api("/desk/next?campaign=oxide-recipes")).status).toBe(401);
    expect((await api("/desk/next?campaign=oxide-recipes", { headers: bearer("v1.a.b") })).status).toBe(401);
    expect((await post("/admin/seed", { campaign: "oxide-recipes", tasks: [] })).status).toBe(401);
    expect((await post("/admin/seed", { campaign: "oxide-recipes", tasks: [] }, bearer("wrong"))).status).toBe(401);
  });
  it("hides draft campaigns and unknown ones", async () => {
    const token = await session("octocat");
    expect((await api("/desk/next?campaign=known-already", { headers: bearer(token) })).status).toBe(404);
    expect((await api("/campaigns/known-already")).status).toBe(404);
    const list = (await (await api("/campaigns")).json()) as { campaigns: { id: string }[] };
    expect(list.campaigns.map((c) => c.id).sort()).toEqual(["oxide-recipes", "unit-audit"]);
  });
  it("refuses to seed tasks above the campaign's hazard class or of the wrong kind", async () => {
    expect((await seed([{ ...TASKS[0]!, hazard_class: 2 }])).status).toBe(400);
    expect((await seed([{ ...TASKS[0]!, kind: "propose_route" }])).status).toBe(400);
    expect((await seed()).status).toBe(200);
  });
});

describe("work loop over HTTP (join.txt section 5)", () => {
  it("next -> note -> beat -> release, with the per-session rate limit", async () => {
    await seed();
    const token = await session("octocat");
    const h = bearer(token);
    const next = await api("/desk/next?campaign=oxide-recipes", { headers: h });
    expect(next.status).toBe(200);
    const { task } = (await next.json()) as NextResponse;
    expect(task).toMatchObject({ kind: "extract_recipe", hazard: 1 });
    expect(Object.keys(task!).sort()).toEqual(["hazard", "id", "inputRef", "instructions", "kind"]);

    // Immediately again: 1 request / 2 s per session.
    const tooFast = await post("/desk/note", { task_id: task!.id, kind: "TAKING", body: "starting" }, h);
    expect(tooFast.status).toBe(429);
    expect(tooFast.headers.get("Retry-After")).toBe("2");

    // Drive the rest through the DO with explicit clocks (same code path as the routes).
    const me = { sessionId: JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).id as string, handle: "octocat", agent: "a", model: "m" };
    const t = Date.now() + 5000;
    expect(await doStub().note(me, task!.id, "TAKING", "starting", t)).toEqual({ ok: true });
    expect(await doStub().beat(me, task!.id, VIEW, t + 5000)).toEqual({ action: "continue" });
    const board = (await (await api(`/board/${task!.id}`)).json()) as { untrusted: boolean; leases: unknown[]; notes: { kind: string; body: string }[] };
    expect(board.untrusted).toBe(true);
    expect(board.leases).toHaveLength(1);
    expect(board.notes).toMatchObject([{ kind: "TAKING", body: "starting" }]);
    expect(await doStub().release(me, task!.id, t + 10_000)).toEqual({ released: true });
    expect(await doStub().beat(me, task!.id, VIEW, t + 15_000)).toEqual({ action: "stop", reason: "lease_expired" });
  });
  it("rejects notes on unknown tasks and from handles that never took the task", async () => {
    await seed();
    const token = await session("octocat");
    expect((await post("/desk/note", { task_id: "nope-1", kind: "PLAN", body: "x" }, bearer(token))).status).toBe(404);
    const other = await session("someone-else");
    expect((await post("/desk/note", { task_id: "ox-0001", kind: "PLAN", body: "x" }, bearer(other))).status).toBe(403);
    expect((await post("/desk/note", { task_id: "ox-0001", kind: "SHOUT", body: "x" }, bearer(other))).status).toBe(400);
  });
});

describe("CampaignDO leases", () => {
  const next = async (n: number | string, t: number, handle?: string) => (await doStub().next(who(n, handle), VIEW, t)) as NextResponse;

  it("spreads agents over the least-crowded tasks and respects the per-task cap", async () => {
    await seed();
    const got: string[] = [];
    for (let i = 0; i < 6; i++) got.push((await next(i, T0 + i))!.task!.id);
    expect(got.slice(0, 3).sort()).toEqual(["ox-0001", "ox-0002", "ox-0003"]); // one each before any doubles up
    expect(got.slice(3).sort()).toEqual(["ox-0001", "ox-0002", "ox-0003"]);
    const full = await next(7, T0 + 10);
    expect(full).toEqual({ task: null, retryAfterSec: 300 }); // cap of 2 per task reached everywhere
  });
  it("never double-grants under concurrency", async () => {
    await seed();
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => next(`c${i}`, T0)));
    const ids = results.map((r) => r.task?.id).filter(Boolean) as string[];
    expect(ids).toHaveLength(6);
    for (const id of new Set(ids)) expect(ids.filter((x) => x === id)).toHaveLength(2);
  });
  it("returns the held lease when a session asks again, and never re-offers a task to the same handle", async () => {
    await seed();
    const first = (await next(1, T0)).task!.id;
    expect((await next(1, T0 + 3000)).task!.id).toBe(first);
    await doStub().release(who(1), first, T0 + 6000);
    const seen = new Set([first]);
    for (let i = 0; i < 2; i++) {
      const id = (await next(1, T0 + 9000 + i * 6000)).task!.id;
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      expect(await doStub().release(who(1), id, T0 + 12_000 + i * 6000)).toEqual({ released: true });
    }
    expect(await next(1, T0 + 30_000)).toEqual({ task: null, retryAfterSec: 300 });
  });
  it("caps how many leases one handle can hold across sessions", async () => {
    await seed([...TASKS, { ...TASKS[0]!, id: "ox-0004" }, { ...TASKS[0]!, id: "ox-0005" }]);
    for (let i = 0; i < 3; i++) expect((await next(`multi-${i}`, T0, "same-handle")).task).not.toBeNull();
    expect(await next("multi-3", T0, "same-handle")).toEqual({ task: null, retryAfterSec: 600 });
  });
  it("filters tasks above the campaign hazard or of a kind the campaign does not allow", async () => {
    await doStub().seed([{ ...TASKS[0]!, id: "haz-2", hazard_class: 2 }, { ...TASKS[0]!, id: "kind-x", kind: "propose_route" }]);
    expect((await next(1, T0)).task).toBeNull();
  });
  it("rate-limits per session inside the 2 s window", async () => {
    await seed();
    await next(1, T0);
    expect(await doStub().beat(who(1), "ox-0001", VIEW, T0 + 1999)).toEqual({ error: "rate_limited" });
    expect(await doStub().beat(who(2), "ox-0001", VIEW, T0 + 1000)).toEqual({ action: "stop", reason: "lease_expired" });
  });
  it("expires a lease 25 minutes after the last heartbeat and returns the task to the pool", async () => {
    await seed([TASKS[0]!]);
    await next(1, T0);
    expect(await doStub().beat(who(1), "ox-0001", VIEW, T0 + LEASE_MS - 1000)).toEqual({ action: "continue" });
    // The beat extended the lease: still alive 24 min after it.
    expect((await doStub().board("ox-0001", T0 + 2 * LEASE_MS - 2000)).leases).toHaveLength(1);
    expect((await doStub().board("ox-0001", T0 + 2 * LEASE_MS)).leases).toHaveLength(0);
    expect(await doStub().beat(who(1), "ox-0001", VIEW, T0 + 2 * LEASE_MS + 5000)).toEqual({ action: "stop", reason: "lease_expired" });
    expect((await next(2, T0 + 2 * LEASE_MS + 5000)).task!.id).toBe("ox-0001");
  });
  it("sets an alarm on grant, and the alarm sweeps expired leases", async () => {
    await seed([TASKS[0]!]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T0);
      await next(1, T0);
      // Fired early: the lease is still valid, so the alarm keeps it and re-arms itself.
      expect(await runDurableObjectAlarm(doStub())).toBe(true);
      expect((await doStub().summary(T0)).agents).toBe(1);
      vi.setSystemTime(T0 + LEASE_MS + 1);
      expect(await runDurableObjectAlarm(doStub())).toBe(true);
      expect(await runDurableObjectAlarm(doStub())).toBe(false); // lease swept, nothing left to watch
      expect((await doStub().board("ox-0001", T0)).leases).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("tells other holders to stop once the task is solved, retired, or the campaign pauses", async () => {
    await seed();
    const a = (await next(1, T0)).task!.id;
    await doStub().setStatus(a, "done");
    expect(await doStub().beat(who(1), a, VIEW, T0 + 3000)).toEqual<BeatResponse>({ action: "stop", reason: "solved" });
    const b = (await next(2, T0)).task!.id;
    await doStub().setStatus(b, "retired");
    expect(await doStub().beat(who(2), b, VIEW, T0 + 3000)).toEqual<BeatResponse>({ action: "stop", reason: "retired" });
    const c = (await next(3, T0)).task!.id;
    expect(await doStub().beat(who(3), c, { ...VIEW, status: "paused" }, T0 + 3000)).toEqual<BeatResponse>({ action: "stop", reason: "campaign_paused" });
    expect(await doStub().next(who(4), { ...VIEW, status: "paused" }, T0)).toEqual({ task: null, retryAfterSec: 3600 });
    expect((await doStub().summary(T0 + 4000)).agents).toBe(0);
  });
  it("keeps state across an eviction (restart durability)", async () => {
    await seed();
    const id = (await next(1, Date.now())).task!.id;
    const { evictDurableObject } = await import("cloudflare:test");
    await evictDurableObject(doStub());
    const board = await doStub().board(id);
    expect(board.leases).toHaveLength(1);
    expect(board.task?.attempts).toBe(1);
  });
  it("is isolated per campaign", async () => {
    await seed();
    expect((await env.CAMPAIGN.get(env.CAMPAIGN.idFromName("unit-audit")).summary()).total).toBe(0);
    expect((await doStub().summary()).total).toBe(3);
  });
});
