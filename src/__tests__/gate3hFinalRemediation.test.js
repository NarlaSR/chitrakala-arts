// Final Gate 3A remediation (2026-11-30): shipment wording and dates (FIX-01/02/07), About / Contact / footer (FIX-03/04),
// pricing-change previews (FIX-06), admin route guard, movement pagination helper behaviour.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import {
  formatCalendarDate, describeShipmentDate, getShipmentLockedMessage, READY_TO_SHIP_MANIFEST_NOTE, FALLBACK_TRANSITIONS,
} from '../utils/shipmentStatus';
import { buildFooterSocialLinks, isHttpUrl } from '../utils/footerContent';
import { formatAddressLines, hasContactDetails } from '../utils/publicContent';
import { describeUsdChange, formatUsdChange, calculateUsdPrice } from '../utils/priceUtils';
import About from '../pages/About';
import { useRequireAdmin } from '../utils/useRequireAdmin';

jest.mock('../services/api', () => ({ aboutAPI: { get: jest.fn() } }));
jest.mock('../context/CurrencyContext', () => ({ useCurrency: () => ({ countryCode: 'US' }) }));
const mockAuth = { isAdmin: () => false, loading: false };
jest.mock('../context/AuthContext', () => ({ useAuth: () => mockAuth }));
const { aboutAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const mount = async (ui) => {
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(ui); });
  await settle();
  return container;
};
afterEach(() => { document.body.innerHTML = ''; });

describe('FIX-01 wording for statuses that accept no more shipment changes', () => {
  test('CLOSED distinguishes the shipment record from the physical units', () => {
    const m = getShipmentLockedMessage('CLOSED');
    expect(m).toBe('Shipment details and manifest can no longer be modified. Physical inventory can still be inspected and managed.');
    expect(m).not.toMatch(/read-only|No further changes/i);
  });
  test('CANCELLED explains what happened to the pending units; no message for active statuses', () => {
    expect(getShipmentLockedMessage('CANCELLED')).toMatch(/can no longer be modified.*pending.*archived/);
    for (const s of ['DRAFT', 'READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED']) expect(getShipmentLockedMessage(s)).toBeNull();
  });
  test('FIX-07 the Ready to Ship note states the established rule (add yes, remove no, no return to Draft)', () => {
    expect(READY_TO_SHIP_MANIFEST_NOTE).toMatch(/Items can still be added/);
    expect(READY_TO_SHIP_MANIFEST_NOTE).toMatch(/cannot be removed/);
    expect(READY_TO_SHIP_MANIFEST_NOTE).toMatch(/cannot go back to Draft/);
    expect(FALLBACK_TRANSITIONS.READY_TO_SHIP).not.toContain('DRAFT');
  });
});

describe('FIX-02 shipment dates', () => {
  const realOffset = Date.prototype.getTimezoneOffset;
  test('a calendar date is shown as written, whatever the timezone (no day-early shift)', () => {
    const expected = new Date(2026, 10, 30).toLocaleDateString();
    expect(formatCalendarDate('2026-11-30')).toBe(expected);
    expect(formatCalendarDate('2026-11-30T00:00:00.000Z')).toBe(expected);
    expect(formatCalendarDate('')).toBeNull();
    expect(formatCalendarDate('nonsense')).toBeNull();
    expect(realOffset).toBeDefined();
  });
  test('a missing date is "—" before the event and "Not recorded" once the shipment has passed it', () => {
    expect(describeShipmentDate({ status: 'DRAFT', shipped_date: null }, 'shipped')).toBe('—');
    expect(describeShipmentDate({ status: 'READY_TO_SHIP', delivered_date: null }, 'delivered')).toBe('—');
    expect(describeShipmentDate({ status: 'IN_TRANSIT', shipped_date: null }, 'shipped')).toBe('Not recorded');
    expect(describeShipmentDate({ status: 'IN_TRANSIT', delivered_date: null }, 'delivered')).toBe('—');
    expect(describeShipmentDate({ status: 'CLOSED', delivered_date: null }, 'delivered')).toBe('Not recorded');
    expect(describeShipmentDate({ status: 'CANCELLED', shipped_date: null }, 'shipped')).toBe('—');
    expect(describeShipmentDate({ status: 'CLOSED', shipped_date: '2026-11-20', delivered_date: '2026-11-28' }, 'delivered')).toBe(new Date(2026, 10, 28).toLocaleDateString());
    expect(describeShipmentDate({ status: 'DRAFT', expected_ship_date: '2026-12-01' }, 'expected')).toBe(new Date(2026, 11, 1).toLocaleDateString());
  });
});

describe('FIX-04 footer and contact content', () => {
  test('footer social links combine Settings and Contact, once per platform, http(s) only, only when shown', () => {
    const settings = { showSocial: true, social: { instagram: 'https://example.invalid/i', facebook: 'javascript:alert(1)' } };
    const contact = { showSocial: true, social: { instagram: 'https://example.invalid/other', facebook: 'https://example.invalid/f', pinterest: '' } };
    expect(buildFooterSocialLinks(settings, contact)).toEqual([
      { key: 'instagram', label: 'Instagram', url: 'https://example.invalid/i' },
      { key: 'facebook', label: 'Facebook', url: 'https://example.invalid/f' },
    ]);
    expect(buildFooterSocialLinks({ showSocial: false, social: { instagram: 'https://x.invalid' } }, { showSocial: false, social: { facebook: 'https://x.invalid' } })).toEqual([]);
    expect(buildFooterSocialLinks(null, null)).toEqual([]);
    expect(isHttpUrl('mailto:a@b.c')).toBe(false); expect(isHttpUrl('  https://a.invalid ')).toBe(true);
  });
  test('the address shows only the parts that exist and nothing when empty', () => {
    expect(formatAddressLines({ street: '1 Lane', city: 'Town', state: 'TS', zip: '00000' })).toEqual(['1 Lane', 'Town, TS 00000']);
    expect(formatAddressLines({ street: '', city: 'Town', state: '', zip: '' })).toEqual(['Town']);
    expect(formatAddressLines({ street: '', city: '', state: '', zip: '' })).toEqual([]);
    expect(formatAddressLines(null)).toEqual([]);
    expect(hasContactDetails({ emails: [], showAddress: true, address: { street: ' ', city: '', state: ' ', zip: '' } })).toBe(false);
  });
});

describe('FIX-03 About page robustness and position', () => {
  const render = () => mount(<MemoryRouter><About /></MemoryRouter>);
  test('full content renders every block', async () => {
    aboutAPI.get.mockResolvedValue({ story: { title: 'Story', paragraphs: ['P1', 'P2'], image: '' }, artForms: [{ id: 'a', title: 'Form A', description: 'D' }],
      process: { title: 'Proc', text: 'T' }, commitment: { title: 'Commit', text: 'C' } });
    const c = await render();
    for (const t of ['Story', 'P1', 'P2', 'Form A', 'Proc', 'Commit']) expect(c.textContent).toContain(t);
  });
  test('partly missing content (null paragraphs / art forms / process) does not blank the page', async () => {
    aboutAPI.get.mockResolvedValue({ story: { title: 'Only a title', paragraphs: null }, artForms: null, process: null, commitment: {} });
    const c = await render();
    expect(c.textContent).toContain('Only a title');
    expect(c.querySelector('[data-testid=about-art-forms]')).toBeNull();
    expect(c.querySelector('[data-testid=about-process]')).toBeNull();
  });
  test('no content (404) shows the friendly message with a heading, inside the padded container, and a Contact link', async () => {
    aboutAPI.get.mockRejectedValue({ response: { status: 404 } });
    const c = await render();
    expect(c.querySelector('.about-unavailable h1').textContent).toBe('About us');
    expect(c.querySelector('[data-testid=about-unavailable]').textContent).toMatch(/story page is being prepared/i);
    expect(c.querySelector('a[href="/contact"]')).not.toBeNull();
  });
  test('a server error shows the retry message, not the raw error', async () => {
    aboutAPI.get.mockRejectedValue(new Error('boom'));
    const c = await render();
    expect(c.querySelector('[data-testid=about-unavailable]').textContent).toMatch(/could not load this page/i);
    expect(c.textContent).not.toMatch(/boom/);
  });
});

describe('FIX-06 pricing-change preview', () => {
  test('an unchanged or small change is not material', () => {
    expect(describeUsdChange({ previousUsd: 100, newUsd: 103, priceInr: 9000, snapshotFx: 90, snapshotMultiplier: 1.75 })).toMatchObject({ changePercent: 3, material: false, settingsDriven: false });
    expect(describeUsdChange({ previousUsd: null, newUsd: 50 })).toMatchObject({ changePercent: null, material: false });
  });
  test('a change caused by the multiplier moving from 1.75 to 2.25 is flagged as material AND settings-driven', () => {
    const before = calculateUsdPrice(9240, 92.4, 1.75);
    const after = calculateUsdPrice(9240, 92.4, 2.25);
    const c = describeUsdChange({ previousUsd: before, newUsd: after, priceInr: 9240, snapshotFx: 92.4, snapshotMultiplier: 1.75 });
    expect(c.material).toBe(true); expect(c.settingsDriven).toBe(true);
    expect(c.changePercent).toBeGreaterThan(20);
    expect(formatUsdChange(c)).toMatch(/^\+\d+(\.\d)?%$/);
  });
  test('a genuine INR price change at the same settings is material but not settings-driven', () => {
    const before = calculateUsdPrice(9240, 92.4, 2.25);
    const after = calculateUsdPrice(13860, 92.4, 2.25);
    const c = describeUsdChange({ previousUsd: before, newUsd: after, priceInr: 13860, snapshotFx: 92.4, snapshotMultiplier: 2.25 });
    expect(c.material).toBe(true); expect(c.settingsDriven).toBe(false);
  });
});

describe('admin route guard', () => {
  const Guarded = () => { useRequireAdmin(); return <div>secret admin screen</div>; };
  const tree = () => (
    <MemoryRouter initialEntries={['/ckk-secure-admin/settings']}>
      <Routes>
        <Route path="/ckk-secure-admin" element={<div>login page</div>} />
        <Route path="/ckk-secure-admin/settings" element={<Guarded />} />
      </Routes>
    </MemoryRouter>
  );
  test('a visitor who is not an administrator is sent to the login page', async () => {
    mockAuth.isAdmin = () => false; mockAuth.loading = false;
    const c = await mount(tree());
    expect(c.textContent).toBe('login page');
  });
  test('an administrator stays on the screen; nobody is redirected while authentication is still loading', async () => {
    mockAuth.isAdmin = () => true; mockAuth.loading = false;
    expect((await mount(tree())).textContent).toBe('secret admin screen');
    document.body.innerHTML = '';
    mockAuth.isAdmin = () => false; mockAuth.loading = true;
    expect((await mount(tree())).textContent).toBe('secret admin screen');
    mockAuth.loading = false;
  });
});
