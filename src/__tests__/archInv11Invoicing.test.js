// ARCH-INV-11: the Invoices and Landed Cost card on Shipment Details (API mocked; synthetic figures).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import ShipmentInvoicing from '../components/invoicing/ShipmentInvoicing';
import { toMinor, fromMinor, money, moneyMap, perSet, perSetMap } from '../components/invoicing/invoicingUtils';

jest.mock('../services/api', () => ({
  invoicingAPI: { getCosting: jest.fn(), listInvoices: jest.fn() },
}));
const { invoicingAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

const costingView = {
  shipment: { id: 1, status: 'CLOSED' },
  costing: { purchase_currency: 'INR', purchase_inr_per_usd: null, documented_component_count: 8, documented_count_source: null, version: 1 },
  lines: [{ shipment_item_id: 5, title: 'Synthetic panel set', sku: 'SYN-1', size_label: null, quantity: 2, components_per_set: null, total_components: null, purchase_unit_cost: null, incomplete_sets: 0, inventory_units: { AVAILABLE: 2 } }],
  expenses: [],
  summary: { status: 'INCOMPLETE', lines: [], warnings: [{ code: 'GROUPING_UNRESOLVED', message: 'The number of physical pieces per artwork/set is not recorded for every line.' }], totals: { landed: { INR: '9200.00', USD: '66.00' }, landed_usd: null, purchase: {}, freight: {}, other: {} } },
};

let container; let root;
const render = async (status = 'CLOSED') => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<ShipmentInvoicing shipmentId="1" shipmentStatus={status} manifestKey="5" />); });
  await settle();
};
afterEach(async () => {
  if (root) {
    await act(async () => root.unmount());
    container.remove();
    root = null;
  }
  jest.resetAllMocks();
});
const text = () => container.textContent.replace(/\s+/g, ' ');
const click = async (element) => { await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); await settle(); };
const button = (name) => [...container.querySelectorAll('button')].find((b) => b.textContent.includes(name));

test('money is shown per currency and never added across currencies', () => {
  expect(toMinor('1234.5')).toBe(123450);
  expect(toMinor('1,000')).toBeNull();
  expect(fromMinor(7)).toBe('0.07');
  expect(money('1234567.50', 'INR')).toBe('INR 1,234,567.50');
  expect(money(null, 'INR')).toBe('—');
  expect(moneyMap({ INR: '9200.00', USD: '66.00' })).toBe('INR 9,200.00 + USD 66.00');
  expect(perSet([{ amount: '33.34', sets: 1 }, { amount: '33.33', sets: 2 }], 'INR')).toBe('INR 33.34 × 1, INR 33.33 × 2');
  expect(perSetMap({})).toBe('—');
});

test('totals and open points are visible; the seven sections start closed', async () => {
  invoicingAPI.getCosting.mockResolvedValue(costingView);
  invoicingAPI.listInvoices.mockResolvedValue([{ id: 3, status: 'DRAFT', total_amount: null, currency: 'INR', invoice_number: null, documents: [] }]);
  await render();
  expect(text()).toContain('Invoice totalincompleteDraft');
  expect(text()).toContain('Incomplete1 point(s) to check');
  expect(text()).toContain('INR 9,200.00 + USD 66.00');
  const heads = [...container.querySelectorAll('.sinv-section-head')];
  expect(heads.map((h) => h.textContent.replace(/[+−]$/, ''))).toEqual([
    '1. Shipment and artwork contents', '2. Physical pieces and saleable sets', '3. Supplier commercial invoice',
    '4. Shipping and import expenses', '5. Expense allocation', '6. Landed cost summary', '7. Invoice history and documents',
  ]);
  expect(heads.every((h) => h.getAttribute('aria-expanded') === 'false')).toBe(true);
  expect(container.querySelector('table')).toBeNull(); // nothing is rendered until a section is opened
  await click(heads[0]);
  expect(text()).toContain('Synthetic panel set');
  expect(text()).toContain('Not recorded'); // pieces are never assumed
  expect(text()).toContain('2 available');
});

test('a cancelled shipment offers no new invoice', async () => {
  invoicingAPI.getCosting.mockResolvedValue(costingView);
  invoicingAPI.listInvoices.mockResolvedValue([]);
  await render('CANCELLED');
  await click(button('3. Supplier commercial invoice'));
  expect(text()).toContain('This shipment is cancelled; no new invoice can be created.');
  expect(button('Generate Commercial Invoice')).toBeUndefined();
});

test('before the database migration the card says so and offers nothing', async () => {
  const unavailable = { response: { status: 503, data: { code: 'INVOICING_NOT_AVAILABLE', error: 'x' } } };
  invoicingAPI.getCosting.mockRejectedValue(unavailable);
  invoicingAPI.listInvoices.mockRejectedValue(unavailable);
  await render();
  expect(text()).toContain('Invoicing is not set up on this database yet. Shipments and inventory work as usual.');
  expect(container.querySelector('.sinv-section-head')).toBeNull();
});
