# First-shipment reconciliation — addendum of 2026-11-30 (the shipment has arrived)

**Type: plan, a checklist and a read-only report tool. Nothing in this document has been executed; no production record was read, created, changed or removed.** It updates [the reconciliation plan](ARCH-INV-10-first-shipment-reconciliation-plan.md), which was written while SHIP-2026-001 was still a draft. Business direction: `docs/CHITRAKALA_SHIPMENT_COST_AND_PRODUCTION_MIGRATION_STRATEGY.md` (recorded in `docs/BUSINESS_DECISIONS.md`, 2026-11-30).

## 1. What has changed, and what has not

| Then (plan, August) | Now (owner, 2026-11-30) |
|---|---|
| SHIP-2026-001 a DRAFT with four pieces | The first shipment has **arrived in the USA**; its artworks are **already entered in production** with prices calculated by the existing method (shipping considered) |
| Production code level pre-ARCH-INV-10 | Unchanged: this release is not deployed yet |
| Real production state **unknown** | **Still unknown to this repository.** Nothing was read from production. The report below is how the real state is established, read-only |

**Fixed rules (unchanged and reinforced):** preserve every existing artwork record (ids, SKUs, categories, descriptions, sizes, photographs, publication, **published INR and USD prices**); never create a duplicate artwork or physical unit; never invent a shipment, receipt or inspection date; never reprice; every correction is a separately approved owner action made through the normal screens, not by editing the database.

## 2. Saleable units versus physical pieces

* A **saleable unit** is what a customer can ask for: one artwork, or one **set sold as one artwork**. Inventory counts, reservations and sales use saleable units. A three-piece set sold as one is **one** unit.
* **Physical pieces per set** is a separate number used only for the future shipping-cost allocation (P1). The application does not store it today; the received list carries it so the information is not lost, and the report totals it.
* Example: set B has 3 pieces, quantity 1 → 1 inventory unit, 3 physical pieces.

## 3. Step A — prepare the received list (owner, outside the system)

Copy `server\scripts\reconciliation\first_shipment_input_template.csv` and replace the example rows with **one row per saleable artwork (and size) that physically arrived**:

| Column | Meaning | Rule |
|---|---|---|
| `artwork_id` | The **existing** production artwork id | Preferred key. Copy it from the Dashboard; never invent one |
| `sku` | The existing SKU | Used only when `artwork_id` is blank; never typed from memory |
| `title` | The title | A **lead only**: a title match is reported for review and is never enough to act on |
| `size_label` | An existing size of that artwork | Required when the artwork has sizes; a size that does not exist is **never created or renamed** by reconciliation |
| `saleable_qty` | Saleable artworks/sets received | Whole number ≥ 1 |
| `pieces_per_set` | Physical pieces in one set | Information for P1; not stored |
| `shipment_ref` | The shipment it arrived in (e.g. `SHIP-2026-001`) | Optional |
| `known_status` | What you know it to be physically (e.g. `RECEIVED`, `INSPECTED`, `AVAILABLE`) | Optional; only compared with the recorded status |
| `notes` | Anything useful | Free text |

For each row also write down (it appears in the report): existing SKU and size, existing physical records, the shipment and its real status, the real inspection/availability state, and any duplicate or missing record you already suspect.

## 4. Step B — run the report (read-only), gate A5 of the Gate 3B plan

The tool is `server\scripts\reconciliation\first_shipment_report.js`. It connects only through the `PG*` environment variables, forces a **read-only session**, issues only `SELECT`s, **refuses to run unless `--confirm-target` equals the database it actually reached**, writes only two report files (CSV and Markdown) and prints no credential. Its behaviour is covered by `server/tests/gate3i_first_shipment_report.test.js` (every outcome, no change to the database, wrong target refused, no credential in the output).

Commands and the production connection pattern are in [Gate 3B plan, step 9](ARCH-INV-10-gate3b-execution-plan.md); run it first against **staging** or a restored backup if you want to rehearse.

## 5. Step C — read the report

Each received line gets exactly one **outcome**; **all are proposals**:

| Outcome | Meaning | Typical next step (after your approval) |
|---|---|---|
| **KEEP** | The record already matches what arrived (right artwork, size and number of active units; the status agrees with what you reported) | Nothing |
| **ADD_UNITS** | Fewer units are recorded than arrived (or none) | Record the missing units through the **shipment workflow** (section 6) |
| **REVIEW** | Anything unclear: no/ambiguous match, title-only match, missing or unknown size, bad quantity, more units than arrived (possible duplicates), a status that differs from your report, a made-to-order artwork | You decide, line by line; nothing is guessed |

The report also lists database-wide **duplicate-prevention and integrity checks**: duplicate artwork titles (possible duplicate catalogue records), units whose shipment has no matching manifest line, manifest lines whose quantity differs from their active units, units without a size on a sized artwork (never offered to customers), units carrying a size on an artwork that has none, public artworks without a SKU (generated by the application on the next save, never typed), **artworks that already have active units but are not in your list**, and every shipment with its status, dates ("Not recorded" when blank) and unit statuses.

**Duplicate-prevention rules, in order:** (1) never add units for a line whose outcome is not ADD_UNITS; (2) never add units for an artwork the report shows as REVIEW; (3) for ADD_UNITS add only the **difference** the report states; (4) after every addition re-run the report: the line must become KEEP; (5) never create an artwork: a received piece with no catalogue match stays REVIEW.

## 6. Step D — how an approved correction is made (not before approval)

The application creates physical units **only** through the shipment workflow; nothing here edits the database. Which route applies depends on what the report shows about SHIP-2026-001:

| Situation | Safe route |
|---|---|
| **A. SHIP-2026-001 is still DRAFT** and its manifest equals the received list | Do not touch the manifest. Advance the shipment through its statuses, entering the **real shipped date** and the **real delivered date** in the date fields (both can be supplied; before this release they could not). Units become RECEIVED when the shipment is Delivered |
| **B. DRAFT, manifest differs** | Follow section 8 of the original plan (add first, then remove only owner-confirmed items; check open orders first), then route A |
| **C. Already advanced (Ready to Ship or later) and a piece is missing** | The manifest cannot be edited after Ready to Ship except by adding items. If the missing piece belongs to a shipment that is already Delivered or Closed, do **not** reopen it: record the piece on a clearly named supplement shipment (for example `SHIP-2026-001-ADD`, with the reason in its notes) and enter its real dates. Owner decision per case |
| **D. Units already recorded for these artworks** (entered earlier, no shipment, or in another shipment) | **KEEP**; bring them to their true status through inspection only. Do not add duplicates |
| **E. More units than arrived** | REVIEW. Investigate; a unit that should not exist is **archived** (a recorded, attributed action), never deleted; a unit with history is never recreated |

After receipt: **inspect each piece individually**, make it AVAILABLE only if it passed inspection (damaged pieces follow the documented recovery rule), then publish. Publication shows a warning for artworks with no inspected unit; do not override it for stock you do not hold.

### Recording date versus event date (known limit)

The application stamps a receipt or inspection with the **day it is recorded**, and the movement history records the administrator and time. Only the **shipped** and **delivered** dates of a shipment can be entered as real past dates. If a piece was physically inspected earlier, record the inspection when it is actually (re)done, or accept that the record says "recorded on" the day you enter it; do not try to fake an earlier date. A "record an earlier event date" feature is **not** part of this release; whether it is needed is an owner decision (see the operational acceptance report).

## 7. What has been proposed and what has been executed

| Item | State |
|---|---|
| This plan, the input template, the report tool and its tests | **Done** (local, tested on a scratch database with synthetic data) |
| Read of any production or staging data | **Not done** |
| Any production correction (units, statuses, dates, shipments, artworks, prices, images, orders) | **Not done, not approved** |
| The reconciliation report for the real shipment | **Not produced**: it needs the received list and read-only access, both separately authorised |

## 8. Owner checklist (per saleable artwork)

| ☐ | Artwork id / SKU | Size | Saleable qty | Pieces per set | Existing units (report) | Shipment and real status | Real inspection / availability | Duplicate or missing? | Approved correction |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |

Sign-off: the owner initials each line of the report (KEEP, ADD_UNITS count, or the REVIEW decision) before any correction is made, and again after the post-correction report shows every line as KEEP.
