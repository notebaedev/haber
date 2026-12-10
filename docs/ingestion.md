# Source ingestion

Imports approved materials-synthesis datasets and openly licensed papers, normalises them, screens
them against project scope, and produces task candidates. It runs inside the haber Worker and is
operated from the admin console at `/admin/ingest`. No script or commit is needed to run it; only
the list of sources lives in the repo.

## Principles the code enforces

- Permission to use a dataset says nothing about the papers it was mined from. Source paragraphs
  are kept in the private catalog and never exported.
- A public repository is not automatically licensed, and a readable paper is not automatically
  redistributable. Without recorded evidence and a reviewer's approval, nothing is fetched.
- A balanced equation is not evidence that a synthesis worked. Generated equations are stored as
  `origin: source_generated`, apart from outcomes.
- An unreported impurity is not evidence of purity: `not_reported` and `explicit_purity_report`
  are different outcome states.
- Records that share a reaction are not necessarily duplicates, and differing outcomes are leads to
  investigate, not contradictions.
- No imported record is a trusted ground-truth label.

## How a source moves through

```
sources/registry/*.yaml  (compiled into the Worker)
        |
   Check the repository      file list + licence statement for the pinned release; no data
        |
   Licence review            evidence (quote + URL) recorded, then approved by a named reviewer
        |
   Run  (Cloudflare Workflow, one step per bounded unit of work)
        discover -> fetch -> scan -> normalize -> screen -> dedupe -> tasks -> export
        |
   Export                    manifest + records + candidates + report, private in R2
        |
   Publish (explicit)        candidates become tasks; export files become public
```

| Piece | Where | Cloudflare feature |
|---|---|---|
| Run driver, retries with backoff, resume | `worker/src/ingest/workflow.ts` | Workflows |
| Raw downloads, unpacked files, exports | `ingest/raw/…`, `ingest/exports/<run>/…` | R2 (multipart streaming) |
| Catalog | `worker/migrations/0003_ingestion.sql` | D1 |
| Published tasks | same path as the "add task" form | D1 + R2 + Durable Object |
| Console | `site/admin/ingest.html`, `site/assets/ingest.js` | Static assets |

Nothing under `ingest/raw/` has a route. Export files are served publicly only from
`/api/imports/<export>/<file>` and only while the export's status is `published`.

## Operating it

1. Open `/admin/`, sign in, follow **Sources**. Enter your name; it is recorded with every action.
2. **Open** a source and **Check the repository**. This lists the release's files, sizes and
   publisher checksums and records what the repository's API says about the licence.
3. Under **Licence review**, record evidence: the licence, what it covers, the URL where you read
   it, and the statement copied exactly. Then **Approve** that evidence. Repository metadata that
   names a licence can be approved directly.
4. **Start a run**. Progress and per-stage counts refresh on the page.
5. Read the export: the quality report, records needing review, excluded records, and candidate
   previews.
6. **Check what would be published**, then **Publish tasks**. Publishing is batched and can be
   repeated; it never creates a task twice.
7. **Withdraw this release** retires its unsolved tasks and stops serving its files. Catalog rows
   and R2 objects are kept.

**Private review** fetches a source that is not approved so a reviewer can inspect it. The run is
marked and can never be published. A source marked `denied` is never fetched at all.

## Licence gate

States: `pending_review`, `approved`, `restricted`, `unknown`, `denied`.

| Licence | Result after approval |
|---|---|
| CC0, CC BY | `approved`: eligible for publication |
| Noncommercial (`-NC`) | `restricted`: can be processed, never in the public export |
| No-derivatives (`-ND`) | `restricted`: blocked from any derived export |
| Anything else | `pending_review`: needs a policy decision before it can publish |
| Missing, or sources disagree | `unknown`: blocked |

- The registry can only hold a source back (`restricted`, `denied`). `approved` cannot be written
  in a YAML file; it exists only as a review recorded in the catalog.
- Evidence records source, artifact, SPDX id and version, the quotation, URL, retrieval time, a
  SHA-256, and scope (`dataset`, `article`, `code`, `supplementary`). Evidence of one scope cannot
  approve a source of another, so an article licence never opens a dataset and a repository's code
  licence never opens its data.
- An approval is bound to a fingerprint of the release's files (ids, names, sizes, checksums). If
  a later check finds different files, or a download's bytes differ from the copy reviewed, the
  approval is invalidated.
- Papers are approved article by article. An unapproved article is never requested.
- Publishing re-reads the gate at that moment, requires the same approval the export was built
  under, and re-hashes every exported file. There is no override parameter anywhere in the API.

## Downloading

Allowlisted https hosts per source, every redirect re-checked, at most five hops. Bodies stream to
R2 with a hard byte limit while SHA-256 and MD5 are computed; the publisher's size and checksum
must match. A short body is treated as an interrupted transfer and retried by the Workflow with
exponential backoff; a mismatch on a complete body fails the run. A matching cached copy is reused.
Gzip is unpacked through a streaming decompressor with its own output limit. Zip, tar, xz and 7z
archives, pickles, model files, notebooks, scripts and macro workbooks are never selected.
Spreadsheets are read as stored cell values by exact member name; formulas and macros are not run.
Query strings are kept out of logs because they can carry signed download tokens.

Not implemented: resuming a partial download (it restarts), and per-host concurrency (downloads
are sequential).

## Catalog

`source_release`, `license_evidence`, `license_approval`, `downloaded_artifact`, `ingestion_run`,
`normalized_record`, `record_provenance`, `screening_decision`, `duplicate_group`,
`record_relationship`, `task_candidate`, `export_manifest`. Record ids derive from
(source, artifact SHA-256, pointer) and candidate ids from (kind, records), so repeating a stage or
a whole run replaces rows. Each run stores the adapter, normalisation, screening-policy and
task-builder versions.

## Normalised records

Schema: `packages/schema/schemas/normalized-record.schema.json` (generated from
`packages/schema/src/ingest.ts`). Kinds: `recipe`, `mixture`, `phase_outcome`,
`benchmark_example`, `paper`.

Every quantity keeps `raw_value`, `raw_unit` and a `source_pointer`, with a role
(`stoichiometric_coefficient`, `batch_mass`, `concentration`, `mixture_fraction`, `temperature`,
`time`, `property`). A normalised value is added only when the unit fits the role and the value
parses; ranges, comparators and uncertainties are preserved; anything else is `unresolved`, and a
missing value is `absent`, never zero. Operation order is `reported`, `ambiguous` or `absent`.
Phase identity is `unresolved` unless the source names a phase, and a database id supplied by the
source is stored as a mapping.

### Canonicalisation (duplicates and relationships)

- `fingerprint`: the whole record minus its location. Equal fingerprints are an **exact**
  duplicate group.
- Same DOI, target, precursor set and operation signature with different fingerprints: a
  **same_paper_procedure** duplicate group.
- Material key: element fractions to four decimals when the formula parses (so Fe2O3 = Fe4O6),
  else the folded text.

Only those two are duplicates. One member is canonical; every occurrence is kept. Across papers
the pipeline records relationships: `same_target`, `same_precursor_set`,
`same_reported_procedure`, `different_reported_outcome` (two papers that each state an outcome,
and the outcomes differ) and `possible_duplicate` (identical content attributed to different
papers). Benchmark examples are never related, so a relationship cannot reveal a held-out answer.

## Screening

`worker/src/ingest/screen.ts` applies the shared policy data in `safety/` (denylist, H0/H1
element allowlist, hazard reclassification terms) with the same text normalisation as the
verifier, then the scope rules in `safety/ingestion/low-hazard-inorganic-v1.yaml`: hydrothermal
and solvothermal work, high pressure, radioactive materials, reactive alkali-metal handling,
pharmaceutical and biological work, and excluded atmospheres. A lithium or sodium salt is not
excluded; an elemental alkali precursor is. The source's own paragraph is screened too, so a
record labelled precipitation that describes an autoclave is excluded.

Results are `eligible`, `excluded` or `needs_review`, with reason codes and policy versions.
Unknown routes, elements outside the allowlist and unresolved target formulas go to review. Only
`eligible` records reach the public export or the candidate pool. The result is a scope decision,
not a safety certification.

## Task candidates

| Kind | Generated from | Notes |
|---|---|---|
| `audit` | records flagged `ambiguous_unit`, `missing_quantity`, `unparsed_formula`, `ambiguous_operation_order`, a suspected duplicate procedure, or a source whose advertised and observed record counts differ | H0 |
| `extract_recipe` | an approved article (text bundled with locators), or a dataset record with a DOI (external lookup; the paper text is not bundled) | external-lookup candidates are **not publishable** yet |
| `reconcile` | a `different_reported_outcome` relationship | worded as an apparent difference |
| `retrodict` | test-split benchmark examples | answers held out |

Kinds are the existing desk kinds; no enum was added. Benchmark answers live in one catalog column
that no route and no export reads; evaluation-split records are stored without their precursors.

## Export

`manifest.json`, `records.jsonl`, `task-candidates.jsonl`, `attributions.json`,
`quality-report.json`, `quality-report.md`. Files are sorted and contain no wall-clock values, so
the same run exports byte-identical files. The manifest carries source releases and artifact
checksums, licence evidence and approvals, versions, counts at each stage, screening and reason
tallies, duplicate and relationship counts, benchmark split counts, and each output's SHA-256.

## Adding a source

Add `sources/registry/<id>.yaml` (schema: `packages/schema/schemas/source.schema.json`), run
`pnpm gen`, and deploy. Pin the release: a Figshare version, a Zenodo record id, a Dryad version,
or a full GitHub commit SHA. Unpinned sources can be listed but not fetched.

## Known limits

- Adapters were written against synthetic fixtures. Fields an adapter does not recognise are
  counted as `unknown_field:*` warnings in the report; check those on the first real run.
- The 3.15 GB PrecursorSelector zip cannot be processed in a Worker. Its split files need to be
  staged individually.
- Reviewer identity is a typed name behind one shared admin token.
- Reviewer evidence is hashed from the quotation and URL; the page itself is not fetched.

## Paper feeds: new articles, automatically

A feed is a standing search for newly published open-access articles. Each accepted article
becomes an `extract_recipe` task in `oxide-recipes` and, when it has tables, an `audit` task in
`unit-audit`. Feeds are defined in `sources/feeds/*.yaml` and operated from the **Paper feeds**
section of `/admin/ingest`. The first one is `oxide-papers`, which searches Europe PMC.

What a run does, for up to `max_new_per_run` articles it has not seen:

1. Searches Europe PMC for open-access, full-text articles published in the last
   `lookback_days`, once per accepted licence family.
2. Downloads the article XML and reads the licence from its own `<permissions>` block.
   The article is kept only if that licence is CC BY (3.0 or 4.0) or CC0 and agrees with what
   Europe PMC states. Anything else is filed as skipped with the reason.
3. Keeps research articles whose body describes a synthesis. Back matter is dropped.
4. Screens the text with the denylist and the feed's scope policy. Hydrothermal, high-pressure,
   reactive-metal, biological and radioactive content is filed as out of scope.
5. Stores the text under a private R2 key and files the article as a candidate.

Two switches, both off until someone turns them on in the console under their name:

- **Run this feed.** The hourly cron runs each enabled feed once it is due (`every_hours`).
- **Publish automatically.** Candidates found from then on become tasks without a person
  approving each one. With it off, candidates wait in the console to be read, approved or
  rejected. Approving re-checks the licence and the stored text; there is no override.

A published article can be withdrawn, which retires its unsolved tasks. Every settings change,
run, publication, rejection and withdrawal is in the audit log.

Limits:

- Europe PMC's full-text endpoint can take most of a minute per article. A run has a time
  budget; articles it does not reach, or that fail to download, are left for the next run.
- The scope screen is strict and matches words, not meaning. An article that mentions an
  excluded method in passing, or reports hardness in GPa, is filed as out of scope.
- Elements are not assessed at import. A task about a material outside the H0/H1 element list
  can be created; submissions for it are then held for human review by the verifier.
- Scheduled runs need `PUBLIC_ORIGIN` (set in `wrangler.jsonc`) to publish automatically.
- The search finds what Europe PMC indexes, which is a subset of the materials literature.
