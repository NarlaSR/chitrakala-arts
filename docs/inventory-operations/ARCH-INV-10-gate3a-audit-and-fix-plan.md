# ARCH-INV-10 Gate 3A — Audit and Prioritized Fix Plan

**Date:** 2026-11-27 · **Branch:** `feature/ARCH-INV-10-inventory-ops-hardening` (8 commits ahead of `origin/main`, unmerged)
**Status (updated 2026-11-28; see §8, §9 and §10; policy register: docs/BUSINESS_DECISIONS.md):** remediation implemented and committed locally in 4 commits (`7090b18`, `a6a3a97`, `1d5de37`, `02292e3`). Nothing pushed, merged or deployed. See §8 for what was done, what is deferred and the decisions still open. Sections 0–7 below are the original audit and are kept for history.
**Source of findings:** Gate 3A closeout (PARTIAL verdict). Root causes below come from reading the code; none has been reproduced yet. Reproduction is part of each fix's first step, against a disposable `chitrakala_scratch_*` database only.

## 0. Gaps in the inputs

| Item | Finding |
|---|---|
| `UI-WALKTHROUGH.md` | **Now provided** and used as the reference. Location: `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\Evidence\Chitrakala_Gate3A_Evidence_Backup_2026-11-27\UI-WALKTHROUGH.md` (outside the repo). §0.1 reconciles this plan against it. |
| `FIXTURE-PLAN.md` | **Not available.** Fixture facts (for example whether G3R-02's damaged unit has an inspection date) stay unverified and are marked as such. |
| Gate 3A runner and scratch DB | Not touched, as instructed. |
| Capture-utility worktree (`tool/gate3-capture-utility`) | Not used or merged. I listed its folder once to look for the missing docs. It contains no walkthrough docs. |
| W8.14 backend 409 | The closeout marks it "unverified". Automated tests `arch_inv09_fulfillment.test.js` C1–C4 already assert HTTP 409 `ORDER_ALREADY_TERMINAL` for FULFILLED and CANCELLED orders. The server is correct. The defect is UI only. |

## 0.1 Reconciliation against the original `UI-WALKTHROUGH.md`

Original test IDs are unchanged. The walkthrough changes several conclusions in the first draft of this plan:

| Topic | What the walkthrough says | Effect on the plan |
|---|---|---|
| **Pricing "W4"** | Walkthrough **W4 is "Publication and inventory availability warnings"**, not pricing. The closeout filed the pricing issue under "W4" because it showed up during W4 saves. The best-matching step is **W4.9** ("Save G3R-13 without changes … nothing else changes"). W3.2 (size price edit) and W4.6/4.7 (saves that publish) are other places it can appear. | Renamed C2 to "observed during W4 saves; fails W4.9's 'nothing else changes'". Retest W4.9, W3.2, W4.6, W4.7. |
| **W6.7 expectation** | Walkthrough expects "**Allowed** (DAMAGED → AVAILABLE); G3R-02 now has 3 AVAILABLE". | My recommended rule (D4) **changes that expected result** for any damaged unit without an inspection date. Whether G3R-02's unit has one is unknown without `FIXTURE-PLAN.md`. If D4 is approved, W6.7's expectation must be revised in the walkthrough after the code is stable, with original IDs kept. |
| **W5.14** | Expected result is "handled as the app defines — **record actual**". | Not a failed test. It is an observation that leads to a design decision (D3). |
| **W2.5 and W10.4** | Expected: "Page opens normally (**availability warnings are admin-only**)". Both passed as written. | The "Available" label on sold-out or unsized-stock items is **not a test failure**. It is a product enhancement and a deliberate design boundary. C8 is downgraded from P1 to P2 and D6 is reframed (see C8). |
| **W7.3 (230 vs 232)** | Expected "Exactly **230** ADJUSTED". But W6.3 (Mark Inspected → Mark Available) and W6.7 run **before** W7 and each Mark Available writes an `ADJUSTED` movement (`dbQueries.js:1863-1869`). | The walkthrough's own expectation is internally inconsistent. Probable explanation of the 2 extra rows: W6.3 on the walkthrough units. This is a **documentation defect**, not an application defect. Confirm by listing the two newest ADJUSTED rows (unit ids and notes "Status changed from … to AVAILABLE"). |
| **W2.3** | Expects "Missing images show a **placeholder**, not a crash". | The placeholder file does not exist, so this expectation was **not truly met**. Raised from P2 enhancement to a confirmed defect under W2.3 (see §3). |
| **W8.14** | Expects "Refused: already terminal (HTTP 409)". | The server does refuse (and tests C1–C4 cover it). The UI gives no visible refusal. This is the UI defect C6. |
| **W5.12** | Expects Closed with no further changes offered. | Confirmed **FAIL** (C3). |
| **W10.1** | Expects currency to follow the forced US setting. | Page itself passed. The modal and confirmation failure is a supplemental cross-flow check and is **not part of any original W-ID**. Keep it labelled as supplemental. |
| **W10.6** | Expects About and Contact to "open without error". | About failed that expectation. Cause is likely a missing scratch fixture (C7). Contact opened but shows no channels. |
| **W11.1 / W11.3** | Expect **401**. | Response body was `Access token required`. The exact status code was not captured. Check in DevTools or by script at Gate 3B. |
| **Token message** | Closeout files the unclear expired-token message under W4. | It belongs with W1 and W11.4 (login and token). Not W4. |

## 1. Why W5.12 escaped automated tests

`arch_inv10_shipment_lifecycle.test.js` only asserts that early `CLOSED` is rejected (lines 196 and 238). **No test asserts that DELIVERED → CLOSED succeeds.** The server allows it (`SHIPMENT_TRANSITION_MAP`, `server/server.js:2472`). The UI dropdown omits it.

## 2. Critical issues

### P0 — fix before any real data is entered

**C1. Currency inconsistency in request modal and confirmation (W9.1/W9.3/W10.1 cross-flow)** — *confirmed defect*
- **Root cause:** `formatItemPrice` in `src/components/RequestCartModal.js:10-14` and `src/pages/RequestConfirmation.js:10-14` always prefers INR (`price_inr != null` first). Neither reads `CurrencyContext`. A US customer sees ₹ in the cart and confirmation. This is **not** an artifact of the `?geo=` override.
- **Related:** the `ArtDetails.js` size `<select>` (lines 219–221) omits the 15% international markup that the size list above it applies. Any non-IN/US country would see two different prices on one page.
- **Fix:** one shared helper in `src/utils/priceUtils.js` (`getPriceForCountry` already exists) used by the artwork page, modal and confirmation. Both prices are already snapshotted (`snapshot_price_inr`, `snapshot_price_usd`), so **no DB change and no recalculation of historical orders**.
- **Acceptance:** US → `$` everywhere, IN → `₹` everywhere. Other countries → same marked-up USD on page, select, modal and confirmation. Stored snapshots unchanged. Admin and owner email stay INR.
- **Effort:** 3 h. **Decision D1** (§6).
- **Retest:** W9.1, W9.3, W10.1 plus the supplemental cart check.

**C2. USD price changes when an artwork is saved with unchanged INR (observed in W4 saves; fails W4.9 "nothing else changes")** — *confirmed by code; reproduction pending*
- **Root cause (two parts):**
  1. `PUT /api/artworks/:id` (`server/server.js:815-825`) recomputes `price_usd`, `fx_rate_used` and `multiplier_used` from **current** settings whenever `req.body.price !== undefined`. The admin form always sends `price` (`AdminDashboard.js:253`). Every save therefore reprices USD. Size USD prices are derived at read time from the artwork's `fx_rate_used`/`multiplier_used` (`dbQueries.js:253-258`), so all sizes shift as well.
  2. The admin preview formula (`AdminDashboard.js:154-176`, `.99/.49` endings, comment "match backend") differs from the server's `psychologicalRound`, which is just `Math.round` (`server/priceUtils.js:18-20`). The admin sees `$44.99`. The server stores `$45`. This matches the observed `$25 → $44.99` and `$26 → $46`.
- **Fix:** recompute only if the incoming INR differs numerically from the stored `price_inr`. Otherwise preserve `price_usd`, `fx_rate_used` and `multiplier_used`. Make the preview call the same rounding as the server. Intentional changes keep working via bulk Recalculate and per-artwork "Adjust USD".
- **Acceptance:** saving with INR unchanged leaves USD and the size USD list byte-identical. Changing INR recomputes. Preview equals the stored value.
- **Effort:** 4 h. **Decision D2.**
- **Retest:** W4.9, W4.6, W4.7 and W3.2 (steps that save an artwork).

### P1 — fix before Gate 3B

**C3. Shipment DELIVERED → CLOSED unavailable (W5.12), CLOSED shows "Draft" (W5.13)** — *confirmed defect, UI only*
- **Root cause:** `UPDATABLE_STATUSES` in `src/pages/AdminShipmentDetail.js:30-32` omits `CLOSED`. The dropdown also lists every status regardless of the current one. For a CLOSED shipment the `<select>` value matches no option, so the browser shows the first option, "Draft".
- **Fix:** derive dropdown options from the same transition map as the server (expose it from the API or mirror it, with a test that the two agree). Show terminal shipments (CLOSED, CANCELLED) as a read-only badge with no form.
- **Acceptance:** DELIVERED offers Closed. CLOSED and CANCELLED show no editable control. Forward-only rules are unchanged. New server test: DELIVERED → CLOSED returns 200.
- **Effort:** 1.5 h. **Retest:** W5.12, W5.13.

**C4. Cancelled DRAFT shipment leaves PENDING_SHIPMENT units (W5.14)** — *documented behavior with a real integrity side effect*
- **Root cause:** `updateShipmentAdmin` does nothing on CANCELLED. Lifecycle test 18 asserts "cancel does not touch units". Those units cannot move, because `PI_TRANSITION_MAP[PENDING_SHIPMENT]` is empty. Items cannot be removed once the shipment is cancelled. Yet `inventoryAvailability.js:25` counts PENDING_SHIPMENT as **inbound**, so the stock alerts can report phantom inbound stock for a shipment that will never arrive.
- **Fix (recommended, Decision D3):** on DRAFT/READY_TO_SHIP → CANCELLED, in the same transaction, move that shipment's PENDING_SHIPMENT units to ARCHIVED. Write one `ARCHIVED` movement per unit with the note "Shipment cancelled". Manifest rows stay, so traceability is kept.
- **Acceptance:** no PENDING_SHIPMENT units remain on a cancelled shipment. Movements are append-only and complete. Alerts ignore the cancelled units. A read-only check query (provided at retest time) shows whether production has any such orphans.
- **Effort:** 4 h including updating test 18. **Retest:** W5.14, then W7.3 baseline.

**C5. DAMAGED → AVAILABLE with no inspection (W6.7)** — *safety gap, policy decision needed*
- **Root cause:** `PI_TRANSITION_MAP.DAMAGED` allows `AVAILABLE` directly (`dbQueries.js:1856`). The server does not check `inspected_date` and does not require a note for the restore. The UI shows "Mark Available" unconditionally. A unit damaged straight after RECEIVED could be sold without ever being inspected.
- **Fix (recommended, Decision D4):**
  - If `inspected_date IS NULL`: DAMAGED → AVAILABLE returns 400 `INSPECTION_REQUIRED`. Allow DAMAGED → INSPECTION_REQUIRED so the normal inspect-then-available path applies.
  - If an inspection date exists: DAMAGED → AVAILABLE requires a non-empty resolution note. The movement notes record the prior status and the note.
- **Acceptance:** uninspected damaged units cannot reach AVAILABLE. Inspected units can, with a note and an audit movement. The UI hides or explains unavailable actions.
- **Effort:** 3.5 h. **Retest:** W6.5, W6.6, W6.7 (executed for the first time).
- **Walkthrough conflict:** original W6.7 expects DAMAGED → AVAILABLE to be allowed. D4 would change that expectation (see §0.1).
- **Note on W7.3 (232 vs 230):** `_piMovementType` records AVAILABLE and INSPECTION_REQUIRED as `ADJUSTED` (`dbQueries.js:1863-1869`). W6.3 runs before W7.3 and creates ADJUSTED rows, so the walkthrough's "exactly 230" cannot hold after W6. Document 232 as the revised baseline once the two rows are identified. It is not an application defect.

**C6. Order terminal-status controls are misleading (W8.14, W5.13 for orders)** — *confirmed UI defect; backend correct*
- **Root cause:** `AdminOrderRequests.js:372-386` renders the status dropdown for every order, excluding FULFILLED from its options. A FULFILLED order's value matches no option, so the select shows the first option ("New"). CANCELLED orders keep the control too. The server correctly returns 409. The result appears only as a transient flash message that is easy to miss.
- **Fix:** for FULFILLED/CANCELLED, replace the control with a read-only badge and note ("Final — cannot be changed"). Show server errors inline and persistently near the control.
- **Acceptance:** no editable status control on terminal orders. A rejected change shows a visible persistent message. Existing 409 tests keep passing.
- **Effort:** 2.5 h. **Retest:** W8.13, W8.14.

**C7. About page "Unable to load" (W10.6)** — *scratch-fixture cause likely; graceful-handling defect confirmed*
- **Root cause:** `getAbout()` returns `null` when the `about` row (id=1) is missing (`dbQueries.js:543`). The API answers 404. `About.js` shows one generic message. The row is seeded only by `migrate.js`, not by `initializeDatabase`. A scratch DB built from a schema-only copy has no row. Contact info is similarly unconfigured, which explains the empty contact methods.
- **Production risk:** ISYNC-12 listed "About page loads" as a smoke check. Prove production is fine with a **read-only** `GET /api/about` at Gate 3B. Do not assume.
- **Fix:** (a) the Gate 3A runner fixture should seed About and Contact (runner-side, not in this repo). (b) The public page distinguishes 404 from network failure and shows friendly copy. (c) Do not seed default content into production init.
- **Effort:** 2 h. **Decision D5.** **Retest:** W10.6.

**C8. Public "Available" label with no eligible stock (W2.5/W10.4)** — *P2 product enhancement, not a test failure*. The original walkthrough expects only that these pages "open normally" and states availability warnings are admin-only. Treat any change as a deliberate product decision, not a bug fix.
- **Root cause:** `ArtDetails.js:128-132` shows "Available" for any status other than MADE_TO_ORDER. The public API exposes no stock data by design (WEB-PUB-01). Catalog status IN_STOCK is synchronized with real inventory only through the admin alerts panel (CP2 DEPLETED/UNTRACKED).
- **Options (D6):** (1) copy-only change now, for example "Available to request", with the admin alert as the control (1 h). (2) Add a public per-size `orderable` boolean derived from AVAILABLE count (about 8 h, with a privacy review). I recommend option 1 now and option 2 as a post-launch enhancement.
- **Retest:** W2.5, W10.4.

## 3. Other findings classified

| Closeout item | Class | Note |
|---|---|---|
| W8.8/W8.9 zero-candidate message | **Confirmed defect (P2)** | Static text at `AdminOrderRequests.js:508`. The real cause can be a NULL or missing size. Tailor the message from the API's reason. 1.5 h. |
| W8.2/W8.15 Reserve button on made-to-order or deleted-artwork items | **Confirmed UI inconsistency (P2)** | The button shows for any CONFIRMED, unreserved item with no made-to-order check. Verify what the reserve endpoint does for MADE_TO_ORDER before deciding to hide it. 1.5 h. |
| W2.3 / W10 missing-image placeholder | **Confirmed defect (P2)**; original W2.3 expects "a placeholder, not a crash" | `ArtDetails.js:81` falls back to `/assets/images/placeholder.jpg`, which **does not exist** in `public/assets/images`. Any production artwork without an image shows a broken image. Add a neutral placeholder and a size cap. 1.5 h. |
| W10 header horizontal scrollbar | **Suspected (P2)** | `fix/isync11-public-nav-overflow` (c30d265) is already in this lineage. Check whether this is a viewport-specific regression. 1 h. |
| W5.7 no confirm on draft item removal | Enhancement (P2) | 0.5 h. |
| W5.10 shipped date blank | Enhancement (P2) | Prefill today, editable, audited. 1.5 h. |
| W5.11 reverse transitions rejected | **Intended** | Forward-only is by design. Add a separate audited admin-correction workflow later. About 6 h, its own ticket. |
| W7.2 "more available" shortcut | Enhancement | 1 h. |
| W7.4 unit filter | **Intended / exists** | Not an issue. Add a drill-down link from the inventory page (enhancement, 1 h). |
| W7.6 HTML entities in error text | **Unverified** | Server strings contain no entities (`inventoryMovementFilters.js`). Need the screenshot to reproduce. |
| W3 size-label aliasing and duplicates | Enhancement | Own ticket. |
| Expired-token message (W1 / W11.4, not W4) | Enhancement (P2) | 1 h. |
| W2 admin Edit scroll, list status column, homepage link | Enhancement (P2) | 2 h total. |
| W8.16 | Out of scope | Do not perform. |
| W11.1–W11.3 exact HTTP codes | Verification only | Check in DevTools or by a short script at Gate 3B. No code change. |
| Testing docs | Docs | Update after code is stable. Preserve original IDs. |

## 4. Recommended implementation sequence

Small, reviewable commits on this branch, each with tests. Nothing is pushed or merged without your say-so.

| # | Change | Effort | Depends on |
|---|---|---|---|
| 1 | C1 currency helper and select fix | 3 h | D1 |
| 2 | C2 pricing preserve and preview alignment | 4 h | D2 |
| 3 | C3 shipment status UI plus DELIVERED→CLOSED test | 1.5 h | none |
| 4 | C6 order terminal-status UI | 2.5 h | none |
| 5 | C5 damaged-recovery rules | 3.5 h | D4 |
| 6 | C4 cancel-shipment unit handling | 4 h | D3 |
| 7 | C7 About graceful handling | 2 h | D5 |
| 8 | C8 availability copy | 1 h | D6 |
| 9 | P2 bundle (placeholder, messages, nav check, etc.) | ~10 h | none |
| 10 | Targeted retest instructions | 2 h | all |

**Total:** about 21.5 h for C1–C8, plus about 10 h for the P2 bundle, plus about 2 h of retest preparation.

## 5. Targeted retest approach (instead of repeating the whole walkthrough)

Automated: `node --test` suites against a loopback `chitrakala_scratch_*` database only. The suites refuse to run against any other database. Manual: only W4, W5.12–W5.14, W6.5–W6.7, W8.13–W8.14, W9.1/W9.3/W10.1, W10.4, W10.6 and the W7.3 baseline. Exact PowerShell commands, directories and expected results come with each commit once approved.

## 6. Decisions needed from the owner

- **D1:** For countries other than IN/US, should the confirmation show the marked-up USD (as the artwork page does)? Recommended: yes, display only. Snapshots stay unmarked.
- **D2:** Which USD rounding is intended: the server's whole-dollar `Math.round` (recommended, matches existing public data) or the admin preview's `.99/.49` endings?
- **D3:** When a shipment is cancelled, should its units be archived (recommended), deleted, or kept?
- **D4:** Approve the damaged-recovery rule: uninspected units must go back through inspection. Inspected units can be restored to AVAILABLE with a mandatory note.
- **D5:** Confirm no default About content is seeded in production init. Gate 3B verifies the production About page read-only.
- **D6:** Availability label: leave as designed (admin-only warnings), copy-only change, or per-size public flag? Not a test failure, so lowest urgency.
- **D7:** `FIXTURE-PLAN.md` is still missing. Needed only to confirm fixture facts such as G3R-02's inspection date.

Decisions will be reviewed one at a time. No implementation starts until each relevant decision is settled.

## 7. Guardrails honoured

No staging or production access. No deploy or merge. No real inventory touched. Original W1–W11 IDs preserved. No test is claimed to pass. Gate 3B is not started.

## 8. Remediation status (checkpoint after implementation)

Automated results are from a local scratch database (`chitrakala_scratch_fixes`, schema-only copy; `chitrakala_dev` was only read for the schema dump and a final read-only check that no fixture rows reached it). They are **not** a manual Gate 3A acceptance.

| Item | Walkthrough ID | Outcome | Commit | Evidence |
|---|---|---|---|---|
| C1 currency in modal/confirmation | supplemental (W9.1/W9.3/W10.1 cross-flow) | **Fixed** (shared helper; snapshots untouched; size selector markup aligned) | `a6a3a97` | 5 unit tests + 4 rendered tests; browser check on scratch data: modal `$89.00`, confirmation `$89.00` for US, no `₹` |
| C2 USD repriced on save | W4.9 (also W3.2, W4.6, W4.7) | **Fixed** (preserve stored USD/FX/multiplier when INR unchanged; preview equals persisted value). **D2 rounding policy NOT changed** | `7090b18`, `1d5de37` | 5 HTTP tests (11 backend tests fail against the old code, all pass now); browser: "Stored USD Price (unchanged)" |
| C3 DELIVERED → CLOSED, CLOSED read-only | W5.12, W5.13 | **Fixed** (server returns `allowed_next_statuses`; CLOSED/CANCELLED read-only, `SHIPMENT_READ_ONLY`) | `7090b18`, `1d5de37` | 5 HTTP tests; browser: Delivered → Closed saved, read-only note, no dropdown |
| C5 damaged recovery (D4 approved) | W6.5, W6.7 (revised) | **Implemented** (no direct DAMAGED → AVAILABLE; documented new inspection; backend and UI) | `7090b18`, `1d5de37` | 8 HTTP tests; browser: Request Re-inspection → Record Recovery Inspection (notes required) → Mark Available offered only afterwards |
| C6 terminal order UI | W8.14 | **Fixed** (read-only status for FULFILLED/CANCELLED; persistent rejection message). Backend 409 verified over HTTP for every target status | `7090b18` (tests), `1d5de37` (UI) | 2 HTTP tests (6 statuses each); browser on FULFILLED/CANCELLED/CONFIRMED orders |
| C7 About page | W10.6 | **Graceful handling added**; no content seeded or changed. Cause: scratch DB has no `about` row (only `migrate.js` creates it) | `a6a3a97` | API test (404 JSON), unit tests, browser |
| Placeholder / broken image | W2.3, W10 | **Fixed** (`placeholder.svg`, `onError` fallback, height cap) | `a6a3a97` | unit tests; browser: placeholder renders |
| C4 cancelled-shipment units | W5.14 | **Investigated only. D3 pending.** Behaviour unchanged | – | existing test 18 documents it |
| C8 availability label | W2.5, W10.4 | **Not changed. D6 pending.** | – | – |

### P2 items

| Item | Walkthrough ID | Outcome |
|---|---|---|
| Size dropdown international markup | W10.1 / supplemental | Done (same helper as the size list) |
| Reservation messages for missing/mismatched size | W8.8, W8.9 | Done (wording only; candidate rules untouched) |
| Status-dropdown defaults | W8.14, W5.13 | Done (terminal states show no dropdown; "(current)" marker on shipments) |
| Navigation horizontal overflow | W10 | CSS change (links wrap on desktop instead of scrolling). **Not visually verified at a width that overflows**; check manually |
| Expired-session messaging | W1 / W11.4 | Done and browser-verified |
| Confirm before removing a draft shipment item | W5.7 | Done (browser confirm dialog) |
| "More available" at the top of movements | W7.2 | Done (Load next page link in the count line); not browser-verified |
| Error-message formatting (HTML entities) | W7.6 | **No entity-producing code path found** (server messages are plain text). Needs the original screenshot to reproduce; no change made |
| Reservation button for made-to-order items | W8.2, W8.15 | Done: label "Reserve a unit (optional)" plus a note. Rules unchanged |

### W7.3 — origin of the two extra ADJUSTED movements

`_piMovementType` maps both `AVAILABLE` and `INSPECTION_REQUIRED` to `ADJUSTED`. Walkthrough step W6.3 (Mark Inspected → Mark Available) runs **before** W7.3, so the original "exactly 230" expectation cannot hold after W6. A test now asserts that "Mark Available" adds exactly one ADJUSTED movement and that the D4 recovery adds two (re-inspection requested, then Available). Whether the two observed rows were W6.3 units cannot be proven now (the scratch database was dropped): when reproducing, list the two newest ADJUSTED rows and check their notes read "Status changed from … to AVAILABLE". **Conclusion: expected behaviour, not an application defect; the walkthrough baseline should read 230 + one per Mark Available/Needs-Inspection action performed.**

### Observations not fixed (outside the authorized scope)

- Reloading `/ckk-secure-admin/dashboard` while logged in redirects to the login page (the Dashboard checks `isAdmin()` before authentication has finished loading). Pre-existing; found during the smoke check. Suggested P2 fix: wait for the auth `loading` flag like the other admin pages.
- `getPriceForCountry` (artwork cards and unsized artworks) falls back to INR for non-IN customers when no USD price exists. Existing policy; unchanged.

### Business decisions

| # | Status | Recommendation and consequence |
|---|---|---|
| D4 | **APPROVED and implemented** | – |
| D3 | **Pending** | Recommend archiving a cancelled shipment's PENDING_SHIPMENT units in the same transaction, with an `ARCHIVED` movement per unit ("Shipment cancelled"). Today those units are stuck (no allowed transitions), cannot be removed once the shipment is cancelled, and `inventoryAvailability.js` counts PENDING_SHIPMENT as inbound, so alerts can show phantom inbound stock. Needs a read-only count of such units in production at Gate 3B (query in the retest document). |
| D2 | **Pending** (only the policy part) | Persisted behaviour is whole-dollar `Math.round`. The admin preview used a different `.99/.49` rule and was corrected to match. Choose: keep whole dollars (recommended: matches existing public data) or adopt endings, which would need a deliberate bulk recalculation plan. |
| D1 | **Pending** (display is now consistent) | International customers now see the marked-up USD price on the page, size selector, cart and confirmation. Stored snapshots stay unmarked. Confirm that showing the marked-up price on the confirmation is the intended policy. |
| D5 | **Pending** | No production About data touched. Recommend not seeding defaults in `initializeDatabase`; verify the production About page read-only at Gate 3B. |
| D6 | **Pending** | No change to availability semantics. Recommend copy-only wording now; per-size public stock flag after launch. |
| D7 | Open | `FIXTURE-PLAN.md` still unavailable; fixture facts (for example whether G3R-02's damaged unit had an inspection date) remain unverified. |

## 9. Customer-readiness decisions D1–D6 (implementation checkpoint, 2026-11-28)

All results are from a local scratch database (`chitrakala_scratch_fixes`, schema-only copy of `chitrakala_dev`) and are **not** a manual Gate 3A acceptance. Commits: `0d4753f` (backend and backend tests), `09d44e4` (customer-facing UI), `4013bfc` (admin UI and frontend tests), on top of the five Gate 3A commits.

| Decision | Status | What was implemented | Limitations |
|---|---|---|---|
| **D1** geographic display | **Implemented** | One helper (`getLinePriceLabel` and its wrappers, one `INTERNATIONAL_MARKUP` constant) drives the artwork page, size list, size selector, cart modal and confirmation: India INR, US USD, other countries USD x 1.15, applied once. Snapshots are not recalculated. | **Gap (item 6):** an order request stores only the BASE INR and USD snapshot prices. It does **not** store the customer's country, the currency shown or the quoted (marked-up) amount, and there is no request total. Administrators can recompute the international amount (USD x 1.15) but cannot see what the customer was actually shown. Fixing it needs new columns (for example `quoted_currency`, `quoted_amount` on `order_request_items`): **unapproved schema change, not made.** A test marks this gap. |
| **D2** tiered USD pricing (revised) | **Implemented for stored artwork-level USD** | `tieredUsdPrice` in `server/priceUtils.js` (mirrored in `src/utils/priceUtils.js`, parity-tested for every cent from $0.01 to $3,000): below $100 → next `.99`; $100–$499 → next whole dollar ending in 9; $500+ → next multiple of **$50** (convention for your review). It always rounds **up** (never below the calculated USD value), is monotonic, and hands over between tiers without decreases (99.99 → 99.99, 100 → 109, 499 → 499, 499.01 → 500, 500.01 → 550). Used for new artworks, explicitly changed INR prices, the admin preview and the explicit bulk "Recalculate" action. An unchanged INR price keeps the stored USD (W4.9). No bulk repricing. | **Size-variant USD prices are not stored** (`artwork_sizes` has no USD column); they are derived at read time. To avoid repricing the existing catalog they keep the legacy whole-dollar rule, so customers still see for example `$49.00` for a size while the artwork-level price would be `$48.99`. Applying the tiers to sizes needs a schema change (D2-M below). **There is no minimum-selling-price field**; none was invented. Largest step at a boundary: $99.99 → $109 (+9%) and $500 → $550 (+10%), inherent in the approved tiers. |
| **D3** cancelled DRAFT shipment | **Implemented** | Cancelling a DRAFT shipment archives its PENDING_SHIPMENT units in the same transaction (units and shipment link kept; one append-only `ARCHIVED` movement per unit with admin, reason, time; audit line appended to the shipment's notes; shipment row locked and its status re-checked). A reason is mandatory for every cancellation. Rollback is tested with a forced database failure. Archived units are not inbound or available stock, cannot be reserved, moved or re-attached. | **READY_TO_SHIP cancellation was not generalized** (approved rule is DRAFT only): its units stay PENDING_SHIPMENT. Recommendation D3b: apply the same rule to READY_TO_SHIP. No existing production data was touched (see the read-only identification query and proposal below). |
| **D4** damaged recovery | **Verified, unchanged** | Re-run under the full suite; extended with the D6 interaction (a damaged or recovering unit is `UNAVAILABLE` publicly until the new inspection and Available). | – |
| **D5** About and Contact | **Code defect fixed; content NOT launch-ready** | See "D5 findings" below. | Business content must be approved by the owner (launch blocker). |
| **D6** inventory-aware availability | **Implemented** | Public API returns `availability` per artwork and per exact size from AVAILABLE units only (never RESERVED, SOLD, DAMAGED, ARCHIVED, IN_TRANSIT, PENDING_SHIPMENT, RECEIVED, INSPECTION_REQUIRED, INSPECTED; NULL-size units never count for a sized artwork; no counts or unit ids exposed). The artwork page, cards, request modal and confirmation display it; the label and the Add-to-Request button follow the selected size; an unavailable piece cannot be added and points to Contact. Reservation is still re-validated by the backend (tested). | Display only: no status or inventory change. The backend still **accepts** an inquiry for an item that became unavailable after the customer saw it (non-binding). Recommendation: a separate "Request availability" inquiry for unavailable pieces (not built; no new order lifecycle was invented). The confirmation says "in stock when requested". |

### D5 findings (data flow investigation)

1. **Launch-blocking code defect (fixed):** `Contact.js` and `AdminContactPage.js` called `/contact` and `/contact/send-message`, but the API serves `/api/contact` and `/api/contact/send-message`. The public page could therefore never load the contact details, **the contact form could never reach the server**, and the admin could not load or save contact details. This is the real cause of the Gate 3A observation "Contact page shows no contact methods". It is the same on `main`. Verified in a browser on the scratch database: the details now appear, the form posts to `/api/contact/send-message`, and the admin Contact page loads the saved values.
2. **About:** `GET /api/about` returns 404 when the `about` row does not exist; the row is created only by `server/migrate.js`. The page shows a friendly message for a missing row (done in Gate 3A). Production content could not be inspected (no production access).
3. **Template content in the repository is not approved business content:** `server/data/contact.template.json` contains a placeholder phone `+1 (555) 123-4567`, address `123 Art Street / Your City / State / 12345` and two personal e-mail addresses; `server/data/about.template.json` contains generic marketing text and **no artist biography at all**. If production was seeded from these templates, the live Contact page shows fake details. Nothing was copied into any database.
4. **Contact form delivery:** the form sends mail through Resend (`RESEND_API_KEY`, sender `info@chitrakala-arts.com`; recipient `INQUIRY_EMAIL` or the first contact e-mail). Real delivery was **not** tested (no real e-mail may be sent). A `CONTACT_FORM_DRY_RUN=true` switch (ignored when `NODE_ENV=production`) lets the whole path be exercised safely. In production the form is rate limited to 3 messages per hour per IP.
5. **Content checklist for the owner (launch blocker until approved):**
   - About: story title and paragraphs; each art form (title, description); artist name(s) and biography (none exists yet); process text; commitment text; story image.
   - Contact: public e-mail address(es); phone (or none); postal address and hours (or hide them); social links; confirm the inbox that receives form messages.
   - Verify at Gate 3B, read-only: `GET /api/about` and `GET /api/contact` on staging; confirm no placeholder values (the 555 number, "Your City", "123 Art Street").

### Open decisions and proposals (not applied)

- **D2-M (migration proposal, needs approval):** to give size variants stored, tiered USD prices without repricing today's catalog:
  ```sql
  ALTER TABLE artwork_sizes ADD COLUMN price_usd NUMERIC(10,2);  -- NULL = keep the legacy derived price
  ```
  The application would then store a tiered USD when a size is created or its INR price changes, and keep deriving the legacy USD while the column is NULL. A backfill is deliberately NOT proposed. Staging first, with a backup.
- **D1-Q (schema proposal):** record the quoted currency and amount on each order line (for example `quoted_currency VARCHAR(3)`, `quoted_amount NUMERIC(10,2)`) so administrators see what the customer saw.
- **D3 historical data (read-only identification; run only when authorized):**
  ```sql
  SELECT s.id, s.reference_number, s.status, count(pi.id) AS pending_units
  FROM shipments s JOIN physical_inventory pi ON pi.shipment_id = s.id
  WHERE s.status = 'CANCELLED' AND pi.status = 'PENDING_SHIPMENT'
  GROUP BY s.id, s.reference_number, s.status;
  ```
  Separately reviewable remediation proposal (do NOT run without approval and a backup): for each shipment returned, archive its units and write the matching `ARCHIVED` movements in one transaction with the reason "Historical cancelled draft shipment cleanup (owner-approved)". The original cancellation date and actor of old rows are unknown, so the movement notes must say so.
- **D3b:** extend the archive rule to READY_TO_SHIP cancellations (recommended).
- **D6-R:** a "Request availability" action for unavailable pieces (recommended, not built).
- **D1 international rounding:** the marked-up USD (for example `$112.69`) is shown unrounded, as before. Whether to apply the tiers to the marked-up amount is an unmade business decision.
- **Launch implication of D6:** every public IN_STOCK artwork without AVAILABLE physical units now shows "Currently Unavailable". The first received shipment must be reconciled (units received, inspected, made Available, with sizes) before customers see correct stock.

## 10. Launch decisions D2-M, D1-Q, D3b, D6-R (implementation checkpoint, 2026-11-28)

The authoritative policy is now `docs/BUSINESS_DECISIONS.md` (decision register); this section records how it was implemented. Section 9's limitations for D1 item 6 and D2 sizes are **superseded** by this section; D3b and D6-R, listed there as open recommendations, are now approved and implemented.

### 10.1 Implementation summary

| Decision | Status | Implementation | Remaining limitation |
|---|---|---|---|
| **D2-M** | Implemented; **migration not applied anywhere** | `artwork_sizes.price_usd` (nullable, persisted base USD). New sizes and explicitly changed size INR prices get the approved tiers, using the current pricing settings; a label-only edit or an unchanged INR keeps the stored value; **NULL = legacy row, which keeps the published whole-dollar derived price** until a size's INR is explicitly edited or an owner-approved reconciliation runs. Admin list and form, public page, size selector, request modal and order snapshot all read the same value; the admin form previews each size's USD ("stored, unchanged", "published (legacy), unchanged" or "new, tiered"). The bulk "Recalculate" action never touches size rows. | Legacy sizes are not on the tiers until reconciled (10.4). |
| **D1-Q** | Implemented; needs the same migration | Each new order line stores `quoted_currency`, `quoted_unit_price`, `quoted_line_total`, `quote_country_code`, `quote_basis` (`INR_BASE`, `USD_BASE`, `USD_INTL_15`); each request stores `quote_country_code`, `quote_currency`, `quote_total`. The **server** computes the quote from the stored base prices and the customer's two-letter country; a displayed price sent by the browser is only compared (HTTP 409 `QUOTE_MISMATCH` on a difference, nothing saved). International = base USD × 1.15 rounded to the cent once (whole-cent integer arithmetic shared by server and browser, parity-tested for every cent to $2,000). The modal shows an estimated total, the confirmation shows the stored quote and total, and administrators see each line's quote, country and basis in the order screen and the owner e-mail. Historical rows keep NULL. No payment or checkout was added. | The pricing country is the one the site detected/declared for the customer (the server validates its format only). Requests from older clients carry no country and therefore no quote. |
| **D3b** | Implemented (no schema change) | Cancelling a READY_TO_SHIP shipment archives its PENDING_SHIPMENT units exactly like DRAFT (one transaction, reason mandatory, admin/time/append-only movements, shipment row locked). If any unit is not `PENDING_SHIPMENT` the cancellation is refused with HTTP 409 `SHIPMENT_UNITS_PROGRESSED` and nothing changes. Repeats are refused (read-only). | No retrospective production cleanup (identification query in 9, proposal only). |
| **D6-R** | Implemented; needs the same migration for the admin distinction | An unavailable artwork/size shows **Currently Unavailable** and a **Request Availability** button, with the notice "not a reservation, availability is not guaranteed". It reuses the existing request flow: the server classifies each line from eligible stock at submission and stores `inquiry_type` `AVAILABILITY` (otherwise `ORDER`). No reservation, no inventory or status change (tested), `snapshot_availability` semantics unchanged, reservation still re-validated by the backend, fulfilment still needs a reserved unit. Administrators see a badge in the list, a tag on each line and a marker in the owner e-mail. | Without the migration the request is still accepted but is not marked (the admin cannot tell). |
| **Extra fix** | Done | Reloading the admin Dashboard while logged in no longer redirects to the login page. `getPriceForCountry` no longer falls back to INR for a USD customer (a missing price reads "Price on request"). | – |

### 10.2 Database plan (new schema changes)

File: `server/dbMigration/migrate_arch_inv10_customer_pricing.sql` (rollback: `rollback_arch_inv10_customer_pricing.sql`). **Written and tested on a scratch database only; not applied to staging or production.**

- **Contents (additive):** `artwork_sizes.price_usd NUMERIC(10,2)`; on `order_request_items`: `quoted_currency`, `quoted_unit_price`, `quoted_line_total`, `quote_country_code`, `quote_basis`, `inquiry_type`; on `order_requests`: `quote_country_code`, `quote_currency`, `quote_total`; four CHECK constraints that accept NULL. No row is updated, deleted or backfilled. It is wrapped in a transaction and idempotent.
- **Compatibility:** the application feature-detects the columns (cached; a missing column is re-checked every 20 seconds). Tested both ways: code on a database **without** the migration (legacy sizes, no quote, requests accepted) and **with** it; apply, apply again, constraints, historical-row immutability and rollback are tested.
- **Existing records:** every pre-existing size, order and line gets NULL in all new columns and is read as "legacy / no quote / ORDER". Published prices do not change.
- **Production prerequisites:** owner approval; a verified backup taken immediately before; staging first (Gate 3B) with the read-only checks below; deploy order is flexible (code first or migration first); run the SQL file as-is (it is transactional).
- **Rollback:** run the rollback file (drops the new columns and constraints; quote and size-USD data captured after the migration is lost, so back up first). The code returns to legacy behaviour automatically. Code rollback needs no database action.
- **Read-only post-migration checks:** `SELECT count(*) FROM artwork_sizes WHERE price_usd IS NOT NULL` is 0 right after the migration; `SELECT count(*) FROM order_request_items WHERE quoted_unit_price IS NOT NULL` is 0 until the first new request.

### 10.3 Business behaviour to know before launch

- With the migration, a **newly created** sized artwork shows tiered prices (for example `$48.99`), while an **existing** one still shows its old whole-dollar price (`$49.00`). Mixed catalogs are intentional until 10.4.
- For other countries a tiered price is multiplied by 1.15 and rounded to the cent (for example `$48.99` → `$56.34`); psychological rounding is not repeated (approved D1-Q).

### 10.4 Legacy size reconciliation and controlled repricing proposal (not applied)

1. **Report (read-only, available now):** `cd server; node scripts/size_usd_reconciliation_report.js` lists every legacy size with the price customers see today, the tiered price at the current settings and the change in dollars and percent.
2. **Freeze (no customer-visible change; optional first step):** persist today's published legacy value for every legacy size so later settings changes cannot move it:
   ```sql
   -- DO NOT RUN without owner approval and a verified backup. Staging first.
   UPDATE artwork_sizes s
      SET price_usd = ROUND(( s.price / COALESCE(a.fx_rate_used, <current fx>) ) * COALESCE(a.multiplier_used, <current multiplier>))
     FROM artworks a
    WHERE a.id = s.artwork_id AND s.price_usd IS NULL;
   ```
   (the application's legacy rule is plain whole-dollar rounding of `INR / FX × multiplier`).
3. **Controlled repricing (changes published prices):** the owner reviews the report, approves a list of size ids, and each approved size is set to its tiered price in one reviewed transaction with a before/after table kept as evidence. Large moves (for example a price just above a tier boundary) should be reviewed individually. Historical order quotes and snapshots are never changed.
4. Until step 3 is approved, legacy sizes keep their published prices.

### 10.5 Test evidence (automated, local scratch database; not a manual acceptance)

| Run | Command (working directory) | Result |
|---|---|---|
| Backend, from a database **without** the migration | `node --test --test-concurrency=1 <every file in tests>` (`server`) | **333 passed, 0 failed, 0 skipped** |
| Backend again, migration applied | same | **333 passed, 0 failed, 0 skipped** |
| Frontend | `$env:CI='true'; npx react-scripts test --watchAll=false` (repo root) | **4 suites, 69 passed, 0 failed** |
| Production build | `npm run build` (repo root) | Compiled successfully, no warnings |

Baseline before this work: backend 304, frontend 55, build successful. New: 29 launch-decision backend tests (migration, D2-M, D1-Q, D6-R, D3b, report) and 14 frontend tests, plus updated older tests.

Browser checks on the scratch database (migration applied, synthetic data): GB, US and IN prices on a sized artwork (`$56.34` / `$48.99` / `₹2,000`; XL `$228.85` / `$199.00` / `₹8,000`); a legacy size still `$49.00`; per-size availability and the Request Availability button; the modal total (`$285.19`) and notice; the confirmation with stored quotes, total and availability tag; the admin list badge and per-line quote; READY_TO_SHIP cancellation archiving both units; the admin form's per-size USD preview; Dashboard reload staying logged in. Contact form dry-run was verified earlier on the same code.

### 10.6 Remaining items (unchanged launch gates)

About and Contact approved content; real e-mail delivery; real artwork images and descriptions; first-shipment inventory reconciliation; migration approval, backup and Gate 3B authorization (see `docs/BUSINESS_DECISIONS.md`, section 4).

### 10.6 Legacy size-price reconciliation: report results and a new risk (2026-11-29)

Read-only report (`cd server; node scripts/size_usd_reconciliation_report.js`, one READ ONLY transaction), run on the **local development copy** `chitrakala_dev` (no application server connected; the copy lacks the new column, so every size counts as legacy) and on the synthetic scratch database.

| Database | Sizes | Legacy (affected) | Public / hidden |
|---|---|---|---|
| Local dev copy | 81 | **81** | 79 public, 2 hidden |
| Scratch (synthetic) | 8 | 6 | 6 public |

Dev copy, proposed change **if each legacy size were re-priced with the tiers at today's settings** (FX 92.4, multiplier 2.25): 79 would increase, 0 decrease, 2 unchanged; change +$0.00 to +$177.00 (average +$34.97), **+22.1% to +44.3% (average +31.3%)**; resulting bands: 51 under $100, 24 at $100–$499, 6 at $500+.

**Why so large:** 34 of the artworks with sizes were priced when the multiplier was **1.75** (FX 92.4), while the pricing settings now hold **2.25**. Published legacy size prices still reflect 1.75. Separating the two effects:

| Effect | Result on the 81 sizes |
|---|---|
| **Tier rounding alone** (each artwork's own FX/multiplier) | 56 up, 22 down, 3 unchanged; −$0.01 to +$10.00; −0.1% to +11.0% |
| Re-basing to today's FX/multiplier | the remaining ~+28.6% (2.25 ÷ 1.75) |

**Revised proposal (replaces step 3 of 10.4 as the default):** if legacy sizes are ever moved onto the tiers, use the **rounding-only** price (tiered at the settings the artwork was priced with). Re-basing published prices to the current multiplier is a separate, much larger business decision (a site-wide ~29% increase) that has not been made and is **not** covered by D2-M. The report now prints both columns and both summaries.

**Risks to note (existing behaviour, not changed):**
- The existing "Recalculate USD prices" action updates every artwork's FX/multiplier to the current settings; legacy sizes derive their price from those stored values, so one click would raise published prices by about 29% (artwork prices **and** legacy size prices). Run the freeze step (10.4 step 2) first, or do not use it, until the owner decides.
- When an admin explicitly edits one size's INR price on an older artwork, that size is priced with the **current** settings (approved D2-M), so its USD can jump about 29% relative to its unedited siblings. Consider editing all sizes of an artwork together, or deciding the multiplier policy first.
- A legacy size whose artwork has no stored FX/multiplier follows the current settings (2 hidden sizes in the dev copy).

No repricing was applied anywhere; no schema change was applied to the development database.

### 10.7 New risk found while fixing SUP-CUR-5 (2026-11-29): the pricing country is client-declared

The customer's pricing country decides the currency and the quoted price (India pays INR, which is far lower numerically than the USD price). The address-bar override `?geo=` used to work in production builds, and the order endpoint accepts the country the browser declares (`country_code`), validating only its format. Anyone could therefore obtain India pricing by adding `?geo=IN` (or by sending `country_code: "IN"` directly). **Done:** the `?geo=` override and the test reset are now disabled in production builds. **Not done (needs a business decision):** the server still trusts the declared country. Because this is an inquiry site where administrators review every quote before confirming, exposure is limited, but a production deployment should verify the country server-side (for example from the request's IP address, as the existing location lookup does) or flag requests where the declared country differs from the detected one. Recommendation: flag, do not block, and review before launch. No server behaviour was changed for this.


## 11. Final remediation (2026-11-30) — design notes

The consolidated outcome, defect register and acceptance matrix are in `ARCH-INV-10-gate3a-final-report.md`. This section records the design decisions made while fixing FIX-01 to FIX-09.

* **Shipment dates (FIX-02).** `server/shipmentDates.js` validates dates (real calendar date, delivered not before shipped). `updateShipmentAdmin` records the date only on the transition **into** Shipped / Delivered (supplied date, else the day of the change, using `COALESCE` so an existing date is never replaced and nothing is back-filled). `server/db.js` returns the three DATE columns as plain `YYYY-MM-DD` text (type OID 1082) because a JS `Date` at server-local midnight shows a day early for viewers in earlier timezones; the screens format a date as a calendar day without a timezone. Historical records are untouched; a blank date on a shipment that has passed the event shows "Not recorded".
* **Closed / cancelled wording (FIX-01) and READY_TO_SHIP (FIX-07).** Wording lives in `src/utils/shipmentStatus.js` and is pinned by tests. The lifecycle itself is unchanged: READY_TO_SHIP accepts additions only (playbook: "Add items. You can no longer remove items, and cannot go back to Draft"); the add path creates PENDING_SHIPMENT units, so manifest quantity and units stay equal (tested).
* **Legacy USD safeguard (FIX-06).** A legacy size has no persisted USD and is priced from its artwork's stored FX / multiplier, so any write to those two columns reprices it. `recalculateUsdPrices` therefore skips every artwork with a legacy size (all sized artworks when the migration is absent), `getUsdRecalculationPlan` is a read-only preview, and a change over 5% needs `acknowledge_material_change`. Alternatives rejected: freezing legacy sizes into persisted USD (it would silently convert the rows the reconciliation report is meant to find) and leaving the bulk action unchanged (it silently raised about 79 of 81 sizes by 22–44%).
* **Pricing country (FIX-08).** Assessed in the final report (A.3). No detection was built because no trustworthy independent evidence exists; header spoofing is proven ineffective by test.
* **About / Contact / footer (FIX-03, FIX-04).** The scratch database is created schema-only, which is why it held no About row. `retest-env.js` now seeds synthetic About, Contact and settings content, adds the review-queue fixtures incrementally (`seed-review`, without resetting a running environment), and can copy the owner's real About content from the dev database read-only (`import-about`). The footer's social links merge Settings and Contact (http/https only); the About page tolerates partial data.
* **Independent test environment.** `RETEST_PROFILE=e2e` gives a second environment (database `chitrakala_scratch_e2e`, ports 5100/3100, own state folder) so destructive browser tests never touch the manual retest environment. The browser suite is in `e2e/` (see `e2e/README.md`).
