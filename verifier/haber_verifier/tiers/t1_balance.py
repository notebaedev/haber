"""Tier 1: mass and charge balance of the stated reaction."""
from __future__ import annotations

import re
from collections import Counter
from fractions import Fraction

from ..context import Context, TierResult
from ..formula import FormulaError, parse

_ARROW = re.compile(r"\s*(?:-+>|=+>|→|⟶|=)\s*")
_TERM = re.compile(r"^\s*(\d+(?:\.\d+)?(?:/\d+)?)?\s*(.+?)\s*$")
_STATE = re.compile(r"\((?:s|l|g|aq)\)$")


def parse_side(side: str) -> tuple[Counter, Fraction]:
    atoms: Counter = Counter()
    charge = Fraction(0)
    # Split on " + " (spaced) so charge suffixes like Fe^3+ survive.
    terms = [t for t in re.split(r"\s+\+\s+", side.strip()) if t]
    if not terms:
        raise FormulaError("empty side")
    for term in terms:
        m = _TERM.match(term)
        if not m:
            raise FormulaError(f"cannot read term {term!r}")
        coeff = Fraction(m.group(1)) if m.group(1) else Fraction(1)
        if coeff <= 0:
            raise FormulaError("coefficients must be positive")
        counts, q = parse(_STATE.sub("", m.group(2)))
        for el, n in counts.items():
            atoms[el] += n * coeff
        charge += q * coeff
    return atoms, charge


def check_reaction(text: str) -> list[str]:
    parts = _ARROW.split(text.strip())
    if len(parts) != 2:
        return ["reaction must have exactly one arrow (->) with terms separated by ' + '"]
    try:
        la, lq = parse_side(parts[0])
        ra, rq = parse_side(parts[1])
    except (FormulaError, ValueError, ZeroDivisionError) as e:
        return [f"reaction could not be parsed: {e}"]
    msgs = []
    for el in sorted(set(la) | set(ra)):
        if la.get(el, 0) != ra.get(el, 0):
            msgs.append(f"{el} is not balanced ({float(la.get(el, 0)):g} vs {float(ra.get(el, 0)):g})")
    if lq != rq:
        msgs.append(f"charge is not balanced ({float(lq):g} vs {float(rq):g})")
    return msgs


def run(ctx: Context) -> TierResult:
    rx = (ctx.doc.get("reaction") or {}).get("balanced")
    if not rx:
        return TierResult(None, ["tier 1: no reaction stated; skipped"])
    msgs = check_reaction(rx)
    return TierResult(not msgs, msgs)
