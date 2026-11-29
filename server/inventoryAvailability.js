'use strict';
// ARCH-INV-10 CP2 — availability warning classification (pure, no database access).
//
// Scope: publicly listed artworks only (status IN_STOCK and show_on_website = true) — the
// caller supplies only those. MADE_TO_ORDER, NEEDS_REVIEW and non-public artworks are never
// passed in, so they can never be flagged.
//
// A "unit" is the thing availability is measured on:
//   - a size variant, for an artwork that defines sizes (counted per size — stock of one
//     size never counts as availability of another), or
//   - the whole artwork, for an artwork without size variants.
//
// Per unit:
//   AVAILABLE units > 0                       -> OK
//   zero AVAILABLE, tracking history exists   -> DEPLETED   (action required)
//   zero AVAILABLE, no tracking history       -> UNTRACKED  (informational)
//
// Tracking history is taken from database evidence:
//   - sized artwork, per size : any physical_inventory row for that size (any status)
//   - unsized artwork         : any physical_inventory row for the artwork, OR any
//                               inventory_movements row for the artwork (so an artwork whose PI rows
//                               were later removed is still recognised as previously tracked)
// An artwork's tier is the worst of its units (DEPLETED > UNTRACKED > OK).

const INBOUND_STATUSES = ['PENDING_SHIPMENT', 'IN_TRANSIT', 'RECEIVED', 'INSPECTION_REQUIRED', 'INSPECTED'];
const ALL_PI_STATUSES = [...INBOUND_STATUSES, 'AVAILABLE', 'RESERVED', 'SOLD', 'DAMAGED', 'ARCHIVED'];

const emptyCounts = () => Object.fromEntries(ALL_PI_STATUSES.map(s => [s, 0]));
const total = (counts) => ALL_PI_STATUSES.reduce((sum, s) => sum + (counts[s] || 0), 0);

// Why a unit has no AVAILABLE stock, from its status breakdown. Informational only.
function likelyCause(counts, hasHistory) {
  if (!hasHistory) return 'NO_TRACKING';
  if (total(counts) === 0) return 'HISTORY_ONLY';
  if (counts.AVAILABLE > 0) return 'SIZED_UNITS_ONLY'; // AVAILABLE units exist but none is eligible (D6)
  if (INBOUND_STATUSES.some(s => counts[s] > 0)) return 'INBOUND_ONLY';
  if (counts.RESERVED > 0) return 'ALL_RESERVED';
  if (counts.SOLD > 0) return 'SOLD_OUT';
  if (counts.DAMAGED > 0) return 'DAMAGED';
  if (counts.ARCHIVED > 0) return 'ARCHIVED';
  return 'HISTORY_ONLY';
}

function tierFor(available, hasHistory) {
  if (available > 0) return 'OK';
  return hasHistory ? 'DEPLETED' : 'UNTRACKED';
}

const TIER_RANK = { OK: 0, UNTRACKED: 1, DEPLETED: 2 };

/**
 * @param {Object}   input
 * @param {Array}    input.artworks       [{ id, title, sku, status }] — public IN_STOCK artworks only
 * @param {Array}    input.sizes          [{ id, artwork_id, size_label }] in display order
 * @param {Array}    input.piCounts       [{ artwork_id, artwork_size_id|null, status, n }]
 * @param {Array}    input.movementCounts [{ artwork_id, n }]
 * @returns {{ depleted: Array, untracked: Array, summary: { depleted_count, untracked_count } }}
 */
function classifyAvailability({ artworks, sizes, piCounts, movementCounts }) {
  const sizesByArtwork = new Map();
  for (const s of sizes) {
    if (!sizesByArtwork.has(s.artwork_id)) sizesByArtwork.set(s.artwork_id, []);
    sizesByArtwork.get(s.artwork_id).push(s);
  }

  // artwork_id -> { all: counts, bySize: Map(sizeId -> counts), unspecified: counts }
  const piByArtwork = new Map();
  for (const row of piCounts) {
    if (!piByArtwork.has(row.artwork_id)) {
      piByArtwork.set(row.artwork_id, { all: emptyCounts(), bySize: new Map(), unspecified: emptyCounts() });
    }
    const entry = piByArtwork.get(row.artwork_id);
    if (!(row.status in entry.all)) continue; // unknown status: ignore rather than miscount
    entry.all[row.status] += row.n;
    if (row.artwork_size_id === null || row.artwork_size_id === undefined) {
      entry.unspecified[row.status] += row.n;
    } else {
      if (!entry.bySize.has(row.artwork_size_id)) entry.bySize.set(row.artwork_size_id, emptyCounts());
      entry.bySize.get(row.artwork_size_id)[row.status] += row.n;
    }
  }

  const movementsByArtwork = new Map(movementCounts.map(r => [r.artwork_id, r.n]));

  const depleted = [];
  const untracked = [];

  for (const artwork of artworks) {
    const pi = piByArtwork.get(artwork.id) || { all: emptyCounts(), bySize: new Map(), unspecified: emptyCounts() };
    const movementRows = movementsByArtwork.get(artwork.id) || 0;
    const piRows = total(pi.all);
    const artworkSizes = sizesByArtwork.get(artwork.id) || [];

    let unitList;
    if (artworkSizes.length > 0) {
      unitList = artworkSizes.map(size => {
        const counts = pi.bySize.get(size.id) || emptyCounts();
        const hasHistory = total(counts) > 0;
        const tier = tierFor(counts.AVAILABLE, hasHistory);
        return {
          size_id: size.id,
          size_label: size.size_label,
          tier,
          available: counts.AVAILABLE,
          status_counts: counts,
          likely_cause: tier === 'OK' ? null : likelyCause(counts, hasHistory),
        };
      });
    } else {
      // D6: a unit that carries a size is never eligible for an artwork without sizes.
      const hasHistory = piRows > 0 || movementRows > 0;
      const eligible = pi.unspecified.AVAILABLE;
      const tier = tierFor(eligible, hasHistory);
      unitList = [{
        size_id: null,
        size_label: null,
        tier,
        available: eligible,
        status_counts: pi.all,
        likely_cause: tier === 'OK' ? null : likelyCause(pi.all, hasHistory),
      }];
    }

    let worst = unitList.reduce((w, u) => (TIER_RANK[u.tier] > TIER_RANK[w] ? u.tier : w), 'OK');
    if (worst === 'OK') continue;

    const hasSizes = artworkSizes.length > 0;
    const unspecifiedTotal = total(pi.unspecified);
    const eligibleTotal = unitList.reduce((n, u) => n + u.available, 0);

    // What the public site shows (D6) for this artwork, from the same eligibility rule:
    //   SOME_SIZES  at least one size (or the artwork) is In Stock; the others show Currently Unavailable
    //   NONE        nothing is In Stock; the artwork shows Currently Unavailable
    const publicState = eligibleTotal > 0 ? 'SOME_SIZES' : 'NONE';

    // Why the artwork needs attention.
    //   UNSIZED_STOCK_ONLY  the artwork defines sizes and the only units recorded have no size: nothing can be
    //                       offered for any size although the artwork DOES have inventory records, so it is
    //                       not "never tracked" and is promoted to action required.
    let issue;
    if (hasSizes && eligibleTotal === 0 && unspecifiedTotal > 0 && worst === 'UNTRACKED') {
      issue = 'UNSIZED_STOCK_ONLY';
      worst = 'DEPLETED';
    } else if (worst === 'UNTRACKED') {
      issue = 'NOT_TRACKED';
    } else if (eligibleTotal > 0) {
      issue = 'SOME_SIZES_UNAVAILABLE';
    } else {
      issue = 'NO_AVAILABLE_UNITS';
    }
    const item = {
      artwork_id: artwork.id,
      title: artwork.title,
      sku: artwork.sku || null,
      status: artwork.status,
      tier: worst,
      has_sizes: hasSizes,
      // Every unit with status AVAILABLE, including units no size can use (see eligible_available_total).
      available_total: pi.all.AVAILABLE,
      // AVAILABLE units that can actually be offered under D6 (exact size; size-less only for an unsized artwork).
      eligible_available_total: eligibleTotal,
      public_state: publicState,
      issue,
      sizes_summary: hasSizes
        ? {
            total: unitList.length,
            available: unitList.filter(u => u.tier === 'OK').length,
            unavailable: unitList.filter(u => u.tier === 'DEPLETED').length,
            untracked: unitList.filter(u => u.tier === 'UNTRACKED').length,
          }
        : null,
      // Artwork-level cause: for an unsized artwork this is the unit's cause; for a sized
      // artwork the per-size causes carry the detail.
      likely_cause: hasSizes ? null : unitList[0].likely_cause,
      // Per-size breakdown (sized artworks) — empty for unsized artworks.
      sizes: hasSizes ? unitList : [],
      status_counts: pi.all,
      evidence: { physical_inventory_rows: piRows, movement_rows: movementRows },
      // Units recorded without a size on an artwork that now defines sizes. They cannot be
      // reserved against a sized order line (reservation requires an exact size match).
      unspecified_size_units: hasSizes && unspecifiedTotal > 0
        ? { total: unspecifiedTotal, available: pi.unspecified.AVAILABLE }
        : null,
    };

    (worst === 'DEPLETED' ? depleted : untracked).push(item);
  }

  const byTitle = (a, b) =>
    String(a.title || '').toLowerCase().localeCompare(String(b.title || '').toLowerCase()) ||
    String(a.artwork_id).localeCompare(String(b.artwork_id));
  depleted.sort(byTitle);
  untracked.sort(byTitle);

  return {
    depleted,
    untracked,
    summary: {
      depleted_count: depleted.length,
      untracked_count: untracked.length,
      // within the action-required list: how many still have something In Stock publicly
      partly_available_count: depleted.filter(i => i.public_state === 'SOME_SIZES').length,
      none_available_count: depleted.filter(i => i.public_state === 'NONE').length,
    },
  };
}

module.exports = { classifyAvailability, likelyCause, INBOUND_STATUSES, ALL_PI_STATUSES };
