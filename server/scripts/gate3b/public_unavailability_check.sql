-- ARCH-INV-10 Gate 3B - READ-ONLY: which PUBLIC artworks/sizes would show "Currently Unavailable" once the new application (decision D6) is live?
-- D6: an In Stock artwork is offered only for a size (or the artwork, when it has no sizes) that has at least one unit with status AVAILABLE.
-- Made-to-order, hidden and review-pending artworks are not affected. Run it on staging and, with separate authorisation, on production
-- BEFORE the production deployment: every row below is something a customer would stop being able to request until stock is recorded
-- (or the artwork is converted to Made to Order by an explicit owner decision).
BEGIN READ ONLY;

\echo === A. Public In Stock artworks/sizes with NO Available unit (would show Currently Unavailable)
SELECT a.id AS artwork_id, a.title, coalesce(s.size_label, '(no sizes)') AS size,
       (SELECT count(*) FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id AND p.status <> 'ARCHIVED') AS recorded_units
FROM artworks a
LEFT JOIN artwork_sizes s ON s.artwork_id = a.id
WHERE a.status = 'IN_STOCK' AND a.show_on_website = true
  AND NOT EXISTS (SELECT 1 FROM physical_inventory p WHERE p.artwork_id = a.id AND p.status = 'AVAILABLE' AND p.artwork_size_id IS NOT DISTINCT FROM s.id)
ORDER BY a.title, s.size_label;

\echo === B. Summary
SELECT count(DISTINCT a.id) FILTER (WHERE NOT EXISTS (SELECT 1 FROM physical_inventory p WHERE p.artwork_id = a.id AND p.status = 'AVAILABLE')) AS public_in_stock_artworks_with_no_available_unit_at_all,
       count(DISTINCT a.id) AS public_in_stock_artworks
FROM artworks a WHERE a.status = 'IN_STOCK' AND a.show_on_website = true;

ROLLBACK;
