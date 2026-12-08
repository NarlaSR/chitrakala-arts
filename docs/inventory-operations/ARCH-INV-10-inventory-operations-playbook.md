# ARCH-INV-10 — Inventory Operations Playbook

**Audience:** the business owner and anyone acting as site administrator.
**Status:** Describes behavior implemented on branch `feature/ARCH-INV-10-inventory-ops-hardening` (through CP2.6, commit `1b7d605`). It is written from the code and the recorded test evidence. **Where this branch has not been deployed yet, the behavior described here is what will be live after the approved release** (see the [deployment checklist](ARCH-INV-10-release-readiness-and-deployment-checklist.md)).
**Companions:** [One-page owner checklist](ARCH-INV-10-owner-checklist.md) · [First-shipment reconciliation plan](ARCH-INV-10-first-shipment-reconciliation-plan.md) · [Production size-integrity audit plan](ARCH-INV-10-production-size-integrity-audit-plan.md)
**Background architecture:** [ARCH-INV-02C shipment lifecycle](../inventory-architecture/ARCH-INV-02C-shipment-receiving-lifecycle-admin-workflow.md), [ARCH-INV-02D reservation rules](../inventory-architecture/ARCH-INV-02D-order-request-inventory-reservation-rules.md). Where those design documents and this playbook differ, this playbook (derived from the implemented code) is correct.

**Approved business decisions reflected here** (full list in the [reconciliation plan §1](ARCH-INV-10-first-shipment-reconciliation-plan.md)): reproducible artworks become **MADE_TO_ORDER**; **one-of-a-kind** artworks are reviewed individually; **existing orders and reservations are checked before any status change** and there are **no bulk status changes**; catalog ids, SKUs, images and size ids are preserved; the revised workbook is the **SHIP-2026-001** reference (its mapping is **pending**); Inventory Sync handles supported catalog fields only and **never creates units**; physical pieces are managed through Shipments and Physical Inventory; SHIP-2026-001 is preserved and only its DRAFT manifest reconciled; the Dashboard shows **public and hidden** artworks with visibility indicators and preserves publication on saves. All of these are **approved**.

---

## 1. Purpose and responsibilities

The system exists so the owner can answer four questions with confidence:

1. **What is listed on the website?** (the catalog)
2. **Which real pieces exist, where are they, and what condition are they in?** (physical inventory)
3. **What has been promised to customers or sold?** (reservations and sales)
4. **What happened, when, and who did it?** (the movement history)

| Role | Responsibility |
|---|---|
| **Owner / administrator** | Approves catalog changes, publication, imports, shipment contents, inspection results, reservations and sales. Every status change in this system is a deliberate human action. |
| **The application** | Enforces the rules (valid transitions, size matching, safe saves), records every unit event, and *warns* — it never publishes, unpublishes, sells or re-prices on its own. |
| **Chitrakala Sanskriti (India shipper)** | Supplies the packing list and commercial invoice outside the application (see Appendix B). |
| **Receiving side (USA)** | Confirms the physical pieces on arrival; the administrator records receipt and inspection. |

## 2. Catalog versus physical inventory

| | **Catalog artwork** | **Physical inventory unit** |
|---|---|---|
| What it is | The listing: title, description, images, prices, sizes, category | One real, countable object |
| Where managed | Dashboard, Review Queue, Inventory Sync | Shipments (creation) and the Shipment page (condition and status) |
| Exists for every artwork? | Yes | **No** — only artworks that have been added to a shipment have units |
| Controls the public site? | Yes (status + "Show on website") | **No** — units never publish or unpublish anything |

**Important consequences**

- Many older artworks have **no units**. The Dashboard lists these as **"Not yet tracked"** (informational). Their absence from inventory is normal and is not an error.
- An artwork can be public and **In Stock** with zero available units. The system tells you ("Action required") but does not change the listing.
- A unit can exist for an artwork that is still hidden (for example, pieces still in transit).
- **Units are created only by adding an artwork to a shipment.** There is no separate "add stock" screen and no bulk backfill for older artworks (see section 11).

### 2.1 In Stock versus Made to Order — keep them separate

| | **IN_STOCK** | **MADE_TO_ORDER** |
|---|---|---|
| Meaning | You hold (or are shipping) specific pieces | You can make another when asked |
| Needs physical units? | **Yes** — each order line must be matched to a reserved unit before it can be fulfilled | **No** |
| Publishing safeguard | If you publish with no inspected/available unit, the system **warns** (409) and you must consciously override | **No inventory check** |
| Dashboard availability warnings | **Yes** (public In Stock only) | **Never flagged** |
| Order line fulfillment | Reserve a unit → fulfill → unit becomes SOLD | Fulfill directly; no unit involved |
| One-of-a-kind artworks | Correct choice | **Never** convert a one-of-a-kind piece |

The type of an order line is **fixed when the customer's request is created** (`snapshot_availability`). If you later change an artwork from In Stock to Made to Order, open requests that were created while it was In Stock **still need a reserved unit** to be fulfilled. Check open requests before converting.

## 3. Admin navigation

Sign in at `/ckk-secure-admin`. The Dashboard header links to everything below.

| Screen | Address | Use it for |
|---|---|---|
| Dashboard | `/ckk-secure-admin/dashboard` | Add/edit artworks (all artworks, public and hidden — hidden ones show a grey **Hidden** badge), pricing, the **Inventory Availability** warnings panel |
| Inventory Sync | `…/inventory-sync` | Spreadsheet **Preview** and **Apply** of catalog information |
| Review Queue | `…/review-queue` | Imported or hidden artworks: edit details, publish (with inventory override), mark Out of Stock or Archived |
| Order Requests | `…/order-requests` | Customer requests: status, reserve, release, fulfill, cancel |
| Shipments | `…/shipments`, `…/shipments/create`, `…/shipments/:id` | Create shipments, add/remove items, change status, receive and inspect units |
| Physical Inventory | `…/physical-inventory` | Every unit, filter by status, links to its shipment and history, the full warnings panel |
| Inventory Movements | `…/inventory-movements` | The permanent event log with filters |
| Site Settings | `…/settings` | FX rate, multiplier, **Recalculate prices**, maintenance mode |

## 4. Catalog and size management

### 4.1 Adding and editing artworks

- **Dashboard → Add/Edit.** A new artwork starts **hidden**. The Dashboard form requires at least one size and price for a *new* artwork.
- **Show on website** is an explicit choice. Opening an artwork shows its **current** state; saving without touching the box keeps it. (This was a defect before CP2.6: the Dashboard loaded the public list, which hides this flag, and a plain save hid the artwork. The Dashboard now loads the authenticated admin records.)
- **Two gates make an artwork public:** its status must be **In Stock** or **Made to Order**, **and** "Show on website" must be on.
- **SKU:** generated automatically the first time an artwork is saved as public/orderable, if its category has an approved ArtCode (`CKS-YYYY-CODE-NNNNN`). Once assigned it never changes. Hidden artworks have no SKU yet, so shipment lists show "—" for them.
- **Legacy "Quantity"** (Review Queue) is **read-only and not authoritative**; it is not stock. Physical inventory is the stock record.

### 4.2 Sizes and prices

- Each size has a **stable internal id**. Inventory, shipment items and order lines point at that id, so ids are preserved on every save:
  - unchanged sizes keep their id;
  - changing a size's **price** updates it in place;
  - **renaming** a size keeps its id (the Dashboard sends the id back);
  - **adding** a size adds a new id;
  - a size can be **removed only if nothing uses it**. Otherwise the save is refused with a message such as *Cannot remove "24x36 in" (1 inventory unit(s), 1 shipment item(s), 1 order item(s)) …* and **nothing else on that save is changed**.
- Duplicate size names within one artwork (ignoring capital letters and extra spaces) are rejected.
- An artwork **without** sizes **stays without sizes** when saved. The free-text "dimensions" field is only a description; it never becomes a size. Add sizes deliberately with **+ Add Size/Price**.
- Review Queue saves do not send sizes, so they **leave sizes untouched**.
- **Inventory Sync never creates or edits sizes.**

### 4.3 Inventory Sync (spreadsheet)

What it does and does not do (from the implemented code; the field-by-field CREATE/UPDATE matrix is in the [reconciliation plan §2.1](ARCH-INV-10-first-shipment-reconciliation-plan.md)):

| | Behavior |
|---|---|
| Flow | **Preview** (read-only) → read every row → **Apply** (one all-or-nothing transaction; any error row blocks the whole batch) |
| Row actions | `CREATE`, `UPDATE`, `NO_CHANGE` (from the **Action** column; matching is **not** by SKU) |
| CREATE | New artwork, **always `NEEDS_REVIEW` and hidden**, internal id `art-<timestamp>-<n>`, **no SKU** (generated later), no sizes. A CREATE row that already has a SKU or an Existing Artwork ID is flagged **REVIEW** and is **skipped** |
| UPDATE | Needs the **Existing Artwork ID**. Preview checks the id exists; **Apply does not re-check**, so always Preview first. Patches only: quantity (legacy), INR price, USD price (recalculated from the current rate/multiplier), and — only if provided — description, dimensions, materials, image file name, notes |
| Never changed by Apply | id, SKU, title, category, status, publication, featured, sizes |
| Careful | The workbook **Notes** column is written to both the artwork's **notes** and **description**. If an uploaded image file name matches an uploaded file, the artwork's image is replaced. Updating a **public** artwork's price takes effect on the site immediately |
| Columns read but not applied | Inventory Status, show_on_website, featured, size label |

**Approval:** treat every Apply as an owner-approved production change (backup first, Preview reviewed row by row). See the reconciliation plan for the gates.

### 4.4 Price recalculation (Site Settings → Recalculate prices)

- Recomputes **USD price = INR ÷ FX rate × multiplier** for **every** artwork that has an INR price, using the current Site Settings.
- Changes **only** the USD price, the stored FX rate and multiplier, and the "updated" time. Sizes, images, status, SKU, visibility and all inventory links are untouched, and it is all-or-nothing.
- **It overwrites any USD price you set manually for an individual artwork.** Use it deliberately.
- Per-size USD prices are not stored; they are derived from each size's INR price at display time.

## 5. Shipments

### 5.1 Lifecycle

```
DRAFT ──► READY_TO_SHIP ──► SHIPPED ──► IN_TRANSIT ──► CUSTOMS ──► DELIVERED ──► CLOSED
  │  └─────────────────────────┘ (DRAFT may go straight to SHIPPED)
  └─► CANCELLED   (from DRAFT or READY_TO_SHIP only)
```

| Status | What you may do | What the system does |
|---|---|---|
| **DRAFT** | Add items, **remove items**, edit | — |
| **READY_TO_SHIP** | Add items. **You can no longer remove items, and cannot go back to Draft** | — |
| **SHIPPED** | Carrier name is **required** when you set this (for a hand-carried batch write the method, e.g. "Hand-carried"; no tracking number is needed). Shipped date: give it, leave it blank (today is recorded), or tick **"Departure date unknown"** (B1, 2026-12-02) — the date then stays blank and is shown as "Not recorded" | Every unit still `PENDING_SHIPMENT` becomes `IN_TRANSIT` and a **SHIPPED** movement is recorded (only on the actual change, not on re-saves). With "Departure date unknown" the shipment notes and each SHIPPED movement record who stated it and when |
| **IN_TRANSIT**, **CUSTOMS** | Informational. You must pass through both, in order, to reach Delivered | — |
| **DELIVERED** | Optional delivered date = the **arrival date** (may be a past date; accepted after an unknown departure; never before a known departure) | Every unit still `IN_TRANSIT` becomes `RECEIVED`, with a received date (**the moment the receipt is recorded**, never backdated), and a **RECEIVED** movement noting the arrival date is recorded. Screens show "Arrived" (the shipment's delivered date) and "Receipt recorded" separately |
| **CLOSED** | — | Allowed by the server after Delivered, but **not offered in the Shipments screen today** |
| **CANCELLED** | — | **Units are not changed.** Remove draft items *before* cancelling, or the `PENDING_SHIPMENT` units remain in the inventory list |

Rules enforced by the server (a wrong choice gives *Cannot transition shipment from X to Y*):

- Status moves **forward one step at a time** after shipping: `SHIPPED → IN_TRANSIT → CUSTOMS → DELIVERED`. You cannot jump from Shipped straight to Delivered.
- Items can be **added** only while **Draft or Ready to Ship**, and **removed** only while **Draft**.
- **Tracking number and ship date are displayed but cannot be typed into the screen** (the server accepts them; no form sends them). **Shipment notes can be entered only when the shipment is created**, not edited afterwards. Keep tracking number, ship date and invoice number in your Excel invoice and your own records; the application has no field for them.
- Every unit created from a shipment is labelled with the source **"India - Artist Studio"**, whatever you typed as the shipment's source location.

### 5.2 Adding items (building the manifest)

1. Open the shipment → **Add Artwork to Shipment**.
2. **Search by title or SKU** and pick the artwork. (The internal id is never shown or typed. Archived and sold artworks are hidden unless you tick **Include archived and sold artworks**.)
3. **Size:** if the artwork has sizes, you **must** choose one. If it has none, the form says size is not required. The server enforces this even if the form is bypassed (an artwork with sizes and no size is refused; a size from another artwork is refused; a size on an unsized artwork is refused).
4. **Quantity** 1–100. The same artwork **and size** cannot be added twice to one shipment (*already in the shipment*) — change nothing and add it once with the right quantity.
5. Saving creates **one physical unit per piece** (status `PENDING_SHIPMENT`) and a **CREATED** movement for each, all in one step. A failed add creates nothing.
6. **Manifest** shows title, SKU (or —), size (or *Not applicable*; amber *Not specified* marks an older item recorded without a size on a sized artwork), quantity, notes.

**Removing a draft item** deletes its units. The CREATED movements remain as permanent history and appear in Inventory Movements as **"Unit removed — historical event"**.

### 5.3 Checking the manifest (do this before Ready to Ship)

Compare against your packing list and invoice: **title, size, quantity, and total pieces**. Remember SKUs may be blank. After *Ready to Ship* the list can only grow.

## 6. Inspection and inventory statuses

### 6.1 Unit statuses

| Status | Meaning | Counts as sellable? |
|---|---|---|
| PENDING_SHIPMENT | In a shipment that has not left | No |
| IN_TRANSIT | Shipped | No |
| RECEIVED | Arrived, not yet checked | No |
| INSPECTION_REQUIRED | Flagged for a closer look | No |
| INSPECTED | Checked and fine | No — still needs **Mark Available** |
| **AVAILABLE** | Ready to be reserved for a customer | **Yes** |
| RESERVED | Held for a confirmed order line | No |
| SOLD | Fulfilled | No (final) |
| DAMAGED | Damaged (a note is required) | No |
| ARCHIVED | Retired from tracking | No (final) |

### 6.2 Allowed manual changes (Shipment page, per unit)

| From | You can set |
|---|---|
| IN_TRANSIT | RECEIVED |
| RECEIVED | INSPECTION_REQUIRED, INSPECTED, DAMAGED, ARCHIVED |
| INSPECTION_REQUIRED | INSPECTED, DAMAGED, ARCHIVED |
| INSPECTED | **AVAILABLE**, DAMAGED, ARCHIVED |
| AVAILABLE | DAMAGED, ARCHIVED |
| DAMAGED | **AVAILABLE** (recovered), ARCHIVED |
| PENDING_SHIPMENT, RESERVED, SOLD, ARCHIVED | nothing by hand (reservation and sale are done from Order Requests; Pending moves with the shipment) |

Per-unit buttons exist **only on the Shipment page**; the Physical Inventory page is read-only for status (it links to the shipment).

**Making stock available:** *Mark Inspected → Mark Available.* An AVAILABLE unit **does not publish anything**. Publishing is a separate decision (section 7).

## 7. Publication safeguards

- Publishing means: status **In Stock** or **Made to Order** **and** **Show on website**.
- **In Stock safeguard (ARCH-INV-07):** when a save or status change would make an artwork *newly* public as In Stock and it has **no INSPECTED or AVAILABLE unit**, the server refuses with a warning that explains the situation (no records / still pending / in transit / arrived but not inspected / damaged / archived). Already-public artworks are not re-warned on later saves.
- **Override:** only from the **Review Queue** ("publish anyway"). The Dashboard shows the warning text and tells you to use the Review Queue. An override is an owner decision and should be rare.
- **Made to Order** is not checked.
- The Dashboard **never changes visibility unless you tick or untick the box**. An omitted or blank visibility value is treated as "keep", never as "hidden"; an invalid value is rejected.
- Nothing publishes or unpublishes an artwork automatically — not receiving stock, not selling out, not recalculating prices.

## 8. Orders, reservation and sale

### 8.1 Customer request (public site)

- The customer submits a request (not a payment). Each line must name a **valid public artwork**; if the artwork has sizes the customer **must choose one** (the site's size drop-down always sends it). An invalid request is rejected with a clear message and **creates nothing**.
- During maintenance mode requests are refused.
- The line records, as it was at request time: artwork, size, title, SKU, size label, prices and **whether it was In Stock or Made to Order**.

### 8.2 Request statuses

`NEW`, `REVIEWING`, `QUOTE_SENT`, `CONFIRMED`, `CANCELLED`, `FULFILLED`. You may move among the first four in any order. `CANCELLED` and `FULFILLED` are **final**.

### 8.3 Reserve and release

- **Reserve** (Order Requests → expand the request → *Reserve Inventory*): the request must be **CONFIRMED**; the unit must be **AVAILABLE**, for the **same artwork**, and the **same size**; one unit per order line; a unit cannot serve two lines.
- **Size-less matching is refused on artworks that have sizes.** If a line and a unit both have no size but the artwork has sizes, the system answers *…the correct size cannot be confirmed…* (409) and reserves nothing. Resolve the size first (section 10).
- A line's **quantity above 1** still reserves **one** unit; the public site always sends 1.
- **Release** returns the unit to AVAILABLE (any time before fulfillment).
- **Cancelling** a request releases all its reservations at once (all-or-nothing).

### 8.4 Fulfill (and SOLD)

- The request must be **CONFIRMED**. **Every In Stock line must have a reserved unit.** Made to Order lines need none. A line of unknown type blocks fulfillment until reviewed.
- Fulfillment is **all-or-nothing**: reserved units become **SOLD**, a **SOLD** movement is written for each, and the request becomes **FULFILLED** — or nothing changes.
- The artwork stays listed **In Stock** even if that was its last unit. Watch the Dashboard warning, then change the artwork yourself (Review Queue → **OOS**) if you wish.

## 9. Warnings and the audit trail

### 9.1 Inventory Availability (Dashboard and Physical Inventory)

Only **public In Stock** artworks are examined. Made to Order, Needs Review and hidden artworks are never flagged.

| Tier | Meaning | Look like |
|---|---|---|
| **Action required (Depleted)** | The artwork (or a particular size) has been tracked before but has **no AVAILABLE unit now**. The likely cause is shown: all reserved, sold out, damaged, archived, only inbound, or history only | Red; per size when the artwork has sizes — one size being available does **not** cover another |
| **Not yet tracked (Untracked)** | No unit history at all — typical for older catalog items | Grey, collapsed, informational |
| Note: *units recorded without a size* | An artwork now has sizes but some units have none; those cannot be reserved for a sized order | Amber note |

Warnings reflect the current state each time the page loads or **Refresh** is pressed. Releasing a reservation or recovering a damaged unit clears the warning. The warnings are **read-only**: they change nothing.

### 9.2 Inventory Movements (the audit trail)

- Permanent, append-only log. Filter by **artwork** (search by title/SKU), **event type**, **unit number**, **date range**; "Load more" pages through long histories. Filters are applied before paging, so old events are never hidden by newer ones.
- Each row: when, event, artwork/SKU, size, unit, quantity change, what it relates to (shipment reference or order request), notes, **who** did it.
- **Events actually recorded:** Unit created, Shipped, Received, Inspected, Adjusted (used for "needs inspection" and "available" changes, with a note), Damaged, Archived, Reserved, Reservation released, Sold.
- **Defined but never recorded:** Published, Returned, Order request created. There is no returns or exchange workflow.
- Events whose unit was later removed show **"Unit removed — historical event"**; their shipment reference is kept. Nothing invents a unit for them.

## 10. Common messages and what to do

| What you see | What it means | What to do |
|---|---|---|
| *This artwork has size variants (…). A size is required.* | Adding a sized artwork to a shipment without a size | Pick a size |
| *Cannot remove "…": still referenced by inventory, shipments or orders.* | You deleted a size that stock or an order uses | Keep the size (or resolve those records with the owner) |
| *This artwork (and size) is already in the shipment* | Same artwork+size added twice | Don't add it again; the quantity is on the existing line |
| *Cannot add items to a shipment with status …* | Shipment has left or is closed | Items can only be added in Draft/Ready to Ship |
| *Items can only be removed from DRAFT shipments* | Shipment is Ready to Ship or later | Cannot remove; ask before proceeding |
| *carrier is required when marking shipment SHIPPED* | No carrier name | Type the carrier |
| *Cannot transition shipment from X to Y* | Skipped a step | Move forward one step at a time |
| *Cannot transition physical inventory from X to Y* | Not an allowed unit change | See table 6.2 |
| *condition_notes is required…* | Marking DAMAGED without a note | Add the note |
| Publishing warning (409) *No physical inventory records… / in transit / not yet inspected…* | In Stock artwork would go public with nothing inspected or available | Inspect and mark Available first; or, as a deliberate decision, override in the Review Queue |
| *…correct size cannot be confirmed…* (reserve) / *…size being sold cannot be confirmed…* (fulfill) | A sized artwork with a unit or order line that has no size recorded | Do **not** guess. Ask the owner; see the size audit plan. A draft shipment item can be removed and re-added with the right size. A customer's request with no size can be cancelled and re-submitted |
| *Physical inventory unit is not available* | Unit is reserved/sold/damaged etc. | Pick another unit |
| *IN_STOCK item … no reserved physical inventory unit* | Trying to fulfill without reserving | Reserve a unit for the line |
| *Cannot change the status of a FULFILLED/CANCELLED order* | Final status | None — create a new request if needed |
| *sizes is not valid JSON* / *show_on_website must be true or false* | A direct (non-screen) request was malformed | Use the screens; report if it appeared in normal use |

## 11. Known limitations (as implemented today)

These are not hidden defects; plan around them.

1. **No tool to create units outside a shipment, and a catalog import never creates units.** Older artworks (about 38 public In Stock listings, as last verified — historical) have none. **Approved direction:** reproducible ones become **Made to Order**; one-of-a-kind ones are **reviewed individually**. A one-of-a-kind piece can be fulfilled as In Stock only once it has a unit, and the only supported route is recording it through a shipment, which needs the owner's explicit approval per piece (reconciliation plan 5.6).
2. **Ready to Ship is one-way**; items can be removed only in Draft.
3. **Shipment statuses go step by step**, and **Closed** cannot be chosen in the screen.
4. **Tracking number and ship date have no input field, and shipment notes cannot be edited after creation.**
5. **A unit's size and an order line's size cannot be edited** in the screens. Correcting one needs removing and re-adding a draft item, cancelling/re-submitting a request, or an approved data repair.
6. **Cancelling a shipment does not touch its units.** *Caution:* the units created for a cancelled shipment stay **Pending Shipment** (they do not disappear and are not archived). Do not cancel a shipment expecting its stock records to be cleaned up; check Physical Inventory afterwards and ask before cancelling.
7. **One unit is reserved per order line** (the public site always requests 1).
8. **Artwork creation is not one atomic step.** A database failure at exactly the wrong moment could leave a new artwork without its sizes (it would be hidden).
9. **Direct reload of the Dashboard** returns you to the sign-in page even though you are still signed in; open pages through the menu or sign in again.
10. **Admin header buttons do not wrap** on narrow screens.
11. Sold-out artworks **stay In Stock** until you change them.
12. **Removing an item from a Draft shipment deletes its pieces, but the history stays.** The permanent Inventory Movements log keeps the "created" entries, shown as not linked to a piece. This is expected and nothing is lost; do not be alarmed by unlinked "created" rows after you remove a Draft item. Removal is not possible after Ready to Ship.
13. **Production data from before the size fix may have missing size links**; see the [audit plan](ARCH-INV-10-production-size-integrity-audit-plan.md). The four artworks in SHIP-2026-001 had no sizes when last checked.

## 12. Data-integrity safeguards (what protects you)

- Every inventory change is a **transaction**: it fully happens or does not happen.
- Valid **status transitions** are enforced for shipments and units on the server.
- **Size ids are stable** across saves; sizes in use cannot be deleted; a rejected save changes nothing.
- **Order requests are validated on the server** (artwork public, size valid for that artwork) and are never partially saved.
- **Reservation, release, cancel and fulfill** keep a fixed locking order and re-check state inside the transaction.
- **The movement log is append-only**; screens cannot edit or delete it.
- **Warnings are read-only** and cannot change inventory, artworks, or orders.
- **Price recalculation is targeted** and transactional.
- All admin actions require sign-in (administrator token, valid 24 hours).

## 13. Procedures that need explicit owner approval

- Inventory Sync **Apply** (and the Preview review that precedes it).
- Setting a shipment **Ready to Ship** or **Cancelled**.
- Any **publish-anyway override**.
- Converting an artwork to **Made to Order**, or marking one **Out of Stock / Archived**.
- **Recalculating prices** (it overwrites manual USD prices).
- Any change made directly in the database (data repair, backfill, SKU assignment), and any use of production.
- Releasing code to production.

## Appendix A — Quick reference: who can change what

| Thing | Where | Automatic changes? |
|---|---|---|
| Artwork status / visibility | Dashboard, Review Queue | **Never** |
| Artwork sizes and prices | Dashboard | Never (price recalculation changes USD only, on request) |
| Shipment status | Shipment page | Moves units (Shipped → In Transit; Delivered → Received) |
| Unit status | Shipment page; Order Requests (reserve/release/fulfill/cancel) | Reserve/release/sold only as described |
| Movement history | — | Written automatically; never edited |

## Appendix B — Commercial invoice workflow assessment (no invoice generation exists)

> **Update 2026-12-07 (ARCH-INV-11, not yet deployed):** invoice generation and landed cost have been implemented on a local branch. The operating guide is [ARCH-INV-11-admin-invoice-guide.md](ARCH-INV-11-admin-invoice-guide.md). The assessment below describes the process until that release.

**Current process (as described by the owner, not documented in this repository):** Chitrakala Sanskriti prepares a **standalone Excel commercial invoice** for each shipment to **Sainar Ventures Group LLC**. The repository contains **no invoice documentation or invoice code**; this appendix therefore states what the application records and what it does not, so the owner can cross-check. Nothing here implements or changes invoicing.

### B.1 What the application already records for a shipment

| Information | Recorded? | Where | Notes |
|---|---|---|---|
| Shipment reference (e.g. SHIP-2026-001) | Yes | Shipment | Unique |
| Source and destination text | Yes | Shipment | Free text; SHIP-2026-001 was created as *Chitrakala Sanskriti / India* → *Sainar Chitrakala Ventures / USA* |
| Expected ship date | Yes | Shipment | |
| Carrier | Yes | Entered when setting **Shipped** | Required |
| Shipped (departure) date | Optional | When setting **Shipped** | Blank = today, unless "Departure date unknown" is ticked (then "Not recorded") |
| Delivered date | Optional | When setting **Delivered** | The historical arrival date; shown per unit as "Arrived" |
| Status history of each piece | Yes | Inventory Movements | Who/when for create, ship, receive, inspect |
| Contents: artwork title, **size label**, **quantity**, item notes | Yes | Shipment manifest | SKU shown only if the artwork has one (hidden artworks usually do not) |
| Artwork descriptive data (description, dimensions, materials) | Yes | Catalog | Descriptive, **not** customs-validated |
| Free-text notes (e.g. customs reference) | Yes | Shipment notes | |

### B.2 What must still be entered in the Excel invoice (not stored by the application)

Invoice number and date; exporter and importer **legal names, addresses and tax identifiers**; **declared export value per item and in total, and its currency**; unit of measure; HS/tariff classification; country of origin wording; **gross/net weight, package count and dimensions**; Incoterms and payment terms; signatory. The shipment's **tracking number and ship date** also have **no input field** today.

### B.3 Do not assume retail prices equal declared values

The catalog stores **retail** INR/USD prices (USD is derived from INR with an FX rate and multiplier). Those are selling prices for the website and **must not be copied automatically as export-invoice values**. The declared value is a business and customs decision made outside this application.

### B.4 Manual cross-checks the owner should perform

1. Before **Ready to Ship**: the shipment's **titles, sizes and quantities** equal the Excel invoice lines and the physical packing list; total pieces match.
2. Entity names: the invoice uses the legal name *Sainar Ventures Group LLC*, while the application labels the destination *Sainar Chitrakala Ventures / USA* — confirm which text belongs on each document.
3. Keep the **invoice number, tracking number and ship date** in the Excel invoice and your own records. (Shipment notes can be typed only when the shipment is created, so they cannot be updated later.)
4. Items without a SKU are identified by **title and size** — use that as the cross-check key.
5. On **Delivered**, reconcile received pieces against the invoice before marking units Available.
6. Do not change the manifest after the invoice is issued; if it must change, update both and note why.

### B.5 Gaps suitable for a later invoice-automation ticket (proposed ARCH-INV-11)

Tracking-number and ship-date inputs; an exportable shipment manifest (title, size, quantity); an owner-entered **declared value** per line with currency (never defaulted from retail price); invoice number sequence and storage; weights/packages and HS codes; locking the manifest once shipped; a printable/Excel/PDF invoice generated from entered values; an invoice-to-manifest reconciliation check.
