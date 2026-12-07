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

## Verification

Local, disposable PostgreSQL on loopback, databases `chitrakala_scratch_*`, removed afterwards.

| Check | Result |
|---|---|
| Repository guards (self-test, classification, tracked files, secrets, syntax, migrations) | Pass |
| Backend suites without database | 74/74 (includes 21 ARCH-INV-11) |
| Backend database suites, profile `current` | 406/406 in 19 suites (includes 26 ARCH-INV-11) |
| Backend database suites, profile `pre_inv10` | 406/406 in 19 suites |
| Frontend, process in UTC, America/New_York, Asia/Kolkata | 140/140 each |
| Production build with `CI=true` | Compiled successfully |
| Browser acceptance, all 11 suites, commit `e4f2ea3` | 161/161, none skipped (includes 9 ARCH-INV-11) |

**Nothing else changes:** row counts and hashes of artworks, sizes, categories, pricing settings, shipments, items, physical inventory, movements, order requests and order lines were identical before and after the invoicing suite (evidence file `fingerprints_before_after.json` in the artifact folder).

Covered by the database suite: authentication on every route, sets as one unit, validation, all five methods, rounding, preview freshness, duplicates, receipts, prefill without website prices, concurrent saves and creation, immutability, revision, void, attached invoices, cancelled shipments, audit, no public exposure of costs, behaviour without the migration, rollback and re-apply.

Not covered: no run against staging or production data; PostgreSQL 17 (the production major version) not run locally, only in CI once a pull request exists; PDF preview checked in headless Chrome only.

## Staging deployment plan (needs approval at each step)

1. Independent review, then push the branch and open a pull request; all CI checks green, including the PostgreSQL 17 database job.
2. Merge with approval. Promote the commit to staging by the existing "Promote to staging" workflow. The code runs safely before the migration.
3. Take and verify a staging backup. Apply `migrate_arch_inv11_invoicing.sql` to staging; run it a second time to confirm it is a no-op; compare the schema with `expected-schema/current.json`.
4. Admin acceptance on staging with synthetic data: pieces, expenses, allocation, issue, download, revise, void, history, phone width.
5. Production, separately approved: confirm the backup procedure covers the new tables including stored file contents and that a restore of them is verified; back up; apply the migration; release backend then frontend; read-only smoke checks. Enter no real invoice until the owner chooses to.

## Rollback plan

* **Code:** redeploy the previous release, frontend first. Older code ignores the new tables, so leave them in place.
* **Migration:** `rollback_arch_inv11_invoicing.sql` drops all ARCH-INV-11 tables **and everything recorded in them**. Use only before real records exist, or after a verified backup with written approval.
* Shipments, inventory, orders and prices are unaffected either way.

## Known limits

* PDF prints WinAnsi characters only; issuing is blocked on others.
* An attached external invoice cannot be revised: void it and attach again.
* A draft with unresolved lines cannot be issued.
* Files are stored in the database, which grows the backups.
* One administrator role; no HS code or country-of-origin fields.
* Wide tables scroll sideways on phones.
