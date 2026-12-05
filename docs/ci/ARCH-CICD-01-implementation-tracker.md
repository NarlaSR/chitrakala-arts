# ARCH-CICD-01 — CI/CD implementation tracker

Public tracker of the CI/CD work: what is built, why, how, and where it stands. The details are in
`ARCH-CICD-01-technical-journal.md`. Security findings and operational details are kept outside the repository.

| # | Item | What | Why | How | Status |
|---|---|---|---|---|---|
| P0 | Prerequisites | Credential rotation, hosting trigger review, repository visibility | CI must not expose or depend on old credentials; deployments must stay manual | Owner-led | Owner items open (tracked privately) |
| P1 | Pull-request CI | `guards`, `backend` (no database), `frontend` (three time zones and build) jobs | Every change is tested before it reaches `main`, without secrets or deployment | `.github/workflows/ci.yml`, `.github/ci/*` | **Done.** Merged 2026-12-04 (PR #34, `ab9c460`; journal PR #35, `77f27cf`) |
| P1.1 | Branch protection | `Protect main` ruleset: pull request required; the 3 Phase 1 checks required; branch must be up to date; no force push or deletion; empty bypass list | Nothing reaches `main` untested or by direct push | GitHub ruleset (owner-approved) | **Done.** Active since 2026-12-05; a direct push was verified to be rejected |
| P2.1 | Database safety rule | Single rule plus fail-closed guard in all 15 database suites | Before this, two suites could use whatever `server/.env` pointed at (the development database), and others skipped silently | `server/tests/helpers/dbTargetSafety.js`; one guard line per suite | **Done.** Merged 2026-12-05 (PR #36, `ed5eef7`) |
| P2.2 | CI database guard | Start-up, per-connection, network and child-process checks for the database test processes and every process they start | A test, or a backend it starts, can never reach a hosted or non-scratch database, even by mistake | `.github/ci/db-safety-guard.cjs`, `.github/ci/db/guard-scenarios.cjs`; 59 negative self-tests | **Done.** Merged 2026-12-05 (PR #36); child processes included |
| P2.3 | Schema from the repository | Disposable database built from `server/db.js` and the migrations; profiles `current` and `pre_inv10` | Tests no longer depend on a copy of the development database; the old schema stays supported | `.github/ci/db/build-test-database.cjs`, `schema-build.json`, `expected-schema/*.json` | **Done.** Merged 2026-12-05 (PR #36). Identical to the 2026-12-01 production schema snapshot |
| P2.4 | Migration safety | Every SQL file classified; destructive statements reviewed by content hash; read-only checks verified; rollback required for new migrations | A destructive or unreviewed migration cannot slip into `main` | `.github/ci/db/check-migrations.cjs`, `migration-review.json` | **Done.** Merged 2026-12-05 (PR #36). 22 files classified; the 9 flagged files were reviewed one by one (journal) |
| P2.5 | Migration verification tests | Fresh builds, upgrade with representative records, idempotency, rollback and re-apply, failing migration stops the build, unsafe targets refused, database discard | Migrations are proven safe on data before they reach production | `server/tests/cicd02_migration_safety.test.js` (10 tests) | **Done.** Merged 2026-12-05 (PR #36) |
| P2.6 | Record integrity tests | Database-level protection of inventory, shipments, reservations, orders and quotes | The constraints that protect business records are verified on every change | `server/tests/cicd02_schema_integrity.test.js` (13 tests, all rolled back) | **Done.** Merged 2026-12-05 (PR #36) |
| P2.7 | Database CI job | `database` job: PostgreSQL 17.11 service container, random per-run password, both profiles, completeness gate, database dropped, leftover check | Runs all 17 database suites on every pull request | `.github/workflows/ci.yml` (`database` job) | **Done.** Merged 2026-12-05 (PR #36, `ed5eef7`). Run on `main`: 373/373 per profile on PostgreSQL 17.11, 0 skipped, 0 databases left. The first PR run caught a PostgreSQL 17/18 error-code difference in a new test; fixed |
| P2.8 | Required database check | Add the `database` job to `Protect main` | Database tests become a merge requirement | GitHub ruleset change (owner-approved) | **Done** (2026-12-05). `Protect main` requires four checks; up to date, no force push or deletion, empty bypass list kept |
| P2.9 | Browser-test portability | Chrome and PostgreSQL paths, cross-platform process stop | Needed before browser tests can run on Linux | `e2e/` harness | Moved to Phase 3 |
| P3 | Staging deployment and browser tests | Promote a tested commit to staging; browser tests against it | Proves a release in a production-like environment | Planned in the assessment | Not started (needs approval) |
| P4 | Approval-gated production release | Workflow verifies and records; the owner deploys | A controlled, auditable production release | Planned in the assessment | Not started (needs approval) |

## Effort

| Phase | Estimate (h) | Spent / remaining |
|---|---|---|
| P1 | 8 | done |
| P2 | 18 | done; about 19 spent (child-process guard, GitHub runs, merge and ruleset included). About 3 h of browser-test portability moved to P3 |
| P3 | 16 (+3 from P2) | not started |
| P4 | 12 | not started |
