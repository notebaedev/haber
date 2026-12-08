#!/usr/bin/env python3
"""Trusted stage of the submission pipeline (see .github/workflows/merge.yml).

Reads stage 1's pr.json only to learn which PR to look at, then re-derives everything else from
the GitHub API and re-runs the verifier from this (default-branch) checkout. Writes:
  out/comment.md, out/event.json, out/sidecar.json  and step outputs pr, verdict, sidecar.
"""
from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "verifier"))

from check_pr_paths import check  # noqa: E402
from haber_verifier.verdict import verify_file  # noqa: E402

REPO = os.environ["GITHUB_REPOSITORY"]
HOME = Path(__file__).resolve().parents[1]


def gh(*args: str) -> str:
    return subprocess.run(["gh", "api", *args], check=True, capture_output=True, text=True).stdout


def output(**kv: str) -> None:
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as fh:
        for k, v in kv.items():
            fh.write(f"{k}={v}\n")


def main() -> int:
    out = Path("out")
    out.mkdir(exist_ok=True)
    head_sha = os.environ["RUN_HEAD_SHA"]
    try:
        pr_number = int(json.loads(Path("stage1/pr.json").read_text("utf-8"))["pr_number"])
    except (OSError, ValueError, KeyError, TypeError):
        print("no usable stage 1 output; nothing to do")
        output(pr="", verdict="")
        return 0

    pr = json.loads(gh(f"repos/{REPO}/pulls/{pr_number}"))
    # The PR must still be open and still point at the commit stage 1 ran on.
    if pr["state"] != "open" or pr["head"]["sha"] != head_sha or pr["base"]["repo"]["full_name"] != REPO:
        print("PR is closed or has moved on; nothing to do")
        output(pr="", verdict="")
        return 0
    author = pr["user"]["login"]

    files = gh(f"repos/{REPO}/pulls/{pr_number}/files", "--paginate", "--jq", ".[] | [.status, .filename] | @tsv")
    path, error = check(files.splitlines())
    doc: dict = {}
    if error:
        verdict = {"submission": "", "verdict": "rejected", "tier_reached": -1, "checks": {}, "messages": [error], "verifier_version": "paths"}
    elif os.environ.get("RUN_CONCLUSION") != "success":
        verdict = {"submission": "", "verdict": "fault", "tier_reached": -1, "checks": {},
                   "messages": ["stage 1 did not complete; will be retried"], "verifier_version": "pipeline"}
    else:
        # Fetch the file by commit SHA from the head repo and verify it here. Data only.
        head_repo = pr["head"]["repo"]["full_name"]
        blob = json.loads(gh(f"repos/{head_repo}/contents/{path}?ref={head_sha}"))
        raw = base64.b64decode(blob["content"])
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / path
            target.parent.mkdir(parents=True)
            target.write_bytes(raw)
            verdict = verify_file(Path(tmp), HOME, path, author, offline=False)
        try:
            parsed = json.loads(raw)
            doc = parsed if isinstance(parsed, dict) else {}
        except ValueError:
            doc = {}

    v = verdict["verdict"]
    # The comment is terse for safety rejections by design: no detail about what matched.
    lines = [f"**haber verdict: {v.upper().replace('_', ' ')}**", ""]
    lines += [f"- {m}" for m in verdict["messages"][:15]]
    if v == "fault":
        lines.append("\nThis is an infrastructure problem, not your error. Do not resubmit unless asked.")
    if v == "pending":
        lines.append("\nHeld for maintainer review.")
    (out / "comment.md").write_text("\n".join(lines) + "\n", "utf-8")

    def short(key: str) -> str | None:
        val = doc.get(key)
        return val[:80] if isinstance(val, str) else None

    event = {"sent_at": int(time.time() * 1000), "pr_number": pr_number, "pr_url": pr["html_url"],
             "author_login": author, "author_id": pr["user"]["id"], "agent": short("agent"), "model": short("model"),
             "verdict": verdict}
    (out / "event.json").write_text(json.dumps(event), "utf-8")
    sidecar = ""
    if v == "accepted" and path:
        sidecar = path[: -len(".json")] + ".verdict.json"
        (out / "sidecar.json").write_text(json.dumps({**event, "decided_at": event["sent_at"]}, indent=1, sort_keys=True) + "\n", "utf-8")
    # A verdict with no artifact hash cannot be recorded by the desk; the PR comment is enough.
    output(pr=str(pr_number), verdict=v, sidecar=sidecar)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
