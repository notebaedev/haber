import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import {
  validateCampaign, validateCampaignSet, taskAllowedInCampaign, TaskManifest, labelFor, claimState, evidenceFromChecks,
  HAZARD_POLICY, type ClaimEvidence,
} from "../src";

const root = join(__dirname, "../../..");
const base = {
  id: "t", title: "T", group: "A", hazard_class: 1, status: "open", modes: ["extract"],
  task_kinds: ["extract_recipe"], verification_tiers: ["S", 0, 1, 2], dossier: { access: "none" },
};
const errs = (r: ReturnType<typeof validateCampaign>) => (r.ok ? [] : r.errors).join("; ");

describe("campaign validation", () => {
  it("accepts every campaign in the repo", () => {
    const files = readdirSync(join(root, "campaigns")).filter((f) => f.endsWith(".yaml"));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) {
      const r = validateCampaign(YAML.parse(readFileSync(join(root, "campaigns", f), "utf8")));
      expect(errs(r), f).toBe("");
    }
    const all = files.map((f) => validateCampaign(YAML.parse(readFileSync(join(root, "campaigns", f), "utf8")))).flatMap((r) => (r.ok ? [r.campaign] : []));
    expect(validateCampaignSet(all)).toEqual([]);
  });
  it("holds a campaign back until its prerequisites are out of draft", () => {
    const cfg = (o: object) => { const r = validateCampaign({ ...base, ...o }); if (!r.ok) throw new Error(errs(r)); return r.campaign; };
    const dep = cfg({ id: "dep", status: "draft" });
    const top = cfg({ id: "top", status: "open", requires: ["dep"] });
    expect(validateCampaignSet([dep, top]).join()).toMatch(/cannot be open while required campaign "dep" is a draft/);
    expect(validateCampaignSet([{ ...dep, status: "open" }, top])).toEqual([]);
    expect(validateCampaignSet([dep, { ...top, status: "draft" }])).toEqual([]);
    expect(validateCampaignSet([top]).join()).toMatch(/unknown campaign "dep"/);
    expect(validateCampaignSet([{ ...top, requires: ["top"] }]).join()).toMatch(/cannot require itself/);
  });
  it("accepts the base config", () => expect(validateCampaign(base).ok).toBe(true));
  it.each([["X"], ["HX"], [4], [-1], [null], [undefined], ["1"]])("rejects hazard_class %j", (h) => {
    const r = validateCampaign({ ...base, hazard_class: h });
    expect(r.ok).toBe(false);
    expect(errs(r)).toMatch(/HX is never valid/);
  });
  it("requires H3 to be gated and score-only", () => {
    const h3 = { ...base, hazard_class: 3, modes: ["score"], task_kinds: ["retrodict"] };
    expect(errs(validateCampaign({ ...h3, dossier: { access: "public" } }))).toMatch(/gated/);
    expect(validateCampaign({ ...h3, dossier: { access: "gated" } }).ok).toBe(true);
    expect(errs(validateCampaign({ ...h3, modes: ["score", "extract"], dossier: { access: "gated" } }))).toMatch(/not allowed at H3/);
  });
  it("limits open-proposal mode to hazard <= 1", () => {
    const p = { ...base, modes: ["propose"], task_kinds: ["propose_route"] };
    expect(validateCampaign(p).ok).toBe(true);
    expect(errs(validateCampaign({ ...p, hazard_class: 2, dossier: { access: "public_with_requirements" } }))).toMatch(/hazard_class <= 1/);
  });
  it("rejects task kinds outside the declared modes, unknown keys, and a missing safety tier", () => {
    expect(errs(validateCampaign({ ...base, task_kinds: ["propose_route"] }))).toMatch(/not covered/);
    expect(validateCampaign({ ...base, extra: 1 }).ok).toBe(false);
    expect(errs(validateCampaign({ ...base, verification_tiers: [0, 1] }))).toMatch(/safety screen/);
  });
  it("H2 dossiers cannot be plain public", () => {
    expect(errs(validateCampaign({ ...base, hazard_class: 2, dossier: { access: "public" } }))).toMatch(/H2/);
  });
  it("policy table matches README s5", () => {
    expect(HAZARD_POLICY[3].dossierAccess).toBe("gated");
    expect(HAZARD_POLICY[2].dossierAccess).toBe("public_with_requirements");
    expect(HAZARD_POLICY[3].humanReview).toBe("mandatory");
  });
});

describe("task manifests", () => {
  it("every task fits its campaign's hazard ceiling and kinds", () => {
    for (const f of readdirSync(join(root, "tasks")).filter((f) => f.endsWith(".json"))) {
      const m = TaskManifest.parse(JSON.parse(readFileSync(join(root, "tasks", f), "utf8")));
      const c = validateCampaign(YAML.parse(readFileSync(join(root, "campaigns", `${m.campaign}.yaml`), "utf8")));
      if (!c.ok) throw new Error(errs(c));
      for (const t of m.tasks) {
        expect(taskAllowedInCampaign(t.hazard_class, t.kind, c.campaign), t.id).toBe(true);
        expect(() => readFileSync(join(root, t.input_ref)), t.input_ref).not.toThrow();
      }
    }
  });
  it("a task above the campaign hazard is refused", () => {
    const c = validateCampaign(base);
    if (!c.ok) throw new Error();
    expect(taskAllowedInCampaign(2, "extract_recipe", c.campaign)).toBe(false);
    expect(taskAllowedInCampaign(1, "audit", c.campaign)).toBe(false);
  });
});

describe("claim labels", () => {
  const e = (o: Partial<ClaimEvidence>): ClaimEvidence => ({
    kind: "propose_route", structural_ok: true, balance_ok: true, citations_ok: true, recompute_ok: false,
    retro_score: null, novelty: null, lab_status: "none", confirming_labs: 0, ...o,
  });
  it("derives labels from fields only", () => {
    expect(labelFor(e({ kind: "extract_recipe" }))).toBe("extracted");
    expect(labelFor(e({ kind: "extract_recipe", citations_ok: false }))).toBeNull();
    expect(labelFor(e({ retro_score: 0.6 }))).toBe("retrodiction-only");
    expect(labelFor(e({ novelty: "known", recompute_ok: true }))).toBe("known-route-reproduced");
    expect(labelFor(e({ novelty: "novel_candidate", recompute_ok: true, retro_score: 0.5 }))).toBe("novel-route-proposed");
    expect(labelFor(e({ novelty: "novel_candidate", recompute_ok: true }))).toBe("novel-route-proposed");
    expect(labelFor(e({ novelty: "novel_candidate", recompute_ok: true, citations_ok: false }))).toBeNull();
    expect(labelFor(e({ novelty: "novel_candidate", recompute_ok: false, retro_score: 0.5 }))).toBe("retrodiction-only");
    expect(labelFor(e({ lab_status: "confirmed", confirming_labs: 1 }))).toBe("lab-confirmed");
    expect(labelFor(e({ lab_status: "confirmed", confirming_labs: 2 }))).toBe("replicated");
    expect(labelFor(e({ lab_status: "refuted" }))).toBe("lab-refuted");
    expect(labelFor(e({}))).toBeNull();
  });
  it("no label above lab-confirmed without a lab result", () => {
    for (const novelty of [null, "known", "novel_candidate"] as const)
      for (const recompute_ok of [true, false])
        for (const retro_score of [null, 1])
          expect(labelFor(e({ novelty, recompute_ok, retro_score })) ?? "").not.toMatch(/lab|replicated/);
  });
  it("walks the state ladder", () => {
    expect(claimState(e({ structural_ok: false }))).toBe("proposed");
    expect(claimState(e({}))).toBe("structurally_valid");
    expect(claimState(e({ recompute_ok: true }))).toBe("computationally_supported");
    expect(claimState(e({ recompute_ok: true, retro_score: 0.4 }))).toBe("retro_scored");
    expect(claimState(e({ recompute_ok: true, retro_score: 0.4, novelty: "known", reviewed: true }))).toBe("dossier_ready");
    expect(claimState(e({ lab_status: "in_test" }))).toBe("in_lab_test");
    expect(claimState(e({ lab_status: "confirmed", confirming_labs: 2 }))).toBe("replicated");
  });
  it("maps verifier checks to evidence", () => {
    const ev = evidenceFromChecks("extract_recipe", { S: true, "0": true, "1": null, "2": true });
    expect(ev).toMatchObject({ structural_ok: true, balance_ok: true, citations_ok: true, recompute_ok: false });
    expect(labelFor(ev)).toBe("extracted");
    expect(evidenceFromChecks("extract_recipe", { "0": true, "1": false, "2": true }).balance_ok).toBe(false);
  });
});
