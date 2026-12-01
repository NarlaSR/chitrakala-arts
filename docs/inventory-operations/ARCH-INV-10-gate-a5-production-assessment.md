# Gate A5 — read-only production assessment: preparation, findings and cutover strategy (2026-12-01)

## A. Gate A5 status: **BLOCKED on production identity and credentials** (preparation complete)

No production system was contacted. The read-only production audit needs two things only the owner can provide: the production identity verified in the Railway dashboard, and the isolated local credentials file. Everything else is ready and was rehearsed on a **local** database. Nothing was pushed, merged, deployed or written anywhere.

### What is ready

| Item | Detail |
|---|---|
| **Guarded production runner** `server\scripts\gate3b\run_production_audit.js` | A separate tool (the staging runner is untouched). It refuses unless: `--verified-in-railway` is given; the Git-ignored config names exactly the stated production host and database; the host is not the staging host and not local; the **server** reports the session read-only and **refuses a write probe**; and every SQL file is wrapped in `BEGIN READ ONLY … ROLLBACK` and contains no write/DDL keyword (static scan). It runs only six fixed SELECT-only files, never starts the application, never reads or writes `server/.env`, and prints no credential, URL or customer data |
| **Credential helper** `setup_production_env.ps1` | You type the Railway PRODUCTION values (hidden password); it writes `server\.env.production.local` (Git-ignored, restricted to your Windows user) and prints only host, port and database |
| **Audit SQL** (`production_audit_readonly.sql`) | Catalogue by category/status/visibility, SKU and duplicate-SKU counts, images and descriptions, prices and legacy sizes, migration state, shipments and manifest lines, units by status, movements, request and reservation **counts only**, duplicate and conflict checks, About/Contact presence flags. Written for the **pre-migration** schema (never names a column the migration adds) |
| **Artwork-by-artwork availability impact** (`availability_impact_report.sql` → CSV) | One row per artwork and size: id, SKU, title, category, status, public, size id and label, INR/USD prices, legacy-or-persisted size USD, active and Available units, units by status, size-less units, open request lines, and the verdict **OK_AVAILABLE / WOULD_BE_UNAVAILABLE / UNAFFECTED_MADE_TO_ORDER / NOT_PUBLIC / OTHER_STATUS** |
| **Reconciliation template** (`reconciliation_template.sql` → CSV) | See section C |
| **Rehearsal** | The runner and all six files ran end to end against the local development database (read-only; 67 artworks; pre-migration schema): the refusal without attestation works, the server refused the write probe, outputs were produced, and the template parses with the first-shipment report tool. **Local development data is not production data**: its numbers (112 artwork-size rows, 84 would-be-unavailable) say nothing about production |

### What you need to do (no secret goes into chat)

1. **Verify production in Railway** and tell me only: project name, environment (`production`), Postgres service name, host, port, database name. Check it is **not** the staging environment (`shinkansen…`) and ideally a different project/environment.
2. In the repo window run `powershell -ExecutionPolicy Bypass -File server\scripts\gate3b\setup_production_env.ps1`. Prefer a **read-only database role** if one exists (the runner enforces read-only at the session either way).
3. Reply "production configured" with the host, port and database. I then run:
   `node scripts\gate3b\run_production_audit.js --production-host <host> --production-db <db> --staging-host shinkansen.proxy.rlwy.net --verified-in-railway --config-file .env.production.local`
4. I report the real production numbers, then delete the credentials file.

## B. Production record and availability assessment

**Not yet possible** (no production access). The runner produces it. What the report will answer, from the first run: how many artworks, which statuses and categories, how many are public, SKU coverage, images and descriptions, size and price state (legacy sizes), what the first shipment already has in `shipments` / `physical_inventory`, request and reservation counts, and, per artwork and size, **exactly which public artworks would become "Currently Unavailable"**. **Staging's "38 of 38" must not be assumed for production**: production may already hold units from the first-shipment entry.

## C. First-shipment reconciliation template

`reconciliation_template.sql` (run by the same runner) writes one row **per existing artwork and size**, using the existing ids:

| Column | Filled by |
|---|---|
| `artwork_id`, `sku`, `title`, `size_label`, `size_id`, `category`, `catalog_status`, `public` | the database (existing records; nothing invented) |
| `saleable_qty` | **owner**: saleable artworks/sets received. A three-piece set sold as one is **1** |
| `pieces_per_set` | **owner**: physical pieces in one set (information for the future cost allocation; not stored) |
| `shipment_ref` | **owner**: the shipment it actually arrived in |
| `known_status` | **owner**: RECEIVED / INSPECTED / AVAILABLE as physically true (optional) |
| `existing_units_active`, `existing_units_by_status`, `existing_shipment_refs` | the database |
| `proposed_missing_units`, `reconciliation_status` (`TO_FILL`) | completed from the report tool's output (`first_shipment_report.js`: KEEP / ADD_UNITS / REVIEW) |

Procedure: owner deletes the rows that did not arrive and fills the four owner columns; the read-only report tool compares and proposes; nothing is created. **Unresolved mapping questions** (need your answer, not guesses): (1) which production artworks the first shipment contains (ids or titles); (2) for each sized artwork, which sizes arrived and in what quantity; (3) which artworks are multi-piece sets sold as one; (4) the real shipment reference(s) and the real shipped and delivered dates, if known; (5) which pieces were physically inspected and what the result was; (6) whether any older In Stock listing is physically held (one-of-a-kind) or reproducible (candidate for Made to Order).

## D. Deployment configuration findings (from the repository only)

| Known | Detail |
|---|---|
| CI/CD | **No GitHub Actions workflows** (`.github` holds only an agent description), no `vercel.json`, no Procfile. Deployment is therefore Git-integration based, configured in the Railway and Vercel dashboards |
| Backend | `server/railway.json`: Nixpacks, `node server.js`, restart on failure. Backend start-up is **not** read-only unless `SKIP_DB_INIT=true` |
| Frontend | Create React App. The API address comes from `REACT_APP_API_URL`; the tracked root `.env` sets it to `localhost:5000`, so the real value **must** live in the Vercel project settings (a build without it would call localhost and fail harmlessly) |
| Production trigger | The release runbook (ISYNC-12) records that **`main` auto-deploys to production** on Railway and Vercel; the Git remote is `NarlaSR/chitrakala-arts`; `main` is at the ARCH-INV-09 merge |
| CORS | The backend allows `localhost`, the production Railway URL, `www.chitrakala-arts.com`, `chitrakala-arts.vercel.app`, three named Vercel preview URLs and any `…-sanjays-projects-7230cec0.vercel.app`, plus `FRONTEND_URL` |

**Requires confirmation in the dashboards** (cannot be established from here): (1) which Railway project/environment/service is production, which (if any) is staging, and each service's database host; (2) which Vercel project and environment serve the production site and whether a staging project exists; (3) the branch each service deploys from, and whether **feature branches or pull requests create preview/PR deployments**; (4) the automatic-deploy trigger on each; (5) backend variables (`DATABASE_URL`, `JWT_SECRET`, `BASE_URL`, `FRONTEND_URL`, `RESEND_API_KEY`, `INQUIRY_EMAIL`, `NODE_ENV`) and frontend `REACT_APP_API_URL` per environment, including the **Preview** scope in Vercel (a preview that points at the production API is the isolation risk); (6) that the public site reaches the intended API.

**Because hosted-staging isolation is unproven, the recommended release strategy is:** use the successful staging-database workflow as the evidence base, deploy **to production only from `main` by a deliberate step with auto-deploy disabled** (so the moment of release is chosen, not triggered by a merge), protect it with the production backup and fingerprint, maintenance mode and the smoke tests below. No push to any branch is needed until the dashboards are confirmed.

## E. Recommended safe production cutover sequence

**Correction to the A3 note.** The A3 results suggested recording first-shipment stock with the **currently deployed** production code before releasing. That is **unsafe** and is withdrawn: the production shipment screen still has a free-text "Size ID" field and accepts a shipment line for a **sized artwork with no size**, which creates size-less units that D6 can never offer and that cannot be reserved for a sized line. The new release enforces the size, offers a searchable artwork picker and accepts real shipped/delivered dates. The reconciliation must therefore be done **with the new application**, inside a maintenance window:

| # | Step | Kind | Rollback checkpoint |
|---|---|---|---|
| 1 | Read-only production audit and availability-impact report (this gate); you provide the received list | read-only | — |
| 2 | **Production backup** (custom-format dump outside the repo), `pg_restore --list`, **restore into a local scratch database and match the fingerprint** | read-only on production | **CP0:** this dump |
| 3 | Disable auto-deploy on Railway and Vercel; confirm `REACT_APP_API_URL` and `NODE_ENV` for production | dashboard | — |
| 4 | **Enable maintenance mode** (admin screens are never gated, the public site shows the maintenance page): no customer sees unavailability while stock is recorded | write (a setting) | CP1: switch it off |
| 5 | Apply the **additive migration** and re-run `preservation_fingerprint.sql`: must be identical to the pre-migration fingerprint (tested on staging, 12 of 12) | write | CP2: dump (do not run the rollback script once quotes exist) |
| 6 | **Deploy backend, then frontend** from the verified `main` build; smoke-test admin only | deployment | CP3: redeploy the previous builds (no schema dependency) |
| 7 | **Reconcile the first shipment** through the new shipment screens: add only the report's ADD_UNITS lines, real shipped/delivered dates, inspect each piece, mark eligible units AVAILABLE; re-run the report after each batch until every line is KEEP. **No artwork edits**, no repricing | writes, each line approved | CP4: units are archived with a reason, never deleted |
| 8 | Older listings with no stock: the approved decisions, one artwork at a time: reproducible → **Made to Order**, one-of-a-kind reviewed, otherwise hide | writes, each approved | edit back |
| 9 | Re-run `public_unavailability_check.sql`: the list must be **empty or explicitly accepted** | read-only | — |
| 10 | **Disable maintenance mode**; customer smoke tests: home, categories, three existing artwork pages (prices identical to the baseline), a request in INR, USD and a third country, About/Contact, one real inquiry from your own address and its e-mail; admin: shipments, inventory, order requests, reserve and fulfil on a real test line only if you choose | mixed | CP5: maintenance mode on again |
| 11 | Fingerprint after: only the approved rows differ; re-enable auto-deploy if desired | read-only | — |

**Protecting prices and content:** no step edits an artwork; the migration leaves every size legacy; the bulk "Recalculate" action skips legacy sizes and needs a preview and acknowledgement; quotes are stored values; the fingerprint covers prices, SKUs, image bytes, descriptions, About, Contact and orders.
**Rollback criteria:** any fingerprint difference after the migration or deployment, a changed published price, a failing smoke page, an unexpected duplicate unit, or an unexplained unavailable artwork: switch maintenance mode on, then redeploy the previous builds (code) or restore CP0 (data) on the owner's decision.

## F. Exact next action requiring your approval

**Authorise the read-only production audit (Gate A5 execution)** by completing the three steps in section A: verify production in Railway, run `setup_production_env.ps1`, and reply "production configured" with host, port and database. In the same reply, send (when available) the first shipment's received list or answers to the mapping questions in section C; they are not needed for the audit itself.

Deferred (P1): shipment-cost allocation and landed-cost reporting. Not implemented.
