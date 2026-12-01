# ARCH-INV-10 — Final operational acceptance report (2026-11-30)

Branch `feature/ARCH-INV-10-inventory-ops-hardening`, local commits only: **nothing pushed, merged or deployed; no staging or production access; no real e-mail sent; no price, artwork, shipment or inventory record changed anywhere.** Builds on [the Gate 3A final report](ARCH-INV-10-gate3a-final-report.md).

## A. Final operational test results

All browser tests drive the real screens against a **disposable scratch environment** (database `chitrakala_scratch_e2e`, removed afterwards) with synthetic data; `node e2e\run-all.js` resets it and runs everything in about 9 minutes.

**A.1 Shipment creation → completed sale** (`e2e/tests/p0_shipment_to_sale.test.js`, 9/9 pass). Created through the form, then, on a new shipment with a sized artwork (Small ×2, Large ×1) and an unsized artwork (×1):

| Stage | Verified |
|---|---|
| Create | Shipment DRAFT, exactly one with that reference |
| Add artworks | A sized artwork **without a size is refused with no manifest row, unit or movement**; quantities become exactly 4 units; every manifest line equals its units; one CREATED movement per unit; the same artwork + size again is refused (409) |
| Invalid steps | DRAFT→DELIVERED, SHIPPED without a carrier, cancel without a reason, impossible date, unknown status: all refused with the exact message and **the whole database snapshot unchanged**; a cancellation blocked by a progressed unit **rolls back completely** (pending unit not archived, shipment still DRAFT) |
| Lifecycle | READY_TO_SHIP → SHIPPED (screen refuses without a carrier; real shipped date stored) → IN_TRANSIT → CUSTOMS → DELIVERED (real delivered date stored; a delivery before the shipment is refused); units follow: IN_TRANSIT then RECEIVED with a received date; one CREATED/SHIPPED/RECEIVED movement per unit |
| Inspect and availability | Each unit inspected and the eligible ones made AVAILABLE through the shipment screen; the Large unit stays INSPECTED (not offerable); a second "Mark Available" is refused |
| Publish | No override needed; SKU generated; the public site shows Small In Stock and Large Unavailable |
| Customer request | Public page → cart → confirmation; stored quote equals what was shown; **no reservation**, no unit changed |
| Reserve and fulfil | Only the two Small units are offered; the reserved one becomes SOLD, order FULFILLED; the audit trail of the sold unit is in order (CREATED, SHIPPED, RECEIVED, INSPECTED, availability, RESERVED, SOLD) with an actor on every movement |
| Integrity | Still exactly 4 units, statuses {2 AVAILABLE, 1 INSPECTED, 1 SOLD}, one shipment, no duplicate or missing movement; the public site still shows Small In Stock (one left); the Physical Inventory screen's chips add up |

**A.2 Made-to-order inquiry** (`p0_mto_and_compat.test.js`, 3 inquiries + 1 fulfilment): unsized made-to-order, sized made-to-order **with** an available unit, and sized made-to-order with **no** unit. Each: the public page says Made to Order for every size (stock is irrelevant), price and currency (USD + 15%) agree on page, size selector, cart and confirmation; the stored line is `MADE_TO_ORDER`/`ORDER` with the exact quote; **no unit is created, reserved or changed** (whole-table fingerprint before/after); the administrator sees it labelled made to order with the stored quote. A confirmed made-to-order order offers reservation only as optional and can be fulfilled without touching any unit.

**A.3 Compatibility** (same file): an **older order** (no quote, no recorded inquiry type, no availability snapshot) and an order whose **artwork was later deleted** both open; the older line shows "Not recorded (older request)" and never "in stock"; the deleted-artwork order shows what was requested and, **after a defect found here was fixed**, explains that the artwork is no longer in the catalogue (it previously blamed a missing size); fulfilment without a reserved unit is refused with no change; both can still be cancelled; the list endpoint still returns them.

**A.4 Defects found by these tests (fixed)**

| ID | Defect | Fix |
|---|---|---|
| OP-1 | The shipment screen kept offering a delivered-date field after the shipment was already Delivered | Shown only when moving into Delivered |
| OP-2 | For an order whose artwork was deleted, the reservation panel said "the line has no size recorded" | Says the artwork is no longer in the catalogue (frontend test added) |

**A.5 Remaining items of the Gate 3A acceptance matrix:** the rows previously "not tested" for the shipment create form and the made-to-order request are now **A (automated)**. Legacy order shapes and deleted-artwork references are now **A**. Still **not verified**: order lines whose *size* was deleted while the artwork remains (cannot occur: referenced sizes cannot be removed), and everything that needs real e-mail, real images, staging or production.

### Test totals

| Check | Result |
|---|---|
| Backend, serial, throwaway scratch database, migration applied | **362 / 362 pass** |
| Backend, same suite, migration **not** applied | **362 / 362 pass** |
| Frontend (jest) | **117 / 117** (one test added this round), production build **compiles** |
| Browser, fresh environment, one command | **142 / 142 pass (by file: F 10, currency 5, H responsive 95, admin 14, P0 shipment-to-sale 9, P0 made-to-order and compatibility 5, orders 3, login limiter 1)** |
| Read-only SQL packs for Gate 3B (preflight, fingerprint) | Run on a scratch database: **write nothing**; the fingerprint is **identical before the customer-pricing migration, after it, and after its rollback**; a write attempt in the read-only session is refused by the server |
| Reconciliation report tool | 4 tests: every outcome, database unchanged, wrong target refused, no credential in output |

Screenshots: `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\Evidence\Chitrakala_Gate3A_Automated_Evidence_2026-11-30\` (`P0-lifecycle`, `P0-made-to-order`, `P0-compat` added).

## B. Gate 3A verdict: **PASS** for the technical and operational scope; the release is **not yet customer-ready**

Evidence: every lifecycle, made-to-order and compatibility workflow in the brief passes in the browser with data checks, invalid steps change nothing, the totals above pass, and two real defects the new tests exposed are fixed. **Remaining blockers are not code:** (1) the owner's real About text/photograph confirmed (and production verified), (2) approved Contact details (the dev placeholder phone would be published), (3) real e-mail delivery verified on staging, (4) real artwork images and descriptions, (5) the first-shipment reconciliation report produced from real data and signed, (6) the legacy size-price decision (nothing is repriced meanwhile), (7) approval of the migration with a verified backup, (8) the Gate 3B staging validation itself. None of these can be closed locally.

## C. Production preservation strategy

* **What cannot change by design in this release:** no code path writes an existing artwork's price, id, SKU, size, image or description except an explicit admin edit; saving without changes is proven to change nothing; the bulk recalculation skips legacy-size artworks and needs preview + acknowledgement; customer quotes and order snapshots are stored values; the migration is additive (no DROP/DELETE/UPDATE; existing sizes keep a NULL persisted USD, which is what preserves their published price).
* **How it will be proven, not assumed:** `server/scripts/gate3b/preservation_fingerprint.sql` (read-only) returns an MD5 per area: artworks including image bytes, prices and SKUs; sizes; shipments; units; movements; orders and lines; About, art forms, Contact; pricing settings. It is run before and after the migration and after deployment: **any difference is a stop**. Tested: identical across migration and rollback.
* **Safety nets:** a verified backup restored into a scratch database and fingerprint-matched before any write; read-only sessions enforced by the server; wrong-target refusal in the report tool; code rollback needs no schema change.
* **Historical orders** are untouched (older lines display "Not recorded (older request)"); **photographs** are covered by the image-byte hash; **About/Contact** by their fingerprints (their content is verified by you on staging, step 8 of the plan).

## D. First-shipment reconciliation

Delivered: [the addendum](ARCH-INV-10-first-shipment-reconciliation-addendum.md) (what changed, saleable unit vs physical pieces, the received-list template, outcome meanings, duplicate-prevention rules, the safe route for each situation of SHIP-2026-001, the "recorded on" date limit, sign-off checklist) and the **read-only report tool** `server\scripts\reconciliation\first_shipment_report.js` with template and tests. For each received line it maps to the **existing** artwork id/SKU (title alone is only a lead), checks the size, lists existing units by status and shipment, compares with the received quantity and your reported status, and proposes **KEEP / ADD_UNITS / REVIEW**; it also reports duplicate titles, orphan or mismatched manifest lines, size-less units, unlisted stock and every shipment with its dates ("Not recorded" when blank).

| Proposed | Executed |
|---|---|
| Everything the report would propose, once run on real data | **Nothing.** No production or staging data was read, created, changed or removed; no date or history invented |

## E. Gate 3B execution plan

[`ARCH-INV-10-gate3b-execution-plan.md`](ARCH-INV-10-gate3b-execution-plan.md): 15 ordered steps with exact PowerShell commands, where each runs, **[R]** read-only versus **[W]** write, eight approval gates (A0–A7), the two read-only SQL packs, staging backup and **restore proof**, staging migration with fingerprint comparison, staging lifecycle checklist with synthetic `GATE3B-TEST` records, About/Contact/real e-mail verification, read-only production audit and report, production backup, migration, deployment order (migration → backend → frontend, auto-deploy disabled while doing it), smoke tests, per-step corrections, rollback criteria and a rollback table.

## F. Deferred features (P1)

Actual shipment cost allocation, pieces-per-set storage, landed cost, profit/margin reporting and suggested prices are recorded as **P1** in [`P1-shipment-cost-allocation-deferred.md`](P1-shipment-cost-allocation-deferred.md) and in the decision register. **Nothing was implemented, no migration was added.** The strategy document is saved in `docs/`.

## G. Exact next action for the owner

1. **Approve starting Gate 3B (gate A0)** by telling me to proceed, or run step 2 of the plan yourself: the read-only staging preflight (`server\scripts\gate3b\preflight_readonly.sql`). It is safe: the session is forced read-only and the output contains only counts and metadata.
2. In parallel, **prepare the received list** for the first shipment from the template (artwork id, size, saleable quantity, pieces per set). That is the only input the reconciliation report needs.
3. **Two decisions only you can make** (neither blocks starting staging): (a) the approved About text/photo and Contact details, and (b) whether "recorded on the day entered" is acceptable for receipt and inspection dates of the shipment that already arrived (recommended: yes; a back-dating feature would widen this release).
