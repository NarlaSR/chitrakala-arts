-- ARCH-INV-10 Gate 3B - READ-ONLY preservation fingerprint. Run it BEFORE and AFTER every step that could touch data (migration,
-- deployment, reconciliation), save both outputs, and compare them (see the execution plan). The rows below must be IDENTICAL after
-- the migration and deployment: they cover only columns that exist before the migration, so any difference is a real change.
-- No customer name, e-mail address or message text is selected; each fingerprint is an MD5 of the rows.
BEGIN READ ONLY;

SELECT 'artworks (ids, SKUs, status, visibility, INR/USD prices, FX/multiplier snapshot, text, image bytes)' AS area, count(*) AS n,
       md5(string_agg(concat_ws('|', id, coalesce(sku, ''), title, category, status, show_on_website::text, coalesce(price_inr::text, ''), coalesce(price_usd::text, ''),
                                coalesce(fx_rate_used::text, ''), coalesce(multiplier_used::text, ''), md5(coalesce(description, '')), coalesce(dimensions, ''), coalesce(materials, ''),
                                coalesce(image_filename, ''), coalesce(md5(image_data), '')), E'\n' ORDER BY id)) AS fingerprint
FROM artworks
UNION ALL
SELECT 'artwork_sizes (ids, labels, INR prices; persisted USD excluded because the migration adds it)', count(*),
       md5(string_agg((to_jsonb(s) - 'price_usd')::text, E'\n' ORDER BY id)) FROM artwork_sizes s
UNION ALL
SELECT 'shipments', count(*), md5(string_agg(to_jsonb(x)::text, E'\n' ORDER BY id)) FROM shipments x
UNION ALL
SELECT 'shipment_items', count(*), md5(string_agg(to_jsonb(x)::text, E'\n' ORDER BY id)) FROM shipment_items x
UNION ALL
SELECT 'physical_inventory', count(*), md5(string_agg(to_jsonb(x)::text, E'\n' ORDER BY id)) FROM physical_inventory x
UNION ALL
SELECT 'inventory_movements (append-only history)', count(*), md5(string_agg(to_jsonb(x)::text, E'\n' ORDER BY id)) FROM inventory_movements x
UNION ALL
SELECT 'order_requests (customer records; new quote columns excluded)', count(*),
       md5(string_agg((to_jsonb(o) - 'quote_country_code' - 'quote_currency' - 'quote_total')::text, E'\n' ORDER BY id)) FROM order_requests o
UNION ALL
SELECT 'order_request_items (new quote and inquiry columns excluded)', count(*),
       md5(string_agg((to_jsonb(i) - 'quoted_currency' - 'quoted_unit_price' - 'quoted_line_total' - 'quote_country_code' - 'quote_basis' - 'inquiry_type')::text, E'\n' ORDER BY id)) FROM order_request_items i
UNION ALL
SELECT 'about (story, image address, image bytes)', count(*),
       md5(string_agg(concat_ws('|', story_title, array_to_string(story_paragraphs, '~'), coalesce(story_image, ''), process_title, process_text, commitment_title, commitment_text, coalesce(md5(story_image_data), '')), E'\n' ORDER BY id)) FROM about
UNION ALL
SELECT 'art_forms', count(*), md5(string_agg(concat_ws('|', id, title, description, display_order::text), E'\n' ORDER BY display_order, id)) FROM art_forms
UNION ALL
SELECT 'contact', count(*), md5(string_agg((to_jsonb(c) - 'updated_at')::text, E'\n' ORDER BY id)) FROM contact c
UNION ALL
SELECT 'pricing_settings', count(*), md5(string_agg(key || '=' || value, E'\n' ORDER BY key)) FROM pricing_settings;

ROLLBACK;
