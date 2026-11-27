# ARCH-INV-10 Gate 3A — Audit and Prioritized Fix Plan

**Date:** 2026-11-27 · **Branch:** `feature/ARCH-INV-10-inventory-ops-hardening` (8 commits ahead of `origin/main`, unmerged)
**Status (updated at the remediation checkpoint, 2026-11-27):** remediation implemented and committed locally in 4 commits (`7090b18`, `a6a3a97`, `1d5de37`, `02292e3`). Nothing pushed, merged or deployed. See §8 for what was done, what is deferred and the decisions still open. Sections 0–7 below are the original audit and are kept for history.
**Source of findings:** Gate 3A closeout (PARTIAL verdict). Root causes below come from reading the code; none has been reproduced yet. Reproduction is part of each fix's first step, against a disposable `chitrakala_scratch_*` database only.

## 0. Gaps in the inputs

| Item | Finding |
|---|---|
| `UI-WALKTHROUGH.md` | **Now provided** and used as the reference. Location: `C:\Development\Testing\Chitrakala Arts\Chitrakala_Gate3A_Evidence_Backup_2026-11-27\UI-WALKTHROUGH.md` (outside the repo). §0.1 reconciles this plan against it. |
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
