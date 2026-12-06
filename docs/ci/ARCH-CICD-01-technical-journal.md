# ARCH-CICD-01 — CI/CD technical journal

Public, non-sensitive record of the CI/CD work. The security assessment and any finding that concerns credentials are kept
outside the repository (artifact folder `Claude-Testing\ARCH-CICD-01\Reports`), as decided by the owner on 2026-12-04.

## Phase 1 — pull-request CI (checks only)

**Status:** merged into `main` on 2026-12-04 (PR #34, merge commit `ab9c460`). CI checks only; nothing is deployed
by the workflow. Since 2026-12-05 `main` is protected by the `Protect main` ruleset, which requires these checks.
Phase 2 (database tests) is described in its own section below.

### What it is

`.github/workflows/ci.yml` runs on pull requests, pushes and manual runs. Three jobs, all on `ubuntu-latest` with Node 22:

| Job | Steps |
|---|---|
| `guards` | guard self-test; every test file classified; no env files, dumps, backups, keys or credential files tracked; secret scan of the current files and of every commit in the pull request or push; `node --check` of every server, e2e and tooling file |
| `backend` | `npm ci --ignore-scripts` in `server/`; the database-free backend suites under a no-database guard; results check |
| `frontend` | `npm ci --ignore-scripts`; the Jest suites; results check; `npm run build` (not uploaded, not deployed) |

### What it deliberately does not do

- **No deployment.** No deploy step, platform CLI, deploy hook or webhook. The workflow has no secrets: the only token is
  GitHub's own `GITHUB_TOKEN`, limited to `contents: read` (top-level `permissions: {}`). Checkout does not keep the token.
- **No database.** Database suites are listed in the manifest as not run in Phase 1. The database-free suites run with
  `.github/ci/no-db-guard.cjs` preloaded into every Node process: loading a PostgreSQL client, opening any TCP connection
  (loopback included) or having `DATABASE_URL`/`PG*` set fails the test.
- **No runtime change.** Node 22 is pinned in the workflow only. `package.json`, `engines`, `.nvmrc`, `server/railway.json`
  and the Vercel project are unchanged, so the hosted runtimes are not affected.
- Actions are pinned to full commit SHAs (`actions/checkout` v7.0.1, `actions/setup-node` v7.2.0).

### Files

| File | Purpose |
|---|---|
| `.github/workflows/ci.yml` | the workflow |
| `.github/ci/test-manifest.json` | classification of every tracked test file: run in CI, or not in Phase 1 with the reason |
| `.github/ci/check-test-results.cjs` | fails on a skipped, todo, failed or missing test, a suite that did not run, an unexpected suite, or an unclassified test file |
| `.github/ci/node-test-json-reporter.mjs` | `node:test` reporter that records every test result for the check above |
| `.github/ci/no-db-guard.cjs` | proves the backend CI suites use no database and no network |
| `.github/ci/check-tracked-files.cjs` | fails on tracked env files, database dumps/backups (by name, and PostgreSQL archives by content), keys, certificates and credential files |
| `.github/ci/scan-secrets.cjs` | offline secret scan; prints rule, location and an 8-character fingerprint, never the value |
| `.github/ci/security-allowlist.json` | reviewed exceptions, each with a reason; tracked-file exceptions are pinned to the exact file version or allowed keys |
| `.github/ci/check-syntax.cjs` | `node --check` of every tracked Node file outside `src/` |
| `.github/ci/self-test.cjs` | plants each kind of problem in a throw-away repository and proves every guard fails on it, without printing the planted values |

### Test classification (Phase 1)

- **Backend, run in CI (2):** `arch_inv10_startup_options`, `gate3b_usd_tiered_pricing`.
  Verified database-free by reading each suite and its imports and by running them under the no-database guard.
- **Backend, not in Phase 1 (15):** every other `server/tests` suite connects to PostgreSQL (directly or by starting the
  backend). Phase 2 runs them against a disposable CI database once each has a fail-closed scratch-database guard.
- **Frontend, run in CI (9):** all `src/__tests__` suites.
- **Browser, not in Phase 1 (11):** `e2e/tests` (Playwright, need a running backend on a scratch database).

### Adding or changing tests

A new test file fails CI until it is added to `.github/ci/test-manifest.json`. A test marked `skip` or `todo` fails CI;
remove the marker or delete the test instead.

### Reviewed exceptions

Two pre-existing tracked files are allowed, each pinned: the root `.env` (frontend build settings; only
`REACT_APP_API_URL` and `PORT` may appear) and one historical database archive under `server/dbMigration/` (any change
fails CI; its removal follows a separately reviewed cleanup plan). One documentation placeholder is allowlisted in the
secret scan by fingerprint.

### Journal

- **2026-12-04 — Phase 1 implemented locally.** Branch `ci/ARCH-CICD-01-p1` created from `f4bfde8`.
- **2026-12-04 — local validation, clean worktree.** Every workflow step was run in a fresh Git worktree (no
  `node_modules`, no untracked env files), Node v22.23.1, npm 10.9.8, `CI=true`, no `DATABASE_URL`/`PG*` set. All 12
  steps passed:

  | Step | Result |
  |---|---|
  | Guard self-test | 22/22 (every guard fails on its planted problem; no planted value printed) |
  | Test classification | 38 tracked test files, 38 classified (backend CI 3, backend not in Phase 1 15, frontend 9, browser 11) |
  | Tracked files | 366 checked, 2 reviewed exceptions, no violation |
  | Secret scan | 348 text files and the 6 commits not yet on `main`: no finding (1 allowlisted placeholder) |
  | Syntax | 87 files (`.github` 7, `e2e` 15, `server` 58, `tools` 7) |
  | Backend install | `npm ci --ignore-scripts`: 178 packages |
  | Backend tests | 37/37 in 3 suites (16 + 9 + 12); 0 failed, 0 skipped, 0 todo, 0 cancelled; under the no-database guard |
  | Frontend install | `npm ci --ignore-scripts`: 1306 packages |
  | Frontend tests | 130/130 in 9 suites; 0 pending, 0 todo, 0 failed |
  | Production build | passed with `CI=true` (warnings would fail it) |

  Node 22 compatibility: every dependency that declares an `engines.node` range (864 frontend, 132 server) accepts 22.23.1.
  The first local attempt failed before any test ran, because of a copy error in the local harness. It was fixed and rerun;
  the log is kept with the evidence. The self-test also caught a scanner bug during development: a placeholder-host rule was
  too broad. It was fixed before this run.
- **2026-12-04 — isolated on `main`.** The validation above ran on a branch that also carried ARCH-INV-10 work not yet on
  `main`. For a clean pull request, the Phase 1 commit was applied to `main` as branch `ci/ARCH-CICD-01-p1-main`.
  One suite in the earlier list (`gate3b_schema_diff_constraint_canon`) arrives with that later ARCH-INV-10 work, so it was
  removed from this branch's manifest. The classification guard reported the missing file, as designed. It returns to the
  manifest when that work reaches `main`. No application code was changed. The original local branch `ci/ARCH-CICD-01-p1`
  is kept unchanged as a recovery reference.
- **2026-12-04 — first GitHub run (PR #34, head `4bc427b`, base `711d469`).** The jobs ran on GitHub-hosted runners
  (Ubuntu 26.04, Node v22.23.5). The token was `Contents: read` and `Metadata: read` only.
  - **Guards:** passed. Self-test 22/22; 37/37 test files classified; 358 tracked files; the PR's 2 commits secret-scanned;
    81 files syntax-checked.
  - **Backend:** passed. 28/28 tests in 2 suites; 0 skipped, todo or cancelled.
  - **Frontend:** failed, 129/130. The production build was not reached.
  - **The failing test:** `b1HistoricalArrival` › "the naive conversion would have shifted the day at UTC-12". It sets
    `process.env.TZ` inside the test, and that has no effect when the test process starts in UTC.
  - **Why it only failed on GitHub:** it passes on machines that start in America/New_York or Asia/Kolkata, but fails when
    the process starts in UTC, as GitHub runners do. Reproduced locally with `TZ=UTC`. This is a time-zone dependence in an
    existing test, not an application defect, and CI found it as intended.
  - **Deployments:** one Vercel Preview of `4bc427b` (not production). No Railway deployment. Production unchanged.
- **2026-12-04 — time-zone fix (owner-approved).**
  - **Root cause:** Jest gives every test file its own copy of `process.env`, so `process.env.TZ = …` inside a test never
    reaches Node's clock. A probe showed the UTC offset unchanged after every assignment.
    - The UTC-12 test therefore only passed on machines whose own zone is west of UTC.
    - The five-zone date-line test only ever tested the zone the process started in.
    - The application code was correct: `formatCalendarDate` builds the date from its parts and never parses an instant.
  - **Test correction** (`src/__tests__/b1HistoricalArrival.test.js` only; no application code changed):
    - The cross-zone checks now run the real helper in a new Node process started in each zone (Pacific/Kiritimati,
      Asia/Kolkata, UTC, America/Los_Angeles, Etc/GMT+12). Each proves the zone applied by its UTC offset.
    - They also check a third date (2027-01-01, the year boundary). West of UTC they also assert that an instant-based
      implementation would show a different day.
    - The UTC-12 demonstration uses `Intl` with an explicit `timeZone`, plus a real UTC-12 process.
    - A same-process check remains. No assertion was removed. The suite went from 13 to 14 tests.
  - **CI:** the frontend suite runs three times, in processes started in UTC, America/New_York and Asia/Kolkata. Every run
    executes even if an earlier one fails. Each results check (`--zone`) first proves its own process is in that zone. The
    build runs only if all three pass. Self-test is now 26 checks, including a process in the wrong zone.
  - **Local validation, clean worktree, Node v22.23.1:** all 17 steps passed.
    - Self-test 26/26. Backend 28/28.
    - Frontend 131/131 in each of UTC (offset 0), America/New_York (+300) and Asia/Kolkata (−330); 0 pending, todo or
      failed.
    - Build "Compiled successfully" with `CI=true`.
    - **Regression check, in the throwaway copy only:** with `formatCalendarDate` changed to parse an instant, the B1 suite
      fails 3 tests in a UTC process and in an Asia/Kolkata process. Before the fix it would have passed in UTC.
  - **Local tooling note:** Git Bash on Windows drops IANA `TZ` values before Node starts, so local runs set the zone
    through a Node launcher. CI on Linux sets `TZ` directly.
  - **Correction:** an earlier local note said the original suite passed "under India time". That run never received the
    zone, for the reason above.
- **2026-12-04 — verified on GitHub (PR #34, head `14d621d`).** Push run `47436715631` and pull-request run `47436725143`
  both succeeded on GitHub-hosted runners (Node v22.23.5). The token was `Contents: read` and `Metadata: read` only.
  - **Guards:** self-test 26/26; 37/37 test files classified; 358 tracked files; the PR's 4 commits secret-scanned;
    81 files syntax-checked.
  - **Backend:** 28/28 in 2 suites; 0 skipped, todo or cancelled.
  - **Frontend:** 131/131 in each of UTC (offset 0), America/New_York (+300) and Asia/Kolkata (−330). Each zone was verified
    by the results check; 0 pending, todo or failed.
  - **Production build:** compiled successfully.
  - **Logs:** no secret values.
  - **Deployments:** one protected Vercel Preview per push (unauthenticated requests are redirected to the Vercel login);
    no Railway deployment.
- **2026-12-04 — pre-merge deployment gate.** The merge is held for an owner decision on hosting settings.
  - Confirmed: the live backend's automatic deploys are disabled, and Vercel production domain auto-assignment is disabled
    (a merge creates only a staged production build).
  - Open: one other hosting service deploys automatically from `main`.
- **2026-12-04 — gate resolved (owner-approved).** The other service was investigated read-only. It is an unused,
  unexposed duplicate build of the repository: no public domain, no variables, no database and no other services, and
  nothing in production or staging refers to it. With the owner's approval its automatic deploys from `main` were
  turned off. Nothing was deleted, deployed or applied. Rechecked afterwards: the live backend's automatic deploys are
  still disabled, staging still follows its feature branch, and Vercel production domain auto-assignment is still
  disabled.
- **2026-12-04 — merged.** PR #34 was merged with a merge commit; `main` is `ab9c460`.
  - **CI on `main`** (push run `47442543073`, Node v22.23.5): all three jobs passed.
    - Guards: self-test 26/26; 37/37 test files classified; secret scan and syntax check passed.
    - Backend: 28/28.
    - Frontend: 131/131 in each of UTC, America/New_York and Asia/Kolkata, each zone verified.
    - Build: compiled successfully.
  - **Deployments:** Vercel created a production build of `ab9c460`. It was not promoted: the production domains still
    serve the `711d469` deployment. No Railway service deployed: the live backend and the other service both remain on
    `711d469`, and staging is unchanged.
  - **Live checks:** backend and staging health OK; maintenance mode off; the public site serves the same frontend as
    before the merge.
- **2026-12-04 — journal closeout merged.** PR #35 (this journal only) was merged with a merge commit; `main` is
  `77f27cf`. CI passed on the pull request and on `main` (push run `47443519528`) with the same results as above.
  Vercel created a production build of `77f27cf` and did not promote it; no Railway service deployed.
- **2026-12-05 — `main` protected (owner-approved).** Repository ruleset `Protect main`, enforcement **Active**,
  target: the default branch.
  - **Pull request required** before merging, with 0 required approvals (single maintainer). Other review options are
    off; merge commit, squash and rebase remain allowed.
  - **Required status checks**, source GitHub Actions, taken from the successful runs on `main`:
    - `Repository guards (self-test, test classification, tracked files, secrets, server syntax)`
    - `Backend tests (database-free suites only)`
    - `Frontend tests and production build`
  - **Status-check options:** branches must be up to date with `main` before merging. Checks are not required when a
    branch is created.
  - **Force pushes and deletion of `main`:** blocked.
  - **Bypass list:** empty.
  - **Everything else is off:** linear history, signed commits, required deployments, code scanning, and restrict
    creations/updates.
  - **Verified:**
    - The rules GitHub applies to `main` are exactly the four above.
    - `main` is reported as protected and is still `77f27cf`.
    - A non-force push of a throwaway commit, identical in content to `main` and never on any branch, was rejected
      with `GH013`: "Changes must be made through a pull request" and "3 of 3 required status checks are expected".
  - **Deployments:** none. No workflow run or deployment was created, the live site is unchanged, and the hosting
    settings were not touched.
  - **Consequences:**
    - Every change to `main`, documentation included, now goes through a pull request.
    - Renaming a CI job blocks merging until the ruleset is updated in the same change.
    - Phase 2 checks will be added to the ruleset when Phase 2 lands.
    - On GitHub Free, rulesets are not enforced on private repositories.

## Phase 2 — database integration tests and migration safety

**Status:** done. Pull request #36 was merged on 2026-12-05 (`main` `ed5eef7`). The run on `main` passed, and the
database job is a required check in `Protect main` (owner-approved). The results are in the journal at the end of this
section.

### What it is

A fourth job, `database` ("Database tests (disposable PostgreSQL 17, schema built from repository migrations)"):

| Step | What happens |
|---|---|
| service | the official `postgres:17.11` image (the production minor version), pinned by digest, bound to `127.0.0.1` on the runner; it exists only for this job |
| guard self-test | `self-test.cjs --require-real-pg`: the database guards are exercised with the real node-postgres client installed by `npm ci`. The `guards` job has no `server/node_modules`, so there the self-test uses a minimal stand-in client and reports which one it used |
| migration safety | `check-migrations.cjs`: every SQL file classified; every destructive statement reviewed for its exact content (no database) |
| password | trust authentication is replaced by a random per-run password before any test; a login without it must fail; the value is masked and discarded |
| per profile (`current`, then `pre_inv10`) | build the database from repository files; run the 17 database suites; completeness gate; drop the database (always). Building, testing and dropping all run under the database safety guard |
| leftover check | no `chitrakala_scratch_*` database may remain at the end |

The three Phase 1 jobs are unchanged. The workflow still has no secrets, no deployment and `contents: read` only.

### Safety design

- **One rule** (`server/tests/helpers/dbTargetSafety.js`). A test database must be a loopback host and a
  `chitrakala_scratch_*` name, given explicitly in `DATABASE_URL`, with no redirecting query parameter or `PG*` variable.
- **Enforced at every level:**
  - every database suite checks the rule at load time (before this change, two suites had no guard, and five accepted
    any loopback database, `chitrakala_dev` included);
  - in CI, a preloaded guard (`.github/ci/db-safety-guard.cjs`):
    - checks the process's database settings at start-up: `DATABASE_URL`, plus any `PGHOST`, `PGHOSTADDR`,
      `PGDATABASE` (loopback and `chitrakala_scratch_*` only) and `PGSERVICE`/`PGSERVICEFILE` (refused);
    - re-checks every `pg` connection against the host and database the client actually resolved, whether from a
      connection string, a config object or `PG*` defaults;
    - blocks every non-loopback TCP connection;
  - **child processes.** The guard also wraps `child_process`:
    - every Node.js child gets the guard again, even when `NODE_OPTIONS` was cleared. That covers the backends and
      report scripts that seven suites start with a hand-built environment, their own children, and the schema builder;
    - a child's database settings are checked before it starts;
    - non-Node programs (such as `psql`), shell commands and worker threads are refused;
  - the schema builder checks the rule before it loads the database client or creates or drops anything. It is the
    only process allowed to reach the loopback maintenance database `postgres`, which it needs to create and drop the
    test database.
- **Fail closed.** A missing or unsafe database, a failed build, or a skipped, todo, cancelled or failed test fails the
  job. So does a suite that did not run, or a results file that was not written. Suites that used to skip silently on an
  unsafe target now fail.
- **No real data.** The schema is built from `server/db.js` and `server/dbMigration` only. Every test row is synthetic,
  using `TEST`/`CICD02` prefixes and `example.invalid` addresses. Nothing is copied from any real database.

### Schema built from the repository

- **Build order:** `server/db.js` `initializeDatabase()`, then the 9 schema migrations by date: artwork sizes, currency
  pricing, inventory columns, INV-03A, WEB-VIS-01, ORD-01, ARCH-INV-03, ARCH-INV-08, ARCH-INV-10 customer pricing.
- **Profiles:** `current` (all of them) and `pre_inv10` (without the customer-pricing migration).
- **Fidelity:** both builds were compared with the catalog-only production schema snapshot taken read-only on 2026-12-01
  during the ARCH-INV-10 release audit (kept outside the repository).
  - `pre_inv10` is **identical** to production as it was then.
  - `current` is identical to production plus the customer-pricing migration, which is the production schema since
    2026-12-04. The only difference between the two is the 14 objects that migration adds.
  - The comparison ignores only PostgreSQL-version formatting (column order, cast decorations, and the separate NOT NULL
    entries that PostgreSQL 18 lists).
- **Reviewed reference:** `.github/ci/db/expected-schema/{current,pre_inv10}.json` holds the result (16 tables;
  169 and 159 columns). A build that differs fails the tests.

### Migration safety

- **Classification:** 22 SQL files. 9 schema migrations, 1 rollback, 2 one-off data corrections (never run by CI) and 10
  read-only checks (verified to contain no write).
- **Review:** 9 files contain statements that need review (UPDATE backfills, ON DELETE CASCADE, the rollback's DROPs, the
  one-off corrections). Each is recorded in `migration-review.json` with its SHA-256 and a note. A new destructive
  statement, or any edit to a reviewed file, fails CI until it is reviewed again. A new schema migration also needs a
  rollback script.
- **Per-file review (2026-12-05).** Approving this pull request does not authorise running any migration on staging or
  production.

  | File | Statement | Review |
  |---|---|---|
  | `migrate_add_artwork_sizes.sql` | `ON DELETE CASCADE` on `artwork_sizes.artwork_id` | Deleting an artwork deletes its size rows. The application deletes artworks only from the admin screen, and the database refuses when the artwork has physical units or shipment lines (RESTRICT, tested). Inquiry lines keep their snapshot because their size reference is set to NULL (tested). Accepted. |
  | `migrate_add_currency_pricing.sql` | `UPDATE artworks SET price_inr = price` | Fills only empty `price_inr` values and never overwrites one. Accepted. |
  | `migrate_inv03a_schema.sql` | `UPDATE artworks SET status = 'IN_STOCK'` | Changes only artworks with no status. Already applied in production, where a re-run changes nothing. On an older database that has artworks with no status, it would mark them in stock, and WEB-VIS-01 would then publish them. That is how these migrations have always behaved; recorded here. Accepted. |
  | `migrate_web_vis01.sql` | `UPDATE artworks SET show_on_website = true` | Runs only when the column is first added, and only for IN_STOCK artworks. Later runs change nothing (tested). Accepted. |
  | `migrate_ord01_order_requests.sql` | `ON DELETE CASCADE` on `order_request_items.order_request_id` | Deleting an inquiry deletes its lines, but the application has no way to delete an inquiry. Artwork and size references are set to NULL, so inquiries survive when an artwork is deleted (tested). Accepted. |
  | `migrate_arch_inv03_shipment_physical_inventory.sql` | `ON DELETE CASCADE` on `shipment_items.shipment_id` | Deleting a shipment deletes its lines, but the application has no way to delete a shipment. Business policy (2026-12-03): shipments, units and movements are never deleted, and units keep their row (SET NULL). The file's DROP statements are in comments only. Accepted. |
  | `rollback_arch_inv10_customer_pricing.sql` | 10 `DROP COLUMN`, 4 `DROP CONSTRAINT` | Removes exactly what the customer-pricing migration added (tested), so quotes recorded since then would be lost. Only after an explicit rollback decision and a verified backup. CI runs it only on disposable databases. Accepted as the rollback. |
  | `prod_phase3_pricing_correction.sql` | `UPDATE pricing_settings` | One-off, already applied in production with approval. It changes the value only if it still has the old one. Never run by CI. |
  | `s2_5_staging_baseline_correction.sql` | 2 `UPDATE` (USD multiplier, category order) | One-off staging correction. It does not check the old value, and it contains `psql` commands. Never run by CI, never for production. |
- **Tests on disposable databases** (`cicd02_migration_safety`):
  - each profile builds from an empty database;
  - the current schema only adds to the older one;
  - **upgrade:** the older schema with representative records plus the migration equals a fresh current build, every
    existing value is unchanged, and no invented quote value appears;
  - the second application changes nothing;
  - every idempotent migration re-runs without changing schema or data, and the two non-idempotent ones fail loudly;
  - the rollback returns exactly to the older schema without losing original data, and re-applying works;
  - a failing migration stops the build, and nothing after it is applied;
  - unsafe targets are refused, and a disposable database can be dropped.
- **Record integrity** (`cicd02_schema_integrity`, every check rolled back): restrictive deletes protect artworks with
  units or shipment lines; order lines keep their snapshot when an artwork is deleted; deleting a size detaches rather
  than deletes; movement history survives; one reservation per unit; foreign keys; status and quantity checks; unique
  SKU and shipment reference; the customer-pricing CHECKs (current) and their absence (older schema).

### Test classification (Phase 2)

- **Backend, database (17), run once per profile:**
  - the 2 new `cicd02_*` suites;
  - the 15 suites that were not run in Phase 1: reservations (`arch_inv08`, `arch_inv10_reservation_conflict`),
    fulfilment (`arch_inv09`), shipments and inventory lifecycle (`arch_inv10_shipment_lifecycle`, `arch_inv10_cp1`,
    `arch_inv10_b1`), history and alerts (`arch_inv10_cp2`), publication (`arch_inv10_cp26`), sizes and historical pricing
    (`arch_inv10_size01`, `arch_inv10_size01b`), and the release regression suites (`gate3a`, `gate3b_customer_ready`,
    `gate3c`, `gate3g`, `gate3i`).
- **Backend, database, excluded:** none. Every database suite could be isolated, and no test or assertion was weakened.
- Browser tests remain for Phase 3.

### Local validation (2026-12-05)

Local runs used a throwaway PostgreSQL 18.4 cluster made with `initdb`: its own data directory, listening on 127.0.0.1
only, with a random password required. The installed database server was not used. CI uses PostgreSQL 17.11.

| Check | Result |
|---|---|
| guard self-test | 85/85 (26 Phase 1 + 59 Phase 2 negative cases), both with the real `pg` client (`--require-real-pg`) and, in a clean checkout without `server/node_modules`, with the stand-in |
| child processes | children started with a hand-built environment, with `NODE_OPTIONS` cleared, by `execFileSync`, by `fork`, and grandchildren all carry the guard. A child cannot reach a non-loopback address or `chitrakala_dev`. Children with an unsafe database setting, non-Node programs, shells and worker threads are not started. The cases were checked against a copy of the guard with the child-process wrapper removed: 15 of them failed, and the `fork` case failed when only `fork` was unwrapped |
| connection overrides | refused: `?host=` (including a socket directory), `?options=`, a second host, look-alike host names, `PGHOST`/`PGHOSTADDR` off this machine, `PGDATABASE` or `PG*` naming `chitrakala_dev`, `PGSERVICE`, the maintenance database outside the builder, and a socket directory as the host |
| migration safety check | pass: 22 files classified, 9 reviewed |
| profile `current` | 373/373 tests in 17 suites, every child process guarded; 0 skipped, todo, cancelled or failed; gate pass; database dropped; 0 disposable databases left |
| profile `pre_inv10` | 373/373 tests in 17 suites, every child process guarded; 0 skipped, todo, cancelled or failed; gate pass; database dropped; 0 disposable databases left |
| unsafe targets (`chitrakala_dev`, missing URL, hosted host) | every suite failed before connecting; nothing skipped; no URL, host or password in any output |
| password in logs | none |

### Known limitations

- **PostgreSQL versions differ in error codes.** PostgreSQL 17 (production, CI) reports an `ON DELETE RESTRICT` refusal as
  `23503`; PostgreSQL 18 reports `23001`. The integrity test expects the code of the server it runs on and the exact
  refusing constraint.
- **Required check name:** the database job is required by `Protect main` under its exact name. Renaming the job blocks
  merging until the ruleset is updated in the same change.
- **Not covered here:** browser tests (Phase 3). PostgreSQL 18, the staging version, is covered only by local runs.
- **The guard is a safety net against mistakes, not a sandbox.** Deliberately hostile code could get around in-process
  hooks, for example with a native add-on. The backstop is that the CI job holds no secrets and no production or staging
  credentials, so it cannot sign in to any hosted database.
- **Only Node.js child processes.** A future database test that needs `psql`, `pg_dump`, a shell or a worker thread will
  be refused, and must be redesigned or the guard reviewed.
- **Duration:** the job runs the database suites twice, once per profile: about 3 to 4 minutes locally and on GitHub.
  Every pull request, documentation-only ones included, waits for it.

### Journal (Phase 2)

- **2026-12-05 — assessment.** 15 database suites reviewed. Two had no database guard and read `server/.env`; five
  accepted any loopback database; eight skipped silently on an unsafe target. The scratch-database recipe copied its
  schema from `chitrakala_dev`. There is no migration ledger.
- **2026-12-05 — implemented and validated locally.** Branch `ci/ARCH-CICD-01-p2-db`, not pushed.
- **2026-12-05 — owner approved a pull request.** Before pushing:
  - the guard was extended to child processes;
  - the schema builder now loads the database client only after the target passed the rule, and it builds and drops
    under the guard;
  - a final step checks that no disposable database is left;
  - each flagged SQL file was reviewed again (table above).
  - Results are as above.
- **2026-12-05 — pull request #36.** Branch `ci/ARCH-CICD-01-p2-db` was pushed and pull request #36 opened against `main`
  (`77f27cf`). It is not merged.
  - **First run** (`2e35aa9`, runs `47468578311` push and `47468650296` pull request): failed as it should.
    - The guards, backend and frontend jobs passed.
    - On PostgreSQL 17.11 the service, the `127.0.0.1` binding, the password step, both schema builds and the clean-up
      all worked. 372 of 373 tests passed per profile.
    - The one failure was the integrity test's `ON DELETE RESTRICT` check. It expected `23001`, the code PostgreSQL 18
      (used locally) reports; 17 reports `23503`. The completeness gate failed the job, and no database was left.
  - **Correction** (`b339bf2`): the test expects the code of the server's version and now also checks the exact
    refusing constraint. Nothing else changed, and no assertion was removed.
  - **Second run** (`b339bf2`, runs `47469138256` push and `47469143090` pull request): all four jobs passed.
    - **database:** PostgreSQL 17.11.
      - Guard self-test with the real client: 85/85.
      - Migration check: pass.
      - A login without the password was refused.
      - `current`: 9 migrations; 373/373 tests in 17 suites.
      - `pre_inv10`: 8 migrations; 373/373 tests in 17 suites.
      - Both profiles: 0 skipped, todo, cancelled or failed; gate pass; database dropped. 0 disposable databases left.
      - About 3.5 minutes.
    - **guards:** self-test 85/85 with the stand-in client. Classification: 39 test files (backend CI 2, backend
      database 17, excluded 0, frontend 9, browser 11). Tracked files, secret scan and syntax: pass.
    - **backend:** 28/28.
    - **frontend:** 131/131 in each of UTC, America/New_York and Asia/Kolkata (each verified); the build compiled.
    - **Logs:** the token had `Contents: read` and `Metadata: read` only. No connection string, hosting address or
      key-shaped value appears in any log; the password is masked.
  - **Deployments:** none.
    - Vercel created one Preview per push. Neither is a production environment, and both redirect visitors who are
      not signed in to the Vercel login.
    - There is no new Vercel production build and no new Railway deployment.
    - The live site still serves the same bundle. Production and staging health checks return 200, with maintenance
      mode off.
    - `main` is still `77f27cf`, and the staging branch is unchanged.
    - The repository has no Actions secrets, and the `Protect main` ruleset is unchanged.
- **2026-12-05 — pre-merge checks (owner-approved merge).**
  - Pull request #36 was up to date with `main` (`77f27cf`, 0 commits behind). All four jobs had passed on the final head
    `5d0b4e9`.
  - The 34 changed files are all under `.github/`, `server/tests/` and `docs/ci/`. No application code, configuration,
    credential, dump or backup is included.
  - Hosting settings were as approved: the production backend does not deploy automatically, the staging backend follows
    its own branch, the unused duplicate service has no branch connected, and Vercel does not assign production domains
    automatically.
- **2026-12-05 — merged.** Pull request #36 was merged with a merge commit; `main` is `ed5eef7`.
  - **Run on `main`** (`47479720063`): all four jobs passed.
    - **database:** PostgreSQL 17.11. Guard self-test with the real client 85/85; migration check pass.
      - `current`: 9 migrations; 373/373 tests in 17 suites.
      - `pre_inv10`: 8 migrations; 373/373 tests in 17 suites.
      - Both profiles: 0 skipped, todo or failed; both databases dropped; 0 disposable databases left.
    - **guards:** 85/85; 39 test files classified; tracked files, secret scan and syntax pass.
    - **backend:** 28/28.
    - **frontend:** 131/131 in each of UTC, America/New_York and Asia/Kolkata (each verified); the build compiled.
    - **Logs:** read-only token; no connection string, hosting address or key-shaped value.
  - **Deployments:** none.
    - Vercel made a production build of `ed5eef7` and did not promote it. The live production deployment is still
      `711d469`, and the site serves the same bundle.
    - No Railway deployment.
    - Production and staging health checks return 200, with maintenance mode off.
    - No database was touched and no migration was run.
- **2026-12-05 — database check required (owner-approved).** The `Protect main` ruleset now requires four GitHub Actions
  checks:
  - the three Phase 1 checks;
  - `Database tests (disposable PostgreSQL 17, schema built from repository migrations)`, selected from GitHub's
    suggestions, which come from actual successful runs.
  - **Unchanged:** pull request required; branches must be up to date before merging; force pushes and deletion blocked;
    empty bypass list; enforcement **Active**.
  - **Verified:** the rules GitHub applies to `main` name this ruleset, with four required checks and "up to date"
    enforced. No push to `main` was made to test it. The next pull request's merge box will show the four checks.

## Phase 3 — browser tests in CI, release identity and controlled staging promotion

**Status:** merged on 2026-12-05 (pull request #37, merge commit `9f6f422`). CI on `main` is green in all 5 jobs, and
the browser job is the fifth required check of `Protect main`. **Phase 3 is complete (closed 2026-12-05)**, except P3.6 (hosted browser and write tests), which awaits owner decisions.
The staging switch (`ARCH-CICD-01-P3-staging-branch-change-plan.md`) is closed:
- S1 (baseline), S2 (staging backup and restore proof), S3 (the `staging` environment and the `Protect staging` ruleset),
  S4 (the first promotion, `staging` at `9f6f422`), S5 (Railway staging deploys `staging`), S6 (hosted verification, 17/17)
  and S8 (close-out) are done.
- S7 was skipped by owner decision: Railway "Wait for CI" stays off on purpose.

The results are in sections 8–14 of that plan. Production and Vercel production run what they ran before Phase 3.

### What it is

| Part | What | Files |
|---|---|---|
| Release identity | `GET /api/version` reports the service name, the commit the backend was built from (Railway's build-time commit variable, otherwise `GIT_COMMIT_SHA`; anything that is not a 40-character hex SHA is reported as `null`) and its start time. The frontend marks `<html data-release="<commit>">` from the build-time commit (Vercel's, otherwise `REACT_APP_GIT_COMMIT_SHA`). Both are `Cache-Control: no-store`. | `server/deploymentInfo.js`, `server/server.js`, `src/utils/release.js`, `src/index.js` |
| Database readiness | `GET /api/health/ready`: `SELECT 1` only, cached for 5 s, one query at a time however many requests arrive, 2 s timeout. 200 `{status:'ready',database:'ok'}` or 503 `{status:'not_ready',database:'unavailable'}`, with no error text, host or setting. `/api/health` is unchanged. | same |
| Browser job | a fifth CI job, `browser` ("Browser acceptance tests (synthetic data, loopback only)"). It uses the same disposable PostgreSQL 17.11 service and random password as the database job, and runs `e2e/ci/run-ci.js`. Required by `Protect main` since 2026-12-05, and by the promotion workflow. | `.github/workflows/ci.yml`, `e2e/ci/run-ci.js` |
| Promotion | `Promote to staging`, a manual workflow, moves the `staging` branch forward to one commit that is on `main` and passed CI there, after a reviewer approves. It records who, what and why. | `.github/workflows/promote-staging.yml`, `.github/ci/staging/promotion-check.cjs`, `promotion-policy.json` |
| Staging verification | `Staging verification (read-only)`: GET-only smoke of the staging API, which waits until `/api/version` reports the promoted commit. | `.github/workflows/staging-verify.yml`, `.github/ci/staging/staging-smoke.cjs` |

### Browser job: how a run works

`run-ci.js`:
1. Builds `chitrakala_scratch_e2e` from repository files (profile `current`) under the database safety guard.
2. Starts the backend on `:5100` under the guard. It gets a throwaway admin password and JWT secret, the contact form in dry-run mode and no e-mail key. `/api/health/ready` must answer, and `/api/version` must report the commit under test.
3. Adds the synthetic fixtures (`retest-env.js seed`).
4. Starts the frontend **development** server on `localhost:3100`, with its API on the loopback backend.
   - It is bound to loopback only. CRA 5 accepts a specific host only with its host-name check off, which adds nothing
     for a server that only this machine can reach.
   - The harness then proves the binding: the port must **not** answer on any of the machine's other addresses.
   - If a server exits during start-up, the run stops at once instead of waiting out its timeout.
5. Runs every suite in `test-manifest.json` `browser.ci` in one serial `node --test` run.
6. Runs the completeness gate (`check-test-results.cjs --browser`).
7. Writes a report (pass/fail counts per suite, commit, failures) to the job summary.
8. Always stops both servers, drops the database and deletes the run's throwaway admin password and token. It fails if
   a credential appears in any report file.

Why the development server: the suites choose the customer's country with the `?geo=` test override, which production
builds compile out (`src/utils/geoOverride.js`). A first local run against a production build failed exactly the 8
country-dependent tests, so the override really is absent from production. The frontend job keeps checking the production
build.

**Network boundary:** every browser page goes through `context.route`.
- **Allowed:** only the two ports of the environment under test (frontend `:3100`, backend `:5100`), on a loopback
  address (`localhost`, `127.0.0.1`, `::1`), plus `data:`, `blob:` and `about:`.
- **Blocked:** anything else, a non-loopback host or another local port such as the manual retest backend on `:5000`, is
  aborted inside the browser before any connection and recorded.
- **The frontend's own `/api/` and `/uploads/` requests** go straight to the backend under test.
  - Why: the backend answers fixture images with a relative address, and the development server's `package.json` proxy
    would forward such a request to `:5000`, outside the environment.
  - The run fails if that proxy was used at all.
- **Test A0.3 proves the boundary** with a reserved `.invalid` host and with another local port.
- **In CI** the harness also refuses any profile other than the disposable one, and its API and database helpers refuse
  non-loopback or non-scratch targets.

### What each kind of test proves

| Test | Runs against | Proves | Does not prove |
|---|---|---|---|
| Browser acceptance tests (CI `browser` job) | the **development** build of the frontend and a local backend on the runner, with synthetic data | the customer and admin screens behave correctly, including the `?geo=` country journeys that only development builds can simulate | that the production bundle or a hosted deployment behaves the same |
| Production build (CI `frontend` job) | `npm run build` (not served) | the production bundle compiles. The 136 frontend tests run in three time zones | browser behaviour of the production bundle |
| Release identity (A0, `/api/version`, `<html data-release>`) | the environment under test | which commit the backend and frontend were built from | anything about other environments |
| Staging smoke (`staging-verify.yml`) | the **deployed** staging API (production-like build), GET only | the promoted commit is the one running, its database answers, public data and images are served, admin refuses an anonymous request, and no private field is exposed | screen behaviour, or anything that needs a write |

**Linux portability:** Chrome is found per platform (the runner's preinstalled `/usr/bin/google-chrome`; nothing is
downloaded). Processes are stopped by process group. The `taskkill`, `npm.cmd` and `.exe` paths are used only on
Windows. The retest script's command line runs only when it is started directly, so it can be loaded as a module.

### Test classification (Phase 3)

| List | Suites |
|---|---|
| `browser.ci` (10) | `a0_deployment_smoke` (new, read-only, first), `f_customer_pages`, `h_responsive`, `admin_screens`, `f2_currency_journeys`, `p0_mto_and_compat`, `p0_shipment_to_sale`, `p0_b1_historical_arrival`, `c_orders`, `z_login_limit` |
| `browser.excluded` (2) | `about_real_content` (needs real business content, which does not exist yet), `staging_a3_extra` (written for hosted staging; needs approval for hosted writes) |
| `backend.ci` (+1) | `cicd03_deployment_info` (14 tests, no database) |
| `backend.db` (+1) | `cicd03_deployment_endpoints` (7 tests: version, readiness, 40-request burst leaves every table's row count unchanged, 503 without detail when the database is missing) |
| `frontend.ci` (+1) | `cicd03Release` (5 tests) |

### Promotion rules

`promotion-check.cjs` (`evaluatePromotion` is pure and tested in the self-test) promotes only when **all** of these hold:
- the commit is a full SHA that exists;
- `main` contains it;
- a **push** run of `ci.yml` **on `main`** for exactly that commit succeeded (a pull-request run does not count);
- the four `Protect main` checks plus the browser check each succeeded on it, from GitHub Actions, with no failed run;
- the `staging` environment exists **with a required reviewer** (GitHub would otherwise create it unprotected on first use);
- `staging` only moves forward. It never moves backwards and is never forced; the update uses `force: false`. The
  branch is created only with `create_staging_branch`, and only if it does not exist yet.

The `promote` job re-checks everything immediately before the update. It records a GitHub deployment (environment
`staging`) with the commit, the previous staging commit, who started it, the run and the reason.

Workflow safeguards, each enforced by the self-test:
- manual dispatch only, and only from `main`;
- `permissions: {}` at the top; only the `promote` job has `contents: write`, and it uses the `staging` environment;
- one promotion at a time, never cancelled;
- inputs reach scripts only through environment variables;
- no production host and no deployment or database credential anywhere.

### Local validation (2026-12-05)

On Windows 11, against the throwaway PostgreSQL 18.4 cluster (loopback only, random password). The manual retest
environment on 3000/5000 was not changed.

**Correction:** the first local browser runs did not use only the disposable environment.
- **What happened:** they loaded the two fixture images through the development server's proxy from the manual retest
  backend on `:5000`. That was a read-only GET of synthetic images.
- **How it was found:** GitHub's Linux run, where nothing listens on `:5000`.
- **Fix:** see the network boundary above. The table below is from the fixed harness: it ran with the retest backend
  still on `:5000`, the proxy was never used, and A0.3 showed `:5000` blocked.

| Check | Result |
|---|---|
| guard self-test | 136/136. The Phase 1 and 2 cases are unchanged. The 51 new cases cover:<ul><li>every promotion refusal and mode;</li><li>the GitHub-answer mapping, with a fake API;</li><li>the staging smoke target rules;</li><li>the workflow safeguards.</li></ul>Each workflow safeguard was also shown to fail on a planted problem: an input in a script, an extra trigger, a missing environment, a second `contents: write`, an input inside a value. |
| classification, syntax, tracked files, secret scan | pass (43 test files classified) |
| backend, no database | 42/42 (28 + 14) under the no-database guard |
| database, profile `current` | 380/380 in 18 suites (373 + 7); gate pass; no password in logs; 0 databases left |
| database, profile `pre_inv10` | 380/380 in 18 suites; gate pass; no password in logs; 0 databases left |
| frontend | 136/136 (131 + 5) in each of three runs. Windows ignores `TZ` for Node, so the time-zone part is proven only on GitHub's Linux runners, as in Phases 1 and 2. |
| browser harness | **152/152 in 10 suites**; 0 skipped; gate pass; the database dropped; both servers stopped; no credential in any report file.<ul><li>The development server was not reachable on any of the machine's 4 other addresses.</li><li>The suites took 350 s.</li><li>An earlier run against a production build failed exactly the 8 `?geo=`-dependent tests (see above).</li></ul> |
| staging smoke | 17/17 against the disposable backend (`--allow-loopback`). It fails when the reported commit differs. Production hosts, plain http and short SHAs are refused before any request is made. |
| promotion against GitHub | **not run**: it needs the merged workflow, the `staging` environment and an approved promotion |

### GitHub validation (pull request #37, 2026-12-05)

Head `a9d98c9`, base `main` `ed5eef7`. Run 47486516351 (push) and run 47486518685 (pull request) both passed. Counts are
from the pull-request run; the push run matches.

| Job | Result |
|---|---|
| Repository guards | 136/136 self-tests; 43/43 test files classified; tracked files pass; secret scan of the tree and the 6 commits passes; syntax pass |
| Backend (no database) | 42/42 in 3 suites |
| Frontend | 136/136 in each of UTC, America/New_York and Asia/Kolkata, each process verified in its zone; production build compiled |
| Database (PostgreSQL 17.11) | 380/380 in 18 suites for `current` and for `pre_inv10`; 0 databases left |
| Browser (Ubuntu runner, Chrome 158, PostgreSQL 17.11) | **152/152 in 10 suites**; gate pass; development server unreachable on the runner's 2 other addresses; throwaway credentials removed; database dropped; about 7 minutes |
| Job logs | no connection string, admin password, token or key; per-run values masked |

The two staging workflows are not registered on GitHub until they reach `main` (manual workflows register from the
default branch), and neither has run.

### Validation on `main` (merge commit `9f6f422`, 2026-12-05)

Run 47536725671 (push to `main`): all 5 jobs passed. It was the only workflow run the merge started.

| Job | Result |
|---|---|
| Repository guards | 136/136 self-tests; 43/43 test files classified; tracked files pass; secret scan pass; syntax pass |
| Backend (no database) | 42/42 in 3 suites, 0 skipped |
| Frontend | 136/136 in each of UTC, America/New_York and Asia/Kolkata, each process verified in its zone; production build compiled |
| Database (PostgreSQL 17.11) | 380/380 in 18 suites for `current` and for `pre_inv10`, 0 skipped; 0 databases left |
| Browser (Ubuntu runner, Chrome 158, PostgreSQL 17.11) | **152/152 in 10 suites, 0 skipped**; every expected suite ran; throwaway credentials removed; 0 databases left |
| Job logs | no connection string, password, token or key |

`Promote to staging` and `Staging verification (read-only)` are now registered on GitHub (manual start only). Neither has
run.

### Staging backup runner (S2)

`server/scripts/staging/run_staging_backup.js` is separate from the production backup runner, which is unchanged and still
refuses staging. It checks three independent layers and stops at the first failure:

1. **Before connecting:**
   - the Git-ignored configuration holds only `DATABASE_URL`;
   - it names the stated staging host, port and database;
   - the stated production endpoint is refused, even by host name alone;
   - no redirecting URL parameter;
   - no `PG*` or `DATABASE_URL` variable in the environment;
   - the owner attests the endpoint in Railway.
2. **After connecting:** a read-only session, enforced by the server, with a write probe refused; the stated database;
   the stated staging PostgreSQL major, which differs from production's.
3. **Inside the backup snapshot:** staging-only synthetic records exist, and every artwork the public staging API
   serves is in the database.

Then it:
- dumps that same snapshot (`pg_dump --snapshot`);
- verifies the archive and its SHA-256;
- restores into a **new throwaway loopback cluster**;
- compares every table with locale-independent full-row fingerprints (rows hashed, hashes ordered with `COLLATE "C"`,
  time zone and bytea format fixed on both sides), and also row counts, sequences, schema and constraints;
- re-reads staging to confirm nothing changed.

The checks are pure functions (`stagingTarget.js`) with 11 database-free tests (`cicd04_staging_backup_target`) in the
backend CI job. It was proven first in a loopback self-test, with nine refusal scenarios, before it touched staging.

### Known limitations and dependencies

- **Linux:** proven on GitHub (pull request #37). WSL on the development PC has no Node.js, Chrome or PostgreSQL.
- **The proxy check is conclusive only where nothing listens on `:5000`, that is in CI.**
  - Locally, a request the browser did not route would silently reach the manual retest backend (read-only).
  - The browser routes every `/api/` and `/uploads/` request, which are the paths the application uses.
- **Hosted staging has a read-only verification only.** S5 and S6 are done: staging deploys the `staging` branch, and the
  read-only smoke passed 17/17. "Wait for CI" (S7) was skipped by owner decision.
  - Browser tests against the protected Vercel preview need a "Protection Bypass for Automation" secret, which is an
    owner decision.
  - Synthetic **write** tests on hosted staging need explicit approval and a staging-only test credential.
- **Environment reviewers on a private repository** need a paid GitHub plan. If the repository becomes private on a plan
  without them, promotion is refused, which is the fail-safe outcome.
- **The browser job takes about 7 minutes** on GitHub, the longest job. It runs in parallel with the others, so a pull
  request now waits about 7 minutes instead of about 3 to 4.
- Required-check names: the browser check is required by `Protect main`. Renaming any of the five jobs blocks merging
  until the ruleset (and, for promotion, `promotion-policy.json`) is updated in the same change.

### Journal (Phase 3)

- **2026-12-05 — read-only assessment.**
  - Production tracks `main` with automatic deployment disabled.
  - Staging deploys automatically from the ARCH-INV-10 feature branch. Its application code is identical to `main`
    except one frontend test.
  - The staging database is at the current schema.
  - Vercel production is pinned and automatic promotion is disabled. Previews are protected and there is no automation
    bypass.
  - No `staging` branch exists.
- **2026-12-05 — implementation.** As above, with three findings along the way:
  - Paths in `NODE_OPTIONS` need forward slashes on Windows.
  - Node's test reporter needs a `file://` URL on Windows.
  - The `?geo=` override exists only in development builds, which is why the harness uses the development server.
- **2026-12-05 — pushed and pull request #37 opened (owner-approved; not merged).**
  - **Pre-push checks:**
    - only the Phase 3 files plus the Phase 2 closeout;
    - up to date with `main`;
    - no secrets or forbidden files;
    - no workflow can promote on a push or pull request;
    - the retest environment was up.
  - **Removed before the push:** an unused Vercel host setting in `promotion-policy.json`.
- **2026-12-05 — first GitHub run: two failures, both corrected.**
  - **Browser job (both runs), 136/152.** 16 screens showing the two fixture images got HTTP 500.
    - Cause: the development server's proxy forwarded the images' relative addresses to `:5000`, where nothing listens
      on a runner.
    - Locally the same requests had reached the manual retest backend; see the correction above.
    - Fix: the browser routes the frontend's `/api/` and `/uploads/` requests to the backend under test, and may reach
      only the environment's own two ports. The run fails if the proxy is used. A failed resource load now names its
      path, and a failed run prints the backend's error lines. No assertion was relaxed.
  - **Database job (push run only, `pre_inv10`).** A pre-existing assertion in `gate3b_customer_ready` failed at random:
    it searched the stored item's whole JSON for the substring `999` (the client's ignored quote), which can also occur
    inside a timestamp.
    - Fix: every stored value is now checked exactly against 999. The check is as strict as before for the real defect,
      without the false failures.
- **2026-12-05 — second GitHub run (`a9d98c9`): all 5 jobs green in both runs**, with the counts above.
  - **No deployment.** Railway production and staging have no new deployment; `/api/version` is not live on either.
    Vercel production is still `711d469` and serves the same bundle. Vercel made two protected Previews (anonymous access
    redirects to sign-in).
  - **No changes on GitHub:** no `staging` branch; no environment added or changed; maintenance mode off.
- **2026-12-05 — merged (owner-approved).**
  - **Checks before the merge:**
    - up to date with `main`; 28 reviewed files; no credentials, backups or private notes;
    - all 5 checks green on `5d0b783`;
    - the staging workflows start only by hand, and promotion refuses without a reviewer-protected `staging` environment;
    - Railway production automatic deployment off; Vercel automatic promotion off; the unused duplicate project has no
      connected branch.
  - **Merge:** normal merge commit `9f6f422` (parents `ed5eef7` and `5d0b783`).
  - **CI on `main`:** green in all 5 jobs, with the counts above.
  - **No deployment.** Railway production and staging show no new deployment, and `/api/version` is not live on either.
    Vercel built `9f6f422` as a staged production deployment, **not promoted**; the live site serves the same bundle as
    before. No `staging` branch, no new environment, maintenance mode off.
- **2026-12-05 — browser check required.** `Protect main` now requires five checks. The browser check was selected from
  GitHub's suggestions after the green `main` run, so its name and source app match. Kept as they were:
  - pull request required;
  - the four existing checks;
  - branches up to date;
  - empty bypass list;
  - deletion and force pushes blocked;
  - "do not require status checks on creation".
  
  Saving needed the owner's passkey confirmation. No enforcement test was run.
- **2026-12-05 — staging readiness review (read-only).** Recorded in section 8 of the change plan. Main points:
  - "Prevent self-review" must stay off on the `staging` environment, or nobody could approve a promotion.
  - The administrator bypass of the environment should be turned off.
  - `Protect staging` must not restrict creations or updates.
  - The production backup runner refuses staging by design, so S2 needs a staging variant.
  - How Railway's "Wait for CI" treats a promotion is unconfirmed, because no new CI run follows it.
- **2026-12-05 — staging change plan approved as a working plan; S1 and S2 authorised (S3–S8 not).**
  - **S1, read-only.** Railway, Vercel and GitHub settings and deployments match the plan.
    - Staging and production run different PostgreSQL major versions.
    - A production database web address contains "staging", so databases are never identified by name.
    - Railway holds no staging database backup (paid plan needed).
  - **S2 tooling.** Built the staging backup runner above (local commit, not pushed).
    - Loopback self-test: PASS.
    - Nine refusal scenarios all stopped before any backup: production endpoint, ambiguous file, redirecting parameter,
      `PGHOST` set, no attestation, production major, file not Git-ignored, no staging-only records, wrong database.
    - Backend CI locally: 53/53; guard checks pass. The secret scan caught two literal example URLs in the new test,
      which are now built from a helper.
  - **S2 on staging: PASS.**
    - Identity: all three layers confirmed staging.
    - Schema identical to the repository's `current` profile.
    - 16 tables: row counts and full-row fingerprints identical after the restore; 7 sequences; schema and
      44 constraints identical and validated.
    - Staging re-read unchanged. Public catalogues of staging and production unchanged; no deployment.
    - Backup kept privately with its checksum; credential file shredded; throwaway cluster removed.
  - **Found during clean-up (not changed):** two older, Git-ignored local files also hold the staging database
    password. Reported to the owner privately.
  - **Refinements 9.1–9.7** for the S3–S8 decision are written into the change plan; 9.7 is kept private.
- **2026-12-05 — S3a and S3b (GitHub settings only; S4–S8 not authorised).** Details in section 11 of the change plan.
  - **Environment `staging`:**
    - the owner is the required reviewer;
    - "Prevent self-review" is off and the administrator bypass is off;
    - deployment branches: `main` only;
    - no secrets and no variables.
    - All three workflow jobs run only from `main`, so the branch policy fits.
  - **Ruleset `Protect staging`** (Active, target `staging` only, empty bypass list):
    - deletion and force pushes are blocked;
    - the five GitHub Actions checks are required;
    - "up to date" is off, and checks are enforced on creation.
  - **Bootstrap check before activation.** According to GitHub's rules and the ruleset's own description, a commit
    that passed the checks on another ref may be pushed to `staging`.
    - The `main` head carries all five checks, `success`, from GitHub Actions.
    - A promotion starts no new run, because the workflow's own token does not trigger workflows.
    - Not exercised, because the branch may not be created yet: S4 is the proof. If creation is refused, nothing
      changes. The fallback (separate approval) is "Do not require status checks on creation".
  - **Unchanged:**
    - `Protect main` (last modified before S3);
    - no `staging` branch, no promotion or verification run, no deployment;
    - Railway, Vercel and the databases are untouched;
    - public health, catalogues and the site bundle are identical to S2.
- **2026-12-05 — S4, first promotion (S5–S8 not authorised).** Details in section 12 of the change plan.
  - **Preflight:** GitHub, Railway and Vercel all matched the plan.
  - **Run:** "Promote to staging" #1, started from `main` for `9f6f422` with `create_staging_branch`. The check job
    decided `create`, and the owner approved the `staging` environment.
  - **Result:** `staging` was created at exactly `9f6f422`, under `Protect staging`.
    - GitHub accepted the creation with checks enforced on creation and no bypass, which answers the open bootstrap
      question.
    - The deployment record (ref = SHA, state success) holds the commit, the initiator, the run and the reason. The
      possible refusal of a SHA ref did not occur.
  - **Verification:** 15/17. It failed only on `/api/version` (no answer after 900 s) and `/api/health/ready` (404).
    - This was expected: Railway staging still runs `cfaef81`, which has neither endpoint.
    - It is recorded as a bootstrap limitation, not a hosted verification.
  - **Unchanged:** `main`, Railway (no new deployment), Vercel (no deployment, no promotion), the public state and the
    databases.
  - **Check runs:** the promotion's own three jobs now appear as check runs on the commit. They are not required checks.
- **2026-12-05 — S5 and S6 (S7, S8, hosted write tests and Phase 4 not authorised).** Details in section 13 of the
  change plan.
  - **Preflight:** `main` = `staging` = `9f6f422` with five green checks. The S2 backup is valid. Public fingerprints and
    the staging request log show no data change since the backup.
  - **S5:** in the explicitly selected staging environment, only the backend service's branch was changed, from the
    feature branch to `staging`; "Wait for CI" stayed off.
    - A first mis-selected branch was caught in Railway's staged-change review and discarded before any deployment.
    - Railway deployed `9f6f422` successfully. Health stayed 200 throughout, and `/api/version` reports the commit.
  - **S6:** "Staging verification (read-only)" #1: **PASS, 17/17.** 39 artworks, image from staging, readiness 200,
    maintenance off, admin refuses anonymous, security headers present.
  - **Unchanged:** Railway production (still `main`, automatic deployment off, same active `711d469` release), Vercel
    (no new deployment, no promotion, same bundle), the production public state and the databases.
  - **Rollback:** not needed; the feature branch stays at `cfaef81`.
- **2026-12-05 — S7 skipped (owner decision) and S8 close-out.** Details in section 14 of the change plan.
  - **S7:** "Wait for CI" stays off on purpose. Promotion approval, the five required checks and `Protect staging` are the
    controls.
  - **Final read-only checks:** staging still runs `9f6f422` with the S5 start time (readiness 200, 39 artworks, content
    unchanged). The production public state and bundle are identical. Railway production automatic deployment and
    Vercel automatic promotion are both off, and the duplicate Railway project has no connected branch.
  - **Close-out pull request:** the outstanding local commits (staging backup runner and its test, documents, the
    `CLAUDE.md` documentation rule). It contains no workflow, application, migration or deployment change. Merged
    under `Protect main` after the five required checks pass. The merge commit and the post-merge checks are recorded
    with the next ARCH-CICD-01 update.
  - **Phase 3 complete**, except P3.6.
- **2026-12-06 — Phase 3 close-out merged.** Pull request #38 was merged as `c13d426` after green pull-request and push
  runs. CI on `main` is green in all five checks. Nothing was deployed or promoted: `staging` stays `9f6f422`, Railway
  production stays `711d469`, and the staged Vercel build of `c13d426` is not promoted. Public state unchanged. Details
  in section 15 of the change plan.

## Phase 4 — approval-gated production release

**Status:** release accepted; Phase 4 complete. The plan (`ARCH-CICD-01-P4-production-release-plan.md`) is approved
(R0). R1–R9 are done: the production backend and frontend both run the candidate `3796267`, post-release acceptance
passed, and the historical credential was revoked. The documentation was merged (PR #40, `448ef98`) and ARCH-CICD-01 is formally closed.

### Journal (Phase 4)

- **2026-12-06 — read-only assessment and plan.**
  - **Reviewed:**
    - the three workflows;
    - the ARCH-INV-10 deployment runbook (W1–W15, rollback CP0–CP5);
    - the production backup runner and its evidence;
    - the Railway and Vercel production settings and deployment records.
  - **Baseline:**
    - Railway production runs `711d469`: automatic deployment off, healthcheck `/api/health`.
    - Vercel production is `711d469`, with auto-assign off.
    - `main` = `c13d426` (CI green); `staging` = `9f6f422` (verified 17/17).
    - Railway keeps no managed database backups on the current plan. The latest guarded backup (2026-12-04) re-verifies
      (checksum valid, restore PASS).
  - **Candidate:** `711d469` → `c13d426` changes only the release-identity endpoints and the `data-release` attribute
    at runtime. There is no migration and no dependency change.
    - The staged Vercel build of `c13d426` was opened read-only: `data-release` = the commit, and only the production
      API is called.
  - **Plan:** manual, owner-approved release R0–R9, no new workflow. The rollback branch for `711d469` is still to be
    created (R5). The four blockers and six owner decisions are in plan sections 8 and 9.
- **2026-12-06 — R0 approved (plan, D1–D6, merging this plan); R1–R9 not authorised.**
  - **D1:** the release candidate is this plan's merge commit; `main` is frozen at it until R9.
  - **D2 revised:** Railway documents that applying a variable change redeploys the service, but not which commit that
    deployment builds. A separate rotation could therefore release newer code unintentionally. The rotation is instead
    prepared at R2, applied in the same deployment as the release at R6, and the old credential is revoked at R9.
    Railway documents that a rollback restores the previous image and its variables, so rollback stays possible until R9.
  - **D3:** the check is one owner-sent Contact-form message. The code shows it uses the same e-mail integration (same
    client, credential variable, sender and recipient rule) as inquiries, and writes nothing to the database.
  - **D4–D6:** maintenance mode off (emergency control only); the rollback branch is created at R5; the owner chooses
    the release window before deployment.
- **2026-12-06 — R1–R3 (approved for these steps only; R4–R9 not authorised).** Details in plan section 12.
  - **R1 PASS:** the candidate `3796267` is `main` with five green checks. Railway and Vercel production run
    `711d469` with automatic deployment and domain assignment off. Backup evidence re-verifies. The baseline is recorded,
    and the staged Vercel build of the candidate reports the candidate and calls only the production API.
  - **R2:** credential preparation is with the owner; the staging side is tracked privately and must be settled before
    the old credential is revoked. Nothing changed in Railway.
  - **R3 PASS:** "Promote to staging" #2 fast-forwarded `staging` from `9f6f422` to `3796267` after the owner's
    environment approval. Railway staging reports the candidate; verification 17/17 in the run and in a separate
    "Staging verification (read-only)" run. Staging catalogue, hidden-inclusive catalogue, categories, maintenance mode
    and content fingerprints are unchanged. Production is unchanged on both platforms.
    - **Dispatch note:** the first "Run workflow" submit did not register (no run was created). The inputs were then
      typed, checked and submitted once; exactly one promotion run exists.
    - **Observation:** Vercel built its normal protected Preview for the `staging` branch (staging API), not a
      production deployment.
  - **R6 gate tightened (owner requirement):** a frozen `main` is not proof of what Railway builds. The owner reads the
    commit on the building deployment's card and cancels it if it is not the full candidate SHA (plan section 4).
- **2026-12-06 — R4 and R5 (approved for these steps only; R6–R9 not authorised).** Details in plan section 13.
  - **R4 PASS:** a fresh production backup with restore proof.
    - **Safeguards:** the production endpoint was checked in Railway before connecting; the credential file was
      Git-ignored and matched production; the runner's session is read-only and refused its write probe; the server is
      PostgreSQL 17.11.
    - **Backup:** `production_backup_2026-12-06T03-54-55_pg17.11.dump`, sha256 `22533ace…`, 113 archive entries.
    - **Restore:** into a local scratch database. All 16 table counts equal, 12 of 12 fingerprints identical, schema
      identical (265 objects, 0 drift).
    - **Tool limitation:** the runner on `main` reported FAIL on the schema comparison only, for the 4 CHECK constraints
      that PostgreSQL 17 and 18 print differently (the same case as 2026-12-04). The corrected offline verifier, which is
      in a local unpushed commit, passed every comparison. The runner's FAIL file is kept unchanged next to the new
      re-verification file. Putting the corrected tool on `main` needs a separate approval.
    - **Versus 2026-12-04:** counts and fingerprints identical; only the users fingerprint differs, as expected after the
      admin password rotation.
    - **Clean-up:** credential file and scratch databases removed; the four earlier backups re-checksummed and unchanged.
  - **R5 done:** `rollback/arch-inv-10-711d469` was created at the full SHA `711d4692e7fc980ae34957619c793bf685377196`,
    with no other commit and no tree difference. The Railway `711d469` deployment is the single active one, and the Vercel
    `711d469` deployment is Ready and current on the custom domain. The exact rollback procedure, with verification and
    stop conditions, is recorded in plan section 13. No rollback was executed and the branch was not deployed.
  - **Retention note:** Railway documents 72 hours of image retention on this plan. Measured from creation, it would end
    about 2026-12-07 02:00 UTC; this is not verifiable without performing a rollback. The release window (D6) should
    account for it, and the branch is the reliable route.
  - **Unchanged:** `main` and `staging`, both Railway services' deployments and settings, Vercel production and its
    settings, credentials, and the databases (read only).
- **2026-12-06 — staging credential replaced; final production preflight PASS (R6–R9 not yet approved).** Details in plan section 14.
  - **Staging credential:** a separate staging credential was entered by the owner directly in Railway and deployed. The
    deploy was checked from the running server (full candidate commit, new start time, health and readiness 200). The
    staging catalogue and content fingerprints are unchanged. "Staging verification (read-only)" run #3: 17/17. One
    owner-sent Contact message was delivered and the new credential shows as used.
  - **Preflight:** the five CI checks passed on the candidate; `main` and `staging` are the candidate; the R4 backup and
    its corrected restore verification are valid; `rollback/arch-inv-10-711d469` is on GitHub at exactly `711d469`;
    Railway and Vercel production still run `711d469` with no staged changes and automatic deployment/assignment off; the
    public production state equals the baseline.
  - **Process change:** the first staging attempt was redone after a handling slip, tracked privately. From now on no key
    step is performed or inspected in the Claude browser pane: the owner enters keys and reads Railway's change details in
    their own browser, and every check by Claude uses public endpoints and GitHub.
  - **Rollback note (applies after R9):** a Railway rollback restores the old image together with its stored variables,
    so after the old credential is revoked a rollback would restore a revoked credential (plan section 14).
- **2026-12-06 — R6, Railway production deployment (R7–R9 not authorised).** Details in plan section 15.
  - **Before:** all gates held (`main` = candidate, backup and remote rollback branch valid, production environment and
    service confirmed, no staged changes, baseline captured). The owner reviewed Railway's staged-change summary (one
    change, the credential variable) and confirmed before deploying.
  - **Deploy:** the owner entered the replacement credential and deployed in their own browser; nothing secret was shown
    to Claude.
  - **Result:** `/api/version` reports the full candidate SHA with a new start time; health and readiness 200 (database
    ok). The deployment list shows one new Active deployment ("Merge pull request #39 …") and the previous `711d469`
    deployment Removed. One health poll at the switch got no answer; the next poll, six seconds later, was 200.
  - **Production state:** catalogue (42 artworks), hidden-inclusive catalogue, categories, About, Contact, settings, the
    maintenance state and the admin 401 are identical to the baseline. Railway settings are unchanged. Vercel, the
    databases and the old credential were not touched.
  - **Note:** the owner confirmed "Active" without reporting the card's commit; identity rests on the server's own report.
- **2026-12-06 — R7, Vercel production promotion (R8–R9 not authorised).** Details in plan section 16.
  - **Before:** backend healthy on the candidate. The staged Production deployment (Ready, branch `main`, commit = the full
    candidate SHA) carried the matching `data-release` and called only the production backend. The `711d469` deployment
    was Ready and Current. A Preview deployment of the same commit (branch `staging`) was identified as the wrong
    target and not used.
  - **Promotion:** done by the owner in their own Vercel session on the staged Production deployment, without a rebuild.
  - **After:** the custom domain serves the new bundle and `data-release` = the candidate; the backend reports the same
    commit; home, a category, an artwork and Contact pages load; the catalogue still has 42 public artworks and every
    fingerprint equals the baseline; the `711d469` deployment is now the previous production deployment (rollback
    target); auto-assign is still disabled; Railway and staging are healthy and unchanged; no migration.
- **2026-12-06 — R8, post-release acceptance: PASS (R9 not authorised).** Details in plan section 17.
  - **Checks:** frontend and backend both report the candidate; health and readiness 200; maintenance off; 42 public
    artworks; all catalogue and content fingerprints equal the baseline; admin endpoint 401 (403 with an invalid token);
    the live bundle uses only the production backend; staging separate and healthy.
  - **Contact test:** one owner-sent message on the live site was delivered; the new production credential shows as used;
    the old credential was still active.
  - **Observation (non-blocking, not fixed):** one category has an empty image in the data; the fingerprint is unchanged
    from the baseline.
- **2026-12-06 — R9, acceptance and credential revocation; Phase 4 closed.** Details in plan section 18.
  - **Revocation:** the owner accepted the release, identified the historical credential in the provider's list (name, age,
    oldest of three; no values compared; no other dependency) and deleted only that one. Two keys remain.
  - **After:** production and staging both report `3796267`; health and readiness 200; maintenance off; catalogue and content
    fingerprints equal the baseline; admin 401. No test message was sent; nothing was deployed, migrated or pushed.
  - **Rollback limitation:** an older Railway deployment may restore the revoked credential; the replacement would have to
    be applied again as a separate approved step.
  - **Closure:** Phase 4 release accepted; the original CI/CD implementation (P0–P4) is complete. Pending with approval:
    pushing the documentation commits, the pull request and merge, and lifting the `main` freeze.
- **2026-12-06 — ARCH-CICD-01 formally closed.** The owner accepted the implementation and approved the documentation closeout.
  - **Merge:** PR #40 (7 documentation-only commits: release plan, tracker, journal) merged as `448ef98`. The corrected backup
    verifier, application code, backups, secrets and private reports were not part of it. Guards and secret scan passed
    over the full range before the push.
  - **CI:** all five required checks passed on the PR. On `main`, four passed first time; the browser acceptance job failed
    once on one home-page smoke assertion ("header rendered", 151 of 152 browser tests passed) on a documentation-only change
    and passed on a re-run of the failed job. Treat that smoke assertion as possibly timing-sensitive.
  - **Production and staging:** unchanged by the merge (same release `3796267`, same start times, healthy; live site bundle
    unchanged); no deployment or promotion happened.
  - **Remaining:** security and operational items stay open in the private tracker; they are not part of this closure.
