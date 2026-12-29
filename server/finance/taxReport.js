'use strict';
// ARCH-POS-01 (POS-12): the Georgia sales and use tax worksheet. Read only. It files nothing and pays nothing.
//
// Each sale keeps the county, rates and date it was recorded with. Two bases are kept apart and neither is assumed:
//   ACCRUAL: a sale counts on its sale date.
//   CASH:    a sale counts when its money was received, and never before the sale date (a refundable advance is not taxed
//            until the taxable sale). Money that replaced a payment recorded in error counts when it was actually received;
//            the sale keeps its date on the accrual basis and in the management reports. How Georgia treats such a
//            replacement is not settled, so every month it touches is PROVISIONAL.
// A deduction counts when the tax actually went back to the customer (Rule 560-12-1-.25). Goods returned more than 90 days
// after the sale are not deducted: the rule requires a credit memorandum first. A sale reversed as entered wrongly is
// removed from its own date, but tax that had been collected on it stays due until it goes back to the customer.
// Nothing unverified is worked out: it is listed and the worksheet is PROVISIONAL.
// Amounts inside are whole cents; deductions are negative.
const crypto = require('node:crypto');
const { BUSINESS_TIME_ZONE } = require('../sales/repository');
const { signed, out, sum } = require('./amounts');
const { stable } = require('./capture');
const { plural, waitingForTaxReview, reversedWaitingForReview, useTaxUndecided, reopenedNotCompleted, named } = require('./sharedReasons');

const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const LOCAL = (column) => `(${column} AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date::text`;
const RETURN_DAYS = 90;

// Half up on the absolute value, so a deduction rounds like the amount it takes back.
const div = (a, b) => {
  const n = BigInt(a); const d = BigInt(b);
  const q = ((n < 0n ? -n : n) * 2n + d) / (d * 2n);
  return Number(n < 0n ? -q : q);
};
const share = (amount, part, whole) => div(BigInt(amount) * BigInt(part), whole);
// A rate (a fraction with six places, as stored) applied to cents.
const millionths = (rate) => Math.round(Number(rate) * 1e6);
const atRate = (minor, rate) => share(minor, millionths(rate), 1000000);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const monthEnd = (day) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).toISOString().slice(0, 10);
const dueDate = (periodEnd) => new Date(Date.UTC(Number(periodEnd.slice(0, 4)), Number(periodEnd.slice(5, 7)), 20)).toISOString().slice(0, 10);
// Rule 560-12-1-.22: a due date on a Saturday, Sunday or Georgia state holiday moves to the next business day. The weekend
// part is applied; state holidays are not known here and are never worked out.
const weekendRoll = (day) => {
  const d = new Date(`${day}T00:00:00Z`);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
const monthsIn = (from, to) => (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;

const MONEY = ['gross', 'discount', 'delivery', 'exempt', 'taxable', 'state_tax', 'local_tax', 'tax'];
const none = () => Object.fromEntries(MONEY.map((k) => [k, 0]));

// ─── loading ────────────────────────────────────────────────────────────
async function load(q) {
  const [{ today }] = await rowsOf(q, `SELECT (now() AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date::text AS today`);
  const sales = await rowsOf(q,
    `SELECT s.id, s.status, s.channel, s.sale_date::text AS sale_date, s.tax_location_id, s.county_code, s.state_rate, s.local_rate,
            s.tax_exempt, s.already_reported, s.reopened_at, s.taxable_total, s.state_tax_total, s.local_tax_total, s.tax_total, s.total,
            s.deposit_terms, t.state AS location_state, t.name AS location_name, ${LOCAL('s.completed_at')} AS completed_on,
            ${LOCAL('s.reopened_at')} AS reopened_on, ${LOCAL('s.cancelled_at')} AS cancelled_on
       FROM sales s LEFT JOIN tax_locations t ON t.id = s.tax_location_id ORDER BY s.id`);
  const lines = await rowsOf(q,
    `SELECT l.sale_id, l.line_type, l.quantity, l.unit_price, l.discount_amount, l.line_total, l.taxable
       FROM sale_lines l WHERE l.active OR l.returned_at IS NOT NULL ORDER BY l.sale_id, l.line_no`);
  const returns = await rowsOf(q,
    `SELECT r.id, r.sale_id, r.kind, r.returned_on::text AS returned_on, r.goods_amount, r.tax_amount, ${LOCAL('r.created_at')} AS recorded_on,
            r.refund_due, coalesce((SELECT sum(x.goods_amount) FROM sale_return_lines x JOIN sale_lines l ON l.id = x.sale_line_id
                       WHERE x.return_id = r.id AND l.taxable), 0) AS taxable_goods, r.created_at AS at
       FROM sale_returns_live r ORDER BY r.id`);
  const payments = await rowsOf(q,
    `SELECT p.id, p.sale_id, p.kind, p.amount, p.status, p.for_return, p.refunds_payment_id, p.refund_tax_amount,
            ${LOCAL('p.received_at')} AS day, ${LOCAL('p.created_at')} AS recorded_on, p.created_at AS at
       FROM payments p WHERE p.status <> 'VOID' ORDER BY p.id`);
  const kept = await rowsOf(q,
    `SELECT f.id, f.sale_id, f.amount, f.forfeited_on::text AS forfeited_on, f.terms, f.tax_review, f.tax_adjustment,
            ${LOCAL('coalesce(f.tax_reviewed_at, f.approved_at)')} AS recorded_on
       FROM deposit_forfeitures_live f ORDER BY f.id`);
  const useTax = await rowsOf(q,
    `SELECT u.id, u.source, u.determination, u.use_date::text AS use_date, u.vendor, u.description, u.taxable_amount, u.county_code,
            u.state_rate, u.local_rate, u.state_tax, u.local_tax, t.name AS location_name, ${LOCAL('u.created_at')} AS recorded_on,
            EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = u.finance_entry_id) AS expense_reversed
       FROM use_tax_items u LEFT JOIN tax_locations t ON t.id = u.tax_location_id WHERE u.reversed_at IS NULL ORDER BY u.id`);
  const adjustments = await rowsOf(q,
    `SELECT e.id, e.entry_date::text AS day, e.amount, e.description, e.county_code, e.evidence_reference, ${LOCAL('e.created_at')} AS recorded_on FROM finance_entries e
      WHERE e.kind = 'TAX_ADJUSTMENT' AND e.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id)
      ORDER BY e.id`);
  const chargebacks = await rowsOf(q,
    `SELECT e.entry_date::text AS day, e.amount FROM finance_entries e WHERE e.kind = 'EXPENSE' AND e.category = 'CHARGEBACK'
        AND e.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id)`);
  // A reversed kept deposit whose tax had been reviewed: the owner looks at the adjustment once more.
  const reversed = await rowsOf(q,
    `SELECT v.id, f.sale_id, f.forfeited_on::text AS forfeited_on, t.id AS review_id, t.tax_adjustment
       FROM deposit_forfeiture_reversals v JOIN deposit_forfeitures f ON f.id = v.forfeiture_id
       LEFT JOIN deposit_reversal_tax_reviews t ON t.reversal_id = v.id WHERE v.tax_review_at_reversal = 'REVIEWED' ORDER BY v.id`);
  const group = (list) => list.reduce((map, row) => map.set(row.sale_id, [...(map.get(row.sale_id) || []), row]), new Map());
  return {
    today, sales, byId: new Map(sales.map((s) => [s.id, s])), lines: group(lines), returns: group(returns), payments: group(payments),
    kept, useTax, adjustments, chargebacks, reversed,
  };
}

// ─── items ──────────────────────────────────────────────────────────────
const earned = (s) => s.status === 'COMPLETED' || s.status === 'REFUNDED';

// Where a sale belongs: a Georgia county at the rates it was recorded with, outside Georgia, or not recorded.
function placeOf(s) {
  if (s.location_state && s.location_state !== 'GA') return { scope: 'OUTSIDE', state: s.location_state, county_code: null, state_rate: null, local_rate: null, name: s.location_name };
  const known = s.location_state === 'GA' && s.county_code;
  return {
    scope: known ? 'GA' : 'UNKNOWN', state: known ? 'GA' : null, county_code: known ? s.county_code : null,
    state_rate: known ? s.state_rate : null, local_rate: known ? s.local_rate : null, name: s.location_name || null,
  };
}

function saleAmounts(s, lines) {
  const a = none();
  for (const l of lines) {
    const net = signed(l.line_total);
    a.gross += l.quantity * signed(l.unit_price);
    a.discount += signed(l.discount_amount);
    if (l.line_type === 'DELIVERY') a.delivery += net;
    if (s.tax_exempt || !l.taxable) a.exempt += net;
  }
  a.taxable = signed(s.taxable_total);
  a.tax = signed(s.tax_total);
  a.state_tax = signed(s.state_tax_total) ?? 0;
  a.local_tax = a.tax - a.state_tax;
  return a;
}

// Divides amounts over weighted dates so that the parts always add back to the whole.
function spread(amounts, weights) {
  const whole = sum(weights, (w) => w.weight);
  if (whole <= 0) return [];
  let running = 0;
  return weights.map((w) => {
    const before = running;
    running += w.weight;
    const part = none();
    for (const k of MONEY) part[k] = share(amounts[k], running, whole) - share(amounts[k], before, whole);
    part.local_tax = part.tax - part.state_tax;
    return { ...w, amounts: part };
  });
}

// When the money of a completed sale came in (cash basis).
function receipts(s, payments) {
  const back = (p) => sum(payments.filter((r) => r.kind === 'REFUND' && !r.for_return && r.refunds_payment_id === p.id), (r) => signed(r.amount));
  return payments.filter((p) => p.kind === 'PAYMENT')
    .map((p) => ({ key: `:p${p.id}`, on: p.day > s.sale_date ? p.day : s.sale_date, weight: signed(p.amount) - back(p), recorded_on: p.recorded_on }))
    .filter((w) => w.weight > 0);
}

// The sales and reversals of wrongly entered sales, at the dates the basis gives them.
function saleItems(data, basis) {
  const items = [];
  for (const s of data.sales.filter(earned)) {
    const place = placeOf(s);
    const base = { sale_id: s.id, sale_date: s.sale_date, place, already_reported: s.already_reported };
    const payments = data.payments.get(s.id) || [];
    const paid = sum(payments.filter((p) => p.kind === 'PAYMENT'), (p) => signed(p.amount));
    const amounts = saleAmounts(s, data.lines.get(s.id) || []);
    const whole = signed(s.total);
    let dates = [{ key: '', on: s.sale_date, weight: 1, recorded_on: s.completed_on }];
    if (basis === 'CASH' && whole > 0) dates = receipts(s, payments);
    const parts = (values, type, key, on, recorded) => {
      for (const d of spread(values, dates)) {
        items.push({ ...base, key: `${key}${d.key}`, type, on: on || d.on, recorded_on: recorded || d.recorded_on, ...d.amounts });
      }
    };
    parts(amounts, 'SALE', `sale:${s.id}`);
    for (const r of (data.returns.get(s.id) || []).filter((x) => x.kind === 'CORRECTION')) {
      const goods = signed(r.goods_amount);
      const taxable = s.tax_exempt ? 0 : signed(r.taxable_goods);
      const tax = signed(r.tax_amount);
      const stateTax = amounts.tax ? share(tax, amounts.state_tax, amounts.tax) : 0;
      const taken = { ...none(), taxable: -taxable, exempt: -(goods - taxable), tax: -tax, state_tax: -stateTax, local_tax: -(tax - stateTax) };
      // It leaves from wherever the sale was counted: its sale date, or on the cash basis the dates its money came in.
      parts(taken, 'CORRECTION', `correction:${r.id}`, null, r.recorded_on);
      // Reversing the record does not give the money back. The tax inside what was received stays due; a refund of it is
      // deducted when it is made (refundItems).
      const got = whole > 0 ? share(tax, Math.min(paid, whole), whole) : 0;
      if (got) {
        const gotState = tax ? share(stateTax, got, tax) : 0;
        parts({ ...none(), tax: got, state_tax: gotState, local_tax: got - gotState }, 'TAX_HELD', `held:${r.id}`, null, r.recorded_on);
      }
    }
  }
  return items;
}

// Splits a total over weights so that the parts add back to it exactly.
function apportion(total, weights) {
  const whole = sum(weights, (w) => w);
  let running = 0;
  return weights.map((w) => {
    const before = running;
    running += w;
    return whole > 0 ? share(total, running, whole) - share(total, before, whole) : 0;
  });
}

// Each refund for returned goods is set against every return still owed when it was made, in proportion, goods and tax each:
// that is how the tax inside the refund was worked out when it was recorded. A later return never moves money already
// counted. Only what belongs to an ordinary return made in time is deducted.
function refundItems(data) {
  const items = [];
  for (const s of data.sales.filter(earned)) {
    const refunds = (data.payments.get(s.id) || []).filter((p) => p.kind === 'REFUND' && p.for_return);
    if (!refunds.length) continue;
    const returns = (data.returns.get(s.id) || []).map((r) => {
      const goods = signed(r.goods_amount);
      return {
        at: r.at, goods, tax: signed(r.tax_amount), taxable: s.tax_exempt ? 0 : signed(r.taxable_goods), usedGoods: 0, usedTax: 0,
        class: r.kind === 'CORRECTION' ? 'CORRECTION' : daysBetween(s.sale_date, r.returned_on) > RETURN_DAYS ? 'LATE' : 'DEDUCT',
        allowance: r.kind === 'ALLOWANCE',
      };
    });
    const saleTax = signed(s.tax_total);
    const saleState = signed(s.state_tax_total) ?? 0;
    const taxSoFar = { DEDUCT: 0, LATE: 0, CORRECTION: 0 };
    for (const p of refunds) {
      const got = { DEDUCT: { ...none() }, LATE: { ...none() }, CORRECTION: { ...none() } };
      const tax = signed(p.refund_tax_amount);
      const goods = signed(p.amount) - tax;
      const covers = (list) => sum(list, (r) => r.goods - r.usedGoods) >= goods && sum(list, (r) => r.tax - r.usedTax) >= tax;
      let owed = returns.filter((r) => r.at <= p.at);
      if (!covers(owed)) owed = returns;
      const goodsParts = apportion(goods, owed.map((r) => r.goods - r.usedGoods));
      const taxParts = apportion(tax, owed.map((r) => r.tax - r.usedTax));
      owed.forEach((r, n) => {
        const g = goodsParts[n];
        const t = taxParts[n];
        if (!g && !t) return;
        const part = r.goods ? share(r.taxable, r.usedGoods + g, r.goods) - share(r.taxable, r.usedGoods, r.goods) : 0;
        r.usedGoods += g; r.usedTax += t;
        got[r.class].taxable -= part;
        got[r.class].exempt -= g - part;
        got[r.class].tax -= t;
        if (r.allowance) got[r.class].allowance = true;
      });
      for (const kind of ['DEDUCT', 'LATE', 'CORRECTION']) {
        const a = got[kind];
        if (!a.taxable && !a.exempt && !a.tax) continue;
        const before = taxSoFar[kind];
        taxSoFar[kind] = before - a.tax;
        a.state_tax = saleTax ? -(share(taxSoFar[kind], saleState, saleTax) - share(before, saleState, saleTax)) : 0;
        a.local_tax = a.tax - a.state_tax;
        // The goods of a reversed sale already left with the reversal: only the tax going back is left to take off.
        if (kind === 'CORRECTION') { a.taxable = 0; a.exempt = 0; }
        items.push({
          key: `${{ DEDUCT: 'refund', LATE: 'late', CORRECTION: 'reversed' }[kind]}:${p.id}`,
          type: { DEDUCT: 'REFUND', LATE: 'LATE_REFUND', CORRECTION: 'REVERSED_SALE_REFUND' }[kind], sale_id: s.id, sale_date: s.sale_date,
          place: placeOf(s), on: p.day, recorded_on: p.recorded_on, unverified: p.status !== 'VERIFIED', ...a,
        });
      }
    }
  }
  return items;
}

// ─── the worksheet ──────────────────────────────────────────────────────
// Tax of a reversed sale that is still held, or has since gone back, is money collected on no sale: it is added to (or
// taken from) what is worked out on the sales, never hidden by it.
const APART = ['TAX_HELD', 'REVERSED_SALE_REFUND'];
function rowsByPlace(items) {
  const rows = new Map();
  for (const i of items) {
    const p = i.place;
    const key = [p.scope, p.state || '', p.county_code || '', p.state_rate ?? '', p.local_rate ?? ''].join('|');
    if (!rows.has(key)) {
      rows.set(key, { key, scope: p.scope, state: p.state, county_code: p.county_code, state_rate: p.state_rate, local_rate: p.local_rate,
        names: new Set(), sales: none(), deducted: none(), apart: 0 });
    }
    const row = rows.get(key);
    if (p.name) row.names.add(p.name);
    const into = i.type === 'SALE' ? row.sales : row.deducted;
    for (const k of MONEY) into[k] += i[k];
    if (APART.includes(i.type)) row.apart += i.tax;
  }
  return [...rows.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function deposits(data, to) {
  const held = [];
  for (const s of data.sales) {
    if (earned(s) && s.sale_date <= to) continue;
    const money = sum((data.payments.get(s.id) || []).filter((p) => p.day <= to), (p) => (p.kind === 'REFUND' ? -signed(p.amount) : signed(p.amount)));
    const keptHere = sum(data.kept.filter((k) => k.sale_id === s.id && k.forfeited_on <= to), (k) => signed(k.amount));
    const left = money - keptHere;
    if (left > 0) held.push({ sale_id: s.id, terms: s.deposit_terms || null, amount: left });
  }
  return held;
}

// Money held on a sale beyond what the sale still accounts for: it should go back to the customer, or the record that
// says it was received is wrong. For a reversed sale, the tax collected in it that has not gone back is named.
function owedBack(data, refunded = refundItems(data)) {
  const list = [];
  for (const s of data.sales) {
    const payments = data.payments.get(s.id) || [];
    if (!payments.length) continue;
    const held = sum(payments, (p) => (p.kind === 'REFUND' ? -signed(p.amount) : signed(p.amount)));
    const returns = data.returns.get(s.id) || [];
    let expected;
    if (earned(s)) expected = signed(s.total) - sum(returns, (r) => signed(r.refund_due));
    else if (s.status === 'CANCELLED') expected = sum(data.kept.filter((k) => k.sale_id === s.id), (k) => signed(k.amount));
    else expected = signed(s.total);
    if (held - expected <= 0) continue;
    const reversed = returns.filter((r) => r.kind === 'CORRECTION');
    const collected = sum(payments.filter((p) => p.kind === 'PAYMENT'), (p) => signed(p.amount));
    const whole = signed(s.total);
    let taxIn = 0;
    if (reversed.length && whole > 0) {
      const taxGot = sum(reversed, (r) => share(signed(r.tax_amount), Math.min(collected, whole), whole));
      // Only what has gone back out of the reversal counts against it, not the refunds of ordinary returns.
      const taxBack = -sum(refunded.filter((i) => i.sale_id === s.id && i.type === 'REVERSED_SALE_REFUND'), (i) => i.tax);
      taxIn = Math.max(Math.min(taxGot - taxBack, held - expected), 0);
    }
    // Tax of a sale the worksheet does not count is not in its amount due.
    const elsewhere = s.already_reported || placeOf(s).scope === 'OUTSIDE';
    const day = s.sale_date || s.cancelled_on || payments.map((p) => p.day).sort().pop();
    list.push({ sale_id: s.id, status: s.status, day, amount: held - expected, reversed: reversed.length > 0, tax_in_it: elsewhere ? 0 : taxIn, tax_not_counted: elsewhere ? taxIn : 0 });
  }
  return list;
}

const USE_CODES = { GEORGIA_LOWER_RATE: ['01', '01'], INVENTORY_WITHDRAWN: ['02', '02'], OUT_OF_STATE: ['03', '04'] };

function compute(data, { from, to, basis }) {
  const within = (day) => day >= from && day <= to;
  const every = saleItems(data, basis);
  const refunded = refundItems(data);
  const all = every.concat(refunded).filter((i) => within(i.on));
  const reported = all.filter((i) => i.already_reported);
  const late = all.filter((i) => i.type === 'LATE_REFUND');
  const counted = all.filter((i) => !i.already_reported && i.type !== 'LATE_REFUND');
  const georgia = counted.filter((i) => i.place.scope !== 'OUTSIDE');
  const rows = rowsByPlace(counted);
  const reasons = [];
  const notes = [];

  const kept = data.kept.filter((k) => within(k.forfeited_on));
  const keptItems = kept.filter((k) => k.tax_review === 'REVIEWED' && signed(k.tax_adjustment || 0) !== 0 && placeOf(data.byId.get(k.sale_id)).scope !== 'OUTSIDE')
    .map((k) => ({ key: `kept:${k.id}`, type: 'KEPT_DEPOSIT', sale_id: k.sale_id, place: placeOf(data.byId.get(k.sale_id)), on: k.forfeited_on, recorded_on: k.recorded_on, ...none(), tax: signed(k.tax_adjustment) }));
  const adjustmentItems = data.adjustments.filter((a) => within(a.day))
    .map((a) => ({ key: `adjustment:${a.id}`, type: 'ADJUSTMENT', sale_id: null, on: a.day, recorded_on: a.recorded_on, note: a.description, ...none(), tax: signed(a.amount),
      place: a.county_code ? { scope: 'GA', state: 'GA', county_code: a.county_code, state_rate: null, local_rate: null, name: null } : null }));
  const used = data.useTax.filter((u) => within(u.use_date));
  const taxed = used.filter((u) => u.determination === 'TAXABLE');
  const useItems = taxed.map((u) => ({
    key: `use:${u.id}`, type: 'USE_TAX', sale_id: null, on: u.use_date, recorded_on: u.recorded_on,
    place: { scope: 'GA', state: 'GA', county_code: u.county_code, state_rate: u.state_rate, local_rate: u.local_rate, name: u.location_name },
    ...none(), taxable: signed(u.taxable_amount), state_tax: signed(u.state_tax), local_tax: signed(u.local_tax), tax: signed(u.state_tax) + signed(u.local_tax),
  }));
  const useLines = new Map();
  const useLine = (code, county, field, value) => {
    const key = `${code}|${county}`;
    if (!useLines.has(key)) useLines.set(key, { reason_code: code, county_code: county, state_tax: 0, local_tax: 0 });
    useLines.get(key)[field] += value;
  };
  for (const u of taxed) {
    const [stateCode, localCode] = USE_CODES[u.source];
    if (signed(u.state_tax)) useLine(stateCode, '000', 'state_tax', signed(u.state_tax));
    if (signed(u.local_tax)) useLine(localCode, u.county_code, 'local_tax', signed(u.local_tax));
  }

  // Tax worked out on the period's totals, as the return does it: the state part on all taxable sales at each state rate,
  // the local part county by county. Where no rate was recorded, what was charged stands.
  const byStateRate = new Map();
  let localComputed = 0;
  let unrated = 0;
  for (const r of rows.filter((x) => x.scope !== 'OUTSIDE')) {
    const net = r.sales.taxable + r.deducted.taxable;
    if (r.state_rate === null) { unrated += r.sales.tax + r.deducted.tax - r.apart; continue; }
    byStateRate.set(r.state_rate, (byStateRate.get(r.state_rate) || 0) + net);
    r.computed_local = atRate(net, r.local_rate);
    localComputed += r.computed_local;
  }
  const stateComputed = sum([...byStateRate], ([rate, net]) => atRate(net, rate));
  const sales = georgia.filter((i) => i.type === 'SALE');
  const refunds = georgia.filter((i) => i.type === 'REFUND');
  const corrections = georgia.filter((i) => i.type === 'CORRECTION');
  const keptOnReversed = georgia.filter((i) => i.type === 'TAX_HELD');
  const returnedOnReversed = georgia.filter((i) => i.type === 'REVERSED_SALE_REFUND');
  const charged = sum(sales, (i) => i.tax);
  const collected = sum(georgia, (i) => i.tax);
  const computed = stateComputed + localComputed + unrated;
  const keptTax = sum(keptItems, (i) => i.tax);
  const adjusted = sum(adjustmentItems, (i) => i.tax);
  const useState = sum(useItems, (i) => i.state_tax);
  const useLocal = sum(useItems, (i) => i.local_tax);
  const apart = sum(georgia.filter((i) => APART.includes(i.type)), (i) => i.tax);
  const onSales = collected - apart;
  const due = Math.max(computed, onSales) + apart + keptTax + adjusted + useState + useLocal;

  const held = deposits(data, to);
  const open = data.sales.filter((s) => s.reopened_at && (s.status === 'OPEN' || s.status === 'CANCELLED') && s.sale_date && within(s.sale_date));
  const count = (n, one, many) => { if (n) reasons.push(`${n} ${n === 1 ? one : many}`); };
  if (to >= data.today) reasons.push('The period has not ended yet, so more can still be recorded in it.');
  count(new Set(georgia.filter((i) => i.place.scope === 'UNKNOWN').map((i) => i.sale_id)).size, 'sale has no county recorded, so its county is unknown.', 'sales have no county recorded, so their county is unknown.');
  const notCompleted = open.filter((s) => s.status === 'OPEN').map((s) => s.id);
  if (notCompleted.length) reasons.push(reopenedNotCompleted(notCompleted));
  const pendingKept = kept.filter((k) => k.tax_review === 'PENDING').map((k) => k.sale_id);
  if (pendingKept.length) reasons.push(waitingForTaxReview(pendingKept));
  const undecided = used.filter((u) => u.determination === 'UNDECIDED').length;
  if (undecided) reasons.push(useTaxUndecided(undecided));
  count(held.length, 'deposit on a sale not completed is held. Whether tax is due on a deposit before the sale has not been verified, so none is counted.', 'deposits on sales not completed are held. Whether tax is due on a deposit before the sale has not been verified, so none is counted.');
  count(kept.filter((k) => k.tax_review === 'REVIEWED').length, 'retained deposit carries your own tax review. How tax applies to a retained deposit has not been verified.', 'retained deposits carry your own tax review. How tax applies to a retained deposit has not been verified.');
  count(new Set(refunds.filter((i) => i.allowance).map((i) => i.sale_id)).size, 'sale had a price allowance, and tax is taken off as for a return. That treatment has not been verified.', 'sales had a price allowance, and tax is taken off as for a return. That treatment has not been verified.');
  // Money that should go back, and the tax in it that is still counted as due.
  const owed = owedBack(data, refunded);
  const owedHere = owed.filter((o) => within(o.day));
  if (owedHere.length) {
    const taxIn = sum(owedHere, (o) => o.tax_in_it);
    const taxElsewhere = sum(owedHere, (o) => o.tax_not_counted);
    reasons.push(`${plural(owedHere.length, 'sale of this period holds', 'sales of this period hold')} $${out(sum(owedHere, (o) => o.amount))} that should go back to the customer, or whose payment was recorded wrongly (${named(owedHere.map((o) => o.sale_id))}).${taxIn
      ? ` $${out(taxIn)} of it was collected as sales tax on reversed sales and stays in the amount due until it is returned.` : ''}${taxElsewhere
      ? ` $${out(taxElsewhere)} of it was collected as tax on reversed sales that this worksheet does not count (already reported, or delivered outside Georgia). Check what was sent to the state before returning it.` : ''}`);
  }
  const owedEarlier = owed.filter((o) => o.day < from);
  if (owedEarlier.length) notes.push(`${plural(owedEarlier.length, 'sale of an earlier period still holds', 'sales of earlier periods still hold')} $${out(sum(owedEarlier, (o) => o.amount))} that should go back to the customer.`);
  count(refunds.filter((i) => i.unverified).length, 'refund counted here is not verified yet.', 'refunds counted here are not verified yet.');
  if (rows.some((r) => r.scope === 'GA' && r.sales.taxable + r.deducted.taxable < 0)) reasons.push('A county shows more refunded than sold. Ask the Department of Revenue how to report it.');
  // Tax typed in for a past sale with no rate kept is taken as entered, and that is said: it may be short or missing.
  const unchecked = georgia.filter((i) => i.type === 'SALE' && i.place.state_rate === null && i.taxable !== 0);
  const uncheckedTaxable = sum(unchecked, (i) => i.taxable);
  if (unchecked.length) {
    const past = new Set(unchecked.map((i) => i.sale_id)).size;
    reasons.push(`${plural(past, 'past sale', 'past sales')} with $${out(uncheckedTaxable)} of taxable sales ${past === 1 ? 'has' : 'have'} no rate recorded. ${past === 1 ? 'Its' : 'Their'} tax is what was entered ($${out(sum(unchecked, (i) => i.tax))}) and has not been checked against a rate.`);
  }
  count(used.filter((u) => u.expense_reversed).length, 'use tax entry is linked to an expense that was reversed. Reverse the entry and record the purchase again as it really is.', 'use tax entries are linked to expenses that were reversed. Reverse each entry and record the purchase again as it really is.');
  const reversedHere = data.reversed.filter((v) => within(v.forfeited_on));
  const unreviewedReversals = reversedHere.filter((v) => !v.review_id).map((v) => v.sale_id);
  if (unreviewedReversals.length) reasons.push(reversedWaitingForReview(unreviewedReversals));
  const noted = reversedHere.filter((v) => v.review_id && v.tax_adjustment !== null && signed(v.tax_adjustment) !== 0);
  if (noted.length) notes.push(`${plural(noted.length, 'reversed retained deposit has', 'reversed retained deposits have')} a tax adjustment figure noted on ${noted.length === 1 ? 'its' : 'their'} review. It is not added by itself: record it under your adjustments if the return needs it.`);
  if (basis === 'CASH') {
    // A reopened sale whose money came in another month than its sale: both months carry the open legal point.
    const moved = new Set(every.filter((i) => i.type === 'SALE' && data.byId.get(i.sale_id).reopened_at && i.on.slice(0, 7) !== i.sale_date.slice(0, 7)
      && (within(i.on) || within(i.sale_date))).map((i) => i.sale_id));
    if (moved.size) {
      reasons.push(`${plural(moved.size, 'sale was', 'sales were')} completed again with a replacement payment received in another month (${moved.size === 1 ? 'sale' : 'sales'} ${[...moved].map((id) => `#${id}`).join(', ')}). On the cash basis the money counts when it was received; how Georgia treats a payment that replaces one recorded in error is not settled. Confirm with the Department of Revenue or your accountant before filing.`);
    }
  }
  if (monthsIn(from, to) > 1) notes.push('Returns are monthly unless the Department of Revenue approved another frequency in writing. Recording a longer period needs the reference of that approval.');
  if (due < 0) reasons.push('The deductions are larger than the tax of the period. Ask the Department of Revenue how to report it.');

  if (late.length) notes.push(`${plural(late.length, 'refund is', 'refunds are')} for goods returned more than ${RETURN_DAYS} days after the sale. ${late.length === 1 ? 'It is' : 'They are'} not deducted: the rule requires a credit memorandum from the Department of Revenue first.`);
  if (reported.length) { const n = new Set(reported.map((i) => i.sale_id)).size; notes.push(`${plural(n, 'past sale marked as already reported is', 'past sales marked as already reported are')} left out.`); }
  if (counted.length !== georgia.length) notes.push('Sales delivered outside Georgia are listed by state and left out of the Georgia figures.');
  const charged_back = data.chargebacks.filter((c) => within(c.day));
  if (charged_back.length) notes.push(`${plural(charged_back.length, 'lost chargeback is', 'lost chargebacks are')} recorded in the period. No sales tax is taken off for ${charged_back.length === 1 ? 'it' : 'them'}: the treatment has not been verified.`);

  const money = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, out(v)]));
  const items = counted.concat(keptItems, adjustmentItems, useItems)
    .sort((a, b) => a.on.localeCompare(b.on) || a.key.localeCompare(b.key, 'en', { numeric: true }));
  const shownItem = (i) => ({
    key: i.key, type: i.type, sale_id: i.sale_id, sale_date: i.sale_date || null, on: i.on, recorded_on: i.recorded_on,
    scope: i.place ? i.place.scope : null, county_code: i.place ? i.place.county_code : null,
    state_rate: i.place ? i.place.state_rate : null, local_rate: i.place ? i.place.local_rate : null,
    ...money(Object.fromEntries(MONEY.map((k) => [k, i[k]]))),
  });
  const saleIds = new Set(sales.map((i) => i.sale_id));
  return {
    period: { from, to, months: monthsIn(from, to), time_zone: BUSINESS_TIME_ZONE, due_on: dueDate(to), due_next_weekday: weekendRoll(dueDate(to)) },
    basis,
    status: reasons.length ? 'PROVISIONAL' : 'COMPLETE',
    reasons,
    notes,
    summary: {
      sales_count: saleIds.size,
      ...money({
        gross_sales: sum(sales, (i) => i.gross),
        discounts: sum(sales, (i) => i.discount),
        delivery_charges: sum(sales, (i) => i.delivery),
        exempt_sales: sum(georgia, (i) => i.exempt),
        taxable_sales: sum(georgia, (i) => i.taxable),
        total_sales: sum(georgia, (i) => i.exempt + i.taxable),
        returned_exempt: -sum(refunds, (i) => i.exempt),
        returned_taxable: -sum(refunds, (i) => i.taxable),
        corrected_exempt: -sum(corrections, (i) => i.exempt),
        corrected_taxable: -sum(corrections, (i) => i.taxable),
        tax_charged: charged,
        tax_refunded: -sum(refunds, (i) => i.tax),
        tax_corrected: -sum(corrections, (i) => i.tax),
        tax_kept_on_reversed: sum(keptOnReversed, (i) => i.tax),
        tax_returned_on_reversed: -sum(returnedOnReversed, (i) => i.tax),
        tax_collected: collected,
        state_tax_computed: stateComputed,
        local_tax_computed: localComputed,
        tax_without_rate: unrated,
        sales_tax_computed: computed,
        reversed_sale_tax: apart,
        excess_collected: Math.max(onSales - computed, 0),
        rounding_shortfall: Math.max(computed - onSales, 0),
        kept_deposit_tax: keptTax,
        adjustments: adjusted,
        use_tax_state: useState,
        use_tax_local: useLocal,
        estimated_due: due,
        late_refund_tax: -sum(late, (i) => i.tax),
        taxable_without_rate: uncheckedTaxable,
      }),
    },
    jurisdictions: rows.map((r) => ({
      scope: r.scope, state: r.state, county_code: r.county_code, state_rate: r.state_rate, local_rate: r.local_rate, locations: [...r.names].sort(),
      ...money({
        gross_sales: r.sales.gross, discounts: r.sales.discount, delivery_charges: r.sales.delivery,
        exempt_sales: r.sales.exempt + r.deducted.exempt, taxable_sales: r.sales.taxable + r.deducted.taxable,
        tax_charged: r.sales.tax, tax_deducted: -r.deducted.tax, tax_collected: r.sales.tax + r.deducted.tax,
      }),
      local_tax_computed: r.computed_local === undefined ? null : out(r.computed_local),
    })),
    use_tax_lines: [...useLines.values()].sort((a, b) => `${a.reason_code}|${a.county_code}`.localeCompare(`${b.reason_code}|${b.county_code}`))
      .map((u) => ({ ...u, state_tax: out(u.state_tax), local_tax: out(u.local_tax) })),
    deposits: {
      held: held.map((h) => ({ ...h, amount: out(h.amount) })),
      refundable: out(sum(held.filter((h) => h.terms === 'REFUNDABLE'), (h) => h.amount)),
      non_refundable: out(sum(held.filter((h) => h.terms === 'NON_REFUNDABLE'), (h) => h.amount)),
      terms_not_recorded: out(sum(held.filter((h) => !h.terms), (h) => h.amount)),
      kept: kept.map((k) => ({ sale_id: k.sale_id, forfeited_on: k.forfeited_on, amount: k.amount, terms: k.terms, tax_review: k.tax_review, tax_noted: k.tax_adjustment })),
    },
    left_out: {
      reopened: open.map((s) => ({ sale_id: s.id, sale_date: s.sale_date, status: s.status, total: s.total, tax_total: s.tax_total })),
      late_refunds: late.map(shownItem),
      already_reported: reported.map(shownItem),
    },
    items: items.map(shownItem),
    customer_money: owedHere.map((o) => ({ sale_id: o.sale_id, status: o.status, date: o.day, amount: out(o.amount), reversed: o.reversed, tax_in_it: out(o.tax_in_it), tax_not_counted: out(o.tax_not_counted) })),
    // Not in any figure yet. Kept with a filing so that one added later is still noticed.
    unresolved: used.filter((u) => u.determination === 'UNDECIDED')
      .map((u) => ({ key: `use:${u.id}`, type: 'UNDECIDED_PURCHASE', sale_id: null, on: u.use_date, recorded_on: u.recorded_on }))
      .concat(kept.filter((k) => k.tax_review === 'PENDING')
        .map((k) => ({ key: `kept:${k.id}`, type: 'DEPOSIT_TO_REVIEW', sale_id: k.sale_id, on: k.forfeited_on, recorded_on: k.recorded_on }))),
  };
}

// Purchases whose use tax is not decided: their tax is in no figure, so a zero beside them is not a confirmed zero.
const undecidedPurchases = (figures) => (figures?.unresolved || []).filter((u) => u.type === 'UNDECIDED_PURCHASE').length;

const figuresHash = (figures) => crypto.createHash('sha256').update(stable(figures)).digest('hex');

// ─── what changed since a filing ────────────────────────────────────────
const SAME = ['on', 'scope', 'county_code', 'state_rate', 'local_rate', ...MONEY];
function difference(filed, now) {
  const before = new Map(filed.items.map((i) => [i.key, i]));
  const after = new Map(now.items.map((i) => [i.key, i]));
  const changes = [];
  for (const [key, a] of after) {
    const b = before.get(key);
    if (!b) changes.push({ change: 'ADDED', key, type: a.type, sale_id: a.sale_id, on: a.on, changed_on: a.recorded_on, before: null, after: a });
    else if (SAME.some((k) => b[k] !== a[k])) changes.push({ change: 'CHANGED', key, type: a.type, sale_id: a.sale_id, on: a.on, changed_on: null, before: b, after: a });
  }
  for (const [key, b] of before) {
    if (!after.has(key)) changes.push({ change: 'REMOVED', key, type: b.type, sale_id: b.sale_id, on: b.on, changed_on: null, before: b, after: null });
  }
  const was = new Map((filed.unresolved || []).map((u) => [u.key, u]));
  const is = new Map((now.unresolved || []).map((u) => [u.key, u]));
  const entry = (change, u, changedOn) => ({ change, key: u.key, type: u.type, sale_id: u.sale_id, on: u.on, changed_on: changedOn, before: null, after: null });
  for (const [key, u] of is) if (!was.has(key) && !before.has(key)) changes.push(entry('ADDED', u, u.recorded_on));
  for (const [key, u] of was) if (!is.has(key) && !after.has(key)) changes.push(entry('RESOLVED', u, null));
  return changes;
}

// When something that was filed is no longer there: the day it was taken back.
async function whenRemoved(q, changes) {
  const find = {
    sale: 'SELECT reopened_at AS at FROM sales WHERE id = $1',
    correction: 'SELECT created_at AS at FROM sale_return_reversals WHERE return_id = $1',
    held: 'SELECT created_at AS at FROM sale_return_reversals WHERE return_id = $1',
    reversed: 'SELECT voided_at AS at FROM payments WHERE id = $1',
    late: 'SELECT voided_at AS at FROM payments WHERE id = $1',
    refund: 'SELECT voided_at AS at FROM payments WHERE id = $1',
    kept: 'SELECT created_at AS at FROM deposit_forfeiture_reversals WHERE forfeiture_id = $1',
    adjustment: 'SELECT created_at AS at FROM finance_entries WHERE reverses_id = $1',
    use: 'SELECT reversed_at AS at FROM use_tax_items WHERE id = $1',
  };
  for (const c of changes.filter((x) => x.change === 'REMOVED')) {
    const [kind, id] = c.key.split(':');
    if (!find[kind]) continue;
    const [row] = await rowsOf(q, `SELECT ${LOCAL('at')} AS day FROM (${find[kind]}) f`, [Number(id)]);
    c.changed_on = row ? row.day : null;
  }
  return changes;
}

module.exports = { load, compute, difference, whenRemoved, figuresHash, monthEnd, dueDate, weekendRoll, monthsIn, placeOf, owedBack, undecidedPurchases };
