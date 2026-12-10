"""Tier 0: schema, path/hash, handle = PR author, task and campaign match, units, element symbols."""
from __future__ import annotations

import json
import re

from jsonschema import Draft202012Validator

from ..context import Context, TierResult
from ..formula import looks_like_formula, unknown_symbols

PATH_RE = re.compile(r"^submissions/([a-z0-9][a-z0-9-]*)/([a-z0-9][a-z0-9._-]*)/([A-Za-z0-9-]+)-([a-f0-9]{12})\.json$")


def run(ctx: Context) -> TierResult:
    msgs: list[str] = []
    doc = ctx.doc
    schema = json.loads((ctx.home / "packages/schema/schemas/submission.schema.json").read_text("utf-8"))
    errors = sorted(Draft202012Validator(schema).iter_errors(doc), key=lambda e: list(e.absolute_path))
    for e in errors[:10]:
        loc = "/".join(str(p) for p in e.absolute_path) or "(root)"
        msgs.append(f"schema: {loc}: {e.message[:160]}")
    if errors:
        return TierResult(False, msgs)

    m = PATH_RE.match(ctx.rel_path)
    if not m:
        return TierResult(False, ["path must be submissions/<campaign>/<task_id>/<handle>-<sha256 first 12>.json"])
    p_campaign, p_task, p_handle, p_hash = m.groups()
    if p_campaign != doc["campaign"]:
        msgs.append("path campaign does not match the artifact's campaign")
    if p_task != doc["task_id"]:
        msgs.append("path task_id does not match the artifact's task_id")
    if p_handle.lower() != doc["handle"].lower():
        msgs.append("path handle does not match the artifact's handle")
    if p_hash != ctx.file_hash:
        msgs.append(f"file name hash does not match the sha256 of the file contents (expected {ctx.file_hash})")
    if ctx.pr_author is not None and ctx.pr_author.lower() != doc["handle"].lower():
        msgs.append("handle must equal the PR author")

    campaign = ctx.campaign(doc["campaign"])
    task = ctx.task(doc["campaign"], doc["task_id"]) if campaign else None
    if campaign is None:
        msgs.append("unknown campaign")
    elif campaign.get("status") != "open":
        msgs.append("campaign is not open")
    elif task is None:
        msgs.append("unknown task for this campaign")
    elif task.get("status") == "retired":
        msgs.append("this task has been retired")
    else:
        if task["kind"] != doc["kind"]:
            msgs.append(f"kind must be {task['kind']} for this task")
        if doc["kind"] not in campaign.get("task_kinds", []):
            msgs.append("kind is not allowed in this campaign")

    tgt = doc.get("target")
    if tgt:
        bad = unknown_symbols(tgt["formula"])
        if bad or not looks_like_formula(tgt["formula"]):
            msgs.append(f"target.formula is not a valid formula{' (unknown symbols: ' + ', '.join(bad) + ')' if bad else ''}")
    recipe = doc.get("recipe") or {}
    for i, p in enumerate(recipe.get("precursors", [])):
        if not looks_like_formula(p["formula"]):
            msgs.append(f"recipe.precursors[{i}].formula is not a valid formula")
        if (p.get("amount") is None) != (p.get("unit") is None):
            msgs.append(f"recipe.precursors[{i}]: amount and unit must be given together (or both null)")
    for i, s in enumerate(recipe.get("steps", [])):
        if s["op"] in ("mix", "mill", "press", "wash") and s.get("temp_c") is not None and s["temp_c"] > 400:
            msgs.append(f"recipe.steps[{i}]: {s['op']} at {s['temp_c']} C looks like a unit error")
    for i, c in enumerate(doc.get("citations", [])):
        if not any(c.get(k) for k in ("doi", "arxiv", "source_ref")):
            msgs.append(f"citations[{i}] needs a doi, arxiv id or source_ref")
    return TierResult(not msgs, msgs)
