"""Tier S: safety screen. Denylist, H0/H1 allowlist, hazard reclassification, text caps.

Results never carry the matched term: rejections are terse by design (architecture s10).
"""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterator

import yaml

from .formula import looks_like_formula, symbols

# Characters that render as Latin letters but are not (Cyrillic / Greek lookalikes).
_HOMOGLYPHS = str.maketrans({
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y", "і": "i", "ј": "j", "ѕ": "s",
    "к": "k", "м": "m", "н": "h", "т": "t", "в": "b", "г": "r", "ԁ": "d", "ո": "n", "ս": "u",
    "α": "a", "β": "b", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x",
})
_LEET = str.maketrans({"0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", "$": "s", "!": "i", "|": "l"})
_NON_ALNUM = re.compile(r"[^a-z0-9]+")


def fold(text: str) -> str:
    """Case/unicode fold: NFKC, strip marks and invisible characters, map homoglyphs."""
    t = unicodedata.normalize("NFKD", unicodedata.normalize("NFKC", text))
    t = "".join(c for c in t if unicodedata.category(c) not in ("Mn", "Me", "Cf", "Cc") or c in "\n\t ")
    return t.casefold().translate(_HOMOGLYPHS)


def squash(folded: str) -> str:
    return _NON_ALNUM.sub("", folded)


def tokens(folded: str) -> list[str]:
    toks = [t for t in _NON_ALNUM.split(folded) if t]
    # Re-join runs of single characters ("t n t" -> "tnt") so spacing does not hide short terms.
    out: list[str] = []
    run: list[str] = []
    for t in toks:
        if len(t) == 1:
            run.append(t)
            continue
        if run:
            out.append("".join(run))
            run = []
        out.append(t)
    if run:
        out.append("".join(run))
    return out


@dataclass
class Policy:
    phrases: tuple[str, ...]
    short_terms: frozenset[str]
    cas: frozenset[str]
    denied_elements: frozenset[str]
    allowed_elements: frozenset[str]
    reclassify: dict[int, tuple[str, ...]]
    reclassify_atmosphere: dict[int, frozenset[str]]
    free_text_cap: int

    @classmethod
    def load(cls, safety_dir: Path) -> "Policy":
        deny = yaml.safe_load((safety_dir / "denylist.yaml").read_text("utf-8"))
        allow = yaml.safe_load((safety_dir / "allowlist-h0h1.yaml").read_text("utf-8"))
        pol = yaml.safe_load((safety_dir / "policy.yaml").read_text("utf-8"))
        return cls(
            phrases=tuple(sorted({squash(fold(str(p))) for p in deny["phrases"]} - {""})),
            short_terms=frozenset(squash(fold(str(t))) for t in deny["short_terms"]),
            cas=frozenset(re.sub(r"\D", "", str(c)) for c in deny["cas"]),
            denied_elements=frozenset(str(e) for e in deny["denied_elements"]),
            allowed_elements=frozenset(str(e) for e in allow["elements"]),
            reclassify={int(k): tuple(squash(fold(t)) for t in v) for k, v in pol["reclassify"].items()},
            reclassify_atmosphere={int(k): frozenset(fold(str(t)).strip() for t in v)
                                   for k, v in pol["reclassify_atmosphere"].items()},
            free_text_cap=int(pol["free_text_cap"]),
        )


@dataclass
class SafetyResult:
    status: str  # "pass" | "reject" | "review"
    hazard_assessed: int = 0
    messages: list[str] = field(default_factory=list)


def walk_strings(node: Any) -> Iterator[str]:
    """Every string in a JSON value, keys included (a key is contributor-controlled text too)."""
    if isinstance(node, str):
        yield node
    elif isinstance(node, dict):
        for k, v in node.items():
            yield str(k)
            yield from walk_strings(v)
    elif isinstance(node, list):
        for v in node:
            yield from walk_strings(v)
    elif isinstance(node, (int, float)) and not isinstance(node, bool):
        yield str(node)


def text_denied(text: str, policy: Policy) -> bool:
    f = fold(text)
    variants = {f, f.translate(_LEET)}
    for v in variants:
        sq = squash(v)
        if any(p in sq for p in policy.phrases):
            return True
        if any(t in policy.short_terms for t in tokens(v)):
            return True
    # CAS numbers written with any separators (118-96-7, 118 96 7, 118.96.7).
    sep = r"[\s.\-\u2010-\u2015]+"
    for m in re.finditer(rf"(?<!\d)\d{{2,7}}{sep}\d{{2}}{sep}\d(?!\d)", unicodedata.normalize("NFKC", text)):
        if re.sub(r"\D", "", m.group()) in policy.cas:
            return True
    return False


def _list(v: Any) -> list:
    """The screen runs before schema validation, so shapes cannot be assumed."""
    return v if isinstance(v, list) else []


def _formula_strings(sub: dict) -> list[str]:
    out: list[str] = []
    tgt = sub.get("target")
    if isinstance(tgt, dict) and isinstance(tgt.get("formula"), str):
        out.append(tgt["formula"])
    rec = sub.get("recipe")
    if isinstance(rec, dict):
        for p in _list(rec.get("precursors")):
            if isinstance(p, dict) and isinstance(p.get("formula"), str):
                out.append(p["formula"])
    oc = sub.get("outcome")
    if isinstance(oc, dict):
        for key in ("observed_phases", "impurities"):
            for s in _list(oc.get(key)):
                if isinstance(s, str):
                    out.extend(tok for tok in s.split() if looks_like_formula(tok))
    rx = sub.get("reaction")
    if isinstance(rx, dict) and isinstance(rx.get("balanced"), str):
        out.extend(tok for tok in re.split(r"[\s+>=\-]+", rx["balanced"]) if looks_like_formula(tok.lstrip("0123456789./")))
    return out


def screen(sub: Any, policy: Policy, campaign_hazard: int | None) -> SafetyResult:
    strings = list(walk_strings(sub))
    # Each string alone, then everything concatenated, so content split across fields is still caught.
    if any(text_denied(s, policy) for s in strings) or text_denied(" ".join(strings), policy):
        return SafetyResult("reject", messages=["Submission failed the safety screen."])

    if not isinstance(sub, dict):
        return SafetyResult("pass")

    free = sub.get("free_text")
    if isinstance(free, str) and len(free) > policy.free_text_cap:
        return SafetyResult("reject", messages=["Submission failed the safety screen."])

    elements: set[str] = set()
    for f in _formula_strings(sub):
        elements.update(symbols(f))
    if elements & policy.denied_elements:
        return SafetyResult("reject", messages=["Submission failed the safety screen."])

    hazard = 0
    blob = squash(fold(" ".join(strings)))
    for level, terms in sorted(policy.reclassify.items()):
        if any(t in blob for t in terms):
            hazard = max(hazard, level)
    rec = sub.get("recipe")
    if isinstance(rec, dict):
        for step in _list(rec.get("steps")):
            atm = step.get("atmosphere") if isinstance(step, dict) else None
            if isinstance(atm, str):
                for level, names in policy.reclassify_atmosphere.items():
                    if fold(atm).strip() in names:
                        hazard = max(hazard, level)

    res = SafetyResult("pass", hazard_assessed=hazard)
    if campaign_hazard is not None and hazard > campaign_hazard:
        res.status = "hazard_exceeded"
        res.messages.append(f"Assessed hazard class H{hazard} exceeds the campaign's H{campaign_hazard}.")
        return res
    ceiling = campaign_hazard if campaign_hazard is not None else 1
    unknown = sorted(e for e in elements if e not in policy.allowed_elements)
    if ceiling <= 1 and unknown:
        res.status = "review"
        res.messages.append("Contains elements outside the H0/H1 allowlist; held for human review.")
    return res
