"""CLI: python -m haber_verifier <submissions/.../file.json> [options]

Writes one verdict JSON. Exit code is 0 whenever a verdict was produced (including rejections);
an internal error produces a `fault` verdict and exit code 0 so the pipeline can retry it.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import traceback
from pathlib import Path

from . import __version__
from .verdict import verify_file


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="haber_verifier")
    ap.add_argument("path", help="submission path relative to --repo-root")
    ap.add_argument("--repo-root", default=".", help="checkout containing the submission (treated as data)")
    ap.add_argument("--home", default=os.environ.get("HABER_VERIFIER_HOME"),
                    help="trusted checkout providing schemas, safety lists, campaigns, tasks and datasets")
    ap.add_argument("--pr-author", default=None, help="GitHub login of the PR author")
    ap.add_argument("--offline", action="store_true", help="do not contact doi.org, arxiv.org or the haber desk")
    ap.add_argument("--out", default="-", help="where to write the verdict JSON (default stdout)")
    a = ap.parse_args(argv)

    home = Path(a.home) if a.home else Path(__file__).resolve().parents[2]
    try:
        verdict = verify_file(Path(a.repo_root), home, a.path, a.pr_author, a.offline)
    except Exception:  # noqa: BLE001 - any internal failure is an infrastructure fault, never a strike
        traceback.print_exc(file=sys.stderr)
        verdict = {"submission": "", "path": a.path, "verdict": "fault", "tier_reached": -1, "checks": {},
                   "messages": ["internal verifier error; will be retried"], "verifier_version": __version__}
    text = json.dumps(verdict, indent=1, sort_keys=True) + "\n"
    if a.out == "-":
        sys.stdout.write(text)
    else:
        Path(a.out).write_text(text, "utf-8")
    return 0
