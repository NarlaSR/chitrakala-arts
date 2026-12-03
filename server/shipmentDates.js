'use strict';
// Shipment date handling (FIX-02). Pure: no I/O.
//
// The shipment date columns are DATE (no time, no timezone). The server hands them out as plain "YYYY-MM-DD"
// strings (see db.js) so a date can never shift by a day with the viewer's timezone.

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isRealDate(s) {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

// "2026-11-30", "2026-11-30T00:00:00.000Z" or a Date object -> "2026-11-30"; blank/unknown -> null.
function toDateOnly(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return isRealDate(s) ? s : null;
}

/**
 * Validates the date fields of a shipment PATCH.
 *  - a supplied date must be a real calendar date (YYYY-MM-DD); blank means "not supplied"
 *  - the delivered date may not be earlier than the shipped date (supplied or already recorded)
 * @returns {{ ok: true, fields: object } | { ok: false, error: string, code: string }}
 */
function validateShipmentDates(body, current = {}) {
  const fields = {};
  for (const key of ['expected_ship_date', 'shipped_date', 'delivered_date']) {
    const raw = body[key];
    if (raw === undefined || raw === null || raw === '') continue;
    if (typeof raw !== 'string' || !isRealDate(raw.slice(0, 10)) || (raw.length > 10 && !/^\d{4}-\d{2}-\d{2}T/.test(raw))) {
      return { ok: false, error: `${key} must be a valid date (YYYY-MM-DD)`, code: 'INVALID_DATE' };
    }
    fields[key] = raw.slice(0, 10);
  }
  const shipped = fields.shipped_date || toDateOnly(current.shipped_date);
  const delivered = fields.delivered_date || toDateOnly(current.delivered_date);
  if (shipped && delivered && delivered < shipped) {
    return { ok: false, error: 'The delivered date cannot be earlier than the shipped date', code: 'DATE_ORDER_INVALID' };
  }
  return { ok: true, fields };
}

/**
 * B1 (2026-12-02): validates the "departure date unknown" flag of a shipment PATCH.
 *  - optional; when present it must be a boolean
 *  - true is accepted only on the transition INTO Shipped, and never together with a shipped date (supplied now or
 *    already stored on the shipment)
 *    (the departure is either known and given, or unknown and left blank — never both, never the day of entry)
 * @returns {{ ok: true, unknown: boolean } | { ok: false, error: string, code: string }}
 */
function validateDepartureUnknown(body, nextStatus, currentStatus, currentShippedDate = null) {
  const raw = body.shipped_date_unknown;
  if (raw === undefined || raw === null || raw === false) return { ok: true, unknown: false };
  if (raw !== true) {
    return { ok: false, error: 'shipped_date_unknown must be true or false', code: 'INVALID_DEPARTURE_FLAG' };
  }
  if (nextStatus !== 'SHIPPED' || currentStatus === 'SHIPPED') {
    return {
      ok: false,
      error: 'An unknown departure date can only be stated when the shipment is being marked Shipped',
      code: 'DEPARTURE_UNKNOWN_NOT_APPLICABLE',
    };
  }
  const shipped = body.shipped_date;
  if ((shipped !== undefined && shipped !== null && shipped !== '') || toDateOnly(currentShippedDate)) {
    return {
      ok: false,
      error: 'Give either the shipped date or "departure date unknown", not both',
      code: 'DEPARTURE_DATE_CONFLICT',
    };
  }
  return { ok: true, unknown: true };
}

module.exports = { isRealDate, toDateOnly, validateShipmentDates, validateDepartureUnknown };
