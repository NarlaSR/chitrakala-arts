-- ARCH-INV-10 Gate 3B A3 - READ-ONLY. The preservation fingerprint restricted to NON-synthetic rows (everything not tagged GATE3B-TEST), computed with
-- exactly the same formulas as preservation_fingerprint.sql, so each line can be compared with the pre-test baseline of the same area.
-- After the synthetic test the artworks, sizes, shipments, manifest, units, movements, About, art forms, Contact and pricing-settings lines must equal the baseline.
BEGIN READ ONLY;
WITH a AS (SELECT * FROM artworks WHERE title NOT LIKE 'GATE3B-TEST%'),
     sh AS (SELECT * FROM shipments WHERE reference_number NOT LIKE 'GATE3B-TEST%'),
     pu AS (SELECT * FROM physical_inventory WHERE shipment_id IN (SELECT id FROM sh) OR artwork_id IN (SELECT id FROM a))
SELECT 'artworks (ids, SKUs, status, visibility, INR/USD prices, FX/multiplier snapshot, text, image bytes)' AS area, count(*) AS n,
       md5(string_agg(concat_ws('|', id, coalesce(sku, ''), title, category, status, show_on_website::text, coalesce(price_inr::text, ''), coalesce(price_usd::text, ''),
                                coalesce(fx_rate_used::text, ''), coalesce(multiplier_used::text, ''), md5(coalesce(description, '')), coalesce(dimensions, ''), coalesce(materials, ''),
                                coalesce(image_filename, ''), coalesce(md5(image_data), '')), E'\n' ORDER BY id)) AS fingerprint FROM a
UNION ALL SELECT 'artwork_sizes (ids, labels, INR prices; persisted USD excluded because the migration adds it)', count(*), md5(string_agg((to_jsonb(s) - 'price_usd')::text, E'\n' ORDER BY id)) FROM artwork_sizes s WHERE artwork_id IN (SELECT id FROM a)
UNION ALL SELECT 'shipments', count(*), md5(string_agg(to_jsonb(x)::text, E'\n' ORDER BY id)) FROM sh x
UNION ALL SELECT 'shipment_items', count(*), md5(string_agg(to_jsonb(x)::text, E'\n' ORDER BY id)) FROM shipment_items x WHERE shipment_id IN (SELECT id FROM sh)
UNION ALL SELECT 'physical_inventory', count(*), md5(string_agg(to_jsonb(x)::text, E'\n' ORDER BY id)) FROM pu x
UNION ALL SELECT 'inventory_movements (append-only history)', count(*), md5(string_agg(to_jsonb(x)::text, E'\n' ORDER BY id)) FROM inventory_movements x WHERE physical_inventory_id IN (SELECT id FROM pu) OR (physical_inventory_id IS NULL AND artwork_id IN (SELECT id FROM a))
UNION ALL SELECT 'about (story, image address, image bytes)', count(*), md5(string_agg(concat_ws('|', story_title, array_to_string(story_paragraphs, '~'), coalesce(story_image, ''), process_title, process_text, commitment_title, commitment_text, coalesce(md5(story_image_data), '')), E'\n' ORDER BY id)) FROM about
UNION ALL SELECT 'art_forms', count(*), md5(string_agg(concat_ws('|', id, title, description, display_order::text), E'\n' ORDER BY display_order, id)) FROM art_forms
UNION ALL SELECT 'contact', count(*), md5(string_agg((to_jsonb(c) - 'updated_at')::text, E'\n' ORDER BY id)) FROM contact c
UNION ALL SELECT 'pricing_settings', count(*), md5(string_agg(key || '=' || value, E'\n' ORDER BY key)) FROM pricing_settings;
ROLLBACK;
