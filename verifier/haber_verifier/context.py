"""Everything a tier needs to know about one submission file."""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml


@dataclass
class TierResult:
    ok: bool | None  # None = tier does not apply to this submission
    messages: list[str] = field(default_factory=list)


@dataclass
class Context:
    repo_root: Path          # the repository checkout under test (data)
    home: Path               # where schemas/ and safety/ are read from (trusted base checkout)
    rel_path: str            # submissions/<campaign>/<task_id>/<handle>-<hash>.json
    raw: bytes
    pr_author: str | None
    offline: bool
    doc: Any = None

    @property
    def file_hash(self) -> str:
        return hashlib.sha256(self.raw).hexdigest()[:12]

    def campaign(self, cid: str) -> dict | None:
        if not _safe_name(cid):
            return None
        p = self.home / "campaigns" / f"{cid}.yaml"
        if not p.is_file():
            return None
        return yaml.safe_load(p.read_text("utf-8"))

    def task(self, cid: str, task_id: str) -> dict | None:
        if not _safe_name(cid):
            return None
        p = self.home / "tasks" / f"{cid}.json"
        if not p.is_file():
            return None
        for t in json.loads(p.read_text("utf-8")).get("tasks", []):
            if t.get("id") == task_id:
                return t
        return None

    def source_text(self, input_ref: str) -> str | None:
        """Source text for a task, only from datasets/ inside the trusted checkout."""
        base = (self.home / "datasets").resolve()
        p = (self.home / input_ref).resolve()
        if base not in p.parents or not p.is_file():
            return None
        return p.read_text("utf-8", errors="replace")


def _safe_name(s: str) -> bool:
    return isinstance(s, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", s) is not None
