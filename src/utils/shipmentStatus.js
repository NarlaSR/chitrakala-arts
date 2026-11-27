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
