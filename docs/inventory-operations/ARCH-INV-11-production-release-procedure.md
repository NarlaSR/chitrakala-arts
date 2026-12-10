# ARCH-INV-11 — production release procedure (prepared 2026-12-09; NOT yet approved or run)

Goal: activate the existing shipment invoice and landed-cost screens on production so the supplier invoice and the freight and other costs of **SHIP-2026-002** (DHL, 7 lines / 7 units) can be recorded. No inventory, price, order or shipment record is changed by the release.

Nothing below has been run against production. Every step needs the owner's approval at its gate; stop on any difference and change nothing.

## 1. What is released

| Part | From | To | Notes |
|---|---|---|---|
| Database | no ARCH-INV-11 objects | `migrate_arch_inv11_invoicing.sql` (sha256 `ad5bbc35…`), then `migrate_arch_inv11_draft_void.sql` (sha256 `76886fcb…`) | Additive: 258 new objects, then two replaced CHECK constraints. No existing table is altered. Rehearsed 25/25 on PostgreSQL 17.11 from the verified production backup |
| Backend (Railway) | `3796267` | the `main` head at release (today `fb0e3a9665ff23ee86007c826d7aa57e1c55c126`; it moves when the tooling pull request is merged, see D3) | Runtime code identical to the staging-accepted `5573fd1`: the difference is tooling, tests and documents only (`git diff --name-only 5573fd1 <head>` outside `server/scripts`, `server/tests` and `docs`: only `.github/ci/test-manifest.json`). Re-check at step 1 |
| Frontend (Vercel) | `3796267` | the staged production build of the same commit | Promote by hand; auto-assign stays off |

Order: **database first** (the old backend ignores the new tables), then backend, then frontend. The repository rule is that the code keeps working when a migration is not applied yet (checked by the CI database profiles), so an ordering mistake does not break the public site.

## 2. Safeguards built into the runner (`server/scripts/production/run_inv11_production.js`)

- Refuses unless the target is exactly the stated production host, port and database, is **not** the staging endpoint, runs PostgreSQL **17**, the session is server-enforced read-only (write probe refused) before any write, and the configuration file holds only `DATABASE_URL` (Git-ignored, shredded after one read).
- Production identity corroborated by content: About image points at the production backend, no `STAG-*` or `GATE3B-TEST` records, orders and artworks present; the production API (GET only) reports the expected commit and every artwork it serves is in the database.
- Both migration files must match the pinned SHA-256 and the review record. Schema is compared object by object with the repository's version-tolerant comparison: it ignores only the way different PostgreSQL versions print the same CHECK text; any other difference is a failure. (The backup runner now uses the same comparison for its restore proof; this fixes the known false FAIL when the restore runs on a newer PostgreSQL than production.)
- **Backup gate:** a backup of this run (restore proof PASS, version-tolerant schema difference 0, PostgreSQL 17 source, archive present with matching SHA-256, **no older than 120 minutes**) is required; production must be row for row equal to it (counts, 12 preservation fingerprints, sequences, settings, users, image storage).
- After each migration, each applied twice: schema exactly as reviewed, additive only, every existing row of every table unchanged, new tables empty; the second application is a no-op. A customer inquiry arriving during the run is reported as new rows, never as a change. A failure stops without repair (each migration is one transaction).
- Rehearsed end to end on a restored copy of the production backup (throwaway loopback cluster): gate PASS; a changed row blocks both the gate and the apply; apply PASS; read-back PASS.

## 3. Sequence (owner commands are in the Git-ignored `server\scripts\production\production_release.ps1`)

| # | Who | Action | Gate |
|---|---|---|---|
| 0 | Owner | Approve the release and the window (quiet time, no admin work on shipments, inventory or orders; no other merges to `main`) | Approval names the full release commit |
| 1 | Claude, read-only | Preflight: CI green on the candidate, production `/api/version` = `3796267`, staging, Railway auto-deploy off, Vercel auto-assign off, staged Vercel build of the candidate exists, rollback targets listed | All true |
| 2 | Owner | `powershell -ExecutionPolicy Bypass -File server\scripts\production\production_release.ps1 -Phase Backup` (type the Railway production values, then `PRODUCTION`) | `BACKUP AND GATE PASS` |
| 3 | Owner | Same window, within 2 hours: `... -Phase Apply` (then type `MIGRATE PRODUCTION`). The only write | `APPLY PASS` and read-back PASS. After a STOP never re-run: tell Claude |
| 4 | Owner, Railway production | Deployments: deploy the `main` head (do **not** open the staged-changes Details dialog; it shows variable values). Wait for healthy | `/api/health` 200, `/api/health/ready` 200, `/api/version` = the release commit |
| 5 | Owner, Vercel | Promote the staged production deployment of the candidate | The live site's `data-release` = the release commit; it calls only the production API |
| 6 | Owner | `... -Phase Verify -Release <full SHA>` | `VERIFY PASS` (schema exactly as reviewed, API reports the release) |
| 7 | Claude, read-only | Public checks: catalogue and settings fingerprints, artworks, About, Contact equal the baseline; maintenance off; admin endpoint refuses anonymous access | All equal |

## 4. Rollback options (none is automatic; each needs the owner)

- **Before step 3:** nothing was written.
- **Backend:** Railway → redeploy the previous deployment (`3796267`). The database stays migrated; older code ignores the new tables.
- **Frontend:** Vercel → promote or Instant Rollback to the previous production deployment (`3796267`).
- **Database:** normally not needed. `rollback_arch_inv11_draft_void.sql` restores the two original constraints and **refuses** if a voided draft depends on it. `rollback_arch_inv11_invoicing.sql` **drops all invoicing tables and their records**: use it only while they hold no real record, after a fresh backup, with explicit approval. Restoring the backup is the last resort and loses everything recorded since (including customer inquiries): it needs a separate approval and plan.
- Runner stop during step 3: re-read shows whether data changed; nothing is repaired automatically.

## 5. After the release: SHIP-2026-002 (owner, in the admin screen; no new shipment, no receiving, no stock change)

Follow the admin handbook `ARCH-INV-11-admin-invoice-guide.md` (sections 3 to 7 and 10). In short:

1. Open the existing closed **SHIP-2026-002** → **Invoices and Landed Cost**. Do not create or reopen a shipment, and do not use any receive or reconcile action.
2. **Business details** (section 2 of the card): enter only what you have. Nothing is invented.
3. **Contents:** check the 7 lines / 7 units against the packing list; leave unknown values blank or *Not confirmed*.
4. **Supplier invoice:** attach the supplier's invoice as an **external** invoice (stored as it is), or generate a **draft** and keep unresolved lines until the packing list is checked.
5. **Costs:** record freight (DHL) and any other paid costs as expenses with their actual currency and rate, then **Preview allocation** and **Save this allocation** per expense. Whether freight is inside the supplier price is still an open owner question: record it as *Not confirmed* until known.
6. **Read the landed cost** and check that each expense's allocation adds up exactly.
7. **Prove no duplication (Claude, read-only):** after the work, shipments = 3, shipment items = 29, units = 50, movements = 234 and the 12 preservation fingerprints equal the backup baseline; only the invoicing tables hold new rows.

Business inputs still needed for a complete record (not release blockers): supplier values per artwork or set and the exchange rates used; party addresses, tax identifiers, payment terms and signatory; HS or HTS codes and countries of origin from the supplier or a broker before any invoice for customs use; why the courier proforma declares 8 pieces against 11 verified.

## 6. Open decisions for the owner

| # | Decision | Recommendation |
|---|---|---|
| D1 | Release commit | The `main` head after the tooling pull request is merged (runtime identical to the staging-accepted `5573fd1`). Optionally promote it to staging first so the release commit, the staging commit and the Railway deployment are the same, as in the 2026-12-06 release |
| D2 | Window | Low-traffic time; steps 2 to 6 within about two hours so the backup stays fresh; owner free for at least an hour afterwards |
| D3 | Push of the tooling branch | The runner, its tests and this procedure exist locally only. They need a reviewed pull request (CI green) and merge before the release; the merge moves `main` and so defines the release commit. No runtime code changes |
