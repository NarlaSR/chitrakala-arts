'use strict';
// INV-SIZE-01 — size resolution for public order request items (pure; no database access).
//
// Rule (enforced server-side, whatever the browser sends):
//   - an artwork WITH size variants needs a valid selected size that belongs to that artwork;
//   - an artwork WITHOUT size variants takes no size (NULL).
// This applies to every public artwork, including MADE_TO_ORDER — a sized made-to-order piece is
// priced per size, so "which size" is still required. Unsized MADE_TO_ORDER pieces and
// inquiry-first ("price on request") pieces keep working with a NULL size.
//
// `artwork` is the PUBLIC artwork as returned by db.getArtworkById(id, true): it carries its current
// size rows in `artwork.sizes` ([{ id, size_label, price, price_usd }]).

const isSupplied = (v) => v !== undefined && v !== null && v !== '';

// -> { ok: true, size: <artwork.sizes entry> | null } or { ok: false, status: 400, error, code }
function resolveOrderItemSize(artwork, rawSizeId, itemNumber) {
  const sizes = Array.isArray(artwork.sizes) ? artwork.sizes : [];
  const prefix = `Item ${itemNumber}`;

  if (!isSupplied(rawSizeId)) {
    if (sizes.length > 0) {
      return {
        ok: false,
        status: 400,
        code: 'SIZE_REQUIRED',
        error: `${prefix}: "${artwork.title}" is available in more than one size — please choose a size ` +
               `(${sizes.map(s => s.size_label).join(', ')}).`,
      };
    }
    return { ok: true, size: null };
  }

  const sizeId = Number(rawSizeId);
  if (!Number.isInteger(sizeId)) {
    return { ok: false, status: 400, code: 'INVALID_SIZE_ID', error: `${prefix}: artwork_size_id must be an integer` };
  }
  const size = sizes.find(s => s.id === sizeId);
  if (!size) {
    return {
      ok: false,
      status: 400,
      code: 'SIZE_NOT_FOR_ARTWORK',
      error: `${prefix}: artwork_size_id does not belong to artwork "${artwork.id}"`,
    };
  }
  return { ok: true, size };
}

module.exports = { resolveOrderItemSize };
