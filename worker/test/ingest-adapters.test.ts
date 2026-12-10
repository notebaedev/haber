import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IngestionTask, NormalizedRecord } from "@haber/schema";
import { discover } from "../src/ingest/release";
import { licenceView } from "../src/ingest/licensing";
import { createRun, loadRun, runPipeline, type RunState } from "../src/ingest/pipeline";
import { loadExport, publishExport } from "../src/ingest/publish";
import { getSource, registerSource } from "../src/ingest/registry";
import type { Ctx } from "../src/ingest/util";
import { api, bearer, fresh, post } from "./helpers";

beforeEach(fresh);
afterEach(() => vi.unstubAllGlobals());
const admin = () => bearer(env.ADMIN_TOKEN);
const hexOf = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const digest = async (alg: string, s: string) => hexOf(await crypto.subtle.digest(alg, new TextEncoder().encode(s)));
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "Content-Type": "application/json" } });
type Routes = Record<string, () => Response | Promise<Response>>;
const fetcher = (routes: Routes) => (async (input: RequestInfo | URL) => {
  const h = routes[String(input).split("?")[0]!];
  if (!h) throw new Error(`unexpected request to ${String(input)}`);
  return h();
}) as typeof fetch;
const net = (routes: Routes): Ctx => ({ env, now: () => Date.now(), fetcher: fetcher(routes) });

async function figshare(record: string, version: number, doi: string, body: string, name = "data.json"): Promise<Routes> {
  const dl = `https://ndownloader.figshare.com/files/${record}`;
  return {
    [`https://api.figshare.com/v2/articles/${record}/versions/${version}`]: async () => json({ version, doi, license: { value: 1, name: "CC BY 4.0", url: "https://creativecommons.org/licenses/by/4.0/" },
      files: [{ id: 1, name, size: new TextEncoder().encode(body).byteLength, download_url: dl, supplied_md5: await digest("MD5", body) }] }),
    [dl]: () => new Response(body),
  };
}
async function approveAll(id: string, licence: string, scope = "dataset", artifact?: string) {
  const ev = await post(`/admin/ingest/sources/${id}/evidence`, { licence, quotation: "Licensed under the stated Creative Commons licence.", evidence_url: "https://example.org/licence", scope, recorded_by: "Reviewer One", ...(artifact ? { artifact } : {}) }, admin());
  const r = await post(`/admin/ingest/sources/${id}/approve`, { evidence_id: ((await ev.json()) as { id: string }).id, reviewer: "Reviewer One", confirm: true, ...(artifact ? { artifact } : {}) }, admin());
  expect(r.status).toBe(201);
}
async function go(ctx: Ctx, id: string, privateReview = false): Promise<string> {
  const cfg = getSource(id)!;
  await discover(ctx, cfg);
  if (!privateReview && cfg.identity.repository !== "manifest") await approveAll(id, cfg.licensing.declared_spdx ?? "CC-BY-4.0");
  const runId = await createRun(ctx, cfg, { privateReview, startedBy: "tester" });
  await runPipeline(ctx, runId);
  return runId;
}
const records = async (runId: string) => (await env.DB.prepare(
  "SELECT n.doc, n.private, n.split, s.status, s.reasons FROM normalized_record n JOIN screening_decision s ON s.record_id=n.id WHERE n.run_id=? ORDER BY json_extract(n.doc,'$.source_pointer')").bind(runId)
  .all<{ doc: string; private: string | null; split: string | null; status: string; reasons: string }>()).results.map((r) => ({ rec: JSON.parse(r.doc) as NormalizedRecord, status: r.status, reasons: JSON.parse(r.reasons) as string[], private: r.private, split: r.split }));
const candidates = async (runId: string) => (await env.DB.prepare("SELECT doc, answer FROM task_candidate WHERE run_id=? ORDER BY id").bind(runId).all<{ doc: string; answer: string | null }>()).results
  .map((r) => ({ ...(JSON.parse(r.doc) as IngestionTask), answer: r.answer }));
const state = async (runId: string) => JSON.parse((await loadRun(env.DB, runId))!.state) as RunState;
const file = async (runId: string, name: string) => (await env.ARTIFACTS.get(`ingest/exports/${runId}/${name}`))!.text();

const m = (formula: string) => ({ material_string: formula, material_formula: formula });
const heat = { type: "HeatingOperation", token: "heated", conditions: { heating_temperature: [{ min_value: 80, max_value: 80, values: [80], units: "°C" }] } };
const sol = (doi: string, type: string | null, more: Record<string, unknown> = {}) => ({
  doi, paragraph_string: "The precipitate was washed and dried.", ...(type === null ? {} : { type }), target: m("ZnO"), precursors: [{ ...m("Zn(NO3)2"), amount: "0.5", concentration: { value: "0.5", unit: "M" } }, m("NaOH")],
  operations: [{ type: "MixingOperation", token: "stirred", conditions: { mixing_media: "water" } }, heat], solvents: [{ material_string: "water" }], ...more,
});

describe("solution source", () => {
  it("keeps explicit precipitation records, drops hydrothermal ones, and reviews anything unlabelled or mislabelled", async () => {
    const data = JSON.stringify([
      sol("10.2000/a", "precipitation"),
      sol("10.2000/b", "hydrothermal"),
      sol("10.2000/c", null),
      sol("10.2000/d", "precipitation", { paragraph_string: "The mixture was transferred to an autoclave and kept at 180 C for 12 h." }),
      sol("10.2000/e", "microwave-assisted"),
    ]);
    const runId = await go(net(await figshare("16583387", 4, "10.6084/m9.figshare.16583387.v4", data)), "ceder-solution-2022-v4");
    const rs = await records(runId);
    expect(rs.map((r) => [r.rec.paper_doi, r.status, r.reasons])).toEqual([
      ["10.2000/a", "eligible", []],
      ["10.2000/c", "needs_review", ["route_unknown"]],
      ["10.2000/d", "excluded", expect.arrayContaining(["hydrothermal_or_solvothermal"])],
      ["10.2000/e", "needs_review", ["route_unknown"]],
    ]);
    expect((await state(runId)).chunks["0:0"]!.skipped).toEqual({ "route_not_selected:hydrothermal": 1 });
    const a = rs[0]!.rec;
    expect(a.precursors[0]!.amount).toMatchObject({ raw_value: "0.5", normalization_status: "unresolved" }); // "0.5" of what? kept, not guessed
    expect(a.quantities.find((q) => q.label === "solvent:water")).toMatchObject({ normalization_status: "absent" });
    expect(a.operations[0]!.media).toEqual(["water"]);
    expect(a.outcomes.status).toBe("not_reported"); // no phase outcome is invented
    const used = new Set((await candidates(runId)).flatMap((c) => c.record_ids));
    expect([...used]).toEqual([a.id]);
  });
});

describe("impurity source", () => {
  const rec = (doi: string, more: Record<string, unknown>) => ({ doi, target: m("BaTiO3"), precursors: [m("BaCO3"), m("TiO2")], operations: [{ type: "HeatingOperation", token: "fired", conditions: { heating_temperature: [{ values: [1000], units: "°C" }] } }], ...more });
  const DATA = JSON.stringify([
    rec("10.3000/a", { impurity_phases: ["Ba2TiO4", { name: null }] }),
    rec("10.3000/b", { phase_pure: true }),
    rec("10.3000/c", {}),
    rec("10.3000/d", { impurity_phases: "some", paper_conditions: { temperature: [{ values: [1200], units: "°C" }] } }),
    rec("10.3000/e", { impurity_phases: [] }),
  ]);

  it("is blocked in the registry: only a private-review run may read it and nothing from it is publishable", async () => {
    const ctx = net(await figshare("30423274", 1, "10.6084/m9.figshare.30423274.v1", DATA));
    await discover(ctx, getSource("ceder-impurities-2025")!);
    expect(await licenceView(env.DB, getSource("ceder-impurities-2025")!)).toMatchObject({ state: "restricted", publishAllowed: false, fetchAllowed: false });
    const started = await post("/admin/ingest/sources/ceder-impurities-2025/runs", { started_by: "Admin One" }, admin());
    expect(started.status).toBe(409);
    expect(await started.json()).toMatchObject({ error: "licence_gate", state: "restricted" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM ingestion_run").first<{ n: number }>())?.n).toBe(0);
  });

  it("separates reported impurities, explicit purity, silence and ambiguity, and relates differing outcomes without calling them contradictions", async () => {
    registerSource({ ...getSource("ceder-impurities-2025")!, id: "imp-approved", licensing: { status: "pending_review", declared_spdx: "CC-BY-4.0", scope: "dataset" } });
    const runId = await go(net(await figshare("30423274", 1, "10.6084/m9.figshare.30423274.v1", DATA)), "imp-approved");
    const rs = await records(runId);
    expect(rs.map((r) => r.rec.outcomes.status)).toEqual(["reported_impurity", "explicit_purity_report", "not_reported", "ambiguous", "not_reported"]);
    expect(rs[0]!.rec.outcomes.impurities).toEqual(["Ba2TiO4", "unspecified"]);
    expect(rs[0]!.rec.kind).toBe("phase_outcome");
    expect(rs[3]!.rec.conditions[0]).toMatchObject({ label: "paper_level", normalized_value: 1200 });
    expect(rs[3]!.rec.operations[0]!.conditions[0]!.normalized_value).toBe(1000);

    const rels = (await env.DB.prepare("SELECT kind, COUNT(*) AS n FROM record_relationship WHERE run_id=? GROUP BY kind ORDER BY kind").bind(runId).all()).results;
    // All five share target and precursors; only the two that state an outcome form a "different outcome" lead.
    // The two silent records are identical apart from the paper: flagged as a possible duplicate, and both are kept.
    expect(rels).toEqual([{ kind: "different_reported_outcome", n: 2 }, { kind: "possible_duplicate", n: 2 }, { kind: "same_precursor_set", n: 5 }, { kind: "same_reported_procedure", n: 5 }, { kind: "same_target", n: 5 }]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM duplicate_group WHERE run_id=?").bind(runId).first<{ n: number }>())?.n).toBe(0);
    const rc = (await candidates(runId)).filter((c) => c.kind === "reconcile");
    expect(rc.length).toBe(1);
    expect(rc[0]).toMatchObject({ campaign: "conflict-reconcile", hazard_class: 1, record_ids: [rs[0]!.rec.id, rs[1]!.rec.id].sort() });
    expect(rc[0]!.source_text).toMatch(/apparent difference to investigate/);
    expect(rc[0]!.source_text).not.toMatch(/contradict/i);
  });
});

describe("concrete source", () => {
  it("reads a multi-row header, keeps units and missing values, and separates reported from calculated columns", async () => {
    const csv = [
      ";;mean;385;180;0.47;650", ";;;;;;", ";;;;;;", ";;;;;;", ";;;;;;", ";;;;;;",
      "Identification Features;;Powders;;Paste Properties;;Fresh Properties",
      "Ref.;Mixture Code;Cement, kg/m3;Water, kg/m3;w/c;Fly Ash, kg/m3;Slump flow, mm",
      ";;;;;;", ";;;;;;",
      "Smith 2019 doi:10.4000/x;M1;400;180;0.45;-;680",
      "Smith 2019 doi:10.4000/x;M2;350;175;0.5;50;n/a",
      ";;;;;;",
      "Lee 2021;;300;170;0.57;;700",
    ].join("\n");
    const ctx = net({
      "https://zenodo.org/api/records/10569517": async () => json({ id: 10569517, doi: "10.5281/zenodo.10569517", metadata: { version: "1", license: { id: "cc-by-4.0" } },
        files: [{ id: "a", key: "SCC Dataset.csv", size: csv.length, checksum: `md5:${await digest("MD5", csv)}`, links: { self: "https://zenodo.org/api/records/10569517/files/SCC.csv/content" } },
          { id: "b", key: "SCC Dataset.xlsx", size: 10, checksum: "md5:0", links: { self: "https://zenodo.org/x" } }] }),
      "https://zenodo.org/api/records/10569517/files/SCC.csv/content": () => new Response(csv),
    });
    registerSource({ ...getSource("concrete-scc-2024-v1")!, adapter_options: { ...getSource("concrete-scc-2024-v1")!.adapter_options, header_rows: [7, 8] } });
    const runId = await go(ctx, "concrete-scc-2024-v1");
    expect(await licenceView(env.DB, getSource("concrete-scc-2024-v1")!)).toMatchObject({ state: "approved", spdx: "CC-BY-4.0" });
    const rs = await records(runId);
    expect(rs.length).toBe(2);
    expect((await state(runId)).chunks["0:0"]).toMatchObject({ seen: 3, kept: 2, skipped: { no_mixture_id: 1 } });
    const [m1, m2] = rs.map((r) => r.rec);
    expect(m1).toMatchObject({ kind: "mixture", equations: [], targets: [], synthesis_type: { route: "concrete-mixture" }, extra: { mixture_id: "M1" }, source_pointer: "/row/11" });
    expect(m1!.precursors.map((p) => [p.raw, p.amount!.normalized_value, p.amount!.normalized_unit])).toEqual([["Powders / Cement, kg/m3", 400, "kg/m3"], ["Powders / Water, kg/m3", 180, "kg/m3"]]);
    // "-" is this file's missing-value marker: absent, not zero, and not an ingredient.
    expect(m1!.quantities.find((q) => q.label?.includes("Fly Ash"))).toMatchObject({ raw_value: null, normalization_status: "absent" });
    expect(m1!.quantities.find((q) => q.label?.endsWith("w/c"))).toMatchObject({ origin: "calculated", role: "property", raw_value: "0.45" });
    expect(m1!.quantities.find((q) => q.label?.includes("Slump"))).toMatchObject({ origin: "reported", raw_value: "680", raw_unit: "mm", normalization_status: "unresolved" });
    expect(m2!.quantities.find((q) => q.label?.includes("Slump"))!.normalization_status).toBe("absent");
    expect(rs.every((r) => r.status === "eligible")).toBe(true);
    expect((await candidates(runId)).map((c) => [c.kind, c.reasons])).toEqual([["audit", ["ambiguous_unit"]], ["audit", ["ambiguous_unit"]]]);
  });
});

describe("benchmark source", () => {
  it("preserves splits, holds evaluation answers out of every public file, and reports membership changes", async () => {
    const train = JSON.stringify([{ id: "tr-1", target: "BaTiO3", precursors: ["BaCO3", "TiO2"] }, { id: "tr-2", target: "UO2", precursors: ["U3O8"] }]);
    const test = [{ id: "te-1", target: "SrTiO3", precursors: ["SrCO3", "TiO2"] }, { id: "te-2", target: "NaCoO2", precursors: ["Na", "Co3O4"] }].map((x) => JSON.stringify(x)).join("\n");
    const base = "https://datadryad.org";
    const f = async (path: string, body: string, n: number) => ({ path, size: body.length, digest: await digest("SHA-256", body), digestType: "sha-256", _links: { "stash:download": { href: `/api/v2/files/${n}/download` } } });
    const ctx = net({
      [`${base}/api/v2/datasets/doi%3A10.6078%2FD1XD96`]: () => json({ identifier: "doi:10.6078/D1XD96", versionNumber: 5, license: "https://spdx.org/licenses/CC0-1.0.html", _links: { "stash:version": { href: "/api/v2/versions/234407" } } }),
      [`${base}/api/v2/versions/234407/files`]: async () => json({ _embedded: { "stash:files": [await f("train_set.json", train, 1), await f("test_set.jsonl", test, 2), { path: "SynthesisSimilarity.zip", size: 3151204738, digest: "x", digestType: "sha-256", _links: {} }, await f("model.pkl", "x", 4)] } }),
      [`${base}/api/v2/files/1/download`]: () => new Response(train),
      [`${base}/api/v2/files/2/download`]: () => new Response(test),
    });
    registerSource({ ...getSource("precursor-selector-2023")!, id: "bench" });
    const d = await discover(ctx, getSource("bench")!);
    expect(d.artifacts.map((a) => [a.name, a.selected, a.skip_reason])).toEqual([["model.pkl", false, "not_selected"], ["SynthesisSimilarity.zip", false, "exceeds_download_limit"], ["test_set.jsonl", true, undefined], ["train_set.json", true, undefined]]);
    const runId = await go(ctx, "bench");
    const rs = await records(runId);
    expect(rs.map((r) => [r.rec.benchmark!.original_id, r.split, r.status])).toEqual(expect.arrayContaining([
      ["tr-1", "train", "eligible"], ["tr-2", "train", "excluded"], ["te-1", "test", "eligible"], ["te-2", "test", "excluded"]])); // te-2: the held-out answer uses sodium metal
    const te1 = rs.find((r) => r.rec.benchmark!.original_id === "te-1")!;
    expect(te1.rec.precursors).toEqual([]);
    expect(te1.rec.quality_flags).toContain("answer_held_out");
    expect(JSON.parse(te1.private!)).toMatchObject({ answer: { precursors: ["SrCO3", "TiO2"] } });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM record_relationship WHERE run_id=?").bind(runId).first<{ n: number }>())?.n).toBe(0);

    const manifest = JSON.parse(await file(runId, "manifest.json"));
    expect(manifest.benchmark_splits).toEqual({ train: { original: 2, retained: 1 }, test: { original: 2, retained: 1 } });
    expect(manifest.counts.benchmark_membership_changed).toBe(1);
    for (const name of ["records.jsonl", "task-candidates.jsonl", "quality-report.json", "manifest.json", "attributions.json"]) {
      expect(await file(runId, name), name).not.toContain("SrCO3");
    }
    expect(await file(runId, "records.jsonl")).toContain("BaCO3"); // training examples stay complete

    // The in-scope test example becomes a candidate. Its answer exists only in the catalog column that no route or file reads.
    const cs = await candidates(runId);
    expect(cs.length).toBe(1);
    expect(cs[0]).toMatchObject({ kind: "retrodict", campaign: "precursor-retrodict", hazard_class: 0, evaluation: { answers: "held_out" } });
    expect(JSON.parse(cs[0]!.answer!)).toEqual({ precursors: ["SrCO3", "TiO2"] });
    expect(cs[0]!.evaluation!.note).toMatch(/may be in a model's training data/);
    for (const path of [`/admin/ingest/runs/${runId}/candidates`, `/admin/ingest/candidates/${cs[0]!.id}`, `/admin/ingest/runs/${runId}/records?status=eligible`]) {
      expect(await (await api(path, { headers: admin() })).text(), path).not.toContain("SrCO3");
    }
    const row = (await loadExport(env.DB, (await state(runId)).export_id!))!;
    expect(await publishExport(env, "https://haber.test", row, { confirm: true, limit: 10, actor: "t" }, Date.now())).toMatchObject({ blockers: [], published: 1 });
    expect(await (await api(`/tasks/${cs[0]!.id}/source`)).text()).not.toContain("SrCO3");
    expect(await (await api(`/imports/${row.id}/task-candidates.jsonl`)).text()).not.toContain("SrCO3");
  });
});

describe("papers source", () => {
  const JATS = `<?xml version="1.0"?><article><front><article-meta><title-group><article-title>Synthesis of zinc ferrite</article-title></title-group></article-meta></front>
    <body><sec><title>Experimental</title><p>ZnO and Fe<sub>2</sub>O<sub>3</sub> were mixed &amp; ground.</p><p>The powder was heated at 900 °C for 10 h in air.</p>
    <table-wrap><caption><p>Phase fractions</p></caption><table><tr><th>Sample</th><th>ZnFe2O4</th></tr><tr><td>A</td><td>98%</td></tr></table></table-wrap>
    <fig><caption><p>XRD pattern of sample A.</p></caption></fig></sec><sec><title>Results</title><p>A single spinel phase was observed.</p></sec></body>
    <back><ref-list><ref><article-title>Some cited work</article-title></ref></ref-list></back></article>`;
  const cfg = () => registerSource({ ...getSource("ijces-papers")!, id: "papers-test", access: { ...getSource("ijces-papers")!.access, allowed_hosts: ["journal.example.org"],
    articles: [{ doi: "10.5000/ok", url: "https://journal.example.org/ok.xml", declared_spdx: "CC-BY-4.0" }, { doi: "10.5000/unlicensed", url: "https://journal.example.org/no.xml", declared_spdx: null }] } });

  it("ingests only articles with their own approved licence and bundles their text with stable locators", async () => {
    cfg();
    const fetched: string[] = [];
    const ctx = net({ "https://journal.example.org/ok.xml": () => { fetched.push("ok"); return new Response(JATS); }, "https://journal.example.org/no.xml": () => { fetched.push("no"); return new Response(JATS); } });
    await discover(ctx, getSource("papers-test")!);
    // A dataset-scope approval of the source as a whole does not open any article.
    const whole = await post("/admin/ingest/sources/papers-test/evidence", { licence: "CC-BY-4.0", quotation: "Dataset licence statement.", evidence_url: "https://example.org/l", scope: "dataset", recorded_by: "Reviewer One" }, admin());
    expect(await (await post("/admin/ingest/sources/papers-test/approve", { evidence_id: ((await whole.json()) as { id: string }).id, reviewer: "Reviewer One", confirm: true }, admin())).json()).toMatchObject({ error: "scope_mismatch" });
    await approveAll("papers-test", "CC-BY-4.0", "article", "10.5000/ok");
    const runId = await createRun(ctx, getSource("papers-test")!, { privateReview: false, startedBy: "tester" });
    await runPipeline(ctx, runId);
    expect(fetched).toEqual(["ok"]); // the unapproved article was never requested
    const rs = await records(runId);
    expect(rs.length).toBe(1);
    const x = rs[0]!.rec.extra as { title: string; sections: { locator: string; title: string; paragraphs: { locator: string; text: string }[] }[]; tables: { locator: string; caption: string; text: string }[]; figures: { locator: string; caption: string }[] };
    expect(x.title).toBe("Synthesis of zinc ferrite");
    expect(x.sections.map((s) => [s.locator, s.title, s.paragraphs.length])).toEqual([["sec[1]", "Experimental", 2], ["sec[2]", "Results", 1]]);
    expect(x.sections[0]!.paragraphs[0]).toEqual({ locator: "sec[1]/p[1]", text: "ZnO and Fe2O3 were mixed & ground." });
    expect(x.tables[0]).toMatchObject({ locator: "table[1]", caption: "Phase fractions" });
    expect(x.tables[0]!.text).toContain("A | 98%");
    expect(x.figures).toEqual([{ locator: "fig[1]", caption: "XRD pattern of sample A." }]);
    const [task] = await candidates(runId);
    expect(task).toMatchObject({ kind: "extract_recipe", input_mode: "bundled", campaign: "oxide-recipes", hazard_class: 1 });
    expect(task!.source_text).toContain("[sec[1]/p[2]] The powder was heated at 900 °C for 10 h in air.");
    const manifest = JSON.parse(await file(runId, "manifest.json"));
    expect(manifest.licence).toMatchObject([{ artifact: "10.5000/ok", state: "approved", scope: "article" }]);
    expect(manifest.publication.eligible).toBe(true);
  });
});

describe("running from the admin console", () => {
  it("needs the admin token everywhere and lists every registered source with its licence state", async () => {
    for (const r of [await api("/admin/ingest/sources"), await post("/admin/ingest/sources/concrete-scc-2024-v1/discover", {}), await post("/admin/ingest/sources/concrete-scc-2024-v1/runs", { started_by: "x y" }),
      await api("/admin/ingest/runs/run-x"), await api("/admin/ingest/exports/x-1/files/records.jsonl"), await api("/admin/ingest/sources", { headers: bearer("nope") })]) expect(r.status).toBe(401);
    const { sources } = (await (await api("/admin/ingest/sources", { headers: admin() })).json()) as { sources: { id: string; licence: { state: string; publish_allowed: boolean } }[] };
    expect(sources.map((s) => s.id)).toEqual(expect.arrayContaining(["ceder-solid-state-2019-v3", "ceder-solution-2022-v4", "ceder-impurities-2025", "concrete-scc-2024-v1", "precursor-selector-2023", "ceder-solid-state-2020", "ceder-sol-gel-2020", "ijces-papers"]));
    expect(sources.every((s) => !s.licence.publish_allowed)).toBe(true);
    expect((await api("/admin/ingest/sources/nope", { headers: admin() })).status).toBe(404);
    // One run per source at a time.
    await env.DB.prepare("INSERT INTO ingestion_run (id, source_id, status, stage, versions, started_at) VALUES ('run-busy', 'ceder-impurities-2025', 'running', 'fetch', '{}', ?)").bind(Date.now()).run();
    expect(await (await post("/admin/ingest/sources/ceder-impurities-2025/runs", { started_by: "Admin One", private_review: true }, admin())).json()).toMatchObject({ error: "run_in_progress", run: "run-busy" });
  });

  it("runs a source through the Workflow when started from the API", async () => {
    const csv = "Ref.;Mixture Code;Cement, kg/m3\nA 2020;M1;400\n";
    const routes: Routes = {
      "https://zenodo.org/api/records/10569517": async () => json({ id: 10569517, doi: "10.5281/zenodo.10569517", metadata: { version: "1", license: { id: "cc-by-4.0" } },
        files: [{ id: "a", key: "scc.csv", size: csv.length, checksum: `md5:${await digest("MD5", csv)}`, links: { self: "https://zenodo.org/api/records/10569517/files/scc.csv/content" } }] }),
      "https://zenodo.org/api/records/10569517/files/scc.csv/content": () => new Response(csv),
    };
    vi.stubGlobal("fetch", fetcher(routes));
    registerSource({ ...getSource("concrete-scc-2024-v1")!, adapter_options: { delimiter: ";", header_rows: [1], data_start_row: 2, id_column: "Mixture Code", reference_column: "Ref." } });
    const S = "/admin/ingest/sources/concrete-scc-2024-v1";
    expect((await post(`${S}/runs`, { started_by: "Admin One" }, admin())).status).toBe(409); // not approved yet
    const d = await post(`${S}/discover`, {}, admin());
    expect(await d.json()).toMatchObject({ licence: { state: "pending_review", spdx: "CC-BY-4.0" }, listing: { artifacts: [{ name: "scc.csv", selected: true }] } });
    await approveAll("concrete-scc-2024-v1", "CC-BY-4.0");
    const started = await post(`${S}/runs`, { started_by: "Admin One" }, admin());
    expect(started.status).toBe(202);
    const { run } = (await started.json()) as { run: string };
    let status: { status: string; error: string | null; export: string | null; counts: Record<string, number>; screening: Record<string, number> } | undefined;
    for (let i = 0; i < 100; i++) {
      status = await (await api(`/admin/ingest/runs/${run}`, { headers: admin() })).json();
      if (status!.status === "succeeded" || status!.status === "failed") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(status).toMatchObject({ status: "succeeded", error: null, counts: { normalized: 1 }, screening: { eligible: 1 } });
    const ex = (await (await api(`/admin/ingest/exports/${status!.export}`, { headers: admin() })).json()) as { blockers: string[]; intact: boolean; manifest: { publication: { eligible: boolean } } };
    expect(ex).toMatchObject({ blockers: [], intact: true, manifest: { publication: { eligible: true } } });
    const md = await api(`/admin/ingest/exports/${status!.export}/files/quality-report.md`, { headers: admin() });
    expect(await md.text()).toMatch(/# Ingestion report: concrete-scc-2024-v1/);
    const detail = (await (await api(S, { headers: admin() })).json()) as { runs: unknown[]; exports: unknown[]; approvals: unknown[]; evidence: unknown[] };
    expect([detail.runs.length, detail.exports.length, detail.approvals.length, detail.evidence.length]).toEqual([1, 1, 1, 2]);
  });
});
