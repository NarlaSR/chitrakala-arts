'use strict';
// ARCH-POS-01 (POS-4): the owner's processing-fee rates, one history per payment method, and the estimate made from
// them. No rate is built in: without one there is no estimate. The fee actually charged is kept in its own column.
// A rate is never edited; a correction is a new entry, and of two starting the same day the later entry is used.
const V = require('../invoicing/validate');
const { toMinor, fromMinor } = require('../invoicing/money');

const { invalid, blank } = V;
const METHODS = ['CASH', 'ZELLE', 'CHASE'];
const CHASE_CHANNELS = ['TAP_TO_PAY', 'CARD_READER', 'PAYMENT_LINK', 'MANUAL_ENTRY'];

// Which way Chase took the card. Only Chase has one.
function chaseChannel(method, value, { required = false } = {}) {
  if (method !== 'CHASE') {
    if (!blank(value)) throw invalid('Only a Chase payment says how the card was taken.', 'chase_channel');
    return null;
  }
  if (blank(value)) {
    if (required) throw invalid('Choose how Chase took the payment: Tap to Pay, card reader, payment link or manual entry.', 'chase_channel');
    return null;
  }
  return V.oneOf(value, 'Chase payment type', CHASE_CHANNELS);
}
const MAX_PERCENT = 20; // the database limit

const toPercent = (fraction) => String(Math.round(Number(fraction) * 1000000) / 10000);

function toFraction(value) {
  const m = blank(value) ? null : /^(\d{1,2})(?:\.(\d{1,4}))?$/.exec(String(value).trim());
  const parts = m ? Number(m[1]) * 10000 + Number((m[2] || '').padEnd(4, '0')) : NaN;
  if (!(parts <= MAX_PERCENT * 10000)) throw invalid(`Percentage must be from 0 to ${MAX_PERCENT}, with at most four decimals and no % sign.`, 'percent');
  return `0.${String(parts).padStart(6, '0')}`;
}

function feeRateInput(body) {
  const fixed = V.amount(body.fixed_amount, 'Fixed fee') || '0';
  if (toMinor(fixed) < 0) throw invalid('Fixed fee cannot be negative.', 'fixed_amount');
  const method = V.oneOf(body.method, 'Payment method', METHODS);
  return {
    method,
    chase_channel: chaseChannel(method, body.chase_channel, { required: true }),
    percent_rate: toFraction(body.percent),
    fixed_amount: fromMinor(toMinor(fixed)),
    effective_from: V.date(body.effective_from, 'Start date', { required: true }),
    source_note: V.text(body.source_note, 'Where the rate comes from', 500, { required: true }),
  };
}

// Whole cents, half up, without floating point.
async function estimateFee(executor, method, channel, cents, day) {
  const r = (await executor.query(
    `SELECT percent_rate, fixed_amount FROM payment_fee_rates
      WHERE method = $1 AND chase_channel IS NOT DISTINCT FROM $3 AND effective_from <= $2
      ORDER BY effective_from DESC, id DESC LIMIT 1`, [method, day, channel])).rows[0];
  if (!r) return null;
  const millionths = BigInt(r.percent_rate.replace('.', ''));
  return fromMinor(Number((BigInt(cents) * millionths + 500000n) / 1000000n) + toMinor(r.fixed_amount));
}

function createFeeRates({ pool, transaction, businessDate }) {
  async function list(executor = pool) {
    const today = await businessDate(executor);
    const found = (await executor.query(
      `SELECT id, method, chase_channel, percent_rate, fixed_amount, effective_from::text AS effective_from, source_note, created_by, created_at
         FROM payment_fee_rates ORDER BY method, chase_channel, effective_from DESC, id DESC`)).rows;
    const seen = new Set();
    return found.map(({ percent_rate, ...r }) => {
      const key = `${r.method}/${r.chase_channel}`;
      const inForce = r.effective_from <= today && !seen.has(key);
      if (inForce) seen.add(key);
      return { ...r, percent: toPercent(percent_rate), in_force: inForce };
    });
  }

  async function add(input, actor) {
    return transaction(async (c) => {
      const { id } = (await c.query(
        `INSERT INTO payment_fee_rates (method, chase_channel, percent_rate, fixed_amount, effective_from, source_note, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [input.method, input.chase_channel, input.percent_rate, input.fixed_amount, input.effective_from, input.source_note, actor.username])).rows[0];
      await c.query("INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ('FEE_RATE_ADDED', NULL, 'fee_rate', $1, $2, $3)",
        [String(id), JSON.stringify(input), actor.username]);
      return { rates: await list(c) };
    });
  }

  return { list, add };
}

module.exports = { createFeeRates, feeRateInput, estimateFee, chaseChannel };
