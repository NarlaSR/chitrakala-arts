'use strict';
// POS-9 (owner decision 2026-12-22): money paid for a cancelled shipment never reaches the cost of a piece that can be
// sold, so the report shows it as a loss of its own, on the day of the cancellation. Money got back is taken off on the
// day it was received, and never before that loss. Nothing here is stored: it is read from the shipment's payments.
const { toMinor, toUsdMinor } = require('../invoicing/money');
const { cancelledOn, liveRecoveries, businessDay, CHANGED_AT } = require('../invoicing/cancellation');
const { out } = require('./amounts');

const hasShipmentMoney = async (q) => (await q.query(
  "SELECT to_regclass('public.shipment_expenses') IS NOT NULL AND to_regclass('public.shipment_invoicing_audit') IS NOT NULL AS present")).rows[0].present;

// The pieces of a cancelled shipment with money recorded on it are inside that figure, so they are not a loss again.
const countedShipment = (shipmentId) => `EXISTS (SELECT 1 FROM shipments cs JOIN shipment_expenses cx ON cx.shipment_id = cs.id AND cx.status = 'ACTIVE'
    WHERE cs.id = ${shipmentId} AND cs.status = 'CANCELLED')`;

async function cancelledCosts(q, from, to) {
  const result = { total: 0, paid: 0, recovered: 0, posted_after: 0, paid_without_rate: 0, recovered_without_rate: 0, unconfirmed: 0, shipments: [] };
  if (!(await hasShipmentMoney(q))) return result;
  const rows = (await q.query(
    `SELECT x.id, x.shipment_id, s.reference_number, s.notes, ${CHANGED_AT} AS changed_at, x.category, x.amount, x.currency, x.treatment, x.inr_per_usd, x.created_at,
            EXISTS (SELECT 1 FROM shipment_expenses p WHERE p.shipment_id = x.shipment_id AND p.status = 'ACTIVE' AND p.category = 'SUPPLIER_PURCHASE') AS supplier_paid
       FROM shipment_expenses x JOIN shipments s ON s.id = x.shipment_id
      WHERE x.status = 'ACTIVE' AND s.status = 'CANCELLED' ORDER BY x.shipment_id, x.id`)).rows;
  const recoveries = await liveRecoveries(q, rows.map((r) => r.id));
  const shipments = new Map();
  const add = (row, on, side, usd, recordedAt) => {
    let at = shipments.get(row.shipment_id);
    if (!at) {
      at = { shipment_id: row.shipment_id, reference: row.reference_number, cancelled_on: on, paid: 0, recovered: 0, without_rate: 0 };
      shipments.set(row.shipment_id, at);
    }
    // A rupee amount with no rate has no dollar figure: unknown, never zero.
    if (usd === null) {
      at.without_rate += 1;
      result[`${side}_without_rate`] += 1;
      return;
    }
    at[side] += usd;
    result[side] += usd;
    if (businessDay(new Date(recordedAt)) > to) result.posted_after += side === 'paid' ? usd : -usd;
  };
  const within = (day) => day >= from && day <= to;
  for (const row of rows) {
    const on = cancelledOn(row.notes, row.changed_at);
    // Inside the supplier's price, with the payment to the supplier recorded: it is in that figure already.
    const counted = !(row.treatment === 'INCLUDED_IN_SUPPLIER_PRICE' && row.supplier_paid);
    const paidUsd = toUsdMinor(toMinor(row.amount), row.currency, row.inr_per_usd);
    if (counted && within(on)) {
      add(row, on, 'paid', paidUsd, row.created_at);
      if (row.treatment === 'UNCONFIRMED' && row.supplier_paid && row.category !== 'SUPPLIER_PURCHASE') result.unconfirmed += 1;
    }
    // Money got back is taken off only a cost that is itself in the figure: not off one inside the supplier's payment, and
    // not off one with no dollar value, which would turn an unknown loss into a gain.
    for (const back of counted ? recoveries.filter((r) => r.expense_id === row.id) : []) {
      if (within(back.received_on > on ? back.received_on : on)) {
        add(row, on, 'recovered', paidUsd === null ? null : toUsdMinor(toMinor(back.amount), back.currency, back.inr_per_usd), back.recorded_at);
      }
    }
  }
  result.total = result.paid - result.recovered;
  result.shipments = [...shipments.values()].map((s) => ({ ...s, paid: out(s.paid), recovered: out(s.recovered), not_recovered: out(s.paid - s.recovered) }));
  return result;
}

module.exports = { cancelledCosts, countedShipment, hasShipmentMoney };
