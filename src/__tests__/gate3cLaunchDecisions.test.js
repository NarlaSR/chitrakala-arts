// ARCH-INV-10 launch decisions (2026-11-28) — frontend tests for D1-Q (exact quotes), D2-M (size USD preview),
// D6-R (Request Availability) and the admin visibility of quotes and availability requests.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { CurrencyProvider } from '../context/CurrencyContext';
import { RequestCartProvider } from '../context/RequestCartContext';
import RequestCartModal from '../components/RequestCartModal';
import RequestConfirmation from '../pages/RequestConfirmation';
import AdminOrderRequests from '../pages/AdminOrderRequests';
import {
  internationalUsd, getLinePrice, getLinePriceLabel, getPriceForCountry, getStartingPriceForCountry, getCartTotal,
  getStoredQuote, getStoredQuoteLabel, getDisplayedPricePayload, previewSizeUsd, calculateUsdPrice,
} from '../utils/priceUtils';

jest.mock('../services/api', () => ({
  orderRequestsAPI: { create: jest.fn(), getAll: jest.fn(), getById: jest.fn(), getReservationCandidates: jest.fn() },
}));
const mockAuth = { logout: () => {}, isAdmin: () => true, loading: false }; // stable identity: the page effects depend on it
jest.mock('../context/AuthContext', () => ({ useAuth: () => mockAuth }));
const { orderRequestsAPI } = require('../services/api');
const serverQuote = require('../../server/quotePricing');
const serverPrice = require('../../server/priceUtils');

global.IS_REACT_ACT_ENVIRONMENT = true;

// The simulated NETWORK country of the visitor; the server's answer depends only on it.
let mockNetwork = 'US';
const mockAnswer = () => (mockNetwork && mockNetwork !== 'IN' ? { mode: 'shown', country: mockNetwork } : { mode: 'inquiry', country: mockNetwork });
jest.mock('../services/storefront', () => ({ fetchAccess: () => Promise.resolve(mockAnswer()) }));
const answered = (record) => ({ ...record, public_pricing: mockAnswer().mode, pricing_for: mockNetwork });
beforeEach(() => { window.scrollTo = () => {}; jest.clearAllMocks(); });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

async function mount(ui, { geo = 'US', entries = ['/'] } = {}) {
  mockNetwork = geo;
  window.sessionStorage.clear();
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<MemoryRouter initialEntries={entries}><CurrencyProvider><RequestCartProvider>{ui}</RequestCartProvider></CurrencyProvider></MemoryRouter>);
  });
  return { container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}

describe('D1 / D1-Q — one price rule, identical to the server', () => {
  test('internationalUsd equals the server rule for every cent from $0.01 to $2,000 (markup applied once, whole-cent rounding)', () => {
    for (let cents = 1; cents <= 200000; cents++) {
      const usd = cents / 100;
      expect(internationalUsd(usd)).toBe(serverQuote.internationalUsd(usd));
    }
    expect(internationalUsd(84)).toBe(96.6);
    expect(internationalUsd(40.99)).toBe(47.14);
    expect(internationalUsd(21)).toBe(24.15);
    expect(internationalUsd(internationalUsd(84))).not.toBe(internationalUsd(84)); // a second application would change it
  });

  test('getLinePrice gives no India amount / USD / USD+15% and no cross-currency fallback', () => {
    const line = { inr: 4000, usd: 84 };
    expect(getLinePrice(line, 'IN')).toBeNull(); // inquiry-only since 2026-12-27
    expect(getLinePriceLabel(line, 'IN')).toBe('Contact us for pricing');
    expect(getLinePrice(line, 'US')).toEqual({ amount: 84, currency: 'USD' });
    expect(getLinePrice(line, 'GB')).toEqual({ amount: 96.6, currency: 'USD' });
    expect(getLinePrice({ inr: 4000, usd: null }, 'US')).toBeNull();
    expect(getLinePrice({ inr: 4000, usd: null }, 'FR')).toBeNull();
    expect(getLinePrice({ inr: null, usd: 84 }, 'IN')).toBeNull();
    expect(getLinePriceLabel({ inr: 4000, usd: null }, 'US')).toBe('Price on request');
  });

  test('every price surface uses the same function (page price, cards "Prices from", line label)', () => {
    const art = { price_inr: 4000, price_usd: 84, sizes: [{ price: 4000, price_usd: 84 }, { price: 8000, price_usd: 169 }] };
    expect(getPriceForCountry(art, 'IN').price).toBeNull();
    expect(getStartingPriceForCountry(art, 'IN')).toBeNull();
    for (const cc of ['US', 'GB']) {
      expect(getPriceForCountry(art, cc).price).toBe(getLinePrice({ inr: 4000, usd: 84 }, cc).amount);
      expect(getStartingPriceForCountry(art, cc).price).toBe(getLinePrice({ inr: 4000, usd: 84 }, cc).amount);
    }
    expect(getStartingPriceForCountry({ sizes: [{ price: 1, price_usd: null }, { price: 2, price_usd: null }] }, 'US')).toBeNull();
  });

  test('getCartTotal sums in whole cents and refuses a mixed or unpriced request', () => {
    const items = [{ price_inr: 4000, price_usd: 40.99 }, { price_inr: 8000, price_usd: 80.99 }, { price_inr: 100, price_usd: 0.1 }];
    expect(getCartTotal(items, 'US')).toEqual({ amount: 122.08, currency: 'USD' });   // 40.99 + 80.99 + 0.10, no float drift
    expect(getCartTotal(items, 'GB').amount).toBe((47.14 * 100 + 93.14 * 100 + 0.12 * 100) / 100);
    expect(getCartTotal(items, 'IN')).toBeNull();
    expect(getCartTotal([...items, { price_inr: 5, price_usd: null }], 'US')).toBeNull();
    expect(getCartTotal([], 'US')).toBeNull();
  });

  test('the displayed-price payload and the stored quote helpers', () => {
    expect(getDisplayedPricePayload({ price_inr: 4000, price_usd: 84 }, 'GB')).toEqual({ displayed_unit_price: 96.6, displayed_currency: 'USD' });
    expect(getDisplayedPricePayload({ price_inr: 4000, price_usd: null }, 'US')).toEqual({ displayed_unit_price: null }); // shown as “Price on request”
    const stored = { quoted_currency: 'USD', quoted_unit_price: '96.60', quoted_line_total: '193.20', quantity: 2, quote_country_code: 'GB', quote_basis: 'USD_INTL_15' };
    expect(getStoredQuote(stored)).toMatchObject({ currency: 'USD', unitPrice: 96.6, lineTotal: 193.2, quantity: 2, countryCode: 'GB' });
    expect(getStoredQuoteLabel(stored)).toBe('$96.60 × 2 = $193.20');
    expect(getStoredQuoteLabel({ ...stored, quantity: 1, quoted_line_total: '96.60' })).toBe('$96.60');
    expect(getStoredQuote({ quoted_unit_price: null })).toBeNull();
  });
});

describe('D2-M — admin preview of a size USD price', () => {
  const fx = 92.4; const m = 2.25;
  test('unchanged INR shows the published price (stored or legacy); changed or new INR shows the tiers', () => {
    expect(previewSizeUsd({ existingSize: { price: '2000.00', price_usd: 48.99, price_usd_stored: true }, priceInr: '2000', fxRate: fx, multiplier: m }))
      .toEqual({ usd: 48.99, source: 'stored' });
    expect(previewSizeUsd({ existingSize: { price: '2000.00', price_usd: 49, price_usd_stored: false }, priceInr: 2000, fxRate: fx, multiplier: m }))
      .toEqual({ usd: 49, source: 'legacy' });
    expect(previewSizeUsd({ existingSize: { price: '2000.00', price_usd: 49, price_usd_stored: false }, priceInr: 2100, fxRate: fx, multiplier: m }))
      .toEqual({ usd: calculateUsdPrice(2100, fx, m), source: 'calculated' });
    expect(previewSizeUsd({ existingSize: undefined, priceInr: '8000', fxRate: fx, multiplier: m }))
      .toEqual({ usd: serverPrice.calculateUsdPrice(8000, fx, m), source: 'calculated' });
    expect(previewSizeUsd({ existingSize: undefined, priceInr: '', fxRate: fx, multiplier: m }).source).toBe('none');
  });

  test('the preview equals the server price in every band and at the $100 / $500 boundaries', () => {
    for (const inr of [4430, 9999, 10000, 14000, 24001, 39900, 49900, 49901, 50000, 50001, 125000]) {
      expect(previewSizeUsd({ existingSize: undefined, priceInr: inr, fxRate: 100, multiplier: 1 }).usd).toBe(serverPrice.calculateUsdPrice(inr, 100, 1));
    }
  });
});

describe('D1-Q / D6-R — the request modal', () => {
  const cart = (extra = []) => [
    { artwork_id: 'A1', artwork_size_id: 11, title: 'Lotus', image: null, category: 'dot-mandala', size_label: 'Small', availability: 'IN_STOCK', price_inr: 1000, price_usd: 21 },
    ...extra,
  ];
  const unavailable = { artwork_id: 'A2', artwork_size_id: 22, title: 'Peacock', image: null, category: 'lippan-art', size_label: 'XL', availability: 'UNAVAILABLE', price_inr: 4000, price_usd: 84 };

  async function openModal(items, geo) {
    mockNetwork = geo;
    window.sessionStorage.clear();
    // lines added by this website record the country their amounts were answered for
    window.sessionStorage.setItem('orderRequestCart', JSON.stringify(items.map((item) => ({ ...item, priced_for: geo }))));
    const container = document.createElement('div'); document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<MemoryRouter><CurrencyProvider><RequestCartProvider><RequestCartModal open onClose={() => {}} /></RequestCartProvider></CurrencyProvider></MemoryRouter>);
    });
    return { container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
  }

  test('shows the request total in the customer currency and an availability notice only when needed', async () => {
    const stock = await openModal(cart(), 'US');
    expect(stock.container.querySelector('[data-testid=request-total]').textContent).toMatch(/\$21\.00/);
    expect(stock.container.querySelector('[data-testid=availability-request-notice]')).toBeNull();
    await stock.unmount();

    const mixed = await openModal(cart([unavailable]), 'GB');
    expect(mixed.container.querySelector('[data-testid=request-total]').textContent).toMatch(/\$120\.75/);      // 24.15 + 96.60
    const notice = mixed.container.querySelector('[data-testid=availability-request-notice]').textContent;
    expect(notice).toMatch(/does not reserve/i); expect(notice).toMatch(/not guaranteed/i); expect(notice).toMatch(/not mean the piece is in stock/i);
    expect(mixed.container.textContent).toMatch(/Availability request/);
    expect(mixed.container.textContent).not.toMatch(/Peacock[\s\S]*In Stock/);
    await mixed.unmount();

    const india = await openModal(cart([unavailable]), 'IN');
    expect(india.container.querySelector('[data-testid=request-total]')).toBeNull();
    expect([...india.container.querySelectorAll('.request-cart-item-price')].map((n) => n.textContent)).toEqual(['Contact us for pricing', 'Contact us for pricing']);
    expect(india.container.textContent).not.toMatch(/₹|\$\d/);
    await india.unmount();
  });

  test('submitting sends the displayed price per line (for the server to verify) and no country', async () => {
    orderRequestsAPI.create.mockResolvedValue({ orderRequest: { id: 1, items: [] } });
    const { container, unmount } = await openModal(cart([unavailable]), 'GB');
    const set = (selector, value) => {
      const el = container.querySelector(selector);
      Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => { set('input[type=text]', 'G3C Tester'); set('input[type=email]', 'g3c@example.invalid'); });
    await act(async () => { container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await settle();
    expect(orderRequestsAPI.create).toHaveBeenCalledTimes(1);
    const payload = orderRequestsAPI.create.mock.calls[0][0];
    expect(payload).not.toHaveProperty('country_code'); // the server uses the access location
    expect(payload).not.toHaveProperty('pricing_country');
    expect(orderRequestsAPI.create.mock.calls[0][1]).toEqual({ showsAmounts: true });
    expect(payload.items).toEqual([
      { artwork_id: 'A1', artwork_size_id: 11, quantity: 1, displayed_unit_price: 24.15, displayed_currency: 'USD' },
      { artwork_id: 'A2', artwork_size_id: 22, quantity: 1, displayed_unit_price: 96.6, displayed_currency: 'USD' },
    ]);
    await unmount();
  });

  test('a price that changed since the item was added gets a plain-language message and keeps the cart', async () => {
    orderRequestsAPI.create.mockRejectedValue({ response: { status: 409, data: { error: 'Item 1: the price shown is out of date.', code: 'QUOTE_MISMATCH' } } });
    const { container, unmount } = await openModal(cart(), 'US');
    const set = (selector, value) => {
      const el = container.querySelector(selector);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => { set('input[type=text]', 'G3C Tester'); set('input[type=email]', 'g3c@example.invalid'); });
    await act(async () => { container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await settle();
    expect(container.querySelector('.request-cart-submit-error').textContent).toBe('The prices in your list have been updated. Please check them and send your request again.');
    expect(JSON.parse(window.sessionStorage.getItem('orderRequestCart'))).toHaveLength(1);
    await unmount();
  });
});

describe('D1-Q / D6-R — the confirmation page', () => {
  const quoted = {
    id: 7, customer_name: 'G3C', customer_email: 'g3c@example.invalid', quote_country_code: 'GB', quote_currency: 'USD', quote_total: '120.75',
    items: [
      { id: 1, artwork_size_id: 11, quantity: 1, snapshot_title: 'Lotus', snapshot_size_label: 'Small', snapshot_price_inr: '1000.00', snapshot_price_usd: '21.00', snapshot_availability: 'IN_STOCK',
        inquiry_type: 'ORDER', quoted_currency: 'USD', quoted_unit_price: '24.15', quoted_line_total: '24.15', quote_country_code: 'GB', quote_basis: 'USD_INTL_15' },
      { id: 2, artwork_size_id: 22, quantity: 1, snapshot_title: 'Peacock', snapshot_size_label: 'XL', snapshot_price_inr: '4000.00', snapshot_price_usd: '84.00', snapshot_availability: 'IN_STOCK',
        inquiry_type: 'AVAILABILITY', quoted_currency: 'USD', quoted_unit_price: '96.60', quoted_line_total: '96.60', quote_country_code: 'GB', quote_basis: 'USD_INTL_15' },
    ],
  };
  const render = (confirmation, geo) => mount(<RequestConfirmation />, { geo, entries: [{ pathname: '/request-confirmation', state: { confirmation } }] });

  test('shows the exact quoted amounts and total, whatever priced country the page is viewed from later', async () => {
    for (const geo of ['GB', 'US']) {
      const { container, unmount } = await render(quoted, geo);
      expect([...container.querySelectorAll('.request-confirmation-item-price')].map((n) => n.textContent)).toEqual(['$24.15', '$96.60']);
      expect(container.querySelector('[data-testid=confirmation-total]').textContent).toMatch(/\$120\.75/);
      await unmount();
    }
  });

  test('no amount is shown to a visitor who has since chosen India', async () => {
    const { container, unmount } = await render(quoted, 'IN');
    expect([...container.querySelectorAll('.request-confirmation-item-price')].map((n) => n.textContent)).toEqual(['Contact us for pricing', 'Contact us for pricing']);
    expect(container.querySelector('[data-testid=confirmation-total]')).toBeNull();
    await unmount();
  });

  test('an availability request is labelled and explained; it is not presented as stock', async () => {
    const { container, unmount } = await render(quoted, 'GB');
    expect(container.querySelectorAll('[data-testid=availability-request-tag]')).toHaveLength(1);
    const copy = container.querySelector('[data-testid=availability-request-copy]').textContent;
    expect(copy).toMatch(/does not reserve/i); expect(copy).toMatch(/not guaranteed/i);
    await unmount();
  });

  test('a request without stored quotes still renders, and no amount is worked out from the catalogue prices', async () => {
    const old = { id: 3, customer_name: 'Old', customer_email: 'old@example.invalid', items: [
      { id: 9, artwork_size_id: 11, quantity: 1, snapshot_title: 'Lotus', snapshot_price_inr: '1000.00', snapshot_price_usd: '21.00', snapshot_availability: 'IN_STOCK' }] };
    const { container, unmount } = await render(old, 'US');
    expect(container.querySelector('.request-confirmation-item-price').textContent).toBe('Price on request');
    expect(container.querySelector('[data-testid=confirmation-total]')).toBeNull();
    expect(container.querySelector('[data-testid=availability-request-tag]')).toBeNull();
    await unmount();
  });
});

describe('D1-Q / D6-R — administrators see quotes and availability requests', () => {
  const list = [
    { id: 10, customer_name: 'Asha', customer_email: 'a@example.invalid', status: 'NEW', item_count: 2, created_at: '2026-11-28T10:00:00Z', has_availability_request: true, quote_total: '120.75', quote_currency: 'USD' },
    { id: 11, customer_name: 'Ben', customer_email: 'b@example.invalid', status: 'NEW', item_count: 1, created_at: '2026-11-28T11:00:00Z', has_availability_request: false, quote_total: null, quote_currency: null },
  ];
  const detail = { ...list[0], customer_message: null, items: [
    { id: 1, artwork_id: 'A1', quantity: 2, snapshot_title: 'Lotus', snapshot_size_label: 'Small', snapshot_price_inr: '1000.00', snapshot_price_usd: '21.00', snapshot_availability: 'IN_STOCK',
      inquiry_type: 'ORDER', quoted_currency: 'USD', quoted_unit_price: '24.15', quoted_line_total: '48.30', quote_country_code: 'GB', quote_basis: 'USD_INTL_15', physical_inventory_id: null },
    { id: 2, artwork_id: 'A2', quantity: 1, snapshot_title: 'Peacock', snapshot_size_label: 'XL', snapshot_price_inr: '4000.00', snapshot_price_usd: '84.00', snapshot_availability: 'IN_STOCK',
      inquiry_type: 'AVAILABILITY', quoted_currency: 'USD', quoted_unit_price: '96.60', quoted_line_total: '96.60', quote_country_code: 'GB', quote_basis: 'USD_INTL_15', physical_inventory_id: null },
    { id: 3, artwork_id: 'A3', quantity: 1, snapshot_title: 'Old line', snapshot_price_inr: '500.00', snapshot_price_usd: null, snapshot_availability: 'IN_STOCK', physical_inventory_id: null },
  ] };

  test('the list flags availability requests and shows the quoted total; the detail shows each line quote, country and basis', async () => {
    orderRequestsAPI.getAll.mockResolvedValue(list);
    orderRequestsAPI.getById.mockResolvedValue(detail);
    const { container, unmount } = await mount(<AdminOrderRequests />);
    await settle();
    const rows = [...container.querySelectorAll('tbody tr')];
    const asha = rows.find((r) => r.textContent.includes('Asha'));
    const ben = rows.find((r) => r.textContent.includes('Ben'));
    expect(asha.querySelector('[data-testid=list-availability-request]')).not.toBeNull();
    expect(asha.textContent).toMatch(/\$120\.75/);
    expect(ben.querySelector('[data-testid=list-availability-request]')).toBeNull();

    await act(async () => { asha.querySelector('button').click(); });
    await settle();
    const quotes = [...container.querySelectorAll('[data-testid=line-quote]')].map((n) => n.textContent.replace(/\s+/g, ' ').trim());
    expect(quotes[0]).toMatch(/\$24\.15 × 2 = \$48\.30/); expect(quotes[0]).toMatch(/GB/); expect(quotes[0]).toMatch(/International \(USD \+ 15%\)/);
    expect(quotes[1]).toMatch(/\$96\.60/);
    expect(quotes[2]).toMatch(/No quote recorded/);
    expect(container.querySelectorAll('[data-testid=line-availability-request]')).toHaveLength(1);
    await unmount();
  });
});
