'use strict';
// ARCH-INV-11: money, allocation and landed-cost calculations (pure, no database). All figures are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const { toMinor, fromMinor, toUsdMinor, toRate } = require('../invoicing/money');
const { allocate, distribute, perSetSplit } = require('../invoicing/allocation');
const { computeLandedCost, engineLines } = require('../invoicing/landedCost');

// A mixed shipment: a 2-piece set, a 3-piece set, a single piece, and two sets of a 4-piece artwork.
const line = (id, quantity, pieces, extra = {}) => ({
  shipment_item_id: id, title: `Line ${id}`, sku: `SYN-${id}`, size_label: null, quantity,
  components_per_set: pieces, packed_weight: null, weight_unit: null, purchase_unit_cost: null,
  incomplete_sets: 0, missing_components: 0, ...extra,
});
const MIXED = () => [
  line(1, 1, 2, { packed_weight: '1.500', weight_unit: 'kg', purchase_unit_cost: '1000.00' }),
  line(2, 1, 3, { packed_weight: '500.000', weight_unit: 'g', purchase_unit_cost: '3000.00' }),
  line(3, 1, 1, { packed_weight: '1.000', weight_unit: 'kg', purchase_unit_cost: '500.00' }),
  line(4, 2, 4, { packed_weight: '2.000', weight_unit: 'kg', purchase_unit_cost: '750.00' }),
];
const amounts = (r) => r.lines.map((l) => l.amountMinor);
const sum = (a) => a.reduce((x, y) => x + y, 0);
const run = (method, amount = '1000.00', extra = {}) => allocate({ amountMinor: toMinor(amount), method, lines: engineLines(MIXED()), ...extra });

test('money: exact minor units; more than two decimals, negatives and text are refused', () => {
  assert.equal(toMinor('1234.5'), 123450);
  assert.equal(toMinor('0.07'), 7);
  assert.equal(toMinor(12.34), 1234);
  assert.equal(toMinor('12.340'), 1234);
  assert.equal(toMinor('12.345'), null);
  assert.equal(toMinor('-1'), null);
  assert.equal(toMinor('1,000'), null);
  assert.equal(toMinor(''), null);
  assert.equal(toMinor(null), null);
  assert.equal(fromMinor(123450), '1234.50');
  assert.equal(fromMinor(7), '0.07');
});

test('money: conversion to USD needs an explicit rate and rounds half up', () => {
  assert.equal(toUsdMinor(100000, 'INR', null), null);
  assert.equal(toUsdMinor(100000, 'INR', '0'), null);
  assert.equal(toRate('83.1234567'), null);
  assert.equal(toUsdMinor(100000, 'INR', '80'), 1250);
  assert.equal(toUsdMinor(100, 'INR', '80'), 1); // 1.25 cents -> 1
  assert.equal(toUsdMinor(120, 'INR', '80'), 2); // 1.50 cents -> 2
  assert.equal(toUsdMinor(5000, 'USD', null), 5000);
});

test('distribute: always adds up exactly, with a deterministic remainder', () => {
  assert.deepEqual(distribute(100, [1n, 1n, 1n]), [34, 33, 33]);
  assert.deepEqual(distribute(2, [1n, 1n, 1n]), [1, 1, 0]);
  for (const total of [1, 99, 100001, 6000001]) {
    assert.equal(sum(distribute(total, [2n, 3n, 1n, 8n])), total);
  }
  assert.deepEqual(perSetSplit(10000, 3), [{ amountMinor: 3334, sets: 1 }, { amountMinor: 3333, sets: 2 }]);
  assert.deepEqual(perSetSplit(9000, 3), [{ amountMinor: 3000, sets: 3 }]);
});

test('physical pieces: 2 + 3 + 1 + (2 sets x 4) = 14 pieces', () => {
  const r = run('PIECES', '1400.00');
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines.map((l) => l.basis), [2, 3, 1, 8]);
  assert.deepEqual(amounts(r), [20000, 30000, 10000, 80000]);
  assert.equal(r.unallocatedMinor, 0);
});

test('physical pieces: a line without a recorded piece count blocks the method (never assumed to be 1)', () => {
  const lines = MIXED();
  lines[2].components_per_set = null;
  const r = allocate({ amountMinor: 100000, method: 'PIECES', lines: engineLines(lines) });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'MISSING_COMPONENTS');
  assert.deepEqual(r.errors[0].itemIds, [3]);
});

test('weight: units are converted, and one missing weight blocks the whole allocation', () => {
  const r = run('WEIGHT', '1000.00');
  assert.deepEqual(r.lines.map((l) => l.basis), [1500, 500, 1000, 2000]); // grams
  assert.deepEqual(amounts(r), [30000, 10000, 20000, 40000]);
  const lines = MIXED();
  lines[1].packed_weight = null;
  const bad = allocate({ amountMinor: 100000, method: 'WEIGHT', lines: engineLines(lines) });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].code, 'MISSING_WEIGHT');
  assert.deepEqual(bad.errors[0].itemIds, [2]);
});

test('weight: kg, g and lb compare on one scale', () => {
  const lines = [line(1, 1, 1, { packed_weight: '1', weight_unit: 'lb' }), line(2, 1, 1, { packed_weight: '453.592', weight_unit: 'g' })];
  const r = allocate({ amountMinor: 100000, method: 'WEIGHT', lines: engineLines(lines) });
  assert.equal(sum(amounts(r)), 100000);
  assert.ok(Math.abs(amounts(r)[0] - amounts(r)[1]) <= 1);
});

test('saleable units: a set counts once however many pieces it has', () => {
  const r = run('UNITS', '1000.00');
  assert.deepEqual(r.lines.map((l) => l.basis), [1, 1, 1, 2]);
  assert.deepEqual(amounts(r), [20000, 20000, 20000, 40000]);
});

test('purchase value: in proportion to the line purchase totals; all values required', () => {
  const r = run('VALUE', '600.00'); // 1000 / 3000 / 500 / 1500
  assert.deepEqual(amounts(r), [10000, 30000, 5000, 15000]);
  const lines = MIXED();
  lines[0].purchase_unit_cost = null;
  const bad = allocate({ amountMinor: 60000, method: 'VALUE', lines: engineLines(lines) });
  assert.equal(bad.errors[0].code, 'MISSING_PURCHASE_VALUE');
});

test('manual: partial allocation is allowed and reported; over-allocation is refused', () => {
  const partial = run('MANUAL', '1000.00', { manual: { 1: 30000, 3: 20000 } });
  assert.equal(partial.ok, true);
  assert.deepEqual(amounts(partial), [30000, 0, 20000, 0]);
  assert.equal(partial.unallocatedMinor, 50000);
  const over = run('MANUAL', '1000.00', { manual: { 1: 60000, 3: 50000 } });
  assert.equal(over.errors[0].code, 'OVER_ALLOCATED');
  assert.equal(run('MANUAL', '1000.00', { manual: { 99: 1 } }).errors[0].code, 'UNKNOWN_LINE');
  assert.equal(run('MANUAL', '1000.00', { manual: { 1: -1 } }).errors[0].code, 'INVALID_AMOUNT');
});

test('override: one line is fixed by hand, the remainder follows the method', () => {
  const r = run('UNITS', '1000.00', { overrides: { 2: 10000 } });
  assert.deepEqual(amounts(r), [22500, 10000, 22500, 45000]);
  assert.deepEqual(r.lines.map((l) => l.isOverride), [false, true, false, false]);
});

test('subset: an expense can apply to selected lines only', () => {
  const r = run('UNITS', '300.00', { itemIds: [1, 4] });
  assert.deepEqual(r.lines.map((l) => l.itemId), [1, 4]);
  assert.deepEqual(amounts(r), [10000, 20000]);
});

test('rounding: every method reconciles to the exact amount', () => {
  for (const method of ['PIECES', 'WEIGHT', 'UNITS', 'VALUE']) {
    for (const amount of ['0.01', '100.00', '12345.67']) {
      const r = run(method, amount);
      assert.equal(sum(amounts(r)), toMinor(amount), `${method} ${amount}`);
    }
  }
});

// ---- landed cost -------------------------------------------------------------------------------------------------
const savedRun = (lines, expense, method, extra = {}) => {
  const r = allocate({ amountMinor: toMinor(expense.amount), method, lines: engineLines(lines), ...extra });
  return {
    method, expense_amount: expense.amount, currency: expense.currency, allocated_amount: fromMinor(r.allocatedMinor),
    created_at: '2030-01-02T00:00:00Z',
    lines: r.lines.map((x) => ({
      shipment_item_id: x.itemId, quantity: lines.find((l) => l.shipment_item_id === x.itemId).quantity,
      basis: x.basis, amount: fromMinor(x.amountMinor), is_override: x.isOverride,
    })),
  };
};
const expense = (id, category, amount, currency, extra = {}) => ({ id, category, amount, currency, treatment: 'SEPARATE', inr_per_usd: null, status: 'ACTIVE', allocation: null, ...extra });

function reconciledCase() {
  const lines = MIXED();
  const freight = expense(1, 'FREIGHT', '1400.00', 'INR', { inr_per_usd: '80' });
  freight.allocation = savedRun(lines, freight, 'PIECES');
  const customs = expense(2, 'CUSTOMS_DUTY', '10.00', 'USD');
  customs.allocation = savedRun(lines, customs, 'UNITS');
  const paid = expense(3, 'SUPPLIER_PURCHASE', '6000.00', 'INR');
  return { lines, costing: { purchase_currency: 'INR', purchase_inr_per_usd: '80' }, expenses: [freight, customs, paid] };
}

test('landed cost: purchase + allocated expenses, per currency, with a reconciled USD view', () => {
  const r = computeLandedCost(reconciledCase());
  assert.equal(r.status, 'RECONCILED');
  assert.deepEqual(r.totals.purchase, { INR: '6000.00' });
  assert.deepEqual(r.totals.freight, { INR: '1400.00' });
  assert.deepEqual(r.totals.other, { USD: '10.00' });
  assert.deepEqual(r.totals.landed, { INR: '7400.00', USD: '10.00' }); // never added together without conversion
  assert.equal(r.totals.landed_usd, '102.50'); // 6000/80 + 1400/80 + 10
  assert.equal(sum(r.lines.map((l) => toMinor(l.line_total_usd))), toMinor(r.totals.landed_usd));
  const twoSets = r.lines[3];
  assert.equal(twoSets.purchase_total, '1500.00');
  assert.deepEqual(twoSets.per_set.total.INR, [{ amount: '1150.00', sets: 2 }]); // (1500 + 800) / 2
  assert.deepEqual(twoSets.per_set.total.USD, [{ amount: '2.00', sets: 2 }]);
});

test('landed cost: an expense included in the supplier price is not added again', () => {
  const c = reconciledCase();
  c.expenses.push(expense(4, 'PACKAGING', '250.00', 'INR', { treatment: 'INCLUDED_IN_SUPPLIER_PRICE' }));
  const r = computeLandedCost(c);
  assert.equal(r.totals.landed.INR, '7400.00');
  assert.equal(r.expenses.find((e) => e.id === 4).state, 'INCLUDED_IN_PRICE');
  assert.equal(r.status, 'RECONCILED');
});

test('landed cost: an unconfirmed expense is not counted and keeps the summary incomplete', () => {
  const c = reconciledCase();
  c.expenses.push(expense(4, 'FREIGHT', '999.00', 'INR', { treatment: 'UNCONFIRMED' }));
  const r = computeLandedCost(c);
  assert.equal(r.totals.landed.INR, '7400.00');
  assert.equal(r.status, 'INCOMPLETE');
  assert.ok(r.warnings.some((w) => w.code === 'TREATMENT_UNCONFIRMED'));
});

test('landed cost: the supplier payment is a control total and is never added', () => {
  const c = reconciledCase();
  c.expenses[2].amount = '6500.00';
  const r = computeLandedCost(c);
  assert.equal(r.totals.landed.INR, '7400.00');
  assert.ok(r.warnings.some((w) => w.code === 'PURCHASE_TOTAL_MISMATCH'));
});

test('landed cost: missing rate, missing purchase value, unallocated expense and incomplete set are all reported', () => {
  const c = reconciledCase();
  c.costing.purchase_inr_per_usd = null;
  c.lines[0].purchase_unit_cost = null;
  c.lines[1].incomplete_sets = 1;
  c.expenses.push(expense(4, 'INSURANCE', '100.00', 'INR'));
  const r = computeLandedCost(c);
  const codes = r.warnings.map((w) => w.code);
  for (const code of ['MISSING_RATE', 'MISSING_PURCHASE_VALUES', 'EXPENSES_NOT_RECONCILED', 'INCOMPLETE_SETS']) assert.ok(codes.includes(code), code);
  assert.equal(r.status, 'INCOMPLETE');
  assert.equal(r.totals.landed_usd, null);
  assert.equal(r.lines[0].purchase_total, null);
  assert.equal(r.expenses.find((e) => e.id === 4).state, 'NOT_ALLOCATED');
});

test('landed cost: a saved allocation is marked out of date when its inputs change', () => {
  const c = reconciledCase();
  c.lines[0].components_per_set = 5;
  let r = computeLandedCost(c);
  assert.equal(r.expenses[0].state, 'STALE');
  assert.equal(r.expenses[1].state, 'ALLOCATED'); // by saleable units: pieces do not matter
  assert.equal(r.status, 'INCOMPLETE');
  const d = reconciledCase();
  d.expenses[1].amount = '11.00';
  r = computeLandedCost(d);
  assert.equal(r.expenses[1].state, 'STALE');
});

test('landed cost: partial manual allocation is flagged', () => {
  const c = reconciledCase();
  c.expenses[1].allocation = savedRun(c.lines, c.expenses[1], 'MANUAL', { manual: { 1: 400 } });
  const r = computeLandedCost(c);
  assert.equal(r.expenses[1].state, 'PARTIAL');
  assert.equal(r.expenses[1].unallocated, '6.00');
  assert.equal(r.status, 'INCOMPLETE');
});

test('landed cost: documented piece count that disagrees with the lines is a warning, not a correction', () => {
  const c = reconciledCase();
  c.costing.documented_component_count = 8;
  const r = computeLandedCost(c);
  const w = r.warnings.find((x) => x.code === 'COMPONENT_COUNT_MISMATCH');
  assert.match(w.message, /state 8 physical pieces; the lines add up to 14/);
});
