#!/usr/bin/env python3
"""A submission PR may add exactly one file: submissions/<campaign>/<task>/<handle>-<hash>.json.

Used by both pipeline stages. Input is `status<TAB>filename` lines from the GitHub API.
Prints `path=<file>` or `error=<reason>` (GitHub Actions output format).
With --verdict <reason>, prints a rejected verdict JSON for that reason instead.
"""
import json
import re
import sys

PATH_RE = re.compile(r"^submissions/[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9._-]*/[A-Za-z0-9-]+-[a-f0-9]{12}\.json$")


def check(lines: list[str]) -> tuple[str | None, str | None]:
    rows = [l.rstrip("\n").split("\t", 1) for l in lines if l.strip()]
    if len(rows) != 1:
        return None, f"a submission PR must change exactly one file (this one changes {len(rows)})"
    status, name = rows[0]
    if status != "added":
        return None, "the submission file must be newly added, not modified, renamed or removed"
    if not PATH_RE.match(name):
        return None, "the only allowed path is submissions/<campaign>/<task_id>/<handle>-<sha256 first 12>.json"
    return name, None


def main() -> int:
    if len(sys.argv) == 3 and sys.argv[1] == "--verdict":
        json.dump({"submission": "", "verdict": "rejected", "tier_reached": -1, "checks": {},
                   "messages": [sys.argv[2][:300]], "verifier_version": "paths"}, sys.stdout)
        return 0
    path, error = check(open(sys.argv[1], encoding="utf-8").readlines())
    print(f"path={path or ''}")
    print(f"error={error or ''}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
