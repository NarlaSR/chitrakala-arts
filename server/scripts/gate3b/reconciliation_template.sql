BEGIN READ ONLY;
-- First-shipment reconciliation TEMPLATE: one row per existing artwork (and per existing size). The owner fills saleable_qty, pieces_per_set,
-- shipment_ref and known_status for what physically arrived. Column names match server/scripts/reconciliation/first_shipment_report.js (extra columns are ignored by it).
SELECT a.id AS artwork_id, coalesce(a.sku, '') AS sku, a.title, coalesce(s.size_label, '') AS size_label,
       '' AS saleable_qty, '' AS pieces_per_set, '' AS shipment_ref, '' AS known_status, '' AS notes,
       a.category, coalesce(s.id::text, '') AS size_id, a.status AS catalog_status, a.show_on_website AS public,
       (SELECT count(*) FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id AND p.status <> 'ARCHIVED') AS existing_units_active,
       coalesce((SELECT string_agg(st || ':' || n, ' ' ORDER BY st) FROM (SELECT p.status st, count(*) n FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id GROUP BY p.status) x), '') AS existing_units_by_status,
       coalesce((SELECT string_agg(DISTINCT sh.reference_number, ' ') FROM physical_inventory p JOIN shipments sh ON sh.id = p.shipment_id WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id), '') AS existing_shipment_refs,
       '' AS proposed_missing_units, 'TO_FILL' AS reconciliation_status
FROM artworks a LEFT JOIN artwork_sizes s ON s.artwork_id = a.id
ORDER BY a.category, a.title, s.price, s.id;
ROLLBACK;
