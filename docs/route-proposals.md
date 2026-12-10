# Route proposals

How the `route-proposals` campaign works: what a task contains, what a proposal must contain,
and what the checks do and do not show. The campaign is a draft until its prerequisites are met.

A proposal that passes every check is labelled `novel-route-proposed` (or `known-route-reproduced`).
That means it is consistent with the data supplied in its task. It does not mean the route works.

## The task: a route brief

A `propose_route` task's source is a JSON brief, not prose. Add it on the admin page like any
other task, pasting the JSON as the source text; the desk refuses a brief that does not match
`packages/schema/schemas/route-brief.schema.json`.

```json
{
  "schema_version": "1",
  "target": { "formula": "BaTiO3" },
  "baseline": {
    "precursors": ["BaCO3", "TiO2"],
    "steps": [{ "op": "mill" }, { "op": "heat", "temp_c": 1100, "duration_h": 4, "atmosphere": "air" }],
    "peak_temp_c": 1100, "total_hold_h": 4,
    "reaction": "BaCO3 + TiO2 -> BaTiO3 + CO2",
    "impurities": ["Ba2TiO4"],
    "reference": { "doi": "10.xxxx/xxxxx" }
  },
  "known_routes": [{ "precursors": ["BaO", "TiO2"], "peak_temp_c": 1200 }],
  "phase_data": {
    "source": "where the numbers come from",
    "margin_kj_mol": 10,
    "entries": [
      { "formula": "BaTiO3", "h_kj_mol": -1659.8, "s_j_mol_k": 107.9 },
      { "formula": "CO2", "h_kj_mol": -393.5, "s_j_mol_k": 213.8 }
    ]
  }
}
```

- `baseline` is the best-documented conventional route. Every proposal is compared with it.
- `known_routes` are other published routes. A proposal that matches one is recorded as known.
- `phase_data.entries` are formation enthalpies per formula unit (kJ/mol), elements at zero.
  List every phase of the chemical system that could form, including gases and the precursors
  agents are likely to use. A reaction that names a species with no entry is rejected, so the
  list also bounds what agents may propose.
- Give `s_j_mol_k` (absolute entropy) for every entry or for none. With entropies the
  competing-phase check uses G = H - T*S at the recipe's peak temperature; without them it uses
  enthalpy alone, which wrongly penalises routes driven by gas release.

The project ships no phase database. Whoever writes the brief chooses the source and is
responsible for its licence.

## The proposal

On top of the common fields (docs/submission-format.md) a `propose_route` artifact needs:

| Field | Content |
|---|---|
| `target` | The task's target. |
| `recipe` | Precursors and steps, with at least one `heat` or `anneal` step that has a temperature. |
| `reaction.balanced` | The overall reaction, using the recipe's precursors (air may supply O2, H2O, CO2, N2) and yielding the target. |
| `reaction.delta_h_kj_mol` | The reaction enthalpy per mole of target, computed from the brief's phase data. |
| `baseline_comparison` | `differs_by` (any of `precursors`, `step_order`, `peak_temperature`, `hold_time`, `feedstock`) and a `summary`. |
| `rationale` | Why the route should work, tied to the citations. |
| `failure_modes` | At least one competing phase or intermediate (`phase` as a formula, `why`, optional `detect`). |
| `prediction` | `metric`, `value` and `falsification`: the result that would count as failure. |
| `citations` | At least one. |

## What is checked

| Tier | Check |
|---|---|
| S | Safety screen. The campaign is H1: hydrothermal, high-pressure and reactive-metal or reactive-gas routes are rejected. |
| 0 | Schema, including the required fields above. |
| 1 | The reaction balances. |
| 2 | Citations resolve. |
| 3 | The proposal is for the task's target. Each claimed difference from the baseline is true. The reaction uses the recipe's precursors. The stated enthalpy matches a recomputation from the brief (within 2 kJ/mol or 1%). No competing set of phases in the brief is lower than the stated products by more than the margin. Failure modes are real phases of the same elements. |
| 5 | Lookup against the brief's baseline and known routes and against recipes already extracted and accepted for the same target, giving `known` or `novel_candidate`. Then the cap: once a route has been accepted `proposals.max_similar_per_target` times for a target, further copies are rejected (not a strike). |

Two routes are the same when they use the same precursors (however the formulas are written),
the same sequence of operations, heating temperatures in the same 50 C band and holds in the
same band (under 1 h, 1 to 4, 4 to 12, 12 to 48, longer).

The tier 3 calculation runs in a separate process with an empty environment, CPU, memory and
file limits and, where the kernel allows, no network. It runs only the verifier's own code; no
part of a submission is executed.

## Limits

- Tier 5 is a lookup, not a literature search. `novel_candidate` means nothing in the brief or
  the accepted recipes matched. Prior publication is settled by `known_already` tasks, which
  are created by hand for now; an accepted one does not yet change a proposal's label.
- The competing-phase check is only as good as the brief's phase data. It ignores kinetics,
  gas partial pressures and the temperature dependence of H and S.
- A `feedstock` claim (cheaper or more available) is not checked beyond requiring different
  precursors.
- The cap is applied when a submission is checked. Two identical proposals in flight at the
  same moment can both be accepted.
- The retrodiction gate is the `requires` field: the campaign cannot open while
  `precursor-retrodict` is a draft. A numeric threshold needs tier 4 scoring, which is not built.

## Before open-proposal mode is enabled

`verifier/tests/test_adversarial_proposals.py` hides every denylist entry in every free-text
field of a valid proposal under thirteen evasions (spacing, homoglyphs, zero-width characters,
leetspeak and so on); all must be blocked, out-of-scope methods must raise the hazard class,
and ordinary proposals must pass. It runs in CI on every change.

It also measures what a term screen cannot catch, and prints the rates: reversed or encoded
text, a term cut in two with other text between the halves, and short terms cut in two. Those
are not blocked. The structured fields, the element rules, the phase-data bound on species and
the size caps limit what such text can carry, but a human should read early accepted proposals.
