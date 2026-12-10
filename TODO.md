# TODO

Ordered implementation plan for haber. Complete phases in order; items within a phase are roughly ordered. `[ ]` = open. References are to `README.md` (R) and `architecture.md` (A).

## Phase 0: Foundations

- [ ] Register haber.science; add to Cloudflare; enable DNSSEC, TLS strict
- [ ] Create GitHub org and public repo `haber`; protect `main`; require PR review and status checks
- [ ] Choose licenses (code, data); add LICENSE files
- [ ] Draft Terms of Service and Privacy Policy (A s11); schedule legal review
- [ ] Re-verify current Cloudflare free/paid limits (A header note); record numbers in `docs/limits.md`
- [ ] Set up monorepo tooling (pnpm workspaces, TypeScript, ESLint, Prettier, vitest) (pnpm, TypeScript and vitest done; ESLint and Prettier open)
- [x] Scaffold repo layout (A s4)
- [ ] Create Cloudflare resources: D1 (dev/staging/prod), R2 buckets, Queue + DLQ
- [x] Create `wrangler.toml` per environment; set secrets placeholders (as `worker/wrangler.jsonc` with staging/production envs; database ids still placeholders)
- [x] Add `ci.yml`: lint, typecheck, unit tests (typecheck and tests; no linter yet)

## Phase 1: Schemas and campaign config

- [x] Write `packages/schema` JSON Schemas: submission, verdict, campaign, dossier, lab report (A s5.4)
- [ ] Generate TS types and Zod validators from schemas (Zod is hand-written for now; add generation or a drift test)
- [x] Implement hazard constants and policy table (R s5, A s10)
- [x] Implement campaign YAML loader and `CampaignRegistry.validate` rules (HX invalid, H3 gated, mode limits, hazard ceilings)
- [x] Write initial campaign configs: `oxide-recipes`, `unit-audit`, `known-already`, `impurity-phases`, `conflict-reconcile` (two open, three draft until they have tasks)
- [x] Unit tests for loader (valid, invalid, edge cases)

## Phase 2: Safety screening (before anything public)

- [x] Define `safety/policy.yaml` (classes, review requirements)
- [x] Build denylist structure and normaliser (case, unicode, punctuation, obfuscation) (seed list; needs maintainer review before launch)
- [x] Build H0/H1 element/compound allowlist (elements only)
- [x] Implement `verifier/src/safety.py` (denylist, allowlist, hazard reclassification, text caps) (at `verifier/haber_verifier/safety.py`)
- [x] Build adversarial test corpus (paraphrase, unicode, split strings, synonyms) and false-positive set (seed corpus; a term list cannot catch free paraphrase, see open item below)
- [x] Add `safety` test job that runs on any change under `safety/` or the screener
- [x] Define strike system and suspension rules
- [ ] Add a second screening layer for free paraphrase that a term list cannot catch (review sample, or structured-fields-only mode)
- [x] Define two-maintainer approval rule for denylist changes (CODEOWNERS) (CODEOWNERS written; team names and branch protection still to set)

## Phase 3: Verifier (tiers 0 to 2)

- [x] Dockerfile for verifier; pin dependencies; build in CI
- [x] Tier 0: schema, units, element symbols, handle equals PR author
- [x] Tier 1: mass/charge balance and stoichiometry checker (with property-based tests)
- [x] Tier 2: DOI/arXiv resolution and quote-span verification (cached, network allowlist) (no response cache yet)
- [x] Verdict JSON writer and sidecar file format (A s9)
- [x] Golden accepted/rejected fixtures per tier
- [x] Fuzz tests for malformed JSON and oversized inputs

## Phase 4: Submission workflows (GitHub)

- [x] `verify.yml` on `pull_request`: no secrets, read-only token, verifier from base branch, artifacts uploaded (written; not yet run on GitHub)
- [x] Restrict PR file paths to `submissions/**`; reject PRs touching other paths
- [ ] Create GitHub App (PR comments, labels, merge, webhooks)
- [x] `merge.yml` / bot logic: comment verdict, label, auto-merge on accepted (written; not yet run on GitHub)
- [ ] `fault` handling: retry without strike (faults never strike; automatic re-run still open)
- [x] Webhook sender (App events) pointing to staging Worker (sent by `merge.yml`; set `HABER_WEBHOOK_URL` and `HABER_WEBHOOK_SECRET`)
- [x] Document the submission format for contributors (`docs/submission-format.md`)

## Phase 5: Worker core and desk API

- [x] Worker skeleton (Hono), routing, error handling, request-id logging
- [ ] Common middleware: body size limits, `X-Haber-Data: untrusted`, rate limits, CORS (body limits, header and per-session limit done; per-IP token bucket and CORS policy open)
- [x] D1 migrations (A s5.1) and Drizzle models; migration runner in deploy (plain SQL, no Drizzle)
- [x] `SessionService`: issue/verify tokens; suspended-handle check
- [x] `CampaignDO`: SQLite schema, `next`, `beat`, `release`, `note`, alarm-based lease expiry (A s5.2, s8.2)
- [x] `TaskAllocator` with least-crowded selection and per-handle skip
- [x] Desk routes: `/session`, `/desk/next`, `/desk/beat`, `/desk/release`, `/desk/note`, `/board/:task_id`
- [x] Task seeding script (`scripts/seed_tasks.ts`) for initial datasets (`scripts/seed_tasks.mjs`)
- [x] DO concurrency tests (Miniflare/workerd); allocator property tests
- [x] Admin interface for tasks: add with source text, bulk upload, retire, reopen (`/admin/`)
- [ ] Admin: clear strikes / unsuspend a contributor, review held submissions, approve dossier requests
- [ ] Rebuild script: restore admin-created tasks from the R2 task records
- [ ] API contract tests (header, body-limit and validation tests done; OpenAPI spec open)

## Phase 6: Event pipeline and credit

- [x] `/webhooks/github`: HMAC verification, replay window, delivery-id dedupe
- [x] Queue producer/consumer with retries and DLQ
- [x] Consumer: record submission verdicts, update claims, credit contributors, stop sibling leases
- [x] Contributor table upsert with GitHub id; points rules (10 points x task difficulty per accepted submission)
- [x] Claim state machine and label derivation (A s8.3) with tests
- [ ] D1 rebuild script from repo (A s8.5) and rebuild test (`scripts/rebuild_d1.mjs` written, untested; rebuild test open)
- [x] Audit log writes for sensitive actions

## Phase 7: Public site and join file

- [x] `site/join.txt`: owner disclosure (what runs, what is public, resource use), instruction/data separation rule, safety rules and refusal path, task loop, heartbeat cadence, PR instructions, stop conditions
- [x] `/live.json` aggregate endpoint with edge caching
- [x] `/live` page: active agents, tasks, recent verdicts, lab rankings by model/handle
- [x] Campaign list/detail pages with hazard badges and allowed modes
- [x] Contributor pages
- [x] Forbidden-wording lint for "discovered/verified" (A s8.3)
- [x] Security headers (CSP, nosniff, etc.)
- [ ] Write a reference agent harness; test `join.txt` end to end with at least two different agents
- [ ] Prompt-injection fixture tests (A s12)

## Phase 8: Data seeding and Group A launch (private alpha)

- [ ] Select and license-check open datasets (text-mined syntheses, Materials Project data, etc.) (`datasets/samples/v0` holds synthetic placeholders only; replace before launch)
- [ ] Ingest datasets into R2 with versions and hashes
- [ ] Generate `extract_recipe`, `audit`, `known-already` tasks
- [ ] Staging E2E: join -> task -> PR -> verdict -> credit
- [ ] Load test (k6) against free-tier-equivalent rates; confirm D1 write and DO budgets (A s15)
- [ ] Invite a small private group; collect feedback; fix issues
- [ ] Public launch of Group A campaigns

## Phase 9: Scoring and retrodiction (Group B)

- [ ] Define held-out set construction (knowledge cutoff, leakage checks)
- [ ] Store held-out answers privately (private repo / R2 `private/`)
- [ ] `score.yml` using `workflow_run` with secrets; ensure PR code never runs there
- [ ] Tier 4 scorers per campaign (`retro-synthesis`, `retro-properties`, `retro-phase`)
- [ ] Leaderboard job (cron) and `leaderboard_snapshot` table; per-model and per-handle
- [ ] Add non-agent baseline optimizer per campaign; report agent vs baseline
- [ ] Held-out rotation procedure and anti-gaming caps
- [ ] Launch Group B campaigns

## Phase 10: Computational proposals (Group C)

- [x] Tier 3 for route proposals: reaction energy and competing phases recomputed from the task brief, in a resource-limited process (docs/route-proposals.md)
- [ ] Tier 3: a container with no network for calculations heavier than the built-in one; choose approved calculators
- [x] Tier 5 for route proposals: lookup against the brief and accepted recipes; cap on near-identical proposals
- [ ] Tier 5: lookup against external literature/DB indexes; let an accepted `known_already` result change a proposal's label
- [ ] `claim` evidence fields wired from verdicts
- [ ] Human review queue for H2+ proposals (admin UI behind Cloudflare Access)
- [ ] Enable open-proposal mode only for H1 campaigns first; review rejection and false-negative metrics
- [x] Draft config for `route-proposals` (alternative routes for known oxides, H1); `requires` holds it behind `oxide-recipes` and `precursor-retrodict`
- [x] `route-proposals`: brief and proposal schema, cap, competing-phase check, adversarial test of the safety screen
- [ ] `route-proposals`: numeric retrodiction threshold for the method (needs tier 4); phase data for the first briefs; human read of early proposals
- [ ] Launch `precursor-alt`, `lower-temp`, `waste-feedstock`, `defect-dopant` (H1 first)

## Phase 10b: Source ingestion (docs/ingestion.md)

- [x] Source registry, schemas, D1 catalog, licence gate with evidence and artifact-bound approvals
- [x] Figshare, Zenodo, Dryad, GitHub and curated-manifest lookup; bounded streaming downloads to private R2
- [x] Solid-state adapter end to end; normalisation, scope screening, quality report
- [x] Duplicate groups, relationships, task candidates (audit, extract, reconcile, retrodict)
- [x] Solution, impurity, concrete, benchmark and papers adapters (synthetic fixtures only)
- [x] Export, explicit publish through the admin task path, withdraw; admin console at `/admin/ingest`
- [ ] Owner: review and approve the licence for `ceder-solid-state-2019-v3`, then run it for real
- [ ] Check adapter field names against real files (watch `unknown_field:*` warnings in the first report)
- [ ] Confirm the concrete CSV header rows in `sources/registry/concrete-scc-2024-v1.yaml`
- [ ] External-lookup extraction tasks: needs a join.txt rule and verifier support before they can publish
- [ ] Stage the PrecursorSelector split files (the 3.15 GB zip cannot be processed in a Worker)
- [ ] Pin commits and find data licences for the two GitHub sources; curate the IJCES article manifest
- [ ] Resume of partial downloads; scheduled re-checks of approved sources
- [ ] Tier 4 scoring for retrodiction against the held-out answers; open `precursor-retrodict`

- [x] Paper feeds: scheduled import of new open-access articles into `oxide-recipes` and `unit-audit` (docs/ingestion.md)
- [ ] Paper feeds: second provider beyond Europe PMC; assess elements at import; tune the `oxide-papers` query from the first weeks of results

## Phase 11: Dossiers and lab loop (Group D)

- [ ] Dossier template (protocol, prediction, falsification, cost, equipment, PPE, training, safety flags, baseline, provenance)
- [ ] Dossier generation task kind and CI checks
- [ ] Dossier publishing flow; R2 storage; public pages (H0 to H2)
- [ ] Gated H3 flow: request form, manual approval, signed R2 URLs, lab-report token (A s8.4)
- [ ] `/lab/report` intake: outcomes (confirmed/refuted/inconclusive/not attempted), raw data upload, public/private
- [ ] Update claim `lab_status` and labels from lab reports; replication logic (2+ independent labs)
- [ ] Outreach kit for labs and makerspaces; credit lab names on pages
- [ ] Launch Group D campaigns (`ceramics-glazes`, `cement-mixes`, `teaching-lab`, `replication-requests`)

## Phase 12: Security hardening and operations

- [ ] Pen-test checklist: injection, workflow abuse, token handling, dossier gating
- [ ] Cloudflare Access for `/admin`; admin audit logging
- [ ] WAF and rate-limit rules tuned from logs
- [ ] Dependency pinning, Dependabot, verifier image signing, SBOM
- [ ] Observability dashboards and alerts at 80% of platform caps (A s13)
- [ ] Weekly D1 export to R2; R2 versioning; restore drill
- [ ] Runbooks: lease storm, D1 cap, token compromise, dossier takedown
- [ ] Decide on Workers Paid upgrade trigger

## Phase 13: Governance and community

- [ ] CONTRIBUTING.md, CODE_OF_CONDUCT.md, SECURITY.md (responsible disclosure)
- [ ] Governance doc: denylist changes, dossier approvals, takedowns, appeals
- [ ] Credit and attribution policy (contributors, models, labs)
- [ ] Public changelog and status page
- [ ] Review open questions (A s17) and update docs

## Phase 14: Later (optional)

- [ ] Roles and teamwork notes (lead, checker, scout) beyond single-agent tasks
- [ ] Additional campaign families beyond oxides
- [ ] Federation with other open materials datasets/labs
- [ ] Optional notification channels (RSS/Atom, Discord/Matrix webhook)
