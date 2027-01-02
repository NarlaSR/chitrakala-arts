const { pool }  = require('./db');
const { commit } = require('./dbCommit');
const { calculateUsdPrice, calculateLegacyUsdPrice } = require('./priceUtils');
const { classifyAvailability } = require('./inventoryAvailability');
const { normalizeSizesArray, labelKey } = require('./artworkSizes');
const { toDateOnly: dateOnly } = require('./shipmentDates');
const manifestLock = require('./invoicing/manifestLock');
const { statusWords, statusLabel } = require('./statusWords');

// ─── Schema capability detection (migrate_arch_inv10_customer_pricing.sql) ───────────────────────
// The customer-pricing migration is additive and may be applied before or after the code is deployed, so the
// application feature-detects its columns instead of assuming them. Present columns are cached for good; a
// missing column is re-checked after 20 seconds so applying the migration needs no restart to be noticed.
const _columnCache = new Map(); // "table.column" -> { present: boolean, at: ms }
async function _hasColumn(table, column) {
  const key = `${table}.${column}`;
  const hit = _columnCache.get(key);
  if (hit && (hit.present || Date.now() - hit.at < 20000)) return hit.present;
  const r = await pool.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
    [table, column]
  );
  const present = r.rows.length > 0;
  _columnCache.set(key, { present, at: Date.now() });
  return present;
}
async function getSchemaCaps() {
  const [sizeUsd, itemQuote, itemInquiry, orderQuote] = await Promise.all([
    _hasColumn('artwork_sizes', 'price_usd'),
    _hasColumn('order_request_items', 'quoted_unit_price'),
    _hasColumn('order_request_items', 'inquiry_type'),
    _hasColumn('order_requests', 'quote_total'),
  ]);
  return { sizeUsd, orderQuote: itemQuote && itemInquiry && orderQuote };
}
function _resetSchemaCaps() { _columnCache.clear(); }

// User functions
async function getUsers() {
  const result = await pool.query('SELECT * FROM users');
  return result.rows;
}

async function getUserByUsername(username) {
  const result = await pool.query('SELECT * FROM users WHERE LOWER(username) = LOWER($1)', [username]);
  return result.rows[0];
}

async function createUser(id, username, password, role) {
  await pool.query(
    'INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)',
    [id, username, password, role]
  );
}

// Category functions
async function getCategories() {
  const result = await pool.query('SELECT * FROM categories ORDER BY display_order ASC, name ASC');
  return result.rows;
}

// Returns only categories that have at least one public artwork
// (status IN_STOCK or MADE_TO_ORDER, show_on_website = true).
async function getPublicCategories() {
  const result = await pool.query(`
    SELECT DISTINCT c.*
    FROM categories c
    INNER JOIN artworks a ON a.category = c.id
    WHERE a.status IN ('IN_STOCK', 'MADE_TO_ORDER')
      AND a.show_on_website = true
    ORDER BY c.display_order ASC, c.name ASC
  `);
  return result.rows;
}

async function getCategoryById(id) {
  const result = await pool.query('SELECT * FROM categories WHERE id = $1', [id]);
  return result.rows[0] || null;
}

async function createCategory({ id, name, description, display_order, image }) {
  const result = await pool.query(
    `INSERT INTO categories (id, name, description, display_order, image)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [id, name, description || null, display_order || 0, image || null]
  );
  return result.rows[0];
}

async function updateCategory(id, { name, description, display_order, image }) {
  const result = await pool.query(
    `UPDATE categories
     SET name = $2, description = $3, display_order = $4, image = $5
     WHERE id = $1
     RETURNING *`,
    [id, name, description || null, display_order || 0, image || null]
  );
  return result.rows[0] || null;
}

async function deleteCategory(id) {
  // Prevent deletion if artworks reference this category
  const artworkCount = await pool.query(
    'SELECT COUNT(*) FROM artworks WHERE category = $1',
    [id]
  );
  if (parseInt(artworkCount.rows[0].count, 10) > 0) {
    const err = new Error('Cannot delete category — artworks are assigned to it');
    err.code = 'CATEGORY_IN_USE';
    throw err;
  }
  await pool.query('DELETE FROM categories WHERE id = $1', [id]);
}

// Artwork functions
// Artwork sizes functions

// ─── INV-SIZE-01: size definitions keep their ids ────────────────────────────
// artwork_sizes rows are referenced by physical_inventory, shipment_items and order_request_items
// (all ON DELETE SET NULL). Deleting and re-creating a size therefore silently detaches inventory,
// shipments and orders from their size. Sizes are reconciled in place instead: existing rows keep
// their id (price/label updated), new labels are inserted, and a size is only removed when nothing
// references it.

// Builds a validation/conflict error the route layer maps to an HTTP response.
function artworkSizeError(code, message, httpStatus = 400, details = null) {
  const err = new Error(message);
  err.code = code;
  err.httpStatus = httpStatus;
  err.details = details;
  err.isArtworkSizeError = true;
  return err;
}

// Works out what reconciling `rawSizes` against the artwork's current size rows would do,
// without changing anything. `executor` is a pool or an open transaction client; with `lock` the
// artwork's size rows are locked FOR UPDATE (which also blocks concurrent inserts that would
// reference them) so the plan stays valid until the caller's transaction ends.
async function _planArtworkSizeChanges(executor, artworkId, rawSizes, lock) {
  const normalized = normalizeSizesArray(rawSizes);
  if (!normalized.ok) throw artworkSizeError(normalized.code, normalized.error, 400);
  const incoming = normalized.sizes;

  const existing = (await executor.query(
    `SELECT id, size_label, price FROM artwork_sizes WHERE artwork_id = $1 ORDER BY id${lock ? ' FOR UPDATE' : ''}`,
    [artworkId]
  )).rows;
  const byId = new Map(existing.map(s => [s.id, s]));
  const matched = new Set();
  const pairs = []; // { row, current|null }

  // Pass 1 — explicit ids must be sizes of THIS artwork.
  for (const row of incoming) {
    if (row.id === null) continue;
    const current = byId.get(row.id);
    if (!current) {
      throw artworkSizeError('SIZE_ID_NOT_FOR_ARTWORK', `Size id ${row.id} does not belong to this artwork`, 400);
    }
    matched.add(row.id);
    pairs.push({ row, current });
  }

  // Pass 2 — rows without an id match an existing, not-yet-matched size by label.
  for (const row of incoming) {
    if (row.id !== null) continue;
    const key = labelKey(row.size_label);
    const candidates = existing.filter(s => !matched.has(s.id) && labelKey(s.size_label) === key);
    if (candidates.length > 1) {
      throw artworkSizeError(
        'AMBIGUOUS_SIZE_LABEL',
        `More than one existing size is labelled "${row.size_label}". Send the size id to say which one is meant.`,
        400
      );
    }
    if (candidates.length === 1) {
      matched.add(candidates[0].id);
      pairs.push({ row, current: candidates[0] });
    } else {
      pairs.push({ row, current: null });
    }
  }

  const updates = pairs
    .filter(p => p.current && (p.current.size_label !== p.row.size_label || Number(p.current.price) !== p.row.price))
    .map(p => ({
      id: p.current.id, size_label: p.row.size_label, price: p.row.price,
      // D2-M: only an EXPLICITLY changed INR price gets a new persisted USD price (a label-only edit keeps it).
      price_changed: Number(p.current.price) !== p.row.price,
    }));
  const inserts = pairs.filter(p => !p.current).map(p => ({ size_label: p.row.size_label, price: p.row.price }));
  const removals = existing.filter(s => !matched.has(s.id));

  if (removals.length > 0) {
    const refs = (await executor.query(
      `SELECT s.id,
              (SELECT COUNT(*) FROM physical_inventory pi WHERE pi.artwork_size_id = s.id)::int AS inventory_units,
              (SELECT COUNT(*) FROM shipment_items si WHERE si.artwork_size_id = s.id)::int AS shipment_items,
              (SELECT COUNT(*) FROM order_request_items oi WHERE oi.artwork_size_id = s.id)::int AS order_items
       FROM artwork_sizes s WHERE s.id = ANY($1)`,
      [removals.map(s => s.id)]
    )).rows;
    const inUse = refs
      .filter(r => r.inventory_units > 0 || r.shipment_items > 0 || r.order_items > 0)
      .map(r => ({ size_id: r.id, size_label: byId.get(r.id).size_label, ...r }));
    if (inUse.length > 0) {
      const describe = (r) => {
        const parts = [];
        if (r.inventory_units) parts.push(`${r.inventory_units} inventory unit(s)`);
        if (r.shipment_items) parts.push(`${r.shipment_items} shipment item(s)`);
        if (r.order_items) parts.push(`${r.order_items} order item(s)`);
        return `"${r.size_label}" (${parts.join(', ')})`;
      };
      throw artworkSizeError(
        'SIZE_IN_USE',
        `Cannot remove ${inUse.map(describe).join('; ')}: still referenced by inventory, shipments or orders. ` +
        'Keep the size, or resolve those records first.',
        409,
        inUse
      );
    }
  }

  return { updates, inserts, removals: removals.map(s => s.id) };
}

// Applies a plan inside the caller's open transaction (parameterized SQL only).
// D2-M: the tiered base USD price for a size's INR price, using the CURRENT pricing settings (same defaults as the
// artwork routes). Only called when the persisted-size-USD column exists.
async function _tieredSizeUsd(executor, priceInr) {
  const rows = (await executor.query('SELECT key, value FROM pricing_settings')).rows;
  const s = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const fx = parseFloat(s.fx_rate || 83);
  const multiplier = parseFloat(s.usd_multiplier || 1.75);
  return calculateUsdPrice(priceInr, fx, multiplier);
}

async function _applyArtworkSizeChanges(client, artworkId, plan) {
  const persistUsd = (await getSchemaCaps()).sizeUsd;
  for (const u of plan.updates) {
    if (persistUsd && u.price_changed) {
      await client.query(
        'UPDATE artwork_sizes SET size_label = $1, price = $2, price_usd = $5 WHERE id = $3 AND artwork_id = $4',
        [u.size_label, u.price, u.id, artworkId, await _tieredSizeUsd(client, u.price)]
      );
    } else {
      await client.query(
        'UPDATE artwork_sizes SET size_label = $1, price = $2 WHERE id = $3 AND artwork_id = $4',
        [u.size_label, u.price, u.id, artworkId]
      );
    }
  }
  if (plan.removals.length > 0) {
    await client.query('DELETE FROM artwork_sizes WHERE id = ANY($1) AND artwork_id = $2', [plan.removals, artworkId]);
  }
  if (plan.inserts.length > 0) {
    await _insertSizes(client, artworkId, plan.inserts, persistUsd);
  }
}

// Inserts new size rows; with the persisted-USD column present each new row gets its tiered USD price.
async function _insertSizes(executor, artworkId, sizes, persistUsd) {
  if (persistUsd) {
    const usd = [];
    for (const s of sizes) usd.push(await _tieredSizeUsd(executor, s.price));
    await executor.query(
      `INSERT INTO artwork_sizes (artwork_id, size_label, price, price_usd)
       SELECT $1, t.label, t.price, t.usd FROM unnest($2::text[], $3::numeric[], $4::numeric[]) AS t(label, price, usd)`,
      [artworkId, sizes.map(i => i.size_label), sizes.map(i => i.price), usd]
    );
  } else {
    await executor.query(
      `INSERT INTO artwork_sizes (artwork_id, size_label, price)
       SELECT $1, t.label, t.price FROM unnest($2::text[], $3::numeric[]) AS t(label, price)`,
      [artworkId, sizes.map(i => i.size_label), sizes.map(i => i.price)]
    );
  }
}

// Reconciles an artwork's sizes inside the caller's transaction.
async function reconcileArtworkSizes(client, artworkId, rawSizes) {
  const plan = await _planArtworkSizeChanges(client, artworkId, rawSizes, true);
  await _applyArtworkSizeChanges(client, artworkId, plan);
  return plan;
}

// Dry run for routes: throws the same validation/409 errors the real update would, writes nothing.
// Lets the route reject a bad sizes payload before it does other work (e.g. storing an image).
async function validateArtworkSizesChange(artworkId, rawSizes) {
  await _planArtworkSizeChanges(pool, artworkId, rawSizes, false);
}

// Used when a NEW artwork is created (no existing sizes to preserve). Parameterized.
async function addArtworkSizes(artworkId, sizesArray) {
  if (!sizesArray || !Array.isArray(sizesArray) || sizesArray.length === 0) return;
  const normalized = normalizeSizesArray(sizesArray);
  if (!normalized.ok) throw artworkSizeError(normalized.code, normalized.error, 400);
  if (normalized.sizes.length === 0) return;
  await _insertSizes(pool, artworkId, normalized.sizes, (await getSchemaCaps()).sizeUsd);
}

// D6: eligible stock for PUBLIC availability. Only units in status AVAILABLE count (never RESERVED, SOLD,
// DAMAGED, ARCHIVED, IN_TRANSIT, PENDING_SHIPMENT, RECEIVED, ...), and a unit that is somehow still linked to an
// order item is excluded as well. Returns per artwork + size group counts; callers expose only a classification.
async function getPublicAvailableUnitCounts(artworkIds) {
  if (!Array.isArray(artworkIds) || artworkIds.length === 0) return [];
  const result = await pool.query(
    `SELECT pi.artwork_id, pi.artwork_size_id, COUNT(*)::int AS n
       FROM physical_inventory pi
      WHERE pi.status = 'AVAILABLE'
        AND pi.artwork_id = ANY($1::varchar[])
        AND NOT EXISTS (SELECT 1 FROM order_request_items i WHERE i.physical_inventory_id = pi.id)
      GROUP BY pi.artwork_id, pi.artwork_size_id`,
    [artworkIds]
  );
  return result.rows;
}

// `id` is included (not just size_label/price) so callers — including the
// public artwork API — can reference a specific size row as
// order_request_items.artwork_size_id (ORD-02).
async function getArtworkSizes(artworkId) {
  // D2-M: when the persisted-size-USD column exists, `stored_price_usd` carries it (NULL = legacy row).
  const sql = (await getSchemaCaps()).sizeUsd
    ? 'SELECT id, size_label, price, price_usd AS stored_price_usd FROM artwork_sizes WHERE artwork_id = $1 ORDER BY price ASC'
    : 'SELECT id, size_label, price FROM artwork_sizes WHERE artwork_id = $1 ORDER BY price ASC';
  const result = await pool.query(sql, [artworkId]);
  return result.rows;
}

// (The former deleteArtworkSizes/updateArtworkSizes — delete everything, then re-insert — were removed
// by INV-SIZE-01: they detached inventory, shipments and orders from their sizes on every save.)
// Shared enrichment: fetch sizes, calculate USD prices, normalise image URL.
async function enrichArtworkRows(rows) {
  const pricingSettings = await getPricingSettings();
  const fxRate     = parseFloat(pricingSettings.fx_rate       || 83);
  const multiplier = parseFloat(pricingSettings.usd_multiplier || 1.75);
  return Promise.all(rows.map(async (artwork) => {
    const artFxRate     = artwork.fx_rate_used    ? parseFloat(artwork.fx_rate_used)    : fxRate;
    const artMultiplier = artwork.multiplier_used ? parseFloat(artwork.multiplier_used) : multiplier;
    artwork.sizes = await getArtworkSizes(artwork.id);
    // D2-M: a persisted size USD price is the published price. A size with none (legacy row, or the migration
    // not applied yet) keeps the previous derived whole-dollar price, so nothing is repriced silently.
    artwork.sizes = artwork.sizes.map(({ stored_price_usd, ...size }) => {
      const stored = stored_price_usd !== null && stored_price_usd !== undefined;
      return {
        ...size,
        price_usd: stored ? Number(stored_price_usd) : calculateLegacyUsdPrice(size.price, artFxRate, artMultiplier),
        price_usd_stored: stored,
      };
    });
    if (artwork.image && /^https?:\/\//.test(artwork.image)) {
      // already an absolute URL — leave as-is
    } else if (artwork.image_data) {
      // real stored image data exists — point at the serving endpoint
      artwork.image = `/api/images/artworks/${artwork.id}`;
    } else {
      // no real image data — don't fabricate a URL that will 404
      artwork.image = null;
    }
    if (!artwork.price_usd && artwork.price_inr) {
      artwork.price_usd = calculateLegacyUsdPrice(artwork.price_inr, artFxRate, artMultiplier);
    }
    return artwork;
  }));
}

// Public-facing: only artworks that are IN_STOCK or MADE_TO_ORDER AND enabled by admin.
// Optional categorySlug (matches artworks.category, e.g. 'dot-mandala') narrows the
// result server-side (WEB-CAT-02) — omitted/null behaves exactly as before this change.
async function getArtworks(categorySlug = null) {
  const result = categorySlug
    ? await pool.query(
        "SELECT * FROM artworks WHERE status IN ('IN_STOCK', 'MADE_TO_ORDER') AND show_on_website = true AND category = $1 ORDER BY created_at DESC",
        [categorySlug]
      )
    : await pool.query(
        "SELECT * FROM artworks WHERE status IN ('IN_STOCK', 'MADE_TO_ORDER') AND show_on_website = true ORDER BY created_at DESC"
      );
  return enrichArtworkRows(result.rows);
}

// Admin-facing: returns all artworks regardless of status.
async function getArtworksAdmin() {
  const result = await pool.query('SELECT * FROM artworks ORDER BY created_at DESC');
  return enrichArtworkRows(result.rows);
}

// publicOnly = true → returns null if the artwork is not publicly visible (used by public API).
// publicOnly = false (default) → returns any artwork by id (used by admin routes).
async function getArtworkById(id, publicOnly = false) {
  const query = publicOnly
    ? "SELECT * FROM artworks WHERE id = $1 AND status IN ('IN_STOCK', 'MADE_TO_ORDER') AND show_on_website = true"
    : 'SELECT * FROM artworks WHERE id = $1';
  const result = await pool.query(query, [id]);
  const artwork = result.rows[0];
  if (!artwork) return null;
  const [enriched] = await enrichArtworkRows([artwork]);
  return enriched;
}

async function createArtwork(artwork) {
  const result = await pool.query(
    `INSERT INTO artworks (id, title, category, price, price_inr, price_usd, fx_rate_used, multiplier_used, description, dimensions, materials, image, featured, status, show_on_website, sku)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14, 'IN_STOCK'), COALESCE($15, false), $16)
     RETURNING *`,
    [artwork.id, artwork.title, artwork.category, artwork.price, artwork.price_inr, artwork.price_usd,
     artwork.fx_rate_used, artwork.multiplier_used, artwork.description,
     artwork.dimensions, artwork.materials, artwork.image, artwork.featured,
     artwork.status ?? null,
     artwork.show_on_website != null ? Boolean(artwork.show_on_website) : null,
     artwork.sku ?? null]
  );
  // Add sizes if provided
  if (artwork.sizes && Array.isArray(artwork.sizes)) {
    await addArtworkSizes(result.rows[0].id, artwork.sizes);
  }
  result.rows[0].sizes = await getArtworkSizes(result.rows[0].id);
  return result.rows[0];
}

// Updates an artwork. Atomic: the artwork columns and (when `artwork.sizes` is an array) its size
// reconciliation commit together or not at all — a rejected size change (e.g. SIZE_IN_USE) leaves the
// artwork row untouched too. `artwork.sizes` undefined/null means "leave sizes alone".
async function updateArtwork(id, artwork) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
    `UPDATE artworks
     SET title = $2, category = $3, price = $4, price_inr = $5, price_usd = $6,
         fx_rate_used = $7, multiplier_used = $8, description = $9,
         dimensions = $10, materials = $11, image = $12, featured = $13,
         status          = $14,
         quantity        = $15,
         sku             = $16,
         image_filename  = $17,
         notes           = $18,
         show_on_website = COALESCE($19, show_on_website),
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $1
     RETURNING *`,
    [id, artwork.title, artwork.category, artwork.price, artwork.price_inr, artwork.price_usd,
     artwork.fx_rate_used, artwork.multiplier_used, artwork.description,
     artwork.dimensions, artwork.materials, artwork.image, artwork.featured,
     artwork.status         ?? null,
     artwork.quantity       ?? null,
     artwork.sku            ?? null,
     artwork.image_filename ?? null,
     artwork.notes          ?? null,
     artwork.show_on_website != null ? Boolean(artwork.show_on_website) : null]
    );
    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }
    if (Array.isArray(artwork.sizes)) {
      await reconcileArtworkSizes(client, id, artwork.sizes);
    }
    const sizes = await client.query(
      'SELECT id, size_label, price FROM artwork_sizes WHERE artwork_id = $1 ORDER BY price ASC',
      [id]
    );
    await client.query('COMMIT');
    result.rows[0].sizes = sizes.rows;
    return result.rows[0];
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Update only the status field — used by the admin review queue publish/archive actions.
async function updateArtworkStatus(id, status) {
  const ALLOWED = new Set(['NEEDS_REVIEW', 'IN_STOCK', 'MADE_TO_ORDER', 'OUT_OF_STOCK', 'SOLD', 'ARCHIVED']);
  if (!ALLOWED.has(status)) throw new Error(`Invalid status: ${status}`);
  const result = await pool.query(
    'UPDATE artworks SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *',
    [id, status]
  );
  return result.rows[0] || null;
}

// Assign a SKU to an artwork that has none. The WHERE sku IS NULL guard makes this a no-op
// if a SKU was already assigned concurrently, preventing accidental overwrites.
async function updateArtworkSku(id, sku) {
  const result = await pool.query(
    'UPDATE artworks SET sku = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND sku IS NULL RETURNING *',
    [id, sku]
  );
  return result.rows[0] || null;
}

// ARCH-POS-01 (POS-1): an artwork that appears in any business record is never deleted. Deleting it would blank the
// artwork on website requests (ON DELETE SET NULL) and break inventory, shipment and invoice history.
const ARTWORK_HISTORY = [
  ['physical_inventory', 'inventory unit'],
  ['shipment_items', 'shipment line'],
  ['order_request_items', 'website request line'],
  ['inventory_movements', 'inventory movement'],
  ['shipment_invoice_lines', 'supplier invoice line'],
  ['expense_allocation_lines', 'cost allocation line'],
  ['sale_lines', 'sale line'],
];

async function deleteArtwork(id) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Blocks a concurrent insert that references this artwork until the decision is made.
    await client.query('SELECT id FROM artworks WHERE id = $1 FOR UPDATE', [id]);
    const history = [];
    for (const [table, label] of ARTWORK_HISTORY) {
      // Some of these tables do not exist before their migration has been applied.
      const exists = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [`public.${table}`]);
      if (!exists.rows[0].present) continue;
      const used = await client.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE artwork_id = $1`, [id]);
      if (used.rows[0].n > 0) history.push({ record: label, count: used.rows[0].n });
    }
    if (history.length) {
      const listed = history.map((h) => `${h.count} ${h.record}${h.count === 1 ? '' : 's'}`).join(', ');
      const err = new Error(
        `This artwork has history (${listed}) and cannot be deleted. Turn off "Show on Website" to hide it instead.`
      );
      err.code = 'ARTWORK_HAS_HISTORY';
      err.history = history;
      throw err;
    }
    await client.query('DELETE FROM artworks WHERE id = $1', [id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// ── Inventory import helpers ──────────────────────────────────────────────────

// Look up an artwork by SKU. Used by the apply endpoint to classify CREATE vs UPDATE.
async function getArtworkBySku(sku) {
  const result = await pool.query('SELECT id, sku, status FROM artworks WHERE sku = $1', [sku]);
  return result.rows[0] || null;
}

// Insert a new artwork row from an inventory import.
// `client` is a pg transaction client; pass pool to run outside a transaction.
async function createArtworkFromInventory(data, client) {
  const q = client || pool;
  const result = await q.query(
    `INSERT INTO artworks (
       id, title, category, price, price_inr, price_usd,
       fx_rate_used, multiplier_used, description, dimensions,
       materials, image, featured, sku, quantity, status,
       image_filename, notes, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10,
       $11, NULL, false, $12, $13, 'NEEDS_REVIEW',
       $14, $15, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
     ) RETURNING id, title, sku, status`,
    [
      data.id, data.title, data.category,
      data.priceInr,          // price (legacy — same as priceInr)
      data.priceInr,          // price_inr
      data.priceUsd,          // price_usd
      data.fxRateUsed, data.multiplierUsed,
      data.description, data.dimensions,
      data.materials,
      data.sku, data.quantity,
      data.imageFilename, data.notes,
    ]
  );
  return result.rows[0];
}

// Patch an existing artwork by SKU from an inventory import (legacy — pre-ISYNC-16).
// Only updates fields that are provided (non-null). Never changes sku, title, category, image, featured, status, id.
// `client` is a pg transaction client; pass pool to run outside a transaction.
async function updateArtworkFromInventory(sku, data, client) {
  const q      = client || pool;
  const params = [sku];

  // Always-updated fields
  params.push(data.quantity);      const qIdx       = params.length; // $2
  params.push(data.priceInr);      const priceIdx    = params.length; // $3
  params.push(data.priceUsd);      const priceUsdIdx = params.length; // $4
  params.push(data.fxRateUsed);    const fxIdx       = params.length; // $5
  params.push(data.multiplierUsed); const multIdx    = params.length; // $6

  const sets = [
    `quantity        = $${qIdx}`,
    `price           = $${priceIdx}`,
    `price_inr       = $${priceIdx}`,
    `price_usd       = $${priceUsdIdx}`,
    `fx_rate_used    = $${fxIdx}`,
    `multiplier_used = $${multIdx}`,
    'updated_at = CURRENT_TIMESTAMP',
  ];

  // Conditionally-updated fields (only when the uploaded row supplied a value)
  const optionals = [
    ['description',    data.description],
    ['dimensions',     data.dimensions],
    ['materials',      data.materials],
    ['image_filename', data.imageFilename],
    ['notes',          data.notes],
  ];
  for (const [col, val] of optionals) {
    if (val !== null && val !== undefined) {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    }
  }

  const result = await q.query(
    `UPDATE artworks SET ${sets.join(', ')} WHERE sku = $1 RETURNING id, title, sku, status`,
    params
  );
  return result.rows[0] || null;
}

// Patch an existing artwork by artwork ID from an inventory import (ISYNC-16+ format).
// Looks up by artwork ID (from Existing Artwork ID column), not by SKU.
// Only updates inventory-relevant fields. Never changes id, sku, title, category, image, featured, status.
// `client` is a pg transaction client; pass pool to run outside a transaction.
async function updateArtworkFromInventoryById(id, data, client) {
  const q      = client || pool;
  const params = [id];

  params.push(data.quantity);       const qIdx       = params.length; // $2
  params.push(data.priceInr);       const priceIdx    = params.length; // $3
  params.push(data.priceUsd);       const priceUsdIdx = params.length; // $4
  params.push(data.fxRateUsed);     const fxIdx       = params.length; // $5
  params.push(data.multiplierUsed); const multIdx     = params.length; // $6

  const sets = [
    `quantity        = $${qIdx}`,
    `price           = $${priceIdx}`,
    `price_inr       = $${priceIdx}`,
    `price_usd       = $${priceUsdIdx}`,
    `fx_rate_used    = $${fxIdx}`,
    `multiplier_used = $${multIdx}`,
    'updated_at = CURRENT_TIMESTAMP',
  ];

  const optionals = [
    ['description',    data.description],
    ['dimensions',     data.dimensions],
    ['materials',      data.materials],
    ['image_filename', data.imageFilename],
    ['notes',          data.notes],
  ];
  for (const [col, val] of optionals) {
    if (val !== null && val !== undefined) {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    }
  }

  const result = await q.query(
    `UPDATE artworks SET ${sets.join(', ')} WHERE id = $1 RETURNING id, title, sku, status`,
    params
  );
  return result.rows[0] || null;
}

// About page functions
async function getAbout() {
  const aboutResult = await pool.query('SELECT * FROM about WHERE id = 1');
  const artFormsResult = await pool.query('SELECT * FROM art_forms ORDER BY display_order');
  
  if (aboutResult.rows.length === 0) return null;
  
  const about = aboutResult.rows[0];
  return {
    story: {
      title: about.story_title,
      paragraphs: about.story_paragraphs,
      image: about.story_image
    },
    artForms: artFormsResult.rows.map(form => ({
      id: form.id,
      title: form.title,
      description: form.description
    })),
    process: {
      title: about.process_title,
      text: about.process_text
    },
    commitment: {
      title: about.commitment_title,
      text: about.commitment_text
    }
  };
}

async function updateAbout(aboutData) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Update about table
    await client.query(
      `INSERT INTO about (id, story_title, story_paragraphs, story_image, process_title, process_text, commitment_title, commitment_text)
       VALUES (1, $1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         story_title = $1, story_paragraphs = $2, story_image = $3,
         process_title = $4, process_text = $5,
         commitment_title = $6, commitment_text = $7,
         updated_at = CURRENT_TIMESTAMP`,
      [
        aboutData.story?.title,
        aboutData.story?.paragraphs || [],
        aboutData.story?.image || '',
        aboutData.process?.title,
        aboutData.process?.text,
        aboutData.commitment?.title,
        aboutData.commitment?.text
      ]
    );
    
    // Update art forms
    if (aboutData.artForms && Array.isArray(aboutData.artForms)) {
      for (let i = 0; i < aboutData.artForms.length; i++) {
        const form = aboutData.artForms[i];
        await client.query(
          `INSERT INTO art_forms (id, title, description, display_order)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO UPDATE SET
             title = $2, description = $3, display_order = $4`,
          [form.id, form.title, form.description || '', i]
        );
      }
    }
    
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// Contact functions
async function getContact() {
  const result = await pool.query('SELECT * FROM contact WHERE id = 1');
  if (result.rows.length === 0) return null;
  
  const contact = result.rows[0];
  return {
    emails: contact.emails,
    phone: contact.phone,
    address: {
      street: contact.address_street,
      city: contact.address_city,
      state: contact.address_state,
      zip: contact.address_zip
    },
    hours: {
      weekdays: contact.hours_weekdays,
      weekend: contact.hours_weekend
    },
    social: {
      facebook: contact.social_facebook,
      instagram: contact.social_instagram,
      pinterest: contact.social_pinterest,
      twitter: contact.social_twitter
    },
    showHours: contact.show_hours,
    showAddress: contact.show_address,
    showSocial: contact.show_social
  };
}

async function updateContact(contactData) {
  await pool.query(
    `INSERT INTO contact (id, emails, phone, address_street, address_city, address_state, address_zip,
      hours_weekdays, hours_weekend, social_facebook, social_instagram, social_pinterest, social_twitter,
      show_hours, show_address, show_social)
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     ON CONFLICT (id) DO UPDATE SET
       emails = $1, phone = $2, address_street = $3, address_city = $4, address_state = $5, address_zip = $6,
       hours_weekdays = $7, hours_weekend = $8, social_facebook = $9, social_instagram = $10,
       social_pinterest = $11, social_twitter = $12, show_hours = $13, show_address = $14, show_social = $15,
       updated_at = CURRENT_TIMESTAMP`,
    [
      contactData.emails || [],
      contactData.phone || '',
      contactData.address?.street || '',
      contactData.address?.city || '',
      contactData.address?.state || '',
      contactData.address?.zip || '',
      contactData.hours?.weekdays || '',
      contactData.hours?.weekend || '',
      contactData.social?.facebook || '',
      contactData.social?.instagram || '',
      contactData.social?.pinterest || '',
      contactData.social?.twitter || '',
      contactData.showHours !== false,
      contactData.showAddress !== false,
      contactData.showSocial || false
    ]
  );
}

// Settings functions
async function getSettings() {
  const result = await pool.query('SELECT * FROM settings WHERE id = 1');
  if (result.rows.length === 0) return null;
  
  const settings = result.rows[0];
  return {
    siteName: settings.site_name,
    tagline: settings.tagline,
    copyright: settings.copyright,
    social: {
      facebook: settings.social_facebook,
      instagram: settings.social_instagram,
      pinterest: settings.social_pinterest,
      twitter: settings.social_twitter,
      youtube: settings.social_youtube
    },
    developer: {
      name: settings.developer_name,
      logo: settings.developer_logo,
      website: settings.developer_website,
      showCredit: settings.developer_show_credit
    },
    showSocial: settings.show_social
  };
}

async function updateSettings(settingsData) {
  await pool.query(
    `INSERT INTO settings (id, site_name, tagline, copyright, social_facebook, social_instagram,
      social_pinterest, social_twitter, social_youtube, developer_name, developer_logo, developer_website,
      developer_show_credit, show_social)
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (id) DO UPDATE SET
       site_name = $1, tagline = $2, copyright = $3, social_facebook = $4, social_instagram = $5,
       social_pinterest = $6, social_twitter = $7, social_youtube = $8, developer_name = $9,
       developer_logo = $10, developer_website = $11, developer_show_credit = $12, show_social = $13,
       updated_at = CURRENT_TIMESTAMP`,
    [
      settingsData.siteName || '',
      settingsData.tagline || '',
      settingsData.copyright || '',
      settingsData.social?.facebook || '',
      settingsData.social?.instagram || '',
      settingsData.social?.pinterest || '',
      settingsData.social?.twitter || '',
      settingsData.social?.youtube || '',
      settingsData.developer?.name || '',
      settingsData.developer?.logo || '',
      settingsData.developer?.website || '',
      settingsData.developer?.showCredit !== false,
      settingsData.showSocial !== false
    ]
  );
}

// Image data functions
async function storeArtworkImage(artworkId, imageBuffer, mimeType) {
  await pool.query(
    'UPDATE artworks SET image_data = $2, image_mime_type = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
    [artworkId, imageBuffer, mimeType]
  );
}

async function getArtworkImage(artworkId) {
  const result = await pool.query(
    'SELECT image_data, image_mime_type FROM artworks WHERE id = $1',
    [artworkId]
  );
  return result.rows[0];
}

async function storeAboutImage(imageBuffer, mimeType) {
  await pool.query(
    'UPDATE about SET story_image_data = $1, story_image_mime_type = $2 WHERE id = 1',
    [imageBuffer, mimeType]
  );
}

async function getAboutImage() {
  const result = await pool.query(
    'SELECT story_image_data, story_image_mime_type FROM about WHERE id = 1'
  );
  return result.rows[0];
}

async function storeLogoImage(imageBuffer, mimeType) {
  await pool.query(
    'UPDATE settings SET logo_data = $1, logo_mime_type = $2 WHERE id = 1',
    [imageBuffer, mimeType]
  );
}

async function getLogoImage() {
  const result = await pool.query(
    'SELECT logo_data, logo_mime_type FROM settings WHERE id = 1'
  );
  return result.rows[0];
}

// Pricing Settings functions
async function getPricingSetting(key) {
  const result = await pool.query(
    'SELECT value FROM pricing_settings WHERE key = $1',
    [key]
  );
  return result.rows[0]?.value;
}

async function getPricingSettings() {
  const result = await pool.query('SELECT key, value FROM pricing_settings');
  const settings = {};
  result.rows.forEach(row => {
    settings[row.key] = row.value;
  });
  return settings;
}

async function updatePricingSetting(key, value) {
  await pool.query(
    `INSERT INTO pricing_settings (key, value, updated_at) 
     VALUES ($1, $2, CURRENT_TIMESTAMP)
     ON CONFLICT (key) 
     DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP`,
    [key, value]
  );
}

async function updatePricingSettings(settings) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [key, value] of Object.entries(settings)) {
      await client.query(
        `INSERT INTO pricing_settings (key, value, updated_at) 
         VALUES ($1, $2, CURRENT_TIMESTAMP)
         ON CONFLICT (key) 
         DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP`,
        [key, value]
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function getAppSetting(key) {
  const result = await pool.query(
    'SELECT value, updated_at, updated_by FROM app_settings WHERE key = $1',
    [key]
  );
  return result.rows[0];
}

async function setAppSetting(key, value, updatedBy = null) {
  const result = await pool.query(
    `INSERT INTO app_settings (key, value, updated_at, updated_by)
     VALUES ($1, $2, CURRENT_TIMESTAMP, $3)
     ON CONFLICT (key)
     DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP, updated_by = $3
     RETURNING value, updated_at, updated_by`,
    [key, value, updatedBy]
  );
  return result.rows[0];
}

// Update only the USD price (admin override)
async function updateArtworkPriceUsd(id, priceUsd, fxRateUsed = null, multiplierUsed = null) {
  const result = await pool.query(
    `UPDATE artworks SET price_usd = $2, fx_rate_used = COALESCE($3, fx_rate_used), multiplier_used = COALESCE($4, multiplier_used), updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *`,
    [id, priceUsd, fxRateUsed, multiplierUsed]
  );
  if (result.rows[0]) {
    result.rows[0].sizes = await getArtworkSizes(id);
  }
  return result.rows[0];
}

// FIX-06 (2026-11-30): a legacy size (no persisted USD price) is priced at read time from its ARTWORK's stored
// fx_rate_used / multiplier_used. A bulk recalculation rewrites those two columns, so running it on an artwork that
// has legacy sizes would silently change every one of its published size prices (about +29% with today's settings
// against the 1.75 multiplier the existing artworks were priced with). Until the owner approves a reconciliation
// (docs/BUSINESS_DECISIONS.md D2-M), the bulk recalculation therefore SKIPS every artwork that still has a legacy size.
// A size counts as legacy when its persisted USD is NULL, or when the persisted-size-USD migration is not applied.
async function legacySizedArtworkCounts(runner, artworkIds = null) {
  const caps = await getSchemaCaps();
  const legacyCond = caps.sizeUsd ? 'WHERE price_usd IS NULL' : '';
  const rows = (await runner.query(
    `SELECT artwork_id, COUNT(*)::int AS legacy_sizes FROM artwork_sizes ${legacyCond}
     ${artworkIds ? (legacyCond ? 'AND' : 'WHERE') + ' artwork_id = ANY($1)' : ''} GROUP BY artwork_id`,
    artworkIds ? [artworkIds] : []
  )).rows;
  return new Map(rows.map(r => [r.artwork_id, r.legacy_sizes]));
}

const MATERIAL_REPRICE_PERCENT = 5; // a bulk change larger than this (up or down) needs explicit acknowledgement

// Read-only: what a bulk recalculation WOULD do with the given settings. Nothing is written.
async function getUsdRecalculationPlan({ fxRate, multiplier, artworkIds = null }) {
  const rows = (await pool.query(
    `SELECT id, title, price_inr, price_usd FROM artworks
     WHERE price_inr IS NOT NULL${artworkIds ? ' AND id = ANY($1)' : ''} ORDER BY id`,
    artworkIds ? [artworkIds] : []
  )).rows;
  const legacy = await legacySizedArtworkCounts(pool, artworkIds);
  const changes = []; const skipped = [];
  for (const row of rows) {
    if (legacy.has(row.id)) { skipped.push({ id: row.id, title: row.title, legacy_sizes: legacy.get(row.id) }); continue; }
    const newUsd = calculateUsdPrice(row.price_inr, fxRate, multiplier);
    const oldUsd = row.price_usd === null || row.price_usd === undefined ? null : Number(row.price_usd);
    const pct = oldUsd && oldUsd > 0 ? Math.round(((newUsd - oldUsd) / oldUsd) * 1000) / 10 : null;
    changes.push({ id: row.id, title: row.title, old_usd: oldUsd, new_usd: newUsd, change_percent: pct });
  }
  const material = changes.filter(c => c.change_percent !== null && Math.abs(c.change_percent) > MATERIAL_REPRICE_PERCENT);
  const pcts = changes.map(c => c.change_percent).filter(p => p !== null);
  return {
    considered: rows.length,
    to_update: changes.length,
    skipped_legacy_sizes: skipped.length,
    skipped,
    changed_count: changes.filter(c => c.old_usd !== c.new_usd).length,
    material_count: material.length,
    material_threshold_percent: MATERIAL_REPRICE_PERCENT,
    max_increase_percent: pcts.length ? Math.max(0, ...pcts) : 0,
    max_decrease_percent: pcts.length ? Math.min(0, ...pcts) : 0,
    changes,
  };
}

// Bulk USD price recalculation (admin "Recalculate prices"). INV-SIZE-01:
// updates ONLY the pricing snapshot columns — price_usd, fx_rate_used, multiplier_used — plus updated_at.
// It never rewrites any other artwork column (image, status, show_on_website, sku, notes, …) and never
// touches artwork_sizes, so size ids and the inventory/shipment/order relationships that point at them
// are untouched. All-or-nothing: one transaction.
//
// Per-size USD prices are not stored (they are derived from each size's INR price at read time using
// the artwork's stored fx_rate_used/multiplier_used), so no size rows need to change.
//
// `artworkIds` (optional) restricts the run to specific artworks — used by tests so they never touch
// the rest of a development catalog. The route passes nothing (all artworks with an INR price).
// Returns the number of artworks updated.
async function recalculateUsdPrices({ fxRate, multiplier, artworkIds = null }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const candidates = (await client.query(
      `SELECT id, price_inr FROM artworks
       WHERE price_inr IS NOT NULL${artworkIds ? ' AND id = ANY($1)' : ''}
       ORDER BY id FOR UPDATE`,
      artworkIds ? [artworkIds] : []
    )).rows;
    // FIX-06: artworks that still have a legacy size are skipped (see legacySizedArtworkCounts).
    const legacy = await legacySizedArtworkCounts(client, artworkIds);
    const rows = candidates.filter(r => !legacy.has(r.id));
    for (const row of rows) {
      await client.query(
        `UPDATE artworks
         SET price_usd = $2, fx_rate_used = $3, multiplier_used = $4, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [row.id, calculateUsdPrice(row.price_inr, fxRate, multiplier), fxRate, multiplier]
      );
    }
    await client.query('COMMIT');
    return rows.length;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ── Order Requests (ORD-01) ─────────────────────────────────────────────────

// Confirms a given artwork_size_id actually belongs to the given artwork_id.
async function getArtworkSizeForArtwork(sizeId, artworkId) {
  const result = await pool.query(
    'SELECT * FROM artwork_sizes WHERE id = $1 AND artwork_id = $2',
    [sizeId, artworkId]
  );
  return result.rows[0] || null;
}

// Creates an order request and its line items in a single transaction.
// `items` must already contain validated artwork/size references and
// resolved snapshot_* fields — this function only persists them.
// D1-Q / D6-R: with the customer-pricing migration applied, each line also stores the exact quote shown to the
// customer (`item.quote`: currency, unit_price, line_total, basis, country_code), the request stores its total
// (`quote`), and each line records its inquiry type (ORDER / AVAILABILITY). Without the migration only the
// original snapshot columns are written, exactly as before.
// Only "found" is an answer: not finding it, or not getting through in time, leaves the outcome unknown. The wait is short
// because the website gives up on the whole request after a few seconds.
const CONFIRM_WAIT_MS = 2500;
async function orderRequestWasSaved(id, email) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, CONFIRM_WAIT_MS, false); });
  try {
    return await Promise.race([pool.query('SELECT 1 FROM order_requests WHERE id = $1 AND customer_email = $2', [id, email]).then((r) => r.rowCount === 1), limit]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function createOrderRequest({ customer_name, customer_email, customer_phone, customer_message, items, quote, stated_country }) {
  const caps = await getSchemaCaps();
  const client = await pool.connect();
  let released = false;
  try {
    await client.query('BEGIN');

    const orderResult = caps.orderQuote
      ? await client.query(
          `INSERT INTO order_requests (customer_name, customer_email, customer_phone, customer_message,
                                       quote_country_code, quote_currency, quote_total)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [customer_name, customer_email, customer_phone || null, customer_message || null,
           quote?.country_code || stated_country || null, quote?.currency || null, quote ? quote.total : null]
        )
      : await client.query(
          `INSERT INTO order_requests (customer_name, customer_email, customer_phone, customer_message)
           VALUES ($1, $2, $3, $4)
           RETURNING *`,
          [customer_name, customer_email, customer_phone || null, customer_message || null]
        );
    const orderRequest = orderResult.rows[0];

    const insertedItems = [];
    for (const item of items) {
      const base = [
        orderRequest.id,
        item.artwork_id,
        item.artwork_size_id || null,
        item.quantity,
        item.snapshot_sku || null,
        item.snapshot_title,
        item.snapshot_category || null,
        item.snapshot_size_label || null,
        item.snapshot_price_inr,
        item.snapshot_price_usd,
        item.snapshot_image || null,
        item.snapshot_availability || null,
      ];
      const itemResult = caps.orderQuote
        ? await client.query(
            `INSERT INTO order_request_items (
               order_request_id, artwork_id, artwork_size_id, quantity,
               snapshot_sku, snapshot_title, snapshot_category, snapshot_size_label,
               snapshot_price_inr, snapshot_price_usd, snapshot_image, snapshot_availability,
               quoted_currency, quoted_unit_price, quoted_line_total, quote_country_code, quote_basis, inquiry_type
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
             RETURNING *`,
            [...base,
             item.quote?.currency || null, item.quote ? item.quote.unit_price : null, item.quote ? item.quote.line_total : null,
             item.quote?.country_code || stated_country || null, item.quote?.basis || null, item.inquiry_type || 'ORDER']
          )
        : await client.query(
            `INSERT INTO order_request_items (
               order_request_id, artwork_id, artwork_size_id, quantity,
               snapshot_sku, snapshot_title, snapshot_category, snapshot_size_label,
               snapshot_price_inr, snapshot_price_usd, snapshot_image, snapshot_availability
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             RETURNING *`,
            base
          );
      insertedItems.push(itemResult.rows[0]);
    }

    try {
      await commit(client);
    } catch (error) {
      // The request may have been saved although the database never said so. Finding it on another connection settles the
      // usual case, so that the business is told of it and the visitor is not asked to send it a second time.
      if (!error.outcomeUnknown) throw error;
      // The broken connection gives up its place first, so that the look is not left waiting for one.
      client.release(error);
      released = true;
      if (!(await orderRequestWasSaved(orderRequest.id, customer_email))) throw error;
      console.warn(`Order request #${orderRequest.id}: saved. The database's confirmation was lost and the record was found afterwards.`);
    }
    orderRequest.items = insertedItems;
    return orderRequest;
  } catch (error) {
    // On a lost connection this fails too, and must not hide why.
    if (!released) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (!released) client.release();
  }
}

// Admin-facing: list requests with item counts, optionally filtered by status.
async function getOrderRequestsAdmin(status = null) {
  // D6-R: flag requests that contain an availability inquiry (needs the customer-pricing migration).
  const extra = (await getSchemaCaps()).orderQuote
    ? ", COALESCE(BOOL_OR(i.inquiry_type = 'AVAILABILITY'), false) AS has_availability_request"
    : ', false AS has_availability_request';
  const query = status
    ? `SELECT o.*, COUNT(i.id)::int AS item_count${extra}
       FROM order_requests o
       LEFT JOIN order_request_items i ON i.order_request_id = o.id
       WHERE o.status = $1
       GROUP BY o.id
       ORDER BY o.created_at DESC`
    : `SELECT o.*, COUNT(i.id)::int AS item_count${extra}
       FROM order_requests o
       LEFT JOIN order_request_items i ON i.order_request_id = o.id
       GROUP BY o.id
       ORDER BY o.created_at DESC`;
  const result = await pool.query(query, status ? [status] : []);
  return result.rows;
}

// Admin-facing: full detail for one request, including its line items.
async function getOrderRequestById(id) {
  const orderResult = await pool.query('SELECT * FROM order_requests WHERE id = $1', [id]);
  const orderRequest = orderResult.rows[0];
  if (!orderRequest) return null;

  const itemsResult = await pool.query(
    // The actual inventory status of the linked piece is shown, so a piece an earlier sale sold is not shown as reserved.
    'SELECT i.*, u.status AS physical_inventory_status FROM order_request_items i LEFT JOIN physical_inventory u ON u.id = i.physical_inventory_id WHERE i.order_request_id = $1 ORDER BY i.id ASC',
    [id]
  );
  orderRequest.items = itemsResult.rows;
  return orderRequest;
}

// ─── ARCH-POS-01 (POS-8): what sales mean for an order request ──────────────────
// Nothing applies until the sales migration is there. `sale` is the request's sale, unless that was cancelled. `required`
// is true once the owner has activated POS (an explicit, permanent decision) and the request is not positively non-US:
// then it is fulfilled only through a sale, so nothing is handed over without its money being written down. A request is
// non-US when every item was quoted for a listed country other than the US; a blank, invalid, unlisted or missing code counts as US.
// One definition of "US" (pos01_request_is_us, in the migration) serves the screens, the activation count and the database
// guard: only a listed non-US country is positively non-US; blank, malformed or unlisted codes count as the US.
const SALE_REQUIRED_SQL = 'EXISTS (SELECT 1 FROM pos_activation) AND pos01_request_is_us(o.id)';
async function orderSaleState(executor, orderId) {
  const ready = await executor.query("SELECT to_regclass('public.pos_activation') IS NOT NULL AS ok");
  if (!ready.rows[0].ok) return { sale: null, required: false };
  // A request can have a completed sale and a follow-on for the piece it kept: the live one first, else the latest.
  const sale = await executor.query("SELECT id, status FROM sales WHERE order_request_id = $1 AND status <> 'CANCELLED' ORDER BY (status IN ('DRAFT', 'OPEN')) DESC, id DESC LIMIT 1", [orderId]);
  const required = await executor.query(`SELECT (${SALE_REQUIRED_SQL}) AS ok FROM order_requests o WHERE o.id = $1`, [orderId]);
  return { sale: sale.rows[0] || null, required: !!(required.rows[0] && required.rows[0].ok) };
}

// The same for the admin screens: per request, the sale it is on and whether it needs one.
async function getOrderSaleStates(orderIds) {
  const ready = await pool.query("SELECT to_regclass('public.pos_activation') IS NOT NULL AS ok");
  if (!ready.rows[0].ok) return { required: new Set(), sales: new Map() };
  const sales = await pool.query(
    "SELECT DISTINCT ON (order_request_id) order_request_id, id, status FROM sales WHERE order_request_id = ANY($1) AND status <> 'CANCELLED' ORDER BY order_request_id, (status IN ('DRAFT', 'OPEN')) DESC, id DESC", [orderIds]);
  const required = await pool.query(`SELECT o.id FROM order_requests o WHERE o.id = ANY($1) AND (${SALE_REQUIRED_SQL})`, [orderIds]);
  return { required: new Set(required.rows.map((r) => r.id)), sales: new Map(sales.rows.map((r) => [r.order_request_id, { id: r.id, status: r.status }])) };
}

// Releasing, reserving or re-labelling a request that is on a sale would pull it apart from the sale.
function refuseIfOnSale({ sale }) {
  if (!sale) return;
  const err = new Error(`This request is on sale #${sale.id}. Open the sale to take payment, complete it or cancel it.`);
  err.code = 'ORDER_ON_SALE';
  err.saleId = sale.id;
  throw err;
}

// ─── ARCH-INV-09: Order fulfillment — RESERVED → SOLD lifecycle ─────────────────

// INV-SIZE-01: true when the artwork currently defines at least one size variant.
async function _artworkHasDefinedSizes(executor, artworkId) {
  const r = await executor.query(
    'SELECT EXISTS (SELECT 1 FROM artwork_sizes WHERE artwork_id = $1) AS has',
    [artworkId]
  );
  return r.rows[0].has;
}

// ARCH-POS-01: one inventory movement for a unit whose status the caller has just changed, inside its transaction.
async function recordMovement(executor, { physicalInventoryId, artworkId, type, referenceType, referenceId, notes, createdBy }) {
  await executor.query(
    `INSERT INTO inventory_movements
       (physical_inventory_id, artwork_id, movement_type, quantity_change, reference_type, reference_id, notes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [physicalInventoryId, artworkId, type, 0, referenceType, String(referenceId), notes || null, createdBy || null]
  );
}

async function fulfillOrderRequest(orderId, username) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // [1] Lock order row — first lock in consistent ordering
    const orderRes = await client.query(
      'SELECT id, status FROM order_requests WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (orderRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }
    if (orderRes.rows[0].status !== 'CONFIRMED') {
      const err = new Error(
        `Cannot fulfill this order: status is ${orderRes.rows[0].status}. Only CONFIRMED orders may be fulfilled.`
      );
      err.code = 'ORDER_NOT_CONFIRMED_FOR_FULFILLMENT';
      throw err;
    }
    const selling = await orderSaleState(client, orderId);
    refuseIfOnSale(selling);
    if (selling.required) {
      const err = new Error('Record the sale to fulfil this request: the payment is written down there, and completing the sale marks the request fulfilled.');
      err.code = 'SALE_REQUIRED';
      throw err;
    }

    // [2] Lock all items ORDER BY id ASC — second lock in consistent ordering
    const itemsRes = await client.query(
      `SELECT id, artwork_id, artwork_size_id, physical_inventory_id, snapshot_availability
       FROM order_request_items WHERE order_request_id = $1 ORDER BY id ASC FOR UPDATE`,
      [orderId]
    );
    const items = itemsRes.rows;

    // [3] Evaluate eligibility for every item before any mutation
    for (const item of items) {
      if (item.physical_inventory_id !== null) continue; // PI-backed — eligible
      if (item.snapshot_availability === 'MADE_TO_ORDER') continue; // non-PI — eligible
      if (item.snapshot_availability === 'IN_STOCK') {
        const err = new Error(
          `Item #${item.id} is an IN_STOCK item with no reserved physical inventory unit. ` +
          'Reserve a physical inventory unit for this item before fulfilling the order.'
        );
        err.code = 'IN_STOCK_ITEM_NOT_RESERVED';
        throw err;
      }
      // NULL or unrecognized snapshot_availability with no PI link
      const snapshotDisplay = item.snapshot_availability === null
        ? 'null'
        : JSON.stringify(item.snapshot_availability);
      const err = new Error(
        `Item #${item.id} has an unresolved availability type (snapshot_availability: ${snapshotDisplay}) ` +
        'and no reserved physical inventory unit. Review this item before fulfilling.'
      );
      err.code = 'FULFILLMENT_ITEM_TYPE_UNRESOLVED';
      throw err;
    }

    // [4] Process PI-backed items: lock PI, validate, mark SOLD, write movement
    for (const item of items.filter(i => i.physical_inventory_id !== null)) {
      const piId = item.physical_inventory_id;

      const piRes = await client.query(
        'SELECT id, artwork_id, artwork_size_id, status FROM physical_inventory WHERE id = $1 FOR UPDATE',
        [piId]
      );
      if (piRes.rows.length === 0) {
        const err = new Error(
          `Physical inventory unit #${piId} linked to item #${item.id} was not found`
        );
        err.code = 'FULFILLMENT_INTEGRITY_ERROR';
        throw err;
      }
      const pi = piRes.rows[0];

      if (pi.status !== 'RESERVED') {
        const err = new Error(
          `Physical inventory unit #${piId} linked to item #${item.id} is not reserved: it is ${statusWords(pi.status)}`
        );
        err.code = 'FULFILLMENT_INTEGRITY_ERROR';
        throw err;
      }
      if (pi.artwork_id !== item.artwork_id) {
        const err = new Error(
          `Physical inventory unit #${piId} artwork (${pi.artwork_id}) does not match ` +
          `item #${item.id} artwork (${item.artwork_id})`
        );
        err.code = 'FULFILLMENT_INTEGRITY_ERROR';
        throw err;
      }
      if (pi.artwork_size_id !== item.artwork_size_id) {
        const err = new Error(
          `Physical inventory unit #${piId} size (${pi.artwork_size_id}) does not match ` +
          `item #${item.id} size (${item.artwork_size_id})`
        );
        err.code = 'FULFILLMENT_INTEGRITY_ERROR';
        throw err;
      }
      // INV-SIZE-01: a size-less item matched to a size-less unit is only valid for an artwork without
      // size variants. Otherwise we cannot tell which size is being sold — refuse (whole order rolls back).
      if (item.artwork_size_id === null && await _artworkHasDefinedSizes(client, item.artwork_id)) {
        const err = new Error(
          `Item #${item.id} and physical inventory unit #${piId} have no size recorded, but the artwork has ` +
          'defined sizes, so the size being sold cannot be confirmed. Resolve the size before fulfilling.'
        );
        err.code = 'FULFILLMENT_SIZE_AMBIGUOUS';
        throw err;
      }

      // Mark PI SOLD — FK on order_request_items intentionally retained for historical traceability
      await client.query(
        'UPDATE physical_inventory SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        ['SOLD', piId]
      );

      await client.query(
        `INSERT INTO inventory_movements
           (physical_inventory_id, artwork_id, movement_type, quantity_change,
            reference_type, reference_id, notes, created_by)
         VALUES ($1, $2, 'SOLD', 0, 'order_request', $3, $4, $5)`,
        [
          piId,
          pi.artwork_id,
          String(orderId),
          `Sold — order request #${orderId} fulfilled, item #${item.id}`,
          username || null,
        ]
      );
    }

    // [5] Mark order FULFILLED
    const updated = await client.query(
      'UPDATE order_requests SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
      ['FULFILLED', orderId]
    );

    await client.query('COMMIT');
    return updated.rows[0] || null;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function updateOrderRequestStatus(id, status, username) {
  // Fast-fail pre-check (non-authoritative — concurrency protection enforced inside each transaction).
  const preCheck = await pool.query('SELECT status FROM order_requests WHERE id = $1', [id]);
  if (preCheck.rows.length === 0) return null;
  const preStatus = preCheck.rows[0].status;
  if (preStatus === 'FULFILLED' || preStatus === 'CANCELLED') {
    const err = new Error(`Cannot change the status of a ${preStatus} order`);
    err.code = 'ORDER_ALREADY_TERMINAL';
    throw err;
  }

  // FULFILLED: delegate to fulfillOrderRequest for full atomic lifecycle.
  if (status === 'FULFILLED') {
    return await fulfillOrderRequest(id, username);
  }

  // CANCELLED: auto-release all reserved physical inventory — all-or-nothing transaction.
  if (status === 'CANCELLED') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const orderRes = await client.query(
        'SELECT id, status FROM order_requests WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (orderRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      // Authoritative terminal check after lock
      const lockedStatus = orderRes.rows[0].status;
      if (lockedStatus === 'FULFILLED' || lockedStatus === 'CANCELLED') {
        await client.query('ROLLBACK');
        const err = new Error(`Cannot change the status of a ${lockedStatus} order`);
        err.code = 'ORDER_ALREADY_TERMINAL';
        throw err;
      }

      refuseIfOnSale(await orderSaleState(client, id));

      const itemsRes = await client.query(
        'SELECT id, physical_inventory_id FROM order_request_items WHERE order_request_id = $1 ORDER BY id ASC FOR UPDATE',
        [id]
      );
      const reservedItems = itemsRes.rows.filter(i => i.physical_inventory_id !== null);

      const piMap = {};
      for (const item of reservedItems) {
        const piRes = await client.query(
          'SELECT id, artwork_id, status FROM physical_inventory WHERE id = $1 FOR UPDATE',
          [item.physical_inventory_id]
        );
        if (piRes.rows.length === 0 || piRes.rows[0].status !== 'RESERVED') {
          const err = new Error(
            `Physical inventory unit #${item.physical_inventory_id} linked to item #${item.id} is not in RESERVED status`
          );
          err.code = 'RESERVATION_INTEGRITY_ERROR';
          throw err;
        }
        piMap[item.physical_inventory_id] = piRes.rows[0];
      }

      for (const item of reservedItems) {
        const pi = piMap[item.physical_inventory_id];
        await client.query(
          'UPDATE physical_inventory SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
          ['AVAILABLE', item.physical_inventory_id]
        );
        await client.query(
          'UPDATE order_request_items SET physical_inventory_id = NULL WHERE id = $1',
          [item.id]
        );
        await client.query(
          `INSERT INTO inventory_movements
             (physical_inventory_id, artwork_id, movement_type, quantity_change,
              reference_type, reference_id, notes, created_by)
           VALUES ($1, $2, 'RESERVATION_RELEASED', 0, 'order_request', $3, $4, $5)`,
          [
            item.physical_inventory_id,
            pi.artwork_id,
            String(id),
            `Reservation auto-released due to order request #${id} cancellation`,
            username || null,
          ]
        );
      }

      const updated = await client.query(
        'UPDATE order_requests SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
        [status, id]
      );
      await client.query('COMMIT');
      return updated.rows[0] || null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // All other statuses. The request is locked first, so a sale being made of it at the same moment is seen.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT status FROM order_requests WHERE id = $1 FOR UPDATE', [id]);
    if (current.rows.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }
    const s = current.rows[0].status;
    if (s === 'FULFILLED' || s === 'CANCELLED') {
      const err = new Error(`Cannot change the status of a ${s} order`);
      err.code = 'ORDER_ALREADY_TERMINAL';
      throw err;
    }
    if (s !== status) refuseIfOnSale(await orderSaleState(client, id));
    const result = await client.query(
      'UPDATE order_requests SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *',
      [id, status]
    );
    await client.query('COMMIT');
    return result.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// ─── ARCH-INV-08: Physical inventory reservation for order request items ────────

async function reservePhysicalInventoryForOrderItem(orderId, itemId, physicalInventoryId, username) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock order_requests first (consistent lock order: orders → items → PI)
    const orderRes = await client.query(
      'SELECT id, status FROM order_requests WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (orderRes.rows.length === 0) {
      const err = new Error('Order request not found');
      err.code = 'ORDER_NOT_FOUND';
      throw err;
    }
    if (orderRes.rows[0].status !== 'CONFIRMED') {
      const err = new Error('Reservation is only allowed for CONFIRMED order requests');
      err.code = 'ORDER_NOT_CONFIRMED';
      throw err;
    }
    refuseIfOnSale(await orderSaleState(client, orderId));

    const itemRes = await client.query(
      `SELECT id, order_request_id, artwork_id, artwork_size_id, physical_inventory_id
       FROM order_request_items WHERE id = $1 AND order_request_id = $2 FOR UPDATE`,
      [itemId, orderId]
    );
    if (itemRes.rows.length === 0) {
      const err = new Error('Order request item not found');
      err.code = 'ITEM_NOT_FOUND';
      throw err;
    }
    const item = itemRes.rows[0];
    if (item.physical_inventory_id !== null) {
      const err = new Error('This item already has a physical inventory unit reserved');
      err.code = 'ITEM_ALREADY_RESERVED';
      throw err;
    }

    const piRes = await client.query(
      'SELECT id, artwork_id, artwork_size_id, status FROM physical_inventory WHERE id = $1 FOR UPDATE',
      [physicalInventoryId]
    );
    if (piRes.rows.length === 0) {
      const err = new Error('Physical inventory unit not found');
      err.code = 'PI_NOT_FOUND';
      throw err;
    }
    const pi = piRes.rows[0];
    if (pi.status !== 'AVAILABLE') {
      const err = new Error(`This physical unit is not available: it is ${statusWords(pi.status)}.`);
      err.code = 'PI_NOT_AVAILABLE';
      throw err;
    }
    if (pi.artwork_id !== item.artwork_id) {
      const err = new Error('Physical inventory unit does not match the requested artwork');
      err.code = 'ARTWORK_MISMATCH';
      throw err;
    }
    // Strict size match — NULL item size means no-size-variant artwork; only PI with NULL size satisfies it.
    if (pi.artwork_size_id !== item.artwork_size_id) {
      const err = new Error('Physical inventory unit size does not match the requested item size');
      err.code = 'SIZE_MISMATCH';
      throw err;
    }
    // INV-SIZE-01: NULL === NULL is only a genuine match for an artwork WITHOUT size variants. For an
    // artwork that defines sizes, a size-less order line and a size-less unit say nothing about which
    // size is being reserved, so refuse rather than guess.
    if (item.artwork_size_id === null && await _artworkHasDefinedSizes(client, item.artwork_id)) {
      const err = new Error(
        'This artwork has defined sizes, but the order item (and this unit) have no size recorded, so the ' +
        'correct size cannot be confirmed. Resolve the size on the order item and unit before reserving.'
      );
      err.code = 'SIZE_AMBIGUOUS';
      throw err;
    }

    await client.query(
      'UPDATE physical_inventory SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      ['RESERVED', physicalInventoryId]
    );
    await client.query(
      'UPDATE order_request_items SET physical_inventory_id = $1 WHERE id = $2',
      [physicalInventoryId, itemId]
    );
    await client.query(
      `INSERT INTO inventory_movements
         (physical_inventory_id, artwork_id, movement_type, quantity_change,
          reference_type, reference_id, notes, created_by)
       VALUES ($1, $2, 'RESERVED', 0, 'order_request', $3, $4, $5)`,
      [
        physicalInventoryId,
        pi.artwork_id,
        String(orderId),
        `Reserved for order request #${orderId}, item #${itemId}`,
        username || null,
      ]
    );

    await client.query('COMMIT');
    return { orderId, itemId, physicalInventoryId };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function releasePhysicalInventoryForOrderItem(orderId, itemId, username) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock order_requests first (consistent lock order)
    const orderRes = await client.query(
      'SELECT id FROM order_requests WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (orderRes.rows.length === 0) {
      const err = new Error('Order request not found');
      err.code = 'ORDER_NOT_FOUND';
      throw err;
    }
    refuseIfOnSale(await orderSaleState(client, orderId));

    const itemRes = await client.query(
      `SELECT id, artwork_id, physical_inventory_id
       FROM order_request_items WHERE id = $1 AND order_request_id = $2 FOR UPDATE`,
      [itemId, orderId]
    );
    if (itemRes.rows.length === 0) {
      const err = new Error('Order request item not found');
      err.code = 'ITEM_NOT_FOUND';
      throw err;
    }
    const item = itemRes.rows[0];
    if (item.physical_inventory_id === null) {
      const err = new Error('This item does not have a reserved physical inventory unit');
      err.code = 'ITEM_NOT_RESERVED';
      throw err;
    }

    const piId = item.physical_inventory_id;
    const piRes = await client.query(
      'SELECT id, artwork_id, status FROM physical_inventory WHERE id = $1 FOR UPDATE',
      [piId]
    );
    if (piRes.rows.length === 0) {
      const err = new Error('Physical inventory unit not found');
      err.code = 'PI_NOT_FOUND';
      throw err;
    }
    const pi = piRes.rows[0];
    if (pi.status !== 'RESERVED') {
      const err = new Error(`This physical unit is not reserved: it is ${statusWords(pi.status)}.`);
      err.code = 'PI_NOT_RESERVED';
      throw err;
    }

    await client.query(
      'UPDATE physical_inventory SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      ['AVAILABLE', piId]
    );
    await client.query(
      'UPDATE order_request_items SET physical_inventory_id = NULL WHERE id = $1',
      [itemId]
    );
    await client.query(
      `INSERT INTO inventory_movements
         (physical_inventory_id, artwork_id, movement_type, quantity_change,
          reference_type, reference_id, notes, created_by)
       VALUES ($1, $2, 'RESERVATION_RELEASED', 0, 'order_request', $3, $4, $5)`,
      [
        piId,
        pi.artwork_id,
        String(orderId),
        `Reservation released from order request #${orderId}, item #${itemId}`,
        username || null,
      ]
    );

    await client.query('COMMIT');
    return { orderId, itemId, piId };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function getReservationCandidatesForItem(orderId, itemId) {
  const itemRes = await pool.query(
    `SELECT id, artwork_id, artwork_size_id
     FROM order_request_items WHERE id = $1 AND order_request_id = $2`,
    [itemId, orderId]
  );
  if (itemRes.rows.length === 0) {
    const err = new Error('Order request item not found');
    err.code = 'ITEM_NOT_FOUND';
    throw err;
  }
  const item = itemRes.rows[0];

  // INV-SIZE-01: no candidates for a size-less line on an artwork that defines sizes (ambiguous).
  if (item.artwork_size_id === null && await _artworkHasDefinedSizes(pool, item.artwork_id)) {
    return [];
  }

  const result = await pool.query(
    `SELECT pi.id, pi.artwork_id, pi.artwork_size_id, pi.status,
            pi.condition_notes, pi.notes, pi.received_date, pi.inspected_date,
            pi.source, a.title AS artwork_title, asz.size_label,
            s.delivered_date AS shipment_delivered_date
     FROM physical_inventory pi
     LEFT JOIN artworks a ON a.id = pi.artwork_id
     LEFT JOIN artwork_sizes asz ON asz.id = pi.artwork_size_id
     LEFT JOIN shipments s ON s.id = pi.shipment_id
     WHERE pi.artwork_id = $1
       AND pi.status = 'AVAILABLE'
       AND pi.artwork_size_id IS NOT DISTINCT FROM $2
       AND pi.id NOT IN (
         SELECT ori.physical_inventory_id
         FROM order_request_items ori
         WHERE ori.physical_inventory_id IS NOT NULL
       )
     ORDER BY pi.id`,
    [item.artwork_id, item.artwork_size_id]
  );
  return result.rows;
}

// ─── ARCH-INV-05: Admin shipment creation and item assignment ────────────────

const ALLOWED_SHIPMENT_STATUSES_CREATE = new Set(['DRAFT', 'READY_TO_SHIP']);
const ALLOWED_SHIPMENT_STATUSES_UPDATE = new Set([
  'DRAFT', 'READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS',
  'DELIVERED', 'CLOSED', 'CANCELLED',
]);

async function createShipmentAdmin({ reference_number, source_location, destination_location, status, expected_ship_date, notes }) {
  const result = await pool.query(
    `INSERT INTO shipments
       (reference_number, source_location, destination_location, status, expected_ship_date, notes, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
     RETURNING *`,
    [
      reference_number,
      source_location || null,
      destination_location || null,
      status || 'DRAFT',
      expected_ship_date || null,
      notes || null,
    ]
  );
  return result.rows[0];
}

// Updates header fields and optionally status. When status transitions to
// SHIPPED, cascades all PENDING_SHIPMENT physical_inventory rows to IN_TRANSIT
// and writes a SHIPPED movement per row. All in a single transaction.
// currentStatus must be the shipment's status BEFORE this update.
// The SHIPPED cascade (PENDING_SHIPMENT → IN_TRANSIT + movement logs) runs only
// when transitioning INTO SHIPPED — not on same-status re-saves.
async function updateShipmentAdmin(id, fields, username, currentStatus) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { status, reference_number, source_location, destination_location,
            carrier, tracking_number, expected_ship_date, shipped_date,
            delivered_date, cancellation_reason, shipped_date_unknown } = fields;
    let notes = fields.notes;

    // ARCH-INV-11: a shipment with an issued customs invoice is not cancelled under it. The shipment lock is taken first
    // (as everywhere else); void the customs invoice first, which keeps its number and PDF in the history.
    if (status === 'CANCELLED' && currentStatus !== 'CANCELLED') await assertManifestOpen(client, id, 'cancelling the shipment');

    // Lock the shipment row and re-check its status inside the transaction: the route validated the
    // transition against an earlier read, and a concurrent change must never be overwritten.
    const locked = await client.query('SELECT status, notes, shipped_date, delivered_date FROM shipments WHERE id = $1 FOR UPDATE', [id]);
    if (!locked.rows[0]) { await client.query('ROLLBACK'); return null; }
    if (currentStatus !== undefined && locked.rows[0].status !== currentStatus) {
      await client.query('ROLLBACK');
      const err = new Error(`Shipment status changed to ${locked.rows[0].status} while this request was being processed; reload and try again.`);
      err.code = 'SHIPMENT_STATE_CHANGED';
      throw err;
    }

    // FIX-02: the real-world events are recorded when the status moves. Moving INTO Shipped records the shipped
    // date and moving INTO Delivered records the delivered date: the date the administrator supplies, otherwise the
    // day the transition is saved. Nothing is back-filled on records that already have a date or that are not
    // making that transition (legacy rows keep a blank date: it is shown as "Not recorded", never invented).
    // B1 (2026-12-02): when the administrator states that the departure date is unknown, the shipped date stays
    // NULL (shown as "Not recorded"); the day of entry is never substituted. The route accepts the flag only on the
    // transition into Shipped and never together with a shipped date.
    const enteringShipped = status === 'SHIPPED' && currentStatus !== 'SHIPPED';
    const departureUnknown = enteringShipped && shipped_date_unknown === true && !shipped_date;
    const capturesShipped = enteringShipped && !departureUnknown;
    const capturesDelivered = status === 'DELIVERED' && currentStatus !== 'DELIVERED';

    const isCancelling = status === 'CANCELLED' && currentStatus !== 'CANCELLED';
    if (isCancelling) {
      // Audit line on the shipment itself (who / when / why), appended to any existing notes.
      // On one line: the cancellation date is read back from these notes, and a reason must not be able to write another.
      const why = String(cancellation_reason).replace(/[\r\n\u2028\u2029]+/g, ' ');
      const line = `Cancelled by ${username || 'unknown'} at ${new Date().toISOString()}: ${why}`;
      notes = locked.rows[0].notes ? `${locked.rows[0].notes}\n${line}` : line;
    }
    if (departureUnknown) {
      // Audit line: who stated that the departure date is unknown, and when (the real time of entry).
      const base = notes ?? locked.rows[0].notes;
      const line = `Marked Shipped by ${username || 'unknown'} at ${new Date().toISOString()}: departure date unknown (not recorded)`;
      notes = base ? `${base}\n${line}` : line;
    }

    const result = await client.query(
      `UPDATE shipments SET
         reference_number     = COALESCE($2, reference_number),
         source_location      = COALESCE($3, source_location),
         destination_location = COALESCE($4, destination_location),
         carrier              = COALESCE($5, carrier),
         tracking_number      = COALESCE($6, tracking_number),
         status               = COALESCE($7, status),
         expected_ship_date   = COALESCE($8, expected_ship_date),
         shipped_date         = COALESCE($9::date, shipped_date, CASE WHEN $12::boolean THEN CURRENT_DATE END),
         delivered_date       = COALESCE($10::date, delivered_date, CASE WHEN $13::boolean THEN CURRENT_DATE END),
         notes                = COALESCE($11, notes),
         updated_at           = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING *`,
      [id, reference_number ?? null, source_location ?? null,
       destination_location ?? null, carrier ?? null,
       tracking_number ?? null, status ?? null,
       expected_ship_date ?? null, shipped_date ?? null,
       delivered_date ?? null, notes ?? null, capturesShipped, capturesDelivered]
    );
    const shipment = result.rows[0];
    if (!shipment) { await client.query('ROLLBACK'); return null; }

    // D3 / D3b (approved 2026-11-28): cancelling a DRAFT or READY_TO_SHIP shipment archives its PENDING_SHIPMENT
    // units in this same transaction. Units and their shipment link are kept; one append-only ARCHIVED movement per
    // unit records the administrator, the reason and the time. Any failure rolls back the cancellation too.
    // Shipments that have been shipped or delivered are never cancellable (see SHIPMENT_TRANSITION_MAP).
    if (isCancelling && (currentStatus === 'DRAFT' || currentStatus === 'READY_TO_SHIP')) {
      // D3b: the same rule applies to READY_TO_SHIP. If ANY unit of the shipment has moved beyond PENDING_SHIPMENT
      // (or is otherwise not pending) the automatic cancellation is refused for explicit review — such a unit is
      // never changed here, and nothing else is changed either.
      const progressed = await client.query(
        `SELECT id, status FROM physical_inventory
          WHERE shipment_id = $1 AND status <> 'PENDING_SHIPMENT'
          ORDER BY id FOR UPDATE`,
        [id]
      );
      if (progressed.rows.length > 0) {
        await client.query('ROLLBACK');
        const err = new Error(
          `This shipment cannot be cancelled automatically: ${progressed.rows.length} unit(s) are no longer pending ` +
          `(${progressed.rows.map(r => `#${r.id} ${statusWords(r.status)}`).join(', ')}). Review those units first.`
        );
        err.code = 'SHIPMENT_UNITS_PROGRESSED';
        throw err;
      }
      const units = await client.query(
        `SELECT id, artwork_id FROM physical_inventory
          WHERE shipment_id = $1 AND status = 'PENDING_SHIPMENT'
          ORDER BY id FOR UPDATE`,
        [id]
      );
      for (const unit of units.rows) {
        await client.query(
          `UPDATE physical_inventory SET status = 'ARCHIVED', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [unit.id]
        );
        await client.query(
          `INSERT INTO inventory_movements
             (physical_inventory_id, artwork_id, movement_type, quantity_change,
              reference_type, reference_id, notes, created_by)
           VALUES ($1, $2, 'ARCHIVED', 0, 'shipment', $3, $4, $5)`,
          [unit.id, unit.artwork_id, String(id), `Shipment cancelled from ${currentStatus}: ${cancellation_reason}`, username || null]
        );
      }
    }

    // Cascade only on the actual transition into SHIPPED, never on a same-status re-save.
    if (status === 'SHIPPED' && currentStatus !== 'SHIPPED') {
      const piResult = await client.query(
        `UPDATE physical_inventory
         SET status = 'IN_TRANSIT', updated_at = CURRENT_TIMESTAMP
         WHERE shipment_id = $1 AND status = 'PENDING_SHIPMENT'
         RETURNING id, artwork_id`,
        [id]
      );
      for (const row of piResult.rows) {
        await client.query(
          `INSERT INTO inventory_movements
             (physical_inventory_id, artwork_id, movement_type, quantity_change,
              reference_type, reference_id, notes, created_by)
           VALUES ($1, $2, 'SHIPPED', 0, 'shipment', $3, $4, $5)`,
          [row.id, row.artwork_id, String(id),
           departureUnknown ? 'Shipment marked SHIPPED (departure date unknown, not recorded)' : 'Shipment marked SHIPPED',
           username || null]
        );
      }
    }

    // ARCH-INV-06: DELIVERED cascade — all IN_TRANSIT PI rows become RECEIVED.
    // B1: received_date keeps its meaning (the time the receipt was RECORDED, never backdated). The historical arrival
    // is the shipment's delivered_date (DATE), which the movement note states; the admin screens show both.
    if (status === 'DELIVERED' && currentStatus !== 'DELIVERED') {
      const piResult = await client.query(
        `UPDATE physical_inventory
         SET status = 'RECEIVED', received_date = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
         WHERE shipment_id = $1 AND status = 'IN_TRANSIT'
         RETURNING id, artwork_id`,
        [id]
      );
      for (const row of piResult.rows) {
        await client.query(
          `INSERT INTO inventory_movements
             (physical_inventory_id, artwork_id, movement_type, quantity_change,
              reference_type, reference_id, notes, created_by)
           VALUES ($1, $2, 'RECEIVED', 0, 'shipment', $3, $4, $5)`,
          [row.id, row.artwork_id, String(id),
           `Shipment marked DELIVERED (arrival date ${dateOnly(shipment.delivered_date) || 'not recorded'})`,
           username || null]
        );
      }
    }

    await client.query('COMMIT');
    return shipment;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// ─── ARCH-INV-10 CP1: shipment item artwork/size integrity ───────────────────

// ARCH-INV-11 B6: while a customs invoice is issued for the shipment, its manifest is protected (see invoicing/manifestLock.js).
// Runs in the caller's transaction, after taking the shipment lock that invoice issuing also takes.
async function assertManifestOpen(client, shipmentId, change) {
  await manifestLock.lockShipment(client, shipmentId);
  const invoice = await manifestLock.issuedCustomsInvoice(client, shipmentId);
  if (invoice) throw shipmentItemError('MANIFEST_LOCKED_BY_CUSTOMS_INVOICE', manifestLock.lockedMessage(invoice, change), 409);
}

// Builds a validation error the route layer maps to an HTTP response.
function shipmentItemError(code, message, httpStatus = 400) {
  const err = new Error(message);
  err.code = code;
  err.httpStatus = httpStatus;
  err.isShipmentItemValidation = true;
  return err;
}

// Validates an artwork + size pair against authoritative DB records.
//   - artwork must exist
//   - artwork WITH size variants → a size belonging to that artwork is required
//   - artwork WITHOUT size variants → size must be NULL
// `executor` is a pg Pool or an open transaction client. With `lock` = true the artwork
// and its size rows are locked FOR SHARE so they cannot be removed/rewritten before the
// calling transaction commits. `artwork_size_id` must already be null or a positive integer.
async function _validateShipmentItemTarget(executor, artwork_id, artwork_size_id, lock) {
  const lockSql = lock ? ' FOR SHARE' : '';
  const artworkResult = await executor.query(
    `SELECT id FROM artworks WHERE id = $1${lockSql}`,
    [artwork_id]
  );
  if (!artworkResult.rows[0]) {
    throw shipmentItemError('ARTWORK_NOT_FOUND', 'Artwork not found', 404);
  }

  const sizesResult = await executor.query(
    `SELECT id, size_label FROM artwork_sizes WHERE artwork_id = $1 ORDER BY price ASC, id ASC${lockSql}`,
    [artwork_id]
  );
  const sizes = sizesResult.rows;

  if (sizes.length === 0) {
    if (artwork_size_id !== null && artwork_size_id !== undefined) {
      throw shipmentItemError(
        'SIZE_NOT_APPLICABLE',
        'This artwork has no size variants; artwork_size_id must be empty.'
      );
    }
    return { sizes };
  }

  if (artwork_size_id === null || artwork_size_id === undefined) {
    throw shipmentItemError(
      'SIZE_REQUIRED',
      `This artwork has size variants (${sizes.map(s => s.size_label).join(', ')}). A size is required.`
    );
  }
  if (!sizes.some(s => s.id === artwork_size_id)) {
    throw shipmentItemError(
      'SIZE_NOT_FOR_ARTWORK',
      'artwork_size_id does not belong to this artwork'
    );
  }
  return { sizes };
}

// Non-locking validation used by the route for early, correctly-prioritised errors.
// addShipmentItemAdmin re-validates inside its transaction (the authoritative check).
function validateShipmentItemTarget(artwork_id, artwork_size_id) {
  return _validateShipmentItemTarget(pool, artwork_id, artwork_size_id, false);
}

// Lightweight artwork list for admin selectors (shipment item entry). Returns only
// id/title/sku/status plus the artwork's size variants — no pricing, images or other
// fields. ARCHIVED and SOLD artworks are excluded unless includeAll is true.
async function getShipmentArtworkOptionsAdmin({ includeAll = false } = {}) {
  const result = await pool.query(
    `SELECT a.id, a.title, a.sku, a.status,
            COALESCE(
              json_agg(json_build_object('id', s.id, 'size_label', s.size_label)
                       ORDER BY s.price ASC, s.id ASC)
                FILTER (WHERE s.id IS NOT NULL),
              '[]'::json
            ) AS sizes
     FROM artworks a
     LEFT JOIN artwork_sizes s ON s.artwork_id = a.id
     WHERE ($1::boolean OR a.status IS NULL OR a.status NOT IN ('ARCHIVED', 'SOLD'))
     GROUP BY a.id
     ORDER BY LOWER(a.title) ASC, a.id ASC`,
    [includeAll === true]
  );
  return result.rows;
}

// Adds one artwork (optionally a specific size) to a shipment, creates
// `quantity` individual physical_inventory rows at PENDING_SHIPMENT, and
// writes a CREATED inventory_movement per row. All in a single transaction.
// The artwork/size pair is validated first (ARCH-INV-10 CP1); a failed validation
// rolls back before any row is written.
async function addShipmentItemAdmin(shipmentId, { artwork_id, artwork_size_id, quantity, notes }, username) {
  const qty = quantity || 1;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertManifestOpen(client, shipmentId, 'adding an item');

    // Authoritative artwork/size integrity check — throws before any row is written.
    await _validateShipmentItemTarget(client, artwork_id, artwork_size_id ?? null, true);

    const siResult = await client.query(
      `INSERT INTO shipment_items (shipment_id, artwork_id, artwork_size_id, quantity, notes)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [shipmentId, artwork_id, artwork_size_id || null, qty, notes || null]
    );
    const shipmentItem = siResult.rows[0];

    const piRows = [];
    for (let i = 0; i < qty; i++) {
      const piResult = await client.query(
        `INSERT INTO physical_inventory (artwork_id, artwork_size_id, shipment_id, status, source, updated_at)
         VALUES ($1, $2, $3, 'PENDING_SHIPMENT', 'India - Artist Studio', CURRENT_TIMESTAMP)
         RETURNING *`,
        [artwork_id, artwork_size_id || null, shipmentId]
      );
      const pi = piResult.rows[0];
      piRows.push(pi);
      await client.query(
        `INSERT INTO inventory_movements
           (physical_inventory_id, artwork_id, movement_type, quantity_change,
            reference_type, reference_id, notes, created_by)
         VALUES ($1, $2, 'CREATED', 1, 'shipment', $3, 'Physical inventory row created', $4)`,
        [pi.id, artwork_id, String(shipmentId), username || null]
      );
    }

    await client.query('COMMIT');
    return { shipmentItem, physicalInventoryRows: piRows };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// Removes a shipment item (DRAFT shipments only). Deletes the associated
// PENDING_SHIPMENT physical_inventory rows for that artwork + size + shipment.
async function removeShipmentItemAdmin(shipmentId, itemId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertManifestOpen(client, shipmentId, 'removing an item');

    const itemResult = await client.query(
      'SELECT * FROM shipment_items WHERE id = $1 AND shipment_id = $2',
      [itemId, shipmentId]
    );
    const item = itemResult.rows[0];
    if (!item) { await client.query('ROLLBACK'); return null; }

    await client.query(
      `DELETE FROM physical_inventory
       WHERE id IN (
         SELECT id FROM physical_inventory
         WHERE shipment_id = $1
           AND artwork_id = $2
           AND (artwork_size_id = $3 OR ($3 IS NULL AND artwork_size_id IS NULL))
           AND status = 'PENDING_SHIPMENT'
         LIMIT $4
       )`,
      [shipmentId, item.artwork_id, item.artwork_size_id || null, item.quantity]
    );

    await client.query('DELETE FROM shipment_items WHERE id = $1', [itemId]);

    await client.query('COMMIT');
    return { deleted: true };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// ─── ARCH-INV-04: Admin read-only inventory views ────────────────────────────

async function getShipmentsAdmin() {
  const result = await pool.query(`
    SELECT s.*, COUNT(si.id)::int AS item_count
    FROM shipments s
    LEFT JOIN shipment_items si ON si.shipment_id = s.id
    GROUP BY s.id
    ORDER BY s.created_at DESC
  `);
  return result.rows;
}

async function getShipmentByIdAdmin(id) {
  const shipmentResult = await pool.query(
    'SELECT * FROM shipments WHERE id = $1',
    [id]
  );
  const shipment = shipmentResult.rows[0];
  if (!shipment) return null;
  const itemsResult = await pool.query(
    `SELECT si.*, a.title AS artwork_title, a.sku AS artwork_sku,
            asz.size_label AS size_label,
            EXISTS (SELECT 1 FROM artwork_sizes x WHERE x.artwork_id = si.artwork_id) AS artwork_has_sizes
     FROM shipment_items si
     JOIN artworks a ON a.id = si.artwork_id
     LEFT JOIN artwork_sizes asz ON asz.id = si.artwork_size_id
     WHERE si.shipment_id = $1
     ORDER BY si.id ASC`,
    [id]
  );
  shipment.items = itemsResult.rows;
  return shipment;
}

async function getPhysicalInventoryAdmin(shipmentId = null) {
  const whereClause = shipmentId ? 'WHERE pi.shipment_id = $1' : '';
  const params = shipmentId ? [shipmentId] : [];
  const result = await pool.query(`
    SELECT pi.*,
           a.title AS artwork_title, a.sku AS artwork_sku,
           asz.size_label AS size_label,
           s.reference_number AS shipment_reference,
           -- B1: the historical arrival date (the shipment's delivered date, DATE "YYYY-MM-DD"); pi.received_date is
           -- the time the receipt was recorded.
           s.delivered_date AS shipment_delivered_date,
           -- D6 eligibility context: a unit is offerable only for an exact size match (sized artwork) or with no size (unsized artwork).
           EXISTS (SELECT 1 FROM artwork_sizes z WHERE z.artwork_id = pi.artwork_id) AS artwork_has_sizes,
           a.status AS artwork_status, a.show_on_website AS artwork_show_on_website,
           -- D4: the latest damage event has not yet been answered by a NEW inspection movement.
           EXISTS (
             SELECT 1 FROM inventory_movements d
              WHERE d.physical_inventory_id = pi.id AND d.movement_type = 'DAMAGED'
                AND NOT EXISTS (
                  SELECT 1 FROM inventory_movements i
                   WHERE i.physical_inventory_id = pi.id AND i.movement_type = 'INSPECTED' AND i.id > d.id)
           ) AS needs_recovery_inspection
    FROM physical_inventory pi
    JOIN artworks a ON a.id = pi.artwork_id
    LEFT JOIN artwork_sizes asz ON asz.id = pi.artwork_size_id
    LEFT JOIN shipments s ON s.id = pi.shipment_id
    ${whereClause}
    ORDER BY pi.created_at DESC
  `, params);
  return result.rows;
}

// ─── ARCH-INV-06: Physical inventory status transitions ──────────────────────

const PI_TRANSITION_MAP = {
  IN_TRANSIT:           new Set(['RECEIVED']),
  RECEIVED:             new Set(['INSPECTION_REQUIRED', 'INSPECTED', 'DAMAGED', 'ARCHIVED']),
  INSPECTION_REQUIRED:  new Set(['INSPECTED', 'DAMAGED', 'ARCHIVED']),
  INSPECTED:            new Set(['AVAILABLE', 'DAMAGED', 'ARCHIVED']),
  AVAILABLE:            new Set(['DAMAGED', 'ARCHIVED']),
  // D4 (approved 2026-11-27): a damaged unit can NEVER go straight back to AVAILABLE. It must be
  // sent for re-inspection (INSPECTION_REQUIRED), receive a NEW documented inspection (INSPECTED,
  // notes required) and only then become AVAILABLE. An earlier inspection never satisfies this.
  DAMAGED:              new Set(['INSPECTION_REQUIRED', 'ARCHIVED']),
  PENDING_SHIPMENT:     new Set([]),
  RESERVED:             new Set([]),
  SOLD:                 new Set([]),
  ARCHIVED:             new Set([]),
};

function _piMovementType(toStatus) {
  if (toStatus === 'RECEIVED') return 'RECEIVED';
  if (toStatus === 'INSPECTED') return 'INSPECTED';
  if (toStatus === 'DAMAGED') return 'DAMAGED';
  if (toStatus === 'ARCHIVED') return 'ARCHIVED';
  return 'ADJUSTED'; // INSPECTION_REQUIRED and AVAILABLE
}

function _piMovementNotes(fromStatus, toStatus) {
  if (toStatus === 'INSPECTION_REQUIRED') return `Status changed from ${fromStatus} to INSPECTION_REQUIRED`;
  if (toStatus === 'AVAILABLE') return `Status changed from ${fromStatus} to AVAILABLE`;
  return null;
}

// D4: true when the unit has a DAMAGED movement that no later INSPECTED movement has followed —
// i.e. the latest damage event has not yet been answered by a NEW inspection. Movements are
// append-only and ordered by id, so "later" is id order. Evaluated on the caller's transaction
// client (the unit row is already locked FOR UPDATE there).
async function _damageRecoveryState(executor, piId) {
  const r = await executor.query(
    `SELECT EXISTS (
              SELECT 1 FROM inventory_movements
               WHERE physical_inventory_id = $1 AND movement_type = 'DAMAGED') AS had_damage,
            EXISTS (
              SELECT 1 FROM inventory_movements d
               WHERE d.physical_inventory_id = $1 AND d.movement_type = 'DAMAGED'
                 AND NOT EXISTS (
                   SELECT 1 FROM inventory_movements i
                    WHERE i.physical_inventory_id = $1 AND i.movement_type = 'INSPECTED' AND i.id > d.id)
            ) AS pending`,
    [piId]
  );
  return { hadDamage: r.rows[0].had_damage === true, pending: r.rows[0].pending === true };
}

function _piError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function updatePhysicalInventoryStatusAdmin(piId, newStatus, username, conditionNotes) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const piResult = await client.query(
      'SELECT id, artwork_id, status FROM physical_inventory WHERE id = $1 FOR UPDATE',
      [piId]
    );
    const pi = piResult.rows[0];
    if (!pi) { await client.query('ROLLBACK'); return null; }

    const allowed = PI_TRANSITION_MAP[pi.status];
    if (!allowed || !allowed.has(newStatus)) {
      const err = new Error(`A physical unit cannot be changed from “${statusLabel(pi.status)}” to “${statusLabel(newStatus)}”.`);
      err.code = 'INVALID_PI_TRANSITION';
      await client.query('ROLLBACK');
      throw err;
    }

    // D4 damage-recovery safeguards (backend-enforced, in addition to the transition map).
    let recovery = { hadDamage: false, pending: false };
    if (newStatus === 'INSPECTED' || newStatus === 'AVAILABLE') {
      recovery = await _damageRecoveryState(client, piId);
    }
    if (newStatus === 'INSPECTED' && recovery.pending && !conditionNotes) {
      await client.query('ROLLBACK');
      throw _piError('RECOVERY_NOTES_REQUIRED',
        'This unit was damaged. A new inspection must be documented: condition_notes is required to record the recovery inspection.');
    }
    // POS-9: a piece that came back from a sale is inspected, with notes, before it can be offered again. This only reads the
    // movement history, so it changes nothing for a database that has never had a sale.
    if (newStatus === 'INSPECTED' && !conditionNotes) {
      const back = await client.query(
        `SELECT EXISTS (SELECT 1 FROM inventory_movements r WHERE r.physical_inventory_id = $1 AND r.movement_type = 'RETURNED'
                 AND NOT EXISTS (SELECT 1 FROM inventory_movements i WHERE i.physical_inventory_id = $1 AND i.movement_type = 'INSPECTED' AND i.id > r.id)) AS pending`, [piId]);
      if (back.rows[0].pending) {
        await client.query('ROLLBACK');
        throw _piError('RETURN_NOTES_REQUIRED',
          'This piece was returned by a customer. Document its inspection: condition_notes is required before it can be offered again.');
      }
    }
    // POS-10: a written-off piece is a booked loss and stays out of stock while the write-off stands. Reads nothing on a
    // database without the sales tables.
    const retired = (s) => s === 'DAMAGED' || s === 'ARCHIVED';
    if (retired(pi.status) && !retired(newStatus)) {
      const table = await client.query("SELECT to_regclass('public.inventory_write_offs') IS NOT NULL AS present");
      if (table.rows[0].present
          && (await client.query('SELECT 1 FROM inventory_write_offs WHERE physical_inventory_id = $1 AND reversed_at IS NULL', [piId])).rows.length) {
        await client.query('ROLLBACK');
        throw _piError('UNIT_WRITTEN_OFF', 'This piece is written off as a loss. The owner reverses the write-off (Profit, then Losses) before it goes back into stock.');
      }
    }
    if (newStatus === 'AVAILABLE' && recovery.pending) {
      await client.query('ROLLBACK');
      throw _piError('RECOVERY_INSPECTION_REQUIRED',
        'This unit was damaged after its last inspection. It needs a new documented inspection before it can be made available.');
    }

    const dateFields = [];
    if (newStatus === 'RECEIVED') dateFields.push('received_date = CURRENT_TIMESTAMP');
    if (newStatus === 'INSPECTED') dateFields.push('inspected_date = CURRENT_TIMESTAMP');

    const dateSet = dateFields.length > 0 ? ', ' + dateFields.join(', ') : '';
    const conditionSet = conditionNotes ? ', condition_notes = $3' : '';
    const params = conditionNotes ? [newStatus, piId, conditionNotes] : [newStatus, piId];

    const updated = await client.query(
      `UPDATE physical_inventory
       SET status = $1, updated_at = CURRENT_TIMESTAMP${dateSet}${conditionSet}
       WHERE id = $2
       RETURNING *`,
      params
    );

    const movType = _piMovementType(newStatus);
    let movNotes = _piMovementNotes(pi.status, newStatus) || conditionNotes || null;
    // D4: make the recovery path self-describing in the append-only history.
    if (pi.status === 'DAMAGED' && newStatus === 'INSPECTION_REQUIRED') {
      movNotes = `Re-inspection required after damage (status changed from DAMAGED to INSPECTION_REQUIRED)${conditionNotes ? `: ${conditionNotes}` : ''}`;
    } else if (newStatus === 'INSPECTED' && recovery.pending) {
      movNotes = `Recovery inspection after damage: ${conditionNotes}`;
    } else if (newStatus === 'AVAILABLE' && recovery.hadDamage) {
      movNotes = `Status changed from ${pi.status} to AVAILABLE (recovered after damage; new inspection recorded)`;
    }

    await client.query(
      `INSERT INTO inventory_movements
         (physical_inventory_id, artwork_id, movement_type, quantity_change,
          reference_type, reference_id, notes, created_by)
       VALUES ($1, $2, $3, 0, 'physical_inventory', $4, $5, $6)`,
      [piId, pi.artwork_id, movType, String(piId), movNotes, username || null]
    );

    await client.query('COMMIT');
    return updated.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function getPhysicalInventorySummaryForArtwork(artworkId) {
  const result = await pool.query(
    `SELECT status, COUNT(*)::int AS count
     FROM physical_inventory
     WHERE artwork_id = $1
     GROUP BY status
     ORDER BY status`,
    [artworkId]
  );
  return result.rows;
}

// ARCH-INV-10 CP2: filterable, human-readable movement history (read-only).
//
// `filters` is the object from inventoryMovementFilters.parseMovementFilters:
//   { physicalInventoryId, artworkId, movementType, dateFrom, dateTo, limit, offset }
// For backward compatibility a bare number (the old physical_inventory_id argument) or
// null/undefined is also accepted; with no filters the result is the newest 500 movements,
// exactly as before.
//
// All filters are applied in SQL BEFORE LIMIT/OFFSET, so a narrow filter can never lose
// matching historical rows to newer unrelated ones. Rows are ordered newest first
// (created_at, then id as a stable tie-break).
//
// Movements are append-only history. A NULL physical_inventory_id means the physical
// inventory record the event referred to no longer exists (its link was cleared when the record
// was removed, e.g. a draft shipment item was deleted). Such rows are returned unchanged with
// physical_inventory_linked = false; no inventory identity is invented for them.
async function getInventoryMovementsAdmin(filtersOrPiId = null) {
  const f = (filtersOrPiId !== null && typeof filtersOrPiId === 'object')
    ? filtersOrPiId
    : { physicalInventoryId: filtersOrPiId || null };

  const where = [];
  const params = [];
  const add = (sqlWithPlaceholder, value) => {
    params.push(value);
    where.push(sqlWithPlaceholder.replace('$?', `$${params.length}`));
  };

  if (f.physicalInventoryId) add('im.physical_inventory_id = $?', f.physicalInventoryId);
  if (f.artworkId)           add('im.artwork_id = $?', f.artworkId);
  if (f.movementType)        add('im.movement_type = $?', f.movementType);
  // L3: the filter days are business days (New York), as the screen shows them. created_at holds the session's clock time.
  if (f.dateFrom)            add("im.created_at >= (($?::date)::timestamp AT TIME ZONE 'America/New_York')::timestamp", f.dateFrom);
  if (f.dateTo)              add("im.created_at < (($?::date + 1)::timestamp AT TIME ZONE 'America/New_York')::timestamp", f.dateTo);

  const limit = f.limit || 500;
  const offset = f.offset || 0;
  params.push(limit, offset);
  const limitIdx = params.length - 1;
  const offsetIdx = params.length;

  // The CASE guards make the id casts safe: reference_id is free text, so it is only cast
  // when the reference type says it is a numeric id and the value looks numeric.
  const sql = `
    SELECT im.*,
           a.title AS artwork_title, a.sku AS artwork_sku,
           (im.physical_inventory_id IS NOT NULL) AS physical_inventory_linked,
           pi.status AS physical_inventory_status,
           asz.size_label AS size_label,
           s.id AS shipment_id, s.reference_number AS shipment_reference,
           o.id AS order_request_id, o.status AS order_request_status
    FROM inventory_movements im
    LEFT JOIN artworks a ON a.id = im.artwork_id
    LEFT JOIN physical_inventory pi ON pi.id = im.physical_inventory_id
    LEFT JOIN artwork_sizes asz ON asz.id = pi.artwork_size_id
    LEFT JOIN shipments s ON s.id = CASE
      WHEN im.reference_type = 'shipment' AND im.reference_id ~ '^[0-9]{1,9}$'
      THEN im.reference_id::int END
    LEFT JOIN order_requests o ON o.id = CASE
      WHEN im.reference_type = 'order_request' AND im.reference_id ~ '^[0-9]{1,9}$'
      THEN im.reference_id::int END
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY im.created_at DESC, im.id DESC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}`;

  const result = await pool.query(sql, params);
  return result.rows;
}

// ARCH-INV-10 CP2: availability warnings for publicly listed IN_STOCK artworks (read-only).
//
// Runs in a single READ ONLY / REPEATABLE READ transaction, so (a) the four queries see one
// consistent snapshot and (b) the database itself rejects any attempt to write. Classification
// rules live in inventoryAvailability.js. Nothing here changes inventory, movements, artwork
// status/visibility or orders.
async function getInventoryAvailabilityWarningsAdmin() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const publicSql =
      "SELECT id FROM artworks WHERE status = 'IN_STOCK' AND show_on_website = true";

    const artworks = (await client.query(
      `SELECT id, title, sku, status FROM artworks
       WHERE status = 'IN_STOCK' AND show_on_website = true`
    )).rows;
    const sizes = (await client.query(
      `SELECT id, artwork_id, size_label FROM artwork_sizes
       WHERE artwork_id IN (${publicSql})
       ORDER BY price ASC, id ASC`
    )).rows;
    const piCounts = (await client.query(
      `SELECT artwork_id, artwork_size_id, status, COUNT(*)::int AS n
       FROM physical_inventory
       WHERE artwork_id IN (${publicSql})
       GROUP BY artwork_id, artwork_size_id, status`
    )).rows;
    const movementCounts = (await client.query(
      `SELECT artwork_id, COUNT(*)::int AS n
       FROM inventory_movements
       WHERE artwork_id IN (${publicSql})
       GROUP BY artwork_id`
    )).rows;

    // Made-to-order artworks are never classified (D6: their public availability does not depend on
    // stock), but the screen states how many exist so their absence from the lists is explained.
    const mtoRow = (await client.query(
      `SELECT COUNT(*)::int AS n FROM artworks
       WHERE status = 'MADE_TO_ORDER' AND show_on_website = true`
    )).rows[0];

    await client.query('COMMIT');
    const result = classifyAvailability({ artworks, sizes, piCounts, movementCounts });
    result.summary.made_to_order_count = mtoRow ? mtoRow.n : 0;
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  getUsers,
  getUserByUsername,
  createUser,
  getCategories,
  getPublicCategories,
  getCategoryById,
  createCategory,
  updateCategory,
  deleteCategory,
  getArtworks,
  getArtworksAdmin,
  getArtworkById,
  createArtwork,
  updateArtwork,
  deleteArtwork,
  getAbout,
  getPublicAvailableUnitCounts,
  getSchemaCaps,
  _resetSchemaCaps,
  updateAbout,
  getContact,
  updateContact,
  getSettings,
  updateSettings,
  storeArtworkImage,
  getArtworkImage,
  storeAboutImage,
  getAboutImage,
  storeLogoImage,
  getLogoImage,
  getPricingSetting,
  getPricingSettings,
  updatePricingSetting,
  updatePricingSettings,
  getAppSetting,
  setAppSetting,
  updateArtworkPriceUsd,
  getArtworkBySku,
  createArtworkFromInventory,
  updateArtworkFromInventory,
  updateArtworkFromInventoryById,
  updateArtworkStatus,
  updateArtworkSku,
  getArtworkSizeForArtwork,
  createOrderRequest,
  getOrderRequestsAdmin,
  getOrderRequestById,
  getOrderSaleStates,
  updateOrderRequestStatus,
  getShipmentsAdmin,
  getShipmentByIdAdmin,
  getPhysicalInventoryAdmin,
  getPhysicalInventorySummaryForArtwork,
  getInventoryMovementsAdmin,
  getInventoryAvailabilityWarningsAdmin,
  ALLOWED_SHIPMENT_STATUSES_CREATE,
  ALLOWED_SHIPMENT_STATUSES_UPDATE,
  createShipmentAdmin,
  updateShipmentAdmin,
  addShipmentItemAdmin,
  validateShipmentItemTarget,
  validateArtworkSizesChange,
  reconcileArtworkSizes,
  recalculateUsdPrices,
  getUsdRecalculationPlan,
  getShipmentArtworkOptionsAdmin,
  removeShipmentItemAdmin,
  PI_TRANSITION_MAP,
  updatePhysicalInventoryStatusAdmin,
  reservePhysicalInventoryForOrderItem,
  releasePhysicalInventoryForOrderItem,
  getReservationCandidatesForItem,
  fulfillOrderRequest,
  recordMovement,
  artworkHasDefinedSizes: _artworkHasDefinedSizes,
};
