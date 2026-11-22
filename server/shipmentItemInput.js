'use strict';
// ARCH-INV-10 CP1 — request-body parsing for POST /api/admin/shipments/:id/items.
//
// Pure shape/format validation only (no database access). Whether a size is required,
// allowed, or belongs to the artwork is decided from authoritative DB records in
// dbQueries.validateShipmentItemTarget / addShipmentItemAdmin — never from the client.
//
// Kept separate from server.js so the rules can be unit-tested without starting the server.

const MAX_SHIPMENT_ITEM_QUANTITY = 100;

// Returns { ok: true, artworkId, sizeId, qty } or { ok: false, status, error, code? }.
function parseShipmentItemInput(body) {
  const { artwork_id, artwork_size_id, quantity } = body || {};

  if (!artwork_id || !String(artwork_id).trim()) {
    return { ok: false, status: 400, error: 'artwork_id is required' };
  }
  const artworkId = String(artwork_id).trim();

  // Missing/blank quantity defaults to 1; anything supplied must be an integer 1–100.
  // An explicit 0 is rejected rather than silently coerced to 1.
  let qty = 1;
  if (quantity !== undefined && quantity !== null && quantity !== '') {
    qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_SHIPMENT_ITEM_QUANTITY) {
      return {
        ok: false,
        status: 400,
        error: `quantity must be an integer between 1 and ${MAX_SHIPMENT_ITEM_QUANTITY}`,
      };
    }
  }

  // Missing/blank size means "no size". Anything supplied must be a positive integer id.
  let sizeId = null;
  if (artwork_size_id !== undefined && artwork_size_id !== null && artwork_size_id !== '') {
    sizeId = Number(artwork_size_id);
    if (!Number.isInteger(sizeId) || sizeId < 1) {
      return {
        ok: false,
        status: 400,
        error: 'artwork_size_id must be a positive integer, or omitted for artworks without sizes',
        code: 'INVALID_SIZE_ID',
      };
    }
  }

  return { ok: true, artworkId, sizeId, qty };
}

module.exports = { parseShipmentItemInput, MAX_SHIPMENT_ITEM_QUANTITY };
