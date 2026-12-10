"""Runs the tier 3 calculation in a separate process with hard limits.

The child gets an empty environment, a scratch working directory, CPU, memory, file-size and
process limits, and (where the kernel allows it) its own empty network namespace. It reads one
JSON document on stdin and writes one on stdout. It never runs code from a submission: the only
code is haber_verifier.thermo from the trusted checkout.
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

CPU_SECONDS = 10
WALL_SECONDS = 20
MEMORY_BYTES = 512 * 1024 * 1024
MAX_OUTPUT = 256 * 1024

_BOOT = r"""
import json, os, resource, sys
for lim, val in ((resource.RLIMIT_CPU, int(sys.argv[2])), (resource.RLIMIT_AS, int(sys.argv[3])),
                 (resource.RLIMIT_FSIZE, 0), (resource.RLIMIT_NOFILE, 16), (resource.RLIMIT_CORE, 0)):
    try:
        resource.setrlimit(lim, (val, val))
    except (ValueError, OSError):
        pass
isolated = False
try:
    os.unshare(os.CLONE_NEWUSER | os.CLONE_NEWNET)  # Python 3.12+, Linux, if user namespaces are allowed
    isolated = True
except (AttributeError, OSError):
    pass
try:
    resource.setrlimit(resource.RLIMIT_NPROC, (0, 0))
except (ValueError, OSError):
    pass
sys.path.insert(0, sys.argv[1])
from haber_verifier.thermo import compute
out = compute(json.loads(sys.stdin.read()))
out["network_isolated"] = isolated
sys.stdout.write(json.dumps(out))
"""


class SandboxFault(Exception):
    """The sandbox itself failed (not the submission's fault)."""


class SandboxLimit(Exception):
    """The calculation ran into a resource limit."""


def run(payload: dict) -> dict:
    pkg_parent = str(Path(__file__).resolve().parents[1])
    with tempfile.TemporaryDirectory() as tmp:
        try:
            r = subprocess.run(
                [sys.executable, "-I", "-c", _BOOT, pkg_parent, str(CPU_SECONDS), str(MEMORY_BYTES)],
                input=json.dumps(payload).encode(), capture_output=True, timeout=WALL_SECONDS, cwd=tmp, env={}, check=False)
        except subprocess.TimeoutExpired as e:
            raise SandboxLimit("time limit") from e
        except OSError as e:
            raise SandboxFault(str(e)) from e
    if r.returncode != 0:
        # Killed by a limit (SIGXCPU, SIGKILL) or out of memory: the input was too expensive.
        if r.returncode < 0 or b"MemoryError" in r.stderr:
            raise SandboxLimit("resource limit")
        raise SandboxFault(f"exit {r.returncode}: {r.stderr[-300:].decode('utf-8', 'replace')}")
    if len(r.stdout) > MAX_OUTPUT:
        raise SandboxLimit("output limit")
    try:
        out = json.loads(r.stdout)
    except ValueError as e:
        raise SandboxFault("unreadable output") from e
    if not isinstance(out, dict):
        raise SandboxFault("unreadable output")
    return out
