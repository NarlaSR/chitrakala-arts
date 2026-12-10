# ARCH-INV-11 — technical and testing journal

Synthetic data only in this repository. Figures about real shipments are in the private stakeholder summary.

## 2026-12-07 — preflight

* No earlier invoice code or PDF dependency existed. One `physical_inventory` row is one saleable unit; a set is one unit.
* CLOSED and CANCELLED shipments are locked records, so cost data had to live in separate tables.
* Staging and production schema snapshots compared offline: 265 objects identical, no drift. The comparison tool's closing verdict line refers to the earlier ARCH-INV-10 objects, which both environments already have.

## Design

* **Reads only** from shipments, items, artworks and inventory. All writes go to new tables.
* **Feature detection** (`to_regclass`): without the migration every invoicing route answers `503 INVOICING_NOT_AVAILABLE`.
* **Money** is integer minor units; shares use BigInt largest-remainder rounding with ties broken by line order. Exchange rates are "INR for 1 USD", up to six decimals.
* **Concurrency:** version numbers on editable records, advisory transaction locks, unique partial indexes.
* **Immutability** is enforced twice: in the repository code and by database triggers. Documents and audit rows are append-only.
* **PDF:** a small in-repository writer (Helvetica, WinAnsi), no new dependency, deterministic output. Issued files are stored and never regenerated.

### Schema (11 new tables)

`invoicing_settings`, `shipment_costing`, `shipment_line_details`, `shipment_expenses`, `expense_allocation_runs`, `expense_allocation_lines`, `shipment_invoices`, `shipment_invoice_lines`, `shipment_invoice_numbers`, `shipment_documents`, `shipment_invoicing_audit`. Three trigger functions. `shipment_line_details` is removed with its line when a line is removed from a DRAFT shipment (existing behaviour); allocation lines are snapshots with no foreign key.

### API (all under `/api/admin`, admin token required)

| Route | Purpose |
|---|---|
| `GET shipments/:id/costing` · `PUT …/costing/settings` · `PUT …/costing/lines/:itemId` | Contents, pieces, weights, purchase costs, summary |
| `POST shipments/:id/expenses` · `PUT expenses/:id` · `POST expenses/:id/void` · `POST expenses/:id/documents` | Payments and receipts |
| `POST expenses/:id/allocation/preview` · `POST …/allocation` · `GET …/allocation/history` | Allocation |
| `GET/POST shipments/:id/invoices` · `POST …/invoices/external` · `GET shipments/:id/invoice-audit` | Invoice list, drafts, attached files, history |
| `GET/PUT invoices/:id` · `GET …/preview.pdf` · `POST …/issue` · `…/revise` · `…/void` | Lifecycle |
| `GET documents/:id/download` · `GET/PUT invoice-settings` | Stored files, business details |

### Allocation formulas

For an expense `A` and line basis `b_i`: `share_i = A × b_i / Σb`, in minor units, remainders given one unit at a time to the largest fractions.

| Method | `b_i` |
|---|---|
| Pieces | sets × pieces per set |
| Weight | line weight, converted exactly between kg, g and lb |
| Units | sets |
| Value | sets × purchase cost per set |
| Manual | entered amounts; the unentered rest stays unallocated |

Synthetic example: freight INR 900.00 by pieces over line 1 (2 sets × 4 pieces = 8) and line 2 (1 × 1 = 1) gives INR 800.00 and INR 100.00, that is INR 400.00 per set on line 1.

Landed cost per set = purchase cost + its share of every expense marked *paid separately*. A supplier payment is a control total, not an addition. USD is derived only where a rate was entered.

## Defects found during testing, and fixes

| Found by | Defect | Fix |
|---|---|---|
| Browser, 390 px | Page scrolled sideways: the hidden file input escaped the table's scroll box | Input positioned inside its label |
| Screen review | The class prefix `inv-` was already used by three admin pages; styles leaked both ways | Renamed to `sinv-` |
| Screen review | Global `.btn-primary` rule stretched buttons | Sizing scoped to the card |
| Screen review | Landed-cost table hid its last column; rate shown as `80.000000`; "No invoice yet" after a void; activity list not refreshing | Fixed; browser checks added |
| Screen review, phone | Action words broke one letter per line | No wrapping inside table actions |
| Verification | New suites were not in the CI manifest: an inline `node -e` edit had silently done nothing under the local Node shim | Registered; classification guard passes |
| Scan before commit | One real fee amount in a unit test | Replaced with a synthetic value |

## 2026-12-07 — independent review and pre-PR corrections

Independent review verdict: PASS WITH CONDITIONS, no critical finding. The owner approved the corrections below. The migration had not been applied anywhere, so it was revised in place rather than followed by a second migration. Against `main` the expected schema is still purely additive (258 objects added, 0 removed or changed).

| Finding | Correction | Regression tests |
|---|---|---|
| Waybill "pieces" were compared with artwork pieces | Four separate quantities: shipping packages, merchandise quantity declared in the documents (with source), verified physical pieces, saleable sets. Verification is tied to exactly what was checked (each line, quantity and pieces) and lapses when any of them changes. A declared-versus-verified difference is a documentation exception with an explanation field, never missing inventory. Nothing copies one number into another. | engine: quantities, verification lapse; database: synthetic courier case (1 parcel, 8 declared, 11 pieces, 7 sets); frontend; browser |
| H1: no issuer on an invoice | `issuer_type` (buyer-prepared record, or issued with the supplier's authorization) and `intended_use` (internal record, customs). Supplier authorization needs its reference; customs use needs supplier authorization (checked on issue and by database constraints). A revision's issuer follows from its type. A buyer-prepared PDF is titled "BUYER-PREPARED RECORD - NOT ISSUED BY THE SELLER", says it is not issued, signed or authorized by the seller and is not a customs or shipping document, and is signed "Prepared by (buyer)". External invoices record who issued them. | engine, database, browser |
| H2: customs details missing | Per line HS / HTS code (6 to 10 digits, never derived from a category) and country of origin; on the invoice shipping packages, gross weight and unit, Incoterms 2020 and named place. Packages and gross weight are prefilled only from the shipment's recorded values. Missing details are a notice on an internal record and a blocker for customs use. | engine, database |
| M2: allocated expense could be relabelled | Changing an allocated expense's amount, currency, type or treatment needs a reason and withdraws the allocation (kept in history with reason, admin and time); the expense must be allocated again. Landed cost counts an allocation only in the currency it was made in. | engine, database, browser |
| M3: "Reconciled" with open points | Three statuses (costs, quantities, sets); the shipment is reconciled only when all three are. A line with incomplete sets shows no cost per set, only the money spent. | engine, database, frontend, browser |
| L4: preview integrity | Saving an allocation requires the previewed amounts. Issuing requires the reviewed total and currency, recomputed by the server; any difference is refused. | database |
| L5: currency relabelling | A draft's currency changes only while it holds no amounts. | database, browser |
| M4: number policy (owner decision) | Numbers are never reused, even when void. A revision keeps its invoice's number. When the latest issued version is voided, the only correction is a further revision of that series under the same number; voiding a revision never reactivates or alters another version. The void is recorded with whether the series still has a valid version. | database, browser |
| L3 | The void reason of a void invoice is protected by the trigger. | database (trigger) |

### Historical courier shipment (read-only, unchanged)

| Quantity | Value | Source |
|---|---|---|
| Shipping parcels | 1 | Courier waybill and receipt (owner) |
| Merchandise pieces declared | 8 | Courier proforma invoice (owner) |
| Verified physical artwork pieces | 11 (2 + 2 + 3 + 1 + 1 + 1 + 1) | Approved V4 reconciliation; owner's receipt attestation of 2026-12-04 |
| Saleable artworks / sets | 7 | Shipment manifest and inventory units |

A documentation reconciliation exception, open for owner review. No inventory correction is indicated, and no real shipment, inventory or invoice record was changed. The database suite reproduces this shape with synthetic data.

## Verification

Local, disposable PostgreSQL on loopback, databases `chitrakala_scratch_*`, removed afterwards. Figures below are after the pre-PR corrections.

| Check | Result |
|---|---|
| Repository guards (self-test, classification, tracked files, secrets, syntax, migrations) | Pass |
| Backend suites without database | 80/80 (includes 27 ARCH-INV-11) |
| Backend database suites, profile `current` | 408/408 in 19 suites (includes 28 ARCH-INV-11) |
| Backend database suites, profile `pre_inv10` | 408/408 in 19 suites |
| Frontend, process in UTC, America/New_York, Asia/Kolkata | 141/141 each (includes 5 ARCH-INV-11) |
| Production build with `CI=true` | Compiled successfully |
| Browser acceptance, all 11 suites, commit `58af33b` | 161/161, none skipped (includes 9 ARCH-INV-11) |
| Expected schema against `main` | Purely additive: 258 objects added, 0 removed or changed, both profiles |

**Nothing else changes:** row counts and hashes of artworks, sizes, categories, pricing settings, shipments, items, physical inventory, movements, order requests and order lines were identical before and after the invoicing suite (evidence file `fingerprints_before_after.json` in the artifact folder).

Covered by the database suite: authentication on every route, sets as one unit, validation, all five methods, rounding, preview freshness, duplicates, receipts, prefill without website prices, concurrent saves and creation, immutability, revision, void, attached invoices, cancelled shipments, audit, no public exposure of costs, behaviour without the migration, rollback and re-apply.

Not covered: no run against staging or production data; PostgreSQL 17 (the production major version) not run locally, only in CI once a pull request exists; PDF preview checked in headless Chrome only.

## 2026-12-08 — pull request and CI

With owner approval the commit trailers of the two commits made on Opus 5.5 were corrected (same file trees): `58af33b` → `31235c7`, `b6390c8` → `9a08738`. The branch was pushed and PR #42 opened against `main`; it is not merged.

CI on `9a08738`, run for both the push and the pull request (all checks successful both times):

| Check | Result |
|---|---|
| Repository guards | pass |
| Backend, no database | pass |
| Database tests on **PostgreSQL 17.11**, profiles `current` and `pre_inv10` | 408/408 each (28/28 ARCH-INV-11); migration applied; 0 disposable databases left |
| Frontend, three time zones, and production build | 141/141 each; compiled |
| Browser acceptance | 161/161 (9/9 ARCH-INV-11); 0 disposable databases left |

PostgreSQL 17.11 compatibility is therefore confirmed for the schema build, the migration and every database suite. Still to do before production: the migration and its rollback on a PostgreSQL 17 restore of the production backup (staging step 5).

The docs-only commit `3e1eab8` (this record) became the PR head; CI on it, push and pull request runs, passed every check again.

## 2026-12-08 — merge

Owner approval: merge only. Staging promotion, staging migration, production and changes to real records not approved.

Checks before merging:

| Check | Result |
|---|---|
| PR #42 head, base, state | `3e1eab8` on base `329c683` (still `main`); open, mergeable, no conflicts |
| Required checks (ruleset "Protect main": five checks, strict, no bypass) | all five successful on `3e1eab8`, push and pull request runs |
| Railway production | auto deploy disabled; no staged change; backend reports `3796267` |
| Railway staging | follows branch `staging` only (moved only by the manual "Promote to staging" workflow); branch `staging` and backend at `3796267` |
| Vercel production | auto-assign of custom production domains disabled: a merge only stages a build; the live site still serves the `3796267` release |
| Workflows | `ci.yml` runs tests only; `promote-staging.yml` and `staging-verify.yml` are manual. No workflow, start script or deploy file changed in this PR, and no code applies migrations: `migrate_arch_inv11_invoicing.sql` runs only when applied by hand |

Merged in the GitHub interface with "Create a merge commit"; the ruleset was enforced and nothing was bypassed. `main` = `3237ed4` (parents `329c683` and `3e1eab8`).

CI on `main` at `3237ed4` (push run):

| Check | Result |
|---|---|
| Repository guards | pass |
| Backend, no database | pass |
| Database tests on PostgreSQL 17.11, both profiles | server 17.11; migration applied; 408/408 each (28/28 ARCH-INV-11); 0 disposable databases left |
| Frontend, three time zones, and production build | 141/141 each in UTC, America/New_York, Asia/Kolkata; compiled |
| Browser acceptance | 161/161 in 11 suites (9/9 ARCH-INV-11), none skipped; 0 disposable databases left |

After the merge: Vercel built a production deployment of `3237ed4` as expected but did not promote it (it must be promoted by hand); production backend still `3796267` (same start time as before), live frontend bundle unchanged, staging branch and backend still `3796267`. No migration was applied anywhere. No real shipment, inventory or invoice record was changed; the courier documentation exception above stays open for the owner.

## 2026-12-08 — staging preparation (step 0, local only)

Owner approval: local runner, local disposable database tests, read-only inspection, documentation. Nothing hosted was changed.

**Runner** `server/scripts/staging/run_inv11_staging.js` (decisions in `inv11StagingChecks.js`, target identity from `stagingTarget.js`):

* `verify` is read-only (server-enforced). `apply` writes only the migration file, then applies it a second time.
* Refuses: wrong host, port, database or release commit; production endpoint; any majors other than staging 18 / production 17; redirecting variables; a configuration file that is not Git-ignored; a migration file other than the reviewed SHA-256; a schema other than exactly `expected-schema/current.json` with or without the 258 ARCH-INV-11 objects; a missing or altered backup archive.
* Data is compared row by row (primary key and row hash, no business values stored). A pre-existing row that changed or disappeared stops the run. A new row is accepted only when it belongs to a tagged synthetic record (below).
* It never deploys, restarts or configures anything, and it has no rollback mode.

**Why not `run_a2_staging.js`:** it is specific to ARCH-INV-10, needs the local `server/.env`, and its text check would reject this migration's trigger definitions.

**Tests:** 11 database-free unit tests (`arch_inv11_staging_runner.test.js`, in the CI manifest). Local rehearsal `selftest_inv11_runner.js` on a throwaway PostgreSQL 18.4 cluster, with the real backup runner and the real backend: **42/42** checks (refusals; two forced migration failures leaving no trace; apply and repeat; invoicing on synthetic records leaving business tables identical; rollback, restart and re-apply; no secret in any output). The rehearsal is not part of CI. The hosted path (TLS, staging API checks) cannot be rehearsed locally.

## 2026-12-08 — hosted staging steps 1 and 2

Owner approval: read-only hosted inspections, creation of the one rollback branch, documentation. No promotion, deployment, setting change, database connection or database write. Times are UTC.

**Step 1, baselines** (public GET requests at 05:22 and again at 05:29, identical):

| | Production | Staging |
|---|---|---|
| Backend commit | `3796267` (started 2026-12-06 05:35:12) | `3796267` (started 2026-12-06 05:11:07) |
| Health, readiness, maintenance | 200, ready with database ok, off | 200, ready with database ok, off |
| Public artworks, categories | 42, 7 | 39, 7 |
| Anonymous shipments route / invoicing route | 401 / 404 | 401 / 404 |
| Backend source branch, auto deploy, Wait for CI | `main`, **disabled**, off | `staging`, enabled, off |
| PostgreSQL service image | major 17 | major 18 |

* Public catalogue, categories, About, Contact and settings responses have the same fingerprints as the records of 2026-12-06.
* `main` = `3237ed4`, `staging` = `3796267`. Rulesets "Protect main" and "Protect staging" active; GitHub environment `staging` needs one reviewer.
* Vercel: the live site is `3796267` (bundle unchanged, calls the production API only); automatic domain assignment disabled; the production build of `3237ed4` is not promoted; the `staging` branch preview is `3796267`; previews require a Vercel sign-in; no deploy hooks.
* **Not checked live:** the staging and production databases were not queried (no credential in this step). Server version comes from the service images; the schema and the absence of the ARCH-INV-11 tables are checked fail-closed by the runner at step 6. "No data change" rests on: read-only requests only, and identical public responses.

**Step 2, rollback readiness** (Railway staging, menus read, nothing selected):

* Active deployment: `3796267`, created 2026-12-06 **05:10:36**. Offers Redeploy and Restart; Rollback is not offered for the active deployment.
* A second, removed deployment of the same commit (created 2026-12-06 01:57:25) still offers Rollback. It predates a later change to the service variables. **It is not the rollback target:** choose by creation time, not by commit title.
* Rollback was offered on deployments removed about 48 to 60 hours earlier and not on one removed about 107 hours earlier, which agrees with the documented 72 hours after removal (removal time taken as the next deployment's creation). The older one still offered Redeploy.
* So after promotion: Rollback to the 05:10:36 deployment for 72 hours; later Redeploy, which rebuilds from source (not tested). Rollback also restores that deployment's variables; do not change staging variables between promotion and the end of acceptance, or re-check this.
* Release difference `3796267` → `3237ed4`: fast-forward; no new runtime environment variable, dependency or deployment-configuration change; `server.js` only registers the invoicing routes; nothing applies the migration at startup.
* Runner check: between `3237ed4` and the runner commit `817ea2e` only the runner, its test, the test manifest line and documents differ. The migration file at `3237ed4` has the SHA-256 the runner requires. Check again before step 8.

**Rollback branch** `rollback/arch-inv-11-staging-3796267`: absent before; created 05:28 by a normal push of the commit (no force, new branch); verified with `git ls-remote` and the public API at exactly `3796267d8326b0a3ea84c00f5d04504ecdbdc001`. The two earlier rollback branches are unchanged. No ruleset protects `rollback/*`.

**Side effects of creating it:** one CI run (tests only, run 47994586446). No new Railway deployment in either environment and no new Vercel deployment.

## 2026-12-08 — hosted staging step 3 (promotion) and step 4 (stopped part-way)

Owner approval: steps 3 and 4 only. No migration, backup, database connection, synthetic record, setting or variable change, and nothing in production. Times are UTC.

**Step 3, promotion: PASS**

* Before: `main` = `3237ed4` with its five CI checks green; rollback branch at `3796267` (its own CI run passed); production auto deploy disabled; Vercel automatic domain assignment disabled; no pending Railway staging change.
* "Promote to staging" [run 47995303480](https://github.com/NarlaSR/chitrakala-arts/actions/runs/47995303480), from `main`, full commit SHA, "create staging branch" unchecked. Check: promotable, fast-forward from `3796267`. The owner approved the environment review. `staging` = `3237ed48993c67e5c01d4057044802d29bd3d8e3` at 05:36; promotion record 8369871539.
* Railway staging: deployment `e6a1f287-6220-4355-8156-540397525ac8`, created 05:36:37, backend started 05:37:16, active; no error-level line in its deploy log.
* Vercel: Preview build of `3237ed4` for `staging` ready (record 8369879142); the branch address serves that commit.
* Workflow verification **17/17**.

**Step 4, read-only verification: STOPPED**

| Check | Result |
|---|---|
| Health, readiness, maintenance off | Pass |
| `/api/version` = `3237ed4` | Pass |
| Public catalogue, categories, About, Contact, settings identical to before promotion | Pass |
| Anonymous invoicing request 401 (404 before); anonymous shipments 401 | Pass |
| Preview bundle: 22 staging API references, 0 production; data requests observed went to staging only; no console error on the home page | Pass |
| Preview uses the staging backend **exclusively** | **Fail:** the home page loaded 5 images (developer logo, 4 featured artworks) from the production host |
| Signed-in checks: shipments, inventory, invoicing 503, setup message, whole-screen review | **Not run** |

* **Stop:** the approval said to stop on any staging request to production. The preview tab was closed after reading the page's own request list; nothing else was loaded from the preview and nobody signed in.
* **Cause:** staging data holds absolute production image addresses (34 of the 36 artwork image addresses among 39 public artworks, the developer logo and the About story image; category images are relative). This is finding F1 of the ARCH-INV-10 hosted staging results. It is not from this release: the public responses are identical before and after, and the release changes no image handling.
* **Effect:** anonymous public image reads (`<img>` tags, no token). All `fetch` calls in the application use the preview's staging API address. Signing in opens the admin dashboard, whose thumbnails would load from production too.
* **Verification gap:** the workflow check "artwork image addresses do not point at production" looks at one artwork only, so it passed.
* Changing the stored addresses would be a staging database write on records treated as real: not approved, not done.

**Production unchanged:** backend `3796267` with the same start time, public responses and live bundle identical before and after (production did serve the image reads above). No new production deployment.

**Database:** not queried. No step applied the migration or created records; whether staging has the invoicing tables is not verified (the signed-in 503 check did not run; the runner checks it at step 6).

**Rollback readiness:** the previous staging deployment (`3796267`, created 2026-12-06 05:10:36) was removed at about 05:37 on 2026-12-08 and now offers Rollback. By the 72-hour retention, until about **2026-12-11 05:37**. Nothing was rolled back.

## 2026-12-08 — step 4 resumed and paused; staging password reset prepared (local only)

* The owner approved completing step 4 with one narrow exception: read-only GET requests for the already documented public images (artworks, developer logo, About photo) may reach production; no other production request. Changing the stored image addresses and the one-artwork smoke check are a separate follow-up.
* With the exception in place the staging sign-in page was re-checked: its data request went to staging only, no production request, no console error.
* The signed-in checks are **paused** until the owner can sign in to staging. The owner asked for a password reset to be prepared.

**Reset tool** (`server/scripts/staging/reset_staging_admin_password.js`):

* Fail-closed target checks shared with the backup runner (stated staging endpoint, never production, PostgreSQL 18 vs 17), plus the owner's typed confirmation.
* Takes a fresh backup with `run_staging_backup.js` (restore proven) before anything else, and requires the user accounts to equal the ones in that backup.
* Changes one value, the password of one named admin account, in one transaction; rolls back if anything else in `users` would change.
* The password is typed at hidden prompts by a local wrapper (`server/scripts/staging/reset_staging_password.ps1`, Git-ignored because it holds endpoints); it is never printed, logged or stored. 16 to 72 characters (bcrypt reads 72 bytes).
* It does not end existing sign-ins: tokens already issued stay valid up to 24 hours. Ending them would need a `JWT_SECRET` change, not approved.
* Local rehearsal `server/scripts/staging/selftest_reset_password.js` on a throwaway PostgreSQL 18 cluster: **32/32** (refusals, forced rollback, sign-in old/new, only that password changed, wrapper with stand-in prompts, no secret in outputs). Cluster, database and credential files removed.

**Not run on staging.** Nothing hosted changed. The reset is a staging data write: the owner runs it. It comes before the step 6 baseline, and the step 5 backup is taken after it, so the changed account is not reported as an unexpected change.

## 2026-12-08 — hosted staging step 4 completed (signed-in, read-only): PASS

**Sign-in:** the owner ran the password reset (06:06 UTC): backup with restore proof first, one admin password changed, nothing else in the user accounts. The owner then signed in; no credential passed through the checks. That backup also showed that staging lacks exactly the 258 invoicing schema objects: the migration is **not applied** there.

| Check | Result |
|---|---|
| Signed-in application requests go to the staging backend only | Pass: the dashboard load after sign-in, then 25 recorded requests, all GET with the token, all to staging (19 × 200, 6 × 503) |
| Production requests are only approved public images | Pass: `<img>` loads only, 34 addresses, all on the documented list |
| Shipments list and three shipment pages (delivered, closed, older delivered) | Pass: filter counts add up to the 23 rows; manifest quantities match the units |
| Physical Inventory | Pass: 45 rows; every filter count equals the rows of that status |
| Inventory Movements | Pass: 185 events after "Load next page" (the number in the backup) |
| Invoices and Landed Cost without the migration | Pass: costing and invoices answer 503 `INVOICING_NOT_AVAILABLE`; the card shows "Invoicing is not set up on this database yet. Shipments and inventory work as usual." |
| Console | Pass: the six expected 503s; three 401s from sign-in page loads before the checks |
| Desktop screens (1440 × 900) | Pass: no sideways overflow |
| Staging `3237ed4` healthy; production `3796267`, same start time; public data and live bundle unchanged | Pass |

Nothing was saved, submitted or changed on the screens.

**Found, not caused by this release:** 8 of the 34 production image addresses answer 404, so those thumbnails are blank on staging. The 8 artworks are listed on staging but not in the production public catalogue. All 42 images in the production catalogue answer 200, so the live site is not affected. Diagnosed with direct anonymous GETs of the 8 addresses, the production catalogue and its 42 listed images. Belongs to the staging image-address follow-up.

**Layout, unchanged by this release** (the new stylesheet is scoped to the invoicing card): "Save Status" and "+ Add New Artwork" stretch across the row; "+ Create Shipment" has no button outline.

**Next, needing approval:** step 5, a new verified staging backup (the one above predates the password change), then the step 6 baseline.

## 2026-12-08 — hosted staging steps 5 (backup) and 6 (baseline): PASS

Owner-approved; step 4 accepted, including its image exception. The owner ran one local command (Git-ignored, chains the existing tools) and typed the connection values. Staging was only read; production was not contacted.

| Check | Result |
|---|---|
| Identity | the recorded staging endpoint, PostgreSQL 18.6, staging markers, all 39 API artworks present, backend `3237ed4` |
| Step 5 backup | 16 tables; SHA-256 re-verified; restored into a throwaway local cluster with equal counts, full-row fingerprints, sequences and schema; staging unchanged afterwards |
| Step 6 schema | exactly the reviewed schema without the migration |
| Tag `STAG-INV11` | unused |
| Step 6 baseline | 488 records in 16 tables, each with its key and hash; equal to the backup; a second read found no change |
| Independent local check | a second restore of the archive: 488 of 488 records identical; removed |
| Against the backup taken before the password reset | only `users` differs |

Every one of the 488 records is protected. Backup identification, checksum, recovery instructions and the personal-data totals are in the private records.

**Six existing tables that fixtures will add to** (new keys only, each matching the rule in `inv11StagingChecks.js`): `artworks` (title `STAG-INV11 …`, not on the website), `artwork_sizes` (of those), `shipments` (reference `STAG-INV11-…`), `shipment_items` and `physical_inventory` (tagged shipment and tagged artwork), `inventory_movements` (tagged artwork and unit). Any change to a baseline record, or a new record elsewhere, stops the runner.

**Before step 7:**

* Admin screens load the known production images, so step 7 and step 10 need the step 4 image exception stated for them.
* New uploads store `BASE_URL` + path (`server.js`). The owner confirms in Railway that the staging backend's `BASE_URL` is the staging address; not verified here.
* The artwork form requires an image: four plain test images, attached by the owner.
* No other editing on staging until step 11.

### Nonblocking observations, tracked separately (not fixed here)

| ID | Observation |
|---|---|
| O1 | Eight staging artwork images are blank: their production addresses answer 404. The live catalogue is not affected |
| O2 | "Save Status" and "+ Add New Artwork" stretch across the row; "+ Create Shipment" has no outline. Not from this release |
| O3 | Staging data holds production image addresses (ARCH-INV-10 F1), and the promotion smoke check inspects only one artwork |

## 2026-12-08 — hosted staging step 7 (synthetic fixtures): PASS

Owner-approved, conditional on the staging configuration check. Fixtures were created through the normal admin screens on staging; the owner attached the four test images and ran the final comparison.

**Preflight:** staging `3237ed4` healthy and ready; step 5 backup present with a matching checksum; step 6 baseline present; the admin screens called only the staging API. The owner confirmed that the staging `BASE_URL` is the staging address and that production still shows `3796267`.

| Fixture | Staging ID | Size ID | Saleable items | Pieces per item (expected) |
|---|---|---|---|---|
| STAG-INV11 Single Sample | `art-1796745979999` | 777 | 5 (A 1, B 4) | 1 |
| STAG-INV11 Two Piece Set | `art-1796746130400` | 778 | 4 (A 1, B 2, C 1) | 2 |
| STAG-INV11 Three Piece Set | `art-1796746327620` | 779 | 2 (A 1, B 1) | 3 |
| STAG-INV11 Four Piece Set | `art-1796746426749` | 780 | 2 (A 2) | 4 |

| Shipment | ID | State | Lines (IDs) | Inventory units | Unit status | Pieces (expected) |
|---|---|---|---|---|---|---|
| STAG-INV11-A | 27 | Closed | 4 (32-35) | 5 (49-53) | received, not inspected | 14 |
| STAG-INV11-B | 28 | Closed | 3 (36-38) | 7 (54-60) | received, not inspected | 11 |
| STAG-INV11-C | 29 | Draft | 1 (39) | 1 (61) | pending | 2 |

Movements 190-226 (37): 13 "unit created", 12 "shipped", 12 "received". Inventory counts 13 saleable items, never the 27 expected pieces. Pieces per item cannot be recorded until the invoicing tables exist: enter them at step 10, with 1 parcel and 8 declared on STAG-INV11-B.

| Check | Result |
|---|---|
| Image uploads | all four stored with staging addresses and load; the first was validated before the others were created |
| Writes made by the screens | 27, all to the staging API, all successful: 4 artworks, 3 shipments, 8 lines, 12 status changes |
| Comparison with the step 6 baseline (read-only, 16:22 UTC) | PASS: all 488 records unchanged, none removed. Added only: artworks 4, sizes 4, shipments 3, lines 8, units 13, movements 37 |
| Other tables | no new order request, user, category, setting or content record; invoicing tables still absent |
| Public view | catalogue (39), categories, About, Contact and settings answers identical before and after; each fixture answers 404 to a public read |
| Notifications | no request that sends e-mail was made (no order request, no contact message) |

Before the owner ran it, the comparison command was rehearsed on a throwaway local database: it passes a tagged addition and fails an untagged new record or a changed record (7/7).

**Errors:** none from the application. The invoicing requests answered 503 as expected without the migration.

**Nonblocking usability observations (not fixed here):**

| ID | Observation |
|---|---|
| O4 | Shipment manifest: the Size values wrap and sit centred under a left-aligned heading |
| O5 | Shipment inventory table: units created together are not listed in number order (57, 54, 56, 55) |

**Retention (proposed, to decide after acceptance):** keep every fixture. Artworks stay hidden; A and B stay Closed and C stays Draft unless acceptance moves it. Shipments, units and movements are never deleted (decision of 2026-12-03), so no clean-up is planned.

**Readiness for steps 8 and 9:** ready. The runner re-checks the baseline before applying, and the only changes since it are tagged. No other editing on staging until then. The step 5 backup was taken before the fixtures, so restoring it would remove them; a fresh backup just before step 8 would avoid that.

## 2026-12-08 — hosted staging steps 8 (migration) and 9 (idempotency and integrity): PASS

Owner-approved, with a fresh backup before the migration. The owner ran one local command (Git-ignored) that stops at the first failure; it ran once, 16:52 to 16:53 UTC. The only write to staging was the reviewed migration. Step 7 was accepted.

**Before:** staging `3237ed4`, healthy and ready; migration file SHA-256 `ad5bbc35…` equal in the release, the working copy and the review record; application code identical to the release. The runner is a local tool (commit `785087d`, not part of the release, unchanged since): 11/11 unit tests and the 42/42 local rehearsal passed again.

| Stage | Result |
|---|---|
| Fresh backup | PostgreSQL 18.6; 16 tables; SHA-256 re-verified; restored into a throwaway local cluster with equal counts, full-row fingerprints, 7 sequence positions, schema and validated constraints; staging unchanged afterwards |
| Release, schema, original records | `3237ed4`; schema exactly the reviewed one without the migration; earlier records unchanged |
| Pre-migration baseline | **557 records**: 488 original unchanged, 69 synthetic, exactly those recorded after step 7, linked as planned; no sequence or timestamp showing a later write |
| Migration | applied; **258 new objects** (147 columns, 67 constraints, 23 indexes, 7 sequences with 7 owners, 4 triggers, 3 functions); 0 removed, 0 changed |
| New tables | 11, all empty |
| Second application | no-op: schema snapshot identical, data identical |
| Read-back (read-only) | schema exactly the reviewed one with the migration |
| All records before and after | **557 of 557 identical** |

Row identity covers shipment statuses, artwork visibility, inventory units, movement history and order requests.

**A local gate added for this run** (not in Git, kept with the private evidence): the runner does not save a full snapshot before it applies, so a script restored the fresh backup locally, built the 557-record baseline, blocked the migration unless every condition held, and compared it with the runner's post-migration snapshot. The whole command was rehearsed on a throwaway database (11/11), including three cases that must stop before the migration and a repeat run.

**Application afterwards:**

| Check | Result |
|---|---|
| Health and readiness | 200 / 200, still `3237ed4` (no restart or deployment) |
| Public pages | catalogue (39), categories, About, Contact and settings answers identical to before |
| Invoicing without sign-in | 401 |
| Signed-in, `STAG-INV11-A` | costing and invoices answer 200; the card shows "No invoice yet", "Not reconciled", 5 saleable sets and no piece counts yet; nothing was saved |
| Requests from that screen | 4 authenticated reads, all to the staging API; no production host loaded |
| Production | not contacted; the owner confirmed it still shows `3796267`; production database untouched |

**Nonblocking observation:**

| ID | Observation |
|---|---|
| O6 | The summary card says "All sets complete" before any piece count has been recorded (it means no set is marked incomplete) |

**For production:** put the before-migration snapshot and the schema comparison into the reviewed tooling; test the migration on a PostgreSQL 17 restore; confirm backup and restore cover the new tables with stored files (no staging backup has been taken since the tables were created).

**Readiness for step 10:** ready. Its writes are permanent on staging (issued invoices, numbers and audit rows cannot be removed). Step 11 compares with `inv11_post_migration_2026-12-08T16-52-36.json`, so edit nothing else on staging.

## 2026-12-08 — hosted staging step 10 (synthetic admin acceptance): tests run, **not ready for production**

Owner-approved. Only the tagged synthetic shipments, through the normal admin screens. No application, schema, deployment or production change.

**49 scenarios: 42 PASS, 7 FAIL.**

| Area | Outcome |
|---|---|
| Quantities | 27 pieces verified across 13 saleable sets; parcels, declared quantity, pieces and sets kept apart; no inventory units changed |
| Allocation and landed cost | all five methods and the corrections matched independent hand figures to the last paisa or cent, INR and USD |
| Invoice lifecycle | draft, issue, PDF, revision, void, number reuse refused, attached supplier invoice; issued PDFs byte-identical after later revisions |
| Access | 34 of 34 requests without a valid sign-in refused, twice |
| Screens | desktop and 390 px: no sideways page scroll, figures consistent; usability findings below |
| Data | 557 earlier records unchanged; 188 new invoicing records, all of the synthetic shipments or the one business-details row; public answers unchanged; synthetic artworks hidden |
| Production | not contacted; the owner confirmed it still shows `3796267` |

**Defects (nothing fixed):**

| ID | Severity | Defect | Proposed correction |
|---|---|---|---|
| D1 | High, blocker | Non-printable text in Country of origin does not block issue; the PDF prints `????` (reproduced locally, not issued on staging) | Check every printed field |
| D2 | High, blocker | The invoice states complete sets while a set is recorded damaged, with no warning | Warn or block, and change the wording (owner decision) |
| D3 | High, blocker | A draft cannot be voided if it is customs use and buyer-prepared, or supplier-authorized without a reference; the message wrongly suggests reloading, and the draft blocks the original | Two table checks exempt only drafts: additive migration and rollback that also exempt never-issued voided rows, with tests |
| D4 | Medium | "All sets complete" with blank piece counts (O6 confirmed); an invoice can be issued with none | Show "Sets not checked"; owner decides whether to block |
| D5 | Medium | The reason for withdrawing an allocation is not shown | Show it in the allocation history |
| D6 | Medium | Saving one line erases unsaved typing on the others | Reset a form only when its own record changes |
| D7–D10 | Low | Draft and void wording; missing or accumulating messages; card prefers a draft over an issued invoice; activity entries do not name the record; phone layout and split amounts | Text and layout changes |

**Workaround for D3** (both confirmed): set Intended use to internal record, or enter the approval reference, save, then void. On a real record never enter a reference only to get a void through.

**Correction to "Known limits" below:** issuing is blocked for most unprintable text, but not in Country of origin (D1).

**Closing check:** the read-only comparison against the step 6 baseline and the step 8 snapshot passed (the comparison step 11 prescribes). Steps 11 and 12 still need approval. No staging backup has been taken since the invoicing tables were created.

## 2026-12-08 — corrective development for D1–D6 (local only; separate from the staging acceptance above)

Owner-approved: local correction, disposable local tests and documentation. **Nothing was pushed, deployed or written to a hosted system; staging and production were not contacted.** Staging data is as step 10 left it.

Branch `feature/ARCH-INV-11-defect-corrections` from `3237ed4`: `bab2661` (D1 safeguards, D2–D6), `4fbfd54` (D1 languages), `b97cbe1` (decision and admin guide). These tracker and journal entries are on `docs/ARCH-INV-11-defect-corrections`, on top of the unpushed staging documentation.

### Root causes and corrections

| ID | Root cause | Correction |
|---|---|---|
| D1 | The PDF writer had only Helvetica with Windows-1252 and wrote `?` for anything else; the blocker check listed fields by hand and missed country of origin and the open-question note | Every printed field is checked and named. The writer refuses to produce a final PDF with a character it cannot print; a draft preview shows the character code. Latin, Greek, Cyrillic, Devanagari and the rupee sign are now printed with embedded Noto fonts (`pdfFonts.js`, fontkit 2.0.4). Customs use needs a recognised ISO country of origin |
| D2 | Completeness was never checked at issue, and the PDF always wrote "Complete artworks / sets" | Customs use is blocked on unverified, inconsistent or undocumented records, naming the shipment lines; internal records need an acknowledgement bound to the records shown (`expected_condition`), stored in the audit. The PDF states "complete" only when verified and prints a "Condition of goods" section |
| D3 | Checks `ck_si_customs_needs_supplier` and `ck_si_supplier_authorization` exempted only `DRAFT`, so voiding such a draft violated them | New migration `migrate_arch_inv11_draft_void.sql` also exempts `VOID` with no issue date. The applied ARCH-INV-11 migration is unchanged. Its rollback refuses while a voided draft depends on it and deletes nothing. Without the migration the application now says why and how to proceed |
| D4 | "Complete" meant "no incomplete set recorded", even with blank piece counts | States: verified complete, incomplete or damaged, not verified. Verification lapses when quantities, pieces, incomplete sets or missing pieces change, and a stale confirmation is refused |
| D5 | The reason was stored (`withdrawn_reason`, actor, time) but never returned or shown | Shown in expenses, allocation, earlier versions and activity. No schema change, nothing backfilled |
| D6 | Forms were rebuilt from the server after any save, and the whole card was unmounted while the shipment reloaded | A form with unsaved typing keeps it and its original version (stale saves are still refused); leaving, reloading, Back and logout ask first |

### Changes of behaviour to review

* A customs invoice whose lines or quantities differ from the shipment manifest is refused, so it cannot cover only part of a shipment.
* Customs use also blocks unstated pieces and an unexplained declared-quantity difference.
* ~~Fully documented damaged sets do not block customs use.~~ **Superseded 2026-12-09 (B4):** while missing and damaged pieces are recorded together, any incomplete, missing or damaged set blocks customs use; internal records print the condition and are acknowledged.
* The packing record does not separate "damaged" from "incomplete" sets; both are shown together, with inventory-damaged units named. Separating them would need a new field.
* The issue request must send `expected_condition` when a set warning exists: release backend and frontend together.
* Existing verifications of complete lines stay valid; a line with a recorded incomplete set must be verified again.

### Verification (local)

| Check | Result |
|---|---|
| Database suites, PostgreSQL 18, profiles `current` and `pre_inv10` | 419/419 each (baseline before changes: 408/408) |
| Database suites, PostgreSQL 17.11, both profiles | 419/419 each |
| Database-free backend suites | 85/85 |
| Frontend tests | 150/150 in each of UTC, America/New_York and Asia/Kolkata, on the final code |
| Production build, repository guards | pass |
| Browser acceptance, desktop and 390 px | 175/175; whole-screen review of the new screenshots |
| PDF review | rendered samples checked by eye (Hindi conjuncts and vowel order, draft codes); Western European output byte-identical to the previous commit |

Evidence: `ARCH-INV-11\Evidence\corrections-2026-12-08`.

### Downloads (owner-approved)

fontkit 2.0.4 with 11 dependent packages (npm, MIT and Apache-2.0, no install scripts); four Noto font files, revision `265bd13` of `notofonts/notofonts.github.io` (OFL 1.1, hashes in `server/invoicing/fonts/README.md`); PostgreSQL 17.11 Windows zip from EnterpriseDB (test use only; the binaries carry no code signature; removed afterwards). Docker Desktop failed to start (stale socket file, also on 2026-12-05) and was left unchanged.

### Before any later staging work

* Separate approval and a fresh verified backup that includes the invoice tables and stored files.
* The staging runner compares against `expected-schema/current.json`, which now describes the new constraints: it has no step for this migration and must be extended and rehearsed first.
* `.github/ci/test-manifest.json` is changed both here and on the staging tooling commits; combining them needs a manual merge.
* Rolling code back to `3237ed4` keeps working with the new constraints; it ignores them.

### Not done

D7–D10 and the other step 10 observations (void and superseded PDFs unmarked, stale allocations still counted, manual all-zero allocation allowed, built-in party names, "Costs reconciled" with no expenses, thousands separators) are unchanged. Independent review has not taken place.

## 2026-12-09 — customs-invoice corrections B1–B6 (local only; after the independent review of D1–D6)

Owner-approved: local implementation and testing of B1–B6 and minor fixes. **Nothing was pushed, deployed or written to a hosted system; staging and production were not contacted; no migration was added.** Commit `2d13efb` on `feature/ARCH-INV-11-defect-corrections` (code, tests, business decision, admin guide). These journal and tracker entries are on `docs/ARCH-INV-11-defect-corrections`.

### Findings and corrections

| ID | Finding | Correction (no schema change) |
|---|---|---|
| B1 | A customs invoice could contain lines that were no longer on the shipment (reviewer's doubled-total scenario: an item removed from a Draft shipment after the draft was saved) | `QUANTITY_DIFFERS_FROM_SHIPMENT` also flags invoice lines whose `shipment_item_id` is not on the current manifest. Blocker for customs, warning for an internal record. Checked in `checksFor`, so at issue on the server |
| B2 | A second customs invoice could be issued for one shipment | `CUSTOMS_INVOICE_ALREADY_EXISTS` blocker: the first series that ever issued a customs version owns the lifecycle, also when later superseded or voided. Computed under the existing shipment advisory lock (`pg_advisory_xact_lock(1111, shipment_id)`), so two concurrent issues give one 200 and one 409. Also fixed: a voided never-issued revision no longer stops a voided series from being revised (the restart uses the latest issued version) |
| B3 | Internal documents did not say so on the page; partial coverage was not stated | PDF: `INTERNAL RECORD — NOT FOR CUSTOMS USE` under the first rule and in a footer line on every page; from `coverageOf()` also `PARTIAL RECORD — DOES NOT COVER THE COMPLETE SHIPMENT` with covered and total lines and artworks/sets, or `COVERAGE OF THE SHIPMENT NOT ESTABLISHED` / `QUANTITIES DIFFER FROM THE SHIPMENT`. Customs documents are unlabelled. Attached external documents are not generated and not labelled |
| B4 | Missing (not shipped) and damaged (shipped) pieces were combined | The existing record cannot separate them (one `missing_components` count). Interim: customs is blocked (`SET_CONDITION_NOT_SEPARABLE`) whenever incomplete, missing or damaged pieces are recorded; internal records keep the goods with a warning, acknowledgement and the wording "recorded as missing or damaged… the record does not show which were shipped". **Supersedes the earlier statement that fully documented damaged sets do not block customs.** A proper representation needs a schema change: see "Proposal for B4" |
| B5 | Current inventory damage (`DAMAGE_NOT_DOCUMENTED`) was treated as damage in shipping | Removed. Only damage recorded before the unit's first AVAILABLE movement relates to arrival (`receipt_damage_units`); it is reported as "condition when shipped not established" and lapses the verification until the administrator re-confirms it. Damage in storage after AVAILABLE is information only. Unknown (status DAMAGED, no DAMAGED movement) is reported as unknown. No inventory record or movement is changed |
| B6 | The manifest could change after a customs invoice was issued | Application-level lock, `server/invoicing/manifestLock.js`: while an ISSUED customs invoice exists, adding or removing items (`dbQueries.js`) and changing piece counts, incomplete sets, missing pieces or condition note (`saveLineDetails`) are refused with HTTP 409 `MANIFEST_LOCKED_BY_CUSTOMS_INVOICE`; costs, weights and notes stay editable. All paths take the shipment advisory lock first. Voiding the invoice releases it; the correction is a revision. Works when the invoicing tables do not exist (`to_regclass`). A pre-departure customs invoice is allowed once the manifest is verified |
| — | UK alias; font licences; rollback test | "UK" and "U.K." accepted, lowercase codes still refused; `OFL-NotoSans.txt` and `OFL-NotoSansDevanagari.txt` added with hashes in the fonts README (taken from the default branches of the font repositories, not the pinned revision); the rollback test now runs on its own connection that is always rolled back and released |

### Proposal for B4 (needs approval; not implemented)

Add two nullable columns to `shipment_line_details` (additive migration with a rollback, tested on a scratch database): `pieces_not_shipped` and `pieces_shipped_damaged` (NULL = not stated, which is every existing row). No database constraint on their sum, because code from before the migration writes only the combined count; the application validates `pieces_not_shipped + pieces_shipped_damaged = missing_components` once either is stated. Customs would then use: expected pieces on the line = components per set × quantity − `pieces_not_shipped`, with damaged pieces described under Condition of goods; a line with the combined count but no split stays blocked. Compatibility: the application must keep working when the migration is not applied (as for D3); rolling back drops the columns and loses only the split. Owner decisions needed: whether a customs invoice may declare a value for damaged pieces, and whether a set with not-shipped pieces is still one declared set.

### Decisions made by the implementer, for the owner to confirm

* B2 is strict: a voided or superseded customs invoice still owns the shipment's customs lifecycle. Loosening it (allow a new customs invoice after the customs invoice was voided) is a small change.
* B6 does not block cancelling a shipment that has an issued customs invoice, and does not lock a Ready-to-ship manifest for internal records. It changes the 2026-11-28 rule that a Ready-to-ship manifest accepts additions, for shipments with an issued customs invoice.
* Cost-allocation settings (`saveCostingSettings`) take the shipment lock but stay editable under an issued customs invoice, because they do not appear on it.

### Nonblocking observation

Concurrent-edit self-conflict (`src/components/invoicing/unsaved.js`, `useRecordForm`): a form keeps its original version while it holds unsaved typing, so after saving part of the form and typing more, the next save can be refused as "changed elsewhere" although the change was the administrator's own save. The typed values stay in the form, so nothing is lost; a reload and re-entry resolve it. Recorded as a UX observation; not fixed.

### Verification (local)

| Check | Result |
|---|---|
| Database suites, PostgreSQL 18, profiles `current` and `pre_inv10` | 428/428 each (previous: 419/419) |
| Database suites, PostgreSQL 17.11, both profiles | 428/428 each |
| Database-free backend suites | 92/92 (previous: 85/85) |
| Frontend tests | 151/151 in each of UTC, America/New_York and Asia/Kolkata (one new test); the corrections file 10/10 |
| Production build (`CI=true`), repository guards (self-test 136/136, classification 51 files, tracked files, syntax, migration check, secret scan) | pass |
| Browser acceptance | 175/175, 12 suites |
| New regression tests | B1 doubled-total scenario, stale, extra, missing and short lines; B2 duplicate, voided-owner, revision, concurrent issue (one 200, one 409); B3 labels and coverage in the PDF text (database and database-free); B4 customs block, internal acknowledgement, audit; B5 arrival damage, lapsing verification, storage damage ignored; B6 add, remove and line-detail refusal, void releases, Ready-to-ship, concurrent issue and add; UK alias; migration rollback cleanup |
| PDF review | sample partial internal record rendered and checked by eye (labels, coverage line, footer on the page); evidence `ARCH-INV-11Evidencecorrections-2026-12-09` |

Frontend count: the earlier 150 plus the new B5 test.

### Not done

D7–D10 and the other step 10 observations are unchanged. No CI run, pull request or hosted test. Focused independent re-review has not taken place.

## 2026-12-09 — PR #43: cancellation guard, review, CI and merge

Owner-approved steps, in order. **No staging promotion, migration, deployment or hosted data change was made; staging and production were not changed.**

* **Focused independent review** (read-only, narrow scope): PASS, no critical blocker. Non-critical notes: a malformed shipment id on the item routes gives 500 instead of 404; arrival-damage detection matches the text of the AVAILABLE status-change note; the draft-void migration takes a brief exclusive lock on `shipment_invoices`.
* **Critical safety finding (owner rule):** cancelling a Draft or Ready-to-ship shipment was not blocked while an issued customs invoice existed, which would have left the invoice describing a cancelled shipment. Corrected in `1ed12f6`: `updateShipmentAdmin` takes the shipment lock first and refuses with HTTP 409 `MANIFEST_LOCKED_BY_CUSTOMS_INVOICE` until the customs invoice is voided; internal records do not stop a cancellation. Test added; database suites 428/428 on PostgreSQL 18, both profiles. This closes the "cancelling is not blocked" open point of the B6 entry above.
* **PR** [#43](https://github.com/NarlaSR/chitrakala-arts/pull/43) (`feature/ARCH-INV-11-defect-corrections`, head `1ed12f6`, 5 commits, 45 files, no unrelated or sensitive files): all five required checks passed on the push and on the PR run, including database tests on PostgreSQL 17.
* **Merge** by the owner on 2026-12-09 17:58Z as merge commit `5573fd1` through the protected-main ruleset. `main` was `3237ed4`. Post-merge CI: see the tracker.
* **Deployment safety:** CI has no deploy step; promotion to staging is a manual workflow only; migrations are manual SQL files that the application never runs at startup. After the merge, `origin/staging` is still `3237ed4` and the repository's deployment history shows no new deployment. Production is still `3796267` (no check of production was made).

### Minimum staging correction deployment (needs its own approvals)

1. Fresh verified staging backup that includes the invoice tables and stored files (the earlier backups predate step 10).
2. Promote `5573fd1` with the manual promotion workflow (CI on `main` must be green first). The new code works before the draft-void migration is applied.
3. Apply `migrate_arch_inv11_draft_void.sql` (idempotent, one transaction) with the owner-run wrapper, then compare the schema with `expected-schema/current.json`. The staging runner has no step for this migration: add one and rehearse it locally first (runner branches are unpushed; `test-manifest.json` needs a manual merge).
4. Targeted retest on the tagged synthetic shipments only: D1 (Hindi, rupee sign, country of origin), D2/B4 (damaged set: customs blocked, internal acknowledged), D3 (void every draft kind), D4–D6, B1–B3 (manifest match, one customs invoice, PDF labels), B6 including cancel refused then allowed after void, allocation withdrawal reason.
5. Closing read-only comparison against the 557-record baseline. Steps 11 and 12 as planned.

**Runner extension for the draft-void migration (local only, 2026-12-09, not pushed).** Branch `feature/ARCH-INV-11-staging-runner-draft-void` (the staging runner line plus `main` at `5573fd1`). New mode `apply-draft-void --backup-results <fresh backup results>` in `run_inv11_staging.js`: the migration file must be the pinned reviewed content (SHA-256 `76886fcb…`); the staging schema must be exactly the schema of release `3237ed4` (`server/scripts/staging/expected-schema/before-draft-void.json`); every table must equal the verified backup; then it applies the migration, applies it again, and proves that only the two provenance constraints changed, that no row of any table changed, that the schema equals `expected-schema/current.json`, and that the second run is a no-op. A failure rolls the single transaction back and repairs nothing. `verify --expect-invoicing` now also accepts `present-before-draft-void` (staging today) next to `present` (the final schema) and `absent`. Unchanged safeguards: staging host, port, database and PostgreSQL major pins, the Railway confirmation, read-only sessions, no credentials in any output. Tests: runner unit tests 15/15 (five new), local rehearsal on a throwaway PostgreSQL 18 cluster 57/57 (fresh backup, refusal on changed data, forced lock-timeout failure with nothing changed, apply, no-op second run, hand-run rollback), repository guards pass. Nothing hosted was contacted.

**Fresh staging backup before the draft-void migration (2026-12-09, owner-run, PASS; staging only read).** Wrapper \`staging_draft_void_release.ps1 -Phase Backup\` on runner commit \`fa0b4b4\`. Pre-check: staging still on \`3237ed4\`, schema exactly the earlier release schema, every change since the 488-record baseline tagged synthetic or invoicing (the 557 records: 488 original + 69 synthetic). Backup \`staging_backup_2026-12-09T18-27-42_pg18.6.dump\`: 12,204,278 bytes, SHA-256 \`8c94c215aa86488319af03559ad0db9da641bdabb1153cd51c4682ae37e0b8b3\`, 206 archive entries, 27 table-data entries for 27 tables, no pg_dump warnings. Restore proof on a throwaway PostgreSQL 18.4 cluster (loopback): 27/27 tables with equal row counts and identical full-row fingerprints, 14 sequences equal, schema identical; staging re-read after the restore equals the backup snapshot. Included and fingerprinted: shipment_invoices 9, shipment_invoice_lines 23, shipment_invoice_numbers 4, shipment_documents 7 (issued PDF and uploaded file contents are stored in the database, so they are in the dump), shipment_invoicing_audit 85, shipment_expenses 9, expense_allocation_lines 31, shipment_costing 3, shipment_line_details 8. Throwaway cluster and password file removed; \`.env.staging.local\` removed. Production untouched; staging not promoted and not migrated. Evidence: ARCH-CICD-01 Reports/Logs (results and log), ARCH-INV-11 Reports \`inv11_verify_2026-12-09T18-27-33.json\`. Next approval: promote \`5573fd1\`.

**Staging code promotion to `5573fd1` (2026-12-09, owner-run, PASS).** "Promote to staging" run #4 started by the owner from `main` with commit `5573fd112db47f55233ddf27776919458a176317` (check job: PROMOTABLE, fast-forward from `3237ed4`); the owner approved the `staging` environment review. Read-only checks afterwards: remote `staging` branch = `5573fd1`; Railway staging `/api/version` reports `5573fd1` (started 2026-12-09T20:53Z) and the staging API answers HTTP 200; Railway production `/api/version` still reports `3796267` (started 2026-12-06). No database migration, no business-data write, no retest. The database still has the earlier constraints (draft-void migration not applied); the verified backup `8c94c215…` is preserved. Vercel staging preview not checked by Claude (no sign-in). Next approval: apply the draft-void migration with `-Phase Apply`.

**Draft-void migration applied to staging (2026-12-09, owner-run `-Phase Apply`, PASS).** Before writing: pre-apply read-only verify PASS (release `5573fd1`, schema exactly the earlier release schema, pinned migration SHA-256 `76886fcb…`); the runner then confirmed the verified backup archive intact and **every table identical to the backup** (so all invoices, numbers, stored PDFs and uploaded files, costing and the 85-entry audit history were as backed up). It applied `migrate_arch_inv11_draft_void.sql` twice; after each application: schema exactly the repository schema, only the two provenance constraints (`ck_si_customs_needs_supplier`, `ck_si_supplier_authorization`) changed, every row of every table unchanged; the second application was a no-op. Read-back verify PASS after the write (schema WITH the correction, every pre-existing row unchanged, business tables identical to the post-draft-void snapshot). Snapshot `inv11_post_draft_void_2026-12-09T21-25-54.json`; logs `inv11_staging_run_2026-12-09T21-25-54.log` and `inv11_staging_verify_2026-12-09T21-26-14.log`. No test records created; production untouched. Next approval: focused synthetic retest.

**Focused staging retest on `5573fd1` with the draft-void migration (2026-12-09, owner signed in; PASS, no release-blocking defect).** Existing fixtures were reused: shipments 27, 28 and 29 and their invoices were only read, except a note typed and removed again on shipment 27 for D6. One isolated new fixture, shipment 30 `STAG-INV11-D` (two lines on existing synthetic artworks), served D1 to D4, B1 to B3 and the cancellation test, and ends Cancelled. Results: D1 unprintable origin blocked, Hindi accepted; D2 incomplete set warned and not called complete; D3 never-issued drafts in all five provenance states void; D4 blank counts "not verified" and customs blocked; D5 withdrawal reason shown in the allocation history (screen); D6 typing on another line survives a save (screen); B1 customs invoice must match the manifest, internal record only warns; B2 second customs invoice blocked, revision allowed; B3 internal and partial labels on the page and footer, none on a customs PDF; B6 add, remove and piece changes refused while a customs invoice is issued, **cancellation refused (409) and the shipment unchanged, then allowed after the issued customs invoice was voided**. Invoice generation, stored PDF hash equal to the recorded hash, revision (previous PDF bytes identical), void (PDF kept) and an attached supplier invoice work. Landed cost on shipments 27 and 28 equals the step 10 hand figures (A: INR 18,034.09 + USD 10.00 = USD 226.62; B: USD 110.00 + INR 5,000.00 = USD 170.06); all five allocation methods are offered. The six stored PDFs of invoices 1 to 9 hash exactly as before; order requests still 12, public artworks still 39; no artwork, price or order write and no e-mail. Synthetic additions: shipment 30, 10 draft or voided invoices, two issued invoices (the internal R-07 and the later-voided customs R-06 with revision 1) and one attached file; all tagged STAG-INV11. Observation only: the invoice-history table scrolls sideways at phone width (D10). Not run: `-Phase Final` (record-level reconciliation against the 557-record baseline), not approved. Evidence: `Evidencestaging-2026-12-09-retest`. Next: the Final phase and the owner sign-off for staging.

**Final reconciliation (`-Phase Final`, owner-run 2026-12-09T21:50Z, read-only): STOP on one strict check, explained; nothing written.** Passed: release `5573fd1`, schema exactly the reviewed schema with the correction, **every pre-existing row unchanged and every new row classified** (all changes since the 488-record baseline are tagged synthetic or invoicing records: shipments +4, shipment_items +10, physical_inventory +16, inventory_movements +43, shipment_invoices +23, audit +141 and so on). The check "business tables identical to the post-draft-void snapshot" stopped: since that snapshot (taken before the retest) four business tables gained exactly the authorized isolated fixture and nothing else: shipments +1 (id 30), shipment_items +2 (40, 41), physical_inventory +3 (62 to 64: one unit for the single-quantity line, two for the other), inventory_movements +6 (227 to 232: three unit creations and three releases on cancellation); 0 changed, 0 removed. This check was written for a run without business-table writes, so it cannot pass after the approved fixture. No original or earlier synthetic record changed. Decision needed from the owner: accept the explained difference for sign-off. Logs: `inv11_staging_verify_2026-12-09T21-50-51.log`.

**Staging acceptance sign-off (2026-12-09): PASS.** The owner accepted the explained difference as an **accepted exception to the snapshot comparison**; the original baseline and the post-draft-void snapshot were **not** replaced or edited. Final read-only verification (admin API, nothing written): the 12 added business rows belong exclusively to synthetic shipment 30: the shipment (1), its two lines 40 and 41 (2), three inventory units 62 to 64 (artwork ART-1 x1, ART-2 x2), and six movements 227 to 232, all with shipment 30. Correction to the wording above: the six movements are three CREATED (227 to 229) and three ARCHIVED (230 to 232), not "releases". Shipment 30 is CANCELLED, all three units are ARCHIVED (none saleable, none pending), consistent with the cancellation workflow. The earlier records (488 original, earlier synthetic fixtures, six stored PDFs, invoice statuses, order requests 12, public artworks 39) are unchanged. Retest: all scenarios PASS; no unresolved critical defect; only low observations (D7 to D10 wording and phone layout, unchanged). Staging acceptance for ARCH-INV-11: **PASS**.

**Minimum remaining production steps (each needs its own approval):** (1) push the local documentation and tooling branches and open the PR(s) for them, with CI; (2) production backup with restore proof on PostgreSQL 17, including a rehearsal of both migrations (`migrate_arch_inv11_invoicing.sql`, then `migrate_arch_inv11_draft_void.sql`) on that restored copy; restrict the Backups folder permissions first; (3) owner-run production procedure (a production counterpart of the staging runner and wrapper, modelled on `apply` and `apply-draft-void` with the production pins) to apply both migrations, with the rollback scripts ready; (4) promote `5573fd1` to production (Railway and Vercel; it is Ready on Vercel but not promoted) and verify `/api/version`; (5) production read-only smoke: invoicing answers, no invoice created unless the owner decides, real shipment SHIP-2026-002 data entry by the owner; (6) retention decision for the STAG-INV11 staging fixtures (none are in production).

## Staging execution sequence (each step needs its own approval)

Supersedes the earlier plan. Done before it: review, PR #42, all CI checks including PostgreSQL 17.11, merge (`main` = `3237ed4`). Stop at the first failure; do not retry or repair.

| # | Step | Pass condition | Evidence |
|---|---|---|---|
| 1 | Read-only baselines of production and staging before promotion | Both report `3796267`, healthy and ready; branch `staging` = `3796267`; public catalogue counts recorded; hosting settings unchanged (production auto deploy off) | `ARCH-INV-11\Reports` |
| 2 | Confirm the previous staging release can be redeployed or rebuilt; create `rollback/arch-inv-11-staging-3796267` when authorized | Railway shows the `3796267` deployment and the plan's retention; branch at exactly `3796267` | Reports |
| 3 | "Promote to staging" from `main`, commit `3237ed48993c67e5c01d4057044802d29bd3d8e3`; owner approves the review | Workflow verification 17/17 | Workflow run, deployment record |
| 4 | Health, routing, pre-migration behaviour (owner signs in) | `/api/version` = `3237ed4`; the staging preview calls only the staging API (any production request: stop); anonymous invoicing request 401, signed-in 503 `INVOICING_NOT_AVAILABLE`; card says invoicing is not set up; shipments work | Evidence |
| 5 | Backup, before any synthetic write | `STAGING BACKUP PASS`, exit 0 | `ARCH-CICD-01\{Backups,Reports,Logs}` |
| 6 | Capture the row baseline; write down the intended fixtures | `VERIFY PASS`: data equals the backup, no record carries the tag | `inv11_baseline_*.json` |
| 7 | Create synthetic fixtures through the normal admin screens | Fixtures as listed below | Evidence |
| 8 | `apply` (first re-checks the baseline) | `APPLY PASS` | Log, `inv11_post_migration_*.json` |
| 9 | Idempotency and schema integrity (part of `apply`) | 258 additive objects; second application a no-op; existing rows identical; 11 new tables empty | Same log |
| 10 | Synthetic admin acceptance, whole-screen reviews | Coverage below | Evidence, findings |
| 11 | `verify` against the step 6 baseline and the step 8 snapshot | Historical rows unchanged; new rows all synthetic; business tables identical since the migration | `inv11_verify_*.json` |
| 12 | Outcomes, exceptions, rollback readiness, retention decisions | Tracker, journal, private summary updated | — |

No administrator activity on staging between steps 5 and 6. If anything writes in between, step 6 refuses: repeat step 5.

### Commands (from `server\`, on the branch that holds the runner)

Endpoint values are in the private operating notes. The owner creates `server\.env.staging.local` (only `DATABASE_URL`) again before each command; `--remove-config` shreds it after one read.

```powershell
$t = '--staging-host','<host>','--staging-port','<port>','--staging-db','<db>','--staging-major','18','--production-host','<host>','--production-port','<port>','--production-major','17','--verified-in-railway-staging','--config-file','.env.staging.local','--remove-config'
```

Step 5:

```powershell
node scripts/staging/run_staging_backup.js @t
```

Step 6:

```powershell
node scripts/staging/run_inv11_staging.js verify @t --expect-commit 3237ed48993c67e5c01d4057044802d29bd3d8e3 --expect-invoicing absent --backup-results "<staging_backup_..._results.json>"
```

Step 8:

```powershell
node scripts/staging/run_inv11_staging.js apply @t --expect-commit 3237ed48993c67e5c01d4057044802d29bd3d8e3 --baseline "<inv11_baseline_....json>"
```

Step 11:

```powershell
node scripts/staging/run_inv11_staging.js verify @t --expect-commit 3237ed48993c67e5c01d4057044802d29bd3d8e3 --expect-invoicing present --baseline "<inv11_baseline_....json>" --unchanged-since "<inv11_post_migration_....json>"
```

Rehearsal (local): `node server/scripts/staging/selftest_inv11_runner.js`.

### Staging data safeguards and synthetic fixtures

Staging data is not classified, so **every record that exists before step 7 is treated as real** and is not changed.

* **Tag:** shipment reference `STAG-INV11-…`; artwork title `STAG-INV11 …`; invoice numbers `STAG-INV11-…`. Synthetic artworks are never shown on the website. Invented values only.
* **May be created or changed:** tagged artworks and their sizes; tagged shipments with lines of tagged artworks only; their inventory units and movements; invoicing records of tagged shipments; the one business-details row (invented values).
* **Never:** order requests, users, pricing, categories, site settings or content, or any pre-existing record (including opening or screenshotting order requests and users).
* **Protection:** the runner's row comparison stops on any other change.
* **Retention:** all synthetic records stay. Issued invoices, numbers and audit rows cannot be removed, and shipments, units and movements are never deleted (business decision of 2026-12-03).

| Fixture | Content | Purpose |
|---|---|---|
| Artworks | single, two-piece, three-piece and four-piece set | Mixed single and multi-piece |
| `STAG-INV11-A`, Closed | 1 × single, 1 × two, 1 × three, 2 × four | Several complete sets; all allocation methods |
| `STAG-INV11-B`, Closed | 4 × single, 2 × two, 1 × three (7 sets, 11 pieces); 1 parcel, 8 declared | Four separate quantities, documentation exception |
| `STAG-INV11-C`, Draft | 1 × two-piece | Open shipment behaviour |

Create all fixtures in step 7. A fixture added later is accepted by the baseline comparison but fails `--unchanged-since`; record it and explain it.

**Owner actions in the browser:** sign-ins; attaching the fixture images, one receipt and one external invoice (files prepared for you); approval for downloading the synthetic PDFs.

### Acceptance coverage

Single and multi-piece artworks; several sets in one shipment; parcels, declared quantity, verified pieces and saleable sets kept apart; all five allocation methods; totals reconciling to the last paisa or cent; expense correction; draft, issue, PDF download, revise, void, number reuse refused, attached external invoice; anonymous access refused; audit history; whole-screen review on desktop and at 390 px.

### Production (separately approved, unchanged)

Apply the migration and its rollback to a PostgreSQL 17 scratch restore of the latest production backup (staging runs 18, so staging cannot prove 17); confirm backup and restore cover the new tables including stored file contents; back up; apply; release backend then frontend; read-only smoke checks. Enter no real invoice until the owner chooses to. The staging runner refuses production by design.

## Rollback plan

* **Code:** older code ignores the new tables, so leave them in place. For production, frontend first.
* **Staging code**, in order of preference (Railway documentation, read 2026-12-08; hosted screens checked at step 2, above):
  1. **Rollback** of the deployment created 2026-12-06 05:10:36 UTC: reuses its image and variables. Images are kept for a period **after a deployment is removed** (72 hours on the Hobby plan), so the window starts at promotion.
  2. After that, **Redeploy** of that deployment, which rebuilds from its source. A rebuild is not guaranteed to be identical.
  3. Connect the staging service to the rollback branch. A branch preserves source code, not an image; this also rebuilds.
  `promote-staging.yml` cannot move `staging` backwards. Section 9.4 of the staging change plan names an older branch and does not apply to this release.
* **Migration:** `rollback_arch_inv11_invoicing.sql` drops all ARCH-INV-11 tables **and everything recorded in them**, then the backend must be restarted (until then invoicing answers 500). Before any real invoice data: only with owner approval and a verified backup. After real invoice data exists: only with a separate explicit owner approval and a verified backup. No tool runs it automatically.
* **Backup restore** is the other data route, with separate approval, never over the hosted database without it. Use the backup taken before the migration (step 8, includes the step 7 fixtures); the step 5 backup does not include them. Either removes everything written after it.
* Shipments, inventory, orders and prices are unaffected by the code and migration rollbacks.

## Known limits

* Release `3237ed4` (staging): PDF prints WinAnsi characters only; issuing is blocked on others, except in Country of origin (step 10, D1).
* Corrected version (local): Latin, Greek, Cyrillic, Devanagari and the rupee sign only; other scripts and emoji block issue.
* Customs use is blocked while any piece is recorded as missing or damaged, because the record cannot say which were shipped (B4; needs the proposed schema change).
* One customs invoice per shipment, even after it was voided (B2). While one is issued, the shipment's items, piece counts and condition records are locked; cancelling the shipment is not blocked (B6).
* Damage recorded in inventory after a unit was made available is information only; damage recorded before that needs an explicit verification (B5).
* An attached external invoice cannot be revised: void it and attach again.
* A draft with unresolved lines cannot be issued.
* Files are stored in the database, which grows the backups.
* One administrator role.
* Wide tables scroll sideways on phones.
* The schema probe remembers that the tables exist: after a database rollback, restart the backend.
* A new frontend against an old backend shows a load error on the card instead of hiding it (release backend first).
* No currency conversion workflow for drafts: to change currency, clear the amounts or start a new draft.


## 2026-12-09 — PR #44 merged (tooling and staging acceptance records)

PR #44 (head `5f4c536`, one commit, 8 files: the staging runner `apply-draft-void` mode, its 15 unit tests in the CI manifest, the rehearsal script, the earlier-release schema file, this tracker and journal) was merged by the owner-approved merge through the protected GitHub workflow as merge commit `fb0e3a9665ff23ee86007c826d7aa57e1c55c126`; all five required checks and the PR checks were green before the merge. Merge safety: the changes are not referenced by any workflow, package script or startup path; the only workflow that ran on `main` is CI (no deployment step); promotion to staging is a manual workflow; migrations are manual SQL. Afterwards, read-only: staging `/api/version` still `5573fd1`, production `3796267`, remote `staging` branch `5573fd1`; no restart of either. Post-merge CI on `fb0e3a9`: repository guards, backend, frontend and PostgreSQL 17 database tests passed; browser acceptance tests were still running when this was written (result in the closing report). No database operation, deployment, migration or inventory change.

**Plan for the next checkpoint (production PostgreSQL 17 backup, isolated restore, rehearsal of both migrations; nothing hosted written):**
1. Restrict permissions on the private ARCH-INV-11 `Backups` folder first (local, no hosted contact).
2. Production backup (read-only on production): reuse the established backup procedure with the production pins (PostgreSQL 17; a new owner-run wrapper modelled on the staging one, using `PGPASSWORD` and individual variables, never `DATABASE_URL` as `-d`), fresh and verified, with SHA-256.
3. Isolated restore on a throwaway local PostgreSQL 17 cluster with row-count and fingerprint proof.
4. On that restored copy only: rehearse `migrate_arch_inv11_invoicing.sql` then `migrate_arch_inv11_draft_void.sql` twice each, the schema comparisons against the expected schemas, and both rollback scripts; confirm production records are identical to the backup.
5. Report, and stop for approval of the production migration plan. Production is not written in this checkpoint; the production runner counterpart for the real migration is a later, separately approved step.

## 2026-12-09 — production backup, isolated restore and migration rehearsal (production only read)

Owner-approved; production database read-only; nothing hosted written. Preflight: post-merge CI on `fb0e3a9` all five checks passed; production `3796267`, staging `5573fd1`; the private `Backups` folders restricted to the owner account.

**Backup.** Owner-run `production_backup_wrapper.ps1` (local, Git-ignored; wraps the existing guarded `gate3b/run_production_backup.js`): production host `crossover.proxy.rlwy.net`, PostgreSQL 17.11, session read-only and the write probe refused, content corroborated as production (About image host, no staging shipment, 4 real order requests, 47 artworks), baseline and dump inside one consistent snapshot. `production_backup_2026-12-09T22-34-21_pg17.11.dump`, 14,712,898 bytes, SHA-256 `5f799483656c53f1f46c5fec95e46f09faf6344f650ea7b0ab2b08ea7af4221e`, 113 archive entries (16 table-data entries for 16 tables), no pg_dump warnings. Kept in the owner-only private `ARCH-INV-11Backups` folder (real customer data; never in Git).

**Runner restore verdict: FAIL on one check, explained.** Only PostgreSQL 18 is installed locally, so the runner restored the PostgreSQL 17 dump into PostgreSQL 18. Row counts, preservation fingerprints, sequences, image storage and the users, categories and settings fingerprints all matched (the only listed difference was the schema). Its schema check flagged 4 CHECK constraints (`ck_ori_inquiry_type`, `ck_ori_quote_basis`, `ck_ori_quoted_currency`, `ck_or_quote_currency`) whose text PostgreSQL 18 prints differently (`= ANY (ARRAY[('X'::character varying)::text, ...])` instead of `= ANY ((ARRAY[...])::text[])`). That check is not version tolerant. The repository comparison that ignores PostgreSQL version formatting finds production and the restored copy identical (0 added, 0 removed, 0 changed). The runner's results file is unchanged and still says FAIL; the local scratch database it kept was dropped after this analysis. A restore on a real PostgreSQL 17 would not show the difference.

**Rehearsal on a throwaway loopback PostgreSQL 18 cluster (21/21 PASS)**, restored again from the dump; no application server was started, so nothing could send e-mail or reach an external service. Invoicing migration: exactly 258 objects added, none removed or changed; schema equals the earlier-release schema; all 16 production tables identical row for row and existing sequences unchanged; the 11 new tables empty; applied twice is a no-op. Draft-void migration: exactly the two constraints change; schema equals `expected-schema/current.json`; all production tables still identical; applied twice is a no-op; it refuses on production data without the invoicing migration (order enforced). Rollbacks on disposable copies: draft-void rollback restores exactly the earlier schema with no row changed and re-apply restores the final schema; it **refuses** (1 voided draft depends on it) and changes nothing when such a record exists; invoicing rollback restores exactly the production schema and records, and re-applying both restores the final schema. Nothing touched inventory, shipments, orders, pricing or history. Evidence: `Reportsproduction_rehearsal_2026-12-09_results.txt`, `production_restore_schema_diff_gate3b_2026-12-09.md`.

**Cleanup.** The throwaway cluster, its password and data were removed; the dev-server scratch database `chitrakala_scratch_prodrestore` was dropped; `server.env.production.local` was removed by the wrapper; two older scratch databases on the local dev server (`chitrakala_scratch_retest`, `chitrakala_scratch_a3dry`) are not from this work and were left.

**Open points before production release:** (1) the rehearsal and restore ran on PostgreSQL 18, not 17 (no 17 binaries installed; installing needs a download approval); PostgreSQL 17 coverage today is CI only (the database tests build the schema from both migrations on 17.11); (2) the production migration procedure itself (owner-run wrapper and production-pinned runner) does not exist yet; (3) the gate3b schema check should tolerate PostgreSQL version formatting (not changed here).

## 2026-12-09 — final production database verification on PostgreSQL 17.11 (PASS 25/25; production not touched)

Owner-approved. Existing verified production backup reused (SHA-256 `5f799483…`; no new backup). Official EnterpriseDB portable `postgresql-17.11-2-windows-x64-binaries.zip` (340,722,468 bytes, SHA-256 `2f868d77832f5cbc62182a0ca57f02df14d33d85ce0d0bbaaeb0de3a7029bd2b`, equals the pinned value; executables not Authenticode-signed). A first run on the 17.11-1 build (not the pinned one) was discarded and redone on 17.11-2.

Throwaway loopback PostgreSQL 17.11 cluster, no application server (no e-mail or external action possible). Restore PASS: 16 tables, row counts equal the baseline taken inside the backup snapshot, 7 sequences equal, every part of the schema snapshot except CHECK-constraint text byte-identical to production (the version-tolerant comparison finds 0 differences; the earlier runner schema flag is only the way a restore re-prints ARRAY-based CHECKs, which also happens on 17.11). Invoicing migration: exactly 258 objects added, none changed; production tables identical row for row; new tables empty; second apply no-op. Draft-void migration: exactly the two constraints change; equals `expected-schema/current.json`; second apply no-op; refuses without the invoicing migration. Rollbacks on copies: draft-void restores the earlier schema and refuses (1 dependent voided draft) without changing anything; invoicing rollback restores production exactly; re-apply restores the final schema. Evidence: `Reportsproduction_rehearsal_pg17.11_2026-12-09_results.txt`.

**Production database rehearsal: COMPLETE.** Cleanup: binaries, cluster, passwords and temporary databases removed. Remaining before release: owner-run production migration procedure and promotion of `5573fd1` (each needs approval).

## 2026-12-09 — production release preparation (local only; nothing run against production)

Owner-approved: local preparation of the production migration and deployment procedure. Not approved: production migration, deployment, database writes, push or merge, rollback, inventory changes.

Prepared (branch `feature/ARCH-INV-11-production-release-tooling`, local, not pushed): `server/scripts/production/run_inv11_production.js` and `inv11ProductionChecks.js` (production-pinned runner: modes `verify` and `apply`, the two reviewed migrations in order, each twice; reuses the staging checks and the shared baseline queries `gate3b/productionBaselineQueries.js`), 8 unit tests (`arch_inv11_production_runner.test.js`, added to the CI manifest), the private Git-ignored owner wrapper `production_release.ps1` (phases Backup, Apply, Verify) and `ARCH-INV-11-production-release-procedure.md` (sequence, rollback options, SHIP-2026-002 checklist).

Change to existing tooling: the production backup runner's restore proof now compares the schema with the repository's version-tolerant comparison (it keeps the strict summary as information and records the result in `schemaVersionTolerant`). This removes the false FAIL seen on 2026-12-09 when the restore ran on a newer PostgreSQL than production; every object is still compared and any other difference fails.

Safeguards of the runner: exact production host, port and database, staging endpoint and any major other than 17 refused, server-enforced read-only session and refused write probe before any write, content identity and production API corroboration (GET only), pinned migration hashes, exact reviewed schema before and after, a fresh backup (PASS, PostgreSQL 17, tolerant schema difference 0, archive intact, at most 120 minutes old) that production must equal row for row, existing rows unchanged after each step (customer inquiries arriving during the run are reported, never changes), second application a no-op, no repair on failure, configuration shredded after one read.

Rehearsal (throwaway loopback PostgreSQL 18 cluster, restored copy of the verified production backup, `--self-test-loopback`): gate PASS; a changed row blocked both gate and apply; apply PASS (258 objects added, both migrations twice, every existing row unchanged, 11 new tables empty); read-back PASS. Cluster, restored data, credentials and the synthetic backup copy removed. Unit tests 8/8; repository guards (classification, syntax, tracked files, secret scan) pass.

**Genuine blockers before the release:** (1) the tooling and procedure are local: they need a pull request, CI and merge, which moves `main` and defines the release commit (wrapper `-Release` parameter for the post-release check); (2) owner approvals for each production step; (3) the SHIP-2026-002 supplier and cost inputs (not a release blocker). Next approval: push the tooling branch and open one pull request (CI must pass; no merge, no production contact).
