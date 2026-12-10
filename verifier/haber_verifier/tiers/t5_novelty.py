"""Tier 5: is this route already known, and has it already been proposed too often?

Looks the route up in three places, all in the trusted checkout or the task itself:
  - the baseline and known routes in the task's brief;
  - recipes already extracted from the literature and accepted for the same target;
  - earlier accepted proposals for the same target in the same campaign (for the cap).
"known" is a valid result, not a rejection. "novel_candidate" means only that this lookup found
no match; it is not a literature search (that is what known_already tasks are for).
"""
from __future__ import annotations

import json
from pathlib import Path

from ..context import Context, TierResult
from ..formula import FormulaError, reduced
from ..route import load_brief, matches_known, route_key

MAX_FILE = 64 * 1024


def accepted(home: Path, campaign: str | None = None):
    """Accepted submissions in the trusted checkout: those with a verdict sidecar next to them."""
    base = home / "submissions"
    if not base.is_dir():
        return
    for side in sorted(base.glob(f"{campaign or '*'}/*/*.verdict.json")):
        sub = side.with_name(side.name[: -len(".verdict.json")] + ".json")
        try:
            if not sub.is_file() or sub.is_symlink() or sub.stat().st_size > MAX_FILE:
                continue
            doc = json.loads(sub.read_text("utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(doc, dict):
            yield sub, doc


def _recipe(doc: dict) -> tuple[list[str], list[dict]] | None:
    rec = doc.get("recipe")
    if not isinstance(rec, dict):
        return None
    try:
        return [p["formula"] for p in rec.get("precursors", [])], list(rec.get("steps", []))
    except (KeyError, TypeError):
        return None


def _same_target(doc: dict, key: str) -> bool:
    try:
        return reduced(doc["target"]["formula"]) == key
    except (KeyError, TypeError, FormulaError, ValueError):
        return False


def run(ctx: Context) -> tuple[TierResult, str | None]:
    """Returns (result, novelty). novelty is None when the tier does not apply."""
    doc = ctx.doc
    if doc["kind"] != "propose_route":
        return TierResult(None), None
    task = ctx.task(doc["campaign"], doc["task_id"])
    brief, _ = load_brief(ctx.home, ctx.source_text(task) if task else None)
    precursors = [p["formula"] for p in doc["recipe"]["precursors"]]
    steps = doc["recipe"]["steps"]
    key = route_key(precursors, steps)
    target = reduced(doc["target"]["formula"])
    campaign = ctx.campaign(doc["campaign"]) or {}
    cap = (campaign.get("proposals") or {}).get("max_similar_per_target")

    same = 0
    for path, other in accepted(ctx.home, doc["campaign"]):
        if other.get("kind") != "propose_route" or not _same_target(other, target) or path.name.endswith(f"-{ctx.file_hash}.json"):
            continue
        r = _recipe(other)
        if r and route_key(*r) == key:
            same += 1
    if cap is not None and same >= cap:
        return TierResult(False, [f"this route has already been accepted {same} time(s) for this target, which is the limit; propose a different one"]), None

    known_as = None
    if brief:
        if matches_known(precursors, steps, brief["baseline"]):
            known_as = "the task's baseline"
        elif any(matches_known(precursors, steps, k) for k in brief.get("known_routes", [])):
            known_as = "a known route listed in the task"
    if known_as is None:
        for _, other in accepted(ctx.home):
            if other.get("kind") != "extract_recipe" or not _same_target(other, target):
                continue
            r = _recipe(other)
            if r and matches_known(precursors, steps, {"precursors": r[0], "steps": r[1]}):
                known_as = "a recipe already extracted from the literature"
                break
    if known_as:
        return TierResult(True, [f"tier 5: this route matches {known_as}; recorded as known"]), "known"
    msg = "tier 5: no match among the task's known routes or accepted recipes; this is not a literature search"
    if same:
        msg += f" ({same} earlier accepted proposal(s) of the same route)"
    return TierResult(True, [msg]), "novel_candidate"
