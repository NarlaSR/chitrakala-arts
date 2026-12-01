# ARCH-INV-10 Gate 3A — Revised acceptance criteria and targeted retest

**Date:** 2026-11-27, updated 2026-11-28 (section 7) · **Branch:** `feature/ARCH-INV-10-inventory-ops-hardening` (local commits only; nothing pushed)

`UI-WALKTHROUGH.md` stays the historical source of truth and is **not edited** (original W-IDs unchanged). This document records only the places where acceptance criteria change, the supplemental checks, and the targeted retest. Automated tests are **not** a manual Gate 3A acceptance.

## 1. Revised acceptance criteria (replace the original expected result for these IDs only)

| ID | Original expectation | Revised expectation | Why |
|---|---|---|---|
| **W6.7** | A DAMAGED unit (G3R-02): *Mark Available* → allowed; G3R-02 has 3 AVAILABLE | A DAMAGED unit offers **no** *Mark Available*. It offers *Request Re-inspection* → status Needs Inspection → *Record Recovery Inspection* (notes required) → Inspected → *Mark Available*. Direct DAMAGED → AVAILABLE is refused by the server (HTTP 400). The unit is not a reservation candidate until it is AVAILABLE. Movement history shows DAMAGED, ADJUSTED, INSPECTED, ADJUSTED with admin name and time. | Approved decision D4 (2026-11-27) |
| **W7.3** | Filter ADJUSTED = exactly **230** rows | 230 plus one ADJUSTED row for every *Mark Available* and *Needs Inspection* action performed earlier in the walkthrough (W6.3, W6.7). The walkthrough's own order makes "exactly 230" impossible. | W7.3 investigation: both transitions write ADJUSTED (`_piMovementType`) |
| **W5.14** | "record actual" | Superseded by approved decision D3 (2026-11-28): cancelling the DRAFT shipment archives its units with an audit trail (section 7). |
| **W2.5 / W10.4** | Opens normally | Unchanged (availability wording is decision D6). | D6 pending |

## 2. Supplemental checks (not original W-IDs — keep separate)

| ID | Check |
|---|---|
| **SUP-CUR-1** | US customer: artwork page, size selector, request cart modal and confirmation page all show USD for the same size (for example XL `$84.00`). No `₹` anywhere in the journey. |
| **SUP-CUR-2** | India customer (`?geo=IN`): `₹` everywhere. |
| **SUP-CUR-3** | International customer (for example `?geo=GB`): USD with the existing 15% markup, identical on page, size selector, modal and confirmation. |
| **SUP-CUR-4** | Admin → the new order shows the original INR/USD snapshots unchanged. |

## 3. Targeted manual retest

Use a new disposable scratch database (section 4). Fake names, `…@example.invalid`, no Contact form, no *Fetch FX rate*, no maintenance toggle (as in the walkthrough rules).

| ID | Action | Expected |
|---|---|---|
| **W4.9** | In Settings note the FX rate and multiplier. Open a public IN_STOCK artwork with a stored USD price, change the pricing settings, then edit the artwork, change **only** the description and save. | The USD price shown in the list and on the public page is **unchanged**; the edit form says "Stored USD Price (unchanged, read-only)". Changing the INR price recalculates USD with the current settings. |
| **W3.2, W4.6, W4.7** | Repeat their saves. | No USD change unless INR changed. |
| **W5.12** | Shipment `G3R-WALK-001` DRAFT → … → DELIVERED, then open *Update Status*. | Options are *Delivered (current)* and *Closed*. Save *Closed* → status CLOSED. |
| **W5.13** | Open the CLOSED shipment (and the seeded CANCELLED one). | Read-only note, **no** status dropdown, no add/remove item. |
| **W6.5** | *Mark Damaged* without notes on a G3R-20 unit. | Refused (Confirm disabled; server also returns 400). |
| **W6.7 (revised)** | Mark a unit damaged with notes. Look for *Mark Available*. Then *Request Re-inspection* → *Record Recovery Inspection* with notes → *Mark Available*. | As in section 1. In Inventory Movements the unit shows DAMAGED → ADJUSTED → INSPECTED → ADJUSTED. |
| **W8.14** | Open order O6 (FULFILLED) and O7 (CANCELLED); open a CONFIRMED order. | O6/O7: read-only status and the message "A final status cannot be changed"; no dropdown, no Save. CONFIRMED: dropdown without Fulfilled. |
| **W9.1, W9.3, W10.1** + SUP-CUR-1..4 | Force `?geo=US` and walk page → add to request → modal → submit → confirmation. | See section 2. |
| **W10.6** | Open About and Contact on the scratch site (no About row exists). | About: "Our story page is being prepared…" with a Contact link (not "Unable to load about page content."). Contact: "Our contact details are being updated…". |
| **W2.3 / W10.2–W10.4** | Open public artworks without images. | A neutral "Image coming soon" placeholder, no broken-image icon, no huge blank area. |
| **W5.7** | Remove an item from a draft shipment. | A confirmation dialog appears; Cancel keeps the item. |
| **W7.2** | Movements page with more than 100 rows. | The count line shows "more available: Load next page"; it loads the next 100. |
| **W7.3** | Filter ADJUSTED. | Total = 230 + the number of Mark Available / Needs Inspection actions you performed. List the newest ADJUSTED rows to confirm their notes. |
| **W11.4** | Replace `authToken` with `garbage` and reload an admin page. | Redirected to login with "Your admin session has expired or is no longer valid. Please sign in again." |
| **W10 header** | Public site at a narrow desktop width (about 900 px) with the full menu. | Links wrap onto a second line; no horizontal scrollbar in the header. (Not yet verified.) |

Required synthetic fixtures: the original Gate 3A fixture set (`FIXTURE-PLAN.md`, unavailable to this session). Items W6.7 and W8.14 need a unit that can be damaged and an order in each terminal status.

## 4. Commands (Windows PowerShell)

**Prerequisite:** local PostgreSQL 18 running on port 5433 (service `postgresql-x64-18`); Node 22; `npm install` already done in the repo root and in `server\`. These commands never touch staging or production, and `chitrakala_dev` is only **read** (schema dump).

### 4.1 Create a disposable scratch database (once)

Run from `C:\Development\Projects\chitrakala-arts`. Replace the password placeholder; do not paste it anywhere else.

```powershell
$env:PGPASSWORD = '<local postgres password>'
$pg = 'C:\Program Files\PostgreSQL\18\bin'
& "$pg\psql.exe" -h localhost -p 5433 -U postgres -d postgres -c "CREATE DATABASE chitrakala_scratch_fixes"
& "$pg\pg_dump.exe" -h localhost -p 5433 -U postgres -s --no-owner --no-privileges -d chitrakala_dev -f "$env:TEMP\schema_only.sql"
& "$pg\psql.exe" -h localhost -p 5433 -U postgres -d chitrakala_scratch_fixes -q -f "$env:TEMP\schema_only.sql"
& "$pg\psql.exe" -h localhost -p 5433 -U postgres -d chitrakala_scratch_fixes -q -f server\dbMigration\migrate_arch_inv08_reservation_constraint.sql
```

Expected: `CREATE DATABASE`, then no errors. (If the database already exists, drop it first: `& "$pg\psql.exe" -h localhost -p 5433 -U postgres -d postgres -c "DROP DATABASE chitrakala_scratch_fixes"`.)

### 4.2 Backend regression tests

Run from `C:\Development\Projects\chitrakala-arts\server`. The suites refuse any database that is not loopback and named `chitrakala_scratch_*`. They must run one file at a time (they share the database).

```powershell
$env:DATABASE_URL = 'postgresql://postgres:<local postgres password>@localhost:5433/chitrakala_scratch_fixes'
node --test --test-concurrency=1 (Get-ChildItem tests -Filter *.test.js | ForEach-Object { "tests/$($_.Name)" })
```

Expected at the time of writing: `# tests 304`, `# pass 304`, `# fail 0`. Clear the variable afterwards: `Remove-Item Env:DATABASE_URL, Env:PGPASSWORD`.

### 4.3 Frontend tests and production build

Run from `C:\Development\Projects\chitrakala-arts`:

```powershell
$env:CI = 'true'; npx react-scripts test --watchAll=false
Remove-Item Env:CI
npm run build
```

Expected: `Test Suites: 3 passed`, `Tests: 55 passed`; then `Compiled successfully.`

### 4.4 Manual retest environment

Do not point the backend at `chitrakala_dev` for the retest. Start the backend against the scratch database from `C:\Development\Projects\chitrakala-arts\server`, with throwaway credentials, then the frontend in a second window:

```powershell
$env:DATABASE_URL = 'postgresql://postgres:<local postgres password>@localhost:5433/chitrakala_scratch_fixes'
$env:PORT = '5000'; $env:CONTACT_FORM_DRY_RUN = 'true'; $env:JWT_SECRET = [guid]::NewGuid().ToString('N'); $env:DEFAULT_ADMIN_PASSWORD = [guid]::NewGuid().ToString('N').Substring(0,16)
"Throwaway admin password: $env:DEFAULT_ADMIN_PASSWORD"
node server.js
```

```powershell
# second window, from C:\Development\Projects\chitrakala-arts
npm start
```

Expected: backend prints `Server running on port 5000`; the site opens on `http://localhost:3000`; admin at `http://localhost:3000/ckk-secure-admin` (first user `admin` is created on an empty `users` table). Seed the original fixtures with the Gate 3A runner's fixture step (not part of this repository).

## 5. Gate 3B read-only verification (staging only after your explicit authorization)

None of these change data. Do not run them against production without a separate approval.

```powershell
# About page present? (read-only GET; replace the placeholder with the staging API base URL)
Invoke-WebRequest -Uri '<STAGING_API_BASE_URL>/api/about' -Method Get -UseBasicParsing | Select-Object StatusCode
```

Expected: `200`. A `404` means no About content exists in that database (the public page now shows a friendly message, but the site should have content before launch: decision D5).

Read-only SQL for decision D3 (run in a read-only session against staging when authorized; shown here for review only):

```sql
-- Units still PENDING_SHIPMENT on cancelled shipments (D3)
SELECT s.id, s.reference_number, count(pi.id) AS pending_units
FROM shipments s JOIN physical_inventory pi ON pi.shipment_id = s.id
WHERE s.status = 'CANCELLED' AND pi.status = 'PENDING_SHIPMENT'
GROUP BY s.id, s.reference_number;
```

## 6. Release readiness (summary)

- Another **local validation by a person** (section 3) is recommended before Gate 3B: the automated results and one scripted browser pass do not replace it.
- Blockers before Gate 3B: owner review of decisions D1, D2, D3, D5, D6; manual retest of section 3 passing; explicit authorization for Gate 3B and a backup plan.
- No production or staging change is required by these fixes other than deploying code; no schema migration was added.

## 7. Customer-readiness retest (added 2026-11-28 for decisions D1–D6)

Original W identifiers are unchanged. **SUP-** items are supplemental (not in `UI-WALKTHROUGH.md`). Use the same disposable scratch environment as section 4.4, and start the backend with `$env:CONTACT_FORM_DRY_RUN = 'true'` so the contact form can be tested without sending e-mail. `FIXTURE-PLAN.md` is unavailable: fixture ids below are the `G3R-xx` ids named in the walkthrough, and their categories are whatever was seeded. Times are estimates for one person.

### 7.1 What needs special fixtures or database setup

| Item | Needs |
|---|---|
| SUP-AVL-1..4 | G3R-01 with one **Available** unit for a size and **none** for another (the original fixtures provide Small ×2 Available and Large with no Available unit); G3R-03 (sold out); G3R-10 (made to order); G3R-18 (sized, units without a size) |
| SUP-D3 | A DRAFT shipment with at least two manifest units (create `G3R-WALK-002` and add G3R-05) |
| W6.7 revised | A unit that can be damaged then recovered (G3R-02 or a G3R-20 unit) |
| W10.6 / SUP-CON | Optional: contact details saved in admin Contact (synthetic values such as `info@example.invalid`); About row absent or present |
| SUP-PRC | Settings page FX rate and multiplier visible; an artwork whose INR you may change |

### 7.2 Original checklist items

| ID | URL / where | Actions | Expected | Evidence | Time |
|---|---|---|---|---|---|
| **W3.2** | Admin → artwork list → G3R-01 → Edit | Change the Medium size price (2000 → 2100) and save. Do not touch anything else. | Saved. The artwork's USD price in the list is unchanged (the INR price of the artwork itself did not change). The Medium size shows the same rounding style as before (whole dollars). | list + public page screenshots | 4 min |
| **W4.9** | Admin → G3R-13 → Edit | First change the FX rate in Settings (note old and new). Save G3R-13 **without** changing any price. | Edit form says "Stored USD Price (unchanged, read-only)"; after saving, the USD price is **unchanged**. Then change the INR price: the new USD follows the tiers (under $100 ends in .99, $100–$499 ends in 9, $500+ multiple of $50). | before/after screenshots | 6 min |
| **W5.12** | Admin → Shipments → `G3R-WALK-001` | Advance to DELIVERED, open Update Status. | Options: Delivered (current), Closed. Save Closed → CLOSED. | screenshot | 3 min |
| **W5.13** | CLOSED and seeded CANCELLED shipments | Open each. | Read-only note, no dropdown, no add/remove item. | screenshots | 2 min |
| **W5.14** | Seeded `G3R-SHIP-DRAFT` (DRAFT with G3R-19 units) | Choose Cancelled; try Save with no reason; then enter a reason and confirm the dialog. | "A cancellation reason is required." first. Then status CANCELLED, read-only; Physical Inventory lists the units as **Archived**; Inventory Movements shows one **Archived** event per unit with "Shipment cancelled from DRAFT / READY_TO_SHIP: …" and your admin name; the artwork's availability alert no longer shows incoming stock. (This replaces "record actual".) | shipment, inventory and movements screenshots | 6 min |
| **W6.7 (revised)** | Shipment detail → Physical Inventory (G3R-02 unit) | Mark Damaged with notes. Look for Mark Available. Request Re-inspection → Record Recovery Inspection with notes → Mark Available. | No Mark Available while damaged. Recovery needs notes. History: Damaged, Adjusted, Inspected, Adjusted with admin and time. While damaged or recovering the artwork page shows that size as Currently Unavailable. | screenshots incl. movements | 8 min |
| **W7.3** | Inventory Movements | Filter type ADJUSTED after W6. | Total = 230 + one per Mark Available / Needs Inspection action you performed (W6.3, W6.7); list the newest rows and read their notes. | screenshot | 3 min |
| **W8.14** | Order Requests → O6 (FULFILLED), O7 (CANCELLED), a CONFIRMED order | Open each. | O6/O7: read-only status, "A final status cannot be changed", no dropdown or Save. CONFIRMED: dropdown without Fulfilled. | screenshots | 3 min |
| **W9.1** | `/art/G3R-01?geo=US` | Select Small → Add to Request → open the cart (🛒) → submit (fake name, `…@example.invalid`). | Cart shows the Small price in USD with **In Stock**; confirmation shows the same USD amount and "In stock when requested". No ₹. | cart + confirmation screenshots | 5 min |
| **W9.2** | Admin → Order Requests | Open the new order. | NEW; line shows Small, base INR and base USD snapshot. | screenshot | 2 min |
| **W9.3** | `/art/G3R-10?geo=US` | Add (made to order) and submit. | Cart and confirmation say **Made to Order**; USD price; snapshot availability MADE_TO_ORDER in admin. | screenshots | 4 min |
| **W10.1** | `/art/G3R-01?geo=US` | Open the page; change the selector. | Sizes with USD prices; the availability label and the button follow the selected size. | screenshots | 3 min |
| **W10.2** | `/art/G3R-14` | Open. | Single price and free-text dimensions; availability reflects its stock. | screenshot | 1 min |
| **W10.3** | `/art/G3R-10`, `/art/G3R-11` | Open. | **Made to Order**, orderable. | screenshots | 2 min |
| **W10.4** | `/art/G3R-18` | Open; select Small. | **Currently Unavailable** for Small (units carry no size), button disabled, note with a Contact link. (Replaces "opens normally".) | screenshot | 2 min |
| **W10.6** | `/about`, `/contact` | Open both. | About: story content, or "Our story page is being prepared…" if no content row exists (never "Unable to load…"). Contact: the saved details (or "being updated" if none). | screenshots | 3 min |

### 7.3 Supplemental checks

| ID | URL / where | Actions | Expected | Time |
|---|---|---|---|---|
| **SUP-CUR-1..3** | `/art/G3R-01?geo=US`, `?geo=IN`, `?geo=GB` | Same size on page, selector, cart modal, confirmation. | US: `$` amount; IN: `₹`; GB: US amount x 1.15 (for example `$84.00` → `$96.60`), **identical on all four screens**, markup applied once. | 8 min |
| **SUP-CUR-4** | Admin → Order Requests | Open an order made from GB. | Admin shows the base INR and USD snapshots only (documented gap: the quoted international amount is not stored). | 2 min |
| **SUP-AVL-1** | `/category/<G3R-01's category>?geo=US` | Look at the cards. | Cards show **In Stock**, **Made to Order** or **Currently Unavailable** consistently with the artwork pages (G3R-03 → Currently Unavailable). | 4 min |
| **SUP-AVL-2** | `/art/G3R-01` | Compare sizes. | A size with an Available unit is In Stock; a size with none (sold, reserved, damaged, in transit, archived) is Currently Unavailable; units without a size never make a sized size In Stock. | 4 min |
| **SUP-AVL-3** | Admin order: reserve then release a unit of G3R-01 Small | Reload `/art/G3R-01` after each step. | Reserved → that size drops to Currently Unavailable if it was the last unit; released → back In Stock. | 6 min |
| **SUP-AVL-4** | `/art/G3R-03` | Open. | Currently Unavailable, button disabled, Contact link; no price promise implied. | 1 min |
| **SUP-PRC** | Admin → add a new artwork priced so the USD falls near $99.99 / $100 / $499 / $500 (set the FX rate to 100 and the multiplier to 1: INR 9999 / 10000 / 49900 / 50001) | Save and read the USD price in the list and on the public page. | 99.99 / 109 / 499 / 550; preview in the form equals the saved value. **Restore the FX settings afterwards.** | 8 min |
| **SUP-CON-1** | `/contact` | Wait 4 seconds, fill the form with synthetic data, submit (dry-run backend). | "Thank you for your message…". The backend log says the message was validated and NOT emailed. | 3 min |
| **SUP-CON-2** | `/contact` | Submit with a 5-character message; with a bad e-mail. | A plain-language validation message, no technical text. | 2 min |
| **SUP-CON-3** | Admin → Contact | Open the Contact admin page. | It loads the saved details (it could not before) and can save. | 3 min |

**Total estimated time:** about 1 hour 50 minutes including setup of the fixtures that already exist.

### 7.4 Not testable locally (Gate 3B, read-only or controlled)

- Real e-mail delivery of the contact form and of order notifications (Resend key, domain, inbox).
- Production About and Contact content (placeholders, approval).
- Whether production has cancelled draft shipments with PENDING_SHIPMENT units (read-only query in section 9 of the plan).

## 8. Release preparation: prerequisites before Gate 3B (staging)

The branch is ready for **targeted local manual retesting** (section 7). It is not ready for customers. Gate 3B must not start until all of these hold:

1. **Manual retest passed** (section 7) on a disposable local database, with evidence saved outside the scratch directory.
2. **Owner decisions recorded:** D2-M (store tiered USD for size variants: needs a schema change), D1-Q (store the quoted amount on order lines: needs a schema change), D3b (READY_TO_SHIP cancellations), D6-R ("Request availability" action), rounding of the marked-up international USD, confirmation that the $50 premium increment is acceptable. If a schema change is approved it needs its own migration review, a staging run and a backup. **The current code needs no migration.**
3. **Customer content approved by the owner** (checklist in section 9 of the plan): About story, art forms, artist biography, process, commitment; Contact e-mail, phone, address, hours, social links, inbox for form messages. No placeholder values may remain.
4. **E-mail delivery verified** in a controlled way on staging: `RESEND_API_KEY`, verified sending domain (`info@chitrakala-arts.com`), `INQUIRY_EMAIL`; one deliberate test message to an inbox you control; the order-notification e-mail as well. `CONTACT_FORM_DRY_RUN` must **not** be set on staging or production (it is also ignored when `NODE_ENV=production`).
5. **First shipment reconciled in the inventory:** every received piece has a physical unit that was received, inspected and made Available **with its size recorded**, linked to its SKU/artwork. Until then every public in-stock artwork shows "Currently Unavailable" (decision D6). No synthetic G3R data may be migrated or published.
6. **Backup before any staging or production change:** a verified database backup (use the project's backup procedure; never pass `DATABASE_URL` to `pg_dump -d`), plus a rollback plan for the code.
7. **Read-only staging checks** (no writes): `GET /api/about`, `GET /api/contact` (no placeholders), the D3 identification query (section 9 of the plan), the exact HTTP codes for W11.1/W11.3 (401) and W11.2 (200), and the public availability of a sample of artworks.
8. **Approval gates:** your explicit written authorization for Gate 3B; a separate authorization for any production change; no deployment or merge to `main` before then.

## 9. Targeted manual retest for D2-M, D1-Q, D3b and D6-R (added 2026-11-28)

Only the workflows affected by the 2026-11-28 launch decisions. Original W identifiers are kept; SUP- items are supplemental. Use the scratch environment of section 4.4, **with the migration applied** to that scratch database:

```powershell
# from C:\Development\Projects\chitrakala-arts  (scratch database only; PGPASSWORD set as in 4.1)
& "$pg\psql.exe" -h localhost -p 5433 -U postgres -d chitrakala_scratch_fixes -q -f server\dbMigration\migrate_arch_inv10_customer_pricing.sql
```

Expected: no output and no error (running it twice is also fine). To test the legacy path afterwards, set a size back to legacy: `UPDATE artwork_sizes SET price_usd = NULL WHERE id = <id>;`. Rollback for the scratch database: `-f server\dbMigration\rollback_arch_inv10_customer_pricing.sql`.

| ID | URL / where | Actions | Expected | Evidence | Time |
|---|---|---|---|---|---|
| **W3.2** | Admin → artwork list → G3R-01 → Edit | Change only the Medium size INR price (2000 → 2100) and save. | The Medium USD preview says "new, tiered" before saving; after saving, Medium's USD follows the tiers (under $100 ends .99, $100–$499 ends 9, $500+ multiples of $50); Small/Large show "published (legacy), unchanged" and keep their USD. | form + public page screenshots | 6 min |
| **W4.9** | Admin → G3R-13 → Edit | Change the FX rate in Settings, then save G3R-13 changing nothing. | Artwork USD and every size USD are unchanged (previews say "stored/published, unchanged"). | before/after screenshots | 5 min |
| **SUP-PRC-2** | Admin → new artwork with sizes priced so USD ≈ 99.99 / 109 / 499 / 500 / 550 (set FX 100, multiplier 1; INR 9999 / 10000 / 49900 / 49901 / 50001; restore settings afterwards) | Save; read the USD in the list and on the public page. | 99.99 / 109 / 499 / 500 / 550; preview = saved = public. | screenshots | 8 min |
| **W9.1 (US)** | `/art/G3R-01?geo=US` | Select Small → Add to Request → open the cart (🛒) → submit (fake name, `…@example.invalid`). | Cart: Small in USD, **In Stock**, "Estimated total". Confirmation: same USD amount and total; "In stock when requested". | cart + confirmation | 5 min |
| **SUP-CUR-5 (international)** | `/art/G3R-01?geo=GB` | Same flow. | Every price is the US price × 1.15 rounded to the cent once (for example `$48.99` → `$56.34`), identical on page, selector, cart, total and confirmation. | screenshots | 5 min |
| **SUP-CUR-6 (India)** | `/art/G3R-01?geo=IN` | Same flow. | `₹` everywhere; confirmation shows INR with an INR total. | screenshots | 4 min |
| **SUP-QUOTE-1** | Admin → Order Requests → the three orders above | Open each. | Each line shows "Quoted to customer" with currency, unit price (× quantity = line total), country and basis ("USA (USD)", "International (USD + 15%)", "India (INR)"); the list shows the quoted total; base INR and USD columns remain. | screenshots | 4 min |
| **SUP-QUOTE-2** | Admin → Settings / artwork | Change the artwork's INR price after an order was placed. | The earlier order's quote does not change. | screenshots | 3 min |
| **W9.3** | `/art/G3R-10?geo=US` | Add (made to order) and submit. | **Made to Order**, USD quote and total; no availability request marker. | screenshots | 4 min |
| **W10.4 / SUP-AVL-5** | `/art/G3R-18?geo=US`, select Small (no eligible Small stock) | Click **Request Availability**, open the cart, submit. | Label "Currently Unavailable"; button "Request Availability"; cart line "Availability request" with the notice "does not reserve … not guaranteed … not in stock"; confirmation tags the line "Availability request". | screenshots | 6 min |
| **SUP-AVL-6** | Admin → Order Requests | Open that order. | List badge "Availability request"; line tag "Availability request (not in stock when asked)"; no reserved unit; Physical Inventory and `/art/G3R-18` unchanged (still Currently Unavailable). | screenshots | 4 min |
| **SUP-AVL-7** | Admin → that order → confirm → Reserve Inventory on G3R-18 Small | Try the picker. | No candidates (units carry no size): the message explains the missing size. The request cannot be fulfilled without a reserved unit. | screenshot | 4 min |
| **W5.14 (D3)** | Shipment `G3R-SHIP-DRAFT` | Cancel with a reason. | Units Archived, movements Archived with reason, admin, time; read-only. | screenshots | 5 min |
| **SUP-D3b-1** | New shipment `G3R-WALK-003` with 2 units → Ready to Ship | Cancel: first with no reason, then with a reason. | "A cancellation reason is required."; then CANCELLED, both units Archived, one Archived movement each. | screenshots | 6 min |
| **SUP-D3b-2** | Same, but first mark one unit Received in the database (`UPDATE physical_inventory SET status='RECEIVED' WHERE id=<unit>`) | Cancel. | Refused (409): the message names the unit; nothing changes. | screenshot | 4 min |
| **W6.7 (revised), W7.3, W8.14, W5.12, W5.13** | as in section 7 | Repeat quickly. | Unchanged results. | screenshots | 10 min |
| **SUP-CON-1** | `/contact` (backend started with `CONTACT_FORM_DRY_RUN`) | Submit the form with synthetic data. | Thank-you message; log says NOT emailed. | screenshot | 3 min |
| **SUP-ADM-1** | Admin Dashboard | While logged in, press F5 on `/ckk-secure-admin/dashboard`. | The Dashboard reloads (no redirect to login). | screenshot | 1 min |

**Estimated total:** about 1 hour 45 minutes. Needs the migration applied to the scratch database and, for SUP-AVL-5/6/7, a sized artwork whose chosen size has no AVAILABLE unit with that size (G3R-18 in the original fixtures).

### 9.1 Commands for the automated checks (updated counts)

Backend (from `C:\Development\Projects\chitrakala-arts\server`, scratch database URL as in 4.2): `node --test --test-concurrency=1 (Get-ChildItem tests -Filter *.test.js | ForEach-Object { "tests/$($_.Name)" })` → `# tests 333`, `# pass 333`, `# fail 0` (the suite applies and rolls back the migration itself on that scratch database). Frontend and build as in 4.3 → `Test Suites: 4 passed`, `Tests: 69 passed`; `Compiled successfully.`

### 9.2 Gate 3B additions (read-only unless authorized)

- Before any migration on staging: take a verified backup; record `SELECT count(*) FROM artwork_sizes; SELECT count(*) FROM order_request_items;`.
- After it: `SELECT count(*) FROM artwork_sizes WHERE price_usd IS NOT NULL;` is 0; the new columns exist; the site still shows the same sized prices as before (compare a sample of 5 sized artworks).
- Optional, owner-approved only: the legacy reconciliation report (`node scripts/size_usd_reconciliation_report.js` with `DATABASE_URL` pointing at staging by the staging procedure) and the freeze/repricing proposal in section 10.4 of the plan.

## 10. Gate 3A targeted manual acceptance session (prepared 2026-11-29)

An isolated retest environment is **running now** for manual review: a scratch database `chitrakala_scratch_retest` (schema copied read-only from `chitrakala_dev`, then both migrations applied, then synthetic fixtures), a local backend on port 5000 and the frontend on port 3000. The backend is started only against that scratch database, with the contact form in dry-run mode and no e-mail key. Nothing connects to `chitrakala_dev`, staging or production.

### 10.1 Commands (Windows PowerShell)

Run from `C:\Development\Projects\chitrakala-arts\server`:

| Purpose | Command | Expected |
|---|---|---|
| Is it running? | `node scripts/retest/retest-env.js status` | Scratch database present; backend and frontend RUNNING; fixture ids listed |
| Show the admin login | `Get-Content "$env:USERPROFILE\.chitrakala-gate3a-retest\admin-credentials.txt"` | URL, username `admin`, a throwaway password (scratch only). The password is never written to any log |
| Start (if stopped) | `node scripts/retest/retest-env.js up` | Creates anything missing, seeds fixtures once, starts both servers (first frontend compile about a minute) |
| Fresh fixtures (after you changed data) | `node scripts/retest/retest-env.js reset` | Stops, drops and recreates the scratch database with the original fixtures and restarts |
| Stop only | `node scripts/retest/retest-env.js stop` | Both servers stopped; database kept |
| **Cleanup when the review is finished** | `node scripts/retest/retest-env.js cleanup` | Stops everything, drops `chitrakala_scratch_retest`, deletes `%USERPROFILE%\.chitrakala-gate3a-retest` (credentials, logs, state). Verify with `node scripts/retest/retest-env.js status` (database absent) |
| Logs (no secrets) | `Get-Content "$env:USERPROFILE\.chitrakala-gate3a-retest\backend.log" -Tail 40` | Backend log |

URLs: customer site `http://localhost:3000` (force a country with `?geo=US`, `?geo=GB`, `?geo=IN`); admin `http://localhost:3000/ckk-secure-admin`; API `http://localhost:5000/api`. If a port is busy, run `stop` first. Do not run the backend test suites against this database (they alter users and the migration); they use their own throwaway database.

### 10.2 Synthetic fixtures (all titles end "(synthetic fixture)"; e-mails use `@example.invalid`)

| Artwork (URL `/art/<id>?geo=US`) | Category | What it is | Public state with the fixtures |
|---|---|---|---|
| `G3R-01` Lotus Mandala | Dot Mandala | Sizes Small/Medium/Large (legacy: no persisted USD) and XL (persisted, tiered); real generated image | Small and Medium **In Stock**; Large and XL **Currently Unavailable** (Large has only a damaged unit) |
| `G3R-02` Peacock Lippan | Lippan | Delivered shipment 1: 2 available units and 1 damaged unit (recovery test); real generated image | In Stock |
| `G3R-03` Sold-out Sun Mandala | Dot Mandala | Only a sold unit | **Currently Unavailable** |
| `G3R-04` Block-print Panel | Textile | One available unit | In Stock |
| `G3R-10` / `G3R-11` | Dot Mandala / Lippan | Made to order (G3R-11 is sized) | **Made to Order** |
| `G3R-13` | Textile | Public, no SKU yet (W4.9 save test) | In Stock |
| `G3R-14` | Lippan | Single price, free-text dimensions | In Stock |
| `G3R-18` | Dot Mandala | Sized Small/Large (legacy USD) with only **size-less** units | **Currently Unavailable** for both sizes |
| `G3R-05`, `G3R-19`, `G3R-20`, `G3R-21` | – | Hidden artworks used by shipments | not public |

Shipments (`/ckk-secure-admin/shipments/<id>`): 1 `G3R-SHIP-DELIVERED` (DELIVERED: G3R-02 ×3 incl. one damaged unit, G3R-20 ×2); 2 `G3R-SHIP-CLOSED`; 3 `G3R-SHIP-DRAFT` (G3R-19 ×2); 4 `G3R-SHIP-READY` (READY_TO_SHIP, G3R-21 ×2); 5 `G3R-SHIP-CANCELLED`. For SUP-D3b-2 create your own `G3R-SHIP-MIXED` or follow section 9. Order requests (`/ckk-secure-admin/order-requests`): #1 NEW (US), #2 CONFIRMED (GB, G3R-01 Small, for reservation), #3 FULFILLED (IN), #4 CANCELLED (US), #5 NEW with two **availability requests** (US), #6 NEW with no quote (older-client style). Contact: a synthetic `contact-placeholder@example.invalid` only; **no real business contact content exists in this environment**.

### 10.3 Automated checks completed (not a manual acceptance)

| Area | Result |
|---|---|
| Backend suite | `node --test --test-concurrency=1` over every file in `server\tests`, run twice on a throwaway database (once starting **without** the migration, once migrated): **333 passed, 0 failed, 0 skipped** both times |
| Frontend suite / build | 69 passed (4 suites); production build compiled successfully (last run before this session's wording-only change; no frontend code changed) |
| Customer journey in the browser (scratch data) | Category page: badges In Stock / Made to Order / Currently Unavailable, prices "Prices from", real image on G3R-01 and placeholders elsewhere, all images loaded. G3R-01 page for GB, US and IN: Small/Medium/Large/XL prices GB `$27.60 / $56.35 / $83.95 / $112.69`, US `$24.00 / $49.00 / $73.00 / $97.99`, IN `₹1,000 / ₹2,000 / ₹3,000 / ₹4,000`, availability per selected size and the matching button (Add to Request vs Request Availability); G3R-10 made to order `$112.69` with the 15% note; G3R-18 and G3R-14 pages; hidden G3R-06 shows "Artwork Not Found" |
| Inquiry journey | GB customer: Small added, XL added as an availability request, cart showed the notice and "Estimated total $140.29", submit, confirmation showed the same amounts, "In stock when requested", the "Availability request" tag, the notice and "Quoted total $140.29" |
| Admin order visibility | List badge "Availability request" and quoted totals; per-line "Quoted to customer" with country and basis; availability lines flagged; FULFILLED and CANCELLED orders read-only with no dropdown; an order without a quote shows "No quote recorded"; database check: availability lines have no reserved unit and unit statuses were unchanged |
| Shipments | DRAFT and READY_TO_SHIP cancellation each demanded a reason, then archived both units and became read-only; a READY_TO_SHIP shipment with a non-pending unit was refused with a message naming the unit; DELIVERED → CLOSED saved and became read-only; archive and recovery movements carry admin, time and reason |
| Damaged recovery (W6.7 revised) | The damaged unit offered only Request Re-inspection and Archive; after re-inspection Confirm stayed disabled without notes; with notes → Inspected → Mark Available; history DAMAGED, ADJUSTED, INSPECTED, ADJUSTED |
| Pricing (W3.2, W4.9) | Editing only Medium's INR in the artwork form: preview "new, tiered", saved `$51.99`, other sizes unchanged. After changing the FX setting, saving G3R-13 and G3R-01 with no price change left every stored value unchanged |
| Contact form | Dry-run submission acknowledged without sending anything; browser validation blocks a too-short message |

### 10.4 Manual checks still required

Everything in sections 7 and 9 that needs human judgement: visual layout and responsive behaviour (including the header at about 900 px), the look of real images, the wording on the site, the reservation walkthrough on order #2, the W5.13 read-only shipments and W8.14 pages by eye, W7.2 "Load next page", W7.3 ADJUSTED count, SUP-D3b-2 as a person would do it, and the contact page with real, approved content. **Actual About and Contact business content and real e-mail delivery are pending verification**: nothing in this environment represents them, and the repository templates must not be assumed to match production.

### 10.5 Findings from this session

1. **Fixed:** the archive movement note said "Draft shipment cancelled" even for READY_TO_SHIP; it now says "Shipment cancelled from DRAFT/READY_TO_SHIP: reason" (tests updated).
2. **New business risk (legacy size prices):** see section 10.6 of the plan. About 79 of 81 legacy sizes in the local development copy would rise 22–44% if re-priced at today's FX/multiplier, because 34 artworks were priced at multiplier 1.75 and the pricing settings now say 2.25. The tier rounding alone changes them by only −$0.01 to +$10 (up to 11%). The existing "Recalculate USD prices" button would apply the same site-wide increase to artwork prices **and** to legacy size prices: do not use it before the freeze step is approved.
3. A legacy size whose artwork has no stored FX/multiplier follows the current pricing settings (it moved when the FX setting changed). In the local development copy this affects 2 sizes, both hidden.
4. The contact page relies on browser validation for the minimum message length.

## 11. Manual Test 1 failure: W2.3 image presentation and SUP-CUR-5 UK pricing (fixed 2026-11-29)

Manual Test 1 (`/art/G3R-01?geo=GB`) failed on two points. Both are corrected and re-verified in the scratch environment (the scratch database was reset so the new fixture images are loaded).

### 11.1 W2.3 — blank area and tan rectangle

| Question | Finding |
|---|---|
| Fixture or component? | **Both.** (1) The page layout was wrong: the picture frame (`.art-details-image`) stretched to the full height of the text column beside it (about 1,086 px for a 448 px picture), leaving a large white block under the image; the `<img>` also wore the frame's class and inherited the frame's white background and shadow. (2) The fixture picture itself was a flat tan square, which looked like a broken placeholder. |
| Fix | The frame now hugs the picture (`align-self: start`, centred, soft neutral background); the picture scales to fit (`width: auto; max-width: 100%; height: auto; max-height: min(75vh, 720px); object-fit: contain`), so it is **never cropped or distorted**; the duplicate class was removed. Category cards use `object-fit: contain` on the same neutral background (they used `cover`, which cropped non-square pictures). |
| Placeholder | A finished graphic replaces the bare box: a quiet mandala line motif with "Photograph coming soon / Handcrafted artwork" (`public/assets/images/placeholder.svg`). It is used when an artwork has no image or its image fails to load. |
| Fixture images | G3R-01 (3:4 portrait) and G3R-02 (4:3 landscape) are now **clearly synthetic test targets** ("SYNTHETIC TEST IMAGE… not a product photograph") with a true circle, frame and corner labels so any cropping or distortion is obvious. No generated artwork stands in for a real photograph. |
| Measured | G3R-01: picture 432 × 576, ratio 0.750 = natural 900 × 1200 (0.750); frame height = picture height (no blank area). G3R-02: 544 × 408, ratio 1.333 = natural 1200 × 900. Placeholder frame 544 × 544. All images loaded. |

### 11.2 SUP-CUR-5 — UK prices shown as US prices

I could **not** reproduce wrong prices from the URL itself: with the original code, `/art/G3R-01?geo=GB` rendered `$27.60 / $56.35 / $83.95 / $112.69` in the scratch browser even with `userCountry=US` remembered. The screenshot showed exactly the US prices, so the page was in US mode. Contributing weaknesses found in the code (all fixed):

1. The override was only read **after** the first render, in an effect, and only once when the provider started; a first paint was always US, and a `?geo=` that arrived through in-app navigation (a link, or a URL pasted into an already-open app tab) was never read at all.
2. Links inside the site drop `?geo=`, and a later full reload then reverted to automatic detection (a local address resolves to the US fallback), so a tester could silently end up in US mode.
3. There was no visible sign of which pricing country was active, so a mismatch could not be spotted.

Corrections: the override is resolved before the first render; a new `GeoSync` component applies `?geo=` on every in-app address change; the override is remembered for the browser session (links without `?geo=` keep it; `?geo=auto` clears it); a dark "Test mode · pricing country GB (International: USD + 15%)" pill shows the active country whenever an override is on; and `?resetTestState=1` clears the synthetic browser state. **The override and the reset exist only in development builds**: a production build ignores both (a customer must not choose their own pricing country from the address bar, because the country decides the currency and quote).

### 11.3 Reproducible test configuration

Use the development frontend started by `node scripts/retest/retest-env.js up`:

| Purpose | URL |
|---|---|
| Clear the synthetic cart, last confirmation and remembered country, and pretend to be a UK customer | `http://localhost:3000/art/G3R-01?resetTestState=1&geo=GB` |
| UK customer (after the reset the address becomes `/art/G3R-01?geo=GB`) | `http://localhost:3000/art/G3R-01?geo=GB` |
| US / India customer | `…?geo=US` / `…?geo=IN` |
| Automatic detection again | `…?geo=auto` |

Expect the pill to show the pricing country on every page; UK prices are `$27.60 / $56.35 / $83.95 / $112.69` (Small, Medium, Large, XL), US `$24.00 / $49.00 / $73.00 / $97.99`, India `₹1,000 / ₹2,000 / ₹3,000 / ₹4,000`. The cart badge must be empty after the reset.

### 11.4 Evidence

Screenshots (new folder, existing evidence untouched): `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\Evidence\Chitrakala_Gate3A_Manual_Retest_Evidence_2026-11-29\`
- `W2.3_SUP-CUR-5_G3R-01_geo-GB_portrait-image_UK-prices.jpg`: corrected G3R-01 page, picture without blank area, UK prices, test-mode pill
- `W2.3_G3R-02_geo-US_landscape-image_detail.jpg`: landscape picture uncropped
- `W2.3_G3R-10_geo-GB_missing-image-placeholder_detail.jpg`: the new placeholder
- `W2.3_category-dot-mandala_cards_placeholders.jpg`, `W2.3_category-lippan-art_cards_landscape-image.jpg`, `W2.3_category-dot-mandala_card_portrait-image_UK-price.jpg`: category cards

Automated: frontend 81 passed (12 new tests: override parsing, production gating, session persistence, reset, first-render GB, in-app navigation, UK prices at first paint, frame/object-fit/placeholder rules); build compiled; browser measurements above. **A person must still confirm this by eye (section 11.5).**

### 11.5 Next manual verification (W2.3 and SUP-CUR-5)

1. Open `http://localhost:3000/art/G3R-01?resetTestState=1&geo=GB` (30 seconds).
2. Expect: no blank white block under the picture (a portrait test image with a round red circle that is truly round); the pill "Test mode · pricing country GB"; sizes `$27.60 / $56.35 / $83.95 (Currently Unavailable) / $112.69 (Currently Unavailable)` and the note "* Prices include 15% international markup"; empty cart.
3. Open `http://localhost:3000/art/G3R-10?geo=GB` (missing image): the "Photograph coming soon" graphic, no tan rectangle.
4. Open `http://localhost:3000/category/dot-mandala` and `/category/lippan-art` (the pill stays): cards show whole pictures (no cropping) and the placeholder graphic.
5. Evidence: three screenshots (steps 2, 3, 4). Then continue Manual Test 1 from the cart step.

## 12. Manual Test 5: green "IN STOCK" badge on an availability request (fixed 2026-11-29)

**Finding:** in Order Requests the XL line of request #7 showed a green "IN STOCK" badge beside "Availability request". The badge came from `snapshot_availability`, the **catalog** status of the artwork when the request was made (artwork-level, says nothing about the chosen size). The public site was right: it classifies the exact size from eligible physical inventory.

**Fix (admin display only; no inventory, reservation, quote or business rule changed):** the "Availability when requested" column now uses the server's request-time classification of that size (`inquiry_type`): green "In stock when requested" only for an ordinary line with stock, amber "Made to order", red "Not in stock when requested" plus "Availability request: not a reservation" for an availability request, and neutral grey "Not recorded (older request)" for lines made before the classification existed. The catalog status is kept separately as small grey text, "Catalog: in stock". Nothing is stored differently.

**Verified:** order #7 and a fresh order #8 in the scratch environment (Small green, XL red, catalog text grey). Screenshots: `MT5_admin_order-7_availability-request_corrected-row.jpg` and `MT5_admin_order-8_availability-request_corrected-row.jpg` in the evidence folder. Frontend 86 tests pass (5 new in `gate3eAdminAvailability.test.js`, including the XL line having no green badge); build compiled.

## 13. Mandatory whole-screen acceptance review (adopted 2026-11-29)

**Rule.** Every remaining Gate 3A test that touches a screen must include a **whole-screen review** of that screen in the browser, in addition to the functional assertion. A test is not "passed" while any visible section of its screen is wrong, misleading or inconsistent with the approved business rules (`docs/BUSINESS_DECISIONS.md`) and the underlying data, even if the specific assertion succeeded. Automated tests are not a substitute: they are listed separately from manual and browser checks.

**Whole-screen checklist (record each line as pass / fail / not verifiable, with the evidence):**

1. **Every visible section**: headings, help text, summary lines, empty states, error states. Read the text against the approved rule, not only against the expected value.
2. **Status badges and colours**: each badge states what is actually known (for example a green badge only for something verified, not for a catalog label).
3. **Totals and counters**: every count is reconciled with the rows or the database (chip counts add up to the total; a counter says exactly what it counts and notes what it includes or excludes).
4. **Warnings and call-outs**: the claim is true for every item listed, at the right level (artwork vs size vs unit), and says what the customer sees.
5. **Controls and navigation**: every button and link on the screen goes where its label says, and the scoped views (for example `?artwork_id=`) agree with the unscoped view.
6. **Customer-facing implication**: compare with what the public site shows for the same artwork and size (the public API/page), so an admin statement can never contradict the customer's view.
7. **Consistency after change**: after reserve, release, cancel, fulfil, damage and recovery the dashboard summary, the warnings panel and the individual rows still agree (use fixtures that can be reset; do not alter legitimate inventory data to make a screen match).
8. **Evidence**: a full-screen screenshot per screen in the evidence folder, plus the finding in the table of this section.

**Reporting.** Confirmed defects are recorded separately from items that could not be verified. A not-verifiable item stays open; it is not counted as passed.

### 13.1 Physical Inventory screen — audit result (scratch database `chitrakala_scratch_retest`, 2026-11-29)

Compared with: direct database state, `GET /api/admin/inventory-alerts`, `GET /api/admin/physical-inventory` and the public artwork API for G3R-01, G3R-03, G3R-10, G3R-11 and G3R-18.

**Confirmed defects (all fixed; legitimate inventory data was not changed):**

| # | Where | Defect | Fix |
|---|---|---|---|
| WS-1 | Inventory Availability panel, section title and help | Listed Lotus Mandala (G3R-01) under "N artworks with no available units" although Small ×1 and Medium ×1 are Available. The help text said the artworks are "still listed on the website as In Stock", which contradicts D6 (the site decides per size: Small and Medium In Stock, Large and XL Currently Unavailable). | Artwork-level wording is now size-aware: "Partly available — 2 of 4 sizes can be offered", per-size lines say "shown as In Stock" / "shown as Currently Unavailable", the title says "sizes or units that cannot be offered", a summary line splits "nothing available" from "partly available", and the help text states the D6 behaviour. API adds `public_state`, `issue`, `eligible_available_total`, `sizes_summary`. |
| WS-2 | Panel, "Not yet tracked" | G3R-18 (sized, two Available units recorded **without a size**) was listed as "no physical inventory records". It has records; no size can be offered (public site: Currently Unavailable for every size). | Moved to action required with issue `UNSIZED_STOCK_ONLY` ("No size can be offered: every recorded unit has no size"). The informational section now states that untracked sizes show Currently Unavailable on the public site. |
| WS-3 | Physical Inventory chips | "Available 10" counted every unit with that status, including 2 size-less units on a sized artwork and 1 unit on a made-to-order artwork, which cannot be offered. Nothing explained it. | A summary line under the chips: "10 units with status Available: 7 can be offered to customers, 3 cannot (…)", and a per-row tag (Offerable / Not offerable — no size recorded / Made-to-order artwork — stock not used / Artwork not shown on the website). The Size column says "Not recorded" for a size-less unit on a sized artwork. The chip itself still counts the status, as labelled. |
| WS-4 | Panel, eligibility rule for an unsized artwork | A unit carrying a size was counted as available for an artwork with no sizes, contrary to D6. | The panel uses the same rule as the public classifier (`SIZED_UNITS_ONLY` cause). |
| WS-5 | Panel, made-to-order | Made-to-order artworks were silently absent, with no explanation. | One line: "N made-to-order artworks are not listed here: they show Made to Order on the website whether or not any unit exists." |
| WS-6 | Empty state | "No physical inventory rows with status All." | "No physical inventory records." |

**Checked and correct (no change):** chip totals reconcile with the table (22 = 4+3+10+3+2) and with the database; G3R-01 rows (#1 Small SOLD, #2 Small AVAILABLE, #3 Medium AVAILABLE, #4 Large DAMAGED) match the panel; G3R-03 sold out; hidden artworks, G3R-02 (two Available units, one damaged) and G3R-04/13/14 are correctly not flagged; the panel's per-size states equal the public API (G3R-01 Small/Medium IN_STOCK, Large/XL UNAVAILABLE; G3R-18 all UNAVAILABLE; G3R-03 UNAVAILABLE; G3R-10/11 MADE_TO_ORDER); header buttons present; the `?artwork_id=G3R-01` scope banner and the chips in that scope (All 4, Available 2, Sold 1, Damaged 1) agree with the table; the Dashboard panel shows the same classification as the full panel.

**Not verifiable / open (not counted as passed):**

* After-change consistency in the **browser** (reserve → cancel → fulfil) was **not** re-run on the live scratch data, to keep the fixtures intact. It is covered by an automated database test (`D10b` in `arch_inv10_cp2_history_and_alerts.test.js`: Small ×1 reserved → ALL_RESERVED, cancel restores AVAILABLE, fulfil → SOLD_OUT, the other size and the partly-available state unchanged). It must be done manually on a scratch database that is then reset (use Manual Test 4 data).
* The panel reflects the database on load or **Refresh**; it does not update live while another administrator works. This is by design and stated on the screen ("Refresh"), but it is not a live view.
* The panel on a scoped page (`?artwork_id=`) remains site-wide, by design; the scope banner applies to the table only.
* The "Test mode · pricing country" pill appears on admin pages in this development build; it is a test-only overlay, not production behaviour (the override is disabled in production builds).

**Evidence:** `WSR1_physical-inventory_full-screen_after-fix_top.jpg` in the evidence folder.

**Automated checks (not a manual acceptance):** backend 337/337 serially on a throwaway scratch database `chitrakala_scratch_audit` (removed afterwards); frontend 100/100 (14 new in `gate3fPhysicalInventoryScreen.test.js`).


## 14. Automated acceptance (2026-11-30)

The remaining Gate 3A workflows are now automated; the owner does not need to click through the synthetic scenarios. The mapping of every original W1–W11 and supplemental test to its automated test (or to "not tested / needs staging") is in `ARCH-INV-10-gate3a-final-report.md`, section B.

**Run everything**

```powershell
# backend: a throwaway scratch database, serial (see section 4.1 / 4.2 for creating and dropping it)
cd C:\Development\Projects\chitrakala-arts\server
node --test --test-concurrency=1 (Get-ChildItem tests -Filter *.test.js | ForEach-Object { "tests/$($_.Name)" })

# frontend
cd C:\Development\Projects\chitrakala-arts
$env:CI='true'; npx react-scripts test --watchAll=false; npm run build

# browser: resets the independent e2e environment, then runs every browser test (about 8 minutes)
node e2e\run-all.js
```

The browser suite never touches the manual retest environment. Its whole-screen rule (section 13) is built in: each screen is checked for layout health, for every number against the API or database, and for consistency with the public site, and a screenshot is saved (`C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\Evidence\Chitrakala_Gate3A_Automated_Evidence_2026-11-30\`).

**New fixtures in the manual environment (existing counts unchanged):** review-queue artworks G3R-06 / 07 / 08 / 09 / 12 / 23 / 24, synthetic Contact and site settings, and the owner's **real About content** copied read-only from the dev database (`node scripts/retest/retest-env.js import-about`). Shipments #1 and #2 were created before the date fix, so they correctly show "Not recorded"; a fresh `reset` gives every shipment dates.

**Still manual / outside this environment:** actual e-mail delivery, real About / Contact approval, real images, first-shipment reconciliation, the legacy pricing decision, and the staging deployment (Gate 3B).
