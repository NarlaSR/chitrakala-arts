'use strict';
// ARCH-POS-01 (POS-10): the landed cost arithmetic on its own (pure, no database). All figures are invented.
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeShipment } = require('../finance/costing');
const { signed, out } = require('../finance/amounts');

const line = (id, artwork, quantity, cost, extra = {}) => ({ shipment_item_id: id, artwork_id: artwork, artwork_size_id: null, title: `Synthetic ${artwork}`,
  size_label: null, quantity, purchase_unit_cost: cost, incomplete_sets: 0, missing_components: 0, ...extra });
const expense = (id, amount, currency, shares, extra = {}) => ({ id, category: 'FREIGHT', description: null, amount, currency, status: 'ACTIVE', treatment: 'SEPARATE',
  state: 'ALLOCATED', inr_per_usd: null, payment_date: null, allocation: { currency, lines: shares.map(([shipment_item_id, a]) => ({ shipment_item_id, amount: a })) }, ...extra });
const view = (lines, expenses = [], warnings = []) => ({ costing: { purchase_currency: 'INR', purchase_inr_per_usd: null }, lines, expenses, summary: { warnings } });
const unit = (id, artwork) => ({ id, artwork_id: artwork, artwork_size_id: null, status: 'AVAILABLE' });
const rate = (value) => ({ rate: value, date: '2025-01-01', source: 'synthetic' });
const run = (v, units, declaration) => computeShipment({ view: v, units, declaration: { rates: { PURCHASE: rate('83') }, all_costs_recorded: true, ...declaration } });
const cents = (value) => signed(value);

test('every converted component reaches the pieces to the cent, however awkward the division', () => {
  for (const quantity of [1, 3, 7, 11, 13]) {
    for (const [cost, fx] of [['100.00', '83.25'], ['0.01', '1'], ['999999.99', '83.123456'], ['33.33', '3']]) {
      const lines = [line(1, 'a', quantity, cost), line(2, 'b', 2, '7.77')];
      const units = [...Array(quantity).keys()].map((i) => unit(10 + i, 'a')).concat([unit(100, 'b'), unit(101, 'b')]);
      const got = computeShipment({ view: view(lines, [expense(5, '10.00', 'USD', [[1, '6.67'], [2, '3.33']])]), units,
        declaration: { rates: { PURCHASE: rate(fx) }, all_costs_recorded: true } });
      const components = got.components.reduce((a, c) => a + cents(c.usd), 0);
      assert.equal(got.pieces.reduce((a, p) => a + cents(p.amount), 0), components, `${quantity} at ${cost}/${fx}`);
      const mine = got.pieces.filter((p) => p.shipment_item_id === 1).map((p) => cents(p.amount));
      assert.ok(Math.max(...mine) - Math.min(...mine) <= 1, 'pieces of one line differ by at most a cent');
    }
  }
});

test('an unknown part makes the piece incomplete with no amount; what is known is shown apart', () => {
  const lines = [line(1, 'a', 2, '830.00')];
  const units = [unit(1, 'a'), unit(2, 'a')];
  const cases = {
    'no rate': [view(lines), { rates: {} }],
    'rate without a source': [view(lines), { rates: { PURCHASE: { rate: '83', date: '2025-01-01' } } }],
    'no purchase cost': [view([line(1, 'a', 2, null)]), {}],
    'treatment unconfirmed': [view(lines, [expense(5, '10.00', 'USD', [], { treatment: 'UNCONFIRMED' })]), {}],
    'not allocated': [view(lines, [expense(5, '10.00', 'USD', [], { state: 'NOT_ALLOCATED', allocation: null })]), {}],
    'stale allocation': [view(lines, [expense(5, '10.00', 'USD', [[1, '10.00']], { state: 'STALE' })]), {}],
    'partly allocated': [view(lines, [expense(5, '10.00', 'USD', [[1, '4.00']], { state: 'PARTIAL' })]), {}],
    'missing pieces': [view([line(1, 'a', 2, '830.00', { missing_components: 1 })]), {}],
  };
  for (const [name, [v, declaration]] of Object.entries(cases)) {
    const got = run(v, units, declaration);
    assert.deepEqual(got.pieces.map((p) => [p.cost_status, p.amount]), [['INCOMPLETE', null], ['INCOMPLETE', null]], name);
    assert.ok(got.pieces[0].reasons.length, `${name}: the reason is given`);
  }
  assert.deepEqual(run(view(lines, [expense(5, '10.00', 'USD', [[1, '4.00']], { state: 'PARTIAL' })]), units, {}).pieces.map((p) => p.known_amount), ['12.00', '12.00']);
});

test('an expense already in the supplier price, a void one and a supplier payment are not added again', () => {
  const lines = [line(1, 'a', 1, '830.00')];
  const got = run(view(lines, [
    expense(5, '10.00', 'USD', [[1, '10.00']], { treatment: 'INCLUDED_IN_SUPPLIER_PRICE' }),
    expense(6, '10.00', 'USD', [[1, '10.00']], { status: 'VOID', state: 'VOID' }),
    expense(7, '830.00', 'INR', [[1, '830.00']], { category: 'SUPPLIER_PURCHASE' }),
  ]), [unit(1, 'a')], {});
  assert.deepEqual([got.pieces[0].amount, got.components.length], ['10.00', 1]);
});

test('estimates are never presented as actual', () => {
  const v = view([line(1, 'a', 1, '830.00')], [], [{ code: 'PURCHASE_TOTAL_MISMATCH', message: 'synthetic mismatch' }]);
  assert.equal(run(v, [unit(1, 'a')], {}).pieces[0].cost_status, 'ESTIMATED');
  const plain = view([line(1, 'a', 1, '830.00')]);
  assert.equal(run(plain, [unit(1, 'a')], { estimated: true }).pieces[0].cost_status, 'ESTIMATED');
  assert.equal(run(plain, [unit(1, 'a')], { all_costs_recorded: false }).pieces[0].cost_status, 'ESTIMATED');
  assert.equal(run(plain, [unit(1, 'a')], {}).pieces[0].cost_status, 'COMPLETE');
});

test('pieces that cannot be matched to one line, or exceed it, are not given a guessed cost', () => {
  const twice = run(view([line(1, 'a', 1, '830.00'), line(2, 'a', 1, '1660.00')]), [unit(1, 'a'), unit(2, 'a')], {});
  assert.deepEqual([twice.pieces.length, twice.unmatched_units], [0, [1, 2]]);
  const extra = run(view([line(1, 'a', 1, '830.00')]), [unit(2, 'a'), unit(1, 'a'), unit(3, 'z')], {});
  assert.deepEqual(extra.pieces.map((p) => [p.unit_id, p.cost_status, p.amount]), [[1, 'COMPLETE', '10.00'], [2, 'INCOMPLETE', null]]);
  assert.deepEqual(extra.unmatched_units, [3]);
});

test('signed cents keep negative adjustments exact', () => {
  assert.deepEqual([signed('-0.01'), signed('12.30'), signed(null), signed('-'), out(-1), out(null)], [-1, 1230, null, null, '-0.01', null]);
});
