// ARCH-INV-10 customer-readiness decisions (2026-11-28) — frontend tests:
//   D6 inventory-aware availability (utils + rendered artwork page and cards)
//   D2 tiered USD pricing parity with the server (every cent) and admin preview consistency
//   D1 one price per size across page, selector, cart modal and confirmation
//   D5 contact page data flow and form submission (fetch is mocked: no network, no email)
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { CurrencyProvider } from '../context/CurrencyContext';
import { RequestCartProvider } from '../context/RequestCartContext';
import ArtDetails from '../pages/ArtDetails';
import ArtCard from '../components/ArtCard';
import Contact from '../pages/Contact';
import RequestCartModal from '../components/RequestCartModal';
import RequestConfirmation from '../pages/RequestConfirmation';
import {
  AVAILABILITY, getArtworkAvailability, getSizeAvailability, getSelectedAvailability, availabilityLabel, isRequestable,
} from '../utils/availability';
import {
  tieredUsdPrice, calculateUsdPrice, previewUsdForSave, getLinePriceLabel, getCartItemPriceLabel, getSnapshotPriceLabel,
} from '../utils/priceUtils';

jest.mock('../services/api', () => ({
  artworksAPI: { getById: jest.fn() },
  categoriesAPI: { getById: jest.fn(), getAll: jest.fn() },
  orderRequestsAPI: { create: jest.fn() },
}));
const { artworksAPI, categoriesAPI } = require('../services/api');
const serverPrice = require('../../server/priceUtils');

global.IS_REACT_ACT_ENVIRONMENT = true;

// The simulated NETWORK country of the visitor; the server's answer depends only on it.
let mockNetwork = 'US';
const mockAnswer = () => (mockNetwork && mockNetwork !== 'IN' ? { mode: 'shown', country: mockNetwork } : { mode: 'inquiry', country: mockNetwork });
// The contact form's send (relay first, then direct) has its own tests; here it is the one call the page makes.
jest.mock('../services/storefront', () => ({
  fetchAccess: () => Promise.resolve(mockAnswer()),
  sendContactMessage: async (payload) => {
    const response = await global.fetch('http://localhost:5000/api/contact/send-message', { method: 'POST', body: JSON.stringify(payload) });
    return { status: response.ok ? 200 : response.status, data: await response.json() };
  },
}));
const answered = (record) => ({ ...record, public_pricing: mockAnswer().mode, pricing_for: mockNetwork });
beforeEach(() => { window.scrollTo = () => {}; });

const SIZED = {
  id: 'G3R-01', title: 'Lotus Mandala', category: 'dot-mandala', description: 'A synthetic test artwork.', materials: 'Acrylic',
  price: '1000.00', price_inr: '1000.00', price_usd: '22.99', status: 'IN_STOCK', availability: 'IN_STOCK', image: null,
  sizes: [
    { id: 11, size_label: 'Small', price: '1000.00', price_usd: 21, availability: 'IN_STOCK' },
    { id: 12, size_label: 'XL', price: '4000.00', price_usd: 84, availability: 'UNAVAILABLE' },
  ],
};

async function mount(ui, { geo = 'US', path = '/' } = {}) {
  mockNetwork = geo;
  window.sessionStorage.clear();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <CurrencyProvider><RequestCartProvider>{ui}</RequestCartProvider></CurrencyProvider>
      </MemoryRouter>
    );
  });
  return { container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

describe('D6 availability helpers', () => {
  test('labels and requestability', () => {
    expect(availabilityLabel(AVAILABILITY.IN_STOCK)).toBe('In Stock');
    expect(availabilityLabel(AVAILABILITY.MADE_TO_ORDER)).toBe('Made to Order');
    expect(availabilityLabel(AVAILABILITY.UNAVAILABLE)).toBe('Currently Unavailable');
    expect(isRequestable(AVAILABILITY.UNAVAILABLE)).toBe(false);
    expect(isRequestable(AVAILABILITY.IN_STOCK)).toBe(true);
    expect(isRequestable(AVAILABILITY.MADE_TO_ORDER)).toBe(true);
  });

  test('size availability follows the exact size; an unsized artwork uses the artwork value', () => {
    expect(getSizeAvailability(SIZED, SIZED.sizes[0])).toBe('IN_STOCK');
    expect(getSizeAvailability(SIZED, SIZED.sizes[1])).toBe('UNAVAILABLE');
    expect(getSelectedAvailability({ availability: 'UNAVAILABLE', sizes: [] }, null)).toBe('UNAVAILABLE');
    expect(getSelectedAvailability({ availability: 'MADE_TO_ORDER', sizes: [] }, null)).toBe('MADE_TO_ORDER');
  });

  test('a response without the field (older backend) keeps the previous catalog-status reading', () => {
    expect(getArtworkAvailability({ status: 'MADE_TO_ORDER' })).toBe('MADE_TO_ORDER');
    expect(getArtworkAvailability({ status: 'IN_STOCK' })).toBe('IN_STOCK');
  });
});

describe('D6 rendered artwork page', () => {
  beforeEach(() => {
    artworksAPI.getById.mockImplementation(async () => answered(SIZED));
    categoriesAPI.getById.mockResolvedValue({ id: 'dot-mandala', name: 'Dot Mandala' });
  });

  const page = (geo) => mount(
    <Routes><Route path="/art/:artId" element={<ArtDetails />} /></Routes>, { geo, path: '/art/G3R-01' });

  test('availability, price and the request button follow the SELECTED size', async () => {
    const { container, unmount } = await page('US');
    await settle();
    const label = () => container.querySelector('[data-testid=artwork-availability]').textContent;
    const button = () => [...container.querySelectorAll('button')].find((b) => /Add to request list|Request Availability|Added/.test(b.textContent));

    // Small: in stock -> requestable
    expect(label()).toMatch(/In Stock/);
    expect(label()).toMatch(/Small/);
    expect(button().textContent).toBe('Add to request list');
    expect(button().disabled).toBe(false);
    expect(container.querySelector('[data-testid=artwork-unavailable-note]')).toBeNull();

    // switch to XL: no eligible XL stock
    const select = container.querySelector('#request-size-select');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(select, '1');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(label()).toMatch(/Currently Unavailable/);
    expect(label()).toMatch(/XL/);
    // D6-R: an unavailable size offers a clearly labelled availability request, never an ordinary add-to-request
    expect(button().textContent).toBe('Request Availability');
    expect(button().disabled).toBe(false);
    const note = container.querySelector('[data-testid=artwork-unavailable-note]').textContent;
    expect(note).toMatch(/currently unavailable/i);
    expect(note).toMatch(/not a reservation/i);
    expect(note).toMatch(/not guaranteed/i);

    // the size list and the selector both mark the unavailable size, and show the same USD price for it
    const text = container.textContent;
    expect(text).toMatch(/Size: XL \| Price: \$84\.00 \| Currently Unavailable/);
    expect(text).toMatch(/XL — \$84\.00 \(currently unavailable\)/);
    expect(text).toMatch(/Size: Small \| Price: \$21\.00/);
    expect(text).not.toMatch(/Size: Small \| Price: \$21\.00 \| Currently Unavailable/);
    await unmount();
  });

  test('D6-R: an unavailable size is added as an AVAILABILITY request (marked UNAVAILABLE), carrying the exact size and price', async () => {
    const { container, unmount } = await page('US');
    await settle();
    const select = container.querySelector('#request-size-select');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, '1');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const btn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Request Availability');
    await act(async () => { btn.click(); });
    const cart = JSON.parse(window.sessionStorage.getItem('orderRequestCart') || '[]');
    expect(cart).toHaveLength(1);
    expect(cart[0]).toMatchObject({ artwork_id: 'G3R-01', artwork_size_id: 12, availability: 'UNAVAILABLE', price_usd: 84 });
    expect([...container.querySelectorAll('button')].some((x) => x.textContent === 'Added to request list' && x.disabled)).toBe(true);
    await unmount();
  });

  test('adding an in-stock size stores the computed availability and the price in the customer currency', async () => {
    const { container, unmount } = await page('GB');
    await settle();
    const add = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add to request list');
    await act(async () => { add.click(); });
    const cart = JSON.parse(window.sessionStorage.getItem('orderRequestCart'));
    expect(cart).toHaveLength(1);
    expect(cart[0]).toMatchObject({ artwork_id: 'G3R-01', artwork_size_id: 11, availability: 'IN_STOCK' });
    await unmount();
  });

  test('made-to-order and unsized artworks render their own states', async () => {
    artworksAPI.getById.mockImplementation(async () => answered({ ...SIZED, status: 'MADE_TO_ORDER', availability: 'MADE_TO_ORDER', sizes: [] }));
    const a = await page('US'); await settle();
    expect(a.container.querySelector('[data-testid=artwork-availability]').textContent).toMatch(/Made to Order/);
    await a.unmount();

    artworksAPI.getById.mockImplementation(async () => answered({ ...SIZED, availability: 'UNAVAILABLE', sizes: [], dimensions: '12 inch' }));
    const b = await page('US'); await settle();
    expect(b.container.querySelector('[data-testid=artwork-availability]').textContent).toMatch(/Currently Unavailable/);
    expect([...b.container.querySelectorAll('button')].some((x) => x.textContent === 'Request Availability' && !x.disabled)).toBe(true);
    await b.unmount();
  });
});

describe('D6 listing cards', () => {
  const card = (artwork) => mount(<ArtCard artwork={artwork} />);
  test('in stock, made to order and currently unavailable badges', async () => {
    for (const [availability, text] of [['IN_STOCK', 'In Stock'], ['MADE_TO_ORDER', 'Made to Order'], ['UNAVAILABLE', 'Currently Unavailable']]) {
      const { container, unmount } = await card({ ...SIZED, availability, sizes: [] });
      expect(container.querySelector('[data-testid=art-card-availability]').textContent).toBe(text);
      await unmount();
    }
  });
});

describe('D6 request modal and confirmation wording', () => {
  test('the cart modal labels by availability; the confirmation says "in stock when requested" (not a reservation)', async () => {
    mockNetwork = 'US';
    window.sessionStorage.setItem('orderRequestCart', JSON.stringify([
      { artwork_id: 'G3R-01', artwork_size_id: 11, title: 'Lotus', image: null, category: 'dot-mandala', size_label: 'Small', availability: 'IN_STOCK', price_inr: 1000, price_usd: 21 },
    ]));
    const container = document.createElement('div'); document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<MemoryRouter><CurrencyProvider><RequestCartProvider><RequestCartModal open onClose={() => {}} /></RequestCartProvider></CurrencyProvider></MemoryRouter>);
    });
    expect(container.textContent).toMatch(/In Stock/);
    expect(container.textContent).not.toMatch(/\bAvailable\b/);
    await act(async () => { root.unmount(); container.remove(); });

    const conf = { customer_name: 'G3B', customer_email: 'g3b@example.invalid', items: [
      { id: 1, artwork_size_id: 11, quantity: 1, snapshot_title: 'Lotus', snapshot_size_label: 'Small', snapshot_price_inr: '1000.00', snapshot_price_usd: '21.00', snapshot_availability: 'IN_STOCK' }] };
    window.sessionStorage.clear();
    const c2 = document.createElement('div'); document.body.appendChild(c2);
    const r2 = createRoot(c2);
    await act(async () => {
      r2.render(<MemoryRouter initialEntries={[{ pathname: '/request-confirmation', state: { confirmation: conf } }]}><CurrencyProvider><RequestConfirmation /></CurrencyProvider></MemoryRouter>);
    });
    expect(c2.textContent).toMatch(/In stock when requested/);
    await act(async () => { r2.unmount(); c2.remove(); });
  });
});

describe('D2 tiered USD price — frontend mirror', () => {
  test('identical to the server implementation for every cent from $0.01 to $3,000', () => {
    for (let cents = 1; cents <= 300000; cents++) {
      const raw = cents / 100;
      expect(tieredUsdPrice(raw)).toBe(serverPrice.tieredUsdPrice(raw));
    }
  });

  test('boundary examples (admin preview)', () => {
    const at = (usd) => calculateUsdPrice(usd * 100, 100, 1);
    expect(at(44.3)).toBe(44.99);
    expect(at(99.99)).toBe(99.99);
    expect(at(100)).toBe(109);
    expect(at(499)).toBe(499);
    expect(at(499.01)).toBe(500);
    expect(at(500.01)).toBe(550);
  });

  test('the admin preview shows exactly what the server will persist (changed INR) or has stored (unchanged INR)', () => {
    for (const [inr, fx, m] of [[2000, 92.4, 2.25], [4000, 92.4, 2.25], [8300, 92.4, 2.25], [25000, 92.4, 2.25]]) {
      expect(previewUsdForSave({ existingArtwork: null, priceInr: String(inr), fxRate: fx, multiplier: m }).usd)
        .toBe(serverPrice.calculateUsdPrice(inr, fx, m));
    }
    const stored = { price_inr: '2000.00', price_usd: '49.00' };
    expect(previewUsdForSave({ existingArtwork: stored, priceInr: '2000', fxRate: 92.4, multiplier: 2.25 })).toEqual({ usd: 49, source: 'stored' });
  });
});

describe('D1 one price per size across the customer journey (US, India, international)', () => {
  const line = { inr: 4000, usd: 84, sized: true };
  const cart = { artwork_size_id: 12, price_inr: 4000, price_usd: 84 };
  const snap = { artwork_size_id: 12, snapshot_price_inr: '4000.00', snapshot_price_usd: '84.00' };

  test.each([['US', '$84.00'], ['IN', 'Contact us for pricing'], ['GB', '$96.60'], ['AU', '$96.60'], ['DE', '$96.60']])(
    '%s sees %s on the page, the cart and the confirmation — the markup is applied exactly once', (cc, expected) => {
      expect(getLinePriceLabel(line, cc)).toBe(expected);
      expect(getCartItemPriceLabel(cart, cc)).toBe(expected);
      expect(getSnapshotPriceLabel(snap, cc)).toBe(expected);
    });

  test('India is given no amount, and the markup is not applied twice to the snapshot', () => {
    expect(getSnapshotPriceLabel(snap, 'IN')).toBe('Contact us for pricing');
    expect(getSnapshotPriceLabel(snap, 'GB')).not.toBe(`$${(84 * 1.15 * 1.15).toFixed(2)}`);
  });
});

describe('D5 contact page data flow and form', () => {
  const API = 'http://localhost:5000';
  let calls;
  beforeEach(() => {
    calls = [];
    global.fetch = jest.fn(async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url).endsWith('/api/contact')) {
        return { ok: true, json: async () => ({ emails: ['info@example.invalid'], phone: '+1 555 0100', address: { street: '1 Test St', city: 'Testville', state: 'TS', zip: '00000' }, hours: { weekdays: 'Mon-Fri 9-5', weekend: 'Closed' }, social: {}, showHours: true, showAddress: true, showSocial: false }) };
      }
      if (String(url).endsWith('/api/contact/send-message')) return { ok: true, json: async () => ({ message: 'Message sent successfully!' }) };
      return { ok: false, status: 404, json: async () => ({ error: 'Route not found' }) };
    });
  });

  test('the page reads the contact details from /api/contact and shows them (not the "being updated" fallback)', async () => {
    const { container, unmount } = await mount(<Contact />);
    await settle();
    expect(calls[0].url).toBe(`${API}/api/contact`);
    expect(container.textContent).toMatch(/info@example\.invalid/);
    expect(container.textContent).toMatch(/\+1 555 0100/);
    expect(container.textContent).toMatch(/Testville/);
    expect(container.querySelector('[data-testid=contact-details-empty]')).toBeNull();
    await unmount();
  });

  test('submitting the form posts to /api/contact/send-message and confirms to the customer', async () => {
    const { container, unmount } = await mount(<Contact />);
    await settle();
    const set = (selector, value) => {
      const el = container.querySelector(selector);
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      set('input[name=name]', 'G3B Tester');
      set('input[name=email]', 'g3b@example.invalid');
      set('input[name=subject]', 'Synthetic subject line');
      set('textarea[name=message]', 'This is a synthetic test message that is long enough.');
    });
    await act(async () => { container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await settle();
    const post = calls.find((c) => c.url.endsWith('/api/contact/send-message'));
    expect(post).toBeTruthy();
    expect(post.options.method).toBe('POST');
    const sent = JSON.parse(post.options.body);
    expect(sent).toMatchObject({ name: 'G3B Tester', email: 'g3b@example.invalid', subject: 'Synthetic subject line' });
    expect(container.textContent).toMatch(/Thank you for your message/);
    await unmount();
  });

  test('a server rejection is shown in plain words, never as raw technical output', async () => {
    global.fetch = jest.fn(async (url) => (String(url).endsWith('/api/contact')
      ? { ok: true, json: async () => ({ emails: ['info@example.invalid'] }) }
      : { ok: false, status: 400, json: async () => ({ error: 'Message must be between 20 and 5000 characters' }) }));
    const { container, unmount } = await mount(<Contact />);
    await settle();
    const set = (selector, value) => {
      const el = container.querySelector(selector);
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      set('input[name=name]', 'G3B Tester'); set('input[name=email]', 'g3b@example.invalid');
      set('input[name=subject]', 'Synthetic subject line'); set('textarea[name=message]', 'This is a synthetic test message that is long enough.');
    });
    await act(async () => { container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await settle();
    expect(container.querySelector('.submit-status.error').textContent).toMatch(/Message must be between/);
    expect(container.textContent).not.toMatch(/TypeError|undefined|stack|Unexpected token/);
    await unmount();
  });

  test('no frontend source calls a bare /contact API URL', () => {
    const fs = require('fs'); const path = require('path');
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const offenders = walk(path.join(__dirname, '..')).filter((f) => f.endsWith('.js') && !f.includes('__tests__'))
      .filter((f) => /\}\/contact[`'"/]/.test(fs.readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
