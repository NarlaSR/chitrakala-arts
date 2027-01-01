// ARCH-POS-01 (POS-5): the owner's sales tax screen (API mocked). Every rate here is invented.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act, Simulate } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import AdminSalesTaxPage, { businessToday } from '../pages/AdminSalesTaxPage';

jest.mock('../utils/useRequireAdmin', () => ({ useRequireAdmin: () => {} }));
jest.mock('../services/api', () => ({ taxAPI: { list: jest.fn(), reconciliation: jest.fn(), createLocation: jest.fn(), updateLocation: jest.fn(), addRate: jest.fn(), updateRate: jest.fn() } }));
const { taxAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

const rate = (extra) => ({ id: 1, effective_from: '2020-01-01', effective_to: null, state_rate_percent: '5.125', local_rate_percent: '1.375', source_note: 'invented', used_by_sales: 0, ...extra });
const place = (extra) => ({ id: 7, name: 'Synthetic venue', kind: 'VENUE', state: 'ZZ', county_code: '999', delivery_taxable: false, active: true, rates: [rate()], ...extra });

let container; let root;
beforeEach(() => { jest.resetAllMocks(); taxAPI.reconciliation.mockResolvedValue({ sales: [] }); });
afterEach(() => { if (!root) return; act(() => root.unmount()); container.remove(); root = null; });

async function show(locations) {
  if (locations) taxAPI.list.mockResolvedValue({ locations });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter><AdminSalesTaxPage /></MemoryRouter>); });
  await settle();
}
const button = (text) => [...container.querySelectorAll('button')].find((b) => b.textContent === text || b.getAttribute('aria-label') === text);
const click = async (text) => { await act(async () => { Simulate.click(button(text)); }); };
const type = (selector, value) => act(() => { Simulate.change(container.querySelector(selector), { target: { value } }); });
const submit = async () => { await act(async () => { Simulate.submit(container.querySelector('form')); }); await settle(); };

it('the business day is the New York day, not the browser day', () => {
  expect(businessToday(new Date('2026-07-01T03:30:00Z'))).toBe('2026-06-30');
  expect(businessToday(new Date('2026-07-01T04:30:00Z'))).toBe('2026-07-01');
});

it('shows the rate in force, and warns where none is', async () => {
  await show([place(), place({ id: 8, name: 'Synthetic bare venue', rates: [] })]);
  expect(container.textContent).toContain('Today: 5.125% state + 1.375% local = 6.5%');
  expect(container.textContent).toContain('No rate is in force today');
});

it('says so when nothing is set up', async () => {
  await show([]);
  expect(container.textContent).toContain('A sale cannot be held until a location with a rate is set up');
});

it('adds a location with delivery taxed by default (the approved policy); not taxing it is an exception with a note', async () => {
  taxAPI.createLocation.mockResolvedValue({});
  await show([]);
  await click('Add location');
  expect(container.querySelector('#tax-delivery').value).toBe('yes');
  type('#tax-name', 'Synthetic fair');
  type('#tax-state', 'zz');
  type('#tax-delivery', 'yes');
  await submit();
  expect(taxAPI.createLocation).toHaveBeenCalledWith({ name: 'Synthetic fair', kind: 'VENUE', state: 'zz', county_code: '', delivery_taxable: true, active: true });
  expect(taxAPI.list).toHaveBeenCalledTimes(2);
});

it('sends percentages as typed, and keeps the form with the reason when the server refuses', async () => {
  taxAPI.addRate.mockRejectedValue({ response: { data: { error: 'Two rates cannot cover the same day.' } } });
  await show([place()]);
  await click('Add rate');
  type('#tax-state-rate', '6');
  type('#tax-local-rate', '2.5');
  type('#tax-from', '2030-01-01');
  type('#tax-source', 'invented');
  await submit();
  expect(taxAPI.addRate).toHaveBeenCalledWith(7, { state_rate_percent: '6', local_rate_percent: '2.5', effective_from: '2030-01-01', effective_to: null, source_note: 'invented' });
  expect(container.querySelector('[role="alert"]').textContent).toBe('Two rates cannot cover the same day.');
  expect(container.querySelector('#tax-state-rate').value).toBe('6');
});

it('a rate that sales have used cannot have its percentages or start date edited', async () => {
  await show([place({ rates: [rate({ used_by_sales: 2 })] })]);
  await click('Edit rate from Jan 1, 2020');
  expect(['#tax-state-rate', '#tax-local-rate', '#tax-from', '#tax-to'].map((s) => container.querySelector(s).disabled)).toEqual([true, true, true, false]);
  expect(container.textContent).toContain('Used by 2 sales');
});

it('shows why the list cannot be loaded', async () => {
  taxAPI.list.mockRejectedValue({ response: { data: { error: 'Sales are not set up on this database yet.' } } });
  await show(null);
  expect(container.textContent).toContain('Sales are not set up on this database yet.');
  expect(button('Add location')).toBeUndefined();
});

it('lists the sales the accountant has to look at, in words', async () => {
  taxAPI.reconciliation.mockResolvedValue({ sales: [{ id: 12, sale_date: '2025-11-02', channel: 'HISTORICAL', total: '30.00', tax_total: '0.00', reasons: ['MISSING_LOCATION'] }] });
  await show([place()]);
  expect(container.textContent).toContain('Needs tax reconciliation (1)');
  expect(container.textContent).toContain('No sales location recorded');
});

it('says when nothing needs reconciliation', async () => {
  await show([place()]);
  expect(container.textContent).toContain('No sales need tax reconciliation.');
});

it('asks what was verified only when delivery is not taxed, and sends it', async () => {
  taxAPI.createLocation.mockResolvedValue({});
  await show([]);
  await click('Add location');
  expect(container.querySelector('#tax-delivery-note')).toBeNull();
  type('#tax-name', 'Synthetic fair');
  type('#tax-state', 'zz');
  type('#tax-delivery', 'no');
  expect(container.querySelector('#tax-delivery-note')).not.toBeNull();
  type('#tax-delivery-note', 'Synthetic: rule checked for this place');
  await submit();
  expect(taxAPI.createLocation).toHaveBeenCalledWith({
    name: 'Synthetic fair', kind: 'VENUE', state: 'zz', county_code: '', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for this place', active: true,
  });
});
