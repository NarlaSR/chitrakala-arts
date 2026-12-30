// An import with no answer may have been saved: the screen says so and will not apply the same preview again (API mocked).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import AdminInventorySync from '../pages/AdminInventorySync';

jest.mock('../context/AuthContext', () => {
  const value = { isAdmin: () => true, loading: false, logout: () => {} };
  return { useAuth: () => value };
});
jest.mock('../services/api', () => ({ inventorySyncAPI: { preview: jest.fn(), apply: jest.fn() } }));
const { inventorySyncAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

let container; let root;
beforeEach(() => {
  window.confirm = jest.fn(() => true);
  inventorySyncAPI.preview.mockResolvedValue({ summary: { totalRows: 0, createCount: 0, updateCount: 0, reviewCount: 0, errorCount: 0 }, rows: [] });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const button = (text) => [...container.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const click = async (text) => { await act(async () => { button(text).click(); }); await settle(); };
const previewThenApply = async (failure) => {
  inventorySyncAPI.apply.mockReset().mockRejectedValue(failure);
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter><AdminInventorySync /></MemoryRouter>); });
  const input = container.querySelector('#inventory-file-input');
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'stock.xlsx')] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  await click('Preview Inventory');
  await click('Apply Inventory Import');
};

test('no answer: possibly saved, and Apply needs a new preview', async () => {
  await previewThenApply(new Error('Network Error'));
  expect(container.textContent).toContain('the import may or may not have been saved');
  expect(container.textContent).not.toContain('No data was changed');
  expect(button('Apply Inventory Import')).toBeUndefined();
});

test('the server does not know the outcome: its words are shown and Apply needs a new preview', async () => {
  await previewThenApply({ response: { status: 503, data: { code: 'UNCONFIRMED', error: 'It is not known whether it was saved.' } } });
  expect(container.textContent).toContain('It is not known whether it was saved.');
  expect(button('Apply Inventory Import')).toBeUndefined();
});

test('the server rolled the import back: Apply stays available', async () => {
  await previewThenApply({ response: { status: 500, data: { error: 'Import failed — transaction rolled back. No data was changed.' } } });
  expect(container.textContent).toContain('No data was changed.');
  expect(button('Apply Inventory Import')).toBeDefined();
});
