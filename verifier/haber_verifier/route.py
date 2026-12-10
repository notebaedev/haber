"""Shared pieces for route proposals: the task brief, the route key, and what a recipe's heating looks like."""
from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

from jsonschema import Draft202012Validator

from .formula import FormulaError, reduced

THERMAL_OPS = ("heat", "anneal")
# Reagents the air supplies; they may appear in a reaction without being listed as precursors.
AMBIENT = frozenset({"O2", "H2O", "CO2", "N2"})


@lru_cache(maxsize=4)
def _brief_validator(schema_path: str) -> Draft202012Validator:
    return Draft202012Validator(json.loads(Path(schema_path).read_text("utf-8")))


def load_brief(home: Path, text: str | None) -> tuple[dict | None, str | None]:
    """Parse and validate a task's route brief. Returns (brief, problem)."""
    if text is None:
        return None, "the task's brief is not available to the verifier"
    try:
        brief = json.loads(text)
    except ValueError:
        return None, "the task's brief is not valid JSON"
    v = _brief_validator(str(home / "packages/schema/schemas/route-brief.schema.json"))
    err = next(iter(v.iter_errors(brief)), None)
    if err is not None:
        return None, f"the task's brief does not match the brief schema ({'/'.join(str(p) for p in err.absolute_path)})"
    return brief, None


def precursor_set(formulas: list[str]) -> frozenset[str] | None:
    try:
        return frozenset(reduced(f) for f in formulas)
    except (FormulaError, ValueError):
        return None


def thermal_steps(steps: list[dict]) -> list[dict]:
    return [s for s in steps if s.get("op") in THERMAL_OPS and s.get("temp_c") is not None]


def peak_temp(steps: list[dict]) -> float | None:
    temps = [s["temp_c"] for s in thermal_steps(steps)]
    return max(temps) if temps else None


def total_hold(steps: list[dict]) -> float | None:
    hs = [s.get("duration_h") for s in thermal_steps(steps)]
    return sum(hs) if hs and all(h is not None for h in hs) else None


def _temp_bucket(t: float) -> int:
    return int(round(t / 50.0) * 50)


def _hold_bucket(h: float | None) -> str:
    if h is None:
        return "?"
    for limit, name in ((1, "<1h"), (4, "1-4h"), (12, "4-12h"), (48, "12-48h")):
        if h < limit:
            return name
    return ">=48h"


def route_key(precursors: list[str], steps: list[dict]) -> str | None:
    """Two routes with the same key are near-identical: same precursors (however written), the same
    sequence of operations, heating temperatures within the same 50 C band and holds in the same band."""
    ps = precursor_set(precursors)
    if ps is None:
        return None
    parts = []
    for s in steps:
        op = s.get("op")
        if op in THERMAL_OPS and s.get("temp_c") is not None:
            parts.append(f"{op}@{_temp_bucket(s['temp_c'])}/{_hold_bucket(s.get('duration_h'))}")
        elif op in ("mix", "mill", "press", "wash"):
            parts.append(op)
    # Consecutive repeats of a mechanical step say nothing about the route.
    dedup = [p for i, p in enumerate(parts) if i == 0 or p != parts[i - 1] or "@" in p]
    return "+".join(sorted(ps)) + " | " + " > ".join(dedup)


def matches_known(precursors: list[str], steps: list[dict], known: dict) -> bool:
    """Is this recipe the same route as a known one? A known route may give full steps or only a peak temperature."""
    ps, kp = precursor_set(precursors), precursor_set(known.get("precursors", []))
    if ps is None or kp is None or ps != kp:
        return False
    if known.get("steps"):
        return route_key(precursors, steps) == route_key(known["precursors"], known["steps"])
    kt, t = known.get("peak_temp_c"), peak_temp(steps)
    if kt is None or t is None:
        return True
    return abs(t - kt) <= 50
