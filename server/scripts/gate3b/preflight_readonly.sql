-- ARCH-INV-10 Gate 3B - READ-ONLY preflight. Run it against the target database (staging first, later production) BEFORE anything else.
-- It reads catalog metadata and row COUNTS only: no customer names, e-mail addresses or message text are selected.
-- Run inside a read-only session (see docs/inventory-operations/ARCH-INV-10-gate3b-execution-plan.md, step 2):
--   PGOPTIONS = -c default_transaction_read_only=on -c statement_timeout=30000
BEGIN READ ONLY;

\echo === 1. Which database is this? (must be the one you intend; read-only must be on)
SELECT current_database() AS database, current_setting('transaction_read_only') AS read_only, now() AS at;

\echo === 2. Migration state (what is already applied)
SELECT 'artwork_sizes.price_usd (D2-M)' AS indicator, EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'artwork_sizes' AND column_name = 'price_usd') AS present
UNION ALL SELECT 'order_request_items.quoted_unit_price (D1-Q)', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'order_request_items' AND column_name = 'quoted_unit_price')
UNION ALL SELECT 'order_request_items.inquiry_type (D6-R)', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'order_request_items' AND column_name = 'inquiry_type')
UNION ALL SELECT 'order_requests.quote_total (D1-Q)', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'order_requests' AND column_name = 'quote_total')
UNION ALL SELECT 'uq_ori_physical_inventory_id (reservation constraint; absence is a HARD STOP)', EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_ori_physical_inventory_id')
UNION ALL SELECT 'table shipments', to_regclass('public.shipments') IS NOT NULL
UNION ALL SELECT 'table physical_inventory', to_regclass('public.physical_inventory') IS NOT NULL
UNION ALL SELECT 'table inventory_movements', to_regclass('public.inventory_movements') IS NOT NULL;

\echo === 3. Row counts (baseline: write these down)
SELECT 'artworks' AS tbl, count(*) AS n FROM artworks
UNION ALL SELECT 'artwork_sizes', count(*) FROM artwork_sizes
UNION ALL SELECT 'shipments', count(*) FROM shipments
UNION ALL SELECT 'shipment_items', count(*) FROM shipment_items
UNION ALL SELECT 'physical_inventory', count(*) FROM physical_inventory
UNION ALL SELECT 'inventory_movements', count(*) FROM inventory_movements
UNION ALL SELECT 'order_requests', count(*) FROM order_requests
UNION ALL SELECT 'order_request_items', count(*) FROM order_request_items
UNION ALL SELECT 'about rows', count(*) FROM about
UNION ALL SELECT 'art_forms', count(*) FROM art_forms
UNION ALL SELECT 'contact rows', count(*) FROM contact;

\echo === 4. Catalogue by status and visibility
SELECT status, show_on_website, count(*) AS artworks FROM artworks GROUP BY 1, 2 ORDER BY 1, 2;

\echo === 5. Pricing settings (these drive NEW prices only; published prices are stored values)
SELECT key, value FROM pricing_settings WHERE key IN ('fx_rate', 'usd_multiplier') ORDER BY key;

\echo === 6. Legacy size prices (sizes whose USD is not persisted: published prices are derived and must NOT be repriced by this release)
SELECT count(*) FILTER (WHERE to_jsonb(s)->>'price_usd' IS NULL) AS legacy_sizes, count(*) AS all_sizes FROM artwork_sizes s;

\echo === 7. Shipments (status and dates; a blank date is Not recorded, never invented)
SELECT s.id, s.reference_number, s.status, s.carrier, s.shipped_date, s.delivered_date,
       (SELECT count(*) FROM shipment_items i WHERE i.shipment_id = s.id) AS items,
       (SELECT count(*) FROM physical_inventory p WHERE p.shipment_id = s.id) AS units
FROM shipments s ORDER BY s.id;

\echo === 8. Physical units by status
SELECT status, count(*) AS units FROM physical_inventory GROUP BY 1 ORDER BY 1;

\echo === 9. Orders by status (counts only)
SELECT status, count(*) AS orders FROM order_requests GROUP BY 1 ORDER BY 1;
SELECT count(*) AS open_lines_without_artwork_reference FROM order_request_items i JOIN order_requests o ON o.id = i.order_request_id WHERE i.artwork_id IS NULL AND o.status NOT IN ('CANCELLED', 'FULFILLED');

\echo === 10. Content present (About and Contact exist; only lengths and flags, no text)
SELECT (SELECT array_length(story_paragraphs, 1) FROM about WHERE id = 1) AS about_paragraphs,
       (SELECT length(story_image) FROM about WHERE id = 1) AS about_image_url_length,
       (SELECT story_image LIKE 'http%' FROM about WHERE id = 1) AS about_image_is_absolute_url,
       (SELECT array_length(emails, 1) FROM contact WHERE id = 1) AS contact_emails;

\echo === 11. Possible duplicate catalogue records (same title)
SELECT lower(trim(title)) AS title_key, count(*) AS artworks, string_agg(id, ', ' ORDER BY id) AS ids FROM artworks GROUP BY 1 HAVING count(*) > 1 ORDER BY 1;

ROLLBACK;
