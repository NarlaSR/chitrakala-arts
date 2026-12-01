# ARCH-INV-10 — Final Gate 3A remediation and automated acceptance (2026-11-30)

Consolidated report for the owner. Branch `feature/ARCH-INV-10-inventory-ops-hardening`; everything is committed **locally** (nothing pushed, merged or deployed; Gate 3B not started; no staging or production access). All data used is synthetic and lives in disposable scratch databases. Companion documents: the audit plan (`ARCH-INV-10-gate3a-audit-and-fix-plan.md`, section 11), the acceptance guide (`ARCH-INV-10-gate3a-revised-acceptance-and-retest.md`, section 14), the register (`docs/BUSINESS_DECISIONS.md`, 2026-11-30 entry) and the test guide `e2e/README.md`.

**Verdict in one line: PARTIAL.** The technical remediation is complete and every automated check passes, but the site is **not customer-ready**: the remaining blockers are owner-supplied business content, real e-mail delivery, first-shipment reconciliation, the legacy-pricing decision, the pending migration and a staging validation (section D).

Status words used below: **PASS** verified · **FAIL** confirmed defect · **NOT VERIFIED** no evidence · **BLOCKED** needs an external dependency or real business data.

---

## A. Defect register (this testing round)

Commit key: **C1** = `8e77809` (backend and shipment/pricing safeguards), **C2** = `eed7e39` (customer and admin screens), **C3** = `the commit that adds this report and the `e2e/` suite` (browser acceptance suite, fixtures, documentation). Earlier commits `58b32cc`, `2ab3591`, `37d7002` and the ARCH-INV-10 series are preserved and covered by regression tests (section A.2).

### A.1 Items you reported

| ID | Description | Root cause | Status | Commit | Evidence |
|---|---|---|---|---|---|
| FIX-01 | CLOSED shipment said "read-only. No further changes can be made", although units can still be inspected, damaged, recovered and archived | One generic sentence for the record **and** the units | **Fixed**: CLOSED / CANCELLED now say the details and manifest are locked and that physical inventory can still be managed; backend message agrees; behaviour verified | C1, C2 | `gate3g` "CLOSED shipments…" (manifest/status locked; units inspected, damaged, recovered, made Available after closure; movements written); browser D1; screenshot `D-shipments/shipment-closed.png` |
| FIX-02 | Shipment #1 (DELIVERED, later CLOSED) and a seeded CLOSED shipment showed no Shipped / Delivered date | **Two causes.** (1) *Code defect:* a status change never recorded the date; only a hand-typed delivered date was sent and a shipped date could never be set. (2) *Fixture:* the seeder moved shipments through the statuses without dates. Legacy rows may legitimately have none. A third latent defect was found: DATE columns reached the browser as a timestamp at server-local midnight, so US viewers saw the previous day | **Fixed**: entering Shipped / Delivered records the date supplied (a Shipped date field was added) or the day of the change; impossible dates and a delivery before the shipment are rejected; dates are plain `YYYY-MM-DD` everywhere; nothing is back-filled; a blank date on a shipment that is past that event shows "Not recorded". Fixtures now carry dates because the code does | C1, C2 | `gate3g` FIX-02 (5 tests) and pure date tests; frontend date tests; browser D1, D2; `D-shipments/shipment-shipped-date-recorded.png`, `…legacy-dates-not-recorded.png` |
| FIX-03 | Scratch About page showed "Our story page is being prepared"; content close to the header | The scratch database is created **schema-only** from the dev database, so it had no About row (a fixture gap, **not** a code regression, and not lost content). The unavailable state had no padding. Robustness gap: a null field in saved About data would have blanked the page | **Real content located** (provenance below). Page robust to partial content; unavailable state now padded and titled; synthetic About fixture added; the real content can be copied read-only into the scratch site (`import-about`) | C2, C3 | frontend About tests; browser F6, F7; real-content test on the manual environment; `F-customer/about-REAL-CONTENT-*.png` |
| FIX-04 | Contact showed only `contact-placeholder@example.invalid`; footer "Connect" empty | Fixture had one placeholder e-mail. **Code defects:** footer read social links only from Settings (the owner's Instagram link lives in Contact), and showed an empty "Connect" heading; Contact could print an empty "Follow Us" heading or ", " for a blank city/state; the footer's own links reloaded the page | **Fixed**: footer combines Settings and Contact links (http/https only, no duplicates) and hides the column when empty; Contact shows only parts that exist; footer links are in-app and start at the top; synthetic Contact and settings fixtures added. Form validation, dry-run submission and error display verified | C2, C3 | frontend footer/contact tests; browser F8, F9, F10 |
| FIX-05 | Review Queue fixtures (G3R-08/09) absent; publication paths unfixtured | Seed had 13 artworks and no NEEDS_REVIEW (fixture mismatch, not an app defect) | **Fixed (fixtures)** without resetting the manual environment: `seed-review` adds G3R-06/07/08/09/12/23/24 incrementally. Rules verified | C1, C3 | `gate3g` FIX-05 (4 tests); browser B1, A3 (warning dialogs) |
| FIX-06 | Legacy USD safeguards | **Real hazard found:** legacy size prices are derived from the artwork's stored FX/multiplier, and the bulk "Recalculate All Prices" rewrites those two values, so it would have silently repriced every legacy size (about +29% with today's settings) | **Fixed**: the bulk action skips every artwork that still has a legacy size; it shows a preview (changes, skips, largest increase/decrease) and a change over 5% needs explicit acknowledgement; the artwork/size editors show the published USD, the new USD, the percentage and a warning when the settings, not only the INR price, drive the change. No-change saves, label edits and unrelated edits never reprice; quotes are never recomputed | C1, C2 | `gate3g` FIX-06 (5 tests), updated `gate3c` and `size01b`; frontend preview tests; browser A1 |
| FIX-07 | READY_TO_SHIP still shows Add Artwork | **Not a defect.** Backend, tests and the operations playbook agree: READY_TO_SHIP accepts additions, never removals, no return to Draft | **No change to the rule**; the screen now states it; behaviour verified (units and manifest quantity stay consistent) | C1, C2 | `gate3g` READY_TO_SHIP test; browser D1; register 2026-11-30 |
| FIX-08 | Browser-declared pricing country | By design the customer's browser declares the country | **Documented, limitation remains** (section A.3). Verified that location-style headers are ignored and the server alone computes and stores the quote | C1 | `gate3g` FIX-08 |
| FIX-09 | Responsive and presentation review | see A.4 | **Fixed** (list below) | C2 | `h_responsive` 95 checks; screenshots at 390 / 768 / 900 / 1440 px |

**FIX-03 provenance.** The owner's About content exists in the **local development database** (`chitrakala_dev`, table `about` id 1, last updated 2026-02-13, read-only query): four story paragraphs (the last two are the owner's own words), three art forms, process, commitment and a 195 KB story photograph. The repository holds only the two generic opening paragraphs (`temp_about.json`, commit `0118528`). Nothing was copied into the repository. Production was not accessed, so it is **NOT VERIFIED** that production holds the same text. Caution: in the dev copy the story image address is an absolute **production** URL; the scratch import rewrites it to the local backend.

### A.2 Other defects found while reviewing every screen

| ID | Defect | Fix | Evidence |
|---|---|---|---|
| X-01 | Admin Settings, About and Contact screens did not check for an administrator: a logged-out visitor saw the editor | New `useRequireAdmin` guard on all three | browser G1 (every admin URL), frontend guard tests |
| X-02 | Admin pages' header buttons forced a horizontal page scroll (Dashboard even at 900 px) | The header wraps | `h_responsive` (all admin screens × 4 widths) |
| X-03 | Public header: 9 px of content hidden under the fixed header at desktop width; between 769 and 1100 px the cart icon dropped to a second line | Padding raised; one tidy row | header tests at 820 / 900 / 1024 / 1100 / 1440 |
| X-04 | On a phone the cart was only inside the collapsed menu, and the header overflowed at 390 px | Cart beside the menu button with its count; title may wrap | `request cart modal` tests, `h_responsive` |
| X-05 | "Load next page" stayed visible once after the last full page when the total was an exact multiple of 100 | One extra row is requested to know whether more exist | browser E2 (230 rows → 100/100/30; exactly 200 rows → no button) |
| X-06 | Admin page titles were dark on the brown bar | White | contrast check (≥ 4.5:1) in `h_responsive` |
| X-07 | Every page logged a 404 for the missing tab icon | Existing site logo used as icon | console-error check in `h_responsive` |
| X-08 | Bulk recalculation had no preview or confirmation of effect | See FIX-06 | as above |

### A.3 FIX-08 — pricing-country integrity (assessment)

* **What is trusted:** only the two-letter `country_code` in the request body. The server validates it, computes the quote from stored prices and rejects a different displayed price (`QUOTE_MISMATCH`). `X-Forwarded-For`, `CF-IPCountry`, `X-Vercel-IP-Country` and similar headers are ignored (tested), so spoofing a header gains nothing.
* **Why no mismatch flag was built:** there is no trustworthy independent evidence in this system. The platform proxy supplies an address, but turning an address into a country needs a geo-IP database or an external lookup that is not installed; calling a third party would send customers' addresses off-site (a privacy decision) and VPNs and travel make a mismatch weak evidence. A country header is only trustworthy if the site sits behind a CDN that overwrites it and the origin accepts traffic only from that CDN; nothing in the repository shows that.
* **Exposure:** a customer abroad who declares India obtains INR pricing (for example INR 1,000 against USD 24.00). Every order stores `quote_country_code`, currency and total, and the admin order screen shows them, so an administrator can review any order before confirming. Nothing is auto-rejected.
* **Options for you (not implemented):** (a) accept and review manually (current); (b) if the site is placed behind Cloudflare (or similar) with an origin lock, record the verified country header on each order and flag a mismatch for review without rejecting; (c) an explicit "ship-to country" question at the cart, which is the strongest signal because it is also the delivery address.

### A.4 FIX-09 review — what was checked

Home, three categories, sized / sold-out / made-to-order / no-image / not-found / hidden artwork pages, About, Contact, footer, request cart modal (phone and tablet), and ten admin screens (Dashboard, Physical Inventory, Shipments, Shipment detail, Movements, Order Requests, Review Queue, About, Contact, Settings) at 390, 768, 900 and 1440 px, plus the header at 820–1440 px. Each is checked for horizontal overflow, content under the fixed header, broken images, console errors, the page's heading and (admin) title contrast; 132 screenshots were saved. Movements pagination, session expiry (token invalidated mid-session returns to login with the notice; a refresh keeps the session) and the admin dashboard refresh behave correctly. Findings and fixes are X-01 to X-08 above.

### A.5 Previously completed corrections — still intact and covered

| Correction | Regression coverage |
|---|---|
| Image frames, mandala placeholder, synthetic images distinguishable, whole picture not stretched | browser F2, `gate3dImageAndGeo` (frontend) |
| Geographic pricing identical on page, selector, cart, confirmation, admin; `?geo=` persists across navigation; test-cart reset | browser `f2_currency_journeys` (US / IN / GB), F10, `gate3a/3b/3d` frontend tests |
| Stable USD when INR is unchanged; tiered pricing only for new / explicitly repriced sizes; 15% applied once | `gate3b_usd_tiered_pricing`, `gate3c`, `gate3g` FIX-06 |
| Exact quotes preserved; availability requests do not reserve; admin shows request-time availability, not catalog status | `gate3c`, browser C1, F5, `gate3eAdminAvailability` |
| Offerable vs AVAILABLE counts; partly / fully unavailable / made-to-order; size-less units never offerable | `gate3fPhysicalInventoryScreen`, `arch_inv10_cp2` D10b, browser E1 |
| Terminal orders read-only; reserve / fulfil / cancel transitions and movements | browser C2, `arch_inv08/09`, `gate3a` |
| DRAFT and READY_TO_SHIP cancellation archives pending units atomically; damaged recovery needs a new documented inspection | `gate3c` D3/D3b, `gate3a` D4, `gate3g` closed-shipment flow |

---

## B. Automated acceptance matrix (original W1–W11 and supplemental)

Expected counts in the original walkthrough came from a fixture set that no longer exists (it had 23 artworks and 13 orders). Counts are therefore re-derived from the **current** synthetic data and compared with the API or database inside each test; where an original expectation changed by an approved decision it is noted.

Legend: **A** automated and passed (this suite) · **API** automated and passed at API level (backend suites), browser path not automated · **M** previously verified manually by you · **NT** not tested · **ENV** needs actual staging / production validation.

| W | Item | Status | Evidence / note |
|---|---|---|---|
| 1.1 | Logged out → login, no data | **A** | browser G1 (11 admin URLs) |
| 1.2 | Wrong password: message, no token | **A** | G2 |
| 1.3 | Correct login, dashboard, no console errors | **A** | G5 (real login form), H dashboard (no console errors) |
| 1.4 | Dashboard navigation buttons | **A** | W1.4 test |
| 1.5 | Availability panel counts | **A, superseded** | original 2/3 counts belong to the old fixtures; the panel is now size-aware (approved clarification 2026-11-29); E1 compares it with the API and the public site |
| 2.1 | Admin artwork list | **A** | `all` = API count in B1 / counts |
| 2.2 | Review Queue shows only NEEDS_REVIEW | **A** | B1 (G3R-08, G3R-09 now exist) |
| 2.3 | Public home/categories = public artworks only | **A** | F1 (set compared with the API; hidden/review excluded) |
| 2.4 | Hidden artwork "not found", no data | **A** | F4 |
| 2.5 | Sold-out artwork page opens | **A** | F4 |
| 3.1–3.3 | Units and ids unchanged after editing | **A + M** | A1 snapshot of units, sizes, prices, image |
| 3.2 | Edit one size price | **A (preview) / API (save)** | A1 preview; `gate3g` persists and checks tiers and unrelated sizes |
| 3.4 | Add size | **API** | `arch_inv10_size01_size_integrity` |
| 3.5 | Remove referenced size refused | **A** | A2 (UI message, nothing removed) + API |
| 3.6 | Order line keeps its size | **API** | `size01_size_integrity` |
| 3.7 | Remove unreferenced size | **API** | `size01_size_integrity` |
| 3.8 | Duplicate size label refused | **A** | A2 |
| 4.1, 4.5 | Publish AVAILABLE / INSPECTED unit: no warning | **A** | A3 (INSPECTED), `gate3g` (both) |
| 4.2–4.4 | IN_TRANSIT / RECEIVED / PENDING warnings; stays hidden | **A** | A3 (in transit, received) + `gate3g` (all three) |
| 4.6 | NEEDS_REVIEW, override, SKU generated | **API** | `gate3g` |
| 4.7 | Made-to-order publishes without warning, SKU | **API** | `gate3g` |
| 4.8 | Dashboard panel after publication | **A, superseded** | E1 |
| 4.9 | Public artwork without SKU gets one; existing SKU kept | **API** | `gate3g` |
| 5.1 | Shipments list | **A** | D1 + screenshot |
| 5.2 | Create shipment (UI form) | **API; browser NT** | `arch_inv10_shipment_lifecycle`; the create form itself was not driven in the browser |
| 5.3–5.5 | Size required, quantities, duplicate refused | **API** | `arch_inv10_cp1_shipment_item_integrity` |
| 5.6 | Panel after adding to a shipment | **API** | `arch_inv10_cp2` |
| 5.7 | Remove item from a draft | **API** | `arch_inv10_shipment_lifecycle` |
| 5.8, 5.9 | Illegal transition, carrier required | **API** | lifecycle + `gate3g` |
| 5.10–5.12 | SHIPPED cascade, status path, CLOSED | **A (D2) + API** | D2 (Shipped via UI), `gate3g` full path with dates |
| 5.13 | Open seeded CANCELLED / CLOSED / READY shipments | **A** | D1 |
| 5.14 | Cancel draft shipment (units archived) | **API + M** | `gate3c` D3/D3b |
| 6.1, 6.2 | Inventory summary; size-less units | **A** | E1 (chips add up, offerability tags) |
| 6.3–6.6 | Inspect, available, refused transitions, damage notes | **API + A** | `arch_inv10` tests; `gate3g` closed-shipment flow (post-closure inspection and damage) |
| 6.7 | DAMAGED → AVAILABLE | **Replaced by decision D4** | direct return refused; documented recovery inspection required (`gate3g`, `gate3a`) |
| 6.8 | RESERVED / SOLD cannot be changed | **API** | transition map tests |
| 7.1–7.3 | 100-row pages, load next, ADJUSTED fixture | **A** | E2 reproduces the intended behaviour with 230 ADJUSTED rows (100/100/30) and an exact-200 case |
| 7.4–7.6 | Artwork / unit / date filters, invalid range | **A** | E2, E3 |
| 7.7 | New movements for each action | **A** | C2 (RESERVED, RESERVATION_RELEASED, SOLD with actor) |
| 8.1 | Order list counts | **NT** | the order screen's count cards were not asserted individually; per-order tests were |
| 8.2 | Orders with deleted artwork / no snapshot | **NOT VERIFIED** | those legacy shapes do not exist in the synthetic fixture (only a no-quote order does) |
| 8.3 | NEW order not reservable | **API** | `arch_inv08_reservation` |
| 8.4–8.7 | Candidates, reserve, fulfil | **A + M** | C2 |
| 8.8, 8.9 | No candidates for size-less / no-size lines | **A** | C3 |
| 8.10–8.12 | Release, fulfil, cancel auto-release | **A** | C2 |
| 8.13 | Fulfil without a unit refused | **API** | `arch_inv09_fulfillment` |
| 8.14 | Terminal orders read-only | **A** | C2 (UI) + API |
| 8.15 | Made-to-order line (optional) | **API** | `arch_inv08` |
| 9.1, 9.2 | Request, confirmation, stored snapshot and quote | **A** | F5, `f2_currency_journeys` |
| 9.3 | Made-to-order request | **API; browser NT** | `gate3b` |
| 9.4 | Invalid e-mail / empty name | **A** | F5 |
| 10.1–10.5 | Artwork pages incl. legacy, MTO, no-image, not found | **A** | F3, F4, W10.2, H |
| 10.6 | About and Contact | **A** | F6–F9 |
| 11.1–11.3 | Unauthenticated API: 401; public list has no private artwork or fields | **API** | `gate3g` Group G |
| 11.4 | Garbage token: 403, no data, redirect | **A** | G3 + API |
| 11.5 | Logout | **A** | G4 |
| 11.6 | Login limiter 429 | **A** | `z_login_limit` (disposable backend only) |

| Supplemental | Status | Evidence |
|---|---|---|
| SUP-CUR-1…4 (US / IN / international, admin snapshots) | **A + M** | `f2_currency_journeys`; admin order shows the stored quote |
| SUP-AVL-1…7 (size-aware availability, request availability, G3R-18) | **A + M** | F3, F4, C1, C3, E1 (admin = public for every size) |
| SUP-PRC / SUP-PRC-2 (tier boundaries) | **API** | `gate3b_usd_tiered_pricing` (boundaries 99.99 / 100 / 109 / 499 / 500 / 550) |
| SUP-QUOTE-1, 2 | **A + API** | quotes stored and shown; `QUOTE_MISMATCH`; quotes not recomputed (`gate3g`) |
| SUP-CON-1…3 | **A** | F8, F9 (validation, dry-run). **Actual e-mail delivery: ENV** |
| SUP-ADM-1 | **A** | dashboard H / G tests |
| W2.3 image presentation, SUP-CUR-5 UK pricing, Manual Test 5 badge | **A + M** | F2, F3, `gate3eAdminAvailability` |
| Real e-mail (contact form and order notifications) | **ENV** | never sent from the test environments |
| Real images / descriptions, first-shipment reconciliation, legacy pricing reconciliation | **BLOCKED** | owner data and decisions |
| Migration on staging / production | **ENV** | approval and backup required |

Not tested, stated plainly: the shipment **create form** and **made-to-order request** in the browser, the Order Requests screen's count cards, legacy order shapes with deleted artworks, and anything involving a real e-mail provider, real images, staging or production.

---

## C. Test results

| Check | Result |
|---|---|
| Backend (serial, throwaway `chitrakala_scratch_audit`) | **358 / 358 pass** with the customer-pricing migration applied, and **358 / 358** with it **not** applied (the suite applies and rolls back the migration itself in `gate3c`) |
| Frontend (jest) | **116 / 116 pass** (8 suites; 30 new this round) |
| Browser (Playwright, fresh disposable environment, one command `node e2e/run-all.js`) | **`128 / 128`** — see the table below |
| Production build | **Compiled successfully** |
| Migration compatibility | Backend suites above; `gate3c` pre-migration, apply, idempotency and rollback tests; code feature-detects the migration |
| Responsive screenshots | 4 viewports × 12 public + 10 admin screens, the header at 5 further widths, the cart modal, plus functional screenshots: **`135` PNG files** in `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\Evidence\Chitrakala_Gate3A_Automated_Evidence_2026-11-30\` |

| Browser file | Group | Result |
|---|---|---|
| `f_customer_pages` | F customer pages, About, Contact, footer, request flow | 10 / 10 |
| `h_responsive` | H responsive: 12 public + 10 admin screens × 4 widths, header × 5 widths, cart modal × 2 | 95 / 95 |
| `admin_screens` | A artwork editor, B review queue and publication, D shipments, E inventory and movements, G security and session | 14 / 14 |
| `f2_currency_journeys` | US / India / international journeys, legacy page, dashboard navigation | 5 / 5 |
| `c_orders` | C order management | 3 / 3 |
| `z_login_limit` | G login limiter | 1 / 1 |
| **Total** | fresh environment, one command | **128 / 128** |
| `about_real_content` (manual environment, read-only) | FIX-03 real About content at 390 / 768 / 1440 px | 3 / 3 |

Skipped or not run, with reasons: the real-content About test is skipped unless `E2E_PROFILE=retest` (it reads the manual environment, read-only; it passed there: 3/3). Nothing else was skipped. The manual retest environment (`chitrakala_scratch_retest`, :5000/:3000) was **not** reset; its fixtures were extended without changing existing counts (review fixtures, synthetic Contact and settings, and the owner's real About content imported read-only from the dev database).

---

## D. Customer launch blockers

| # | Blocker | State |
|---|---|---|
| 1 | **About content** | Real content exists in the dev database (provenance above) and renders correctly. **BLOCKED** on your confirmation of the approved text and photograph, and on checking that production holds the same (not accessed). The dev copy points its image at a production URL |
| 2 | **Contact details and social links** | **BLOCKED.** The dev Contact record holds a placeholder phone (+1 (555) 123-4567) and placeholder address. The phone has no show/hide switch, so it would be published as is; the address is hidden. The e-mail addresses are personal ones; the Instagram link is real. Approved public details are needed |
| 3 | **E-mail delivery** | **ENV.** Contact form and order notifications have never been sent from a test environment by design. If no contact record exists the code falls back to a hard-coded address |
| 4 | **Real images and descriptions** | **BLOCKED.** Only synthetic test images exist in the test data |
| 5 | **First-shipment reconciliation** | **BLOCKED.** Until the received units are inspected and made Available with sizes, public in-stock artworks correctly show "Currently Unavailable" |
| 6 | **Legacy pricing** | **Open decision.** 81 legacy sizes (multiplier 1.75 against 2.25 today). The bulk action can no longer reprice them silently; reconciliation still needs your decision (default proposed: rounding-only) |
| 7 | **Pending migration** | `migrate_arch_inv10_customer_pricing.sql` is not applied anywhere real; needs approval and a verified backup. The code works with or without it |
| 8 | **Pricing-country trust** | Known limitation (A.3). Not a defect; your choice of mitigation |
| 9 | Unresolved data-integrity or security defect | **None known** after this round; findings X-01 to X-08 and FIX-02 are fixed |

## E. Final Gate 3A recommendation: **PARTIAL**

*Evidence for passing the technical part:* all 358 backend and 116 frontend tests pass, with and without the migration; `128 / 128` browser checks pass from a fresh environment; the build compiles; every confirmed defect from your testing and from the whole-screen review is fixed or documented; screens agree with the data and with the public site.
*Why not PASS:* section D. The original walkthrough was never run against the real first-shipment data, real content or a staging deployment; items marked **ENV** or **BLOCKED** cannot be closed locally; a few rows in the matrix are API-level only or not tested. Automated success is not release readiness.

## F. Minimal remaining owner actions

1. **Visual spot-check (about 10 minutes, nothing to reproduce).** In the manual environment (credentials: `Get-Content "$env:USERPROFILE\.chitrakala-gate3a-retest\admin-credentials.txt"`): `http://localhost:3000/about?geo=US` (your real About content), `http://localhost:3000/contact?geo=US` (synthetic contact), `http://localhost:3000/ckk-secure-admin/shipments/2` (CLOSED wording; dates show "Not recorded" because it was created before the fix), `…/shipments/4` (READY_TO_SHIP note), `…/physical-inventory`, `…/review-queue`. The screenshot pack is in the evidence folder (`F-customer`, `D-shipments`, `E-inventory`, `H-responsive`).
2. Confirm the **approved About text and photograph** (and whether production matches).
3. Provide the **approved Contact details** (and decide whether the phone should have a show/hide switch).
4. Decide the **legacy size-price policy** (rounding-only, or rebase to today's settings).
5. Choose the **pricing-country** option (A.3: accept / verified header / ask the ship-to country).
6. Approve **Gate 3B** (staging) and the **migration with a verified backup**.

## G. Release safety

Nothing was pushed, merged, deployed or run against staging or production. Operations that **do** remain, each needing your explicit approval: (1) verified backup, then the customer-pricing migration on staging, later on production; (2) deployment of this branch to staging (Gate 3B) and the controlled e-mail test; (3) loading real About / Contact content and real images; (4) first-shipment reconciliation and any legacy repricing (separate backup and approval); (5) production deployment after Gate 3B passes. The branch is ready for review; do not merge until items 1–2 and the content blockers are resolved.
