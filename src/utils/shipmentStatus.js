// Shipment status helpers for the admin UI.
//
// The backend is the source of truth: GET/PATCH /api/admin/shipments/:id return `allowed_next_statuses`
// (see server/shipmentTransitions.js). FALLBACK_TRANSITIONS only exists so an admin page deployed
// before the matching backend still behaves; a unit test keeps it identical to the server map.

export const FALLBACK_TRANSITIONS = {
  DRAFT: ['READY_TO_SHIP', 'SHIPPED', 'CANCELLED'],
  READY_TO_SHIP: ['SHIPPED', 'CANCELLED'],
  SHIPPED: ['IN_TRANSIT'],
  IN_TRANSIT: ['CUSTOMS'],
  CUSTOMS: ['DELIVERED'],
  DELIVERED: ['CLOSED'],
  CLOSED: [],
  CANCELLED: [],
};

export const TERMINAL_SHIPMENT_STATUSES = ['CLOSED', 'CANCELLED'];

export const isTerminalShipment = (shipment) =>
  !!shipment && TERMINAL_SHIPMENT_STATUSES.includes(shipment.status);

/** Statuses the shipment may move to next (never includes the current status). */
export const getNextShipmentStatuses = (shipment) => {
  if (!shipment) return [];
  if (Array.isArray(shipment.allowed_next_statuses)) return shipment.allowed_next_statuses;
  return FALLBACK_TRANSITIONS[shipment.status] || [];
};

/** Options for the status dropdown: the current status first, then only the legal next ones. */
export const getShipmentStatusOptions = (shipment) =>
  shipment ? [shipment.status, ...getNextShipmentStatuses(shipment)] : [];

// ── Dates (FIX-02) ──────────────────────────────────────────────────────────────────────────────
// The shipment dates are calendar dates without a time or timezone. They must be shown as written ("2026-11-30" is
// 30 November for everyone), never converted through a timezone.

const SHIPPED_STATUSES = ['SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED', 'CLOSED'];
const DELIVERED_STATUSES = ['DELIVERED', 'CLOSED'];

/** "2026-11-30" (or an ISO timestamp) -> locale date text for that calendar day; blank/invalid -> null. */
export const formatCalendarDate = (value) => {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString();
};

/**
 * Text for a shipment date cell. A blank date is "—" while the event has not happened yet, and "Not recorded" once the
 * shipment has passed it (older records, or one that was moved without a date): never an invented date.
 * @param {'shipped'|'delivered'|'expected'} kind
 */
export const describeShipmentDate = (shipment, kind) => {
  const value = shipment && shipment[`${kind === 'expected' ? 'expected_ship' : kind}_date`];
  const formatted = formatCalendarDate(value);
  if (formatted) return formatted;
  const status = shipment && shipment.status;
  if (kind === 'shipped' && SHIPPED_STATUSES.includes(status)) return 'Not recorded';
  if (kind === 'delivered' && DELIVERED_STATUSES.includes(status)) return 'Not recorded';
  return '—';
};

/**
 * B1 (2026-12-02): the request body for a status change on the shipment detail screen.
 * On the move into Shipped the departure is either a supplied date, the default (the server records today), or —
 * when "Departure date unknown" is ticked — explicitly unknown: the shipped date then stays blank ("Not recorded").
 */
export const buildShipmentStatusFields = (form, currentStatus) => {
  const fields = { status: form.status };
  if (form.status === 'CANCELLED') fields.cancellation_reason = (form.cancellation_reason || '').trim();
  if ((form.carrier || '').trim()) fields.carrier = form.carrier.trim();
  const enteringShipped = form.status === 'SHIPPED' && currentStatus !== 'SHIPPED';
  if (enteringShipped && form.shipped_date_unknown) fields.shipped_date_unknown = true;
  else if (form.status === 'SHIPPED' && form.shipped_date) fields.shipped_date = form.shipped_date;
  if (form.status === 'DELIVERED' && form.delivered_date) fields.delivered_date = form.delivered_date;
  return fields;
};

/**
 * B1: a unit's historical arrival date is its shipment's delivered date (a calendar date, shown as written).
 * It is not the same as the unit's received_date, which is the moment the receipt was recorded in the system.
 */
export const describeUnitArrival = (unit) => formatCalendarDate(unit && unit.shipment_delivered_date) || '—';

/** The moment an inventory event was recorded (a real timestamp), as a local date; blank -> "—". */
export const formatRecordedDate = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString();
};

// ── Wording for statuses that accept no further shipment changes (FIX-01) ────────────────────────
// "Read-only" applies to the shipment record and its manifest. It does NOT stop work on the physical units: they can
// still be inspected, marked damaged, recovered and archived under the inventory rules, so the message must say so.

export const getShipmentLockedMessage = (status) => {
  if (status === 'CLOSED') {
    return 'Shipment details and manifest can no longer be modified. Physical inventory can still be inspected and managed.';
  }
  if (status === 'CANCELLED') {
    return 'Shipment details and manifest can no longer be modified. Units that were still pending when it was cancelled were archived; their history stays in Physical Inventory.';
  }
  return null;
};

/** Shown on a Ready to Ship manifest: items may still be added but never removed (established lifecycle rule). */
export const READY_TO_SHIP_MANIFEST_NOTE =
  'This shipment is Ready to Ship. Items can still be added, but items cannot be removed and the shipment cannot go back to Draft.';
