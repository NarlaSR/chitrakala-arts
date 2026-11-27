// Order-request status helpers for the admin UI. The server is the authority (HTTP 409
// ORDER_ALREADY_TERMINAL for any change to a FULFILLED or CANCELLED order); the UI simply must not
// offer controls that can never succeed.

export const TERMINAL_ORDER_STATUSES = ['FULFILLED', 'CANCELLED'];

export const isTerminalOrderStatus = (status) => TERMINAL_ORDER_STATUSES.includes(status);

// FULFILLED is reached only through the dedicated Fulfill action (it moves inventory), never the dropdown.
export const EDITABLE_ORDER_STATUS_OPTIONS = ['NEW', 'REVIEWING', 'QUOTE_SENT', 'CONFIRMED', 'CANCELLED'];

/** Dropdown options for a non-terminal order; empty for a terminal one. */
export const getEditableOrderStatusOptions = (currentStatus) =>
  isTerminalOrderStatus(currentStatus) ? [] : EDITABLE_ORDER_STATUS_OPTIONS;

/** Message for a terminal order's status area. */
export const terminalOrderMessage = (status) =>
  `This order is ${status === 'FULFILLED' ? 'Fulfilled' : 'Cancelled'}. A final status cannot be changed.`;
