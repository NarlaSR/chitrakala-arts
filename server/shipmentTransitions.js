'use strict';
// Shipment status lifecycle — single source of truth shared by the PATCH route (enforcement) and by
// the GET/PATCH responses (`allowed_next_statuses`, which the admin UI uses to build its status list).
// Pure: no I/O. Forward-only; terminal states (CLOSED, CANCELLED) have no outgoing transitions.
// Reverse/correction transitions are intentionally NOT supported here (a separate, audited admin
// correction workflow is a future enhancement; see ARCH-INV-10 Gate 3A plan, W5.11).

const SHIPMENT_TRANSITION_MAP = {
  DRAFT:          new Set(['READY_TO_SHIP', 'SHIPPED', 'CANCELLED']),
  READY_TO_SHIP:  new Set(['SHIPPED', 'CANCELLED']),
  SHIPPED:        new Set(['IN_TRANSIT']),
  IN_TRANSIT:     new Set(['CUSTOMS']),
  CUSTOMS:        new Set(['DELIVERED']),
  DELIVERED:      new Set(['CLOSED']),
  CLOSED:         new Set([]),
  CANCELLED:      new Set([]),
};

const TERMINAL_SHIPMENT_STATUSES = new Set(
  Object.entries(SHIPMENT_TRANSITION_MAP).filter(([, next]) => next.size === 0).map(([s]) => s)
);

// Statuses a shipment currently in `status` may move to (not including staying in the same status).
function allowedNextShipmentStatuses(status) {
  const next = SHIPMENT_TRANSITION_MAP[status];
  return next ? [...next] : [];
}

module.exports = { SHIPMENT_TRANSITION_MAP, TERMINAL_SHIPMENT_STATUSES, allowedNextShipmentStatuses };
