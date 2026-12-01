# Production backup and restore proof (2026-12-01)

**Result: PASS.** Production was only read (read-only session enforced by the server; the baseline and the dump ran inside **one consistent snapshot**). No migration, deployment, data change, push or merge. Executed by `server\scripts\gate3b\run_production_backup.js` (dedicated guarded runner). No credential is stored here or in Git; the production credentials file was deleted afterwards; `server/.env` unchanged.

| Item | Value |
|---|---|
| Target | Host `crossover.proxy.rlwy.net`, port 54308, database `railway`, PostgreSQL **17.11**; staging host refused; client `pg_dump` 18.4 (newer than the server: supported) |
| Identity evidence | (1) owner's attestation that the endpoint was verified in the Railway **production** environment; (2) independent corroboration read from the database content: the About image points at the production backend host, **no staging test shipment**, 3 real order requests, 46 artworks (staging has a `STAG-TEST` shipment and 0 orders) |
| Backup file | `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\Backups\production_backup_2026-12-01T04-35-48_pg17.11.dump` (custom format, `--no-owner --no-privileges`, restricted to the current Windows user) |
| Size / time | 14,478,665 bytes, 11 s; 113 archive entries, 16 table-data entries for 16 tables; **0 pg_dump warnings** |
| SHA-256 | `99c864ca9e77731b0550f7fc514a3c6472234b00ba80c91d8badb817b25b179f` (also in `…dump.sha256`; re-verified independently) |
| Companion files | `…_baseline.json` (fingerprints, counts, schema), `…_results.json` |

## Restore proof

Restored with `pg_restore --exit-on-error` into a new disposable **local** database `chitrakala_scratch_prodrestore` (never over production, staging or `chitrakala_dev`), then compared with the baseline taken in the same snapshot, then dropped:

* **Row counts: all 16 tables equal** (46 artworks, 61 sizes, 1 shipment, 4 units, 4 movements, 3 orders, and the rest).
* **Preservation fingerprints: 12 of 12 identical** (artworks incl. image bytes, SKUs, prices, descriptions; sizes; shipments; manifest; units; movements; orders and lines; About; art forms; Contact; pricing settings).
* Categories, site settings, app settings, users, **sequences** and image-storage references: identical.
* **Schema: 251 objects identical, 0 differences** (columns, constraints, indexes, sequences, triggers, functions, views).

## Coverage

All 46 artwork images are stored **inside PostgreSQL** (`image_data`: 46 of 46; their `image` field is an absolute URL of the production backend's database-backed image endpoint; **0 references to filesystem `/uploads` paths**), as are the About story image and the site logo. **No image or business file outside the database was found.** Remaining items outside the dump that are not data: Railway service configuration and environment variables, and the Vercel project settings (to be noted in the cutover checklist), and the application code in Git. Not included by design: PostgreSQL roles (`--no-owner`).

## Risks and notes

* The dump holds real customer data (3 order requests, contact e-mails): keep it only in `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-INV-10\Backups\` (user-only permissions), outside Git, until final business sign-off, then delete.
* The consistent snapshot means production changes made during the 11-second backup are not in it (none were detected; sequences matched).
* Existing staging A2 backup and the reconciliation worksheet were not touched.

## Next approvals

Production migration (maintenance window, additive migration, fingerprint check) and the first-shipment reconciliation need your separate approval, after the completed worksheet and the owner decisions listed in the A5 results.

_2026-12-01: the backup files were copied from the former `gate3b` folder to the standard artifact location; the SHA-256 above was verified on the copy._
