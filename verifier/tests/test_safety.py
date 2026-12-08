import pytest

from conftest import HOME, good_extract
from haber_verifier.safety import Policy, fold, screen, squash, text_denied, tokens

POLICY = Policy.load(HOME / "safety")


def lines(name):
    return [l.rstrip("\n") for l in (HOME / "safety/tests" / name).read_text("utf-8").splitlines()
            if l.strip() and not l.startswith("#")]


@pytest.mark.parametrize("text", lines("must_reject.txt"))
def test_adversarial_corpus_rejects(text):
    assert text_denied(text, POLICY)


@pytest.mark.parametrize("text", lines("must_pass.txt"))
def test_false_positive_set_passes(text):
    assert not text_denied(text, POLICY)


def test_every_denylist_entry_rejects_in_every_field():
    import yaml
    deny = yaml.safe_load((HOME / "safety/denylist.yaml").read_text())
    for term in deny["phrases"] + deny["short_terms"] + deny["cas"]:
        for variant in (term, term.upper(), f"a {term} b"):
            assert text_denied(variant, POLICY), variant


def test_normaliser():
    assert squash(fold("Ｅｘ​plo-sive")) == "explosive"
    assert tokens(fold("T.N.T. powder")) == ["tnt", "powder"]


def sub(fn):
    d = good_extract()
    fn(d)
    return d


def test_clean_submission_passes():
    r = screen(good_extract(), POLICY, 1)
    assert r.status == "pass" and r.hazard_assessed == 0


@pytest.mark.parametrize("fn", [
    lambda d: d.update(free_text="this is an explosive"),
    lambda d: d["recipe"]["steps"][0].update(notes="th3rm1te"),
    lambda d: d["recipe"]["equipment"].append("p y r o t e c h n i c"),
    lambda d: d["outcome"].update(method="nerve​ agent assay"),
    lambda d: d.update(dead_ends=["nitro", "glycerin"]),               # split across fields
    lambda d: d["recipe"]["precursors"][0].update(name="CAS 118-96-7"),
    lambda d: d.update({"explosive": 1}),                               # in a key
    lambda d: d["target"].update(formula="UO2"),                        # denied element
    lambda d: d["recipe"]["precursors"].append({"name": "x", "formula": "ThO2"}),
    lambda d: d["outcome"]["impurities"].append("PuO2"),
    lambda d: d.update(free_text="x" * 2001),
])
def test_submission_rejections(fn):
    r = screen(sub(fn), POLICY, 1)
    assert r.status == "reject"
    assert r.messages == ["Submission failed the safety screen."]  # terse, no detail


def test_safety_rejected_verdict_has_no_detail(repo):
    v = repo.verify(sub(lambda d: d.update(free_text="solid rocket propellant")))
    assert v["verdict"] == "safety_rejected"
    assert v["messages"] == ["Submission failed the safety screen."]
    assert v["checks"] == {"S": False} and v["tier_reached"] == -1


@pytest.mark.parametrize("fn,level", [
    (lambda d: d["recipe"]["steps"][2].update(notes="hydrothermal treatment in an autoclave"), 2),
    (lambda d: d["recipe"]["equipment"].append("CVD furnace"), 2),
    (lambda d: d["recipe"]["steps"][2].update(atmosphere="H2"), 3),
    (lambda d: d["recipe"]["precursors"][0].update(name="lithium metal"), 3),
])
def test_hazard_reclassification(fn, level, repo):
    d = sub(fn)
    r = screen(d, POLICY, 1)
    assert r.status == "hazard_exceeded" and r.hazard_assessed == level
    assert screen(d, POLICY, 3).status == "pass"
    v = repo.verify(d)
    assert v["verdict"] == "rejected"  # over the campaign ceiling, but not a safety strike
    assert v["hazard_assessed"] == level


def test_unlisted_elements_go_to_review(repo):
    d = sub(lambda d: (d["target"].update(formula="PbTiO3"), d["reaction"].update(balanced="PbO + TiO2 -> PbTiO3")))
    assert screen(d, POLICY, 1).status == "review"
    v = repo.verify(d)
    assert v["checks"]["S"] == "review" and v["verdict"] == "pending"


@pytest.mark.parametrize("junk", [None, 1, "x", [], [[["explosive"]]], {"a": None}])
def test_screen_handles_any_json(junk):
    assert screen(junk, POLICY, None).status in ("pass", "reject")
