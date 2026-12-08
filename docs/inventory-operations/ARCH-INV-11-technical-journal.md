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

## Staging deployment plan (needs approval at each step)

1. Independent review, then push the branch and open a pull request; all CI checks green, including the PostgreSQL 17 database job. **Done 2026-12-08: PR #42, all checks green.**
2. Merge with approval. Promote the commit to staging by the existing "Promote to staging" workflow. The code runs safely before the migration.
3. Take and verify a staging backup. Apply `migrate_arch_inv11_invoicing.sql` to staging; run it a second time to confirm it is a no-op; compare the schema with `expected-schema/current.json`.
4. Admin acceptance on staging with synthetic data: pieces, expenses, allocation, issue, download, revise, void, history, phone width.
5. Production, separately approved: apply the migration and its rollback to a PostgreSQL 17 scratch restore of the latest production backup (staging runs 18, so staging cannot prove 17); confirm the backup procedure covers the new tables including stored file contents and that a restore of them is verified; back up; apply the migration; release backend then frontend; read-only smoke checks. Enter no real invoice until the owner chooses to.

## Rollback plan

* **Code:** redeploy the previous release, frontend first. Older code ignores the new tables, so leave them in place.
* **Migration:** `rollback_arch_inv11_invoicing.sql` drops all ARCH-INV-11 tables **and everything recorded in them**. Use only before real records exist, or after a verified backup with written approval.
* Shipments, inventory, orders and prices are unaffected either way.

## Known limits

* PDF prints WinAnsi characters only; issuing is blocked on others.
* An attached external invoice cannot be revised: void it and attach again.
* A draft with unresolved lines cannot be issued.
* Files are stored in the database, which grows the backups.
* One administrator role.
* Wide tables scroll sideways on phones.
* The schema probe remembers that the tables exist: after a database rollback, restart the backend.
* A new frontend against an old backend shows a load error on the card instead of hiding it (release backend first).
* No currency conversion workflow for drafts: to change currency, clear the amounts or start a new draft.
