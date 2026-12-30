// The artwork form says why it did not save, and the artwork list never shows a blank price as zero (API mocked).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import AdminDashboard from '../pages/AdminDashboard';
import { getAdminListPrices } from '../utils/priceUtils';

jest.mock('../context/AuthContext', () => {
  const value = { isAdmin: () => true, loading: false, logout: () => {} };
  return { useAuth: () => value };
});
jest.mock('../components/InventoryAlertsPanel', () => () => null);
jest.mock('../services/api', () => ({
  artworksAPI: { getAllAdmin: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn(), updatePrice: jest.fn() },
  categoriesAPI: { getAll: jest.fn() },
}));
const { artworksAPI, categoriesAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const artwork = (id, extra) => ({ id, title: `Synthetic ${id}`, category: 'dot-mandala', description: 'A synthetic artwork for tests', materials: 'Paint', image: '', sizes: [], status: 'IN_STOCK', ...extra });

let container; let root;
beforeEach(() => {
  window.fetch = jest.fn(async () => ({ ok: false, json: async () => ({}) }));
  categoriesAPI.getAll.mockResolvedValue([{ id: 'dot-mandala', name: 'Dot Mandala' }]);
  artworksAPI.getAllAdmin.mockResolvedValue([]);
  artworksAPI.create.mockReset().mockResolvedValue({});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { if (root) act(() => root.unmount()); if (container) container.remove(); root = null; container = null; jest.restoreAllMocks(); });

const show = async () => {
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter><AdminDashboard /></MemoryRouter>); });
  await settle();
};
const button = (text) => [...container.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const type = (el, value) => act(() => {
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const submit = async () => { await act(async () => { container.querySelector('form.artwork-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }); await settle(); };
const fill = (description, materials) => {
  type(container.querySelector('#title'), 'Synthetic title');
  type(container.querySelector('#description'), description);
  type(container.querySelector('#materials'), materials);
  const [size, price] = container.querySelectorAll('.size-price-row input');
  type(size, '12 inch'); type(price, '1000');
};

test('a refused save says so beside the field and by the button, and goes to the field', async () => {
  await show();
  act(() => button('+ Add New Artwork').click());
  fill('test', 'Paint');
  await submit();
  expect(artworksAPI.create).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Description must be at least 15 characters.');
  expect(container.querySelector('[role="alert"]').textContent).toBe('The artwork was not saved. Correct the fields marked above.');
  expect(document.activeElement.id).toBe('description');
});

test('an empty description and too long materials are both reported', async () => {
  await show();
  act(() => button('+ Add New Artwork').click());
  fill('', 'x'.repeat(256));
  await submit();
  expect(artworksAPI.create).not.toHaveBeenCalled();
  const messages = [...container.querySelectorAll('.form-error')].map((e) => e.textContent);
  expect(messages.filter((m) => m === 'Description must be at least 15 characters.')).toHaveLength(1);
  expect(messages).toContain('Materials must be less than 255 characters.');
});

test('a corrected form saves, and Cancel clears old messages', async () => {
  await show();
  act(() => button('+ Add New Artwork').click());
  fill('test', 'Paint');
  await submit();
  act(() => button('Cancel').click());
  act(() => button('+ Add New Artwork').click());
  expect(container.querySelector('[role="alert"]')).toBeNull();
  fill('A description that is long enough', 'Paint');
  await submit();
  expect(artworksAPI.create).toHaveBeenCalledTimes(1);
});

test('leaving the price blank is not reported as a fault', async () => {
  await show();
  act(() => button('+ Add New Artwork').click());
  const price = container.querySelector('#price');
  act(() => { price.focus(); price.blur(); });
  expect([...container.querySelectorAll('.form-error')].map((e) => e.textContent).join(' ')).not.toMatch(/Price must/);
});

test('the list shows size prices and never a zero for a blank price', async () => {
  artworksAPI.getAllAdmin.mockResolvedValue([
    artwork('sized', { price_inr: null, price: null, price_usd: null, sizes: [{ size_label: '12 inch', price: '10000.00', price_usd: 130 }, { size_label: '18 inch', price: '15000.00', price_usd: 190 }] }),
    artwork('plain', { price_inr: '500.00', price: '500.00', price_usd: '12.00' }),
    artwork('blank', { price_inr: null, price: null, price_usd: null }),
  ]);
  await show();
  const cells = [...container.querySelectorAll('.artworks-table tbody tr')].map((tr) => [...tr.cells].slice(3, 6).map((c) => c.textContent));
  expect(cells).toEqual([
    ['₹10,000 – ₹15,000', '$130.00 – $190.00', '12 inch, 18 inch'],
    ['₹500', '$12.00', ''],
    ['Price on request', 'Price on request', ''],
  ]);
});

test('getAdminListPrices: one amount, unpriced sizes and a missing US dollar amount', () => {
  expect(getAdminListPrices({ sizes: [{ price: 700, price_usd: 10 }] })).toEqual({ inr: '₹700', usd: '$10.00' });
  expect(getAdminListPrices({ price_inr: 900, sizes: [{ size_label: 'A', price: null }] })).toEqual({ inr: 'Price on request', usd: 'Price on request' });
  expect(getAdminListPrices({ price_inr: '250000', price_usd: null })).toEqual({ inr: '₹2,50,000', usd: 'Not set' });
});
