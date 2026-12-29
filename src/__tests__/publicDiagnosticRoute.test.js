// ARCH-POS-14 (F-07): the public diagnostic page is gone. Its old address behaves like any other unknown address, and no
// source file prints the build environment.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import App from '../App';
import { CurrencyProvider } from '../context/CurrencyContext';
import { RequestCartProvider } from '../context/RequestCartContext';
import { HomeViewProvider } from '../context/HomeViewContext';

const fs = require('fs');
const path = require('path');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const renderAt = async (url) => {
  window.history.pushState({}, '', url);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  await act(async () => { root.render(<CurrencyProvider><RequestCartProvider><HomeViewProvider><App /></HomeViewProvider></RequestCartProvider></CurrencyProvider>); });
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const html = container.innerHTML;
  const main = container.querySelector('main');
  await act(async () => { root.unmount(); });
  container.remove();
  return { html, main: main ? main.innerHTML : null };
};

beforeEach(() => {
  global.fetch = jest.fn(async (url) => {
    const u = String(url);
    if (u.includes('/api/categories')) return { ok: true, json: async () => [] };
    if (u.includes('maintenance')) return { ok: true, json: async () => ({ maintenanceMode: false }) };
    return { ok: false, status: 404, json: async () => ({}) };
  });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

test('/debug-env renders the same page as any unknown address', async () => {
  const removed = await renderAt('/debug-env');
  const unknown = await renderAt('/no-such-page');
  expect(removed.main).not.toBeNull();
  expect(removed.main).toBe(unknown.main);
  expect(removed.html).not.toMatch(/Debug Dashboard|Environment Variables|REACT_APP_|Your IP/);
});

test('no page prints the build environment', () => {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(full);
    return /\.(js|jsx)$/.test(e.name) ? [full] : [];
  });
  const offenders = walk(path.join(__dirname, '..'))
    .filter((f) => /JSON\.stringify\(\s*process\.env|debug-env|DebugEnv/.test(fs.readFileSync(f, 'utf8')));
  expect(offenders).toEqual([]);
});
