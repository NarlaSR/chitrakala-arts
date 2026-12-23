'use strict';
// POS-9 (owner decision 2026-12-22): a cancelled shipment takes no new expense, except one the owner records as incurred
// before the cancellation. What was paid for it and not got back is a loss. Both facts are kept in the append-only
// shipment audit, so nothing new is needed in the database. The rules on what that audit holds are the application's:
// the database itself only keeps the rows from being changed or removed.
const { BUSINESS_TIME_ZONE } = require('../sales/repository');

const NY_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const businessDay = (when = new Date()) => NY_DAY.format(when);

// The cancellation wrote its moment on the shipment's notes. A shipment cancelled before it did that has only its last
// change, which is the cancellation, because a cancelled shipment is read only.
// Only the first time on a line is the system's own: what follows the colon is the owner's reason.
const STAMP = /^Cancelled by .*? at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z):/gm;
const CHANGED_AT = "s.updated_at AT TIME ZONE current_setting('TimeZone')";
function cancelledOn(notes, changedAt) {
  const stamp = [...String(notes || '').matchAll(STAMP)].pop();
  return businessDay(new Date(stamp ? stamp[1] : changedAt));
}

async function cancellationOf(q, shipmentId) {
  const { rows } = await q.query(`SELECT s.status, s.notes, ${CHANGED_AT} AS changed_at FROM shipments s WHERE s.id = $1`, [shipmentId]);
  return rows.length && rows[0].status === 'CANCELLED' ? { on: cancelledOn(rows[0].notes, rows[0].changed_at) } : null;
}

// Money got back, as recorded and not cancelled again. `in_expense_currency` is in the currency of the cost.
async function liveRecoveries(q, expenseIds) {
  if (!expenseIds.length) return [];
  const { rows } = await q.query(
    `SELECT a.id, a.expense_id, a.actor, a.created_at, a.details FROM shipment_invoicing_audit a
      WHERE a.action = 'RECOVERY_RECORDED' AND a.expense_id = ANY($1::int[])
        AND NOT EXISTS (SELECT 1 FROM shipment_invoicing_audit r WHERE r.action = 'RECOVERY_REVERSED' AND (r.details->>'recovery_id')::int = a.id)
      ORDER BY a.id`, [expenseIds]);
  return rows.map((r) => ({
    id: r.id, expense_id: r.expense_id, recorded_by: r.actor, recorded_at: r.created_at,
    amount: r.details.amount, currency: r.details.currency, inr_per_usd: r.details.inr_per_usd, in_expense_currency: r.details.in_expense_currency,
    received_on: r.details.received_on, reference: r.details.reference, note: r.details.note,
  }));
}

// Which costs were added, or raised, after the cancellation, with what the owner said about them (the latest word).
async function lateCosts(q, shipmentId) {
  const { rows } = await q.query(
    `SELECT expense_id, actor, created_at, action, details FROM shipment_invoicing_audit
      WHERE shipment_id = $1 AND (action = 'EXPENSE_ADDED_AFTER_CANCELLATION' OR (action = 'EXPENSE_CHANGED' AND details->'after_cancellation' IS NOT NULL
             AND details->>'after_cancellation' IS NOT NULL))
      ORDER BY id`, [shipmentId]);
  return new Map(rows.map((r) => {
    const said = r.action === 'EXPENSE_CHANGED' ? r.details.after_cancellation : r.details;
    return [r.expense_id, { incurred_on: said.incurred_on, reason: said.reason, reference: said.reference, by: r.actor, at: r.created_at }];
  }));
}

module.exports = { businessDay, cancelledOn, cancellationOf, liveRecoveries, lateCosts, CHANGED_AT };
