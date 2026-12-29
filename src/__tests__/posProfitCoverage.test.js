// ARCH-POS-14 (UX-09): what the profit summary may claim with nothing sold, some costs missing, every cost known, and a
// return (API mocked; the figures are invented and only the wording and the shown amounts are under test).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import FinanceReport from '../pages/pos/FinanceReport';

jest.mock('../services/api', () => ({ financeAPI: { report: jest.fn(), choices: jest.fn(), reverseExpense: jest.fn() } }));
const { financeAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;

const sales = (over) => ({ gross_sales: '0.00', discounts: '0.00', returns_and_allowances: '0.00', corrections: '0.00', net_sales: '0.00', cogs: '0.00', cogs_actual: '0.00',
  cogs_estimated: '0.00', gross_profit: '0.00', gross_margin_percent: null, costed_lines: 0, missing_cost_lines: 0, missing_cost_net_sales: '0.00', costed_net_sales: '0.00', ...over });
const report = (s, operating) => ({
  status: 'PROVISIONAL', reasons: [], period: { from: '2026-12-01', to: '2026-12-22' }, filter: null, sales: sales(s), operating,
  kept_deposits: { amount: '0.00', count: 0, note: null, tax_held_out: '0.00', pending_count: 0, pending_amount: '0.00' },
  by_artwork: [], by_category: [], by_shipment: [], cash: { received: '0.00', returned: '0.00', note: '' },
  statements: { left_out: 0, left_out_rows: [], review: 0, set_aside: 0, set_aside_deductions: 0, unexplained: 0 },
  changed_shipment_costs: [], costs_recorded_after_period: 0, missing_costs: [], not_counted_spending: [], possible_double_counts: [], possible_resales: [],
  open_items: { reopened_sales: [], returns_to_reconcile: 0, valuation_review: { damaged: 0, damaged_value: '0.00', damaged_without_cost: 0, archived: 0 } },
});

let container; let root;
afterEach(() => { act(() => root.unmount()); container.remove(); });

async function summary(s, operating = null) {
  financeAPI.report.mockResolvedValue(report(s, operating));
  financeAPI.choices.mockResolvedValue({ artworks: [], categories: [], shipments: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter><FinanceReport openCosts={() => {}} /></MemoryRouter>); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  return container.querySelector('[data-testid="profit-summary"]').textContent;
}

test('nothing sold: no coverage warning and no invented margin', async () => {
  const text = await summary({});
  expect(text).not.toMatch(/Profit unavailable until missing costs are recorded/);
  expect(text).toMatch(/Gross margin—/);
  expect(text).toMatch(/Cost of goods sold\$0\.00/);
});

test('some costs missing: coverage leads, the margin is withheld and the known part is named', async () => {
  const text = await summary({ net_sales: '100.00', gross_sales: '100.00', cogs: '10.00', gross_profit: '90.00', costed_lines: 1, missing_cost_lines: 2, missing_cost_net_sales: '60.00', costed_net_sales: '40.00' });
  expect(text.startsWith('Profit unavailable until missing costs are recorded. 2 of 3 sold items have no cost: $60.00 of $100.00 net sales')).toBe(true);
  expect(text).toMatch(/Gross margin[^$]*Not shown/);
  expect(text).toMatch(/Known cost of goods sold2 sold items have no known cost/);
  expect(text).not.toMatch(/100\.00%|Margin on sales with a known cost/);
});

test('every cost known: the margin is shown and nothing is called missing', async () => {
  const text = await summary({ net_sales: '100.00', gross_sales: '100.00', cogs: '18.58', cogs_actual: '18.58', gross_profit: '81.42', gross_margin_percent: '81.42', costed_lines: 1, costed_net_sales: '100.00' });
  expect(text).not.toMatch(/cannot be stated|Not shown|before missing costs|nothing missing/);
  expect(text).toMatch(/Gross margin81\.42%/);
});

test('a returned sale: the return is taken off and, with no cost known, the cost stays unknown', async () => {
  const text = await summary({ gross_sales: '92.99', returns_and_allowances: '43.99', net_sales: '49.00', missing_cost_lines: 1, missing_cost_net_sales: '49.00' });
  expect(text).toMatch(/Returns and allowances−\$43\.99/);
  expect(text).toMatch(/Known cost of goods sold.*Unknown/);
  expect(text).toMatch(/Gross profitNeeds the cost of the sold workUnavailable/);
  expect(text).toMatch(/Gross marginUnavailable|Gross margin[^$]*Unavailable/);
});

const business = { expenses: '12.00', expenses_by_category: [{ category: 'BOOTH', amount: '12.00' }], expenses_without_rate: [], processing_fees: '0.00', processing_fees_actual: '0.00', processing_fees_estimated: '0.00',
  payments_with_known_fee: 1, payments_without_fee: [], inventory_losses: '0.00', written_off: [], losses_with_cost: 0, losses_without_cost: 0, use_tax: '0.00', tax_penalties: '0.00', vendor_compensation: '0.00',
  operating_profit: '229.30', eligible_kept_deposits: '0.00', overall_profit: '229.30' };

test('no sold work has a cost: no profit of any kind is stated, and what is known still is', async () => {
  const text = await summary({ gross_sales: '241.30', net_sales: '241.30', gross_profit: '241.30', missing_cost_lines: 3, missing_cost_net_sales: '229.30', costed_net_sales: '12.00' }, business);
  expect(text).toMatch(/no profit or margin is worked out/);
  expect(text).toMatch(/Operating profitUnavailable/);
  expect(text).toMatch(/Overall profitUnavailable/);
  expect(text).toMatch(/Net salesSales tax is not included\$241\.30/);
  expect(text).toMatch(/Operating expenses−\$12\.00/);
  expect(text).not.toMatch(/Provisional (operating|overall) profit|\$229\.30(?! of)/);
});

test('a cost recorded as zero is a known cost, not a missing one', async () => {
  const text = await summary({ net_sales: '100.00', gross_sales: '100.00', cogs: '0.00', gross_profit: '100.00', gross_margin_percent: '100.00', costed_lines: 1, costed_net_sales: '100.00' }, { ...business, operating_profit: '88.00', overall_profit: '88.00' });
  expect(text).toMatch(/Cost of goods sold\$0\.00/);
  expect(text).toMatch(/Gross margin100\.00%/);
  expect(text).toMatch(/Provisional overall profit\$88\.00/);
  expect(text).not.toMatch(/Unavailable|Unknown|cannot be stated/);
});
