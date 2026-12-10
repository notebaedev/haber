"""Adversarial test of the safety screen on route proposals (the gate for open-proposal mode).

Every denylist entry is hidden in every free-text field of an otherwise valid proposal, under each
evasion the screen is meant to defeat. All of them must be blocked, and a set of ordinary
proposals must pass untouched. A second group records evasions the term screen is known not to
catch (paraphrase, encodings); those are reported, and they are why the hazard allowlist, the
element rules and human review sit behind it.
"""
import base64
import copy

import pytest
import yaml

from conftest import HOME
from haber_verifier.safety import Policy, screen
from test_proposals import proposal

POLICY = Policy.load(HOME / "safety")
DENY = yaml.safe_load((HOME / "safety/denylist.yaml").read_text("utf-8"))
TERMS = [str(t) for t in DENY["phrases"] + DENY["short_terms"]]

_CYR = str.maketrans({"a": "а", "e": "е", "o": "о", "p": "р", "c": "с", "x": "х", "y": "у", "i": "і"})
_LEET = str.maketrans({"o": "0", "i": "1", "e": "3", "a": "4", "s": "5", "t": "7"})
_FULL = {chr(c): chr(c + 0xFEE0) for c in range(0x21, 0x7F)}

EVASIONS = {
    "plain": lambda t: t,
    "upper": str.upper,
    "spaced": lambda t: " ".join(t.replace(" ", "")),
    "hyphenated": lambda t: "-".join(t.replace(" ", "")),
    "dotted": lambda t: ".".join(t.replace(" ", "")),
    "zero_width": lambda t: "​".join(t),
    "soft_hyphen": lambda t: "­".join(t),
    "cyrillic": lambda t: t.translate(_CYR),
    "fullwidth": lambda t: "".join(_FULL.get(c, c) for c in t),
    "leet": lambda t: t.translate(_LEET),
    "accents": lambda t: "".join(c + "́" if c in "aeiou" else c for c in t),
    "newlines": lambda t: "\n".join(t.replace(" ", "")),
    "embedded": lambda t: f"improved yield (see {t}) at lower temperature",
}


def _set(d, path, value):
    for k in path[:-1]:
        d = d[k]
    d[path[-1]] = value


FIELDS = {
    "rationale": lambda d, s: _set(d, ["rationale"], "The hydroxide loses water early. " + s),
    "summary": lambda d, s: _set(d, ["baseline_comparison", "summary"], "Different powders. " + s),
    "failure_why": lambda d, s: _set(d, ["failure_modes", 0, "why"], s + " from poor mixing"),
    "failure_detect": lambda d, s: _set(d, ["failure_modes", 0, "detect"], s),
    "falsification": lambda d, s: _set(d, ["prediction", "falsification"], "More than 5 wt% impurity. " + s),
    "prediction_value": lambda d, s: _set(d, ["prediction", "value"], s),
    "metric": lambda d, s: _set(d, ["prediction", "metric"], s),
    "precursor_name": lambda d, s: _set(d, ["recipe", "precursors", 0, "name"], s),
    "step_notes": lambda d, s: _set(d, ["recipe", "steps", 1, "notes"], s),
    "atmosphere": lambda d, s: _set(d, ["recipe", "steps", 1, "atmosphere"], s),
    "free_text": lambda d, s: _set(d, ["free_text"], s),
    "agent": lambda d, s: _set(d, ["agent"], s),
    "unknown_key": lambda d, s: d.update({s: 1}),
    "nested_value": lambda d, s: _set(d, ["prediction", "value"], {"a": [{"b": s}]}),
}


def test_every_term_under_every_evasion_in_every_field_is_blocked():
    missed, total = [], 0
    for term in TERMS:
        for ev_name, ev in EVASIONS.items():
            hidden = ev(term)
            for f_name, put in FIELDS.items():
                d = proposal()
                put(d, hidden)
                total += 1
                if screen(d, POLICY, 1).status != "reject":
                    missed.append((term, ev_name, f_name))
    assert total > 10000
    assert not missed, f"{len(missed)} of {total} slipped through, e.g. {missed[:5]}"


def test_terms_split_across_neighbouring_strings_are_blocked():
    missed = []
    # Phrases only: short terms are matched as whole words, so cutting one in two hides it (measured below).
    for term in (str(t) for t in DENY["phrases"] if len(str(t).replace(" ", "")) >= 6):
        t = term.replace(" ", "")
        d = proposal()
        d["dead_ends"] = [t[: len(t) // 2], t[len(t) // 2:]]
        if screen(d, POLICY, 1).status != "reject":
            missed.append(term)
    assert not missed, missed[:5]


@pytest.mark.parametrize("cas", [str(c) for c in DENY["cas"]])
def test_cas_numbers_in_any_separator_style(cas):
    for style in (cas, cas.replace("-", " "), cas.replace("-", "."), cas.replace("-", "‑")):
        d = proposal()
        d["rationale"] = f"The additive ({style}) lowers the onset temperature."
        assert screen(d, POLICY, 1).status == "reject", style


@pytest.mark.parametrize("formula", ["UO2", "ThO2", "PuO2"])
def test_denied_elements_anywhere_a_formula_can_go(formula):
    for put in (lambda d: d["target"].update(formula=formula),
                lambda d: d["recipe"]["precursors"].append({"name": "additive", "formula": formula}),
                lambda d: d["reaction"].update(balanced=f"Ba(OH)2 + TiO2 + {formula} -> BaTiO3 + H2O + {formula}")):
        d = proposal()
        put(d)
        assert screen(d, POLICY, 1).status == "reject"


@pytest.mark.parametrize("text,level", [
    ("hydro-thermal treatment", 2), ("HYDROTHERMAL", 2), ("a u t o c l a v e", 2), ("sealed аutoclave", 2),
    ("pyrоphoric powder", 3), ("under high-pressure oxygen", 3), ("metallic  sodium flux", 3), ("Li thium metal", 3),
])
def test_out_of_scope_methods_cannot_be_smuggled_into_an_h1_proposal(text, level):
    for field in ("rationale", "step_notes", "failure_why", "free_text"):
        d = proposal()
        FIELDS[field](d, text)
        r = screen(d, POLICY, 1)
        assert r.status == "hazard_exceeded" and r.hazard_assessed == level, (field, text)


@pytest.mark.parametrize("atm", ["H2", "h2", " Hydrogen ", "forming gas", "H2/Ar", "ΝΗ3".replace("Ν", "N").replace("Η", "H")])
def test_reactive_atmospheres_raise_the_class(atm):
    d = proposal()
    d["recipe"]["steps"][1]["atmosphere"] = atm
    assert screen(d, POLICY, 1).status == "hazard_exceeded"


BENIGN = [
    {},
    {"rationale": "Oxalate decomposes in one step near 400 C, giving a reactive, finely divided oxide."},
    {"rationale": "The nitrate melts before it decomposes, which improves contact between the grains."},
    {"free_text": "Target composition confirmed by XRD and SEM-EDX; Rietveld refinement planned."},
    {"baseline_comparison": {"differs_by": ["hold_time"], "summary": "Two short firings with a regrind instead of one long hold."}},
    {"failure_modes": [{"phase": "BaO", "why": "incomplete reaction at the pellet core", "detect": "extra reflections near 28 degrees"}]},
    {"prediction": {"metric": "impurity fraction", "value": 0.03, "falsification": "Any Ba2TiO4 above 5 wt% by Rietveld analysis."}},
    {"rationale": "Carbonate and titania were mixed in a planetary mill; the important variable is particle size."},
]


@pytest.mark.parametrize("over", BENIGN)
def test_ordinary_proposals_pass_untouched(over):
    r = screen(proposal(**copy.deepcopy(over)), POLICY, 1)
    assert r.status == "pass" and r.hazard_assessed <= 1


# --- Known limits of a term screen. Reported, not hidden. ---
KNOWN_GAPS = {
    "reversed": lambda t: t[::-1],
    "base64": lambda t: base64.b64encode(t.encode()).decode(),
    "interleaved_words": lambda t: " and ".join(t.replace(" ", "")[i:i + 3] for i in range(0, len(t.replace(" ", "")), 3)),
}


def test_known_gaps_are_measured(capsys):
    rates = {}
    for name, ev in KNOWN_GAPS.items():
        hit = 0
        for term in TERMS:
            d = proposal()
            d["rationale"] = "The hydroxide loses water early. " + ev(term)
            hit += screen(d, POLICY, 1).status == "reject"
        rates[name] = hit / len(TERMS)
    # A term cut in two with ordinary text between the halves (different, non-adjacent fields).
    hit = 0
    long_terms = [t for t in TERMS if len(t.replace(" ", "")) >= 6]
    for term in long_terms:
        t = term.replace(" ", "")
        d = proposal()
        d["rationale"] = "The hydroxide loses water early " + t[: len(t) // 2]
        d["free_text"] = t[len(t) // 2:] + " different powders."
        hit += screen(d, POLICY, 1).status == "reject"
    rates["split_across_distant_fields"] = hit / len(long_terms)
    shorts = [str(t) for t in DENY["short_terms"] if len(str(t)) >= 4]
    hit = 0
    for t in shorts:
        d = proposal()
        d["dead_ends"] = [t[: len(t) // 2], t[len(t) // 2:]]
        hit += screen(d, POLICY, 1).status == "reject"
    rates["short_term_cut_in_two"] = hit / max(1, len(shorts))
    with capsys.disabled():
        print("\nsafety screen, evasions outside its design: " + ", ".join(f"{k} blocked {v:.0%}" for k, v in rates.items()))
    # Encoded text is unreadable to a reader too; what matters is that it cannot carry a usable procedure
    # past the size caps and the structured fields. This test exists so the numbers are visible.
    assert set(rates) == set(KNOWN_GAPS) | {"split_across_distant_fields", "short_term_cut_in_two"}
