'use strict';
// ARCH-POS-01 (POS-10): strict reading of cost, expense and write-off requests. Only what the owner decides is read from the
// request; every converted figure is worked out by the server.
const V = require('../invoicing/validate');
const { toMinor, fromMinor, toUsdMinor } = require('../invoicing/money');
const { clientRequestId } = require('../sales/input');

const { invalid, InvError } = V;
const NATURES = ['OPERATING', 'INVENTORY_PURCHASE', 'CAPITALIZED_FREIGHT', 'SUPPLIER_SETTLEMENT', 'OWNER_FUNDING'];
// CHARGEBACK is the disputed amount a card holder's bank took back and did not return; its processing fee is PAYMENT_PROCESSING.
const CATEGORIES = ['SHIPPING', 'PACKAGING', 'EXHIBITION', 'MARKETING', 'SOFTWARE', 'PAYMENT_PROCESSING', 'CHARGEBACK', 'GENERAL'];
const PAID_FROM = ['BUSINESS', 'OWNER_PERSONAL'];
const STATUSES = ['COMPLETE', 'ESTIMATED'];

const flag = (value) => value === true;
const notFuture = (value, today, label) => {
  if (value && value > today) throw invalid(`${label} cannot be in the future.`, label);
  return value;
};

// A rupee rate is only usable with the day it applied and where it was taken from. All three, or none.
function fx(body, currency, today, prefix = '') {
  const rate = V.rate(body[`${prefix}fx_rate`]);
  const date = notFuture(V.date(body[`${prefix}fx_date`], 'Exchange rate date'), today, 'Exchange rate date');
  const source = V.text(body[`${prefix}fx_source`], 'Where the exchange rate comes from', 255);
  if (currency === 'USD') {
    if (rate || date || source) throw invalid('A US dollar amount has no exchange rate.', 'fx_rate');
    return { rate: null, date: null, source: null };
  }
  if (!rate && !date && !source) return { rate: null, date: null, source: null };
  if (!rate || !date || !source) throw invalid('Give the exchange rate, the day it applied and where it comes from, or none of them.', 'fx_rate');
  return { rate, date, source };
}

// Declared with a shipment's costs: a documented rate for each rupee component.
function declaration(body, today) {
  const raw = body.rates && typeof body.rates === 'object' && !Array.isArray(body.rates) ? body.rates : {};
  const keys = Object.keys(raw);
  if (keys.length > 200) throw invalid('Too many exchange rates.', 'rates');
  const rates = {};
  for (const key of keys.sort()) {
    if (!/^(PURCHASE|EXPENSE:\d{1,9})$/.test(key)) throw invalid('Unknown cost component.', 'rates');
    const r = raw[key] || {};
    const got = fx({ fx_rate: r.rate, fx_date: r.date, fx_source: r.source }, 'INR', today);
    if (got.rate) rates[key] = got;
  }
  return {
    rates,
    all_costs_recorded: flag(body.all_costs_recorded),
    estimated: flag(body.estimated),
    estimate_note: V.text(body.estimate_note, 'What is estimated', 500),
  };
}

function confirmation(body, today) {
  return {
    client_request_id: clientRequestId(body.client_request_id),
    expected_hash: V.text(body.expected_hash, 'Preview', 64, { required: true }),
    reason: V.text(body.reason, 'Note', 1000),
    accept_unknown: flag(body.accept_unknown),
    declaration: declaration(body, today),
  };
}

// An amount typed for one piece or one sold line, converted by the server.
function costEntry(body, today, { allowWithdraw = false } = {}) {
  const status = V.oneOf(body.status, 'Actual or estimated', allowWithdraw ? [...STATUSES, 'INCOMPLETE'] : STATUSES);
  const reason = V.text(body.reason, 'What the cost is based on', 1000, { required: true });
  if (reason.length < 10) throw invalid('Enter what the cost is based on (at least 10 characters).', 'reason');
  const out = {
    client_request_id: clientRequestId(body.client_request_id),
    expected_version: V.whole(body.expected_version, 'version', 0, 999999999, { required: true }),
    status, reason, original: null, currency: null, fx: null, minor: null,
  };
  if (status === 'INCOMPLETE') return out;
  // Work that came back, sold again: its cost stays on the first sale, so none is typed here.
  out.resaleOf = V.whole(body.resale_of_line_id, 'Returned work', 1, 999999999);
  out.notResaleReason = V.text(body.not_resale_reason, 'Why it is different work', 500);
  if (out.notResaleReason && out.notResaleReason.length < 5) throw invalid('Enter the reason it is different work (at least 5 characters).', 'not_resale_reason');
  if (out.resaleOf) {
    if (!(body.amount === undefined || body.amount === null || body.amount === '')) throw invalid('Returned work sold again takes no new cost.', 'amount');
    return Object.assign(out, { status: 'COMPLETE', original: '0.00', currency: 'USD', fx: { rate: null, date: null, source: null }, minor: 0, notResaleReason: null });
  }
  out.original = V.amount(body.amount, 'Cost', { required: true });
  out.currency = V.currency(body.currency);
  out.fx = fx(body, out.currency, today);
  out.minor = toUsdMinor(toMinor(out.original), out.currency, out.fx.rate);
  if (out.minor === null) throw new InvError(400, 'FX_REQUIRED', 'Give the exchange rate, its date and where it comes from. A cost without a rate stays unknown.', { field: 'fx_rate' });
  return out;
}

function expense(body, today) {
  const nature = V.oneOf(body.nature || 'OPERATING', 'What it is', NATURES);
  const category = V.oneOf(body.category, 'Category', CATEGORIES, { required: nature === 'OPERATING' });
  if (nature !== 'OPERATING' && category) throw invalid('Only an operating expense has a category.', 'category');
  const currency = V.currency(body.currency);
  const amount = V.amount(body.amount, 'Amount', { required: true, positive: true });
  const rate = fx(body, currency, today);
  const usd = toUsdMinor(toMinor(amount), currency, rate.rate);
  const out = {
    client_request_id: clientRequestId(body.client_request_id),
    nature, category, currency, original: amount,
    usd: usd === null ? null : fromMinor(usd),
    fx: rate,
    entry_date: notFuture(V.date(body.expense_date, 'Expense date', { required: true }), today, 'Expense date'),
    description: V.text(body.description, 'Description', 500, { required: true }),
    vendor: V.text(body.vendor, 'Paid to', 255),
    reference: V.text(body.reference, 'Receipt or reference', 255),
    paid_from: V.oneOf(body.paid_from || 'BUSINESS', 'Paid from', PAID_FROM),
    duplicate_reason: V.text(body.duplicate_reason, 'Why this is not a duplicate', 500),
  };
  if (usd === 0) throw invalid('The amount converts to less than one cent.', 'amount');
  // Money the owner puts in is money coming in: it arrives in the business's money and is matched to the deposit. Recorded as
  // paid from the owner's own money it would be left out of that matching.
  if (nature === 'OWNER_FUNDING' && out.paid_from !== 'BUSINESS') throw invalid('Money the owner puts in comes into the business. It is not paid from the owner’s own money.', 'paid_from');
  if (category === 'PAYMENT_PROCESSING' && body.not_on_a_payment !== true) {
    throw new InvError(400, 'CONFIRM_NOT_ON_PAYMENT', 'Fees recorded on a payment are already counted. Confirm that this is a charge that is not on any payment.', { field: 'not_on_a_payment' });
  }
  return out;
}

const reasonOf = (body, label = 'Reason') => {
  const reason = V.text(body.reason, label, 1000, { required: true });
  if (reason.length < 5) throw invalid(`${label} is too short.`, 'reason');
  return reason;
};

const reversal = (body) => ({ client_request_id: clientRequestId(body.client_request_id), reason: reasonOf(body) });

// A write-off made by mistake is taken out of its own period; a piece recovered later is a recovery on the day it is recorded.
const writeOffReversal = (body) => ({ reason: reasonOf(body), kind: V.oneOf(body.kind, 'Why it is reversed', ['MISTAKE', 'RECOVERED'], { required: true }) });

function writeOff(body, today) {
  return {
    client_request_id: clientRequestId(body.client_request_id),
    unit_id: V.whole(body.unit_id, 'Piece', 1, 999999999, { required: true }),
    written_off_on: notFuture(V.date(body.written_off_on, 'Date written off', { required: true }), today, 'Date written off'),
    reason: reasonOf(body),
  };
}

module.exports = { declaration, confirmation, costEntry, expense, reversal, reasonOf, writeOff, writeOffReversal, NATURES, CATEGORIES };
