"""Reaction energies and competing phases from a task's phase data.

Pure standard-library code with no I/O: it is run by sandbox.py in a separate, resource-limited
process. Inputs are JSON; nothing from a submission is ever executed.

Energies are formation enthalpies per formula unit (kJ/mol). When every entry also has an entropy
and a temperature is given, G = H - T*S is used for the competing-phase check; gases are taken at
their standard state. This is a consistency check against the supplied data, not a prediction
that a route works.
"""
from __future__ import annotations

from .formula import FormulaError, composition, reaction_terms, reduced

EPS = 1e-9


def simplex_min(cost: list[float], rows: list[list[float]], rhs: list[float]) -> tuple[float, list[float]] | None:
    """Minimise cost.x subject to rows.x = rhs, x >= 0 (rhs >= 0). Big-M tableau with Bland's rule."""
    m, n = len(rows), len(cost)
    big = 1e6 * (1.0 + max((abs(c) for c in cost), default=0.0))
    # Columns: n real variables, then one artificial per row.
    tab = [list(map(float, rows[i])) + [1.0 if j == i else 0.0 for j in range(m)] + [float(rhs[i])] for i in range(m)]
    c = list(map(float, cost)) + [big] * m
    basis = [n + i for i in range(m)]
    for _ in range(20000):
        # Reduced costs.
        entering = -1
        for j in range(n + m):
            if j in basis:
                continue
            red = c[j] - sum(c[basis[i]] * tab[i][j] for i in range(m))
            if red < -1e-7:
                entering = j
                break  # Bland: lowest index
        if entering < 0:
            x = [0.0] * (n + m)
            for i in range(m):
                x[basis[i]] = tab[i][-1]
            if any(x[n + i] > 1e-6 for i in range(m)):
                return None  # infeasible
            return sum(cost[j] * x[j] for j in range(n)), x[:n]
        leave, best = -1, None
        for i in range(m):
            a = tab[i][entering]
            if a > EPS:
                ratio = tab[i][-1] / a
                if best is None or ratio < best - 1e-12 or (abs(ratio - best) <= 1e-12 and basis[i] < basis[leave]):
                    leave, best = i, ratio
        if leave < 0:
            return None  # unbounded; cannot happen with positive compositions
        piv = tab[leave][entering]
        tab[leave] = [v / piv for v in tab[leave]]
        for i in range(m):
            if i != leave and abs(tab[i][entering]) > 0:
                f = tab[i][entering]
                tab[i] = [v - f * w for v, w in zip(tab[i], tab[leave])]
        basis[leave] = entering
    return None


def compute(p: dict) -> dict:
    """p: {reaction, target, entries:[{formula,h_kj_mol,s_j_mol_k?}], temp_c, margin_kj_mol}"""
    try:
        left, right = reaction_terms(p["reaction"])
        target_key = reduced(p["target"])
    except FormulaError as e:
        return {"ok": False, "error": f"reaction could not be read: {e}"}

    entries = p["entries"]
    temp_c = p.get("temp_c")
    use_g = temp_c is not None and all(e.get("s_j_mol_k") is not None for e in entries)
    t_k = (temp_c + 273.15) if use_g else 0.0

    # Per-atom H and G of each distinct composition; the lowest-G polymorph represents it.
    table: dict[str, dict] = {}
    for e in entries:
        try:
            comp = composition(e["formula"])
        except FormulaError as err:
            return {"ok": False, "error": f"phase data entry could not be read: {err}", "task_error": True}
        atoms = float(sum(comp.values()))
        h = e["h_kj_mol"] / atoms
        g = (e["h_kj_mol"] - t_k * e["s_j_mol_k"] / 1000.0) / atoms if use_g else h
        key = reduced(e["formula"])
        if key not in table or g < table[key]["g"]:
            table[key] = {"h": h, "g": g, "formula": e["formula"], "comp": {k: float(v) / atoms for k, v in comp.items()}}

    def side(terms):
        out, missing = [], []
        for coeff, f in terms:
            comp = composition(f)
            key = reduced(f)
            if key not in table:
                missing.append(f)
                continue
            atoms = float(sum(comp.values()))
            out.append({"formula": f, "key": key, "n": float(coeff), "atoms": atoms, "comp": comp})
        return out, missing

    try:
        ls, lm = side(left)
        rs, rm = side(right)
    except FormulaError as e:
        return {"ok": False, "error": str(e)}
    if lm or rm:
        return {"ok": False, "error": "no phase data for: " + ", ".join(sorted(set(lm + rm)))
                + ". Write the reaction with species listed in the task's phase data."}

    n_target = sum(s["n"] for s in rs if s["key"] == target_key)
    if n_target <= 0:
        return {"ok": False, "error": "the target does not appear among the products of the reaction"}

    def total(sp, field):
        return sum(s["n"] * s["atoms"] * table[s["key"]][field] for s in sp)

    dh = (total(rs, "h") - total(ls, "h")) / n_target
    dg = (total(rs, "g") - total(ls, "g")) / n_target if use_g else None

    # Lowest-energy assemblage with the reactants' overall composition.
    elements = sorted({el for s in ls for el in s["comp"]})
    b = [sum(s["n"] * float(s["comp"].get(el, 0)) for s in ls) for el in elements]
    cand = [(k, v) for k, v in sorted(table.items()) if set(v["comp"]) <= set(elements)]
    # One variable per candidate, in moles of atoms.
    sol = simplex_min([v["g"] for _, v in cand], [[v["comp"].get(el, 0.0) for _, v in cand] for el in elements], b)
    if sol is None:
        return {"ok": False, "error": "competing-phase calculation did not converge", "task_error": True}
    ground, x = sol
    gap = (total(rs, "g") - ground) / n_target
    assemblage = [v["formula"] for (k, v), amount in zip(cand, x) if amount > 1e-6]
    return {"ok": True, "delta_h_kj_mol": dh, "delta_g_kj_mol": dg, "basis": "G" if use_g else "H",
            "temp_c": temp_c if use_g else None, "gap_kj_mol": gap, "assemblage": sorted(assemblage),
            "products": sorted(s["formula"] for s in rs)}
