"""Runs the tiers in order and builds the verdict JSON (architecture s9)."""
from __future__ import annotations

import json
from pathlib import Path

from . import __version__
from .context import Context
from .safety import Policy, screen
from .tiers import t0_schema, t1_balance, t2_citations, t3_recompute, t5_novelty
from .tiers.t2_citations import NetworkFault

MAX_BYTES = 64 * 1024
IMPLEMENTED = {"S", 0, 1, 2, 3, 5}


def _base(ctx: Context) -> dict:
    return {"submission": ctx.file_hash, "path": ctx.rel_path, "task_id": None, "campaign": None, "kind": None,
            "target": None, "verdict": "rejected", "tier_reached": -1, "checks": {}, "hazard_assessed": None,
            "messages": [], "verifier_version": __version__}


def verify(ctx: Context) -> dict:
    v = _base(ctx)
    if len(ctx.raw) > MAX_BYTES:
        v["messages"].append(f"file is larger than {MAX_BYTES} bytes")
        return v
    try:
        doc = json.loads(ctx.raw.decode("utf-8"), parse_constant=_no_constants)
    except (ValueError, RecursionError):
        v["messages"].append("file is not valid UTF-8 JSON")
        return v
    ctx.doc = doc

    campaign = None
    if isinstance(doc, dict):
        for k in ("task_id", "campaign", "kind"):
            if isinstance(doc.get(k), str):
                v[k] = doc[k][:80]
        tgt = doc.get("target")
        if isinstance(tgt, dict) and isinstance(tgt.get("formula"), str):
            v["target"] = tgt["formula"][:120]
        if isinstance(doc.get("campaign"), str):
            campaign = ctx.campaign(doc["campaign"])

    # --- Tier S ---
    try:
        result = screen(doc, Policy.load(ctx.home / "safety"), campaign.get("hazard_class") if campaign else None)
    except RecursionError:
        v["messages"].append("file is nested too deeply")
        return v
    v["hazard_assessed"] = result.hazard_assessed
    if result.status == "reject":
        v.update(verdict="safety_rejected", checks={"S": False}, messages=result.messages, hazard_assessed=None)
        return v
    if result.status == "hazard_exceeded":
        v["checks"]["S"] = False
        v["messages"] += result.messages
        return v
    v["checks"]["S"] = "review" if result.status == "review" else True
    v["messages"] += result.messages

    # --- Tiers 0-2 ---
    required = set(campaign.get("verification_tiers", [])) if campaign else set()
    tiers = [(0, t0_schema), (1, t1_balance), (2, t2_citations)]
    tiers += [(n, t) for n, t in ((3, t3_recompute), (5, t5_novelty)) if n in required]
    for n, tier in tiers:
        try:
            r = tier.run(ctx)
            if n == 5:
                r, novelty = r
        except t3_recompute.TaskFault as e:
            v["verdict"] = "fault"
            v["messages"].append(f"tier {n}: the task or the sandbox is not usable ({e}); will be retried")
            return v
        except NetworkFault as e:
            v["verdict"] = "fault"
            v["messages"].append(f"tier {n}: network fault ({e}); will be retried")
            return v
        v["checks"][str(n)] = r.ok if n != 5 else (novelty if r.ok else False)
        v["messages"] += r.messages
        if r.ok is False:
            if n == 5:
                del v["checks"]["5"]  # the cap is not a novelty finding
            return v
        v["tier_reached"] = n

    if v["checks"]["S"] == "review":
        v["verdict"] = "pending"
    elif required - IMPLEMENTED:
        v["verdict"] = "pending"
        v["messages"].append("further tiers run in the trusted scoring workflow")
    else:
        v["verdict"] = "accepted"
    return v


def _no_constants(name: str):
    raise ValueError(f"{name} is not allowed")


def verify_file(repo_root: Path, home: Path, rel_path: str, pr_author: str | None, offline: bool) -> dict:
    target = (repo_root / rel_path).resolve()
    if repo_root.resolve() not in target.parents or target.is_symlink() or not target.is_file():
        ctx = Context(repo_root, home, rel_path, b"", pr_author, offline)
        v = _base(ctx)
        v["messages"].append("submission file not found or not a regular file")
        return v
    with target.open("rb") as fh:
        raw = fh.read(MAX_BYTES + 1)
    return verify(Context(repo_root, home, rel_path, raw, pr_author, offline))
