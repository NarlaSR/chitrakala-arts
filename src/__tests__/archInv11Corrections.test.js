// ARCH-INV-11 corrections D2, D4, D5, D6 on the screens (API mocked; synthetic figures).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { BrowserRouter, Link } from 'react-router-dom';
import ShipmentInvoicing from '../components/invoicing/ShipmentInvoicing';
import { confirmLeave, hasUnsaved } from '../components/invoicing/unsaved';

jest.mock('../services/api', () => ({
  invoicingAPI: {
    getCosting: jest.fn(), listInvoices: jest.fn(), saveLine: jest.fn(), saveCostingSettings: jest.fn(), getInvoice: jest.fn(),
    saveDraft: jest.fn(), issue: jest.fn(), getAllocationHistory: jest.fn(), getAudit: jest.fn(), previewAllocation: jest.fn(),
  },
}));
const { invoicingAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const clone = (o) => JSON.parse(JSON.stringify(o));

const line = (id, extra = {}) => ({
  shipment_item_id: id, title: `Synthetic ${id}`, sku: `SYN-${id}`, size_label: null, quantity: 2, components_per_set: 2, total_components: 4,
  purchase_unit_cost: '100.00', purchase_total: '200.00', packed_weight: null, weight_unit: null, incomplete_sets: 0, missing_components: 0,
  condition_note: null, component_notes: null, version: 1, inventory_units: {}, ...extra,
});
const baseView = (extra = {}) => ({
  shipment: { id: 1, status: 'CLOSED' },
  costing: { purchase_currency: 'INR', purchase_inr_per_usd: null, package_count: null, declared_merchandise_quantity: null, declared_quantity_source: null, components_verified: false, components_basis: 'A', version: 1 },
  lines: [line(5), line(6)],
  expenses: [],
  summary: {
    status: 'INCOMPLETE',
    statuses: { financial: 'RECONCILED', quantities: 'INCOMPLETE', sets: 'NOT_VERIFIED' },
    quantities: { saleable_sets: 4, incomplete_sets: 0, components: 8, components_recorded_so_far: 8, components_recorded: true, components_verified: false, declared_merchandise_quantity: null, package_count: null },
    set_condition: { verified: false, sets: 4, complete: 0, incomplete_or_damaged: 0, not_verified: 4, damaged_in_inventory: 0, pieces_missing_or_damaged: 0 },
    lines: [], warnings: [], totals: { landed: {}, landed_usd: null, purchase: { INR: '400.00' }, freight: {}, other: {} },
  },
  ...extra,
});

let container; let root;
beforeEach(() => {
  window.history.pushState({ idx: 0 }, '', '/start');
  window.confirm = jest.fn(() => false);
});
const render = async (view) => {
  invoicingAPI.getCosting.mockImplementation(async () => clone(view.current));
  invoicingAPI.listInvoices.mockResolvedValue(view.invoices || []);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <BrowserRouter>
        <Link to="/elsewhere">Leave this page</Link>
        <ShipmentInvoicing shipmentId="1" shipmentStatus="CLOSED" manifestKey="5,6" />
      </BrowserRouter>,
    );
  });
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
const click = async (element) => { await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); }); await settle(); };
const button = (name, scope = container) => [...scope.querySelectorAll('button')].find((b) => b.textContent.includes(name));
const section = (name) => click(button(name));
const input = (scope, label) => [...scope.querySelectorAll('label')].find((l) => l.querySelector('.sinv-label')?.textContent === label).querySelector('input, select, textarea');
const type = async (element, value) => {
  const proto = element.tagName === 'SELECT' ? window.HTMLSelectElement : element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement : window.HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(element, value);
    element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
};
const submit = async (form) => { await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }); await settle(); };
const lineForms = () => [...container.querySelectorAll('[data-testid="sinv-line-form"]')];
const settingsForm = () => container.querySelector('[data-testid="sinv-settings-form"]');
const PIECES = 'Physical pieces per artwork / set';

test('D4: blank or unverified counts read "not verified", and the three set states are shown apart', async () => {
  await render({ current: baseView() });
  expect(text()).toContain('Sets not verified');
  expect(text()).not.toContain('All sets');
  await section('2. Physical pieces and saleable sets');
  expect(text()).toContain('Verified complete sets: 0 · Incomplete or damaged: 0 · Not verified: 4 of 4');
});

test('B5: damage recorded after arrival is not shown as damage in transit; storage damage is shown apart', async () => {
  const view = baseView();
  view.summary.set_condition = { ...view.summary.set_condition, damaged_at_receipt: 1, damaged_in_inventory: 2 };
  await render({ current: view });
  await section('2. Physical pieces and saleable sets');
  expect(text()).toContain('Units damaged after arrival, before they were made available: 1 (condition when shipped not established)');
  expect(text()).toContain('Units marked damaged in inventory now: 2');
  expect(text()).not.toMatch(/damaged in transit|damaged in shipping/i);
  expect(text()).toContain('Where inventory shows damage after arrival, this is my statement of the condition when shipped.');
});

test('D6: saving one line keeps the unsaved typing on the other line and in the settings', async () => {
  const view = { current: baseView() };
  await render(view);
  await section('2. Physical pieces and saleable sets');
  const [first, second] = lineForms();
  await type(input(second, 'Piece / packing notes (optional)'), 'typed but not saved');
  await type(input(settingsForm(), 'Which document declares it'), 'synthetic list');
  await type(input(first, PIECES), '3');
  invoicingAPI.saveLine.mockImplementation(async () => {
    view.current = baseView({ lines: [line(5, { components_per_set: 3, version: 2 }), line(6)] });
    return { version: 2 };
  });
  await submit(first);
  expect(input(first, PIECES).value).toBe('3');
  expect(first.textContent).not.toContain('Unsaved changes');
  expect(input(second, 'Piece / packing notes (optional)').value).toBe('typed but not saved');
  expect(second.textContent).toContain('Unsaved changes.');
  expect(input(settingsForm(), 'Which document declares it').value).toBe('synthetic list');
  expect(hasUnsaved()).toBe(true);
});

test('D6: a failed validation keeps the typing; a record changed elsewhere is flagged and keeps its old version', async () => {
  const view = { current: baseView() };
  await render(view);
  await section('2. Physical pieces and saleable sets');
  const [first, second] = lineForms();
  await type(input(first, PIECES), '0');
  invoicingAPI.saveLine.mockRejectedValueOnce({ response: { status: 400, data: { code: 'INVALID_INPUT', error: 'Pieces must be at least 1.' } } });
  await submit(first);
  expect(first.textContent).toContain('Pieces must be at least 1.');
  expect(input(first, PIECES).value).toBe('0');

  // line 6 is being typed while another administrator changes it; the reload is caused by saving line 5
  await type(input(second, PIECES), '9');
  invoicingAPI.saveLine.mockImplementationOnce(async () => {
    view.current = baseView({ lines: [line(5, { version: 2 }), line(6, { components_per_set: 7, version: 4 })] });
    return { version: 2 };
  });
  await type(input(first, PIECES), '2');
  await submit(first);
  expect(input(second, PIECES).value).toBe('9');
  expect(second.textContent).toContain('This record was changed elsewhere, so saving will be refused.');
  invoicingAPI.saveLine.mockResolvedValueOnce({ version: 5 });
  await submit(second);
  expect(invoicingAPI.saveLine.mock.calls.at(-1)[2].version).toBe(1); // the stale-version protection still sees the old one
});

test('D6/D4: a verification tick is cleared when the lines change under it', async () => {
  const view = { current: baseView() };
  await render(view);
  await section('2. Physical pieces and saleable sets');
  const box = () => settingsForm().querySelector('input[type=checkbox]');
  await click(box());
  expect(box().checked).toBe(true);
  invoicingAPI.saveLine.mockImplementation(async () => {
    const next = baseView({ lines: [line(5, { components_per_set: 3, version: 2 }), line(6)] });
    next.costing.components_basis = 'B';
    view.current = next;
    return { version: 2 };
  });
  await type(input(lineForms()[0], PIECES), '3');
  await submit(lineForms()[0]);
  expect(box().checked).toBe(false);
  expect(settingsForm().textContent).toContain('The lines changed: check them again before confirming.');
});

test('D6: leaving the page or reloading with unsaved entries asks first', async () => {
  await render({ current: baseView() });
  await section('2. Physical pieces and saleable sets');
  const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
  expect(unload()).toBe(false);
  await type(input(lineForms()[1], PIECES), '5');
  expect(unload()).toBe(true);

  await click([...container.querySelectorAll('a')].find((a) => a.textContent === 'Leave this page'));
  expect(window.confirm).toHaveBeenCalledTimes(1);
  expect(window.location.pathname).toBe('/start'); // "Cancel": stayed, typing intact
  expect(input(lineForms()[1], PIECES).value).toBe('5');

  window.confirm.mockReturnValue(true);
  await click([...container.querySelectorAll('a')].find((a) => a.textContent === 'Leave this page'));
  expect(window.location.pathname).toBe('/elsewhere');
});

test('D6: sign-out asks once, and only when something is unsaved', async () => {
  await render({ current: baseView() });
  await section('2. Physical pieces and saleable sets');
  expect(confirmLeave()).toBe(true);
  expect(window.confirm).not.toHaveBeenCalled();
  await type(input(lineForms()[0], PIECES), '5');
  expect(confirmLeave()).toBe(false);
  window.confirm.mockReturnValue(true);
  expect(confirmLeave()).toBe(true);
  expect(confirmLeave()).toBe(true);
  expect(window.confirm).toHaveBeenCalledTimes(2);
});

const draft = (extra = {}) => ({
  invoice: { id: 9, status: 'DRAFT', revision: 0, lock_version: 3, currency: 'INR', invoice_number: 'SYN-1', issue_date: '2030-01-01', issuer_type: 'BUYER_PREPARED', intended_use: 'INTERNAL_RECORD', header: { shipment: {}, charges: {}, presentation: 'ITEMIZED' } },
  lines: [{ description: 'Synthetic', quantity: 1, unit_value: '5.00' }],
  totals: { total: '5.00' },
  blockers: [], notices: [], documents: [], versions: [],
  warnings: [{ code: 'SETS_INCOMPLETE', message: '1 of 2 set(s) incomplete or damaged.' }],
  set_condition: { verified: true, sets: 4, complete: 3, incomplete_or_damaged: 1, not_verified: 0, damaged_in_inventory: 0, pieces_missing_or_damaged: 1, key: 'k1' },
  ...extra,
});

test('D2: issuing sends the set records the administrator was shown, and a typed draft is kept across a reload', async () => {
  const view = { current: baseView(), invoices: [{ id: 9, series_id: 9, status: 'DRAFT', revision: 0, source: 'GENERATED', issuer_type: 'BUYER_PREPARED', total_amount: '5.00', currency: 'INR', invoice_number: 'SYN-1', documents: [] }] };
  await render(view);
  invoicingAPI.getInvoice.mockImplementation(async () => draft());
  await section('3. Supplier commercial invoice');
  await click(button('Edit draft'));
  const editor = () => container.querySelector('[data-testid="sinv-editor"]');
  expect(editor().textContent).toContain('Verified complete sets: 3 · Incomplete or damaged: 1 · Not verified: 0 of 4');
  await click(button('Issue invoice…'));
  const confirm = () => container.querySelector('[data-testid="sinv-issue-confirm"]');
  expect(button('Issue now', confirm()).disabled).toBe(true);
  await click(confirm().querySelector('input[type=checkbox]'));
  invoicingAPI.issue.mockRejectedValue({ response: { status: 409, data: { code: 'PREVIEW_OUT_OF_DATE', error: 'The records differ.' } } });
  invoicingAPI.getInvoice.mockImplementation(async () => draft({ set_condition: { ...draft().set_condition, key: 'k2' }, warnings: [{ code: 'SETS_INCOMPLETE', message: '2 of 2 set(s) incomplete or damaged.' }] }));
  await click(button('Issue now', confirm()));
  expect(invoicingAPI.issue.mock.calls[0][1]).toMatchObject({ lock_version: 3, expected_condition: 'k1', acknowledge_warnings: ['SETS_INCOMPLETE'] });
  expect(confirm()).toBeNull(); // the old acknowledgement is withdrawn: the new facts must be confirmed again
  expect(editor().textContent).toContain('2 of 2 set(s) incomplete or damaged.');

  await type(input(editor(), 'Payment terms'), 'typed terms');
  await click(button('Close draft'));
  expect(window.confirm).toHaveBeenCalledWith('The open draft has unsaved changes. Discard them?');
  expect(input(editor(), 'Payment terms').value).toBe('typed terms');
});

const withdrawal = { run_no: 1, method: 'UNITS', allocated_amount: '70.00', currency: 'INR', reason: 'synthetic: paid in USD', by: 'admin', at: '2030-01-02T10:00:00Z' };

test('D5: a withdrawn allocation shows its reason, who, when and what, also when none is current', async () => {
  const view = { current: baseView({ expenses: [{ id: 4, category: 'FREIGHT', amount: '1.00', currency: 'USD', treatment: 'SEPARATE', status: 'ACTIVE', state: 'NOT_ALLOCATED', state_reasons: [], documents: [], allocation: null, allocation_versions: 1, last_withdrawal: withdrawal, version: 3 }] }) };
  await render(view);
  const expected = `Allocation version 1 (by saleable artworks / sets, INR 70.00) was withdrawn by admin on ${new Date(withdrawal.at).toLocaleString()}. Reason: synthetic: paid in USD`;
  await section('4. Shipping and import expenses');
  expect(text()).toContain(expected);
  await section('5. Expense allocation');
  const panel = [...container.querySelectorAll('.sinv-section-body')].at(-1);
  await type(panel.querySelector('select'), '4');
  expect(panel.textContent).toContain(expected);
  invoicingAPI.getAllocationHistory.mockResolvedValue([{ id: 1, run_no: 1, is_current: false, method: 'UNITS', allocated_amount: '70.00', expense_amount: '70.00', currency: 'INR', reason: null, created_at: '2030-01-01T10:00:00Z', created_by: 'admin', withdrawn_at: withdrawal.at, withdrawn_by: 'admin', withdrawn_reason: withdrawal.reason, lines: [{ shipment_item_id: 5, title: 'Synthetic 5', amount: '35.00' }] }]);
  await click(button('Show earlier allocations', panel));
  const row = panel.querySelector('[data-testid="sinv-allocation-version"]').textContent;
  expect(row).toContain('Reason: synthetic: paid in USD');
  expect(row).toContain('Synthetic 5: INR 35.00');
});

test('D5/D2: the activity list shows the withdrawn allocation and what was confirmed at issue', async () => {
  await render({ current: baseView() });
  invoicingAPI.getAudit.mockResolvedValue([
    { id: 1, created_at: '2030-01-02T10:00:00Z', actor: 'admin', action: 'EXPENSE_CHANGED', details: { before: { category: 'FREIGHT', amount: '70.00', currency: 'INR' }, allocation_withdrawn: { run_no: 1, changed: ['currency'], reason: 'synthetic: paid in USD' } } },
    { id: 2, created_at: '2030-01-03T10:00:00Z', actor: 'admin', action: 'ISSUED', details: { acknowledged: [{ code: 'SETS_NOT_VERIFIED', message: 'Sets not verified: synthetic.' }] } },
  ]);
  await section('7. Invoice history and documents');
  await click(button('Show activity history'));
  expect(text()).toContain('Allocation version 1 of Freight / shipping INR 70.00 withdrawn (changed: currency). Reason: synthetic: paid in USD');
  expect(text()).toContain('Confirmed before issuing: Sets not verified: synthetic.');
});
