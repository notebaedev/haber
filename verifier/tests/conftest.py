import hashlib
import json
import sys
from pathlib import Path

import pytest

HOME = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(HOME / "verifier"))

from haber_verifier.verdict import verify_file  # noqa: E402


def good_extract() -> dict:
    src = "datasets/samples/v0/doc-001.txt"
    return {
        "schema_version": "1", "task_id": "ox-0001", "campaign": "oxide-recipes", "handle": "example-user",
        "agent": "test-agent", "model": "model-a", "kind": "extract_recipe",
        "target": {"formula": "BaTiO3", "phase": "tetragonal"},
        "recipe": {
            "precursors": [{"name": "barium carbonate", "formula": "BaCO3", "amount": 19.73, "unit": "g"},
                           {"name": "titanium dioxide", "formula": "TiO2", "amount": 7.99, "unit": "g"}],
            "steps": [{"op": "mill", "temp_c": None, "duration_h": 12, "atmosphere": None, "notes": "ball milled in ethanol"},
                      {"op": "dry", "temp_c": 80, "duration_h": 6, "atmosphere": None, "notes": ""},
                      {"op": "heat", "temp_c": 1100, "duration_h": 4, "atmosphere": "air", "notes": "calcination"},
                      {"op": "press", "temp_c": None, "duration_h": None, "atmosphere": None, "notes": "pellets"},
                      {"op": "heat", "temp_c": 1300, "duration_h": 2, "atmosphere": "air", "notes": "sintering"}],
            "equipment": ["ball mill", "alumina crucible"]},
        "outcome": {"observed_phases": ["tetragonal BaTiO3"], "impurities": ["Ba2TiO4"], "method": "XRD"},
        "reaction": {"balanced": "BaCO3 + TiO2 -> BaTiO3 + CO2"},
        "citations": [
            {"source_ref": src, "field": "recipe.steps[2]", "quote_span": "calcined in an alumina crucible at 1100 C for 4 h in air"},
            {"source_ref": src, "field": "outcome", "quote_span": "tetragonal BaTiO3 as the main phase with a minor Ba2TiO4 impurity"}],
        "not_stated": ["heating rate"], "dead_ends": [], "free_text": "",
    }


def good_audit() -> dict:
    return {
        "schema_version": "1", "task_id": "ua-0001", "campaign": "unit-audit", "handle": "example-user",
        "agent": "test-agent", "model": "model-a", "kind": "audit",
        "findings": [{"location": "row 3, column unit", "issue": "8.14 kg is inconsistent with the other rows", "correction": "g"},
                     {"location": "row 7", "issue": "duplicate of row 6", "correction": None}],
        "citations": [], "free_text": "",
    }


class Repo:
    """A throwaway checkout holding one submission; schemas/safety/tasks come from the real repo."""

    def __init__(self, root: Path):
        self.root = root

    def put(self, doc, *, raw: bytes | None = None, handle=None, hash_=None, campaign=None, task=None) -> str:
        raw = raw if raw is not None else json.dumps(doc, indent=1).encode()
        d = {k: v for k, v in doc.items() if isinstance(v, str) and 0 < len(v) < 60 and v.replace("-", "").isalnum()} \
            if isinstance(doc, dict) else {}
        rel = (f"submissions/{campaign or d.get('campaign', 'oxide-recipes')}/{task or d.get('task_id', 'ox-0001')}/"
               f"{handle or d.get('handle', 'example-user')}-{hash_ or hashlib.sha256(raw).hexdigest()[:12]}.json")
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(raw)
        return rel

    def verify(self, doc, author="example-user", **kw) -> dict:
        return verify_file(self.root, HOME, self.put(doc, **kw), author, offline=True)


@pytest.fixture
def repo(tmp_path):
    return Repo(tmp_path)
