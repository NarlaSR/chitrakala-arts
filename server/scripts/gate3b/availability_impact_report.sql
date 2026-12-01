BEGIN READ ONLY;
SELECT a.id AS artwork_id, coalesce(a.sku, '') AS sku, a.title, a.category, a.status AS catalog_status, a.show_on_website AS public,
       coalesce(s.id::text, '') AS size_id, coalesce(s.size_label, '(no sizes)') AS size_label,
       a.price_inr AS artwork_price_inr, a.price_usd AS artwork_price_usd, s.price AS size_price_inr,
       CASE WHEN s.id IS NULL THEN '' WHEN to_jsonb(s)->>'price_usd' IS NULL THEN 'LEGACY' ELSE 'PERSISTED' END AS size_usd_state,
       (SELECT count(*) FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id AND p.status <> 'ARCHIVED') AS units_active,
       (SELECT count(*) FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id AND p.status = 'AVAILABLE') AS units_available,
       coalesce((SELECT string_agg(st || ':' || n, ' ' ORDER BY st) FROM (SELECT p.status st, count(*) n FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id GROUP BY p.status) x), '') AS units_by_status,
       (SELECT count(*) FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NULL AND p.status <> 'ARCHIVED' AND s.id IS NOT NULL) AS size_less_units_on_this_artwork,
       (SELECT count(*) FROM order_request_items i JOIN order_requests o ON o.id = i.order_request_id WHERE i.artwork_id = a.id AND i.artwork_size_id IS NOT DISTINCT FROM s.id AND o.status NOT IN ('CANCELLED', 'FULFILLED')) AS open_request_lines,
       CASE
         WHEN NOT a.show_on_website THEN 'NOT_PUBLIC'
         WHEN a.status = 'MADE_TO_ORDER' THEN 'UNAFFECTED_MADE_TO_ORDER'
         WHEN a.status <> 'IN_STOCK' THEN 'OTHER_STATUS'
         WHEN EXISTS (SELECT 1 FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id AND p.status = 'AVAILABLE') THEN 'OK_AVAILABLE'
         ELSE 'WOULD_BE_UNAVAILABLE'
       END AS impact_after_deployment
FROM artworks a LEFT JOIN artwork_sizes s ON s.artwork_id = a.id
ORDER BY (CASE WHEN a.show_on_website AND a.status = 'IN_STOCK' THEN 0 ELSE 1 END), a.category, a.title, s.price, s.id;
ROLLBACK;
