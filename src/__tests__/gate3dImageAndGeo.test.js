// Manual Test 1 failures: W2.3 (image frame / placeholder) and SUP-CUR-5 (pricing country; since 2026-12-27 the access location, which ?geo= cannot change).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { CurrencyProvider } from '../context/CurrencyContext';
import { RequestCartProvider } from '../context/RequestCartContext';
import ArtDetails from '../pages/ArtDetails';
import { shouldResetTestState, clearTestState, withoutResetParam, TEST_STATE_KEYS } from '../utils/testState';

jest.mock('../services/api', () => ({
  artworksAPI: { getById: jest.fn() },
  categoriesAPI: { getById: jest.fn(), getAll: jest.fn() },
}));
const { artworksAPI, categoriesAPI } = require('../services/api');
const fs = require('fs');
const path = require('path');

global.IS_REACT_ACT_ENVIRONMENT = true;

// The simulated NETWORK country of the visitor; the server's answer depends only on it.
let mockNetwork = 'US';
const mockAnswer = () => (mockNetwork && mockNetwork !== 'IN' ? { mode: 'shown', country: mockNetwork } : { mode: 'inquiry', country: mockNetwork });
jest.mock('../services/storefront', () => ({ fetchAccess: () => Promise.resolve(mockAnswer()) }));
const answered = (record) => ({ ...record, public_pricing: mockAnswer().mode, pricing_for: mockNetwork });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m }; };

beforeEach(() => {
  window.scrollTo = () => {};
  window.sessionStorage.clear();
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ country_code: 'US', source: 'fallback' }) }));
});

async function mount(ui, url = '/') {
  window.history.pushState({}, '', url);
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(ui); });
  return { container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}

describe('local test reset', () => {
  test('clears the synthetic list, confirmation and notice, and only those', () => {
    const s = mem();
    for (const k of TEST_STATE_KEYS) s.setItem(k, 'x');
    s.setItem('authToken', 'keep');
    clearTestState(s);
    expect([...s._m.keys()]).toEqual(['authToken']);
    expect(shouldResetTestState('?resetTestState=1', true)).toBe(true);
    expect(shouldResetTestState('?resetTestState=1', false)).toBe(false);
    expect(withoutResetParam('?resetTestState=1&x=2')).toBe('?x=2');
  });
});

describe('the address bar cannot choose a price', () => {
  const ART = {
      id: 'G3R-01', title: 'Lotus Mandala', category: 'dot-mandala', description: 'Synthetic.', materials: 'x', status: 'IN_STOCK', availability: 'IN_STOCK', image: null,
      price: null, price_inr: null, price_usd: null,
      sizes: [
        { id: 1, size_label: 'Small', price: '1000.00', price_usd: 24, availability: 'IN_STOCK' },
        { id: 2, size_label: 'Medium', price: '2000.00', price_usd: 49, availability: 'IN_STOCK' },
        { id: 3, size_label: 'Large', price: '3000.00', price_usd: 73, availability: 'UNAVAILABLE' },
        { id: 4, size_label: 'XL', price: '4000.00', price_usd: 97.99, availability: 'UNAVAILABLE' },
      ],
    };
  const rows = (c) => [...c.querySelectorAll('.art-specifications li')].map((l) => l.textContent.replace(/\s+/g, ' ').trim());
  const open = async (at) => {
    artworksAPI.getById.mockImplementation(async () => answered(ART));
    categoriesAPI.getById.mockResolvedValue({ id: 'dot-mandala', name: 'Dot Mandala' });
    window.localStorage.setItem('pricingCountry', 'US');
    const mounted = await mount(
      <MemoryRouter initialEntries={[at]}>
        <CurrencyProvider><RequestCartProvider>
          <Routes><Route path="/art/:artId" element={<ArtDetails />} /></Routes>
        </RequestCartProvider></CurrencyProvider>
      </MemoryRouter>, at);
    await settle();
    return mounted;
  };

  test('a UK network sees the UK prices, with no percentage stated: $27.60 / $56.35 / $83.95 / $112.69', async () => {
    mockNetwork = 'GB';
    const { container, unmount } = await open('/art/G3R-01?geo=US');
    expect(rows(container)[0]).toBe('Size: Small | Price: $27.60');
    expect(rows(container)[1]).toBe('Size: Medium | Price: $56.35');
    expect(rows(container)[2]).toMatch(/^Size: Large \| Price: \$83\.95/);
    expect(rows(container)[3]).toMatch(/^Size: XL \| Price: \$112\.69/);
    expect(container.querySelector('.art-details').textContent).not.toMatch(/15%|markup/i);
    await unmount();
  });

  test('an India network sees none, whatever ?geo= and stored values say', async () => {
    mockNetwork = 'IN';
    window.sessionStorage.setItem('geoOverride', 'US');
    const { container, unmount } = await open('/art/G3R-01?geo=US&country=US');
    expect(container.querySelector('.art-details').textContent).not.toMatch(/[$\u20b9]\s?\d/);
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
