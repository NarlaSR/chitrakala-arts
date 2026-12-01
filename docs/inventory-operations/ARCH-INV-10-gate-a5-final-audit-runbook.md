# Gate A5 — final production audit, three-way schema comparison and visual reconciliation: runbook (2026-12-01)

**Status: tooling complete and rehearsed on LOCAL databases only. No production or staging system was contacted in this step. Nothing was written anywhere.** Companion: [A5 assessment](ARCH-INV-10-gate-a5-production-assessment.md) (deployment findings, availability logic) · [Gate 3B plan](ARCH-INV-10-gate3b-execution-plan.md) · [A3 results](ARCH-INV-10-gate3b-a3-results.md).

> **Output location (updated 2026-12-01):** every tool below writes to `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\<Working|Worksheets|Reports|Logs|Backups>` (override: `CHITRAKALA_ARTIFACT_ROOT`, or the tool's own `--out-dir`). See [artifact locations](ARCH-INV-10-artifact-locations.md). Where the commands below say `<prod json>` and similar, use the files in `Working`.

## 1. What was built (all read-only)

| Tool | Purpose | Rehearsal result |
|---|---|---|
| `server\scripts\gate3b\run_production_audit.js` | Guarded production audit. Now also writes the **schema snapshot** (JSON, catalog metadata only) and, with `--schema-dump`, a **schema-only** `pg_dump` (DDL, no data) | Ran end to end on a local database; the server refused the write probe; refuses without `--verified-in-railway` |
| `schema_snapshot_readonly.sql` | One JSON document: tables/columns (type, nullability, defaults, identity), primary/foreign/unique/check constraints, indexes (incl. partial), sequences and owners, triggers, functions, views, extensions, enums, schemas, migration-history tables | Used for all three environments |
| `run_schema_snapshot.js` | Same snapshot for **LOCAL** or **STAGING** with the same guard (host/database allow-list, production host denied, server-enforced read-only, write probe refused) | Local verified |
| `schema_diff.js` | **Three-way diff** production / staging / local: identical objects, **expected** differences (parsed from the reviewed migration file), **unexpected drift**, differences only in local, and a verdict | Rehearsal: 312 objects, 292 identical, the 14 migration objects (10 columns + 4 checks) classified expected, 0 drift |
| `simulate_migration.js` | Loads the **real production schema-only dump** into a local scratch database, applies the planned migration(s) in order, snapshots, and compares with the validated **staging** snapshot | Rehearsal: identical in all 312 objects, 0 differences |
| `tools\worksheet\build_worksheet.js` (+ `exceljs`, separate from the application) | The **visual Excel worksheet** with the actual stored artwork thumbnails (never generated substitutes; an artwork with no stored image is flagged "NO IMAGE" or "URL only - not embedded") | Rehearsal: 112 artwork × size rows, 84 thumbnails embedded, dropdowns and the suggestion formula work, 3 sheets |
| `availability_impact_report.sql`, `reconciliation_template.sql`, `production_audit_readonly.sql` | Artwork-by-artwork availability impact (CSV), reconciliation template (CSV), the audit text | From the previous step |

Local development data is **not** production data; the rehearsal numbers say nothing about production.

## 2. Worksheet contents

Sheet **Reconciliation** (one row per existing artwork and size, newest catalogue entries first, the first shipment's artworks should be at the top): actual **photo**, artwork title, category, **Artwork ID**, **SKU**, size, **Size ID**, catalog status, public, date entered, **existing physical units** (active, and by status), then the fields for you: **Received in first shipment? (Yes/No)**, **saleable quantity received**, **physical pieces per set**, **condition** (Good / Needs inspection / Damaged / Unknown), **notes**, and a read-only **suggestion** for missing units (quantity minus existing units). A three-piece set sold together is **one** saleable unit: quantity 1, pieces per set 3. Sheet **Availability review**: public In Stock artworks/sizes with no Available unit (they would show "Currently Unavailable" after release) with a decision column that **records** your preference only. Sheet **Instructions**.

Nothing in the worksheet creates artworks, shipments or units; it contains no customer data.

## 3. What you do (no secret goes into chat)

1. **Verify production in Railway** (the PRODUCTION environment, not staging): note the project, environment, Postgres service, host, port and database name. Staging is `shinkansen…`; production must be different.
2. `powershell -ExecutionPolicy Bypass -File server\scripts\gate3b\setup_production_env.ps1` (hidden password; Git-ignored file `server\.env.production.local`). Use a read-only database role if one exists.
3. `powershell -ExecutionPolicy Bypass -File server\scripts\gate3b\setup_staging_env.ps1` again (the staging file was deleted), needed only for the schema comparison.
4. Reply "configured" with the production host, port and database (no passwords).

## 4. What I then run (all read-only)

```powershell
cd C:\Development\Projects\chitrakala-arts\server
# production: audit, availability impact, reconciliation template, schema snapshot and schema-only dump
node scripts\gate3b\run_production_audit.js --production-host <host> --production-db <db> --staging-host shinkansen.proxy.rlwy.net --verified-in-railway --config-file .env.production.local --schema-dump
# staging and local snapshots
node scripts\gate3b\run_schema_snapshot.js --target staging --expect-host shinkansen.proxy.rlwy.net --expect-db railway --deny-host <production host> --config-file .env.staging.local
node scripts\gate3b\run_schema_snapshot.js --target local
# three-way diff, migration simulation on the REAL production schema
node scripts\gate3b\schema_diff.js --production <prod json> --staging <staging json> --local <local json> --out schema_diff.md
node scripts\gate3b\simulate_migration.js --schema-dump <prod schema only sql> --staging-snapshot <staging json>
# the visual worksheet
cd ..\tools\worksheet; node build_worksheet.js --production-host <host> --production-db <db> --staging-host shinkansen.proxy.rlwy.net --verified-in-railway --config-file ..\..\server\.env.production.local
```

Then I delete the credential files and report.

## 5. Migration-readiness rule

The production migration is **not authorised** until: (a) the three-way diff shows **no unexpected drift** (section B of its report empty), (b) every object the migration declares is absent in production and present in staging, (c) the **simulation produces a schema identical to staging's**, and (d) the audit finds no conflicting or duplicate inventory records, or each is explained. If production already has some objects (for example the reservation constraint is absent), the diff names the extra migration needed and its order; nothing is applied without approval.

## 6. Cutover sequence (not executed)

| # | Step | Kind | Rollback checkpoint |
|---|---|---|---|
| 1 | Production baseline and schema audit (this runbook): fingerprint, audit, schema diff, simulation | read-only | none needed |
| 2 | Worksheet completed by you; I turn it into the reconciliation report (`first_shipment_report.js`: KEEP / ADD_UNITS / REVIEW); you approve the list line by line | local | none |
| 3 | **Verified production backup with restore proof** (dump, `pg_restore --list`, restore into a local scratch database, fingerprint match) | read-only on production | **CP0 = this dump** |
| 4 | Disable auto-deploy on Railway and Vercel; confirm environment variables; **enable maintenance mode** (customers see the maintenance page; admin is never gated) | dashboard / setting | CP1: switch maintenance off |
| 5 | Apply the **approved additive migration**; fingerprint must be identical | write | CP2: dump (the rollback script is unsafe once quotes exist) |
| 6 | **Deploy the corrected backend, then the frontend** from the verified build | deployment | CP3: redeploy previous builds |
| 7 | **Create shipment and units with the corrected application**, only the approved ADD_UNITS lines, against existing artwork and size ids; real shipped/delivered dates; no artwork edits | writes per approved line | CP4: units archived with a reason, never deleted |
| 8 | Inspect each piece; mark eligible units AVAILABLE; re-run the report until every line is KEEP | writes | as above |
| 9 | **Protect older stock-less listings**: from the Availability review, decisions made one artwork at a time and separately approved (record stock / keep hidden / Made to Order). **No status is changed automatically**; re-run `public_unavailability_check.sql` until the list is empty or accepted | writes per approval | edit back |
| 10 | Smoke tests (prices identical to the baseline, three existing artwork pages, a request in INR / USD / third country, About and Contact, one real inquiry e-mail), fingerprint, **maintenance off**, re-enable auto-deploy | mixed | CP5: maintenance on |

**Guarantees:** no step deletes or recreates artworks, changes SKUs, images, descriptions or prices, hides or archives older artworks, converts In Stock to Made to Order, recalculates legacy USD prices (every size stays legacy; the bulk action skips them) or rewrites historical orders. The old production shipment form (free-text Size ID, size optional on sized artworks) is **not** used.

## 7. Outstanding blockers and next approval

* Production identity and credentials (owner, section 3). Until then the audit, the three-way diff against the real production schema, the migration simulation and the real worksheet cannot be produced.
* Owner: the completed worksheet; hosted-deployment dashboard answers (A5 assessment, section D).
* **Next approval:** authorise the read-only production audit and schema comparison by completing section 3.
