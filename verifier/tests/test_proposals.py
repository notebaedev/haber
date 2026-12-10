"""Tiers 3 and 5 on route proposals, against a throwaway trusted checkout with an open proposal campaign."""
import copy
import hashlib
import json
from pathlib import Path

import pytest
import yaml

from conftest import HOME
from haber_verifier import sandbox, thermo
from haber_verifier.route import matches_known, route_key
from haber_verifier.verdict import verify_file

# Illustrative thermochemistry (kJ/mol, J/mol/K), close to tabulated 298 K values. Test data only.
ENTRIES = [
    {"formula": "BaCO3", "h_kj_mol": -1213.0, "s_j_mol_k": 112.1},
    {"formula": "TiO2", "h_kj_mol": -944.0, "s_j_mol_k": 50.6},
    {"formula": "BaTiO3", "h_kj_mol": -1659.8, "s_j_mol_k": 107.9},
    {"formula": "CO2", "h_kj_mol": -393.5, "s_j_mol_k": 213.8},
    {"formula": "BaO", "h_kj_mol": -548.0, "s_j_mol_k": 72.1},
    {"formula": "Ba2TiO4", "h_kj_mol": -2243.0, "s_j_mol_k": 196.6},
    {"formula": "Ba(OH)2", "h_kj_mol": -944.7, "s_j_mol_k": 100.0},
    {"formula": "H2O", "h_kj_mol": -241.8, "s_j_mol_k": 188.8},
    {"formula": "O2", "h_kj_mol": 0.0, "s_j_mol_k": 205.2},
]
BASE_STEPS = [{"op": "mill"}, {"op": "heat", "temp_c": 1100, "duration_h": 4, "atmosphere": "air"}]


def brief(**over) -> dict:
    b = {"schema_version": "1", "target": {"formula": "BaTiO3"},
         "baseline": {"precursors": ["BaCO3", "TiO2"], "steps": BASE_STEPS, "peak_temp_c": 1100, "total_hold_h": 4,
                      "reaction": "BaCO3 + TiO2 -> BaTiO3 + CO2"},
         "known_routes": [{"precursors": ["BaO", "TiO2"], "peak_temp_c": 1200}],
         "phase_data": {"source": "test table", "margin_kj_mol": 10, "entries": copy.deepcopy(ENTRIES)}}
    b.update(over)
    return b


def proposal(**over) -> dict:
    d = {"schema_version": "1", "task_id": "rp-0001", "campaign": "route-proposals", "handle": "example-user",
         "agent": "test-agent", "model": "model-a", "kind": "propose_route",
         "target": {"formula": "BaTiO3"},
         "recipe": {"precursors": [{"name": "barium hydroxide", "formula": "Ba(OH)2"}, {"name": "titania", "formula": "TiO2"}],
                    "steps": [{"op": "mill"}, {"op": "heat", "temp_c": 900, "duration_h": 4, "atmosphere": "air"}]},
         "reaction": {"balanced": "Ba(OH)2 + TiO2 -> BaTiO3 + H2O", "delta_h_kj_mol": -12.9},
         "prediction": {"metric": "phase purity by XRD", "value": ">95% BaTiO3",
                        "falsification": "More than 5 wt% Ba2TiO4 or unreacted TiO2 after the 900 C step."},
         "baseline_comparison": {"differs_by": ["precursors", "peak_temperature"],
                                 "summary": "Hydroxide in place of carbonate, fired 200 C lower."},
         "rationale": "The hydroxide loses water well below the carbonate's decomposition temperature.",
         "failure_modes": [{"phase": "Ba2TiO4", "why": "barium-rich regions from poor mixing"}],
         "citations": [{"doi": "10.1000/example.1"}], "free_text": ""}
    d.update(over)
    return d


class Home:
    def __init__(self, root: Path):
        self.root = root / "home"
        self.pr = root / "pr"
        (self.root / "packages").mkdir(parents=True)
        (self.root / "packages/schema").symlink_to(HOME / "packages/schema")
        (self.root / "safety").symlink_to(HOME / "safety")
        cfg = yaml.safe_load((HOME / "campaigns/route-proposals.yaml").read_text())
        cfg["status"] = "open"
        (self.root / "campaigns").mkdir()
        (self.root / "campaigns/route-proposals.yaml").write_text(yaml.safe_dump(cfg))
        (self.root / "campaigns/oxide-recipes.yaml").write_text((HOME / "campaigns/oxide-recipes.yaml").read_text())
        (self.root / "tasks").mkdir()
        (self.root / "tasks/route-proposals.json").write_text(json.dumps({"campaign": "route-proposals", "tasks": [
            {"id": "rp-0001", "kind": "propose_route", "input_ref": "datasets/briefs/batio3.json", "hazard_class": 1}]}))
        (self.root / "datasets/briefs").mkdir(parents=True)
        self.set_brief(brief())

    def set_brief(self, b):
        (self.root / "datasets/briefs/batio3.json").write_text(b if isinstance(b, str) else json.dumps(b))

    def verify(self, doc) -> dict:
        raw = json.dumps(doc, indent=1).encode()
        rel = f"submissions/{doc['campaign']}/{doc['task_id']}/{doc['handle']}-{hashlib.sha256(raw).hexdigest()[:12]}.json"
        p = self.pr / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(raw)
        return verify_file(self.pr, self.root, rel, doc["handle"], offline=True)

    def accept(self, doc, handle="someone-else"):
        """Put an already-accepted submission (with its sidecar) into the trusted checkout."""
        doc = {**doc, "handle": handle}
        raw = json.dumps(doc).encode()
        d = self.root / "submissions" / doc["campaign"] / doc["task_id"]
        d.mkdir(parents=True, exist_ok=True)
        name = f"{handle}-{hashlib.sha256(raw).hexdigest()[:12]}"
        (d / f"{name}.json").write_bytes(raw)
        (d / f"{name}.verdict.json").write_text("{}")


@pytest.fixture
def home(tmp_path):
    return Home(tmp_path)


def msgs(v):
    return " | ".join(v["messages"])


def test_good_proposal_is_accepted_as_a_candidate(home):
    v = home.verify(proposal())
    assert v["verdict"] == "accepted", msgs(v)
    assert v["checks"] == {"S": True, "0": True, "1": True, "2": True, "3": True, "5": "novel_candidate"}
    assert v["tier_reached"] == 5
    assert "not a literature search" in msgs(v)


@pytest.mark.parametrize("drop", ["baseline_comparison", "failure_modes", "rationale", "prediction"])
def test_required_proposal_fields(home, drop):
    d = proposal()
    del d[drop]
    v = home.verify(d)
    assert v["verdict"] == "rejected" and v["checks"]["0"] is False


def test_falsification_energy_and_citation_are_required(home):
    d = proposal()
    del d["prediction"]["falsification"]
    assert home.verify(d)["checks"]["0"] is False
    d = proposal()
    del d["reaction"]["delta_h_kj_mol"]
    assert home.verify(d)["checks"]["0"] is False
    assert home.verify(proposal(citations=[]))["checks"]["0"] is False


def test_stated_energy_must_follow_from_the_data(home):
    d = proposal()
    d["reaction"]["delta_h_kj_mol"] = -80.0
    v = home.verify(d)
    assert v["verdict"] == "rejected" and v["checks"]["3"] is False and "phase data gives -12.9" in msgs(v)


def test_unbalanced_reaction_stops_at_tier_1(home):
    d = proposal()
    d["reaction"]["balanced"] = "Ba(OH)2 + TiO2 -> BaTiO3"
    v = home.verify(d)
    assert v["checks"]["1"] is False and "3" not in v["checks"]


def test_claimed_differences_are_checked(home):
    d = proposal()
    d["recipe"]["steps"][1]["temp_c"] = 1150
    v = home.verify(d)
    assert v["checks"]["3"] is False and "not below the baseline's 1100 C" in msgs(v)
    same = proposal(recipe={"precursors": [{"name": "a", "formula": "BaCO3"}, {"name": "b", "formula": "TiO2"}],
                            "steps": proposal()["recipe"]["steps"]},
                    reaction={"balanced": "BaCO3 + TiO2 -> BaTiO3 + CO2", "delta_h_kj_mol": 103.7})
    v = home.verify(same)
    assert v["checks"]["3"] is False and "precursors are the same as the baseline's" in msgs(v)


def test_reaction_must_use_the_recipe_and_make_the_target(home):
    d = proposal()
    d["reaction"] = {"balanced": "BaO + TiO2 -> BaTiO3", "delta_h_kj_mol": -167.8}
    v = home.verify(d)
    assert v["checks"]["3"] is False and "do not appear as reactants" in msgs(v) and "not recipe precursors: BaO" in msgs(v)
    v = home.verify(proposal(target={"formula": "SrTiO3"}))
    assert v["checks"]["3"] is False and "task's target" in msgs(v)


def test_failure_modes_must_be_real_phases_of_this_chemistry(home):
    for phase, text in (("BaTiO3", "the target itself"), ("SrO", "not in the reaction"), ("a mess", "must be a formula")):
        v = home.verify(proposal(failure_modes=[{"phase": phase, "why": "because"}]))
        assert v["checks"].get("3") is False and text in msgs(v), phase


def test_unfavourable_reaction_is_rejected(home):
    # The carbonate route at 300 C: endothermic and not yet driven by the gas entropy.
    d = proposal(recipe={"precursors": [{"name": "a", "formula": "BaCO3"}, {"name": "b", "formula": "TiO2"}],
                         "steps": [{"op": "heat", "temp_c": 300, "duration_h": 4}]},
                 reaction={"balanced": "BaCO3 + TiO2 -> BaTiO3 + CO2", "delta_h_kj_mol": 103.7},
                 baseline_comparison={"differs_by": ["peak_temperature"], "summary": "Same powders fired far lower."})
    v = home.verify(d)
    assert v["checks"]["3"] is False and "not favourable" in msgs(v) and "G at 300 C" in msgs(v)


def test_competing_phase_is_reported(home):
    b = brief()
    next(e for e in b["phase_data"]["entries"] if e["formula"] == "Ba2TiO4")["h_kj_mol"] = -2500.0
    home.set_brief(b)
    v = home.verify(proposal())
    assert v["checks"]["3"] is False
    assert "competing set of phases is more stable" in msgs(v) and "Ba2TiO4" in msgs(v)


def test_species_without_data_and_enthalpy_only_data(home):
    b = brief()
    b["phase_data"]["entries"] = [e for e in b["phase_data"]["entries"] if e["formula"] != "H2O"]
    home.set_brief(b)
    v = home.verify(proposal())
    assert v["checks"]["3"] is False and "no phase data for: H2O" in msgs(v)
    b = brief()
    for e in b["phase_data"]["entries"]:
        del e["s_j_mol_k"]
    home.set_brief(b)
    v = home.verify(proposal())
    assert v["verdict"] == "accepted" and "enthalpy only" in msgs(v)


def test_broken_brief_is_a_fault_not_a_rejection(home):
    home.set_brief("not json")
    assert home.verify(proposal())["verdict"] == "fault"
    home.set_brief({**brief(), "extra": 1})
    assert home.verify(proposal())["verdict"] == "fault"


def test_known_routes_are_recorded_as_known(home):
    # Matches the brief's known route (BaO + TiO2 near 1200 C); lower peak than the baseline is false, so use precursors.
    d = proposal(recipe={"precursors": [{"name": "a", "formula": "BaO"}, {"name": "b", "formula": "TiO2"}],
                         "steps": [{"op": "heat", "temp_c": 1180, "duration_h": 4}]},
                 reaction={"balanced": "BaO + TiO2 -> BaTiO3", "delta_h_kj_mol": -167.8},
                 baseline_comparison={"differs_by": ["precursors"], "summary": "Oxide in place of the carbonate."})
    v = home.verify(d)
    assert v["verdict"] == "accepted" and v["checks"]["5"] == "known", msgs(v)
    # A recipe already extracted from the literature for the same target also counts.
    from conftest import good_extract
    ex = good_extract()
    ex["recipe"]["precursors"] = [{"name": "x", "formula": "Ba(OH)2"}, {"name": "y", "formula": "TiO2"}]
    ex["recipe"]["steps"] = proposal()["recipe"]["steps"]
    home.accept(ex)
    v = home.verify(proposal())
    assert v["checks"]["5"] == "known" and "extracted from the literature" in msgs(v)


def test_cap_on_near_identical_proposals(home):
    near = proposal()
    near["recipe"]["steps"][1]["temp_c"] = 910      # same 50 C band
    near["recipe"]["precursors"][0]["formula"] = "BaO2H2"  # same compound written differently
    home.accept(near, "first")
    v = home.verify(proposal())
    assert v["verdict"] == "accepted" and "1 earlier accepted proposal" in msgs(v)
    home.accept({**near, "free_text": "again"}, "second")
    v = home.verify(proposal())
    assert v["verdict"] == "rejected" and "5" not in v["checks"] and "is the limit" in msgs(v)
    # A really different route for the same target is still welcome.
    other = proposal()
    other["recipe"]["steps"][1]["temp_c"] = 700
    assert home.verify(other)["verdict"] == "accepted"


def test_hazard_limits_still_apply_to_proposals(home):
    d = proposal()
    d["recipe"]["steps"][1]["atmosphere"] = "H2"
    v = home.verify(d)
    assert v["verdict"] == "rejected" and v["checks"]["S"] is False
    d = proposal(rationale="Use a hydrothermal step in an autoclave to lower the temperature.")
    assert home.verify(d)["checks"]["S"] is False


def test_route_key_and_matching():
    k = route_key(["BaCO3", "TiO2"], BASE_STEPS)
    assert k == route_key(["O2Ti", "BaCO3"], [{"op": "mill"}, {"op": "mill"}, {"op": "dry"}, {"op": "heat", "temp_c": 1090, "duration_h": 5}])
    assert k != route_key(["BaCO3", "TiO2"], [{"op": "mill"}, {"op": "heat", "temp_c": 1100, "duration_h": 24}])
    assert k != route_key(["BaCO3", "TiO2"], [{"op": "heat", "temp_c": 1100, "duration_h": 4}, {"op": "mill"}])
    assert matches_known(["BaO", "TiO2"], [{"op": "heat", "temp_c": 1240}], {"precursors": ["TiO2", "BaO"], "peak_temp_c": 1200})
    assert not matches_known(["BaO", "TiO2"], [{"op": "heat", "temp_c": 900}], {"precursors": ["TiO2", "BaO"], "peak_temp_c": 1200})


def test_simplex_against_brute_force():
    import itertools, random
    rnd = random.Random(7)
    for _ in range(200):
        n = rnd.randint(2, 6)
        rows = [[rnd.choice([0, 0, 1, 2, 3]) for _ in range(n)] for _ in range(2)]
        x0 = [rnd.random() for _ in range(n)]
        rhs = [sum(a * x for a, x in zip(r, x0)) for r in rows]
        cost = [rnd.uniform(-10, 10) for _ in range(n)]
        if any(all(r[j] == 0 for r in rows) and cost[j] < 0 for j in range(n)):
            continue  # unbounded
        got = thermo.simplex_min(cost, rows, rhs)
        best = None
        for i, j in itertools.combinations(range(n), 2):  # vertices use at most two variables
            det = rows[0][i] * rows[1][j] - rows[0][j] * rows[1][i]
            if abs(det) < 1e-12:
                continue
            xi = (rhs[0] * rows[1][j] - rows[0][j] * rhs[1]) / det
            xj = (rows[0][i] * rhs[1] - rhs[0] * rows[1][i]) / det
            if xi >= -1e-9 and xj >= -1e-9:
                val = cost[i] * xi + cost[j] * xj
                best = val if best is None else min(best, val)
        if best is None:
            continue
        assert got is not None and abs(got[0] - best) < 1e-6


def test_sandbox_limits_and_isolation(monkeypatch):
    out = sandbox.run({"reaction": "BaO + TiO2 -> BaTiO3", "target": "BaTiO3", "entries": ENTRIES, "temp_c": 1000, "margin_kj_mol": 10})
    assert out["ok"] and abs(out["delta_h_kj_mol"] + 167.8) < 0.01 and isinstance(out["network_isolated"], bool)
    # The child sees no environment and cannot write files.
    probe = sandbox._BOOT.replace("out = compute(json.loads(sys.stdin.read()))",
                                  "json.loads(sys.stdin.read()); out = {'env': dict(os.environ)}\ntry:\n    f = open('x','w'); f.write('a'*10); f.close(); out['wrote'] = True\nexcept OSError:\n    out['wrote'] = False")
    monkeypatch.setattr(sandbox, "_BOOT", probe)
    monkeypatch.setenv("SECRET_TOKEN", "do-not-leak")
    out = sandbox.run({})
    assert "SECRET_TOKEN" not in out["env"] and "PATH" not in out["env"] and out["wrote"] is False
    # A runaway calculation is stopped by the CPU limit.
    monkeypatch.setattr(sandbox, "_BOOT", probe.replace("json.loads(sys.stdin.read()); out = {'env': dict(os.environ)}", "while True: pass"))
    monkeypatch.setattr(sandbox, "CPU_SECONDS", 1)
    with pytest.raises(sandbox.SandboxLimit):
        sandbox.run({})
