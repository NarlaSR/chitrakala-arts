# Chitrakala Arts — First-Shipment Cost Allocation & Production Migration Strategy

**Status:** Business strategy recorded; shipment-cost feature intentionally deferred until core operations are live.  
**Date:** 30 November 2026  
**Business objective:** Launch a dependable India-to-USA shipment, physical-inventory, customer-inquiry, reservation, and fulfillment workflow without disturbing existing production artwork data or published prices.

## 1. Decisions / Guardrails

- **Preserve existing production artwork records**, IDs, SKUs, variants/sizes, images, descriptions, catalog status, and published INR/USD prices. Do not reimport or duplicate catalog records.
- **Preserve existing published prices and customer quotes.** Do not bulk reprice or automatically add actual shipping cost to the existing FX/multiplier price; that could double-count freight already factored into prices.
- **Reconcile the first shipment** to existing artwork IDs and existing inventory records, identify gaps and duplicates before any write, and use verified actual arrival/inspection evidence. Do not invent historical shipment dates.
- **Track actual shipping as a cost**, enabling landed-cost and profit reporting. A proposed retail price is advisory and requires review; it must never silently update the public price.
- **Keep a multi-piece artwork/set as one saleable inventory unit** if it sells as one set. Record the number of physical constituent pieces for shipping allocation separately from saleable quantity.

## 2. Shipment Cost Allocation — Initial Method

Capture the total actual shipping cost in INR at shipment level, then each shipment manifest line's quantity of saleable artworks/sets and number of physical pieces per artwork/set.

**Total physical pieces** = Σ (saleable quantity × pieces per artwork/set)  
**Actual shipping cost per piece** = total shipment cost ÷ total physical pieces  
**Allocated shipping cost per saleable artwork/set** = pieces per artwork/set × cost per physical piece  
**Allocated shipping cost per manifest line** = saleable quantity × allocated cost per artwork/set

**Illustration:** ₹70,000 shipping / 10 physical pieces = ₹7,000 per piece.

| Artwork / saleable set | Physical pieces per set | Saleable sets | Allocated shipping (INR) |
|---|---:|---:|---:|
| A | 1 | 1 | ₹7,000 |
| B | 3 | 1 | ₹21,000 |
| C | 2 | 1 | ₹14,000 |
| D | 4 | 1 | ₹28,000 |
| **Total** | **10** | **4** | **₹70,000** |

*The allocation is an initial business rule. For materially unequal pieces or freight billed by dimensional weight, a later optional weight/volume method can be reviewed. Shipping allocation must sum exactly to the booked total, with any rounding remainder assigned deterministically.*

## 3. Costing vs. Selling Price

| Item | Recommended treatment |
|---|---|
| Artist / acquisition / production cost | Record as a separate cost |
| Allocated actual international shipping | Record against shipment and its saleable units |
| Packaging, insurance, customs and other fees | Track separately where not already included in the actual shipment total |
| **Total landed cost** | Acquisition/production + allocated freight + other nonduplicated costs |
| Current public INR/USD price | **Preserve unchanged** |
| Profit and margin | Report using the public price and total landed cost (with currency conversion documented) |
| Suggested future price | Optional reviewed recommendation, **never** automatic publication |

## 4. Production Rollout — First Shipment

1. **Close Gate 3A technical acceptance:** finish remaining core browser tests for shipment creation through fulfillment and made-to-order inquiry. Keep nonessential shipping-cost functionality out of this release.
2. **Prepare Gate 3B staging:** verified backup, inspect existing content and catalog, rehearse additive migrations and compatibility/rollback, then end-to-end shipment and order smoke tests.
3. **Reconcile existing catalog and first shipment:** map each real artwork/set to the existing artwork record and size, identify already-created physical inventory, determine shipped piece counts, reconcile received/inspected/AVAILABLE/SOLD statuses and historical actions; produce a proposed change report first.
4. **Controlled production launch:** explicit approval, backup, migration, deployment, and smoke testing in safe order; preserve images, About/Contact content, SKUs, published prices and historical quotes.
5. **Record actual shipment costs after core launch:** when the cost-allocation feature is implemented, associate verified costs with the reconciled first shipment, without modifying retail prices.

## 5. Implementation Priorities

| Priority | Scope | Decision |
|---|---|---|
| **P0 — Now** | Stabilize and deploy inventory, shipment, reservations, fulfillment; reconcile first shipment | Release blocker / primary goal |
| **P1 — Next** | Shipment total-cost fields, pieces-per-set, allocation, landed-cost/profit reporting | Design now; implement after stable launch |
| **P2 — Later** | Suggested retail pricing by landed cost and target margin; optional freight allocation by weight/volume | Separate approved enhancement |

## 6. Instructions for Claude Code

**For the active ARCH-INV-10 release:** Use this document as business context only. Do **not** implement shipping-cost allocation, mutate first-shipment production records, bulk reprice, or introduce an extra production migration as part of current Gate 3A/Gate 3B acceptance. Continue testing the complete inventory/shipment/order lifecycle, produce the Gate 3B migration and first-shipment reconciliation plan, and flag blockers only.

**For the later cost-allocation feature:** Design shipment-level total INR cost and manifest-level saleable quantity plus physical-pieces-per-set, allocate cost per physical piece, retain exact costs, avoid double-counting, and provide landed-cost/profit reporting and an optional *review-only* suggested retail price. All implementation and production migration require separate release authorization.

**Next owner action:** Share this document with Claude as deferred business context **alongside or after** the current operational-acceptance instructions; ask Claude to confirm it will not broaden current release scope. Then review Claude's final core-flow test report and approve Gate 3B only after its readiness checklist is satisfied.
