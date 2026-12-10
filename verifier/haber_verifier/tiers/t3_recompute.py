"""Tier 3: recompute what a route proposal states, from the task's own data.

Checks, for propose_route only:
  - the proposal is for the task's target and really differs from the baseline in the ways it says;
  - the reaction uses the recipe's precursors and yields the target;
  - the stated reaction enthalpy follows from the task's phase data (recomputed in the sandbox);
  - no competing assemblage in that data is lower than the stated products by more than the margin;
  - the failure modes name real phases of the same chemistry.
A pass means the proposal is consistent with the supplied data. It does not mean the route works.
"""
from __future__ import annotations

from .. import sandbox
from ..context import Context, TierResult
from ..formula import FormulaError, composition, reaction_terms, reduced
from ..route import AMBIENT, load_brief, peak_temp, precursor_set, thermal_steps, total_hold


class TaskFault(Exception):
    """The task or the sandbox is broken; not the contributor's fault."""


def _tolerance(value: float) -> float:
    return max(2.0, 0.01 * abs(value))


def _ops(steps: list[dict]) -> list[str]:
    return [s["op"] for s in steps if s.get("op") not in ("cool", "dry")]


def check_differences(doc: dict, baseline: dict) -> list[str]:
    msgs: list[str] = []
    steps = doc["recipe"]["steps"]
    ps = precursor_set([p["formula"] for p in doc["recipe"]["precursors"]])
    bp = precursor_set(baseline["precursors"])
    claims = doc["baseline_comparison"]["differs_by"]
    held = 0
    for claim in claims:
        if claim == "precursors":
            ok = ps is not None and ps != bp
            why = "the precursors are the same as the baseline's"
        elif claim == "peak_temperature":
            t, b = peak_temp(steps), baseline.get("peak_temp_c")
            if b is None:
                msgs.append("note: the baseline gives no peak temperature, so that claim was not checked")
                continue
            ok = t is not None and t < b
            why = f"the peak temperature is not below the baseline's {b:g} C"
        elif claim == "hold_time":
            h, b = total_hold(steps), baseline.get("total_hold_h")
            if b is None:
                msgs.append("note: the baseline gives no total hold time, so that claim was not checked")
                continue
            ok = h is not None and h < b
            why = f"the total hold is not below the baseline's {b:g} h"
        elif claim == "step_order":
            if not baseline.get("steps"):
                msgs.append("note: the baseline gives no steps, so the step-order claim was not checked")
                continue
            ok = _ops(steps) != _ops(baseline["steps"])
            why = "the sequence of operations is the same as the baseline's"
        else:  # feedstock: a cost or availability claim, which data here cannot settle
            ok = ps is not None and ps != bp
            why = "a different feedstock needs different precursors from the baseline"
        if ok:
            held += 1
        else:
            msgs.append(f"baseline_comparison: claims a different {claim.replace('_', ' ')}, but {why}")
    if not any(not m.startswith("note:") for m in msgs) and held == 0:
        msgs.append("baseline_comparison: no stated difference from the baseline could be checked")
    return msgs


def run(ctx: Context) -> TierResult:
    doc = ctx.doc
    if doc["kind"] != "propose_route":
        return TierResult(None)
    task = ctx.task(doc["campaign"], doc["task_id"])
    brief, problem = load_brief(ctx.home, ctx.source_text(task) if task else None)
    if brief is None:
        raise TaskFault(problem)

    msgs: list[str] = []
    try:
        if reduced(doc["target"]["formula"]) != reduced(brief["target"]["formula"]):
            return TierResult(False, [f"target must be the task's target, {brief['target']['formula']}"])
        left, right = reaction_terms(doc["reaction"]["balanced"])
        left_keys = {reduced(f): f for _, f in left}
        elements = set()
        for _, f in left + right:
            elements |= set(composition(f))
    except (FormulaError, ValueError) as e:
        return TierResult(False, [f"reaction or target could not be read: {e}"])

    steps = doc["recipe"]["steps"]
    if not thermal_steps(steps):
        msgs.append("recipe needs at least one heat or anneal step with a temperature")
    ps = precursor_set([p["formula"] for p in doc["recipe"]["precursors"]])
    if ps is None:
        msgs.append("recipe precursors must be plain formulas")
    else:
        missing = sorted(ps - set(left_keys))
        extra = sorted(left_keys[k] for k in set(left_keys) - ps if left_keys[k] not in AMBIENT and k not in {reduced(a) for a in AMBIENT})
        if missing:
            msgs.append("these recipe precursors do not appear as reactants: " + ", ".join(missing))
        if extra:
            msgs.append("these reactants are not recipe precursors: " + ", ".join(extra))

    notes: list[str] = []
    for m in check_differences(doc, brief["baseline"]):
        (notes if m.startswith("note:") else msgs).append(m)

    target_key = reduced(brief["target"]["formula"])
    for i, fm in enumerate(doc["failure_modes"]):
        try:
            comp = composition(fm["phase"])
        except (FormulaError, ValueError):
            msgs.append(f"failure_modes[{i}].phase must be a formula")
            continue
        if reduced(fm["phase"]) == target_key:
            msgs.append(f"failure_modes[{i}].phase is the target itself")
        elif not set(comp) <= elements:
            msgs.append(f"failure_modes[{i}].phase contains elements that are not in the reaction")
    if msgs:
        return TierResult(False, msgs + notes)

    pd = brief["phase_data"]
    try:
        out = sandbox.run({"reaction": doc["reaction"]["balanced"], "target": brief["target"]["formula"],
                           "entries": pd["entries"], "temp_c": peak_temp(steps), "margin_kj_mol": pd.get("margin_kj_mol", 10)})
    except sandbox.SandboxLimit as e:
        return TierResult(False, [f"the calculation exceeded the sandbox's {e}"])
    except sandbox.SandboxFault as e:
        raise TaskFault(f"sandbox: {e}") from e
    if not out.get("ok"):
        if out.get("task_error"):
            raise TaskFault(out.get("error", "phase data"))
        return TierResult(False, [str(out.get("error"))])

    stated, got = doc["reaction"]["delta_h_kj_mol"], out["delta_h_kj_mol"]
    if abs(stated - got) > _tolerance(got):
        msgs.append(f"reaction.delta_h_kj_mol is {stated:g}, but the task's phase data gives {got:.1f} kJ per mole of target")
    margin = pd.get("margin_kj_mol", 10)
    basis = f"G at {out['temp_c']:g} C" if out["basis"] == "G" else "enthalpy only (the phase data has no entropies)"
    if out["gap_kj_mol"] > margin:
        same = set(out["assemblage"]) == {f for _, f in left}
        msgs.append(
            ("the reaction is not favourable" if same else "a competing set of phases is more stable than the stated products")
            + f" by {out['gap_kj_mol']:.1f} kJ per mole of target ({basis}): " + " + ".join(out["assemblage"]))
    else:
        notes.append(f"note: recomputed dH = {got:.1f} kJ/mol; stated products are within {margin:g} kJ/mol of the most stable set ({basis})")
        named = set()
        for fm in doc["failure_modes"]:
            named.add(reduced(fm["phase"]))
        unnamed = [f for f in out["assemblage"] if reduced(f) not in named and f not in out["products"]]
        if out["gap_kj_mol"] > 0.5 and unnamed:
            notes.append("note: close competing phases not named in failure_modes: " + ", ".join(unnamed))
    return TierResult(not msgs, msgs + notes)
