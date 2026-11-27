# ARCH-INV-10 Gate 3A — Revised acceptance criteria and targeted retest

**Date:** 2026-11-27 · **Branch:** `feature/ARCH-INV-10-inventory-ops-hardening` (local commits only; nothing pushed)

`UI-WALKTHROUGH.md` stays the historical source of truth and is **not edited** (original W-IDs unchanged). This document records only the places where acceptance criteria change, the supplemental checks, and the targeted retest. Automated tests are **not** a manual Gate 3A acceptance.

## 1. Revised acceptance criteria (replace the original expected result for these IDs only)

| ID | Original expectation | Revised expectation | Why |
|---|---|---|---|
| **W6.7** | A DAMAGED unit (G3R-02): *Mark Available* → allowed; G3R-02 has 3 AVAILABLE | A DAMAGED unit offers **no** *Mark Available*. It offers *Request Re-inspection* → status Needs Inspection → *Record Recovery Inspection* (notes required) → Inspected → *Mark Available*. Direct DAMAGED → AVAILABLE is refused by the server (HTTP 400). The unit is not a reservation candidate until it is AVAILABLE. Movement history shows DAMAGED, ADJUSTED, INSPECTED, ADJUSTED with admin name and time. | Approved decision D4 (2026-11-27) |
| **W7.3** | Filter ADJUSTED = exactly **230** rows | 230 plus one ADJUSTED row for every *Mark Available* and *Needs Inspection* action performed earlier in the walkthrough (W6.3, W6.7). The walkthrough's own order makes "exactly 230" impossible. | W7.3 investigation: both transitions write ADJUSTED (`_piMovementType`) |
| **W5.14** | "record actual" | Unchanged. Still record actual: units of a cancelled shipment stay PENDING_SHIPMENT until decision D3. | D3 pending |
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

Expected at the time of writing: `# tests 265`, `# pass 265`, `# fail 0`. Clear the variable afterwards: `Remove-Item Env:DATABASE_URL, Env:PGPASSWORD`.

### 4.3 Frontend tests and production build

Run from `C:\Development\Projects\chitrakala-arts`:

```powershell
$env:CI = 'true'; npx react-scripts test --watchAll=false
Remove-Item Env:CI
npm run build
```

Expected: `Test Suites: 2 passed`, `Tests: 33 passed`; then `Compiled successfully.`

### 4.4 Manual retest environment

Do not point the backend at `chitrakala_dev` for the retest. Start the backend against the scratch database from `C:\Development\Projects\chitrakala-arts\server`, with throwaway credentials, then the frontend in a second window:

```powershell
$env:DATABASE_URL = 'postgresql://postgres:<local postgres password>@localhost:5433/chitrakala_scratch_fixes'
$env:PORT = '5000'; $env:JWT_SECRET = [guid]::NewGuid().ToString('N'); $env:DEFAULT_ADMIN_PASSWORD = [guid]::NewGuid().ToString('N').Substring(0,16)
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
