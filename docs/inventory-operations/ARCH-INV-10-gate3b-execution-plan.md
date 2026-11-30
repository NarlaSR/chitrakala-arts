# ARCH-INV-10 — Gate 3B execution plan (staging validation → controlled production release)

**Status: PLAN ONLY. Nothing here has been executed.** No staging or production database was contacted, no migration was applied, nothing was pushed, merged or deployed. Every step needs your explicit approval at the gate shown. Written 2026-11-30 against branch `feature/ARCH-INV-10-inventory-ops-hardening`.

**Read with:** [final Gate 3A report](ARCH-INV-10-gate3a-final-report.md) · [operational acceptance report](ARCH-INV-10-operational-acceptance-report.md) · [first-shipment reconciliation plan](ARCH-INV-10-first-shipment-reconciliation-plan.md) and its [2026-11-30 addendum](ARCH-INV-10-first-shipment-reconciliation-addendum.md) · [staging schema verification procedure](ARCH-INV-10-staging-schema-verification-procedure.md) · [release-readiness checklist](ARCH-INV-10-release-readiness-and-deployment-checklist.md) · [ISYNC-12 release plan](../inventory-sync/ISYNC-12-production-release-plan.md) (the established precedent).

## 0. Ground rules

* **Protect what exists.** The production catalogue (artwork ids, SKUs, sizes, photographs, descriptions, publication, **published INR and USD prices**), About and Contact content, customer order requests and all inventory/audit history must come out of every step byte-for-byte unchanged. Step 3 produces a *preservation fingerprint* so that is proven, not assumed. **No repricing, no re-import, no bulk status change** is part of this release.
* **Legend.** **[R]** read-only: cannot change data (the session is forced read-only). **[W-local]** writes only to your own machine. **[W-staging]** / **[W-prod]** change that database or service and need the approval named.
* **Credentials** live only in `PG*` environment variables of the PowerShell window you are using, entered without echo, never in a command line, a URL, a file, chat or a commit. Close the window when the step ends. Never pass a connection URL to `pg_dump -d`.
* **Where.** "Repo window" = PowerShell in `C:\Development\Projects\chitrakala-arts`. Use a **separate** window for staging and another for production so a variable can never leak from one to the other, and **look at the first query's output (database name) before doing anything else.**
* **PostgreSQL tools:** `$pg = 'C:\Program Files\PostgreSQL\18\bin'` (not on PATH). `pg_dump` must be the same or a newer major version than the server; if Railway runs a newer one, install matching client tools first.

### Approval gates

| Gate | You approve | Evidence you see first |
|---|---|---|
| **A0** | Starting Gate 3B at all | Operational acceptance report: Gate 3A **PASS** on the technical items; blockers listed |
| **A1** | Read-only staging preflight (steps 2–3) | The exact commands (this document) |
| **A2** | Staging backup, then the **staging** migration (steps 4–5) | Preflight output; backup restored into a scratch database |
| **A3** | Staging application start/deploy and synthetic-data lifecycle test (steps 6–7) | Migration verification, fingerprint comparison |
| **A4** | Real e-mail test (step 8) | The recipient address you approve |
| **A5** | Read-only **production** audit and the first-shipment report (step 9) | Staging results |
| **A6** | Production backup + migration + deployment (steps 10–12) | Staging PASS, reconciliation report reviewed, rollback criteria accepted |
| **A7** | Each first-shipment correction (step 13), one by one | The report line it comes from |

A passing step never authorises the next one.

## 1. Verify the branch and every local commit  **[R]**

Repo window:

```powershell
git status --short                                   # expect: only the untracked files you already know about
git branch --show-current                            # feature/ARCH-INV-10-inventory-ops-hardening
git log --oneline main..HEAD                         # every local commit that would be released (28 before the 2026-11-30 operational-acceptance commits)
git diff --stat main..HEAD | Select-Object -Last 3   # size of the change
git diff --name-only main..HEAD -- server/dbMigration # which migration files are new on this branch
```

Expected new migration on this branch: **`server/dbMigration/migrate_arch_inv10_customer_pricing.sql`** (with `rollback_arch_inv10_customer_pricing.sql`). It adds, only if absent: `artwork_sizes.price_usd`, the quote columns on `order_requests` / `order_request_items`, and `order_request_items.inquiry_type`. It contains no `DROP`, `DELETE` or `UPDATE` (a test enforces this) and rewrites no existing row. **Existing sizes keep a NULL `price_usd` — that is what keeps their published USD price unchanged.**

Local re-verification before anything leaves your machine (**[W-local]**, scratch databases only; see acceptance guide section 14):

```powershell
cd server
node --test --test-concurrency=1 (Get-ChildItem tests -Filter *.test.js | ForEach-Object { "tests/$($_.Name)" })   # DATABASE_URL must point at a chitrakala_scratch_* database
cd ..; $env:CI='true'; npx react-scripts test --watchAll=false; npm run build
node e2e\run-all.js
```

## 2. Read-only preflight on STAGING  **[R]** — gate A1

Staging window. Get host, port, user and database from the Railway dashboard.

```powershell
$pg = 'C:\Program Files\PostgreSQL\18\bin'
$env:PGHOST='<staging host>'; $env:PGPORT='<staging port>'; $env:PGUSER='<user>'; $env:PGDATABASE='<database>'; $env:PGSSLMODE='require'
$sec = Read-Host 'Staging database password' -AsSecureString
$env:PGPASSWORD = [System.Net.NetworkCredential]::new('', $sec).Password
$env:PGOPTIONS  = '-c default_transaction_read_only=on -c statement_timeout=30000'      # the server itself refuses writes
& "$pg\psql.exe" -X -c "select current_database(), inet_server_addr(), current_setting('transaction_read_only');"
```

**Stop unless** the database is the **staging** one and `transaction_read_only` is `on`. Prove writes are refused: `& "$pg\psql.exe" -X -c "create temp table _probe(x int);"` must fail with *read-only transaction*.

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\gate3b" | Out-Null     # outside the repository
& "$pg\psql.exe" -X -f server\scripts\gate3b\preflight_readonly.sql | Tee-Object "$env:USERPROFILE\gate3b\staging_preflight_before.txt"
& "$pg\psql.exe" -X -f server\scripts\gate3b\preservation_fingerprint.sql | Tee-Object "$env:USERPROFILE\gate3b\staging_fingerprint_before.txt"
```

Check in the preflight: the migration indicators (section 2 of the output), **`uq_ori_physical_inventory_id` is present (its absence is a hard stop)**, the row counts, the legacy-size count (these keep their published price), shipments and their dates, About/Contact present, and that section 11 (duplicate titles) is empty or understood. Also run the catalogue checks of the [staging schema verification procedure](ARCH-INV-10-staging-schema-verification-procedure.md) if staging has not been verified since the last schema change.

Both SQL files were tested on a scratch database: they write nothing, and the fingerprint is **identical before and after the migration and after its rollback** (that run is part of the acceptance evidence).

## 3. Preservation fingerprint — how it is used

`preservation_fingerprint.sql` returns one MD5 per area (artworks incl. image bytes and prices, sizes, shipments, units, movements, orders and lines, About, art forms, Contact, pricing settings), using only columns that exist before the migration. **Save the "before" output; after every write step run it again and compare:**

```powershell
& "$pg\psql.exe" -X -f server\scripts\gate3b\preservation_fingerprint.sql | Out-File "$env:USERPROFILE\gate3b\staging_fingerprint_after_migration.txt"
Compare-Object (Get-Content "$env:USERPROFILE\gate3b\staging_fingerprint_before.txt") (Get-Content "$env:USERPROFILE\gate3b\staging_fingerprint_after_migration.txt")   # no output = identical
```

Any difference after the **migration or deployment** is a stop condition. After the **reconciliation** (step 13) only the rows you approved may differ.

## 4. Staging backup and restore proof  **[R on staging, W-local]** — gate A2

Staging window (variables from step 2, **without** `PGOPTIONS`; `pg_dump` only reads):

```powershell
Remove-Item Env:PGOPTIONS -ErrorAction SilentlyContinue
$stamp = Get-Date -Format 'yyyyMMdd_HHmm'
& "$pg\pg_dump.exe" -Fc -f "$env:USERPROFILE\gate3b\staging_pre_gate3b_$stamp.dump"      # no -d, no URL: the PG* variables name the database
Get-Item "$env:USERPROFILE\gate3b\staging_pre_gate3b_$stamp.dump" | Select-Object Name, Length
& "$pg\pg_restore.exe" --list "$env:USERPROFILE\gate3b\staging_pre_gate3b_$stamp.dump" | Select-Object -First 5
```

**Prove it restores** into a local scratch database (new window, loopback variables only):

```powershell
$env:PGHOST='localhost'; $env:PGPORT='5433'; $env:PGUSER='postgres'; $env:PGDATABASE='postgres'; $env:PGSSLMODE='disable'; $env:PGPASSWORD='<local postgres password>'
& "$pg\psql.exe" -X -c "CREATE DATABASE chitrakala_scratch_restore"
& "$pg\pg_restore.exe" -d chitrakala_scratch_restore --no-owner "$env:USERPROFILE\gate3b\staging_pre_gate3b_$stamp.dump"
$env:PGDATABASE='chitrakala_scratch_restore'; & "$pg\psql.exe" -X -f server\scripts\gate3b\preservation_fingerprint.sql   # must equal staging_fingerprint_before.txt
& "$pg\psql.exe" -X -d postgres -c "DROP DATABASE chitrakala_scratch_restore"
```

Keep the dump until step 14 is signed off.

## 5. Staging migration  **[W-staging]** — gate A2

Staging window, `PGOPTIONS` removed, `ON_ERROR_STOP` on, from the repo root:

```powershell
& "$pg\psql.exe" -X -v ON_ERROR_STOP=1 -f server\dbMigration\migrate_arch_inv10_customer_pricing.sql     # additive, wrapped in one transaction
& "$pg\psql.exe" -X -f server\scripts\gate3b\preflight_readonly.sql | Out-File "$env:USERPROFILE\gate3b\staging_preflight_after_migration.txt"   # the four indicators now say true
& "$pg\psql.exe" -X -f server\scripts\gate3b\preservation_fingerprint.sql | Out-File "$env:USERPROFILE\gate3b\staging_fingerprint_after_migration.txt"
Compare-Object (Get-Content "$env:USERPROFILE\gate3b\staging_fingerprint_before.txt") (Get-Content "$env:USERPROFILE\gate3b\staging_fingerprint_after_migration.txt")   # no output = nothing preserved was touched
```

Running it twice is harmless (idempotent). **Rollback of the migration** (`rollback_arch_inv10_customer_pricing.sql`) drops only the new columns; use it only if no customer request has been stored with the new quote columns yet, otherwise you would delete those quotes: the safer fix is to restore the step-4 dump. The application works with or without the migration, so a rollback is never urgent.

## 6. Staging application  **[W-staging]** — gate A3

Starting the backend is **not read-only** (it runs DDL checks, default rows and possibly default-admin creation; release checklist 2.6). Use the established pattern from the earlier staging gates: point a **local** backend at the staging database (`server\.env` `DATABASE_URL` → staging; **restore it afterwards**), run the frontend locally with `REACT_APP_API_URL=http://localhost:5000`, or deploy the branch to your staging environment if one exists. Do **not** set `CONTACT_FORM_DRY_RUN` for step 8; do set it for everything else. Before starting: `NODE_ENV` is not `production` unless you intend the real rate limits.

## 7. Staging lifecycle validation  **[W-staging, synthetic records only]** — gate A3

The browser suite deliberately refuses to run against anything but a disposable scratch environment, so on staging the same path is walked by hand with **clearly named test records** (prefix `GATE3B-TEST`, removed or archived afterwards, never real artworks):

| # | Action (admin unless stated) | Expected |
|---|---|---|
| 1 | Create a test artwork with sizes Small and Large (hidden) | Saved; SKU blank until public |
| 2 | **Shipments → Create**: `GATE3B-TEST-001`; add the artwork Small ×2, Large ×1 | 3 units PENDING_SHIPMENT; manifest quantity = units; a sized artwork without a size is refused |
| 3 | READY_TO_SHIP → SHIPPED without a carrier | Refused; with a carrier and real shipped date: units IN_TRANSIT |
| 4 | IN_TRANSIT → CUSTOMS → DELIVERED (delivered date) | Units RECEIVED; dates shown |
| 5 | Inspect each unit; make Small ×2 AVAILABLE; Large stays INSPECTED | Statuses follow; movement per action |
| 6 | Publish the artwork | No override needed; SKU generated; public page: Small In Stock, Large Unavailable |
| 7 | Public site: request Small (USD or INR as you like) | Confirmation page; stored quote equals the page; no reservation |
| 8 | Confirm, **Reserve** (only the two Small units are offered), **Fulfil** | Order FULFILLED; unit SOLD; movements RESERVED, SOLD |
| 9 | Public site: request a **made-to-order** artwork | Order stored as made to order; no unit created or reserved |
| 10 | Physical Inventory and Movements screens | Counts add up; no duplicate units; trail complete |
| 11 | Open an **existing older order** and an existing public artwork page | They open; prices unchanged (compare with the "before" fingerprint) |
| 12 | Re-run the fingerprint | Only the test records differ; compare the untouched areas |

Clean up the test records (archive units with a reason; delete only what the application allows).

## 8. About, Contact and real e-mail  **[W-staging, sends real mail]** — gate A4

* **About:** open `/about` as a customer would; compare the text and photograph with the owner-approved original (the dev copy is 4 paragraphs, 3 art forms, process, commitment, photograph). Check the story image address is not a production URL if you are on staging.
* **Contact:** details are the **approved** ones (a placeholder phone or address is a blocker); the footer shows the approved social links; empty optional fields leave no empty headings.
* **Real e-mail:** set `RESEND_API_KEY` and `INQUIRY_EMAIL` (your approved recipient) in the staging backend environment, leave `CONTACT_FORM_DRY_RUN` unset, send **one** contact message and **one** order request from the staging site, and confirm both arrive (check spam). Record the result. Production must never receive these test messages.

## 9. Read-only production audit and first-shipment report  **[R]** — gate A5

Production window (same pattern as step 2, **production** values, `PGOPTIONS` read-only):

```powershell
& "$pg\psql.exe" -X -c "select current_database(), inet_server_addr(), current_setting('transaction_read_only');"     # must be PRODUCTION and on
& "$pg\psql.exe" -X -f server\scripts\gate3b\preflight_readonly.sql           | Tee-Object "$env:USERPROFILE\gate3b\prod_preflight_before.txt"
& "$pg\psql.exe" -X -f server\scripts\gate3b\preservation_fingerprint.sql     | Tee-Object "$env:USERPROFILE\gate3b\prod_fingerprint_before.txt"
```

Then follow the [reconciliation addendum](ARCH-INV-10-first-shipment-reconciliation-addendum.md): prepare the received list from `server\scripts\reconciliation\first_shipment_input_template.csv`, run the report (also read-only, refuses the wrong database) and review it line by line:

```powershell
cd server
node scripts\reconciliation\first_shipment_report.js --input "$env:USERPROFILE\gate3b\received.csv" --confirm-target <production database name> --shipment SHIP-2026-001 --out-dir "$env:USERPROFILE\gate3b\report"
```

**Nothing in the report is executed.** It is the input to step 13.

## 10. Production backup  **[R on production, W-local]** — gate A6

Exactly as step 4 with production values: dump, `pg_restore --list`, restore into a local scratch database, compare the fingerprint with `prod_fingerprint_before.txt`. **Do not continue until the restore matches.** Record the file name and size. Keep it until step 14.

## 11. Production migration  **[W-prod]** — gate A6

1. **Disable auto-deploy** on Railway (backend) and Vercel (frontend): `main` otherwise deploys on merge (ISYNC-12).
2. Production window, `PGOPTIONS` removed: apply `migrate_arch_inv10_customer_pricing.sql` exactly as in step 5, then run the preflight and fingerprint and **compare with `prod_fingerprint_before.txt` (no difference allowed)**.
3. The migration is additive; the current production code ignores the new columns, so it can be applied **before** the new code is deployed.

## 12. Production deployment and smoke tests  **[W-prod]** — gate A6

Order: **migration (done) → backend → frontend.** The new backend feature-detects the migration, so a brief window between backend and frontend is safe.

1. Merge the branch to `main` by your normal process (only on your instruction), or trigger the manual deployments; re-enable auto-deploy only after the smoke test passes.
2. Wait for the Railway and Vercel deployments to finish.
3. **Smoke tests (mostly read-only):**

| Check | Expected |
|---|---|
| `/api/health`, public home, each category, three existing artwork pages | Load; **published prices identical to before** (spot-check against the fingerprint run and the live site) |
| An existing sized artwork in INR, US and another country | INR / USD / USD+15%, one price everywhere |
| About and Contact | The approved text and details; photograph shown; no placeholder |
| Admin login, Dashboard, Shipments, Physical Inventory, Movements, Order Requests, Review Queue | Open without error; counts equal `prod_preflight_before.txt` |
| Admin artwork edit → **Update without changes** (one non-critical artwork) | No price, size or field changes (re-run the fingerprint afterwards) |
| Existing customer order requests | Open; historic lines show "Not recorded (older request)" where applicable |
| Fingerprint after deployment | **Identical** to `prod_fingerprint_before.txt` |
| One real inquiry from your own e-mail address | Order stored with the quote; notification e-mail received |

## 13. First-shipment corrections  **[W-prod, one approval each]** — gate A7

Only the lines the owner signs in the report, through the normal screens (never by editing the database): add missing units through the shipment workflow, record real shipped/delivered dates, inspect and make AVAILABLE only what was physically inspected, then publish. Re-run the fingerprint after each batch: only the approved rows may differ. See the addendum for the safe sequence and what the application cannot backdate.

## 14. Rollback criteria

**Stop and decide (do not retry blindly) if:** the fingerprint differs after migration or deployment; a published price differs; a smoke-test page fails or logs errors; counts differ from the baseline; the backup does not restore; an unexpected duplicate unit appears.

| Situation | Action |
|---|---|
| Code problem after deployment, no data written yet | Redeploy the previous backend and frontend builds (no schema dependency) |
| Migration applied, new code rolled back | Leave the migration in place (additive; the old code ignores it) |
| Data wrongly changed | Restore from the step-10 dump (also discards everything since) or targeted edit-back by the owner; decide **before** each data step |
| Quotes stored with the new columns and the migration must go | Do **not** run the rollback script (it would delete those quotes); restore from the dump instead |
| Irreversible points | Ready to Ship; removing a draft item; an Apply that replaced images |

Keep the dumps until the owner signs off the final business validation, then delete them and the saved outputs.

## 15. What is explicitly not in this release

Shipping-cost allocation, landed cost and margin reporting (P1, see `docs/CHITRAKALA_SHIPMENT_COST_AND_PRODUCTION_MIGRATION_STRATEGY.md`), repricing of any artwork, the legacy size-price reconciliation, any extra migration, and country detection.
