// ARCH-POS-14 (F-01, F-02, W-07, F-04): how Profit and Books word a figure that may be unknown, and the loss on cancelled
// shipments (API mocked; the figures are invented and only the wording and the shown amounts are under test).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { feeRow, lossRow, cancelledRow, shipmentAmounts, profitLabel, purchaseTaxRow } from '../pages/pos/financeShared';
import FinanceReport from '../pages/pos/FinanceReport';
import FinanceBooks from '../pages/pos/FinanceBooks';
import { RefundReport } from '../pages/pos/PosOwnerPage';

jest.mock('../services/api', () => ({ financeAPI: { report: jest.fn(), books: jest.fn(), choices: jest.fn(), reverseExpense: jest.fn() }, salesAPI: { refundReport: jest.fn() } }));
const { financeAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;

const fee = (over) => feeRow({ total: '0.00', actual: '0.00', estimated: '0.00', entries: 0, known: 0, missing: 0, missingRefunds: 0, ...over });
const loss = (over) => lossRow({ total: '0.00', known: 0, missing: 0, pieces: 0, recovered: false, ...over });
const shipment = (over) => ({ shipment_id: 1, reference: 'SYN', cancelled_on: '2026-12-01', paid: '0.00', recovered: '0.00', not_recovered: '0.00', without_rate: 0, unconfirmed: 0, exchange_gain: '0.00', ...over });

test('fees: none to count, unknown, partly known, confirmed zero and positive each read differently', () => {
  expect(fee({})).toEqual({ label: 'Processing fees', value: '$0.00', note: 'No payments or refunds in this period' });
  expect(fee({ entries: 20, missing: 20, missingRefunds: 2 })).toEqual({ label: 'Processing fees', value: 'Unknown', note: 'Unknown for 18 payments and 2 refunds' });
  expect(fee({ total: '1.60', actual: '1.60', entries: 20, known: 1, missing: 19, missingRefunds: 2 }))
    .toEqual({ label: 'Known processing fees', value: '−$1.60', note: 'Does not include the unknown fees of 17 payments and 2 refunds' });
  expect(fee({ entries: 20, known: 20 })).toEqual({ label: 'Processing fees', value: '$0.00', note: 'Confirmed: no fees' });
  expect(fee({ total: '4.38', actual: '1.60', estimated: '2.78', entries: 21, known: 21 }))
    .toEqual({ label: 'Processing fees', value: '−$4.38', note: 'Actual $1.60, estimated $2.78' });
  expect(fee({ entries: 1 })).toEqual({ label: 'Processing fees', value: '$0.00', note: 'No fee is expected on a card refund' });
  expect(fee({ entries: 1, missing: 1 }).note).toBe('Unknown for 1 payment');
  expect(fee({ entries: 1, missing: 1, missingRefunds: 1 }).note).toBe('Unknown for 1 refund');
  // Known fees of zero beside unknown ones: the zero is the known part, not the answer.
  expect(fee({ entries: 2, known: 1, missing: 1 })).toMatchObject({ label: 'Known processing fees', value: '$0.00' });
});

test('write-offs: none, unknown, partly known, confirmed zero and positive each read differently', () => {
  expect(loss({})).toEqual({ label: 'Damaged or lost inventory written off', value: '$0.00', note: 'No pieces written off in this period' });
  expect(loss({ missing: 2, pieces: 2 })).toEqual({ label: 'Damaged or lost inventory written off', value: 'Unknown', note: 'No known cost for 2 written-off pieces' });
  expect(loss({ total: '12.00', known: 1, missing: 1, pieces: 1 }))
    .toEqual({ label: 'Known cost written off', value: '−$12.00', note: 'Does not include 1 written-off piece with no known cost' });
  expect(loss({ known: 1 })).toEqual({ label: 'Damaged or lost inventory written off', value: '$0.00', note: 'Confirmed: the pieces written off cost nothing' });
  expect(loss({ total: '23.50', known: 2 })).toEqual({ label: 'Damaged or lost inventory written off', value: '−$23.50', note: null });
  expect(loss({ known: 2, recovered: true }).note).toBe('Less pieces recovered in this period');
});

test('cancelled shipments: a loss, a recovery alone in its period, a full recovery and an amount without a rate', () => {
  expect(cancelledRow({ total: '20.00', shipments: [shipment({ paid: '50.00', recovered: '30.00', not_recovered: '20.00' })] }))
    .toEqual({ label: 'Net loss on cancelled shipments', value: '−$20.00', note: 'In this period: paid $50.00, recovered $30.00' });
  expect(cancelledRow({ total: '-30.00', shipments: [shipment({ recovered: '30.00', not_recovered: '-30.00' })] }))
    .toEqual({ label: 'Net recovery on cancelled shipments', value: '$30.00', note: 'In this period: paid $0.00, recovered $30.00' });
  expect(cancelledRow({ total: '0.00', shipments: [shipment({ paid: '50.00', recovered: '50.00' })] })).toMatchObject({ label: 'Net loss on cancelled shipments', value: '$0.00' });
  // Nothing has a dollar figure: no $0.00 appears in the row.
  expect(cancelledRow({ total: '0.00', shipments: [shipment({ without_rate: 1 })] }))
    .toEqual({ label: 'Net loss on cancelled shipments', value: 'Unknown', note: 'Rupee amounts have no exchange rate' });
  expect(cancelledRow({ total: '50.00', shipments: [shipment({ paid: '50.00', not_recovered: '50.00', without_rate: 1 })] }))
    .toEqual({ label: 'Known net loss on cancelled shipments', value: '−$50.00', note: 'Known amounts in this period: paid $50.00, recovered $0.00. Rupee amounts without an exchange rate are not in this figure' });
  // Two shipments add up to the cent.
  expect(cancelledRow({ total: '0.30', shipments: [shipment({ paid: '0.10', not_recovered: '0.10' }), shipment({ shipment_id: 2, paid: '0.20', not_recovered: '0.20' })] }).note)
    .toBe('In this period: paid $0.30, recovered $0.00');
});

test('a shipment line never states a zero loss for amounts that have no exchange rate', () => {
  expect(shipmentAmounts(shipment({ without_rate: 1 }))).toBe('amounts unknown.');
  expect(shipmentAmounts(shipment({ paid: '50.00', not_recovered: '50.00', without_rate: 1 }))).toBe('known amounts only: amount paid $50.00, amount recovered $0.00, net loss $50.00.');
  expect(shipmentAmounts(shipment({ paid: '50.00', recovered: '30.00', not_recovered: '20.00' }))).toBe('amount paid $50.00, amount recovered $30.00, net loss $20.00.');
  expect(shipmentAmounts(shipment({ recovered: '30.00', not_recovered: '-30.00' }))).toBe('amount paid $0.00, amount recovered $30.00, net recovery $30.00.');
});

test('a side whose only amounts have no rate reads unknown, not $0.00', () => {
  const s = shipment({ paid: '50.00', not_recovered: '50.00', without_rate: 1, recovered_without_rate: 1 });
  expect(shipmentAmounts(s)).toBe('known amounts only: amount paid $50.00, amount recovered unknown, net loss $50.00.');
  expect(cancelledRow({ total: '50.00', shipments: [s] }).note).toMatch(/^Known amounts in this period: paid \$50\.00, recovered unknown\. /);
});

test('an estimate of nothing is never called confirmed', () => {
  expect(fee({ entries: 1, known: 1, estimates: 1 }).note).toBe('Estimated: no fees');
  expect(loss({ known: 1, estimated: true }).note).toBe('Estimated: the pieces written off cost nothing');
});

test('a profit heading says when it is from known figures only', () => {
  expect(profitLabel('operating', { noCost: true, missingFigures: true, provisional: true })).toBe('Operating profit');
  expect(profitLabel('operating', { noCost: false, missingFigures: true, provisional: true })).toBe('Provisional operating profit, from known figures');
  expect(profitLabel('overall', { noCost: false, missingFigures: false, provisional: true })).toBe('Provisional overall profit');
  expect(profitLabel('overall', { noCost: false, missingFigures: false, provisional: false })).toBe('Overall profit');
});

// ─── the two screens say the same about the same figures ─────────────────
const sales = { gross_sales: '180.00', discounts: '0.00', returns_and_allowances: '0.00', corrections: '0.00', net_sales: '180.00', cogs: '0.00', cogs_actual: '0.00', cogs_estimated: '0.00',
  gross_profit: '180.00', gross_margin_percent: '100.00', costed_lines: 18, missing_cost_lines: 0, missing_cost_net_sales: '0.00', costed_net_sales: '180.00' };
const unknownFees = [...Array(18)].map((_, i) => ({ payment_id: i + 1, sale_id: i + 1, amount: '10.00', method: 'CASH', kind: 'PAYMENT', paid_on: '2026-12-20' }))
  .concat([19, 20].map((i) => ({ payment_id: i, sale_id: i - 18, amount: '10.00', method: 'CASH', kind: 'REFUND', paid_on: '2026-12-21' })));
const oneShipment = shipment({ paid: '50.00', recovered: '30.00', not_recovered: '20.00' });
const operating = { expenses: '0.00', expenses_by_category: [], expenses_without_rate: [], processing_fees: '0.00', processing_fees_actual: '0.00', processing_fees_estimated: '0.00',
  fee_entries: 20, payments_with_known_fee: 0, payments_without_fee: unknownFees, inventory_losses: '0.00', written_off: [{ unit_id: 1, recovered: false, amount: null }],
  losses_with_cost: 0, losses_without_cost: 1, pieces_without_cost: 1, cancelled_shipment_costs: '20.00',
  cancelled_shipments: { paid: '50.00', recovered: '30.00', paid_without_rate: 0, recovered_without_rate: 0, unconfirmed: 0, exchange_gain_not_counted: '0.00', shipments: [oneShipment], late_changes: [] },
  use_tax: '0.00', tax_penalties: '0.00', vendor_compensation: '0.00', operating_profit: '160.00', eligible_kept_deposits: '0.00', overall_profit: '160.00' };
const report = {
  status: 'PROVISIONAL', reasons: [], period: { from: '2026-12-01', to: '2026-12-25' }, filter: null, sales, operating,
  kept_deposits: { amount: '0.00', count: 0, note: null, tax_held_out: '0.00', pending_count: 0, pending_amount: '0.00' },
  by_artwork: [], by_category: [], by_shipment: [], cash: { received: '180.00', returned: '20.00', note: '' }, not_counted_spending: [],
  statements: { left_out: [], left_out_rows: 0, review: [], set_aside: [], set_aside_deductions: 0, unexplained: { lines: 0 } },
  changed_shipment_costs: [], costs_recorded_after_period: '0.00', missing_costs: [], possible_double_counts: [], possible_resales: [],
  open_items: { reopened_sales: [], returns_to_reconcile: 0, valuation_review: { damaged: 0, damaged_value: '0.00', damaged_without_cost: 0, archived: 0 } },
};
const books = {
  period: { from: '2026-12-01', to: '2026-12-31' }, basis: 'ACCRUAL', status: 'PROVISIONAL', reasons: [], cancelled_shipments: [oneShipment], cancelled_shipment_changes: [],
  profit_scope: { costed_lines: 18, operating_without_rate: 0, operating_categories: 0, fee_entries: 20, payments_with_known_fee: 0, refunds_without_fee: 2, processing_fees_actual: '0.00',
    losses_with_cost: 0, losses_without_cost: 1, pieces_without_cost: 1, pieces_recovered: 0 },
  profit: { net_sales: '180.00', cogs: '0.00', cogs_estimated: '0.00', missing_cost_lines: 0, missing_cost_net_sales: '0.00', gross_profit: '180.00', expenses: '0.00', processing_fees: '0.00',
    processing_fees_estimated: '0.00', payments_without_fee: 20, inventory_losses: '0.00', cancelled_shipment_costs: '20.00', use_tax: '0.00', tax_penalties: '0.00', vendor_compensation: '0.00',
    operating_profit: '160.00', eligible_kept_deposits: '0.00', overall_profit: '160.00' },
  tax: { charged: '0.00', refunded: '0.00', corrected: '0.00', kept_on_reversed: '0.00', returned_on_reversed: '0.00', collected: '0.00', kept_deposit_tax: '0.00', adjustments: '0.00', use_tax: '0.00',
    estimated_due: '0.00', paid_to_state_in_period: '0.00', filed_outstanding: '0.00', filed_overpaid: '0.00', filed: [], unfiled_months: 0, unfiled_estimate: '0.00', unfiled_credit: '0.00',
    outstanding_total: '0.00', open_month: null },
  money: { received: '180.00', returned: '20.00', tax_paid: '0.00', not_expenses: [], set_aside: [] },
  bridge: { profit_net_sales: '180.00', add_returns_by_return_date: '0.00', less_returns_refunded_in_period: '0.00', less_already_reported: '0.00', less_outside_georgia: '0.00', worksheet_total_sales: '180.00', unexplained: '0.00' },
  tax_bridge: { charged_in_records: '0.00', less_reversed_sales: '0.00', add_tax_collected_on_reversed_sales: '0.00', less_refunded_in_period: '0.00', add_refunds_not_deducted_late: '0.00', worksheet_tax_collected: '0.00', unexplained: '0.00' },
  events: { past_sales: { count: 0, total: '0.00' }, reopened_sales: [], returns_and_allowances: '0.00', reversed_sales: '0.00', chargebacks_recorded: { count: 0, total: '0.00' },
    chargebacks_on_statements_to_review: 0, kept_deposits: { count: 0, amount: '0.00', waiting_for_tax_review: 0 }, costs_recorded_after_period: '0.00' },
  money_differences: [], tax_bank: { unconfirmed_lines: [], unconfirmed_payments: [], unallocated: [] },
};

let container; let root;
afterEach(() => { if (root) act(() => root.unmount()); if (container) container.remove(); root = null; });

async function shown(element, testId) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter>{element}</MemoryRouter>); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  return container.querySelector(`[data-testid="${testId}"]`).textContent;
}

const SAME = [
  'Processing feesUnknown for 18 payments and 2 refundsUnknown',
  'Damaged or lost inventory written offNo known cost for 1 written-off pieceUnknown',
  'Net loss on cancelled shipmentsIn this period: paid $50.00, recovered $30.00−$20.00',
  'Provisional operating profit, from known figures$160.00',
  'Provisional overall profit, from known figures$160.00',
];

test('Profit words unknown fees, unknown write-offs and the cancelled-shipment loss as agreed', async () => {
  financeAPI.report.mockResolvedValue(report);
  financeAPI.choices.mockResolvedValue({ artworks: [], categories: [], shipments: [] });
  const text = await shown(<FinanceReport openCosts={() => {}} />, 'profit-summary');
  for (const line of SAME) expect(text).toContain(line);
  expect(container.textContent).toContain('Processing fees are unknown for 18 cash payments and 2 refunds, the first dated Dec 20, 2026.');
  expect(container.textContent).toContain('amount paid $50.00, amount recovered $30.00, net loss $20.00.');
});

test('Books shows the same words and amounts as Profit, and never $0.00 for an unknown figure', async () => {
  financeAPI.books.mockResolvedValue(books);
  const text = await shown(<FinanceBooks />, 'books-profit');
  for (const line of SAME) expect(text).toContain(line);
  expect(text).not.toMatch(/Processing fees[^−$]*\$0\.00/);
});

test('fees that cancel out are not called no fees', () => {
  const base = { total: '0.00', actual: '0.00', estimated: '0.00', entries: 2, known: 2, missing: 0, missingRefunds: 0, estimates: 0 };
  expect(feeRow({ ...base, charged: true }).note).toContain('Confirmed: charges and credits cancel out, so no net fees');
  expect(feeRow({ ...base, charged: false }).note).toContain('Confirmed: no fees');
});

test('use tax waiting for a decision is unknown, and a known part is named as such', () => {
  expect(purchaseTaxRow({ total: '0.00', undecided: 1 })).toEqual({ label: 'Use tax', value: 'Unknown', note: '1 purchase is waiting for your use tax decision' });
  expect(purchaseTaxRow({ total: '8.00', undecided: 2 })).toEqual({ label: 'Known use tax', value: '−$8.00', note: 'Does not include 2 purchases waiting for your use tax decision' });
  expect(purchaseTaxRow({ total: '8.00', undecided: 0 })).toEqual({ label: 'Use tax', value: '−$8.00', note: null });
});

// Found at the turn of the year: "From" followed the device's clock and "To" the business's, so a device already in the
// next month asked for a period that ended before it began.
test('the refunds report covers the business month when the device is already in the next one', async () => {
  jest.useFakeTimers('modern');
  jest.setSystemTime(new Date('2027-01-01T00:30:00Z'));
  const box = document.createElement('div');
  const root = createRoot(box);
  try {
    await act(async () => { root.render(<RefundReport />); });
    expect([...box.querySelectorAll('input[type="date"]')].map((i) => i.value)).toEqual(['2026-12-01', '2026-12-31']);
  } finally {
    act(() => root.unmount());
    jest.useRealTimers();
  }
});
