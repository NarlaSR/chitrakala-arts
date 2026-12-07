# P1 (deferred) — actual shipment cost, landed cost and margin reporting

> **Update 2026-12-07:** cost allocation and landed cost (P1a, P1b and the weight method from P2) are implemented under ARCH-INV-11 on a local branch, not deployed. Margin reporting and suggested prices remain deferred. See [ARCH-INV-11-implementation-tracker.md](ARCH-INV-11-implementation-tracker.md). The text below is the 2026-11-30 record.

**Status: DEFERRED. Not implemented, no migration written, not part of the ARCH-INV-10 release.** Source of the business rules: `docs/CHITRAKALA_SHIPMENT_COST_AND_PRODUCTION_MIGRATION_STRATEGY.md` (owner, 2026-11-30). This page records the intended design so nothing is lost; any implementation and production migration need a **separate release authorisation**, after the first shipment is reconciled and the core operations are live.

## Rules that already bind the current release

* Existing published INR and USD prices **stay unchanged**. Actual shipping cost is **never** added to an existing price (freight may already be inside the FX/multiplier markup, so it would be counted twice).
* A proposed retail price is **advisory and review-only**; it can never update a public price by itself.
* An artwork or set sold as one is **one saleable inventory unit**; the number of **physical pieces** is recorded separately and used only for cost allocation.
* Historical shipment dates are never invented; costs are attached to the reconciled shipment only after core launch.

## Intended model (for the later feature)

| Quantity | Definition |
|---|---|
| Total physical pieces | Σ (saleable quantity × pieces per saleable artwork/set) over the manifest |
| Shipping cost per piece | actual total shipment cost (INR) ÷ total physical pieces |
| Allocated shipping per saleable artwork/set | pieces per set × cost per piece |
| Allocated shipping per manifest line | saleable quantity × allocated cost per set |
| Total landed cost | acquisition/production cost + allocated freight + other **non-duplicated** costs (packaging, insurance, customs not already in the shipment total) |
| Profit / margin | public price and landed cost, with the currency conversion documented |

Worked example (from the strategy): ₹70,000 ÷ 10 pieces = ₹7,000 per piece; sets of 1, 3, 2 and 4 pieces are allocated ₹7,000, ₹21,000, ₹14,000 and ₹28,000, summing exactly to ₹70,000.

Requirements to carry into the design: shipment-level total cost in INR; manifest-line **pieces per set**; the allocation sums **exactly** to the booked total with any rounding remainder assigned deterministically (for example to the largest line, documented); exact costs retained (no premature rounding); landed-cost and margin reports; an optional suggested retail price with a target margin, shown for review only. Optional later enhancement (P2): allocation by weight or volume for materially unequal pieces or dimensional-weight freight.

## What this release does to prepare

Nothing structural. The first-shipment reconciliation list and report already carry `pieces_per_set` (read from the owner's list and totalled, not stored), so the data needed later is captured. No column, table, screen or calculation for costs exists, and none must be added to the release branch.

## Suggested phases (for a later release)

| Phase | Scope |
|---|---|
| P1a | Additive migration: shipment total cost (INR), manifest-line pieces per set, cost-allocation table; tests on a scratch database; allocation function with exact-sum guarantee |
| P1b | Admin entry of actual costs per shipment; allocation preview; landed cost per unit |
| P1c | Landed-cost and margin reports; optional review-only suggested price |
| P2 | Weight/volume allocation; suggested-price workflow |
