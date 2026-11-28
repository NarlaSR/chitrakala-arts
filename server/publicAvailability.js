'use strict';
// Approved decision D6 (2026-11-28): inventory-aware PUBLIC availability. Pure (no database access).
//
// What the public site may say about an artwork or one of its sizes:
//   IN_STOCK        at least one eligible unit — status AVAILABLE, for the EXACT size (or, for an artwork
//                   without sizes, a unit with no size) — exists
//   MADE_TO_ORDER   the artwork is configured as made to order (inventory is irrelevant)
//   UNAVAILABLE     otherwise ("Currently Unavailable")
//
// Not eligible (never counted): RESERVED, SOLD, DAMAGED, ARCHIVED, IN_TRANSIT, PENDING_SHIPMENT, RECEIVED,
// INSPECTION_REQUIRED, INSPECTED — the caller passes AVAILABLE units only. A unit with a NULL size is never
// eligible for a sized artwork, and a unit that carries a size is never eligible for an artwork without sizes.
//
// Only the classification is exposed publicly: never counts, unit ids, shipments or any stock record.
// This is DISPLAY information. It never changes an artwork's status or any inventory record, and the
// authoritative check still happens on the backend when a unit is actually reserved.

const PUBLIC_AVAILABILITY = Object.freeze({
  IN_STOCK: 'IN_STOCK',
  MADE_TO_ORDER: 'MADE_TO_ORDER',
  UNAVAILABLE: 'UNAVAILABLE',
});

/**
 * @param {{ status: string, sizes?: Array<{ id: number }> }} artwork
 * @param {Array<{ artwork_size_id: number|null, n: number }>} availableUnits AVAILABLE units of THIS artwork,
 *        grouped by size (n > 0 means at least one eligible unit)
 * @returns {{ availability: string, sizes: Array<{ id: number, availability: string }> }}
 */
function classifyPublicAvailability(artwork, availableUnits = []) {
  const sizes = Array.isArray(artwork.sizes) ? artwork.sizes : [];

  if (artwork.status === 'MADE_TO_ORDER') {
    return {
      availability: PUBLIC_AVAILABILITY.MADE_TO_ORDER,
      sizes: sizes.map((s) => ({ id: s.id, availability: PUBLIC_AVAILABILITY.MADE_TO_ORDER })),
    };
  }

  const has = (predicate) => availableUnits.some((u) => Number(u.n) > 0 && predicate(u));

  if (sizes.length > 0) {
    const sizeStates = sizes.map((s) => ({
      id: s.id,
      availability: has((u) => u.artwork_size_id !== null && u.artwork_size_id !== undefined && Number(u.artwork_size_id) === Number(s.id))
        ? PUBLIC_AVAILABILITY.IN_STOCK
        : PUBLIC_AVAILABILITY.UNAVAILABLE,
    }));
    const any = sizeStates.some((s) => s.availability === PUBLIC_AVAILABILITY.IN_STOCK);
    return { availability: any ? PUBLIC_AVAILABILITY.IN_STOCK : PUBLIC_AVAILABILITY.UNAVAILABLE, sizes: sizeStates };
  }

  const unsizedInStock = has((u) => u.artwork_size_id === null || u.artwork_size_id === undefined);
  return {
    availability: unsizedInStock ? PUBLIC_AVAILABILITY.IN_STOCK : PUBLIC_AVAILABILITY.UNAVAILABLE,
    sizes: [],
  };
}

module.exports = { PUBLIC_AVAILABILITY, classifyPublicAvailability };
