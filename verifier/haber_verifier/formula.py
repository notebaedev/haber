"""Chemical formula parsing shared by the tiers."""
from __future__ import annotations

import re
from collections import Counter
from fractions import Fraction

ELEMENTS = frozenset("""
H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr
Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb
Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr
Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og
""".split())

_SYMBOL = re.compile(r"[A-Z][a-z]?")
# Loose shape: element symbols, counts, brackets, hydrate dots and non-stoichiometry variables.
_LOOSE = re.compile(r"^(?:[A-Z][a-z]?|\d+(?:\.\d+)?|[()\[\]·•*.\-+xyzδ])+$")
_HYDRATE = re.compile(r"[·•*]")


class FormulaError(ValueError):
    pass


def symbols(text: str) -> list[str]:
    return _SYMBOL.findall(text)


def looks_like_formula(text: str) -> bool:
    """True if every character of `text` fits a formula and every symbol is a real element."""
    t = text.strip()
    if not t or not _LOOSE.match(t):
        return False
    syms = symbols(t)
    return bool(syms) and all(s in ELEMENTS for s in syms)


def unknown_symbols(text: str) -> list[str]:
    return [s for s in symbols(text) if s not in ELEMENTS]


def _num(tok: str) -> Fraction:
    return Fraction(tok)


def _parse_group(s: str, i: int, closer: str | None) -> tuple[Counter, int]:
    out: Counter = Counter()
    n = len(s)
    while i < n:
        ch = s[i]
        if ch in "([":
            inner, i = _parse_group(s, i + 1, ")" if ch == "(" else "]")
            m = re.match(r"\d+(?:\.\d+)?", s[i:])
            mult = _num(m.group()) if m else Fraction(1)
            i += len(m.group()) if m else 0
            for k, v in inner.items():
                out[k] += v * mult
        elif ch in ")]":
            if ch != closer:
                raise FormulaError(f"unbalanced bracket in {s!r}")
            return out, i + 1
        else:
            m = _SYMBOL.match(s, i)
            if not m:
                raise FormulaError(f"unexpected {ch!r} in {s!r}")
            sym = m.group()
            if sym not in ELEMENTS:
                raise FormulaError(f"unknown element {sym!r} in {s!r}")
            i = m.end()
            c = re.match(r"\d+(?:\.\d+)?", s[i:])
            out[sym] += _num(c.group()) if c else Fraction(1)
            i += len(c.group()) if c else 0
    if closer is not None:
        raise FormulaError(f"unbalanced bracket in {s!r}")
    return out, i


def parse(formula: str) -> tuple[Counter, int]:
    """Strict parse -> (element counts, charge). Supports brackets, decimals, hydrates
    (CuSO4·5H2O) and a charge suffix (Fe^3+, SO4^2-)."""
    s = re.sub(r"\s+", "", formula)
    if not s:
        raise FormulaError("empty formula")
    charge = 0
    m = re.search(r"\^(\d*)([+-])$", s)
    if m:
        charge = int(m.group(1) or 1) * (1 if m.group(2) == "+" else -1)
        s = s[: m.start()]
    total: Counter = Counter()
    for part in _HYDRATE.split(s):
        if not part:
            raise FormulaError(f"empty part in {formula!r}")
        m = re.match(r"\d+(?:\.\d+)?", part)
        mult = _num(m.group()) if m else Fraction(1)
        body = part[len(m.group()):] if m else part
        counts, _ = _parse_group(body, 0, None)
        if not counts:
            raise FormulaError(f"no elements in {formula!r}")
        for k, v in counts.items():
            total[k] += v * mult
    return total, charge


_ARROW = re.compile(r"\s*(?:-+>|=+>|→|⟶|=)\s*")
_TERM = re.compile(r"^\s*(\d+(?:\.\d+)?(?:/\d+)?)?\s*(.+?)\s*$")
_STATE = re.compile(r"\((?:s|l|g|aq)\)$")


def reaction_terms(text: str) -> tuple[list[tuple[Fraction, str]], list[tuple[Fraction, str]]]:
    """Split a reaction into (coefficient, formula) terms for each side. Same grammar as tier 1."""
    parts = _ARROW.split(text.strip())
    if len(parts) != 2:
        raise FormulaError("reaction must have exactly one arrow")
    sides = []
    for side in parts:
        terms = []
        for term in (t for t in re.split(r"\s+\+\s+", side.strip()) if t):
            m = _TERM.match(term)
            if not m:
                raise FormulaError(f"cannot read term {term!r}")
            try:
                coeff = Fraction(m.group(1)) if m.group(1) else Fraction(1)
            except ZeroDivisionError as e:
                raise FormulaError("bad coefficient") from e
            if coeff <= 0:
                raise FormulaError("coefficients must be positive")
            terms.append((coeff, _STATE.sub("", m.group(2))))
        if not terms:
            raise FormulaError("empty side")
        sides.append(terms)
    return sides[0], sides[1]


def composition(formula: str) -> Counter:
    """Element counts of a neutral species. Ions are refused: phase data is for neutral phases."""
    counts, charge = parse(formula)
    if charge:
        raise FormulaError(f"{formula!r} is an ion; only neutral species can be looked up")
    return counts


def reduced(formula: str) -> str:
    """Canonical reduced formula ("Ba2Ti2O6" -> "BaO3Ti"), used to compare species written differently."""
    counts = composition(formula)
    from math import gcd
    den = 1
    for v in counts.values():
        den = den * v.denominator // gcd(den, v.denominator)
    ints = {k: int(v * den) for k, v in counts.items()}
    g = 0
    for v in ints.values():
        g = gcd(g, v)
    return "".join(f"{el}{'' if n // g == 1 else n // g}" for el, n in sorted(ints.items()))
