// Approved D6: which AVAILABLE units can actually be offered on the public website / reserved for an order line.
//   * an artwork that defines sizes: only a unit recorded for a size (the exact size is matched at request time)
//   * an artwork without sizes: only a unit recorded without a size
//   * a made-to-order artwork shows "Made to Order" whatever stock exists: its units do not decide availability
//   * an artwork that is not shown on the website offers nothing
// Anything else with status AVAILABLE is real stock that no customer can be offered until the record is corrected.
// This is display information only; the server re-checks eligibility when a unit is reserved.

const REASONS = ['NO_SIZE_ON_SIZED_ARTWORK', 'SIZE_ON_UNSIZED_ARTWORK', 'MADE_TO_ORDER_ARTWORK', 'ARTWORK_NOT_PUBLIC'];

/**
 * @param {{ status: string, artwork_size_id?: number|null, artwork_has_sizes?: boolean,
 *           artwork_status?: string, artwork_show_on_website?: boolean }} unit
 * @returns {{ offerable: boolean, reason: null|string }}
 */
export const getUnitOfferability = (unit) => {
  if (!unit || unit.status !== 'AVAILABLE') return { offerable: false, reason: null };
  if (unit.artwork_show_on_website === false) return { offerable: false, reason: 'ARTWORK_NOT_PUBLIC' };
  if (unit.artwork_status === 'MADE_TO_ORDER') return { offerable: false, reason: 'MADE_TO_ORDER_ARTWORK' };
  const hasSizeOnUnit = unit.artwork_size_id !== null && unit.artwork_size_id !== undefined;
  if (unit.artwork_has_sizes && !hasSizeOnUnit) return { offerable: false, reason: 'NO_SIZE_ON_SIZED_ARTWORK' };
  if (!unit.artwork_has_sizes && hasSizeOnUnit) return { offerable: false, reason: 'SIZE_ON_UNSIZED_ARTWORK' };
  return { offerable: true, reason: null };
};

export const OFFERABILITY_LABELS = {
  NO_SIZE_ON_SIZED_ARTWORK: 'Not offerable — no size recorded',
  SIZE_ON_UNSIZED_ARTWORK: 'Not offerable — artwork has no sizes',
  MADE_TO_ORDER_ARTWORK: 'Made-to-order artwork — stock not used',
  ARTWORK_NOT_PUBLIC: 'Artwork not shown on the website',
};

export const OFFERABILITY_HELP = {
  NO_SIZE_ON_SIZED_ARTWORK:
    'This artwork is sold in sizes, but this unit has no size. It is not counted as available for any size and cannot be reserved for a sized order line.',
  SIZE_ON_UNSIZED_ARTWORK:
    'This unit carries a size, but the artwork currently has no sizes. It is not counted as available for the artwork.',
  MADE_TO_ORDER_ARTWORK:
    'This artwork is configured as made to order, so the website shows Made to Order whether or not a unit exists. This unit does not decide public availability.',
  ARTWORK_NOT_PUBLIC:
    'This artwork is not shown on the website, so nothing is offered for it.',
};

/** Summary of AVAILABLE units: how many can be offered and how many cannot, with the reasons. */
export const summariseAvailable = (units) => {
  const out = { available: 0, offerable: 0, notOfferable: 0, noSize: 0, sizeOnUnsized: 0, madeToOrder: 0, notPublic: 0 };
  for (const u of units || []) {
    if (u.status !== 'AVAILABLE') continue;
    out.available += 1;
    const { offerable, reason } = getUnitOfferability(u);
    if (offerable) { out.offerable += 1; continue; }
    out.notOfferable += 1;
    if (reason === 'NO_SIZE_ON_SIZED_ARTWORK') out.noSize += 1;
    if (reason === 'SIZE_ON_UNSIZED_ARTWORK') out.sizeOnUnsized += 1;
    if (reason === 'MADE_TO_ORDER_ARTWORK') out.madeToOrder += 1;
    if (reason === 'ARTWORK_NOT_PUBLIC') out.notPublic += 1;
  }
  return out;
};

export const OFFERABILITY_REASONS = REASONS;
