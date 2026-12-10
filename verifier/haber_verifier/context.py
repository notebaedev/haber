"""Everything a tier needs to know about one submission file."""
from __future__ import annotations

import hashlib
import json
import os
import re
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml


DEFAULT_API = os.environ.get("HABER_API", "https://haber.science/api")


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
    api_base: str | None = DEFAULT_API   # desk API, for tasks created through the admin interface
    _tasks: dict = field(default_factory=dict)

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
        """A task of this campaign: from the repo manifest, else from the desk API."""
        if not _safe_name(cid) or not _safe_id(task_id):
            return None
        key = (cid, task_id)
        if key not in self._tasks:
            self._tasks[key] = self._repo_task(cid, task_id) or self._api_task(cid, task_id)
        return self._tasks[key]

    def _repo_task(self, cid: str, task_id: str) -> dict | None:
        p = self.home / "tasks" / f"{cid}.json"
        if not p.is_file():
            return None
        for t in json.loads(p.read_text("utf-8")).get("tasks", []):
            if t.get("id") == task_id:
                return {**t, "status": "open"}
        return None

    def _api_get(self, path: str) -> tuple[int, bytes]:
        from .tiers import t2_citations as net  # shares the host allowlist and fault handling
        host = urllib.parse.urlsplit(self.api_base).hostname
        if host:
            net.ALLOWED_HOSTS.add(host)
        return net._get(f"{self.api_base}{path}")

    def _api_task(self, cid: str, task_id: str) -> dict | None:
        if self.offline or not self.api_base:
            return None
        status, body = self._api_get(f"/tasks/{task_id}")
        if status != 200:
            return None
        try:
            t = json.loads(body)
        except ValueError:
            return None
        if not isinstance(t, dict) or t.get("id") != task_id or t.get("campaign") != cid:
            return None
        return {"id": task_id, "kind": t.get("kind"), "input_ref": t.get("input_ref"), "status": t.get("status"),
                "hazard_class": t.get("hazard_class"), "from_api": True}

    def source_text(self, task: dict) -> str | None:
        """Source text for a task: from the desk for admin-created tasks, else from datasets/ in the trusted checkout."""
        if task.get("from_api"):
            status, body = self._api_get(f"/tasks/{task['id']}/source")
            return body.decode("utf-8", errors="replace") if status == 200 else None
        base = (self.home / "datasets").resolve()
        p = (self.home / str(task.get("input_ref"))).resolve()
        if base not in p.parents or not p.is_file():
            return None
        return p.read_text("utf-8", errors="replace")


def _safe_id(s: str) -> bool:
    return isinstance(s, str) and re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,79}", s) is not None


def _safe_name(s: str) -> bool:
    return isinstance(s, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", s) is not None
