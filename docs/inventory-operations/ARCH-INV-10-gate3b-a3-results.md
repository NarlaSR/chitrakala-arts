# Gate 3B A3 — staging application validation and production-readiness assessment (2026-12-01)

## Verdict: **PARTIAL**

* **PASS:** the complete shipment-to-sale workflow, the negative checks and the focused regressions all passed (**14 / 14 browser checks**) with the validated application running against the **staging database**, and every pre-existing staging record is byte-for-byte unchanged.
* **NOT DONE (blocked, by design):** deploying the application to the **hosted** Railway/Vercel staging services. Deployment isolation cannot be proven from this machine (below), so no push or deployment was made. Hosted staging therefore still runs its previous code against the migrated database (compatible: the migration is additive).

Production was not accessed. Nothing was pushed, merged or deployed. `server/.env` was not touched. The temporary staging credentials file and the test state folder were deleted.

## 1. Deployment safety: what could and could not be verified

| Check | Result |
|---|---|
| Branch, commits, working tree | `feature/ARCH-INV-10-inventory-ops-hardening`, head `7315b8f` at the start; the tree had no modified tracked files |
| Hosted staging backend / frontend targets, their environment variables, domains and auto-deploy triggers | **Cannot be verified from this machine.** There is no Railway or Vercel CLI, token or dashboard access here, the repository holds no Vercel configuration (only `server/railway.json`), and the earlier runbook (ISYNC-12) records that **`main` auto-deploys to production** on both platforms |
| Can a branch push trigger a production deployment? | Not by itself for a feature branch on the evidence available, but a push may create a Vercel **preview** deployment or a Railway PR environment whose API target is unknown; the CORS list already allows this project's Vercel preview URLs. **Isolation is therefore unproven**, so the deployment step was stopped as instructed |
| Staging uses the A2-migrated database | Yes: before any test the staging fingerprint equalled the A2 post-migration baseline, 12 of 12 rows |
| Staging backup intact | Yes: `staging_pre_a2_2026-11-30T20-07-43.dump`, SHA-256 `129b6bbd…` re-verified before the run |

**To unblock hosted deployment, the owner confirms in the dashboards (about 10 minutes):** (1) which Railway service and environment is **staging** and which is **production**, and each one's `DATABASE_URL` host (staging must be `shinkansen…`, production `crossover…`); (2) which Vercel project/environment serves the staging frontend and what its `REACT_APP_API_URL` points at; (3) that the staging services deploy from a **specific branch** (or manually) and that **production deploys only from `main`**; (4) whether a push of a feature branch creates preview deployments and what API they use. With those answers a hosted staging deployment can be authorised and verified.

## 2. What was run instead (the established staging method, plan steps 6–7)

The validated branch code was started **locally** (backend `:5200`, frontend `:3200`) against the staging database with `SKIP_DB_INIT=true` (startup writes nothing), a throwaway token secret (no real staging admin password was needed or read), contact form in dry-run mode, **no e-mail key**, synthetic `GATE3B-TEST` records only, nothing deleted. Command: `server\scripts\gate3b\run_a3_staging.js` (guarded: host and database allow-list, production deny-host, Git-ignored config).

| Check | Result |
|---|---|
| Target | `shinkansen.proxy.rlwy.net:41009/railway`, PostgreSQL 18.6; production host denied |
| Pre-test baseline | Fingerprint equal to the A2 baseline; counts 67 artworks / 68 sizes / 1 shipment / 1 unit / 6 movements / 0 orders |
| Startup | Backend healthy; **startup wrote nothing**: every table count and 12 business tables identical before and after start-up |
| Public unavailability preview (read-only) | **38 of 38** public In Stock artworks have no Available unit and would show "Currently Unavailable" (see section 5) |
| **Shipment → sale (9 / 9)** | Created through the form; sized (Small ×2, Large ×1) and unsized artworks added; quantities = units, one CREATED movement per unit, a size-less add and a duplicate refused with nothing written; invalid transitions refused with the database unchanged and a blocked cancellation rolled back; ready → shipped (carrier required, real shipped date) → in transit → customs → delivered (real delivered date), units RECEIVED; each unit inspected, eligible ones AVAILABLE (Large stays INSPECTED and is not offerable); publish without override; customer request stored with the exact quote and no reservation; only the two Small units offered for reservation; fulfilment → order FULFILLED, unit SOLD, full audit trail; final counts reconcile |
| **Negative and regression checks (5 / 5)** | Wrong size, non-available unit, duplicate reservation, re-opening a fulfilled order, releasing a sold unit, fulfilling without a unit and an illegal unit transition: all refused with **no partial change**; DRAFT and READY_TO_SHIP cancellation archive units atomically with the reason (and refuse without one); damage → no direct return to available → re-inspection with notes → available, public availability following each step; made-to-order inquiry creates and reserves no unit; public availability equals the data |
| Evidence | `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\Evidence\Chitrakala_Gate3B_A3_Evidence_2026-11-30\` |

Four staging passes were needed. **Test defects, not application defects, were found and fixed in the harness:** (1) the local backend must use `sslmode=no-verify` for Railway's self-signed certificate (a first attempt wrote nothing: confirmed), (2) the UI waits were too short for a remote database, (3) a test searched for its artwork by a prefix shared with earlier synthetic runs and picked the wrong one. The earlier passes wrote only tagged synthetic rows and no pre-existing row changed; the final pass is clean. **No application defect was found.** The same harness passed on a local scratch rehearsal before touching staging.

## 3. Pre-existing business data preservation

Computed with the same formulas as the baseline, restricted to rows **not** tagged `GATE3B-TEST`, and compared with the A2 post-migration fingerprint: **artworks (ids, SKUs, status, visibility, INR/USD prices, FX/multiplier snapshots, text, image bytes), sizes, shipments, manifest items, physical units, inventory movements, About, art forms, Contact and pricing settings are all IDENTICAL.** All 68 original sizes are still legacy (no persisted USD): **no price was recalculated.** The harness also proved, per row, that no pre-existing row changed; every new row is tagged (artworks, shipments, units, movements, synthetic `@example.invalid` orders); no table outside the test scope changed; manifest quantity equals units; every reserved/sold unit has exactly one order line; every fulfilled non-made-to-order line has a SOLD unit; no duplicate manifest lines.

**Synthetic records left on staging (audit preserved, nothing deleted):** 18 tagged artworks (all hidden again, 0 public), 21 shipments, 44 units, about 167 movements and 11 orders (`@example.invalid`). They are identified by the `GATE3B-TEST` prefix. Deleting them would erase audit rows, so no cleanup was attempted.

## 4. Remaining blockers

1. **Hosted staging deployment unverified** (section 1): needs the owner's dashboard confirmation.
2. Everything already listed for launch: approved About and Contact content (staging About image address is an absolute production URL), real e-mail delivery (not exercised: no key was set and the form ran in dry-run), real images/descriptions, first-shipment reconciliation, the legacy size-price decision.
3. **Release-ordering risk (section 5).**

## 5. Production readiness: the public-unavailability risk and the safe sequence

**The risk.** Under decision D6 a public In Stock artwork is offered only for a size that has an **Available** unit. On staging **38 of 38** public In Stock artworks have none, so deploying the new application would immediately show them as "Currently Unavailable". Production is likely similar for every artwork whose stock has not been recorded.

**The mitigating fact.** Shipments, physical units, inspection, reservation and fulfilment already exist in the **currently deployed** production code (earlier ARCH-INV phases), and that code does not apply D6. Stock can therefore be recorded **before** the new release, so that at deployment every artwork that should be offered already has Available units.

> **Correction (Gate A5, 2026-12-01):** step 3 below (recording stock with the currently deployed production code) is **withdrawn**. The deployed shipment screen accepts a sized artwork with no size (free-text Size ID), which creates units that can never be offered. Reconcile with the **new** application inside a maintenance window instead: see `ARCH-INV-10-gate-a5-production-assessment.md`, section E.

**Recommended sequence (production, every step needing its own approval):**

| # | Step | Type |
|---|---|---|
| 1 | Read-only production audit: `preflight_readonly.sql`, `preservation_fingerprint.sql`, **`public_unavailability_check.sql`** (the exact list of artworks/sizes that would become unavailable), and `first_shipment_report.js` with the received list | read-only |
| 2 | Production backup, **restore proof** and fingerprint match (plan step 10) | read-only on production |
| 3 | Reconcile the first shipment through the existing shipment workflow: map to **existing** artwork ids and sizes, add only the units the report proposes, record real shipped/delivered dates, inspect, make AVAILABLE. **Do not edit artworks** in the old code during this step (the old size-save defect, fixed in this release, can drop sizes) | writes, per approved line |
| 4 | For older In Stock listings with no stock: the already-approved decisions (reproducible → **Made to Order**, one-of-a-kind reviewed individually, hide until stock exists), one artwork at a time | writes, per decision |
| 5 | Re-run `public_unavailability_check.sql`: the remaining list must be empty or explicitly accepted by the owner | read-only |
| 6 | Apply the additive migration, re-run the fingerprint (must be identical), as on staging | write |
| 7 | Deploy backend then frontend (auto-deploy disabled while doing so); optional brief maintenance mode | deployment |
| 8 | Smoke tests and fingerprint (plan step 12) | read-mostly |

**Rollback criteria:** fingerprint or a published price differs; any smoke page errors; counts differ; backup will not restore; an unexpected duplicate unit; customers see unexpected unavailability (re-enable maintenance mode, fix stock records or roll back the code, which has no schema dependency).

Deferred (P1, not implemented): per-piece shipment-cost allocation, landed cost and margin reporting.

## 6. Exact next approvals

1. **Owner dashboard confirmation** (section 1) to authorise a verified hosted-staging deployment, **or** your decision that local-against-staging validation is sufficient and hosted staging is not needed.
2. **Authorise Gate A5:** the read-only production audit including the unavailability check and the first-shipment report (you provide the received list and a fresh `setup_production_env` equivalent; I will add a production variant of the guarded runner that can only run read-only).
