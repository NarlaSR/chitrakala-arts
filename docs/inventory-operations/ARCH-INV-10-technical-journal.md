# ARCH-INV-10 — Technical journal

A dated record of what was done, found and decided, newest first. Facts only; policy lives in [`docs/BUSINESS_DECISIONS.md`](../BUSINESS_DECISIONS.md), procedures in the [deployment runbook](ARCH-INV-10-deployment-runbook.md). Generated artifacts (reports, evidence, backups) are outside Git under `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\` ([locations](ARCH-INV-10-artifact-locations.md)).

## 2026-12-03 — Hosted staging S1–S8 accepted

- **Authorisation:** owner, "S1–S8 for HOSTED STAGING ONLY".
- **Owner S0 checks done:** PR environments off, unique staging `JWT_SECRET`, test `INQUIRY_EMAIL`, Vercel Authentication, Hobby plans.
- **Deployments:**
  - Pushed `feature/ARCH-INV-10-inventory-ops-hardening` (`cfaef81`, no pull request).
  - Railway staging and the protected Vercel Preview run `cfaef81`.
  - `main` stayed `6bc5451`.
- **Version and isolation:** staging fingerprint 401, production 404. Preview API traffic went to staging only. Images still load from production URLs stored in staging data (F1).
- **S5 synthetic lifecycle:**
  - shipment #26 `GATE3B-TEST-HOSTED-01`, departure unknown, Delivered 2026-11-09;
  - PI #47/#48 Available;
  - inquiry #24 with a USD quote;
  - PI #47 reserved, fulfilled and SOLD; PI #48 Available;
  - artwork hidden again.
- **S6 preservation:** non-synthetic rows identical to S1; only the expected S5 rows were added.
- **S7 rollback rehearsal:**
  - Pushed `rollback/arch-inv-09-6bc5451` at `6bc5451` and switched staging to it: fingerprint 404, all records readable, database unchanged.
  - Switched back to `cfaef81`: 401.
  - Mixed new-frontend/old-backend shows misleading admin labels (F4), which confirms the frontend-first rollback order.
  - Brief 502 during version switches (F3).
- **Open:** owner to confirm the #24 e-mail reached only the staging test inbox.
- **Details:** [hosted staging results](ARCH-INV-10-hosted-staging-results.md).

## 2026-12-03 — B2 deployment-safety assessment, final deployment plan

**Inputs:**
- The owner reviewed Railway (production and staging) and Vercel in the dashboards, read only.
- Claude read the repository code and the providers' current documentation.
- `git ls-remote` (read-only) confirmed GitHub `main` = `6bc5451`. The feature branch is not pushed.

**Findings:**
- Railway production tracks `main` with auto-deploy on and no healthcheck. Its older deployments show REMOVED.
- Railway staging tracks `feature/WEB-MAINT-01-maintenance-mode` (`11c9b5b`, already contained in `main`) and uses Postgres-Staging, which is already migrated.
- Vercel production tracks `main` (`6bc5451`). The Preview `REACT_APP_API_URL` now points to staging for all preview branches, with no redeploy yet. Earlier previews had no value, so they fall back to localhost and cannot reach production.
- **Provider facts (documentation, 2026-12-03):**
  - Railway automatic deployments can be disabled and re-enabled; a manual deploy is ⌘K "Deploy Latest Commit".
  - Railway Rollback restores image, settings and variables only within image retention (Hobby 72 h, Pro 120 h). After that, Redeploy rebuilds from source.
  - A Railway healthcheck makes a new deployment active only after a 2xx response (default 300 s); it is not monitored afterwards.
  - Railway PR environments are created when a pull request is opened. The documentation doesn't say which variables they copy.
  - Vercel "Auto-assign Custom Production Domains" off leaves production builds staged until Promote, with no rebuild.
  - Vercel Instant Rollback reuses the old build. On Hobby only the immediately previous deployment is eligible, and auto-assign is turned off after a rollback.
  - Vercel Preview variables apply only to new deployments.
- **Code facts:**
  - `/api/health` is DB-free, and the server listens only after database initialisation; startup failure exits.
  - Maintenance mode is stored in the DB, gives 503 on `POST /api/order-requests`, and the frontend fails open.
  - Production refuses the default JWT secret.
  - `CONTACT_FORM_DRY_RUN` is ignored in production.
  - `DEFAULT_ADMIN_PASSWORD` acts only on an empty users table; there is no hard-coded admin password.
  - Production CORS accepts every `*-sanjays-projects-7230cec0.vercel.app` origin.
  - The new backend accepts the old frontend (`country_code` optional). The new frontend needs the new backend.
  - `server/db.js` initialisation is unchanged since `6bc5451`, apart from the DATE type parser.
  - RESERVED and SOLD units have no transition to ARCHIVED.

**Verdict:** B2 **PARTIAL**. No development is needed. Five owner checks (S0) and a production database-identity cross-check (W1) are built into the gates.

**Decisions recorded:**
- **CP4b is permanently withdrawn.** No shipment, unit or movement is deleted as a rollback or correction (BUSINESS_DECISIONS 2026-12-03).
- The CP4b script stays in the artifacts, marked WITHDRAWN.

**Documents:**
- The deployment runbook is new: the authoritative sequencing and rollback.
- The release checklist §5–6 is marked superseded.
- Readiness report 2026-12-03 and the stakeholder summary were added in Claude-Testing `Reports\`.
- The 2026-12-02 report and the approval package are marked superseded for sequencing.

## 2026-12-02/03 — B1 historical arrival dates (`832b942`)

- Added the "Departure date unknown" option. The shipped date is kept NULL and never set to today.
- The arrival date is the shipment `delivered_date`.
- A unit's `received_date` stays the recording time; it is not backdated.
- Admin screens show "Arrived" and "Receipt recorded" side by side.
- No migration was needed.
- Tests: backend 378/378 (with and without the migration), frontend 130/130, browser 149/149.
- Rehearsed the CP4b dry run on scratch (later withdrawn).

## 2026-12-02 — First-arrival reconciliation decisions

- The owner accepted V4: 25 rows, 46 units, 108 pieces.
- Arrival dates: courier 2026-11-09, hand-carried 2026-11-07; departure dates unknown.
- Rhythms of Heritage is excluded; SHIP-2026-001 and Timeless Tribal Harmony are preserved.
- Earthy Bloom is published after receipt; Contact shows verified e-mails only.
- Reconciliation tooling V2–V4 (`4c8ae51`).

## 2026-11-30 / 12-01 — Production read-only audit and backup

- **Gate A5 production audit (read-only):**
  - 0 schema drift;
  - the migration simulation on the real production schema gave an identical result;
  - all 22/22 public In Stock artworks would show unavailable until stock is received (`9cc562a`).
- **Production backup with restore proof:** 14.5 MB, 16/16 tables, 12/12 fingerprints (`4e9e6b4`).
- Artifact locations standardised (`8ed3319`).

## 2026-11-30 — Gate 3B on staging

- **A2:** staging backup, restore proof and the additive migration applied; 12/12 fingerprints identical (`7315b8f`).
- **A3:** the branch code was run locally against the staging database: 14/14. Startup wrote nothing; synthetic `GATE3B-TEST` rows were kept for audit (`98b7634`).

## 2026-11-21 → 2026-11-30 — Development and acceptance

- **CP1, CP2, INV-SIZE-01, CP2.6:** shipment and size integrity, movement history and alerts, publication safety.
- **Gate 3A fixes**, then decisions D1–D6, D2-M, D1-Q, D3b and D6-R implemented.
- **Final remediation:** the browser acceptance suite and the operational acceptance (shipment-to-sale, made-to-order).
