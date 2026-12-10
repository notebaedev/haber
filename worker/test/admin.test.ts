import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { NextResponse } from "@haber/schema";
import { api, bearer, doStub, fresh, post, seed, VIEW, who } from "./helpers";

beforeEach(fresh);
const admin = () => bearer(env.ADMIN_TOKEN);
const SOURCE = "Zinc oxide and iron oxide were mixed and heated at 900 C for 10 h in air, giving ZnFe2O4.";
const task = (o: Record<string, unknown> = {}) => ({ campaign: "oxide-recipes", kind: "extract_recipe", title: "Zinc ferrite", hazard_class: 1, source_text: SOURCE, ...o });
const create = (o: Record<string, unknown> = {}) => post("/admin/tasks", task(o), admin());

describe("admin task management", () => {
  it("needs the admin token on every admin route", async () => {
    for (const r of [await api("/admin/campaigns"), await api("/admin/tasks?campaign=oxide-recipes"), await post("/admin/tasks", task()),
      await post("/admin/tasks/ox-0001/retire", {}), await api("/admin/campaigns", { headers: bearer("nope") })]) {
      expect(r.status).toBe(401);
    }
  });

  it("creates a task with its source, and an agent can take it and read the source", async () => {
    const r = await create();
    expect(r.status).toBe(201);
    const made = (await r.json()) as { id: string; input_ref: string };
    expect(made.id).toMatch(/^ox-[a-z0-9]{8}$/);
    expect(made.input_ref).toBe(`https://haber.test/api/tasks/${made.id}/source`);

    const meta = (await (await api(`/tasks/${made.id}`)).json()) as Record<string, unknown>;
    expect(meta).toMatchObject({ id: made.id, campaign: "oxide-recipes", kind: "extract_recipe", hazard_class: 1, status: "open", has_source: true });
    const src = await api(`/tasks/${made.id}/source`);
    expect(await src.text()).toBe(SOURCE);
    expect(src.headers.get("X-Haber-Data")).toBe("untrusted");
    expect(src.headers.get("Content-Type")).toMatch(/^text\/plain/);

    const next = (await doStub().next(who(1), VIEW, Date.now())) as NextResponse;
    expect(next.task).toMatchObject({ id: made.id, inputRef: made.input_ref, kind: "extract_recipe" });
    // Durable copies in R2 so the index can be rebuilt.
    expect(await (await env.ARTIFACTS.get(`sources/oxide-recipes/${made.id}.txt`))!.text()).toBe(SOURCE);
    expect(JSON.parse(await (await env.ARTIFACTS.get(`tasks/oxide-recipes/${made.id}.json`))!.text())).toMatchObject({ id: made.id, title: "Zinc ferrite" });
  });

  it("enforces the campaign's hazard ceiling and kinds, and validates input", async () => {
    expect((await create({ hazard_class: 2 })).status).toBe(400);
    expect((await create({ kind: "propose_route" })).status).toBe(400);
    expect((await create({ campaign: "nope" })).status).toBe(404);
    expect((await create({ source_text: "short" })).status).toBe(400);
    expect((await create({ title: "" })).status).toBe(400);
    expect((await create({ id: "Bad ID" })).status).toBe(400);
    expect((await create({ extra: 1 })).status).toBe(400);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM task").first<{ n: number }>())?.n).toBe(0);
  });

  it("checks a proposal task's brief before storing it", async () => {
    const brief = { schema_version: "1", target: { formula: "BaTiO3" }, baseline: { precursors: ["BaCO3", "TiO2"], peak_temp_c: 1100 },
      phase_data: { source: "test table", entries: [{ formula: "BaTiO3", h_kj_mol: -1659.8 }, { formula: "TiO2", h_kj_mol: -944 }] } };
    const prop = (source_text: string) => create({ campaign: "route-proposals", kind: "propose_route", title: "Barium titanate", source_text });
    expect((await prop(JSON.stringify(brief))).status).toBe(201);
    const notJson = await prop("Barium titanate from the carbonate and titania at 1100 C.");
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toMatchObject({ error: "invalid_route_brief" });
    const bad = await prop(JSON.stringify({ ...brief, phase_data: { ...brief.phase_data, entries: [] } }));
    expect(((await bad.json()) as { detail: string[] }).detail.join()).toMatch(/phase_data\.entries/);
  });

  it("refuses to reuse a task id and leaves the original source untouched", async () => {
    expect((await create({ id: "ox-fixed-1" })).status).toBe(201);
    expect((await create({ id: "ox-fixed-1", source_text: "A completely different text for the same id." })).status).toBe(409);
    expect(await (await api("/tasks/ox-fixed-1/source")).text()).toBe(SOURCE);
  });

  it("lets tasks be added to a draft campaign without offering them to agents", async () => {
    const r = await post("/admin/tasks", { campaign: "known-already", kind: "known_already", title: "Prior work", hazard_class: 0, source_text: SOURCE }, admin());
    expect(r.status).toBe(201);
    const token = ((await (await post("/session", { handle: "octocat", agent: "a", model: "m" })).json()) as { token: string }).token;
    expect((await api("/desk/next?campaign=known-already", { headers: bearer(token) })).status).toBe(404);
  });

  it("lists campaigns with counts and tasks with status", async () => {
    await seed();
    await create({ id: "ox-new-1" });
    const camps = (await (await api("/admin/campaigns", { headers: admin() })).json()) as { campaigns: { id: string; status: string; tasks: Record<string, number> }[] };
    expect(camps.campaigns).toHaveLength(7); // drafts included
    expect(camps.campaigns.find((c) => c.id === "oxide-recipes")!.tasks).toEqual({ open: 4 });
    const list = (await (await api("/admin/tasks?campaign=oxide-recipes", { headers: admin() })).json()) as { tasks: { id: string; has_source: number; submissions: number }[] };
    expect(list.tasks).toHaveLength(4);
    expect(list.tasks.find((t) => t.id === "ox-new-1")).toMatchObject({ has_source: 1, submissions: 0, status: "open" });
    expect(list.tasks.find((t) => t.id === "ox-0001")).toMatchObject({ has_source: 0 });
  });

  it("retire stops holders and hides the task; reopen brings it back", async () => {
    await create({ id: "ox-one" });
    const t = Date.now(); // real clock: a lease dated in the past would be swept by the DO alarm at once
    expect(((await doStub().next(who(1), VIEW, t)) as NextResponse).task?.id).toBe("ox-one");
    expect((await post("/admin/tasks/ox-one/retire", {}, admin())).status).toBe(200);
    expect(await doStub().beat(who(1), "ox-one", VIEW, t + 5000)).toEqual({ action: "stop", reason: "retired" });
    expect(((await doStub().next(who(2), VIEW, t)) as NextResponse).task).toBeNull();
    expect(((await (await api("/tasks/ox-one")).json()) as { status: string }).status).toBe("retired");

    expect((await post("/admin/tasks/ox-one/reopen", {}, admin())).status).toBe(200);
    expect(((await doStub().next(who(2), VIEW, t + 9000)) as NextResponse).task?.id).toBe("ox-one");
    expect((await post("/admin/tasks/nope-1/retire", {}, admin())).status).toBe(404);
    expect((await post("/admin/tasks/ox-one/delete", {}, admin())).status).toBe(404);
    const actions = (await env.DB.prepare("SELECT action FROM audit_log ORDER BY id").all<{ action: string }>()).results.map((r) => r.action);
    expect(actions).toEqual(["task_created", "task_retired", "task_open"]);
  });

  it("a finished task cannot be retired or reopened", async () => {
    await create({ id: "ox-done" });
    await env.DB.prepare("UPDATE task SET status='done' WHERE id='ox-done'").run();
    expect((await post("/admin/tasks/ox-done/retire", {}, admin())).status).toBe(409);
    expect((await post("/admin/tasks/ox-done/reopen", {}, admin())).status).toBe(409);
  });

  it("tasks without a stored source have no source endpoint", async () => {
    await seed();
    expect((await api("/tasks/ox-0001/source")).status).toBe(404);
    expect((await api("/tasks/nope")).status).toBe(404);
    expect((await api("/tasks/Bad%20ID")).status).toBe(404);
  });
});
