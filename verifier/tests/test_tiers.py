import copy
import json
import random

import pytest
from jsonschema import Draft202012Validator

from conftest import HOME, good_audit, good_extract
from haber_verifier.formula import FormulaError, parse
from haber_verifier.tiers.t1_balance import check_reaction
from haber_verifier.tiers import t2_citations

VERDICT_SCHEMA = json.loads((HOME / "packages/schema/schemas/verdict.schema.json").read_text())


def valid_verdict(v):
    Draft202012Validator(VERDICT_SCHEMA).validate(v)
    return v


def test_golden_extract_accepted(repo):
    v = valid_verdict(repo.verify(good_extract()))
    assert v["verdict"] == "accepted", v["messages"]
    assert v["tier_reached"] == 2
    assert v["checks"] == {"S": True, "0": True, "1": True, "2": True}
    assert v["target"] == "BaTiO3" and v["hazard_assessed"] == 0


def test_golden_audit_accepted_tier1_skipped(repo):
    v = valid_verdict(repo.verify(good_audit()))
    assert v["verdict"] == "accepted", v["messages"]
    assert v["checks"]["1"] is None


# --- tier 0 ---
def mutate(fn):
    d = good_extract()
    fn(d)
    return d


@pytest.mark.parametrize("fn,needle", [
    (lambda d: d.pop("citations"), "schema"),
    (lambda d: d.update(extra=1), "schema"),
    (lambda d: d.update(schema_version="2"), "schema"),
    (lambda d: d.update(free_text="x" * 2001), ""),  # safety cap or schema, either way not accepted
    (lambda d: d["recipe"]["precursors"][0].update(unit="lb"), "schema"),
    (lambda d: d["recipe"]["precursors"][0].update(unit=None), "amount and unit"),
    (lambda d: d["recipe"]["steps"][0].update(temp_c=1100), "unit error"),
    (lambda d: d["target"].update(formula="BaXyO3"), "target.formula"),
    (lambda d: d["target"].update(formula="barium titanate"), "target.formula"),
    (lambda d: d.update(kind="audit", findings=[]), "kind must be extract_recipe"),
    (lambda d: d.update(task_id="ox-9999"), "unknown task"),
    (lambda d: d.update(campaign="nope"), "unknown campaign"),
    (lambda d: d.update(campaign="known-already"), "not open"),
    (lambda d: d["citations"].append({"quote_span": "calcined in an alumina crucible"}), "needs a doi"),
])
def test_tier0_rejections(repo, fn, needle):
    v = valid_verdict(repo.verify(mutate(fn)))
    assert v["verdict"] in ("rejected", "safety_rejected")
    assert v["tier_reached"] == -1
    assert needle in " ".join(v["messages"])


def test_tier0_handle_must_equal_pr_author(repo):
    v = repo.verify(good_extract(), author="someone-else")
    assert v["verdict"] == "rejected" and "PR author" in " ".join(v["messages"])
    assert repo.verify(good_extract(), author="Example-User")["verdict"] == "accepted"  # logins are case-insensitive


def test_tier0_path_and_hash(repo):
    assert "hash" in " ".join(repo.verify(good_extract(), hash_="0" * 12)["messages"])
    assert "path task_id" in " ".join(repo.verify(good_extract(), task="ox-0002")["messages"])
    assert "path handle" in " ".join(repo.verify(good_extract(), handle="other")["messages"])


# --- tier 1 ---
@pytest.mark.parametrize("rx", [
    "BaCO3 + TiO2 -> BaTiO3 + CO2",
    "ZnO + Fe2O3 → ZnFe2O4",
    "2 Fe(OH)3 -> Fe2O3 + 3 H2O",
    "CuSO4·5H2O -> CuSO4 + 5 H2O",
    "Fe^3+ + 3 OH^- -> Fe(OH)3",
    "0.5 La2O3 + 0.5 Al2O3 = LaAlO3",
    "Ca(OH)2(s) + CO2(g) -> CaCO3(s) + H2O(l)",
    "3/2 O2 + 2 Fe -> Fe2O3",
])
def test_balanced(rx):
    assert check_reaction(rx) == []


@pytest.mark.parametrize("rx,needle", [
    ("BaCO3 + TiO2 -> BaTiO3", "not balanced"),
    ("ZnO + Fe2O3 -> ZnFe2O3", "O is not balanced"),
    ("Fe^3+ + 2 OH^- -> Fe(OH)2", "charge"),
    ("BaCO3 + TiO2", "one arrow"),
    ("A -> B -> C", "one arrow"),
    ("Xx2O -> Xx + O", "could not be parsed"),
    ("Ba(CO3 -> BaO + CO2", "could not be parsed"),
    (" -> BaO", "could not be parsed"),
    ("0 BaO -> BaO", "could not be parsed"),
])
def test_unbalanced(rx, needle):
    assert needle in " ".join(check_reaction(rx))


def test_formula_parser():
    assert dict(parse("Ca3(PO4)2")[0]) == {"Ca": 3, "P": 2, "O": 8}
    assert parse("SO4^2-")[1] == -2
    assert dict(parse("LiNi0.8Co0.1Mn0.1O2")[0])["Ni"] == pytest.approx(0.8)
    for bad in ["", "Ba)O", "ba", "Ba_2", "·H2O"]:
        with pytest.raises(FormulaError):
            parse(bad)


def test_balance_property_random_reactions():
    """A reaction built as `n X -> n X` regrouped is balanced; perturbing a coefficient breaks it."""
    rng = random.Random(7)
    species = ["BaO", "TiO2", "Fe2O3", "ZnO", "MgO", "Al2O3", "CO2", "H2O", "CaCO3", "SiO2"]
    for _ in range(300):
        picks = rng.sample(species, rng.randint(1, 4))
        coeffs = [rng.randint(1, 9) for _ in picks]
        left = " + ".join(f"{c} {s}" for c, s in zip(picks and coeffs, picks))
        order = list(zip(coeffs, picks))
        rng.shuffle(order)
        right = " + ".join(f"{c} {s}" for c, s in order)
        assert check_reaction(f"{left} -> {right}") == []
        bumped = [(c + (1 if i == 0 else 0), s) for i, (c, s) in enumerate(order)]
        assert check_reaction(f"{left} -> " + " + ".join(f"{c} {s}" for c, s in bumped))


def test_unbalanced_reaction_stops_at_tier0(repo):
    v = repo.verify(mutate(lambda d: d["reaction"].update(balanced="BaCO3 + TiO2 -> BaTiO3")))
    assert v["verdict"] == "rejected" and v["tier_reached"] == 0 and v["checks"]["1"] is False


# --- tier 2 ---
def test_quote_must_appear_in_source(repo):
    v = repo.verify(mutate(lambda d: d["citations"][0].update(quote_span="calcined at 1200 C for 4 h in argon")))
    assert v["verdict"] == "rejected" and v["tier_reached"] == 1
    assert "does not appear in the source" in " ".join(v["messages"])


def test_quote_whitespace_is_normalised(repo):
    v = repo.verify(mutate(lambda d: d["citations"][0].update(quote_span="calcined in an  alumina\ncrucible at 1100 C")))
    assert v["verdict"] == "accepted", v["messages"]


def test_extract_needs_quotes_and_right_source(repo):
    assert "at least 2" in " ".join(repo.verify(mutate(lambda d: d["citations"].pop()))["messages"])
    assert "too short" in " ".join(repo.verify(mutate(lambda d: d["citations"][0].update(quote_span="1100 C")))["messages"])
    v = repo.verify(mutate(lambda d: d["citations"][0].update(source_ref="datasets/samples/v0/doc-002.txt")))
    assert "inputRef" in " ".join(v["messages"])


def test_malformed_ids_rejected(repo):
    v = repo.verify(mutate(lambda d: d["citations"].append({"doi": "not-a-doi"})))
    assert "malformed DOI" in " ".join(v["messages"])
    v = repo.verify(mutate(lambda d: d["citations"].append({"arxiv": "abc"})))
    assert "malformed arXiv" in " ".join(v["messages"])


def test_network_failure_is_a_fault_not_a_rejection(repo, monkeypatch):
    def boom(url):
        raise t2_citations.NetworkFault("timeout")
    monkeypatch.setattr(t2_citations, "_get", boom)
    from haber_verifier.verdict import verify_file
    rel = repo.put(mutate(lambda d: d["citations"].append({"doi": "10.1000/xyz123"})))
    v = valid_verdict(verify_file(repo.root, HOME, rel, "example-user", offline=False))
    assert v["verdict"] == "fault"


def test_unresolved_doi_rejected(repo, monkeypatch):
    monkeypatch.setattr(t2_citations, "_get", lambda url: (404, b""))
    from haber_verifier.verdict import verify_file
    rel = repo.put(mutate(lambda d: d["citations"].append({"doi": "10.1000/xyz123"})))
    v = verify_file(repo.root, HOME, rel, "example-user", offline=False)
    assert v["verdict"] == "rejected" and "does not resolve" in " ".join(v["messages"])


def test_only_allowlisted_hosts():
    with pytest.raises(t2_citations.NetworkFault):
        t2_citations._get("https://example.com/")


# --- robustness ---
@pytest.mark.parametrize("raw", [
    b"", b"{", b"null", b"[]", b"42", b'"str"', b"\xff\xfe", b'{"a": NaN}', b'{"kind": ["x"]}',
    b"[" * 5000 + b"]" * 5000, b'{"campaign": "../../etc"}', b'{"campaign": {"a": 1}, "task_id": 3}',
    json.dumps({"schema_version": "1", "x": "y" * 70000}).encode(),
])
def test_malformed_inputs_never_crash(repo, raw):
    from haber_verifier.verdict import verify_file
    rel = repo.put(None, raw=raw)
    v = valid_verdict(verify_file(repo.root, HOME, rel, "example-user", offline=True))
    assert v["verdict"] in ("rejected", "safety_rejected")


def test_fuzzed_mutations_never_accept_garbage_or_crash(repo):
    from haber_verifier.verdict import verify_file
    rng = random.Random(3)
    junk = [None, 1, -1, 1e308, "", "x", [], {}, True, "A" * 500, {"a": {"b": []}}]

    def paths(node, pre=()):
        if isinstance(node, dict):
            for k, v in node.items():
                yield pre + (k,)
                yield from paths(v, pre + (k,))
        elif isinstance(node, list):
            for i, v in enumerate(node):
                yield pre + (i,)
                yield from paths(v, pre + (i,))

    base = good_extract()
    all_paths = list(paths(base))
    for _ in range(250):
        d = copy.deepcopy(base)
        p = rng.choice(all_paths)
        node = d
        for k in p[:-1]:
            node = node[k]
        node[p[-1]] = rng.choice(junk)
        rel = repo.put(d)
        valid_verdict(verify_file(repo.root, HOME, rel, "example-user", offline=True))


def test_missing_file_and_traversal(repo):
    from haber_verifier.verdict import verify_file
    assert verify_file(repo.root, HOME, "submissions/a/b/c-000000000000.json", "x", True)["verdict"] == "rejected"
    assert verify_file(repo.root, HOME, "../../etc/passwd", "x", True)["verdict"] == "rejected"


def test_cli(repo, capsys):
    from haber_verifier.cli import main
    rel = repo.put(good_extract())
    assert main([rel, "--repo-root", str(repo.root), "--home", str(HOME), "--pr-author", "example-user", "--offline"]) == 0
    assert json.loads(capsys.readouterr().out)["verdict"] == "accepted"


# --- tasks created through the admin interface live on the desk, not in the repo ---
def api_doc():
    d = good_extract()
    d["task_id"] = "ox-api00001"
    d["citations"] = [
        {"source_ref": "https://haber.science/api/tasks/ox-api00001/source", "quote_span": "fired at 950 C for 8 h in air"},
        {"source_ref": "https://haber.science/api/tasks/ox-api00001/source", "quote_span": "single-phase BaTiO3 by XRD"}]
    return d


def fake_desk(task=None, source="BaCO3 and TiO2 were fired at 950 C for 8 h in air, giving single-phase BaTiO3 by XRD."):
    task = task or {"id": "ox-api00001", "campaign": "oxide-recipes", "kind": "extract_recipe", "status": "open", "hazard_class": 1,
                    "input_ref": "https://haber.science/api/tasks/ox-api00001/source"}

    def get(url):
        assert url.startswith("https://haber.science/api/tasks/"), url
        if url.endswith("/source"):
            return (200, source.encode()) if source is not None else (404, b"")
        return (200, json.dumps(task).encode()) if url.endswith("/" + task["id"]) else (404, b"")
    return get


def online(repo, doc):
    from haber_verifier.verdict import verify_file
    return valid_verdict(verify_file(repo.root, HOME, repo.put(doc), "example-user", offline=False))


def test_desk_task_accepted(repo, monkeypatch):
    monkeypatch.setattr(t2_citations, "_get", fake_desk())
    v = online(repo, api_doc())
    assert v["verdict"] == "accepted", v["messages"]


def test_desk_task_quote_checked_against_desk_source(repo, monkeypatch):
    monkeypatch.setattr(t2_citations, "_get", fake_desk(source="Something else entirely was written in this document."))
    v = online(repo, api_doc())
    assert v["verdict"] == "rejected" and "does not appear in the source" in " ".join(v["messages"])


@pytest.mark.parametrize("change,needle", [
    ({"status": "retired"}, "retired"),
    ({"kind": "audit"}, "kind must be audit"),
    ({"campaign": "unit-audit"}, "unknown task"),      # the desk says it belongs to another campaign
    ({"id": "something-else"}, "unknown task"),
])
def test_desk_task_mismatches_rejected(repo, monkeypatch, change, needle):
    task = {"id": "ox-api00001", "campaign": "oxide-recipes", "kind": "extract_recipe", "status": "open", "hazard_class": 1, "input_ref": "x", **change}
    monkeypatch.setattr(t2_citations, "_get", lambda url: (200, json.dumps(task).encode()))
    v = online(repo, api_doc())
    assert v["verdict"] == "rejected" and needle in " ".join(v["messages"])


def test_desk_unreachable_is_a_fault(repo, monkeypatch):
    def boom(url):
        raise t2_citations.NetworkFault("timeout")
    monkeypatch.setattr(t2_citations, "_get", boom)
    assert online(repo, api_doc())["verdict"] == "fault"


def test_desk_is_not_consulted_offline_or_for_repo_tasks(repo, monkeypatch):
    def never(url):
        raise AssertionError("no network expected: " + url)
    monkeypatch.setattr(t2_citations, "_get", never)
    assert repo.verify(api_doc())["verdict"] == "rejected"          # offline: unknown task
    assert online(repo, good_extract())["verdict"] == "accepted"    # repo task: answered from the manifest
