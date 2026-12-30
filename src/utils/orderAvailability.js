// What the admin order screen says about a request line's availability.
//
// An order line stores TWO different things, and they must not be confused:
//   * snapshot_availability  the CATALOG status of the artwork when the request was made (IN_STOCK / MADE_TO_ORDER).
//                            It is artwork-level, says nothing about the chosen SIZE, and is not physical stock.
//   * inquiry_type           what the server found in the eligible physical inventory for that exact size at that
//                            moment: ORDER (stock or made to order) or AVAILABILITY (nothing eligible). NULL on
//                            requests made before this was recorded.
// The green "In stock" badge must therefore come from inquiry_type, never from the catalog status.

/**
 * The request-time availability of a line.
 * @returns {{ key: string, label: string, tone: 'ok'|'mto'|'none'|'unknown' }}
 */
export const getRequestTimeAvailability = (item) => {
  if (item && item.inquiry_type === 'AVAILABILITY') {
    return { key: 'NOT_IN_STOCK', label: 'Not in stock when requested', tone: 'none' };
  }
  if (item && item.inquiry_type === 'ORDER') {
    return item.snapshot_availability === 'MADE_TO_ORDER'
      ? { key: 'MADE_TO_ORDER', label: 'Made to order', tone: 'mto' }
      : { key: 'IN_STOCK', label: 'In stock when requested', tone: 'ok' };
  }
  // Historical line: only the catalog status was recorded, which is not evidence about the size's stock.
  return { key: 'NOT_RECORDED', label: 'Not recorded (older request)', tone: 'unknown' };
};

/** How the artwork was listed when the request was made. It is not stock, so it is not worded as stock. */
export const getCatalogStatusLabel = (item) => {
  const s = item && item.snapshot_availability;
  if (!s) return null;
  return `Listing type: ${s === 'MADE_TO_ORDER' ? 'made to order' : s === 'IN_STOCK' ? 'sold from stock' : s.replace(/_/g, ' ').toLowerCase()}`;
};
