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

## 3. Details and conventions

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
