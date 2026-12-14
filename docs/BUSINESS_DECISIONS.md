# Chitrakala Arts — Business Decisions Register

**Authoritative business policy.** Read this file before recommending or changing pricing, inventory, shipment, order-request, availability, About or Contact behaviour. Do not replace a decision here with older documentation; supersede it by adding a new dated entry and keeping the history.

Scope: the ARCH-INV-10 inventory-operations hardening and the customer-readiness work for the first physical shipment (received in the USA). The site is **inquiry-based**: there is no checkout or payment workflow, and a customer inquiry is never a confirmed reservation.

Maintained by the owner (Sanjay Narla). Decisions recorded 2026-11-27 and 2026-11-28 were given in writing in the ARCH-INV-10 working sessions. If a separately prepared copy of this register is supplied, reconcile it with this file and keep this history.

## 1. Current policy at a glance

| ID | Topic | Current rule | Status |
|---|---|---|---|
| D1 | Geographic price display | India: INR. United States: USD. Every other country: USD with a 15% markup, applied once, rounded to the nearest cent (no further psychological rounding). The same price must appear on the artwork page, size selector, request modal, request total and confirmation. | Approved, implemented |
| D1-Q | Exact customer quotes | Every new order-request line preserves the displayed currency, displayed unit price, quantity, quoted line total and the pricing country/basis; the request keeps a total. The server computes the authoritative amounts. Historical rows are unchanged. | Approved, implemented |
| D2 | USD price tiers (supersedes "whole-dollar only") | Base USD below $100: `.99` endings. $100–$499: whole dollars ending in 9. $500 and above: rounded **up** to $50 increments. Always rounded up (never below the calculated USD value), monotonic. Applied only to newly calculated prices and explicitly edited INR prices. | Approved (revised 2026-11-28), implemented |
| D2-M | Artwork-size pricing | Sizes follow the same tiers as artwork-level prices. INR is the source price; size USD is persisted; existing persisted USD is kept unless the INR price is explicitly changed; no silent bulk repricing; legacy sizes keep their published USD until a separately approved reconciliation. | Approved 2026-11-28, implemented (migration pending approval for staging/production) |
| D3 | Cancelled DRAFT shipment | Pending units are archived in the same transaction as the cancellation, with an append-only movement per unit (administrator, reason, time); reason mandatory. | Approved, implemented |
| D3b | Cancelled READY_TO_SHIP shipment | Same rule as D3. If any unit has progressed beyond PENDING_SHIPMENT the automatic cancellation is blocked for explicit review. | Approved 2026-11-28, implemented |
| D4 | Damaged artwork recovery | DAMAGED never returns directly to AVAILABLE. A new documented inspection after the latest damage is required (notes, administrator, time). Unavailable for reservation until recovery completes. Replaces the original W6.7 expectation. | Approved 2026-11-27, implemented |
| D5 | About and Contact | Customer-facing launch requirement: complete, approved About content and real, approved Contact details with a working inquiry form. No placeholder or invented content; no raw technical errors. | Approved; **code done, content open (launch blocker)** |
| D6 | Inventory-aware availability | Public availability reflects eligible physical inventory for the selected artwork and exact size: In Stock (an AVAILABLE unit exists), Made to Order, or Currently Unavailable. | Approved, implemented |
| D6-R | Request Availability | For a currently unavailable artwork or size the customer can submit a clearly labelled availability inquiry. It is not a reservation, changes no inventory, does not imply stock or delivery, and is distinguishable by administrators. | Approved 2026-11-28, implemented |
| I11 | Supplier invoices: customs invoice, manifest and condition of goods (ARCH-INV-11) | A customs invoice must match the shipment's verified manifest exactly (checked by the server at issue); one customs lifecycle per shipment (revisions allowed, no second independent customs invoice, numbers never reused); an issued customs invoice protects its manifest from changes; every internal document says on the page that it is not for customs use, and a partial one says how much it covers; customs use is blocked while missing and damaged pieces cannot be told apart; damage recorded in inventory after arrival is not treated as damage in shipping; internal records need an explicit, audited acknowledgement; blank piece counts are "Not verified"; unprintable text blocks issue and is never replaced. | Approved 2026-12-09 (B1–B6), implemented locally, not released. B4 customs representation awaits a schema decision |
| POS1 | Point-of-sale pricing authority (ARCH-POS-01) | Discounts, price overrides, custom items, artworks without a catalogue price and tax exemption: owner only, enforced by the server. Staff sell at the catalogue price and may add a delivery charge to a sale of goods. | Decided 2026-12-13, custom items and unpriced artwork 2026-12-14, implemented on a branch, not released |
| POS2 | Sales tax authority (ARCH-POS-01) | Only the owner sets up tax locations and rates and makes a sale tax exempt, enforced by the server. No rate or tax rule is built into the software: each rate is entered with its dates and source. A sale without a location and a rate in force cannot be held. | Decided 2026-12-13, implemented on a branch, not released. Rates and rules to be verified with Georgia DOR |
| POS3 | Tax handling at completion and in past sales (ARCH-POS-01) | A rate change never silently alters a held sale: completion stops until the owner accepts the held figures (with a reason). The seller picks the county for a delivery. Past sales with no jurisdiction are flagged for reconciliation. An exempt sale needs a document reference. | Decided 2026-12-13, implemented on a branch, not released. Tax timing, Georgia delivery taxability, rounding and deposit taxation must be verified before release (POS5) |
| POS4 | Payments (ARCH-POS-01) | Cash, Zelle and Chase are recorded and verified; the software moves no money and calls no payment service. Processing fees are estimated only from rates the owner enters; actual fees are kept separately. Cash change is distinct from money owed back. A possible duplicate payment needs the owner's approval, with evidence. The sale cannot be completed while that approval is pending. Only the owner applies a new tax rate to a waiting sale. Recorded money never releases inventory by itself. Deposit taxation follows POS5. | Decided 2026-12-14, implemented on a branch, not released |
| POS5 | Deposit taxation (ARCH-POS-01) | Refundable deposits are a customer liability, taxed when the sale occurs; non-refundable custom deposits are taxed when taken (subject to Georgia DOR); delivery is taxable with taxable artwork; the jurisdiction is where the customer receives the artwork; a forfeited deposit needs the owner's tax review; cash-basis reporting preferred. Full wording in section 3. | Approved for planning 2026-12-14. Verification and resulting corrections are release prerequisites; no unverified deposit tax automation in production |

## 2. Decision history

- **2026-11-27 — D4 approved** (damaged recovery requires a new documented inspection).
- **2026-11-27 — D2 first position:** keep the existing whole-dollar rounding and do not change rounding policy (interim, pending business review).
- **2026-11-28 — D1, D2 (revised), D3, D5, D6 approved.** D2 revised to the tiered psychological policy above, **superseding** the whole-dollar-only position.
- **2026-11-28 — D2-M, D1-Q, D3b, D6-R approved.**
- **2026-11-29 — D6 clarification for the admin screens (no policy change).** The Inventory Availability warnings and the Physical Inventory screen must describe availability **per size**, exactly as the public site does: an artwork with at least one size that has an Available unit is "partly available", never "no available units". Available units that cannot be offered (no size on a sized artwork, a size on an unsized artwork, a made-to-order artwork, an artwork not shown on the website) are labelled as such and are not counted as available for any size. An artwork whose only units have no size is action required, not "never tracked". Made-to-order artworks are not classified. Implemented in `docs/inventory-operations/ARCH-INV-10-gate3a-revised-acceptance-and-retest.md` section 13.
- **2026-11-30 — clarifications from the final Gate 3A remediation (no new owner policy; each records how an existing rule is applied).**
  1. **Shipments.** A CLOSED or CANCELLED shipment is locked as a *record*: its details, manifest and status cannot change. That does **not** lock its physical units: they can still be inspected, damaged, recovered and archived under the inventory rules (D4). A READY_TO_SHIP manifest accepts additions, never removals, and the shipment cannot return to Draft (as already stated in the operations playbook). Moving a shipment into Shipped or Delivered records that date (the date the administrator supplies, otherwise the day the change is saved); a delivery cannot be dated before the shipment; nothing is back-filled on existing records (a blank date is shown as "Not recorded").
  2. **D2-M safeguard.** The bulk "Recalculate All Prices" action **skips every artwork that still has a size without a persisted USD price** (a legacy size is priced from its artwork's stored FX/multiplier, which the bulk action would rewrite). It shows a preview first, and a change larger than 5% on any artwork needs an explicit acknowledgement. Customer quotes are stored values and are never recomputed. Repricing legacy sizes remains subject to the separate owner decision in section 5.
  3. **Pricing country (D1/D1-Q).** The pricing country is the one the customer's browser declares; the server accepts only a two-letter code, computes the quote from it, and ignores every location-style request header. No country detection or mismatch flag exists because no trustworthy independent evidence of location is available in this system; see `docs/inventory-operations/ARCH-INV-10-gate3a-final-report.md` for the limitation and the options.
  4. **About / Contact (D5).** The About page and its art forms exist as real owner-written content in the local development database (updated 2026-02-13); the Gate 3A scratch database had none because it is created schema-only. The Contact record in that database still holds placeholder phone/address values. No content was copied into the repository.

- **2026-11-30 — first-shipment strategy recorded (owner direction; source `docs/CHITRAKALA_SHIPMENT_COST_AND_PRODUCTION_MIGRATION_STRATEGY.md`).** (1) The first shipment has arrived in the USA and its artworks are already in production with prices that already consider shipping: **existing production artwork records, ids, SKUs, sizes, photographs, publication and published INR/USD prices are preserved**; no reimport, no duplicate catalogue or physical records, no bulk repricing, and actual shipping cost is **never** added to an existing price. (2) The first shipment is **reconciled** to existing artwork ids and inventory records by a read-only report first; nothing in production changes without explicit approval, and no shipment, receipt or inspection date is invented. (3) A set sold as one artwork is **one saleable inventory unit**; its number of physical pieces is recorded separately and only feeds shipping-cost allocation. (4) **Actual shipment cost allocation, landed cost, profit/margin reporting and suggested prices are P1 (deferred)**: design recorded in `docs/inventory-operations/P1-shipment-cost-allocation-deferred.md`; not implemented, no migration, separate release authorisation required. Implemented as documentation and a read-only report tool only: `docs/inventory-operations/ARCH-INV-10-first-shipment-reconciliation-addendum.md`, `ARCH-INV-10-gate3b-execution-plan.md`.

- **2026-12-02 — first-arrival reconciliation and cutover decisions (owner, in writing).** (1) Reconcile the **25 unambiguous rows (46 saleable units)** of the accepted V4 worksheet (sha256 `0F4B5AEB…0730`; 26 rows / 47 units / 109 pieces in total). (2) **Timeless Tribal Harmony** (`art-1785182575357-0`) is preserved: not deleted, archived, converted or modified. (3) **Rhythms of Heritage** (`art-1778384480649`) stays under REVIEW; no inventory until its identity versus Timeless Tribal Harmony is resolved. (4) Draft **SHIP-2026-001** and its four pending units stay unchanged until individually reconciled. (5) Arrival dates: **hand-carried 2026-11-07**, **DHL courier 2026-11-09**. (6) **Departure dates are unknown and must not be fabricated**; a cutover date is never recorded for a historical event. This refines the 2026-11-30 shipment clarification ("otherwise the day the change is saved"): for historical entry an unknown date stays blank ("Not recorded"). (7) Contact: show the existing e-mail addresses only; the placeholder phone and address are hidden. (8) Shipment references **SHIP-2026-002** (courier) and **SHIP-2026-003** (hand-carried), subject to uniqueness checks. (9) Claude performs the technical execution after authorisation; the owner verifies Railway/Vercel and approves production writes. (10) Earthy Bloom is published after its inventory is AVAILABLE. (11) Every existing artwork, size, SKU, photograph, price, historical order and shipment is preserved; no dynamic set/individual selling and no landed-cost function in this release. Plan: `Claude-Testing\ARCH-INV-10\Reports\ARCH-INV-10_production_readiness_report_2026-12-02.md`.

- **2026-12-02 — B1 "Departure date unknown" (owner authorised the correction in the local branch; implemented, not yet deployed).** How decision (6) above is applied in the admin workflow:
  1. On the move into **Shipped** the administrator either gives the departure date, leaves it blank for a normal shipment (the day the change is saved is recorded, as before), or ticks **"Departure date unknown"**: the shipped date then stays blank, is shown as **"Not recorded"**, and is never back-filled by later saves. The option is accepted only on that transition and never together with a date. A shipment note line and each unit's SHIPPED movement record who stated it and when.
  2. A **known delivered (arrival) date is accepted after an unknown departure**. When both dates are known the delivery may not precede the departure.
  3. **Historical date versus recording time.** The shipment's *delivered date* is the historical arrival date. A unit's *received date*, every movement time, actor and created/updated time are the **real moment the entry was recorded** and are never backdated. The admin screens show both: "Arrived" (the shipment's delivered date, a calendar date that never shifts with the time zone) and "Receipt recorded". The RECEIVED movement note states the arrival date. No schema change: the arrival date already exists as `shipments.delivered_date`.
  4. **Hand-carried** batches use the carrier field to state the method ("Hand-carried"); no tracking number, courier company, origin, destination or expected date is required or invented. The status chain (Shipped → In Transit → Customs → Delivered) is unchanged.
  Tests: `server/tests/arch_inv10_b1_historical_arrival.test.js`, `src/__tests__/b1HistoricalArrival.test.js`, `e2e/tests/p0_b1_historical_arrival.test.js`.

- **2026-12-03 — rollback and correction policy for inventory records (owner, in writing).**
  1. The targeted-removal rollback **CP4b is permanently withdrawn**: it deleted inventory movement history.
  2. **Shipments, physical inventory units and inventory movements are never deleted** as a rollback or correction. Corrections use the audited workflows:
     - a Draft shipment is cancelled with a reason (D3/D3b);
     - a unit is archived or marked damaged with a reason;
     - a mistyped arrival date is re-saved before the shipment is closed.
  3. RESERVED or SOLD units are not archived until their order relationship has been resolved through the audited order workflow. The application has no transition from those states.
  4. A code rollback must preserve data and respect frontend/backend compatibility (frontend first). It never reverses the schema migration or inventory writes.
  5. A full database restore is a last resort for genuine corruption. It must first account for every change made since the backup.
  6. Any destructive inventory cleanup needs a separate review and its own written approval.

  Procedures: `docs/inventory-operations/ARCH-INV-10-deployment-runbook.md` section 5.

- **2026-12-07 — ARCH-INV-11: supplier invoices and landed cost (owner specification, in writing; implemented locally, not deployed).** Supersedes the 2026-11-30 deferral (4) for cost allocation and landed cost; margin reporting and suggested prices stay deferred.
  1. Invoice, expense, packing and cost information are **records separate from the shipment**. They may be added to a CLOSED shipment and never change a shipment, inventory unit, movement, order or price.
  2. A set sold as one artwork stays **one saleable unit**; its physical pieces are recorded separately and are never assumed.
  3. Supplier values are the actual agreed values. They are **never** copied from website prices, tiered USD prices or customer quotes. Unknown values stay blank.
  4. Money actually paid is kept in its original currency, and counted once: a cost already inside the supplier price is not added again, and an unconfirmed one is not counted.
  5. An issued invoice is **immutable**. Corrections are revisions (internal correction, or supplier-approved amendment with its reference) or voids with a reason; nothing is deleted and numbers are not reused. A new invoice does not amend any customs filing.
  6. Landed cost is internal valuation only. Supplier costs are never shown to the public.
  7. Release (migration, staging, production) needs separate approval. Guide: `docs/inventory-operations/ARCH-INV-11-admin-invoice-guide.md`.

- **2026-12-07 — ARCH-INV-11 pre-PR corrections (owner, in writing, after the independent review).** Refines the entry above.
  1. **Four quantities are kept apart and never equated or overwritten:** shipping packages (parcels on the waybill), merchandise quantity declared in the shipment or customs documents, verified physical artwork pieces, and complete saleable artworks/sets. A difference between declared and verified quantity is a **documentation reconciliation exception** for owner review, not missing inventory.
  2. **Invoice provenance:** a document prepared by the buyer is identified as a buyer-prepared record and never implies supplier authorization or customs acceptance. A supplier-issued or supplier-authorized invoice requires the recorded authorization. Customs use requires the supplier's authorization and complete customs details (HS / HTS code and country of origin per line, packages, gross weight, Incoterms). HS codes are never inferred from artwork categories.
  3. **Invoice numbers:** once issued, a number is never reused for an unrelated invoice, even if voided. Corrections are revisions linked to the original under the same number. Issued and voided documents are preserved. Voiding a revision does not reactivate or invalidate another version.
  4. Amounts are never relabelled into another currency, and an allocated expense is corrected only through an explicit, reasoned correction that withdraws its allocation.
  5. Cost per saleable set is not presented for incomplete sets; the actual costs incurred are preserved.

- **2026-12-08 — ARCH-INV-11 corrections after staging acceptance (owner, in writing).** Condition of goods, languages, voiding drafts. Implemented locally; not released. Details: `docs/inventory-operations/ARCH-INV-11-admin-invoice-guide.md`.
  1. **Customs-use invoices** are not issued while piece counts, damage status or complete-set reconciliation is unresolved or inconsistent; the lines to correct are named. Damaged or incomplete sets are never described as complete. Physically shipped goods are not removed from an invoice because they are damaged: quantities and condition must be documented.
  2. **Internal or buyer-prepared records** may continue only with a clear warning and the administrator's explicit acknowledgement, showing complete, damaged, incomplete and unresolved quantities. The acknowledgement is kept in the audit history.
  3. **Blank piece counts mean "Not verified".** Verification is required again when the relevant quantities change.
  4. **PDF text** is preserved for supported languages and never replaced by "?". Content that cannot be printed blocks issue. Supported: Latin, Greek, Cyrillic, Devanagari and the rupee sign. Customs use needs a recognised country of origin.
  5. **A draft that was never issued can be voided.** Issued numbers, versions, files and history are preserved.
  6. A withdrawn allocation shows its recorded reason, administrator and time; missing reasons are not filled in afterwards.

- **2026-12-09 — ARCH-INV-11 customs-invoice corrections B1–B6 (owner, in writing, after the independent review of the 2026-12-08 corrections).** Implemented locally; not released. They refine or supersede points of the 2026-12-08 entry as stated.
  1. **B1 — manifest match.** A customs-use invoice must match the shipment's verified merchandise manifest: it is refused if it lists an item no longer on the shipment, an item that is not on the shipment, omits a required shipment item, or differs in quantity (including physical pieces or saleable sets). The server checks this at issue. On an internal record the same differences are a warning.
  2. **B2 — one customs lifecycle per shipment.** Revisions inside that lifecycle are allowed. A second independent customs invoice is refused, also when it carries an "additional invoice" reason, and also after the first one was voided or superseded (the history is kept and numbers are never reused). The check runs under the shipment lock, so concurrent issue cannot bypass it. Internal records and attached supplier documents are not affected. *Strict reading chosen by the implementer; the owner may loosen it for a voided customs invoice.*
  3. **B3 — labels in the PDF.** Every generated document that is not a customs invoice states on the page and in the footer of every page: INTERNAL RECORD — NOT FOR CUSTOMS USE. When it covers less than the full shipment it also states: PARTIAL RECORD — DOES NOT COVER THE COMPLETE SHIPMENT, with the covered and total shipment lines and artworks/sets. Where coverage cannot be established, the document says so.
  4. **B4 — missing versus damaged pieces.** The existing packing record counts missing and damaged pieces together, so it cannot show which were shipped. **Supersedes point 1 of 2026-12-08** ("documented damaged sets do not block customs"): until the record separates them, a customs invoice is blocked whenever incomplete, missing or damaged pieces are recorded. Internal records keep the goods with the condition, a prominent warning and the acknowledgement. A change of the record needs a schema change and is **not** implemented; it needs separate approval.
  5. **B5 — shipment condition is not current inventory condition.** Only damage recorded before a unit was first made available counts as relating to arrival; it is reported as "condition when shipped not established" and needs the administrator's explicit verification. Damage in storage after the unit was made available never changes the shipment's declared condition. Inventory statuses and movements are not changed.
  6. **B6 — the manifest cannot change under an issued customs invoice.** While a customs invoice is issued (not void), adding or removing shipment items and changing piece counts or condition records of its lines are refused (HTTP 409); costs, weights and notes stay editable. Voiding the customs invoice releases the protection and the correction is a revision of the same series. A pre-departure customs invoice is allowed once the manifest is verified. **Changes the 2026-11-28 rule that a READY_TO_SHIP manifest accepts additions** for shipments with an issued customs invoice. Cancelling such a shipment is not blocked (open point).
  7. Minor: "UK" is accepted as a country; OFL licence texts are shipped with the bundled fonts.
- **2026-12-13 — ARCH-POS-01: discounts and price overrides are the owner's alone (owner).** **Supersedes** the earlier approved POS default that staff may give a discount with a reason. Only the owner account may discount a sale line, charge other than the catalogue price, price a custom line for a catalogue artwork, or make a sale tax exempt; the server enforces it. Staff may not change a draft the owner has priced, but may hold, complete or cancel it. Staff still enter the price of a line that has no catalogue price (custom work, delivery, an unpriced artwork). Implemented on `feature/ARCH-POS-01-sales`; not released.
- **2026-12-13 — ARCH-POS-01: sales tax configuration and exemptions are the owner's alone (owner).** Only the owner account sets up sales locations and effective-dated rates and makes a sale tax exempt. Staff see where they can sell and today's rate. No Georgia or other rate or rule is assumed by the software; the actual rates, delivery taxability, exemption evidence and rounding must be verified with the Georgia Department of Revenue or the accountant before go-live. Implemented on `feature/ARCH-POS-01-sales`; not released.
- **2026-12-13 — ARCH-POS-01: rate changes, county selection, missing jurisdictions, exemption documents (owner).** If the applicable rate changes before a held sale is completed, it is revalidated and no amount already paid is changed silently. **Which date's rate is legally due remains open for the accountant.** County selection for deliveries stays manual. Past sales with a missing jurisdiction are flagged for tax reconciliation. Exemptions need documentation where applicable, recorded as a simple secure document reference. Georgia delivery taxability, rounding and taxation of deposits stay as verification requirements before release.
- **2026-12-13 — ARCH-POS-01: payments (owner).** Zelle, Chase and cash are recorded and verified, including split payments, deposits and part payments, with references, estimated and actual fees, outstanding balances and overpayments. Approved owner and staff permissions apply, with an audit history. A tax rate change never silently changes a collected amount. Inventory is never released automatically when payment is confirmed or uncertain. No processing fee is built into the software and no external payment API is used. Deposit taxation stays pending the accountant.
- **2026-12-14 — ARCH-POS-01: payment corrections (owner).** Processing fees are estimated automatically from configurable rates per payment method, and actual fees are preserved separately (**supersedes** "no fee calculation"; still no rate built into the software). Tax recalculation stays owner-only and does not alter recorded payments. Cash change is distinguished from overpayments owed to customers. Potentially duplicate payments require owner approval, with supporting evidence and audit history. Tax timing and deposit taxation stay pending the accountant.
- **2026-12-14 — ARCH-POS-01: completion and duplicate approval (owner).** A sale cannot be completed while a duplicate-payment approval is pending. Deposit taxation is an outstanding accountant decision. Fee configuration and duplicate approval screens are carried forward to the mobile sales screen ticket (Jira ARCH-POS-07).
- **2026-12-14 — ARCH-POS-01: custom items are the owner's alone (closes the custom-pricing gap).** A typed custom item could sell a catalogue piece cheaply under another description, so only the owner account adds one. A seller's delivery charge is always described "Delivery" and needs goods on the same sale. **Supersedes**, for custom work only, "Staff still enter the price of a line that has no catalogue price" (2026-12-13). Staff still price delivery; artwork without a catalogue price is in the later entry below. Implemented on `feature/ARCH-POS-01-sales`; not released.
- **2026-12-14 — ARCH-POS-01: approved deposit taxation policy (owner).** Recorded as POS5 and in section 3. **Supersedes** every earlier statement that deposit taxation, tax timing on deposits or any release step waits for an accountant: regulatory points are verified with the Georgia Department of Revenue or against the first Georgia return.
- **2026-12-14 — ARCH-POS-01: artworks without a catalogue price, and cancelled sales (owner).** Only the owner sells an artwork that has no catalogue price; staff cannot bypass catalogue pricing. **Supersedes** "Staff still enter the price of a line that has no catalogue price" (2026-12-13) for artwork; a seller's delivery charge is unchanged. A cancelled sale keeps the record of its artwork; the pieces stay available.

## 3. Details and conventions

### POS5

**Approved Deposit Taxation Policy — December 14, 2026**

- Refundable reservation deposits: customer liability; collect tax when the taxable sale occurs.
- Non-refundable custom artwork deposits: collect applicable tax on the deposit, subject to Georgia DOR confirmation.
- Final payment: collect remaining principal and applicable tax without double taxation.
- Cancelled refundable deposits: refund principal and associated tax.
- Forfeited deposits: owner-reviewed tax adjustment; no automatic reversal.
- Delivery charges: include in the taxable amount for taxable artwork sales.
- Tax jurisdiction: where the customer receives the artwork.
- Cash-basis reporting preferred, subject to confirmation against the first Georgia tax return.

This policy is approved for planning. Regulatory verification and any resulting implementation corrections are release prerequisites, not development blockers. Do not enable unverified deposit tax automation in production. No accountant dependency.

Where the software stands against it (2026-12-14):

| Policy line | What the software does today | Before release |
|---|---|---|
| Refundable reservation deposit | Money is recorded against the sale; no tax is worked out or reported on it. No deposit type and no liability account yet | Verify with Georgia DOR; show the liability in the reporting tickets |
| Non-refundable custom deposit | Not marked as such; no tax is worked out on it. **Not automated, and not to be enabled until verified** | Georgia DOR confirmation, then design and build |
| Final payment | One tax figure per sale, fixed when it is held; payments count against the tax-inclusive total, so it is not taxed twice | Recheck once deposit tax exists |
| Cancelled refundable deposit | All money must be recorded as returned before the sale can be cancelled; no tax was taken apart from it | Recheck once deposit tax exists |
| Forfeited deposit | Cannot be recorded: a sale holding money cannot be cancelled. Nothing reverses automatically | Build the owner-reviewed adjustment |
| Delivery charges | Taxed only where the sales location is set to tax delivery | **Set every location to tax delivery, or have the software enforce it** |
| Where the customer receives it | A delivery needs the destination state and a location in that state; the seller picks the county's location | Verify; decide whether to enforce more |
| Cash-basis reporting | Tax reports are not built yet | Confirm against the first Georgia return |

### D1 / D1-Q
- The country is the customer's pricing country (detected by the site, `?geo=` only for local testing). The server accepts a two-letter country code, computes the quote from the stored base prices and rejects a request whose displayed price disagrees with the server price (HTTP 409 `QUOTE_MISMATCH`).
- International quote = base USD × 1.15, rounded to the nearest cent exactly once. Quoted amounts are stored per line (`quoted_currency`, `quoted_unit_price`, `quoted_line_total`, `quote_country_code`, `quote_basis`) and per request (`quote_country_code`, `quote_currency`, `quote_total`). Base INR/USD snapshots remain.
- A request with lines in different currencies has no request total.

### D2 / D2-M
- Premium increment of $50 is the chosen convention; it is open to final business review but is the current policy.
- There is **no minimum-selling-price** field in the data model. None was invented; the tier function never rounds below the calculated USD value.
- Legacy size prices (rows whose USD is not stored) continue to be derived with the previous whole-dollar rule until a reconciliation is approved. See the migration and reconciliation plan in `docs/inventory-operations/ARCH-INV-10-gate3a-audit-and-fix-plan.md`.

### D3 / D3b
- Applies to DRAFT and READY_TO_SHIP cancellations. It is **not** applied to shipped or delivered shipments.
- No retrospective production-data cleanup is authorized. Historical orphaned units are identified with a read-only query and any repair needs its own approval and backup.

### D5 content still required from the owner (launch blocker)
- About: story, each art form, artist name(s) and biography, process, commitment, story image.
- Contact: public e-mail address(es), phone (or none), postal address and hours (or hidden), social links, the inbox that receives form messages.
- Real e-mail delivery of the contact form and order notifications must be verified in a controlled way at Gate 3B.

### D6 / D6-R
- Public availability is display information only. It never changes an artwork's status or any inventory record. Reservation re-validates stock on the backend.
- An availability inquiry is stored on the normal order-request flow, marked `AVAILABILITY` per line, so no new order lifecycle exists.

## 4. Launch gates (not yet satisfied)

1. Approved About and Contact content.
2. Verified e-mail delivery (contact form and order notifications).
3. Real artwork images and descriptions for every public artwork.
4. First-shipment inventory reconciled (units received, inspected, Available, with sizes) — otherwise public in-stock artworks correctly show "Currently Unavailable".
5. Migration approval and a verified backup before any staging or production schema change.
6. Gate 3B (staging) authorization.

## 5. Implementation and deployment status (2026-11-28)

| Item | State |
|---|---|
| Code | Implemented and committed **locally** on `feature/ARCH-INV-10-inventory-ops-hardening`. Not pushed, not merged, not deployed. |
| Migration | `server/dbMigration/migrate_arch_inv10_customer_pricing.sql` (rollback: `rollback_arch_inv10_customer_pricing.sql`) covers D2-M, D1-Q and D6-R. Tested on a scratch database only. **Not applied to staging or production.** The application works with or without it. |
| Automated tests | Backend 333/333 (serial, scratch DB, with and without the migration), frontend 69/69, production build successful. Automated tests are not a manual acceptance. |
| Manual retest | Not yet performed. Guide: `docs/inventory-operations/ARCH-INV-10-gate3a-revised-acceptance-and-retest.md` (sections 7 to 9). |
| Open business items | About and Contact content, e-mail delivery, real artwork images and descriptions, first-shipment stock reconciliation, approval of the legacy size-price reconciliation (plan sections 10.4 and 10.6). |
| New risk found 2026-11-29 (decision needed before any repricing or "Recalculate") | Existing artworks were priced with multiplier 1.75 but the pricing settings now hold 2.25. Moving legacy sizes onto the tiers at today's settings would raise 79 of 81 sizes by 22–44%; the tier rounding alone changes them by at most about 11%. Proposed default: rounding-only. The "Recalculate USD prices" action would apply the ~29% increase site-wide; do not use it until the owner decides the multiplier policy (plan section 10.6). |
| Safeguard added 2026-11-30 (bulk recalculation) | The bulk recalculation now skips artworks with legacy size prices, previews its effect and needs acknowledgement for a material change (see section 2, 2026-11-30). The reconciliation decision itself is still open. |
| New risk found 2026-11-29 (client-declared pricing country) | The pricing country decides currency and quote and is declared by the browser; the address-bar override is now disabled in production builds, but the server still trusts the declared country. Decision needed: verify it server-side (for example from the IP address) or flag mismatches for review before launch (plan section 10.7). |

## 6. How to change this register

Add a new dated decision (or a dated revision that names the decision it supersedes) in section 2 and update the table in section 1. Do not delete history. Reference the implementing commit or document.
