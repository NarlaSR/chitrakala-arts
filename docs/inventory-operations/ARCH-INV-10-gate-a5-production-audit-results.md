# Gate A5 — read-only production audit results (2026-12-01)

**Verdict: A5 PASS (read-only audit, schema comparison, migration simulation, worksheet).** Nothing was written to production or staging; no migration, deployment, push or merge. Raw outputs stay on the owner's machine in `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\` (subfolders Reports, Working, Worksheets; not in Git; moved there on 2026-12-01 from the former `gate3b` folder in the Windows profile); this page holds only counts and artwork identifiers, no customer data. The credential files were deleted afterwards.

## 1. Verified production identity

Host `crossover.proxy.rlwy.net`, port 54308, database `railway`, **PostgreSQL 17.11** (staging is `shinkansen…`, PostgreSQL 18.6). The owner attested that the values were verified in the Railway production environment; the message did not repeat them, so the identity was corroborated from the non-secret contents of the isolated config file: it matches the production endpoint recorded in earlier releases, differs from staging, and the runner refused any other combination. Connection safeguards held: the server reported the session read-only and refused a write probe; only fixed SELECT-only files ran; the application was never started.

## 2. Production records

| Area | Finding |
|---|---|
| Artworks | **46**: 22 public In Stock, 18 public Made to Order, 1 public **Archived**, 2 hidden In Stock, 3 Needs Review (hidden) |
| SKUs | 43 with a SKU, 3 without (all non-public); **no duplicate SKU, no duplicate title** |
| Images and descriptions | **All 46 have stored image bytes** (none missing, none URL-only); no missing or very short description |
| Prices | All 46 artworks carry multiplier **2.25** (= today's setting), none "price on request". **41 sized artworks, 61 sizes, all 61 legacy** (no persisted USD). So the "1.75 vs 2.25" risk seen in the local copy does **not** exist in production; the pricing freeze is kept regardless |
| Shipments / units | One shipment, `SHIP-2026-001`, **DRAFT**, no dates, 4 manifest lines, 4 units, all `PENDING_SHIPMENT`; 4 `CREATED` movements (2026-07-31). **No unit is Available** |
| Orders | 3 requests (2 Cancelled, 1 New), 4 lines, **all 4 lines reference artworks that no longer exist**; 0 reservations; 2 open In Stock lines without a unit (their artwork is gone, so they can never be reserved) |
| Conflicts | **1 unit without a size on a sized artwork**: `art-1785182575357-0` "Timeless Tribal Harmony – Handcrafted Warli Art" (size 18" round) in the draft shipment: it could never be offered or reserved. Fix: remove that draft item and re-add it **with the size** using the corrected application (draft allows removal) |
| About / Contact | About: 4 paragraphs, 3 art forms, story image stored, image address points at the production host (correct on production). Contact: 2 e-mail addresses; **the public phone number is still the placeholder (555…) and is shown publicly** (the phone has no show/hide switch); the address is a placeholder but hidden; social links shown |

## 3. Availability impact under the new inventory rules

**All 22 public In Stock artworks (28 artwork × size rows) have no Available unit and would show "Currently Unavailable" after deployment.** 18 Made to Order artworks (28 rows) are unaffected; 9 rows are not public; 1 is the public Archived artwork (other status). This is the real production number: staging's 38 was not used. Per-artwork list: `production_availability_impact_*.csv` and the "Availability review" sheet of the worksheet.

Likely first-shipment candidates (not assumed): **12 artworks were entered on 2026-11-25**, all public In Stock with no units: Aqua Radiance, Colorful Memories (two), Floral Elegance Utility Box, Ivory Peacock, Azure Harmony, Blooming Elegance, Sweet Elegance, Royal Peacocks, Elegant Bird Lippan, Divine Ganesha Lippan, Ocean Blue & Teal Mandala. The other 10 public In Stock artworks date from February 2026 and earlier (decorative serving boards, coaster sets, wall panels, mandalas, texture art, Warli): **older stock-less listings that need the owner's review** (physically held, reproducible, or not held), never an automatic status change.

## 4. Three-way schema comparison (actual catalogs, read-only)

312 objects compared (columns with type/nullability/default/identity, primary/foreign/unique/check constraints, indexes incl. partial, sequences and owners, triggers, functions, views, extensions, enums, schemas). **249 identical in all three. 14 expected production differences = exactly the objects the reviewed migration declares** (10 columns, 4 checks), **0 unexpected drift, 0 missing expected**. 2 differences only in LOCAL development (it lacks the reservation unique constraint and index; informational). No triggers, functions, views or migration-history table exist in any of the three (schema state is established only by this comparison). Two comparison artefacts were handled and documented in the tool: PostgreSQL 18 lists NOT NULL as catalog constraints (17 does not), and CHECK lists are printed differently by 17 and 18, so they are compared by column and **set of allowed values** (identical in all three).

## 5. Migration readiness and simulation

The real production schema-only dump (DDL, no data) was loaded into a **local scratch database**, the planned migration applied, and the result compared with staging: **265 of 265 objects identical, 0 differences.** Required migration sequence for production: **only `migrate_arch_inv10_customer_pricing.sql`** (production already has the reservation constraint). Verdict: **schema-ready**. Production migration is still **not authorised**: it needs the verified backup with restore proof, the maintenance window and your explicit approval (cutover plan in the A5 runbook).

## 6. Reconciliation worksheet

`production_first_shipment_reconciliation_worksheet_*.xlsx`: 66 artwork × size rows (newest catalogue entries first), **46 of 46 actual stored thumbnails embedded** (none missing, none substituted), artwork ID, SKU, size and size ID, existing physical units, dropdowns for Received Yes/No and Condition, saleable quantity, pieces per set, notes, a read-only missing-units suggestion; plus an "Availability review" sheet (28 rows) and instructions. A three-piece set sold together is one saleable unit. Nothing was created.

## 7. Blockers and next approvals

1. **Owner: complete the worksheet** (which artworks arrived, sizes, quantities, pieces per set) and decide the handling of the 10 older stock-less listings.
2. **Owner: approved Contact details** (the placeholder phone is public today, independent of this release).
3. Owner: Railway/Vercel deployment answers (A5 assessment section D) before any deployment.
4. Then: authorise the **verified production backup with restore proof** (read-only on production), followed later by the maintenance window, migration and deployment, each approved separately.
