'use strict';
// POS-9 (owner decision 2026-12-22): money paid for a cancelled shipment never reaches the cost of a piece that can be
// sold, so the report shows it as a loss of its own, on the day of the cancellation. Money got back is taken off on the
// day it was received, and never before that loss. Nothing here is stored: it is read from the shipment's payments.
const { toMinor, toUsdMinor, toRate } = require('../invoicing/money');
const { cancelledOn, liveRecoveries, businessDay, CHANGED_AT } = require('../invoicing/cancellation');
const { out } = require('./amounts');

const hasShipmentMoney = async (q) => (await q.query(
  "SELECT to_regclass('public.shipment_expenses') IS NOT NULL AND to_regclass('public.shipment_invoicing_audit') IS NOT NULL AS present")).rows[0].present;

// The pieces of a cancelled shipment with money recorded on it are inside that figure, so they are not a loss again.
const countedShipment = (shipmentId) => `EXISTS (SELECT 1 FROM shipments cs JOIN shipment_expenses cx ON cx.shipment_id = cs.id AND cx.status = 'ACTIVE'
    WHERE cs.id = ${shipmentId} AND cs.status = 'CANCELLED')`;

// What an amount got back takes off the loss. Never more than the dollars those same units of the cost were paid with:
// a dollar gain from a changed exchange rate is kept apart, because how to account for it is not yet decided. Measured
// cumulatively, so that several part recoveries add up to exactly the cost they are parts of.
function takenOff(row, backs) {
  const found = new Map();
  let units = 0;
  let atCost = 0;
  for (const back of backs) {
    units += toMinor(back.in_expense_currency);
    const next = toUsdMinor(units, row.currency, row.inr_per_usd);
    const cost = next === null ? null : next - atCost;
    if (next !== null) atCost = next;
    const sameMoney = back.currency === row.currency && (row.currency === 'USD' || (back.inr_per_usd && toRate(back.inr_per_usd) === toRate(row.inr_per_usd || 0)));
    const value = sameMoney ? cost : toUsdMinor(toMinor(back.amount), back.currency, back.inr_per_usd);
    // A rupee amount, or its cost, with no rate has no dollar figure: unknown, never zero.
    found.set(back.id, value === null || cost === null ? { usd: null, gain: 0 } : { usd: Math.min(value, cost), gain: Math.max(0, value - cost) });
  }
  return found;
}

// Entries made after the period that change what it shows for cancelled shipments: costs added, corrected or voided, and
// money got back recorded or cancelled. The figures are read as they are now, so the report says when they were touched.
const MONEY_CHANGES = ['EXPENSE_ADDED_AFTER_CANCELLATION', 'EXPENSE_CHANGED', 'EXPENSE_VOIDED', 'RECOVERY_RECORDED', 'RECOVERY_REVERSED'];
const changedMoney = ({ before, after }) => !before || !after || before.category !== after.category || before.treatment !== after.treatment
  || before.currency !== after.currency || toMinor(before.amount) !== toMinor(after.amount) || Number(before.inr_per_usd) !== Number(after.inr_per_usd);

async function lateChanges(q, from, to) {
  const { rows } = await q.query(
    `SELECT a.id, a.action, a.shipment_id, a.created_at, a.details, s.reference_number, s.notes, ${CHANGED_AT} AS changed_at
       FROM shipment_invoicing_audit a JOIN shipments s ON s.id = a.shipment_id
      WHERE s.status = 'CANCELLED' AND a.action = ANY($1) ORDER BY a.shipment_id, a.id`, [MONEY_CHANGES]);
  const recorded = new Map(rows.filter((r) => r.action === 'RECOVERY_RECORDED').map((r) => [r.id, r.details]));
  const found = new Map();
  for (const row of rows) {
    const day = businessDay(new Date(row.created_at));
    if (day <= to || (row.action === 'EXPENSE_CHANGED' && !changedMoney(row.details))) continue;
    const on = cancelledOn(row.notes, row.changed_at);
    // The day this entry counts on: a cost on the cancellation, money got back on the day received but not before it.
    const back = row.action === 'RECOVERY_RECORDED' ? row.details : row.action === 'RECOVERY_REVERSED' ? recorded.get(Number(row.details.recovery_id)) : null;
    const counts = back && back.received_on > on ? back.received_on : on;
    if (counts < from || counts > to) continue;
    const at = found.get(row.shipment_id) || { shipment_id: row.shipment_id, reference: row.reference_number, cancelled_on: on, changes: 0 };
    at.changes += 1;
    at.last_changed_on = day;
    found.set(row.shipment_id, at);
  }
  return [...found.values()];
}

async function cancelledCosts(q, from, to) {
  const result = { total: 0, paid: 0, recovered: 0, posted_after: 0, paid_without_rate: 0, recovered_without_rate: 0, unconfirmed: 0, exchange_gain: 0,
    shipments: [], late_changes: [] };
  if (!(await hasShipmentMoney(q))) return result;
  const rows = (await q.query(
    `SELECT x.id, x.shipment_id, s.reference_number, s.notes, ${CHANGED_AT} AS changed_at, x.category, x.amount, x.currency, x.treatment, x.inr_per_usd, x.created_at,
            EXISTS (SELECT 1 FROM shipment_expenses p WHERE p.shipment_id = x.shipment_id AND p.status = 'ACTIVE' AND p.category = 'SUPPLIER_PURCHASE') AS supplier_paid
       FROM shipment_expenses x JOIN shipments s ON s.id = x.shipment_id
      WHERE x.status = 'ACTIVE' AND s.status = 'CANCELLED' ORDER BY x.shipment_id, x.id`)).rows;
  const recoveries = await liveRecoveries(q, rows.map((r) => r.id));
  const shipments = new Map();
  const entry = (row, on) => {
    let at = shipments.get(row.shipment_id);
    if (!at) {
      at = { shipment_id: row.shipment_id, reference: row.reference_number, cancelled_on: on, paid: 0, recovered: 0, without_rate: 0, unconfirmed: 0, exchange_gain: 0 };
      shipments.set(row.shipment_id, at);
    }
    return at;
  };
  const add = (row, on, side, usd, recordedAt) => {
    const at = entry(row, on);
    // A rupee amount with no rate has no dollar figure: unknown, never zero.
    if (usd === null) {
      at.without_rate += 1;
      // Which side it is on, so that the screen does not show $0.00 for a side that only has amounts without a rate.
      at[`${side}_without_rate`] = (at[`${side}_without_rate`] || 0) + 1;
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
    if (counted && within(on)) {
      add(row, on, 'paid', toUsdMinor(toMinor(row.amount), row.currency, row.inr_per_usd), row.created_at);
      // Not yet confirmed as paid apart from the supplier's price: counted, and shown as provisional.
      if (row.treatment === 'UNCONFIRMED' && row.category !== 'SUPPLIER_PURCHASE') {
        result.unconfirmed += 1;
        entry(row, on).unconfirmed += 1;
      }
    }
    // Money got back is taken off only a cost that is itself in the figure: not off one inside the supplier's payment, and
    // not off one with no dollar value, which would turn an unknown loss into a gain.
    const backs = counted ? recoveries.filter((r) => r.expense_id === row.id) : [];
    const taken = takenOff(row, backs);
    for (const back of backs) {
      if (within(back.received_on > on ? back.received_on : on)) {
        const { usd, gain } = taken.get(back.id);
        add(row, on, 'recovered', usd, back.recorded_at);
        entry(row, on).exchange_gain += gain;
        result.exchange_gain += gain;
      }
    }
  }
  result.total = result.paid - result.recovered;
  result.shipments = [...shipments.values()].map((s) => ({ ...s, paid: out(s.paid), recovered: out(s.recovered), not_recovered: out(s.paid - s.recovered), exchange_gain: out(s.exchange_gain) }));
  result.late_changes = await lateChanges(q, from, to);
  return result;
}

module.exports = { cancelledCosts, countedShipment, hasShipmentMoney };
