# ARCH-INV-10 — Production Size-Integrity Audit Plan

**Type:** Read-only audit procedure — to be executed LATER, only with separate written authorization.
**Status:** Prepared, not executed. No production, staging or shared database was accessed in preparing this plan.
**Related:** [Release-readiness matrix & deployment checklist](ARCH-INV-10-release-readiness-and-deployment-checklist.md) · [First-shipment reconciliation plan](ARCH-INV-10-first-shipment-reconciliation-plan.md) · [Operations playbook](ARCH-INV-10-inventory-operations-playbook.md)

---

**Approved context:** SHIP-2026-001 is **preserved** (only its DRAFT manifest is reconciled, after the current state is verified by query A11); catalog ids, SKUs, size ids and relationships must be preserved; the revised workbook mapping is pending and is **not** needed for this audit. Any SHIP-2026-001 counts below are **historical**, not current.

## 1. Why this audit exists

Before INV-SIZE-01 (commit `90fad02`), every admin save of an artwork could detach its inventory from its sizes:

- `updateArtwork` called `updateArtworkSizes`, which **deleted all of an artwork's size rows and re-inserted them**, so every size got a **new id**.
- `physical_inventory.artwork_size_id`, `shipment_items.artwork_size_id` and `order_request_items.artwork_size_id` all reference `artwork_sizes(id)` with `ON DELETE SET NULL`, so they silently became **NULL**.
- Three code paths triggered it: the Dashboard edit form (always sent sizes back), the Review Queue "Save Changes" (sent no sizes, which the route read as "delete all sizes"), and the Site Settings "Recalculate prices" button (rewrote every artwork).
- The behavior dates from 2026-02-18 (sizes) and 2026-06-29 (Review Queue); the foreign keys with `SET NULL` arrived 2026-07-16 (order items) and 2026-07-30 (shipments and inventory). It is in code that has been deployed to production. The fixes are on the feature branch and **are not yet deployed**.

The fix prevents new damage. It does **not** repair rows already affected. This audit finds out whether any exist.

## 2. Ground rules

1. **Read-only.** Every query below is a `SELECT`. Run the whole session inside `BEGIN READ ONLY; … ROLLBACK;` so the database itself rejects writes.
2. **Separate authorization** is required before connecting to production. Use the credential-safe method from the project notes (individual `PG*` environment variables, never the connection URL as a command argument).
3. **Take and verify a fresh backup first** (see the deployment checklist). The audit must run against the same state that was backed up.
4. **Do not repair anything during the audit.** Repairs are a separate, separately approved step (section 7).
5. **Do not classify every NULL size as corrupt.** A NULL size is *normal* for an artwork that has no size variants (for example the four artworks in SHIP-2026-001, which have no `artwork_sizes` rows). A NULL size is only a *candidate defect* when the artwork **has** size variants.
6. **Do not reconstruct a missing size id without reliable evidence** (section 6).
7. Record results in a dated results document. Do not paste customer names, emails or phone numbers into it; refer to order ids only.

## 3. Classification framework

Every finding is placed in exactly one bucket.

| Bucket | Meaning | Typical examples | Action |
|---|---|---|---|
| **CONFIRMED DEFECT** | The data contradicts a rule the application enforces today, and the evidence is unambiguous | A unit's size id points to a size of a *different* artwork; a unit is `RESERVED` but no order item points to it; an order item points to a unit whose size differs from its own | Owner/engineering review, then an approved, targeted fix |
| **POTENTIALLY LEGITIMATE** | NULL size on an artwork that has **no** size variants; unsized artwork whose order lines carry a dimensions label | The four SHIP-2026-001 units, if their artworks still have no sizes | Record and leave alone |
| **REQUIRES OWNER INVESTIGATION** | A NULL size on an artwork that **has** sizes, or on an artwork whose sizes may have been removed, where no reliable evidence of the original size exists | A unit with NULL size on a sized artwork; a shipment item with NULL size on a sized artwork | Owner states, from the physical piece or paperwork, which size it is — nothing is guessed |

## 4. The audit queries

Run in order. Each is a single read-only statement. Copy the output to the results document.

### A0 — Overview counts

```sql
SELECT 'artworks' AS item, COUNT(*) AS n FROM artworks
UNION ALL SELECT 'artworks_with_size_variants', COUNT(DISTINCT artwork_id) FROM artwork_sizes
UNION ALL SELECT 'artwork_sizes', COUNT(*) FROM artwork_sizes
UNION ALL SELECT 'physical_inventory', COUNT(*) FROM physical_inventory
UNION ALL SELECT 'shipments', COUNT(*) FROM shipments
UNION ALL SELECT 'shipment_items', COUNT(*) FROM shipment_items
UNION ALL SELECT 'order_requests', COUNT(*) FROM order_requests
UNION ALL SELECT 'order_request_items', COUNT(*) FROM order_request_items
UNION ALL SELECT 'inventory_movements', COUNT(*) FROM inventory_movements
UNION ALL SELECT 'movements_with_no_unit', COUNT(*) FROM inventory_movements WHERE physical_inventory_id IS NULL;
```

### A1 — Physical units with NULL size on artworks that HAVE size variants (candidate defects)

```sql
SELECT pi.id AS unit_id, pi.status AS unit_status, pi.artwork_id, a.title,
       a.status AS artwork_status, a.show_on_website,
       (SELECT COUNT(*) FROM artwork_sizes s WHERE s.artwork_id = pi.artwork_id) AS defined_sizes,
       sh.reference_number AS shipment, ori.order_request_id, pi.created_at
FROM physical_inventory pi
JOIN artworks a ON a.id = pi.artwork_id
LEFT JOIN shipments sh ON sh.id = pi.shipment_id
LEFT JOIN order_request_items ori ON ori.physical_inventory_id = pi.id
WHERE pi.artwork_size_id IS NULL
  AND EXISTS (SELECT 1 FROM artwork_sizes s WHERE s.artwork_id = pi.artwork_id)
ORDER BY pi.id;
```

*Bucket:* REQUIRES OWNER INVESTIGATION (unless A3 or A9 also flags the same unit, which makes it CONFIRMED DEFECT).

### A2 — Physical units with NULL size on artworks WITHOUT size variants (expected)

```sql
SELECT pi.status AS unit_status, COUNT(*) AS units, COUNT(DISTINCT pi.artwork_id) AS artworks
FROM physical_inventory pi
WHERE pi.artwork_size_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM artwork_sizes s WHERE s.artwork_id = pi.artwork_id)
GROUP BY pi.status
ORDER BY pi.status;
```

*Bucket:* POTENTIALLY LEGITIMATE.

### A3 — Units whose size belongs to a different artwork (should be impossible)

```sql
SELECT pi.id AS unit_id, pi.artwork_id AS unit_artwork, pi.artwork_size_id, s.artwork_id AS size_artwork, s.size_label
FROM physical_inventory pi
JOIN artwork_sizes s ON s.id = pi.artwork_size_id
WHERE s.artwork_id <> pi.artwork_id;
```

*Bucket:* CONFIRMED DEFECT (the database foreign key only checks that the size exists, not that it belongs to the artwork).

### A4 — Shipment items with NULL size on artworks that HAVE size variants

```sql
SELECT si.id AS shipment_item_id, sh.reference_number AS shipment, sh.status AS shipment_status,
       si.artwork_id, a.title, si.quantity,
       (SELECT COUNT(*) FROM artwork_sizes s WHERE s.artwork_id = si.artwork_id) AS defined_sizes
FROM shipment_items si
JOIN shipments sh ON sh.id = si.shipment_id
JOIN artworks a ON a.id = si.artwork_id
WHERE si.artwork_size_id IS NULL
  AND EXISTS (SELECT 1 FROM artwork_sizes s WHERE s.artwork_id = si.artwork_id)
ORDER BY si.id;
```

*Bucket:* REQUIRES OWNER INVESTIGATION.

### A5 — Shipment items whose size belongs to a different artwork

```sql
SELECT si.id AS shipment_item_id, si.artwork_id AS item_artwork, si.artwork_size_id, s.artwork_id AS size_artwork
FROM shipment_items si
JOIN artwork_sizes s ON s.id = si.artwork_size_id
WHERE s.artwork_id <> si.artwork_id;
```

*Bucket:* CONFIRMED DEFECT.

### A6 — Shipment item quantity versus actual unit rows

A mismatch is expected after a draft item was removed (its unit rows are deleted with it, and its history stays as unit-less movements), so judge each row in context.

```sql
SELECT si.id AS shipment_item_id, sh.reference_number AS shipment, si.artwork_id, si.artwork_size_id, si.quantity,
       (SELECT COUNT(*) FROM physical_inventory pi
         WHERE pi.shipment_id = si.shipment_id AND pi.artwork_id = si.artwork_id
           AND pi.artwork_size_id IS NOT DISTINCT FROM si.artwork_size_id) AS unit_rows
FROM shipment_items si
JOIN shipments sh ON sh.id = si.shipment_id
WHERE si.quantity <> (SELECT COUNT(*) FROM physical_inventory pi
         WHERE pi.shipment_id = si.shipment_id AND pi.artwork_id = si.artwork_id
           AND pi.artwork_size_id IS NOT DISTINCT FROM si.artwork_size_id)
ORDER BY si.id;
```

*Bucket:* REQUIRES OWNER INVESTIGATION (a count mismatch can also reveal a size that changed on one side only).

### A7 — Order items with NULL size on artworks that HAVE size variants

`snapshot_size_label` was recorded when the customer submitted the request and is **reliable evidence** of the size asked for. The last column shows which current size ids (if any) carry that exact label — a *candidate*, never an automatic fix.

```sql
SELECT ori.id AS order_item_id, ori.order_request_id, o.status AS order_status, ori.artwork_id, a.title,
       ori.snapshot_size_label, ori.snapshot_availability, ori.physical_inventory_id,
       (SELECT string_agg(s.id::text || ':' || s.size_label, ', ' ORDER BY s.id)
          FROM artwork_sizes s
         WHERE s.artwork_id = ori.artwork_id
           AND lower(trim(s.size_label)) = lower(trim(ori.snapshot_size_label))) AS candidate_current_size
FROM order_request_items ori
JOIN order_requests o ON o.id = ori.order_request_id
JOIN artworks a ON a.id = ori.artwork_id
WHERE ori.artwork_size_id IS NULL
  AND EXISTS (SELECT 1 FROM artwork_sizes s WHERE s.artwork_id = ori.artwork_id)
ORDER BY ori.id;
```

*Bucket:* CONFIRMED DEFECT when `snapshot_size_label` is present (the customer chose a size). If the label is NULL the line was submitted before size validation existed and the size is unknown — REQUIRES OWNER INVESTIGATION.

### A8 — Artworks whose sizes may have been removed by the old behavior

Order lines record a size label that is not just the artwork's dimensions text, yet the artwork now has no size rows at all.

```sql
SELECT a.id AS artwork_id, a.title, a.status, a.show_on_website, a.dimensions,
       COUNT(*) AS order_lines_with_a_size_label,
       string_agg(DISTINCT ori.snapshot_size_label, ' | ' ORDER BY ori.snapshot_size_label) AS labels_seen
FROM order_request_items ori
JOIN artworks a ON a.id = ori.artwork_id
WHERE ori.artwork_size_id IS NULL
  AND ori.snapshot_size_label IS NOT NULL
  AND ori.snapshot_size_label <> COALESCE(a.dimensions, '')
  AND NOT EXISTS (SELECT 1 FROM artwork_sizes s WHERE s.artwork_id = a.id)
GROUP BY a.id, a.title, a.status, a.show_on_website, a.dimensions
ORDER BY a.title;
```

*Bucket:* REQUIRES OWNER INVESTIGATION (strong evidence that sizes existed; the labels are evidence of *what* the sizes were called, but the original prices come only from backups).

### A9 — Order items linked to a unit whose size does not match

```sql
SELECT ori.id AS order_item_id, ori.order_request_id, ori.artwork_id,
       ori.artwork_size_id AS item_size, pi.artwork_size_id AS unit_size,
       pi.id AS unit_id, pi.status AS unit_status,
       EXISTS (SELECT 1 FROM artwork_sizes s WHERE s.artwork_id = ori.artwork_id) AS artwork_has_sizes
FROM order_request_items ori
JOIN physical_inventory pi ON pi.id = ori.physical_inventory_id
WHERE ori.artwork_size_id IS DISTINCT FROM pi.artwork_size_id
   OR (ori.artwork_size_id IS NULL AND pi.artwork_size_id IS NULL
       AND EXISTS (SELECT 1 FROM artwork_sizes s WHERE s.artwork_id = ori.artwork_id))
ORDER BY ori.id;
```

*Bucket:* CONFIRMED DEFECT. The second condition is the "NULL equals NULL on a sized artwork" case that the pre-fix reservation code accepted and the new code rejects.

### A10 — Reservation and sale linkage problems

```sql
SELECT 'RESERVED unit not linked to any order item' AS problem, pi.id AS unit_id, NULL::int AS order_item_id
FROM physical_inventory pi
WHERE pi.status = 'RESERVED'
  AND NOT EXISTS (SELECT 1 FROM order_request_items ori WHERE ori.physical_inventory_id = pi.id)
UNION ALL
SELECT 'order item linked to a unit that is not RESERVED or SOLD', ori.physical_inventory_id, ori.id
FROM order_request_items ori
JOIN physical_inventory pi ON pi.id = ori.physical_inventory_id
WHERE pi.status NOT IN ('RESERVED', 'SOLD')
UNION ALL
SELECT 'unit linked to more than one order item', ori.physical_inventory_id, MIN(ori.id)
FROM order_request_items ori
WHERE ori.physical_inventory_id IS NOT NULL
GROUP BY ori.physical_inventory_id
HAVING COUNT(*) > 1
ORDER BY 1, 2;
```

*Bucket:* CONFIRMED DEFECT (these states block correct reservation, release or fulfillment).

### A11 — SHIP-2026-001: current state and size associations

Run the four statements together and keep the output.

```sql
SELECT sh.id, sh.reference_number, sh.status, sh.source_location, sh.destination_location, sh.carrier,
       sh.tracking_number, sh.expected_ship_date, sh.shipped_date, sh.delivered_date, sh.notes
FROM shipments sh
WHERE sh.reference_number = 'SHIP-2026-001';
```

```sql
SELECT si.id AS shipment_item_id, si.artwork_id, a.title, a.status AS artwork_status, a.sku,
       si.artwork_size_id, asz.size_label, si.quantity, si.notes,
       EXISTS (SELECT 1 FROM artwork_sizes s WHERE s.artwork_id = si.artwork_id) AS artwork_has_sizes
FROM shipment_items si
JOIN shipments sh ON sh.id = si.shipment_id
JOIN artworks a ON a.id = si.artwork_id
LEFT JOIN artwork_sizes asz ON asz.id = si.artwork_size_id
WHERE sh.reference_number = 'SHIP-2026-001'
ORDER BY si.id;
```

```sql
SELECT pi.id AS unit_id, pi.artwork_id, pi.artwork_size_id, pi.status, pi.source, pi.created_at
FROM physical_inventory pi
JOIN shipments sh ON sh.id = pi.shipment_id
WHERE sh.reference_number = 'SHIP-2026-001'
ORDER BY pi.id;
```

```sql
SELECT m.movement_type, COUNT(*) AS movements,
       COUNT(*) FILTER (WHERE m.physical_inventory_id IS NULL) AS without_unit
FROM inventory_movements m
WHERE m.reference_type = 'shipment'
  AND m.reference_id = (SELECT id::text FROM shipments WHERE reference_number = 'SHIP-2026-001')
GROUP BY m.movement_type
ORDER BY m.movement_type;
```

*Interpretation:* the last verified production state (see the ARCH-INV-05 results) was a `DRAFT` shipment with four items for artworks that had **no** size rows, four `PENDING_SHIPMENT` units with NULL size, and four `CREATED` movements. That is **POTENTIALLY LEGITIMATE** as long as `artwork_has_sizes` is false for all four. If any of those artworks now has sizes (for example because an old Dashboard save built a size from its dimensions text), that item moves to REQUIRES OWNER INVESTIGATION. These historical figures are not a current snapshot; the audit supplies the current one.

### A12 — Duplicate size labels within one artwork

```sql
SELECT s.artwork_id, a.title, lower(trim(s.size_label)) AS label_key,
       COUNT(*) AS rows_with_label, string_agg(s.id::text, ', ' ORDER BY s.id) AS size_ids
FROM artwork_sizes s
JOIN artworks a ON a.id = s.artwork_id
GROUP BY s.artwork_id, a.title, lower(trim(s.size_label))
HAVING COUNT(*) > 1
ORDER BY s.artwork_id;
```

*Bucket:* REQUIRES OWNER INVESTIGATION (the new admin save path rejects an ambiguous duplicate label and asks for the size id, so these must be resolved before such an artwork can be edited).

### A13 — Size inventory for baseline comparison

Run on production **and** on a restored copy of an older backup (section 5), then compare.

```sql
SELECT s.id AS size_id, s.artwork_id, s.size_label, s.price
FROM artwork_sizes s
ORDER BY s.artwork_id, s.id;
```

## 5. Historical evidence for "sizes removed or re-created"

The queries above can show a NULL size but not *when* or *why* it happened. Two kinds of evidence exist:

- **Order lines carry `snapshot_size_label`** (query A7, A8): reliable evidence of the size name a customer chose.
- **Older full backups contain the size rows as they were.** The pre-ISYNC-18 production backup (`chitrakala_prod_20260727_pre_isync18.backup`, about 12 MB, recorded in the ISYNC-18-06 decision document) pre-dates both the shipment tables and the INV-SIZE-01 fix, and it holds the `artwork_sizes` rows (91 at that time). Restoring it into a **disposable scratch database** (never over a real database) and comparing query A13 against production shows, per artwork and label:
  - **SAME_ID** — unchanged;
  - **ID_CHANGED** — same artwork and label, different id (the delete-and-recreate signature; any reference to the old id was set to NULL);
  - **ONLY_IN_BACKUP** — a size that existed then and is gone now;
  - **ONLY_NOW** — a size added since.
- The repository's own `chitrakala_prod_20260731_pre_arch_inv05_ship_2026_001.backup.json` is **not** useful for this: it contains only the four ISYNC-18 artworks and empty inventory tables, and has no size rows.

Use the comparison to *explain* findings from A1, A4 and A7; do not use it to rewrite data on its own.

## 6. When a missing size id may be reconstructed

| Item | Reliable evidence available? | Rule |
|---|---|---|
| Order item (A7) | Yes, **if** `snapshot_size_label` matches exactly one current size of the same artwork | May be proposed for repair; owner approves each case |
| Order item, label NULL or no matching current size | No | Leave NULL; owner investigates with the customer's original request |
| Physical unit (A1) | Only the owner's inspection of the physical piece or the shipping paperwork. The database holds no size for a unit once it is NULL, and `CREATED` movements do not record a size | Owner states the size per unit; nothing inferred |
| Shipment item (A4) | Same as units; the matching unit rows share the same fate | Owner confirms against the packing list |
| A size row that was deleted outright (A8) | Labels from order lines and prices only from backups | Recreating a size row creates a **new id**; existing NULL links are not restored automatically |

**Never** bulk-update NULL sizes to "the only size the artwork has" without the owner confirming, because a unit that really is a different or unsized variant would then be recorded wrongly and could be reserved and sold as the wrong size.

## 7. After the audit — decision points

1. File the results; classify each finding into the three buckets.
2. If **no** confirmed defects or candidates exist (expected best case: only the four unsized SHIP-2026-001 units): record "audit clean" and continue the rollout.
3. If candidates exist: owner investigation, then a **separate repair proposal** (exact rows, evidence per row, rollback). Repairs need their own approval, a fresh backup, a transaction, a before/after row comparison, and must be run against staging first when staging holds comparable data.
4. Until candidate units are resolved, **do not reserve or ship them against sized orders**: the application will refuse (`SIZE_AMBIGUOUS`), which is the intended safe behavior.
5. A dashboard warning appears for sized artworks whose units have no size ("recorded without a size"), so the problem stays visible after deployment.

## 8. Items this audit deliberately does not cover

- It does not change data, publish artworks, generate SKUs, run Inventory Preview/Apply or touch SHIP-2026-001.
- It does not judge pricing or catalog content — see the reconciliation plan for that.
- Application-level validation of size edits and order requests is covered by the release-readiness matrix.
