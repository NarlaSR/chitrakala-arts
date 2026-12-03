# ARCH-INV-10 — Release-Readiness Matrix & Deployment Checklist

> **2026-12-03:** the deployment sequence (section 5) and rollback considerations (section 6) are **superseded** by the [deployment runbook](ARCH-INV-10-deployment-runbook.md): B2 assessment, hosted staging plan, final W1–W15 and the non-destructive rollback procedures. The rest of this document remains as the historical evidence record.

**Branch:** `feature/ARCH-INV-10-inventory-ops-hardening` · **Head when written:** `1b7d605` (CP2.6) · **Base:** the ARCH-INV-09 merge (`6bc5451`)
**Status:** Local development complete and locally validated. **Not deployed. Not pushed. No staging or production access has occurred for this work.** Any SHIP-2026-001 or production counts quoted anywhere in these documents are **historical (last verified in August 2026), not current**.
**Companions:** [Operations playbook](ARCH-INV-10-inventory-operations-playbook.md) · [Owner checklist](ARCH-INV-10-owner-checklist.md) · [Reconciliation plan](ARCH-INV-10-first-shipment-reconciliation-plan.md) · [Size-integrity audit plan](ARCH-INV-10-production-size-integrity-audit-plan.md)
**Earlier release precedents:** [ISYNC-09 readiness runbook](../inventory-sync/ISYNC-09-staging-production-readiness-runbook.md), [ISYNC-12 production release plan](../inventory-sync/ISYNC-12-production-release-plan.md), [WEB-VIS-02 production release results](../inventory-architecture/WEB-VIS-02-production-release-results.md)

---

## 1. What is being released

Four commits on top of the ARCH-INV-09 merge: `350c45d` (CP1), `dcb56a8` (CP2), `90fad02` (INV-SIZE-01), `1b7d605` (CP2.6). The earlier ARCH-INV phases (03–09) are already in `main`.

| Area | Change |
|---|---|
| Shipments (CP1) | Searchable artwork picker; dependent size selector; server-enforced artwork/size rules; readable manifest (title, SKU, size label); new `GET /api/admin/artwork-options` |
| Inventory visibility (CP2) | Inventory Movements page with server-side filters (artwork, event, unit, dates, paging); Physical Inventory links to shipment and history; Dashboard/Physical Inventory **availability warnings** (`GET /api/admin/inventory-alerts`); legacy quantity de-emphasized |
| Size integrity (INV-SIZE-01) | Size ids preserved on every save (in-place reconcile); removal of a referenced size refused (409); omitted/malformed `sizes` can no longer wipe sizes; targeted, transactional **price recalculation**; NULL-size reservation/fulfillment refused on sized artworks; **public order requests must name a valid size for sized artworks** |
| Publication safety (CP2.6) | Dashboard loads authenticated admin records; strict handling of the publication flag; Dashboard lists hidden artworks with a **Hidden** badge |

- **Files:** 28 files, ~5,250 lines added, ~190 removed (8 server modules/files touched or added, 5 test files, the rest admin front-end).
- **Database:** **no migration** — no SQL or migration file is in the change set. No schema change.
- **Public behavior changes to announce:** (1) a request for a **sized** artwork without a size is now rejected with a clear message (the site's size drop-down already always sends a size); (2) nothing else in public pages or public API shapes changed (the public artwork shape still excludes admin fields — checked in tests).
- **New admin-only routes:** `GET /api/admin/artwork-options`, `GET /api/admin/inventory-alerts`; `GET /api/admin/inventory-movements` gained optional filters (no-parameter behavior unchanged).

## 2. Recorded test evidence

Everything below is **recorded evidence from the development sessions**. **It was not re-run while preparing this document** (Checkpoint 3 is documentation and review only; no servers were started and no tests were executed).

### 2.1 Automated suites (Node built-in runner, local development database, loopback only)

| Suite | File | Pass / fail / skipped | What it covers |
|---|---|---|---|
| ARCH-INV-08 | `arch_inv08_reservation.test.js` | 30 / 0 / 0 | Reserve, release, candidates, matching and concurrency rules |
| ARCH-INV-09 | `arch_inv09_fulfillment.test.js` | 27 / 0 / 0 | Fulfillment, SOLD lifecycle, cancellation auto-release, rollbacks |
| CP1 | `arch_inv10_cp1_shipment_item_integrity.test.js` | 28 / 0 / 0 | Artwork/size validation on shipment items, atomic failure, manifest data, artwork options |
| CP2 | `arch_inv10_cp2_history_and_alerts.test.js` | 39 / 0 / 0 | Movement filters (before paging), orphan history, availability tiers and per-size logic, read-only guarantee, route auth wiring |
| INV-SIZE-01 | `arch_inv10_size01_size_integrity.test.js` | 35 / 0 / 0 | Size-id preservation, price/rename/add, refused removal, rollback atomicity, NULL-size reservation/fulfillment rules |
| INV-SIZE-01 B | `arch_inv10_size01b_orders_and_pricing.test.js` | 19 / 0 / 0 | Unsized saves, public order size validation, targeted recalculation |
| CP2.6 | `arch_inv10_cp26_publication_safety.test.js` | 17 / 0 / 0 | Flag parsing, admin vs public data, publication preserved on every kind of save, wiring |
| **Total** | | **195 / 0 / 0** | |

How to read the evidence:
- **All database integration suites must run serially: `node --test --test-concurrency=1 <files>`.** Several suites fingerprint rows they do not own, so concurrent runs against one database collide (a concurrent run in Gate 1 failed 4 suites; the serial run passed everything).
- The 195/195 figure is the **previously recorded** full result (seven suites, above). Per-suite results were also recorded individually at each checkpoint.
- Each new suite fingerprints every pre-existing row of the tables it uses before and after, and fails if anything changed; recorded fixture-leftover counts were all zero.
- **Mutation checks** were recorded for INV-SIZE-01 (6 of 7 key tests fail against the pre-fix code) and CP2.6 (4 static/wiring tests fail against the pre-fix code).
- **Limits:** the tests are data-layer and static source checks. There are **no automated HTTP-level or front-end tests**; the front end is checked by linting plus the manual validations below. The development database also holds pre-existing local records, which is why the isolation fingerprint exists.

### 2.2 Manual / live local validation (recorded)

| Checkpoint | What was exercised (synthetic data, local servers) | Result |
|---|---|---|
| CP1 | Picker, dependent size selector, required-size block, manifest labels, 11 direct HTTP validation cases, mobile width | Passed |
| CP2 | Dashboard warnings through real reserve/release/damage/recover, show-all toggle, error/Retry, Physical Inventory filter and links, movement filters, paging (100+5), historical rows, legacy quantity preserved on a real save | Passed |
| CP2.5 | Dashboard unchanged/rename/price/add, refused removal (409 with rollback), Review Queue save of a sized artwork, unsized save, 7 public-order cases, NULL-size reservation 409, unsized reserve+fulfill, public size display and full public submission | Passed |
| CP2.6 | Open public/hidden artworks in the Dashboard, unchanged saves, edits, explicit hide/publish with the inventory safeguard, size ids and inventory intact, API exposure and 401/403 checks | Passed |

### 2.3 Bulk price recalculation integration (recorded)

Against a **disposable local scratch database** (schema-only copy, synthetic data, a separate backend verified to be bound only to it): the real `POST /api/artworks/recalculate-prices` returned 200 and processed all 7 eligible artworks with the correct formula; all non-price columns, size ids, unit/shipment/order references and row counts were unchanged; unauthenticated requests got 401/403; a controlled failure rolled the **whole** transaction back (database identical to baseline); the scratch database was dropped and the development database fingerprint was unchanged.

### 2.4 Earlier phases (already in `main`)

ARCH-INV-03 to -09, WEB-VIS, WEB-PUB-01, ORD-01 to -04: each has a results document recording local and, for several, staging validation and production read-only smoke (for example ARCH-INV-06 and ARCH-INV-07 results). They are the evidence base for the shipment, receiving, publishing-safeguard and order behavior that CP1–CP2.6 build on.

### 2.5 Staging Gate 1 — local full-lifecycle rehearsal (recorded; **not** staging validation)

A **local, isolated rehearsal** on a disposable scratch database (schema-only copy of the local development database, loopback only, dropped afterwards). The real backend was started against it and driven over HTTP. **No staging or production system was touched.**

| Suite | File | Pass / fail / skipped |
|---|---|---|
| Previously recorded suites (section 2.1) | seven files | 195 / 0 / 0 |
| Shipment lifecycle (new) | `arch_inv10_shipment_lifecycle.test.js` | 24 / 0 / 0 |
| **Final serial run (`--test-concurrency=1`)** | eight files | **219 / 0 / 0** |

- **Covered:** synthetic sized and unsized artworks; Draft shipment and item add (units + CREATED movements); Ready to Ship (one-way); Shipped, In Transit, Customs, Delivered with unit cascades; inspection, Damaged, Available; publication safeguard; public order request; reserve, release, re-reserve; fulfil and Sold; movement history; Depleted / Untracked warnings; size-edit history preservation; shipment and order cancellation.
- **Negative tests** assert that every rejected request leaves all eight inventory/order tables byte-identical (before/after hash): skipped or backwards statuses, repeated transitions, item changes outside Draft, wrong artwork/size pairs, duplicates, double or mismatched reservations, fulfilling an unreserved or non-confirmed order, terminal-order changes, removing an in-use size, NULL-size ambiguity.
- **Result:** no newly identified application integrity defects. Two first-run failures were mistakes in the new tests and were corrected.
- **Isolation:** the suite refuses to run (it skips) unless `DATABASE_URL` is a loopback host and the database name starts with `chitrakala_scratch_`. The development database fingerprint was unchanged afterwards.
- **Still pending:** **staging application validation** and the **production size-integrity audit** (B-1, B-3 stay open).

### 2.6 Backend startup is not read-only (applies to any staging or production start)

Starting the backend runs `initializeDatabase()` in `server/db.js`, then default-admin setup, with no way to skip it:

- It executes schema initialization **and writes**: `CREATE TABLE IF NOT EXISTS` for the base tables and `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` on artworks, about and settings.
- **Default settings may be inserted** (pricing and app settings rows).
- **Category upserts may update existing rows**: `INSERT INTO categories ... ON CONFLICT (id) DO UPDATE` can overwrite the name, description, order or image of existing categories.
- **A default Admin may be created in an empty database** (only when the users table is empty and `DEFAULT_ADMIN_PASSWORD` is set).
- **Starting the backend against shared staging is therefore not read-only.** Do not use it to "just look". Use direct PostgreSQL read-only inspection instead: see the [staging schema verification procedure](ARCH-INV-10-staging-schema-verification-procedure.md).

### 2.7 Staging Gate 2 — read-only schema verification (recorded; **PASS WITH EXCEPTIONS**)

Catalog-only comparison of the Railway **staging** schema (PostgreSQL 18.6, SSL required, read-only session, rejected-write probe confirmed with SQLSTATE 25006) against local `chitrakala_dev` (18.4). No application was started and no business table was read.

- **Result:** columns, primary/foreign keys and delete rules, status and movement-type checks (8 shipment states, 13 movement types), indexes, and the absence of triggers/functions were **identical**, apart from one object.
- **`uq_ori_physical_inventory_id`** (`UNIQUE (physical_inventory_id)` on `order_request_items`, ARCH-INV-08) **is present on staging** and matches `server/dbMigration/migrate_arch_inv08_reservation_constraint.sql`. **Local `chitrakala_dev` does not have it** (the migration was never applied locally).
- **Exceptions:** (1) staging identity rests on the owner's confirmation at run time (the database name `railway` alone does not distinguish environments); (2) the local development database lacks the ARCH-INV-08 constraint; (3) the committed verification procedure's query B uses `order by 1::text`, which sorts by a constant (the Gate 2 pack used a deterministic sort instead).

### 2.8 Staging Gate 2.1 — reservation constraint validation (recorded; **CLOSED**)

Run on a **disposable local scratch database** (`chitrakala_scratch_g21_*`, loopback only): schema-only copy of `chitrakala_dev`, the ARCH-INV-08 migration applied to the scratch database only, definition and index verified identical to the staging capture, then dropped. `chitrakala_dev` was fingerprinted (row counts and hashes, constraint and index hashes) before and after and was **unchanged**. No staging or production system was touched.

| Group | Where the tests live | Result |
|---|---|---|
| Existing regression suites (eight files, serial `--test-concurrency=1`) | Committed in the repository | **219 / 0 / 0** |
| Reservation-conflict tests, `server/tests/arch_inv10_reservation_conflict.test.js` (5 wiring + 4 HTTP) | **Committed in the repository** | **9 / 0 / 0** |
| Gate 2.1 constraint tests (8) | **Scratchpad only, not committed** (owner-run harness outside the repository) | **8 / 0 / 0** |
| **Total** | | **236 / 0 / 0** |

- **Finding and fix:** a database unique violation (`23505`, constraint `uq_ori_physical_inventory_id`) reaching the reserve route was returned as **HTTP 500**. The route now maps **only that exact constraint** to **HTTP 409** `{"code":"PI_ALREADY_RESERVED"}` with a non-sensitive message; any other `23505` and every other error is unchanged. Transaction rollback is unchanged, and the database constraint remains the final integrity guard.
- **Verified behaviour:** the corrupted-state reservation (unit AVAILABLE but still linked) returns 409 `PI_ALREADY_RESERVED` with every inventory and order table byte-identical afterwards; a normal duplicate still returns 409 `PI_NOT_AVAILABLE`; two concurrent reservations of one unit give exactly one winner and one `PI_NOT_AVAILABLE`; release and re-reserve work; direct SQL still fails with `23505`; multiple NULL `physical_inventory_id` values remain permitted.
- **Isolation note:** the HTTP part of the committed test file runs only against a loopback `chitrakala_scratch_*` database that already has the ARCH-INV-08 constraint; otherwise it is skipped. The earlier Gate 1 scratch copy came from a database without the constraint, so its reservation tests exercised application logic only; Gate 2.1 closes that gap.
- **Remaining:** **staging application validation (Gate 3, B-3)** is still open; local `chitrakala_dev` still lacks the migration (a separately approved step); B-1, B-2, P-1 and R-3 are unchanged.

### 2.9 Gate 3A — safe startup option validation (recorded; **local only, does NOT close B-3**)

Adds an opt-in, fail-closed `SKIP_DB_INIT` switch (`server/startupOptions.js`, wired in `server/server.js`). Unset, empty or `false` keeps the previous startup exactly (database initialization, then default-admin setup). `true` skips both. Any other non-empty value aborts startup (exit 1) before any database work or listening, and the error never echoes the value. The switch does **not** make the connection read-only; read-only is enforced separately by the database session (`PGOPTIONS=-c default_transaction_read_only=on`).

Validated by an owner-run harness against a **disposable local scratch database** (`chitrakala_scratch_g3_*`, loopback only, dropped afterwards; the harness lives in the scratchpad, outside the repository). **16 / 16 checks passed:**

- **Fail closed (2):** invalid values (`tru`, `1`) exit 1 with no init, no listening and an identical database.
- **Skip (3):** startup works, nothing seeded, health 200, categories 200, unauthenticated admin 401, whole-database fingerprint unchanged.
- **Normal (3):** init runs and seeds the scratch database, admin login 200, `" False "` behaves as normal and a repeat start is idempotent.
- **Read-only (8):** the application's own pool (`server/db.js`) honours `PGOPTIONS` (`transaction_read_only=on`; `CREATE TEMP` and `UPDATE` fail with SQLSTATE `25006`), the control without it is writable, the backend starts with skip + read-only, login and read endpoints return 200 (`/api/settings` 404 on the empty schema), no hidden writers during reads, a write attempt returns HTTP 500 with `25006` in the log, and the fingerprint is unchanged.

`chitrakala_dev` fingerprint was unchanged and the scratch database was removed (0 remaining). The DB-free unit/wiring tests are `server/tests/arch_inv10_startup_options.test.js` (16 tests).

- **Scope:** this is **local validation on a synthetic schema only**. It does **not** close **B-3**; staging application validation (Gate 3B) remains open and needs separate approval. Default production startup is unchanged when `SKIP_DB_INIT` is unset.

## 3. Release-readiness matrix

*Status key:* **V-L** verified locally (recorded evidence) · **P** partially verified · **NV** not verified in any shared environment. "Staging" and "Production" are **not yet exercised for this release** in every row.

| # | Area | Requirement | Evidence | Status | Residual gap before release |
|---|---|---|---|---|---|
| 1 | Shipment creation and management | Create; add/remove items in the allowed states; forward-only status; carrier required at Shipped; cascades to units | CP1 suite + live validation; ARCH-INV-05/06 results (staging) | V-L (CP1 changes), earlier phases verified on staging | No dedicated automated suite for the shipment status map itself; staging/production re-validation of the new picker |
| 2 | Artwork and size validation | Sized artwork requires a valid size of that artwork; unsized takes none; blocked even when the screen is bypassed | CP1 (28), INV-SIZE-01B (19), live HTTP cases | V-L | Staging |
| 3 | Size-ID preservation | Unchanged/price/rename/add keep ids; referenced sizes cannot be removed; failed saves change nothing | INV-SIZE-01 (35) incl. rollback; live Dashboard + Review Queue; scratch-DB recalculation | V-L | **Historical damage unknown** — production audit not yet run |
| 4 | Publication-state preservation | Saves never change visibility unless the owner does; omitted flag keeps state; ARCH-INV-07 safeguard intact | CP2.6 (17) + live validation | V-L | Staging; owner acceptance that the Dashboard now lists hidden artworks |
| 5 | Inventory status transitions | Only valid unit transitions; DAMAGED needs notes; movements written | ARCH-INV-06 results (staging); CP2 tests exercise reserve/release/damage/recover/archive | P (no dedicated automated suite for the unit transition map) | Staging re-validation; consider a transition-map test (separate approval) |
| 6 | Reservation and release | Requires CONFIRMED + AVAILABLE + exact artwork and size; NULL-size ambiguity refused; cancel releases all | ARCH-INV-08 (30), INV-SIZE-01 (reservation cases), live API checks | V-L | Staging |
| 7 | Fulfillment and SOLD | Every In Stock line needs a reserved unit; all-or-nothing; SOLD movement; ambiguity refused | ARCH-INV-09 (27), INV-SIZE-01, live unsized fulfillment | V-L | Staging; first real sale remains an owner-approved production operation |
| 8 | Movement history | Filters before paging; orphan events preserved; append-only; human-readable references | CP2 (39) + live (filters, 105-row paging) | V-L | Staging |
| 9 | Availability warnings | Depleted vs Untracked; per-size; MADE_TO_ORDER/hidden excluded; clears on release/recovery; read-only | CP2 (39) + live scenarios | V-L | Production will show ~38 "Not yet tracked" legacy artworks (informational) |
| 10 | Admin authentication | All new admin routes require a valid token; public API excludes admin fields | CP2 and CP2.6 wiring tests; live 401/403 checks; scratch-DB checks | V-L | Staging re-check; the Dashboard direct-reload sign-in bounce is a known pre-existing issue |
| 11 | Price recalculation | Only pricing columns change; sizes and relationships untouched; atomic | INV-SIZE-01B tests; **full-route integration on a scratch DB** incl. rollback | V-L | Run once on staging data (if comparable) before production use; it overwrites manual USD prices by design |
| 12 | No unintended production data changes | Release introduces no migration; nothing in this work writes to production | No SQL/migration files in the change set; all validation local; scratch DB dropped; dev DB fingerprint unchanged | V-L for the code and procedure | Must be re-confirmed by the deployment smoke tests and the post-deployment comparison |
| 13 | Public order validation | Sized artwork needs a valid size; invalid requests create nothing; Made to Order and inquiry-first still work | INV-SIZE-01B + live public HTTP cases + full public UI submission | V-L | Staging; announce the stricter validation |
| 14 | Inventory Sync Preview/Apply | Unchanged by this release | Earlier ISYNC-16/17/18 results | Not changed | Must follow the reconciliation gates; never auto-run |

## 4. Issues register

### 4.1 First-shipment blockers (must be closed or explicitly waived by the owner)

| ID | Issue | Why it blocks | Closed by |
|---|---|---|---|
| **B-1** | **Production size-integrity audit not yet run.** Historical saves may have nulled size links; the four SHIP-2026-001 artworks had no sizes when last checked | Sized stock must not enter SHIP-2026-001 on top of unknown damage | Audit plan executed with authorization; results filed |
| **B-2** | **ARCH-INV-10 is not deployed.** Production still runs code in which saves can detach sizes and the Dashboard can hide artworks | The protections only exist after release | Deployment sequence steps 1–7 |
| **B-3** | **No staging validation of this release** (local evidence only; Gate 1 was a local rehearsal, not staging) | Earlier phases were staged before production | Deployment step 3, or an owner-signed waiver |

### 4.1a Pending items — **not** blockers to committing documentation or beginning staging

| ID | Item | Gate it affects | Closed by |
|---|---|---|---|
| **P-1** | **Revised shipment spreadsheet: actual field/key verification is PENDING.** The workbook is *approved* as the SHIP-2026-001 reference but has not yet been supplied for mapping | Blocks **production** reconciliation (step 8/10) only | Owner supplies it; reconciliation plan step 5.2 |
| **R-3** | **One-of-a-kind legacy artworks need individual review.** Reproducible artworks go to Made to Order (approved). The application has no stock-backfill tool and a catalog import never creates units | Blocks selling *that piece* as In Stock through the system, not shipment operations | Owner decides per piece; reconciliation plan 5.6 |

### 4.2 Important, non-blocking (plan around them)

| ID | Issue | Note |
|---|---|---|
| I-1 | **Tracking number and ship date have no input field; shipment notes cannot be edited after creation** | The server accepts these values but no screen sends them; keep them in the Excel invoice and your own records; see assessment 4.2a item 1 |
| I-2 | **Ready to Ship is one-way**; items removable only in Draft | Finalize and cross-check the manifest first |
| I-3 | **Closed** cannot be selected in the Shipments screen | Server allows it; minor |
| I-4 | Shipment statuses must be stepped one at a time (Shipped → In Transit → Customs → Delivered) | Document for the owner |
| I-5 | A unit's size and an order line's size cannot be edited in the screens | Remove/re-add a draft item; cancel and re-submit a request; or approved data repair |
| I-6 | One unit is reserved per order line (public site sends quantity 1) | Direct API requests with quantity above 1 are not honored by reservation |
| I-7 | Artwork creation is not atomic | A database failure at the wrong instant could leave a hidden artwork with no sizes; low impact |
| I-8 | Recalculate prices overwrites manual USD prices and bumps `updated_at` on every priced artwork | Use deliberately; refreshes image cache keys |
| I-9 | Inventory Sync Apply: writes Notes to both notes and description; does not re-check UPDATE ids; replaces matched images; never writes sizes/status/visibility/SKU | Covered by the reconciliation gates |
| I-10 | Cancelling a shipment leaves its units `PENDING_SHIPMENT` | Remove draft items first |
| I-11 | Direct reload of the Dashboard bounces to sign-in although the token is still stored | Navigate via the menu; pre-existing |
| I-12 | Admin header buttons do not wrap on narrow screens | Pre-existing; one more button added |
| I-13 | No automated HTTP-level or front-end tests | Compensated by recorded manual validation; consider adding later |
| I-14 | Unit "source" is hard-coded to "India - Artist Studio" | Cosmetic |
| I-15 | Sold-out artworks stay In Stock until the owner changes them | By design; the warning prompts action |

### 4.2a Release-risk assessment (the ten reviewed issues)

For each: its impact on first-shipment operations; whether the **existing screens support the required business action**; whether a **documented manual process is sufficient**; and whether **owner approval or a code fix** is needed before production. Only workarounds the application can actually support are listed.

| # | Issue | Impact on first-shipment operations | Existing UI supports the business action? | Documented manual process sufficient? | Approval / code fix before production? | Prevents first shipment? |
|---|---|---|---|---|---|---|
| 1 | **Tracking number and shipped date cannot be entered** (displayed only). **Shipment notes can only be entered when the shipment is created** — there is no edit control afterwards | The app cannot hold tracking or ship date; the carrier name (entered at Shipped) is the only transport detail recorded in-app | **No** for tracking/ship date; carrier **yes** | **Yes** — keep tracking number, ship date and invoice number in the Excel invoice and the owner's own records (the app has no field for them) | Code fix is optional (small form addition, would need approval); not required | **No** |
| 2 | **Ready to Ship is one-way**; items removable only in Draft | A manifest error found after Ready to Ship cannot be corrected by removal | **Partly** — add is allowed; remove and revert are not | **Yes** — keep SHIP-2026-001 in Draft until the manifest is signed off (it is currently a draft per the last verified state) | No code fix needed; owner discipline and sign-off | **No** |
| 3 | **Cancelling a shipment leaves its units** (`PENDING_SHIPMENT`) | Only matters if a shipment is cancelled; SHIP-2026-001 is preserved, not cancelled | **Partly** — removing draft items first is supported; the cancel action itself does not clean up | **Yes** — remove draft items **before** cancelling; never cancel a shipment that has units | Owner approval before any cancellation; code fix optional | **No** |
| 4 | **One unit per order line** | Public cart always sends quantity 1 and cannot add the same artwork+size twice, so normal requests are unaffected | Yes for normal requests; multi-quantity lines (only via direct API calls) are not supported | **Yes** (nothing to do for normal use) | No | **No** |
| 5 | **Artwork creation is not atomic** | A database failure at exactly the wrong instant could leave a hidden artwork with no sizes | Yes — the artwork can be edited and sizes added | **Yes** — check a newly created artwork shows its sizes | Code fix is a follow-on | **No** |
| 6 | **Direct Dashboard reload bounces to the sign-in page** (token remains) | Annoyance only | Yes — sign in again or open pages from the menu | **Yes** | Code fix is a follow-on | **No** |
| 7 | **Header buttons overflow on narrow screens** | Usability on phones/tablets only | Yes on desktop widths | **Yes** (use a wider window) | Code fix is a follow-on | **No** |
| 8 | **Limited automated coverage:** no HTTP-level tests, no dedicated test for the shipment/unit transition maps | Lower regression confidence; behavior is covered by recorded manual validation and earlier staging results | n/a | **Yes**, provided staging validation (step 3) is done | Owner decides whether to add these tests before production; recommended, not required | **No** |
| 9 | **Recalculation (and Inventory Sync Apply UPDATE) overwrites manually maintained USD prices** | Any hand-set USD price is lost when either runs | Yes — the Site Settings action asks for confirmation; Preview shows rows | **Yes** — do not run recalculation unless intended; record any manual USD prices first (register query R1) | **Owner approval** before running either | **No** |
| 10 | **Historical NULL-size associations may need repair** | Sized stock entering a shipment on top of unknown damage; sized orders/units that cannot be reserved | **No** — the screens cannot correct a unit's or an order line's size | **Partly** — the audit plan finds and classifies them; a draft shipment item can be removed and re-added with the right size; a customer's size-less request can be cancelled and re-submitted | **Yes — production audit first; any repair needs a separate, approved proposal** | **Potentially** — only if the audit finds affected SHIP-2026-001 artworks (blocker B-1) |

**Conclusion:** items 1–9 do not prevent first-shipment operations. Item 10 is covered by blockers B-1 and B-2. Nothing here relies on a workaround the application cannot support.

### 4.3 Future enhancements (not part of this release)

Invoice generation and shipment export (ARCH-INV-11 candidate), a legacy-stock backfill tool, a PI-size/order-line-size correction tool, returns/exchanges, multi-location stock, advanced reporting, Published/Returned/Order-request movement events.

## 5. Deployment gates — staged release sequence

**Principle:** each step has its own evidence and approval. **A successful deployment never authorizes a data change or a production import.**

### 5.0 Six distinct activities — never merged into one approval

| Activity | Sequence step | What it is | Changes production data? | Needs its own approval |
|---|---|---|---|---|
| **Application deployment** | 6 | Releasing the backend and front-end code (no migration) | **No** (code only) | Yes |
| **Production data audit** | 5 | Read-only SELECTs; classification of findings | **No** (read-only) | Yes (authorization to connect) |
| **Catalog synchronization** | 9 | Inventory Sync Preview then Apply (supported catalog fields only; creates no units) | **Yes** | Yes — per the reconciliation gates G0–G8 |
| **Existing artwork status updates** | 8 | Owner converts reproducible artworks to MADE_TO_ORDER and similar, one artwork at a time, after checking open orders and reservations; **no bulk change** | **Yes** | Yes — each change |
| **SHIP-2026-001 reconciliation** | 10 | Reconcile the **DRAFT** manifest of the preserved shipment with the approved workbook, after verifying its current state | **Yes** | Yes — owner signs the final list |
| **Physical receipt and inspection** | 11 | Status stepping, receipt, and per-piece inspection as the real pieces arrive | **Yes** (unit statuses) | Yes — owner confirms against the physical pieces |

**Approved business decisions** are recorded in the [reconciliation plan §1](ARCH-INV-10-first-shipment-reconciliation-plan.md); they cover the catalog (reproducible → MADE_TO_ORDER, one-of-a-kind individually reviewed, orders/reservations checked first, no bulk changes), physical inventory (workbook is the SHIP-2026-001 reference; Sync handles catalog only; units come only from the shipment workflow; SHIP-2026-001 is preserved) and the Dashboard (public and hidden shown, visibility indicators, publication preserved on saves).

| # | Step | Depends on | Exit evidence | Approval | Rollback |
|---|---|---|---|---|---|
| 1 | **Local development and test evidence** | — | Section 2 complete; documents reviewed; working tree clean | Owner reviews evidence | n/a |
| 2 | **Code review and feature-branch acceptance** | 1 | Diff reviewed (28 files, no migrations); commits accepted; branch merged by the owner's process | Owner / reviewer | Revert the merge |
| 3 | **Staging deployment and validation** | 2 | Deploy to staging; **non-destructive** checks first (admin login, new pages load, availability panel, movement filters); synthetic-data checks only with explicit approval; **no staging data repair** | Owner | Redeploy previous staging build |
| 4 | **Fresh production backup** | 3 | Backup file created, size/readability checked, a restore into a **scratch** database verified; identifier recorded in the release log | Operator + owner | n/a (this is the safety net) |
| 5 | **Read-only production integrity audit** | 4 | Audit plan A0–A13 run inside read-only transactions; results filed; findings classified | Owner reviews | n/a (read-only) |
| 6 | **Production application deployment** | 5 clean or owner-accepted | Deploy backend first, then front end (the new screens call the new routes); no migration runs | Owner | Redeploy the previous backend and front-end builds (no schema change, so a code-only rollback is safe; units/events created by the new code remain valid for old code) |
| 7 | **Read-only production smoke tests** | 6 | Sign-in; public home/art pages load; public artwork count unchanged; admin Dashboard, Shipments, Physical Inventory, Movements, Order Requests open; availability panel loads; **no write is performed**; record counts equal the step-4/5 baseline | Owner reviews | Roll back as in 6 |
| 8 | **Artwork catalog reconciliation** | 7; reconciliation plan steps 1–5 complete | Approved reconciliation report signed row by row; MADE_TO_ORDER decisions made; sizes/status changes done one artwork at a time by the owner | Owner (per change) | Edit back; restore only by owner decision |
| 9 | **Approved Inventory Preview/Apply** | 8, gates G0–G8 | Preview saved with zero errors and matching counts; fresh backup; Apply once; post-apply comparison | Owner present | Restore from the pre-apply backup per the runbook |
| 10 | **Approved SHIP-2026-001 reconciliation** | 9 (and B-1 closed; P-1 workbook mapping completed) | Shipment page procedure (reconciliation plan section 8); A11 matches the spreadsheet; manifest cross-checked with the Excel invoice | Owner signs the final manifest | Draft changes reversible; **Ready to Ship is one-way** |
| 11 | **Physical shipment receipt and inspection** | 10 shipped | Statuses stepped; Delivered received the units; each piece inspected; Available only after inspection; movement history checked | Owner | Unit corrections follow the playbook |
| 12 | **Final business validation** | 11 | Owner confirms: counts match the physical pieces; warnings make sense; first reservations/sales behave as expected; results documented | Owner | n/a |

**Approval points summary:** acceptance of the code (2) · staging go (3) · backup verified (4) · audit reviewed (5) · production deploy (6) · smoke accepted (7) · reconciliation report signed (8) · Preview then Apply (9) · final manifest (10) · receipt/inspection (11) · business sign-off (12).

## 6. Rollback considerations

- **Before any production data change (after step 6, before step 8):** code rollback is **straightforward** — redeploy the prior backend and front-end builds. This release contains **no migration**, so nothing in the database depends on the new code.
- **After catalog or inventory modifications (steps 8–11):** **redeploying older code does not undo data.** Rolling back an Apply, a status or size change, a shipment/manifest change, or unit statuses requires a **separate data-recovery plan**: restore from the pre-change backup (which also discards everything done since) or the targeted edit-back routes in the reconciliation plan. Decide this with the owner **before** each data step, not after a problem.
- **Data written by the new code** (units, movements, reservations) uses the existing schema and remains valid if the code is rolled back.
- **Irreversible points:** Ready to Ship; removal of a draft item (units deleted, history kept); an Apply that replaced images.
- **Movement history is never deleted**, even on removal of draft items.
- Keep the step-4 backup until step 12 is signed off.

## 7. Go / no-go criteria

**Staging may begin now.** The pending revised-workbook mapping (P-1) is **not** required for committing these documents or for staging validation; it is required before production reconciliation.

**Go to production deployment (step 6)** when: step 2 accepted; step 3 passed or waived in writing; step 4 backup verified; step 5 audit filed with no unresolved confirmed defect affecting SHIP-2026-001.
**No-go** if: the audit shows size problems on SHIP-2026-001 artworks that are unresolved; the backup cannot be restored; staging shows a regression; any step requires a data change that has not been approved.

## 8. Further validation proposed (each needs separate approval)

1. **End-to-end lifecycle rehearsal on a disposable scratch database** — **DONE locally in Staging Gate 1 (section 2.5, API-level, 24 tests).** Original proposal: one synthetic shipment taken through every status, receipt, inspection, publication, order, reserve, fulfill and the warnings, through the real screens (closes the gap that no single run covers the full chain).
2. **Staging rehearsal** of reconciliation steps 3–8 with synthetic items.
3. A **shipment/unit transition-map automated test** and basic **HTTP-level smoke tests** (small, no server in tests beyond an in-process app) — improves future regression safety.
4. The **production read-only audit** and **read-only smoke tests** when the owner authorizes them.
