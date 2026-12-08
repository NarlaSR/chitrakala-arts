# ARCH-INV-11 — shipment-linked invoices and landed cost: implementation tracker

Branch `feature/ARCH-INV-11-shipment-invoice-generation` (from `329c683`). **Local only: not pushed, no pull request, not merged, not migrated or deployed anywhere.**

Keep IDs, names, What, Why and row order; change only How and Status.

| ID | Name | What | Why | How | Status |
|---|---|---|---|---|---|
| P1 | Preflight | Inspect schema, screens, pricing, dependencies; compare staging and production schemas read-only | Build on what exists; no surprises at release | Repository inspection; offline comparison of existing schema snapshots | **Done** 2026-12-07 |
| P2 | Persistence | Additive tables for costing, line details, expenses, allocations, invoices, numbers, documents, audit | Costs must be recordable for locked shipments without touching them | `server/dbMigration/migrate_arch_inv11_invoicing.sql` and rollback; 11 tables, 3 trigger functions; CI schema profiles updated. Revised before any use (P11): separate quantity fields, invoice provenance, customs fields, allocation withdrawal | **Done** locally, still unapplied anywhere, so revised in place. Not applied to staging or production |
| P3 | Allocation and landed cost | Five methods, exact rounding, per-set split, no double counting | Reconciled, reproducible figures | `server/invoicing/allocation.js`, `landedCost.js`, `money.js` | **Done** |
| P4 | Admin API | Authenticated routes for costing, expenses, allocation, invoices, documents, settings | All rules enforced on the server | `server/invoicing/routes.js`, `repository.js`; registered in `server/server.js` | **Done** |
| P5 | Invoice lifecycle and PDF | Draft, issued, superseded, void; immutable snapshot and stored PDF | An issued invoice must be reproducible | Database triggers, number register, dependency-free PDF writer (`pdf.js`) | **Done** |
| P6 | Admin screens | "Invoices and Landed Cost" card with seven sections | Usable by a nontechnical administrator | `src/components/invoicing/`, `src/styles/ShipmentInvoicing.css` | **Done** |
| P7 | Automated tests | Specification cases 1–23, without-migration and rollback checks, browser journey | Prove behaviour and that nothing else changes | Backend, frontend and browser suites; registered in `.github/ci/test-manifest.json`; regression tests for every P11 correction | **Done** locally 2026-12-07, re-run after P11; counts in the technical journal, "Verification". CI itself has not run |
| P8 | Documentation | Tracker, journal, admin guide, business decision, stakeholder summary | Operable and reviewable | This folder; private summary in the artifact Reports folder | **Done** 2026-12-07 |
| P9 | Independent review | Architecture and security review before a pull request | Second pair of eyes on money and immutability logic | Independent review 2026-12-07: PASS WITH CONDITIONS, no critical finding | **Done** 2026-12-07; owner-approved corrections in P11 |
| P10 | Release | Push, pull request, CI, staging migration and acceptance, production | Each step needs explicit approval and a verified backup | Plan in the technical journal. PR #42 (`feature/ARCH-INV-11-shipment-invoice-generation` → `main`), opened 2026-12-08 with owner approval | **In progress:** branch pushed and PR #42 open; all CI checks pass on `9a08738`, including PostgreSQL 17.11 (journal, "Pull request and CI"). Merge, staging and production **not approved** |
| P11 | Pre-PR corrections | Quantity concepts, invoice provenance, customs fields, expense correction, reconciliation statuses, preview and currency integrity, number policy | Findings of the independent review, approved by the owner | See the technical journal, "Pre-PR corrections" | **Done** locally 2026-12-07 |

## Open questions for the owner

1. The November courier shipment (documentation exception, open for owner review): **1 shipping parcel** (waybill and receipt), **8 merchandise pieces declared** (courier proforma invoice), **11 verified physical artwork pieces** (approved V4 reconciliation) and **7 saleable artworks/sets**. Not missing inventory; no shipment, inventory or invoice record was changed. Open: why the proforma declares 8.
2. Is the courier freight inside the agreed supplier price, or paid separately?
3. What were the agreed supplier values per saleable artwork or set, and the exchange rates actually used?
4. Addresses, tax identifiers, payment terms and signatory for the parties (nothing is invented).
5. HS / HTS codes and countries of origin must come from the supplier or a customs broker before any invoice for customs use.
