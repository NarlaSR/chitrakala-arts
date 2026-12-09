'use strict';
// ARCH-INV-11: money, allocation and landed-cost calculations (pure, no database). All figures are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const { toMinor, fromMinor, toUsdMinor, toRate } = require('../invoicing/money');
const { allocate, distribute, perSetSplit } = require('../invoicing/allocation');
const { computeLandedCost, engineLines, componentsBasis } = require('../invoicing/landedCost');
const M = require('../invoicing/invoiceModel');
const { renderInvoicePdf } = require('../invoicing/pdf');
const { isCountry, COUNTRY_NAMES, COUNTRY_CODES } = require('../invoicing/countries');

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
  return { lines, costing: { purchase_currency: 'INR', purchase_inr_per_usd: '80', components_verified_basis: componentsBasis(lines) }, expenses: [freight, customs, paid] };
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

// ---- corrections after the independent review ----------------------------------------------------------------------

// A synthetic courier shipment shaped like the historical case: 1 parcel, 8 merchandise pieces declared on the courier's
// proforma, 11 verified physical pieces over 7 saleable artworks (2 + 2 + 3 + 1 + 1 + 1 + 1). All values synthetic.
function courierCase() {
  const lines = [line(11, 1, 2), line(12, 1, 2), line(13, 1, 3), line(14, 1, 1), line(15, 1, 1), line(16, 1, 1), line(17, 1, 1)]
    .map((l) => ({ ...l, purchase_unit_cost: '100.00' }));
  return {
    lines,
    costing: { purchase_currency: 'INR', purchase_inr_per_usd: '80', package_count: 1, declared_merchandise_quantity: 8, components_verified_basis: componentsBasis(lines) },
    expenses: [],
  };
}

test('quantities: parcels, declared merchandise, verified pieces and saleable sets are four separate numbers', () => {
  const r = computeLandedCost(courierCase());
  assert.deepEqual(
    [r.quantities.package_count, r.quantities.declared_merchandise_quantity, r.quantities.components, r.quantities.saleable_sets],
    [1, 8, 11, 7],
  );
  assert.equal(r.quantities.components_verified, true);
  // the difference is a documentation exception, never missing inventory, and nothing is overwritten
  assert.equal(r.statuses.quantities, 'EXCEPTION');
  assert.equal(r.statuses.financial, 'RECONCILED');
  assert.equal(r.status, 'INCOMPLETE');
  const w = r.warnings.find((x) => x.code === 'DECLARED_QUANTITY_DIFFERS');
  assert.match(w.message, /declare 8 merchandise pieces; the verified physical pieces are 11\. This is not treated as missing inventory/);
  // the parcel count is never compared with pieces
  assert.equal(r.warnings.some((x) => /parcel|package/i.test(x.message)), false);
});

test('quantities: equal declared and verified counts reconcile; a later change makes the verification lapse', () => {
  const c = courierCase();
  c.costing.declared_merchandise_quantity = 11;
  let r = computeLandedCost(c);
  assert.equal(r.statuses.quantities, 'RECONCILED');
  assert.equal(r.status, 'RECONCILED');
  c.lines[0].components_per_set = 3; // a piece count changed after it was verified
  r = computeLandedCost(c);
  assert.equal(r.quantities.components_verified, false);
  assert.equal(r.statuses.quantities, 'INCOMPLETE');
  assert.match(r.warnings.find((x) => x.code === 'COMPONENTS_NOT_VERIFIED').message, /changed after they were verified/);
  const unverified = courierCase();
  unverified.costing.components_verified_basis = null;
  assert.equal(computeLandedCost(unverified).statuses.quantities, 'INCOMPLETE');
});

test('incomplete sets: no cost per set is shown for their line; the money spent stays in the line total', () => {
  const c = reconciledCase();
  c.lines[3].incomplete_sets = 1;
  c.lines[3].missing_components = 1;
  const r = computeLandedCost(c);
  const l = r.lines[3];
  assert.equal(l.per_set, null);
  assert.equal(l.per_set_usd, null);
  assert.match(l.per_set_withheld, /1 incomplete set/);
  assert.deepEqual(l.line_total, { INR: '2300.00', USD: '4.00' }); // 1500 purchase + 800 freight, and USD 4 customs: preserved
  assert.equal(r.statuses.sets, 'INCOMPLETE');
  assert.equal(r.statuses.financial, 'RECONCILED');
  assert.equal(r.status, 'INCOMPLETE');
  assert.deepEqual(r.totals.landed, { INR: '7400.00', USD: '10.00' });
});

test('an allocation is never counted in a currency other than the one it was made in', () => {
  const c = reconciledCase();
  c.expenses[0].currency = 'USD'; // INR 1400 freight allocation, expense now says USD
  const r = computeLandedCost(c);
  assert.deepEqual(r.totals.freight, {});
  assert.equal(r.expenses[0].state, 'STALE');
  assert.equal(r.statuses.financial, 'INCOMPLETE');
  assert.equal(r.lines.some((l) => l.allocated_freight.USD), false);
});

const draftInvoice = (extra = {}) => ({
  invoice_number: 'SYN-1', issue_date: '2030-01-01', currency: 'INR', revision: 0, issuer_type: 'BUYER_PREPARED', intended_use: 'INTERNAL_RECORD',
  header: { seller: { name: 'Synthetic Seller' }, buyer: { name: 'Synthetic Buyer' }, charges: {} }, ...extra,
});
const invoiceLine = (extra = {}) => ({ description: 'Synthetic panel', quantity: 1, unit_value: '100.00', line_total: '100.00', components_per_set: 1, total_components: 1, ...extra });
const check = (invoice, lines = [invoiceLine()]) => M.checkInvoice({ invoice, lines, shipment: { status: 'CLOSED' }, manifest: [], costing: {}, expenses: [], today: '2030-06-01' });

test('provenance: customs use needs the supplier\'s authorization, with its reference', () => {
  let r = check(draftInvoice({ intended_use: 'CUSTOMS' }));
  assert.ok(r.blockers.some((b) => b.code === 'CUSTOMS_NEEDS_SUPPLIER_AUTHORIZATION'));
  r = check(draftInvoice({ issuer_type: 'SUPPLIER_AUTHORIZED' }));
  assert.ok(r.blockers.some((b) => b.code === 'MISSING_SUPPLIER_AUTHORIZATION'));
  r = check(draftInvoice({ issuer_type: 'SUPPLIER_AUTHORIZED', supplier_approval_reference: 'SYN-AUTH-1' }));
  assert.deepEqual(r.blockers, []);
  // a revision's issuer follows from its type and cannot be chosen freely
  assert.equal(M.readIssuer({ issuer_type: 'SUPPLIER_AUTHORIZED', revision_type: 'INTERNAL_CORRECTION' }, { revision: 1 }).issuer_type, 'BUYER_PREPARED');
  assert.equal(M.readIssuer({ revision_type: 'SUPPLIER_AMENDMENT' }, { revision: 1 }).issuer_type, 'SUPPLIER_AUTHORIZED');
});

test('customs details: a notice on an internal record, a blocker for customs use; HS codes are never guessed', () => {
  let r = check(draftInvoice());
  assert.deepEqual(r.blockers, []);
  assert.match(r.notices.find((n) => n.code === 'CUSTOMS_DETAILS_MISSING').message, /HS \/ HTS code on line 1; country of origin on line 1; number of shipping packages; gross weight; delivery terms/);
  const customs = draftInvoice({ issuer_type: 'SUPPLIER_AUTHORIZED', supplier_approval_reference: 'SYN-AUTH-1', intended_use: 'CUSTOMS' });
  r = check(customs);
  assert.ok(r.blockers.some((b) => b.code === 'CUSTOMS_DETAILS_MISSING'));
  customs.header = { ...customs.header, packages: 1, gross_weight: '12.5', gross_weight_unit: 'kg', incoterms: 'DAP' };
  // for customs use the line must be the shipment's, with its pieces verified
  const manifest = [{ shipment_item_id: 1, title: 'Synthetic', quantity: 1, components_per_set: 1, incomplete_sets: 0, missing_components: 0 }];
  r = M.checkInvoice({ invoice: customs, lines: [invoiceLine({ shipment_item_id: 1, hs_code: '9701.10', country_of_origin: 'India' })], shipment: { status: 'CLOSED' }, manifest, costing: { components_verified_basis: componentsBasis(manifest) }, expenses: [], today: '2030-06-01' });
  assert.deepEqual(r.blockers, []);
  assert.deepEqual(r.notices, []);
  for (const bad of ['paintings', '97', '9701.10.00.00.1', '9701-10']) {
    assert.throws(() => M.cleanLines([{ description: 'x', hs_code: bad }], []), /6 to 10 digits/);
  }
  assert.equal(M.cleanLines([{ description: 'x', hs_code: '9701.10.00' }], [])[0].hs_code, '9701.10.00');
  // nothing customs-related is prefilled from the artwork or its category
  const pre = M.prefill({ settings: {}, shipment: { status: 'CLOSED' }, manifest: [{ shipment_item_id: 1, title: 'Synthetic', quantity: 1, components_per_set: 1 }], costing: { purchase_currency: 'INR', package_count: 1, gross_weight: '12.500', gross_weight_unit: 'kg' }, currency: 'INR' });
  assert.deepEqual([pre.lines[0].hs_code, pre.lines[0].country_of_origin, pre.header.incoterms], [null, null, null]);
  assert.deepEqual([pre.header.packages, pre.header.gross_weight, pre.header.gross_weight_unit], [1, '12.5', 'kg']);
});

test('PDF: a buyer-prepared record says so; a supplier-authorized invoice states its reference; HS and origin are printed', () => {
  const model = (extra) => ({
    invoice_number: 'SYN-1', issue_date: '2030-01-01', currency: 'INR', revision: 0, header: { buyer: { name: 'Synthetic Buyer' }, charges: {}, packages: 1, gross_weight: '12.5', gross_weight_unit: 'kg', incoterms: 'DAP', incoterms_place: 'Synthetic City' },
    lines: [invoiceLine({ hs_code: '9701.10', country_of_origin: 'India' })], totals: { merchandise: '100.00', charges: {}, total: '100.00', sets: 1, pieces: 1 }, ...extra,
  });
  // PDF text strings escape parentheses
  const buyer = renderInvoicePdf(model({ issuer_type: 'BUYER_PREPARED' })).toString('latin1').replace(/\\([()])/g, '$1');
  for (const part of ['BUYER-PREPARED RECORD - NOT ISSUED BY THE SELLER', 'Prepared by the buyer, Synthetic Buyer, as an internal record', 'not a customs or shipping document', 'Prepared by (buyer)', 'HS 9701.10', 'Origin: India', 'DAP Synthetic City (Incoterms 2020)', '12.5 kg']) {
    assert.ok(buyer.includes(part), part);
  }
  const supplier = renderInvoicePdf(model({ issuer_type: 'SUPPLIER_AUTHORIZED', supplier_approval_reference: 'SYN-AUTH-1' })).toString('latin1');
  assert.ok(supplier.includes("Issued with the seller's authorization. Authorization reference: SYN-AUTH-1."));
  assert.ok(!supplier.includes('BUYER-PREPARED'));
});

// ---------------------------------------------------------------- D1: printable text and structured country of origin

const party = (p) => ({ name: `${p}a`, trade_name: `${p}b`, address_lines: [`${p}c`, `${p}d`], country: `${p}e`, tax_id: `${p}f`, contact: `${p}g` });
const fullInvoice = () => ({
  invoice_number: 'NUM1', issue_date: '2030-01-01', currency: 'INR', revision: 0, issuer_type: 'SUPPLIER_AUTHORIZED', intended_use: 'INTERNAL_RECORD', supplier_approval_reference: 'REF1',
  header: {
    seller: party('S'), buyer: party('B'), consignee: party('C'), ship_to: party('T'), importer_of_record: party('I'),
    shipment: { reference: 'H1', carrier: 'H2', tracking: 'H3', shipment_date: 'H4', delivery_date: 'H5', origin: 'H6', destination: 'H7' },
    payment_terms: 'PAY1', packages: 1, gross_weight: '1', gross_weight_unit: 'kg', incoterms: 'DAP', incoterms_place: 'PLACE1',
    charges: { other: '1.00' }, other_charges_label: 'LABEL1', notes: 'NOTE1', signatory: { name: 'SIG1', title: 'SIG2', date: 'SIG3' },
  },
});
const fullLine = () => invoiceLine({ description: 'DESC1', sku: 'SKU1', size_label: 'SIZE1', hs_code: 'HS1', country_of_origin: 'ORIG1', unresolved: true, unresolved_note: 'OPEN1' });
const fullModel = (invoice, lines, notes = []) => ({
  ...invoice, lines, shipment_departed: false, condition: { completeness: 'NOT_VERIFIED', verified: false, counts: null, notes },
  totals: { merchandise: '100.00', charges: invoice.header.charges, total: '101.00', sets: 1, pieces: 1 },
});
// Every text field an administrator or a record can fill, as [path] into { invoice, lines, notes }.
function textFields(data) {
  const out = [];
  const walk = (value, at) => {
    if (typeof value === 'string') out.push(at);
    else if (value && typeof value === 'object') Object.entries(value).forEach(([k, v]) => walk(v, [...at, k]));
  };
  walk(data, []);
  const fixed = /(^|\.)(issuer_type|intended_use|currency|gross_weight|gross_weight_unit|incoterms|presentation|unit_value|line_total|other)$|^invoice\.header\.charges|^invoice\.issue_date$/;
  return out.filter((p) => !fixed.test(p.join('.')));
}
const withText = (data, at, extra) => {
  const copy = structuredClone(data);
  let node = copy;
  for (const k of at.slice(0, -1)) node = node[k];
  node[at[at.length - 1]] += extra;
  return copy;
};
// The text an embedded-font run stands for, as the PDF records it.
const actualText = (pdf) => [...pdf.toString('latin1').matchAll(/\/ActualText <FEFF([0-9A-F]*)>/g)].map((m) => Buffer.from(m[1], 'hex').swap16().toString('utf16le'));
const allFields = () => ({ invoice: fullInvoice(), lines: [fullLine()], notes: [{ line_no: 1, description: 'COND1', text: 'COND2' }] });
const render = (data, options) => renderInvoicePdf(fullModel(data.invoice, data.lines, data.notes), options);

test('D1: Hindi is preserved in every printable field', () => {
  const data = allFields();
  const fields = textFields(data);
  assert.ok(fields.length > 50, `${fields.length} fields`);
  for (const at of fields) {
    const name = at.join('.');
    const hindi = withText(data, at, ' हिन्दी');
    assert.ok(actualText(render(hindi)).some((t) => t.includes('हिन्दी')), `${name} prints the Hindi text`);
    assert.ok(!check(hindi.invoice, hindi.lines).blockers.some((b) => b.code === 'UNPRINTABLE_CHARACTERS'), name);
  }
});

test('D1: every printable field is checked, and no final PDF can be produced with a character it would lose', () => {
  const data = allFields();
  const good = render(data).toString('latin1');
  for (const at of textFields(data)) {
    const name = at.join('.');
    assert.ok(good.includes(at.reduce((node, k) => node[k], data)), `${name} is printed`);
    const bad = withText(data, at, 'క'); // Telugu: no font for it
    assert.throws(() => render(bad), { name: 'UnprintableTextError' }, name);
    if (at[0] !== 'notes') {
      const blocker = check(bad.invoice, bad.lines).blockers.find((b) => b.code === 'UNPRINTABLE_CHARACTERS');
      assert.ok(blocker, `${name} is reported`);
      assert.match(blocker.message, /క \(U\+0C15\)/, name);
    }
  }
  // a condition note comes from the packing record
  const manifest = [{ shipment_item_id: 1, title: 'Synthetic', quantity: 1, components_per_set: 2, incomplete_sets: 1, missing_components: 1, condition_note: 'విరిగింది' }];
  const r = M.checkInvoice({ invoice: draftInvoice(), lines: [invoiceLine({ shipment_item_id: 1 })], shipment: { status: 'CLOSED' }, manifest, costing: {}, expenses: [], today: '2030-06-01' });
  assert.match(r.blockers.find((b) => b.code === 'UNPRINTABLE_CHARACTERS').message, /condition note \(packing record, section 2\)/);
  // the summary description replaces the lines
  const summary = fullInvoice();
  summary.header.presentation = 'AGGREGATED';
  summary.header.aggregate_description = 'SUMMARY క';
  assert.match(check(summary, [fullLine()]).blockers.find((b) => b.code === 'UNPRINTABLE_CHARACTERS').message, /aggregate description/);
});

test('D1: international text is preserved; the same invoice always gives the same bytes', () => {
  const data = allFields();
  data.invoice.header.notes = 'Crème brûlée, Zürich, señor, Straße, Škoda – €5';
  const western = render(data).toString('latin1');
  assert.ok(western.includes('Crème brûlée, Zürich, señor, Straße, \x8Akoda \x96 \x805'));
  assert.ok(!western.includes('/Type0'), 'Western European text needs no embedded font');
  for (const text of ['कीमत ₹500 है।', 'क्षत्रज्ञ श्री र्क ड़ ऑ', 'Łódź', 'Ελληνικά', 'Москва', 'Tiếng Việt', '₹']) {
    data.invoice.header.notes = text;
    assert.deepEqual(check(data.invoice, [invoiceLine()]).blockers, [], text);
    const pdf = render(data);
    const shown = actualText(pdf).join(' ');
    for (const word of text.split(' ').filter((w) => /[^\x20-\xFF]/.test(w))) assert.ok(shown.includes(word), `${text}: ${word}`);
    assert.ok(pdf.toString('latin1').includes('/Subtype /CIDFontType2'), text);
    assert.ok(!pdf.toString('latin1').includes('(?) Tj'), text);
    assert.deepEqual(render(structuredClone(data)), pdf, `${text}: deterministic`);
  }
  // Hindi in the invoice number reaches the document title too
  data.invoice.invoice_number = 'चित्र-1';
  assert.ok(render(data).toString('latin1').includes(`/Title <FEFF${Buffer.from('Commercial Invoice चित्र-1', 'utf16le').swap16().toString('hex').toUpperCase()}>`));
});

test('D1: other scripts, emoji and invisible direction controls are refused; a draft preview shows their codes', () => {
  const data = allFields();
  for (const text of ['తెలుగు', 'தமிழ்', 'ಕನ್ನಡ', 'বাংলা', 'العربية', 'עברית', '中文', '🎨', 'abc\u202Edef', 'a\u200Bb', 'x\u0007y']) {
    data.invoice.header.notes = text;
    assert.ok(check(data.invoice, [invoiceLine()]).blockers.some((b) => b.code === 'UNPRINTABLE_CHARACTERS'), text);
    assert.throws(() => render(data), { name: 'UnprintableTextError' }, text);
  }
  data.invoice.header.notes = 'క';
  const preview = render(data, { draft: true }).toString('latin1');
  assert.ok(preview.includes('([U+0C15]) Tj'));
  assert.ok(!preview.includes('(?) Tj'));
});

test('D1: for customs use the country of origin must be a recognised country', () => {
  assert.equal(COUNTRY_CODES.length, 249);
  assert.equal(new Set(COUNTRY_CODES).size, 249);
  assert.equal(COUNTRY_NAMES.filter((n) => !isCountry(n) || /^[A-Z]{2}$/.test(n)).length, 0, 'the runtime knows a name for every code');
  for (const ok of ['India', 'india ', 'IN', 'United States', 'USA', 'United Kingdom', 'Côte d’Ivoire', 'Bosnia and Herzegovina', 'Saint Lucia', 'Turkey', 'Vietnam']) assert.ok(isCountry(ok), ok);
  for (const bad of ['', 'in', 'ZZ', 'Made in India', 'Synthetic Country', 'Asia', 'भारत', 'I?dia', '????']) assert.ok(!isCountry(bad), bad);
  const customs = draftInvoice({ issuer_type: 'SUPPLIER_AUTHORIZED', supplier_approval_reference: 'SYN-AUTH-1', intended_use: 'CUSTOMS' });
  customs.header = { ...customs.header, packages: 1, gross_weight: '1', gross_weight_unit: 'kg', incoterms: 'DAP' };
  const lines = [invoiceLine({ hs_code: '970110', country_of_origin: 'India' }), invoiceLine({ hs_code: '970110', country_of_origin: 'Handmade' })];
  assert.match(check(customs, lines).blockers.find((b) => b.code === 'ORIGIN_NOT_RECOGNISED').message, /line 2 \("Handmade"\)/);
  assert.ok(!check(draftInvoice(), lines).blockers.some((b) => b.code === 'ORIGIN_NOT_RECOGNISED'), 'an internal record may keep free text');
});

// ---------------------------------------------------------------- B1-B5: manifest coverage, labels, customs rules (no database)

test('UK is accepted as the common short name of the United Kingdom; other lowercase codes are still refused', () => {
  for (const ok of ['UK', 'U.K.', ' UK ']) assert.ok(isCountry(ok), ok);
  assert.ok(isCountry('UK') && isCountry('United Kingdom') && isCountry('GB'));
  for (const bad of ['uk', 'uk ', 'gb', 'Uk', 'UKK']) assert.ok(!isCountry(bad), bad);
});

const shipLine = (id, quantity, extra = {}) => ({ shipment_item_id: id, title: `Synthetic ${id}`, quantity, components_per_set: 1, incomplete_sets: 0, missing_components: 0, ...extra });
const invLine = (id, quantity) => invoiceLine({ shipment_item_id: id, quantity, total_components: quantity, line_total: String(100 * quantity) });
const customsInvoice = () => {
  const i = draftInvoice({ issuer_type: 'SUPPLIER_AUTHORIZED', supplier_approval_reference: 'SYN-AUTH-1', intended_use: 'CUSTOMS' });
  i.header = { ...i.header, packages: 1, gross_weight: '1', gross_weight_unit: 'kg', incoterms: 'DAP' };
  return i;
};
const customsCheck = (invoice, lines, manifest, extra = {}) => M.checkInvoice({
  invoice, lines: lines.map((l) => ({ hs_code: '970110', country_of_origin: 'India', ...l })), shipment: { status: 'CLOSED' }, manifest,
  costing: { components_verified_basis: componentsBasis(manifest) }, expenses: [], today: '2030-06-01', ...extra,
});

test('B1: a customs invoice must match the manifest: extra, stale, missing and short lines are all refused', () => {
  const manifest = [shipLine(1, 2), shipLine(2, 1)];
  const codesOf = (r) => r.blockers.map((b) => b.code);
  assert.deepEqual(codesOf(customsCheck(customsInvoice(), [invLine(1, 2), invLine(2, 1)], manifest)), []);
  for (const [name, lines, message] of [
    ['a line for an item no longer on the shipment', [invLine(1, 2), invLine(2, 1), invLine(9, 1)], /invoice line 3 is not on the shipment/],
    ['a missing item', [invLine(1, 2)], /shipment line 2 \(.*Synthetic 2\)/],
    ['a short quantity', [invLine(1, 1), invLine(2, 1)], /shipment line 1 \(.*Synthetic 1\)/],
    ['a surplus quantity', [invLine(1, 2), invLine(2, 3)], /shipment line 2 \(.*Synthetic 2\)/],
  ]) {
    const r = customsCheck(customsInvoice(), lines, manifest);
    assert.deepEqual(codesOf(r), ['QUANTITY_DIFFERS_FROM_SHIPMENT'], name);
    assert.match(r.blockers[0].message, message, name);
  }
  // the same differences are only a warning on an internal record
  const internal = M.checkInvoice({ invoice: draftInvoice(), lines: [invLine(1, 2), invLine(9, 1)], shipment: { status: 'CLOSED' }, manifest, costing: { components_verified_basis: componentsBasis(manifest) }, expenses: [], today: '2030-06-01' });
  assert.deepEqual(internal.blockers, []);
  assert.ok(internal.warnings.some((w) => w.code === 'QUANTITY_DIFFERS_FROM_SHIPMENT'));
});

test('B2: another customs invoice on the shipment blocks a customs draft, however the draft is described', () => {
  const manifest = [shipLine(1, 1)];
  const elsewhere = { invoice_number: 'SYN-OLD', status: 'VOID' };
  const r = customsCheck(customsInvoice(), [invLine(1, 1)], manifest, { customsElsewhere: elsewhere });
  assert.deepEqual(r.blockers.map((b) => b.code), ['CUSTOMS_INVOICE_ALREADY_EXISTS']);
  assert.match(r.blockers[0].message, /SYN-OLD, void/);
  const reasoned = customsInvoice();
  reasoned.additional_reason = 'an additional invoice';
  assert.deepEqual(customsCheck(reasoned, [invLine(1, 1)], manifest, { customsElsewhere: elsewhere }).blockers.map((b) => b.code), ['CUSTOMS_INVOICE_ALREADY_EXISTS']);
  assert.deepEqual(M.checkInvoice({ invoice: draftInvoice(), lines: [invLine(1, 1)], shipment: { status: 'CLOSED' }, manifest, costing: { components_verified_basis: componentsBasis(manifest) }, expenses: [], today: '2030-06-01', customsElsewhere: elsewhere }).blockers, [], 'an internal record is not affected');
});

test('B3: coverage of the shipment is stated in full, in part, unmatched or differing', () => {
  const manifest = [shipLine(1, 2), shipLine(2, 1), shipLine(3, 1)];
  const cover = (lines) => M.coverageOf(lines, manifest);
  assert.deepEqual([cover([invLine(1, 2), invLine(2, 1), invLine(3, 1)]).state], ['FULL']);
  const part = cover([invLine(1, 1), invLine(2, 1)]);
  assert.deepEqual([part.state, part.lines_total, part.lines_full, part.lines_part, part.sets_total, part.sets_covered], ['PARTIAL', 3, 1, 1, 4, 2]);
  assert.equal(cover([invLine(1, 2), invLine(2, 1), invLine(3, 1), invLine(3, 1)]).state, 'DIFFERS');
  const loose = cover([invoiceLine({ quantity: 4 })]);
  assert.deepEqual([loose.state, loose.unmatched_lines], ['NOT_ESTABLISHED', 1]);
});

test('B3: the PDF of an internal record carries the labels in the body and the footer of every page; customs does not', () => {
  const model = (extra = {}) => ({
    invoice_number: 'SYN-1', issue_date: '2030-01-01', currency: 'INR', revision: 0, issuer_type: 'BUYER_PREPARED', intended_use: 'INTERNAL_RECORD',
    header: { buyer: { name: 'Synthetic Buyer' }, charges: {} }, lines: Array.from({ length: 40 }, (_, i) => invoiceLine({ description: `Item ${i + 1}` })),
    totals: { merchandise: '4000.00', charges: {}, total: '4000.00', sets: 40, pieces: 40 }, ...extra,
  });
  const read = (pdf) => pdf.toString('latin1').replace(/\\([()])/g, '$1');
  const pages = (text) => (text.match(/\/Type \/Page\b/g) || []).length;
  const full = read(renderInvoicePdf(model({ coverage: { state: 'FULL' } })));
  assert.ok(pages(full) >= 2, 'a multi-page document');
  const dash = '\x97';
  const internal = `INTERNAL RECORD ${dash} NOT FOR CUSTOMS USE`;
  assert.ok(full.split(internal).length - 1 >= pages(full) + 1, 'once in the body and on every page');
  assert.ok(!full.includes('PARTIAL RECORD'));
  const partial = read(renderInvoicePdf(model({ coverage: { state: 'PARTIAL', lines_total: 5, lines_full: 2, lines_part: 1, sets_total: 9, sets_covered: 4, sets_extra: 0, unmatched_lines: 0 } })));
  assert.ok(partial.split(`PARTIAL RECORD ${dash} DOES NOT COVER THE COMPLETE SHIPMENT`).length - 1 >= pages(partial) + 1);
  assert.ok(partial.includes('Covers 2 of 5 shipment line(s) in full, 1 in part; 4 of 9 artworks / sets of the shipment.'));
  const customs = read(renderInvoicePdf(model({ intended_use: 'CUSTOMS', issuer_type: 'SUPPLIER_AUTHORIZED', supplier_approval_reference: 'SYN-AUTH-1' })));
  assert.ok(!customs.includes('INTERNAL RECORD') && !customs.includes('PARTIAL RECORD'));
});

test('B4: missing and damaged pieces are never counted as shipped; customs is blocked while they are recorded together', () => {
  const manifest = [shipLine(1, 2, { components_per_set: 3, incomplete_sets: 1, missing_components: 1, condition_note: 'synthetic' })];
  const r = customsCheck(customsInvoice(), [invoiceLine({ shipment_item_id: 1, quantity: 2, total_components: 6, components_per_set: 3, line_total: '200.00' })], manifest);
  assert.deepEqual(r.blockers.map((b) => b.code), ['SET_CONDITION_NOT_SEPARABLE']);
  const clear = [shipLine(1, 2, { components_per_set: 3 })];
  assert.deepEqual(customsCheck(customsInvoice(), [invoiceLine({ shipment_item_id: 1, quantity: 2, total_components: 6, components_per_set: 3, line_total: '200.00' })], clear).blockers, []);
  // ambiguous: sets marked incomplete with no piece count, or pieces missing with no set marked
  for (const bad of [{ incomplete_sets: 1, missing_components: 0 }, { incomplete_sets: 0, missing_components: 2 }]) {
    const m = [shipLine(1, 2, { components_per_set: 3, ...bad })];
    assert.ok(customsCheck(customsInvoice(), [invoiceLine({ shipment_item_id: 1, quantity: 2, total_components: 6, components_per_set: 3, line_total: '200.00' })], m).blockers.some((b) => b.code === 'SET_RECORD_INCONSISTENT'), JSON.stringify(bad));
  }
});

test('B5: only damage recorded before a unit was first made available counts, and it needs an explicit verification', () => {
  const base = shipLine(1, 2);
  const basis = (l) => componentsBasis([l]);
  assert.notEqual(basis(base), basis({ ...base, receipt_damage_units: 1, receipt_damage_marker: 7 }), 'verification given before the damage lapses');
  assert.equal(basis(base), basis({ ...base, damaged_units: 2 }), 'damage after the unit was made available does not touch it');
  const facts = [{ ...base, receipt_damage_units: 1, receipt_damage_marker: 7 }];
  const unverified = customsCheck(customsInvoice(), [invLine(1, 2)], facts, { costing: {} });
  assert.deepEqual(unverified.blockers.map((b) => b.code), ['SETS_NOT_VERIFIED']);
  assert.match(unverified.blockers[0].message, /damage after arrival on shipment line 1/);
  const verified = customsCheck(customsInvoice(), [invLine(1, 2)], facts);
  assert.deepEqual([verified.blockers, verified.notices.map((n) => n.code)], [[], ['RECEIPT_DAMAGE_RECORDED']]);
  // storage damage alone is information, never a blocker, a warning or a statement about shipping
  const stored = customsCheck(customsInvoice(), [invLine(1, 2)], [{ ...base, damaged_units: 1 }]);
  assert.deepEqual([stored.blockers, stored.warnings, stored.notices], [[], [], []]);
});
