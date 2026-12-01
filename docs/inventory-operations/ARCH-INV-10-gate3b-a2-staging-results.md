# Gate 3B A2 — staging backup, restore proof and migration: results (2026-11-30)

**Result: A2 PASS.** Staging only. No production access, no deployment, no push or merge, no inventory/stock/price change, `server/.env` untouched (still local development). No credential appears in this document, the logs or any commit; the temporary staging configuration file was deleted afterwards.

Executed by `server/scripts/gate3b/run_a2_staging.js`, which stops at the first failed safety condition and attempts no recovery.

| Step | Result |
|---|---|
| **1a Target** | Host `shinkansen.proxy.rlwy.net`, port 41009, database `railway`, PostgreSQL 18.6. Session read-only (server-enforced), write probe refused. The production host `crossover.proxy.rlwy.net` was the deny-host; the configuration did not match it. Configuration file was Git-ignored and restricted to the user |
| **1b Baseline** | All 12 fingerprint rows identical to the A0 baseline (`staging_fingerprint_before_2026-11-30T20-00-35.txt`); migration not yet applied; reservation constraint present |
| **2 Backup** | `staging_pre_a2_2026-11-30T20-07-43.dump` (custom format, 12,026,779 bytes, 113 archive entries, `pg_restore --list` readable with the artworks and physical_inventory data entries). SHA-256 `129b6bbd51e02f7f954d950038c34124fb51c56870f34cc9acac0bfb08a0a6fc`. Stored in `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\Backups\`, outside the repository (copied there from the former `gate3b` folder on 2026-12-01; checksum re-verified) |
| **3 Restore proof** | Restored into the disposable local database `chitrakala_scratch_restore` (never over staging or production), then dropped. All 12 fingerprint rows of the restored copy were identical to staging |
| **4 Migration** | Only `server/dbMigration/migrate_arch_inv10_customer_pricing.sql` (SHA-256 `4ff0626d67ae7c22985d49b96ca421e06d693028c2d3e2e24f783e964d5a3e32`; unchanged since commit `6b363b5`), one transaction, `ON_ERROR_STOP`. The script first refused to run if the file contained any DROP, DELETE, UPDATE, TRUNCATE or INSERT. Applied successfully |
| **5 Preservation** | See below |

## Before / after

| Check | Before | After |
|---|---|---|
| Fingerprints (12 areas: artworks incl. image bytes, SKUs, prices, FX/multiplier snapshots; sizes; shipments; manifest items; units; movements; orders; order lines; About; art forms; Contact; pricing settings) | baseline | **all 12 identical** |
| Record counts (artworks / sizes / shipments / units / movements / orders / order lines) | 67 / 68 / 1 / 1 / 6 / 0 / 0 | **67 / 68 / 1 / 1 / 6 / 0 / 0** |
| Migration indicators (price_usd on sizes, quote columns, inquiry type) | all false | **all true**; reservation constraint still present |
| New columns | 0 of 10 | **10 of 10** (`artwork_sizes.price_usd`; `order_request_items`: `quoted_currency`, `quoted_unit_price`, `quoted_line_total`, `quote_country_code`, `quote_basis`, `inquiry_type`; `order_requests`: `quote_country_code`, `quote_currency`, `quote_total`) |
| Legacy sizes (persisted USD NULL) | 68 of 68 | **68 of 68**: every existing size keeps its published, derived price; nothing was recalculated |
| Artworks with a stored USD price | 67 | **67** (unchanged values: part of the artworks fingerprint) |

Existing artworks and SKUs, sizes and INR/USD prices, images, shipment `STAG-TEST-001`, its unit and movements, About, art forms, Contact and the pricing settings (FX 92.4, multiplier 2.25) are byte-for-byte unchanged. There are no staging orders, so the order areas are empty before and after; the new quote columns are NULL everywhere.

Outputs kept in `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\` (Reports, Backups; no secrets): the three fingerprint files, the preflight before and after, the results JSON and the dump.

## Remaining blockers

None for the next stage. Observations carried forward: the staging About image address is an absolute production URL; two duplicate-title pairs exist (`coaster set (4 pieces)`, `decorative wall panel`); no staging unit is Available, so after the application is deployed every public In Stock artwork there will show "Currently Unavailable" (expected, D6).

## Rollback position

Code is unaffected (not deployed). The migration is additive and idempotent; since no order has been stored with the new columns, its rollback script would be safe, but the **recommended recovery is the dump** above. Keep the dump until the final business sign-off.

## Next step and approval needed (gate A3)

**Deploy the application to staging** (backend and frontend of this branch) **and walk the single complete shipment-to-sale workflow with synthetic `GATE3B-TEST` records** (execution plan, steps 6–7), then re-run the fingerprint. Starting the backend is not read-only (it runs its startup checks and may create default rows), so it needs your explicit approval, as does the synthetic test data. Staging credentials need to be configured again for it (`setup_staging_env.ps1`).
