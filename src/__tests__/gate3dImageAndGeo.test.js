// Manual Test 1 failures: W2.3 (image frame / placeholder) and SUP-CUR-5 (pricing country for ?geo=GB).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter, Routes, Route, Link } from 'react-router-dom';
import { CurrencyProvider, useCurrency } from '../context/CurrencyContext';
import { RequestCartProvider } from '../context/RequestCartContext';
import GeoSync from '../components/GeoSync';
import ArtDetails from '../pages/ArtDetails';
import {
  parseGeoParam, resolveGeoOverride, shouldResetTestState, clearTestState, withoutResetParam,
  isTestOverrideEnabled, currencyForCountry, describePricingCountry, GEO_STORAGE_KEY, TEST_STATE_KEYS,
} from '../utils/geoOverride';

jest.mock('../services/api', () => ({
  artworksAPI: { getById: jest.fn() },
  categoriesAPI: { getById: jest.fn(), getAll: jest.fn() },
}));
const { artworksAPI, categoriesAPI } = require('../services/api');
const fs = require('fs');
const path = require('path');

global.IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m }; };

beforeEach(() => {
  window.scrollTo = () => {};
  window.sessionStorage.clear();
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ country_code: 'US', source: 'fallback' }) }));
});

describe('geo override helpers (SUP-CUR-5)', () => {
  test('parseGeoParam: a valid two-letter code, auto/blank to clear, anything else ignored', () => {
    expect(parseGeoParam('?geo=GB')).toEqual({ kind: 'set', code: 'GB' });
    expect(parseGeoParam('?geo=gb')).toEqual({ kind: 'set', code: 'GB' });
    expect(parseGeoParam('?x=1&geo=IN')).toEqual({ kind: 'set', code: 'IN' });
    expect(parseGeoParam('?geo=auto')).toEqual({ kind: 'clear' });
    expect(parseGeoParam('?geo=')).toEqual({ kind: 'clear' });
    for (const bad of ['?geo=GBR', '?geo=1', '?geo=G', '', '?other=1']) expect(parseGeoParam(bad)).toEqual({ kind: 'none' });
  });

  test('resolveGeoOverride persists for the session, survives links without ?geo=, and ?geo=auto clears it', () => {
    const s = mem();
    expect(resolveGeoOverride({ search: '?geo=GB', storage: s, enabled: true })).toEqual({ code: 'GB', source: 'url', changed: true });
    expect(s.getItem(GEO_STORAGE_KEY)).toBe('GB');
    expect(resolveGeoOverride({ search: '', storage: s, enabled: true })).toEqual({ code: 'GB', source: 'session', changed: false });
    expect(resolveGeoOverride({ search: '?geo=IN', storage: s, enabled: true }).code).toBe('IN');
    expect(resolveGeoOverride({ search: '?geo=auto', storage: s, enabled: true })).toEqual({ code: null, source: null, changed: true });
    expect(s.getItem(GEO_STORAGE_KEY)).toBeNull();
  });

  test('PRODUCTION builds ignore the override completely: a customer cannot pick their own pricing country', () => {
    const s = mem(); s.setItem(GEO_STORAGE_KEY, 'IN');
    expect(resolveGeoOverride({ search: '?geo=IN', storage: s, enabled: false })).toEqual({ code: null, source: null, changed: false });
    const old = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(isTestOverrideEnabled()).toBe(false);
      expect(resolveGeoOverride({ search: '?geo=IN', storage: s }).code).toBeNull();
      expect(shouldResetTestState('?resetTestState=1')).toBe(false);
    } finally { process.env.NODE_ENV = old; }
    expect(isTestOverrideEnabled()).toBe(true);
  });

  test('reset: clears the synthetic cart, confirmation, remembered country, override and notice, and only those', () => {
    const s = mem();
    for (const k of TEST_STATE_KEYS) s.setItem(k, 'x');
    s.setItem('somethingElse', 'keep');
    expect(shouldResetTestState('?resetTestState=1')).toBe(true);
    expect(shouldResetTestState('?geo=GB')).toBe(false);
    clearTestState(s);
    for (const k of TEST_STATE_KEYS) expect(s.getItem(k)).toBeNull();
    expect(s.getItem('somethingElse')).toBe('keep');
    expect(withoutResetParam('?resetTestState=1&geo=GB')).toBe('?geo=GB');
    expect(withoutResetParam('?resetTestState=1')).toBe('');
  });

  test('currencies and descriptions follow policy D1', () => {
    expect(currencyForCountry('IN')).toBe('INR'); expect(currencyForCountry('US')).toBe('USD'); expect(currencyForCountry('GB')).toBe('USD');
    expect(describePricingCountry('GB')).toMatch(/USD \+ 15%/); expect(describePricingCountry('IN')).toMatch(/INR/); expect(describePricingCountry('US')).toMatch(/USD/);
  });
});

describe('CurrencyProvider with ?geo= (the reported failure)', () => {
  const Probe = ({ log }) => { const c = useCurrency(); log.push(c.countryCode); return <span data-testid="cc">{c.countryCode}</span>; };

  async function mount(ui, url) {
    window.history.pushState({}, '', url);
    const container = document.createElement('div'); document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(ui); });
    return { container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
  }

  test('a page opened with ?geo=GB is GB from the very first render — never US — even with US remembered from before', async () => {
    window.localStorage.setItem('pricingCountry', 'US');
    const seen = [];
    const { container, unmount } = await mount(<MemoryRouter><CurrencyProvider><Probe log={seen} /></CurrencyProvider></MemoryRouter>, '/art/G3R-01?geo=GB');
    await settle();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((c) => c === 'GB')).toBe(true);
    expect(container.querySelector('[data-testid=cc]').textContent).toBe('GB');
    expect(global.fetch).not.toHaveBeenCalled();                      // no location lookup when overridden
    await unmount();
  });

  test('an in-app change of ?geo= switches the country at once (GeoSync), and the pill says which country is active', async () => {
    const seen = [];
    const { container, unmount } = await mount(
      <MemoryRouter initialEntries={['/']}>
        <CurrencyProvider>
          <GeoSync />
          <Probe log={seen} />
          <Link to="/art/x?geo=IN" data-testid="to-in">in</Link>
          <Link to="/art/x?geo=GB" data-testid="to-gb">gb</Link>
          <Link to="/art/y" data-testid="plain">plain</Link>
          <Link to="/art/y?geo=auto" data-testid="auto">auto</Link>
        </CurrencyProvider>
      </MemoryRouter>, '/');
    await settle();
    expect(container.querySelector('[data-testid=geo-test-pill]')).toBeNull();           // no override yet
    const click = async (id) => { await act(async () => { container.querySelector(`[data-testid=${id}]`).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); }); await settle(); };
    await click('to-in');
    expect(container.querySelector('[data-testid=cc]').textContent).toBe('IN');
    expect(container.querySelector('[data-testid=geo-test-pill]').textContent).toMatch(/IN.*India: INR/);
    await click('to-gb');
    expect(container.querySelector('[data-testid=cc]').textContent).toBe('GB');
    expect(container.querySelector('[data-testid=geo-test-pill]').textContent).toMatch(/GB.*International: USD \+ 15%/);
    await click('plain');                                                                  // links without ?geo= keep the session override
    expect(container.querySelector('[data-testid=cc]').textContent).toBe('GB');
    await click('auto');
    expect(container.querySelector('[data-testid=geo-test-pill]')).toBeNull();
    expect(window.sessionStorage.getItem(GEO_STORAGE_KEY)).toBeNull();
    await unmount();
  });

  test('the artwork page shows the UK prices at the first paint: $27.60 / $56.35 / $83.95 / $112.69', async () => {
    artworksAPI.getById.mockResolvedValue({
      id: 'G3R-01', title: 'Lotus Mandala', category: 'dot-mandala', description: 'Synthetic.', materials: 'x', status: 'IN_STOCK', availability: 'IN_STOCK', image: null,
      price: null, price_inr: null, price_usd: null,
      sizes: [
        { id: 1, size_label: 'Small', price: '1000.00', price_usd: 24, availability: 'IN_STOCK' },
        { id: 2, size_label: 'Medium', price: '2000.00', price_usd: 49, availability: 'IN_STOCK' },
        { id: 3, size_label: 'Large', price: '3000.00', price_usd: 73, availability: 'UNAVAILABLE' },
        { id: 4, size_label: 'XL', price: '4000.00', price_usd: 97.99, availability: 'UNAVAILABLE' },
      ],
    });
    categoriesAPI.getById.mockResolvedValue({ id: 'dot-mandala', name: 'Dot Mandala' });
    window.localStorage.setItem('pricingCountry', 'US');
    const { container, unmount } = await mount(
      <MemoryRouter initialEntries={['/art/G3R-01?geo=GB']}>
        <CurrencyProvider><RequestCartProvider><GeoSync />
          <Routes><Route path="/art/:artId" element={<ArtDetails />} /></Routes>
        </RequestCartProvider></CurrencyProvider>
      </MemoryRouter>, '/art/G3R-01?geo=GB');
    await settle();
    const rows = [...container.querySelectorAll('.art-specifications li')].map((l) => l.textContent.replace(/\s+/g, ' ').trim());
    expect(rows[0]).toBe('Size: Small | Price: $27.60');
    expect(rows[1]).toBe('Size: Medium | Price: $56.35');
    expect(rows[2]).toMatch(/^Size: Large \| Price: \$83\.95/);
    expect(rows[3]).toMatch(/^Size: XL \| Price: \$112\.69/);
    // D-4: the percentage is not stated on the artwork page (the development-only test-mode pill is not part of it).
    expect(container.querySelector('.art-details').textContent).not.toMatch(/15%|markup/i);
    await unmount();
  });
});

describe('W2.3 image frame, cards and placeholder', () => {
  const read = (...p) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8').replace(/\r\n/g, '\n');
  const block = (css, selector) => { const m = css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`)); return m ? m[1] : ''; };

  test('the picture frame hugs the picture: it does not stretch to the text column, so no blank area appears below it', () => {
    const css = read('src', 'styles', 'ArtDetails.css');
    const frame = block(css, '.art-details-image');
    expect(frame).toMatch(/align-self:\s*start/);
    expect(frame).toMatch(/justify-content:\s*center/);
  });

  test('the whole picture is shown, never cropped or distorted, and is capped in height', () => {
    const css = read('src', 'styles', 'ArtDetails.css');
    const img = block(css, '.art-details-image img');
    expect(img).toMatch(/object-fit:\s*contain/);
    expect(img).toMatch(/height:\s*auto/);
    expect(img).toMatch(/max-width:\s*100%/);
    expect(img).toMatch(/max-height:/);
    const cards = block(read('src', 'styles', 'ArtCard.css'), '.art-card-image img');
    expect(cards).toMatch(/object-fit:\s*contain/);
    expect(cards).not.toMatch(/object-fit:\s*cover/);
  });

  test('the <img> no longer carries the frame class (it used to inherit the frame styles)', () => {
    const js = read('src', 'pages', 'ArtDetails.js');
    expect(js).toMatch(/<div className="art-details-image">/);
    expect(js).not.toMatch(/<img[^>]*className="art-details-image"/s);
  });

  test('the placeholder is a finished, recognisable graphic (not a bare box) and clearly says the photograph is coming', () => {
    const svg = read('public', 'assets', 'images', 'placeholder.svg');
    expect(svg).toMatch(/Photograph coming soon/);
    expect(svg).toMatch(/<circle/);                 // the mandala motif
    expect((svg.match(/<(path|circle|use)\b/g) || []).length).toBeGreaterThan(10);
    expect(svg).toMatch(/viewBox="0 0 600 600"/);
  });
});
