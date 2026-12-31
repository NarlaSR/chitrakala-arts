// Owner decision 2026-12-27: public prices follow the location the site is accessed from. These run the real storefront
// calls, pricing context and screens against a simulated server whose answer depends only on the simulated NETWORK
// country. Nothing a visitor can set in the browser is allowed to change what an India network is shown.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter, Routes, Route, Link } from 'react-router-dom';
import axios from 'axios';
import { CurrencyProvider } from '../context/CurrencyContext';
import { RequestCartProvider } from '../context/RequestCartContext';
import { HomeViewProvider } from '../context/HomeViewContext';
import { resetRelayState, sendContactMessage, UNCONFIRMED_REQUEST } from '../services/storefront';
import PricingNote from '../components/PricingNote';
import RouteChange from '../components/RouteChange';
import ArtCard from '../components/ArtCard';
import Header from '../components/Header';
import Footer from '../components/Footer';
import RequestCartModal, { PRICES_NOT_SHOWN, PRICES_UPDATED } from '../components/RequestCartModal';
import RequestConfirmation from '../pages/RequestConfirmation';
import ArtDetails from '../pages/ArtDetails';
import CategoryPage from '../pages/CategoryPage';
import Home from '../pages/Home';

jest.mock('axios', () => {
  const mocked = { get: jest.fn(), post: jest.fn() };
  mocked.create = () => ({
    get: (url, config) => mocked.get(`api:${url}`, config),
    post: (url, body) => mocked.post(`api:${url}`, body),
    interceptors: { request: { use: () => {} }, response: { use: () => {} } },
  });
  return mocked;
});

global.IS_REACT_ACT_ENVIRONMENT = true;
const AMOUNT = /[$₹]\s?\d/;
const DIRECT = 'http://localhost:5000/api';

// ── the simulated server ───────────────────────────────────────────────────────────────────────────────────────────
let network; // the visitor's network country, or null when unknown
let relayUp; let emergency; let prices; let overrides;
const priced = (country) => Boolean(country) && country !== 'IN' && !emergency;
const record = (country, extra = {}) => ({
  id: 'A1', title: 'Lotus', category: 'dot-mandala', description: 'Synthetic', status: 'IN_STOCK', availability: 'IN_STOCK', image: null,
  public_pricing: priced(country) ? 'shown' : 'inquiry', pricing_for: country,
  ...(priced(country) ? { price_usd: prices.A1 } : {}), sizes: [], ...overrides, ...extra,
});
const ok = (data, status = 200) => Promise.resolve({ status, data });
function serverGet(url) {
  if (url.startsWith('api:/categories')) return ok(url.includes('publicOnly') ? [] : { id: 'dot-mandala', name: 'Dot Mandala', description: '' });
  const relayed = url.startsWith('/api/store');
  if (relayed && !relayUp) return ok('<!doctype html><title>page</title>');
  const country = relayed ? network : null; // asked directly, the backend knows no location
  if (url.endsWith('/access') || url.endsWith('/config/public-pricing')) return ok({ mode: priced(country) ? 'shown' : 'inquiry', country });
  const id = /artworks(?:\?id=|\/)([^/&]+)$/.exec(url);
  if (id) return ok(record(country, { id: id[1], ...(priced(country) ? { price_usd: prices[id[1]] ?? prices.A1 } : {}) }));
  return ok([record(country, { featured: true })]);
}
const accepted = { orderRequest: { id: 1, items: [] } };

beforeEach(() => {
  network = 'US'; relayUp = true; emergency = false; prices = { A1: 40 }; overrides = {};
  resetRelayState();
  window.localStorage.clear(); window.sessionStorage.clear(); window.scrollTo = () => {};
  window.history.pushState({}, '', '/');
  global.fetch = jest.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }));
  axios.get.mockImplementation(serverGet);
  axios.post.mockImplementation(() => ok(accepted, 201));
});

const settle = async () => { for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(ui, entries) {
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<MemoryRouter initialEntries={entries || ['/']}><CurrencyProvider><HomeViewProvider><RequestCartProvider>{ui}</RequestCartProvider></HomeViewProvider></CurrencyProvider></MemoryRouter>);
  });
  await settle();
  return { container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
const click = async (el) => { await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); await settle(); };
const line = (extra = {}) => ({ artwork_id: 'A1', artwork_size_id: null, title: 'Lotus', image: null, category: 'dot-mandala', size_label: null, availability: 'IN_STOCK', ...extra });
const listOf = (...lines) => window.sessionStorage.setItem('orderRequestCart', JSON.stringify(lines));
const storedList = () => window.sessionStorage.getItem('orderRequestCart');
const linePrices = (c) => [...c.querySelectorAll('.request-cart-item-price')].map((n) => n.textContent);
const fill = async (container) => {
  const set = (selector, value) => {
    const el = container.querySelector(selector);
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  await act(async () => { set('.request-details-form input[type=text]', 'Synthetic'); set('.request-details-form input[type=email]', 'a@example.invalid'); });
};
const submit = async (container) => {
  await act(async () => { container.querySelector('.request-details-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await settle();
};
const send = async (container) => { await fill(container); await submit(container); return axios.post.mock.calls.at(-1); };
const hidden = async (value) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'hidden' : 'visible') });
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  if (!value) await settle();
};
afterEach(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); });

const modal = <RequestCartModal open onClose={() => {}} />;
const artPage = <Routes><Route path="/art/:artId" element={<ArtDetails />} /></Routes>;
const everything = (
  <>
    <PricingNote />
    <Routes><Route path="/art/:artId" element={<ArtDetails />} /></Routes>
    <Home />
    {modal}
  </>
);

describe('an India network is shown no price, whatever the browser says', () => {
  test('stored country, list saved with prices, address parameters and old confirmation change nothing', async () => {
    network = 'IN';
    window.localStorage.setItem('pricingCountry', 'US'); window.localStorage.setItem('userCountry', 'US');
    window.sessionStorage.setItem('geoOverride', 'US');
    window.history.pushState({}, '', '/art/A1?geo=US&country=US&pricing_country=US');
    listOf(line({ price_usd: 40, priced: true }));
    const { container, unmount } = await mount(everything, ['/art/A1?geo=US&country=US']);
    expect(container.textContent).not.toMatch(AMOUNT);
    expect(container.querySelector('[data-testid=pricing-note]')).toBeNull();
    expect(container.querySelector('select')).toBeNull(); // no market selector anywhere
    expect(storedList()).not.toMatch(/40/);
    const asked = axios.get.mock.calls.map((c) => c[0]).join(' ');
    expect(asked).not.toMatch(/country|geo/i);
    const [url, body] = await send(container);
    expect(url).toBe('/api/store/order-requests');
    expect(Object.keys(body)).not.toEqual(expect.arrayContaining(['country_code']));
    expect(Object.keys(body)).not.toEqual(expect.arrayContaining(['pricing_country']));
    expect(body.items[0]).not.toHaveProperty('displayed_unit_price');
    await unmount();
  });

  test('the artwork page asks for a pricing inquiry once: no price rows and no shipping or tax price notice', async () => {
    network = 'IN'; overrides = { sizes: [1, 2].map((id) => ({ id, size_label: `${id}0 inch`, availability: 'IN_STOCK' })) };
    const { container, unmount } = await mount(artPage, ['/art/A1']);
    const specs = container.querySelector('.art-specifications').textContent;
    expect(specs.match(/Contact us for pricing/g)).toHaveLength(1);
    expect(specs).not.toMatch(/Price:|shipping|tax/i);
    expect(container.querySelector('.art-specifications h3').textContent).toBe('Available Sizes');
    expect(specs).toContain('Size: 10 inch');
    await unmount();
  });

  test('an artwork with no size says nothing about sizes', async () => {
    network = 'IN';
    const { container, unmount } = await mount(artPage, ['/art/A1']);
    expect(container.querySelector('.art-specifications h3').textContent).toBe('Details');
    expect(container.querySelector('.art-specifications').textContent).not.toMatch(/Size:/);
    await unmount();
  });

  test('an artwork added there is kept without an amount', async () => {
    network = 'IN';
    const { container, unmount } = await mount(artPage, ['/art/A1']);
    await click(container.querySelector('[data-testid=request-button]'));
    expect(JSON.parse(storedList())).toEqual([expect.objectContaining({ artwork_id: 'A1', price_usd: null, priced: false })]);
    await unmount();
  });

  test('the studio is named the same way in the header and the footer', async () => {
    network = 'IN';
    const { container, unmount } = await mount(<><Header /><Footer /></>);
    expect(container.querySelector('header h1').textContent).toBe('Chitrakala Sanskriti');
    expect(container.querySelector('footer h3').textContent).toBe('Chitrakala Sanskriti');
    expect(document.title).toBe('Chitrakala Sanskriti - Art Portfolio');
    await unmount();
  });

  test('a United States network sees the United States name in the header and the browser tab', async () => {
    network = 'US';
    const { container, unmount } = await mount(<Header />);
    expect(container.querySelector('header h1').textContent).toBe('Sainar Chitrakala Ventures');
    expect(document.title).toBe('Sainar Chitrakala Ventures - Art Portfolio');
    await unmount();
  });
});

describe('confirmed locations outside India', () => {
  test.each([['US', '$40.00'], ['GB', '$46.00']])('%s is shown US dollars with the markup applied once', async (country, price) => {
    network = country; listOf(line({ price_usd: 40, priced: true }));
    const { container, unmount } = await mount(<><PricingNote /><ArtCard artwork={record(country)} />{modal}</>);
    expect(container.querySelector('.art-card-price').textContent).toBe(price);
    expect(linePrices(container)).toEqual([price]);
    expect(container.querySelector('[data-testid=pricing-note]').textContent).toBe('Prices are in US dollars ($). Shipping and taxes are not included.');
    const [, body] = await send(container);
    expect(body.items[0]).toMatchObject({ displayed_unit_price: Number(price.slice(1)), displayed_currency: 'USD' });
    expect(body).not.toHaveProperty('country_code');
    await unmount();
  });

  test('an unknown location, and the emergency setting, are inquiry only', async () => {
    for (const set of [() => { network = null; }, () => { network = 'US'; emergency = true; }]) {
      set(); window.sessionStorage.clear(); listOf(line({ price_usd: 40, priced: true }));
      const { container, unmount } = await mount(<><PricingNote /><ArtCard artwork={record(network)} />{modal}</>);
      expect(container.textContent).not.toMatch(AMOUNT);
      expect(container.querySelector('.art-card-price').textContent).toBe('Contact us for pricing');
      const [, body] = await send(container);
      expect(body.items[0]).not.toHaveProperty('displayed_unit_price');
      await unmount();
    }
  });
});

describe('a change of network while the site is open', () => {
  test('leaving the tab takes amounts off the screen at once; coming back on an India network keeps them off', async () => {
    listOf(line({ price_usd: 40, priced: true }));
    const { container, unmount } = await mount(everything, ['/art/A1']);
    expect(container.textContent).toMatch(AMOUNT);
    await fill(container);
    await hidden(true);
    expect(container.textContent).not.toMatch(AMOUNT);
    expect(container.textContent).toMatch(/Checking price/);
    network = 'IN';
    await hidden(false);
    expect(container.textContent).not.toMatch(AMOUNT);
    expect(linePrices(container)).toEqual(['Contact us for pricing']);
    expect(storedList()).not.toMatch(/40/);
    expect(container.querySelector('.request-details-form input[type=text]').value).toBe('Synthetic'); // the draft stays
    await unmount();
  });

  test('from India to the United States, prices are looked up again', async () => {
    network = 'IN'; listOf(line({ price_usd: 40, priced: true }));
    const { container, unmount } = await mount(everything, ['/art/A1']);
    expect(container.textContent).not.toMatch(AMOUNT);
    network = 'US';
    await hidden(true); await hidden(false);
    expect(linePrices(container)).toEqual(['$40.00']);
    expect(container.querySelector('.art-specifications').textContent).toContain('$40.00');
    await unmount();
  });

  test('a page restored from the browser history asks again before showing anything', async () => {
    const { container, unmount } = await mount(<><ArtCard artwork={record('US')} /></>);
    network = 'IN';
    const restored = new Event('pageshow'); Object.defineProperty(restored, 'persisted', { value: true });
    await act(async () => { window.dispatchEvent(restored); });
    await settle();
    expect(container.querySelector('.art-card-price').textContent).toBe('Contact us for pricing');
    await unmount();
  });

  test('moving to another page asks again', async () => {
    const { container, unmount } = await mount(
      <><RouteChange /><Link to="/category/dot-mandala">go</Link><Routes>
        <Route path="/" element={<p>start</p>} /><Route path="/category/:categoryId" element={<CategoryPage />} />
      </Routes></>,
    );
    network = 'IN';
    await click(container.querySelector('a'));
    expect(container.querySelector('.art-card-price').textContent).toBe('Contact us for pricing');
    expect(container.textContent).not.toMatch(AMOUNT);
    await unmount();
  });

  test('while the location is being checked there is no price heading, price row or shipping and tax notice', async () => {
    const { container, unmount } = await mount(everything, ['/art/A1']);
    expect(container.textContent).toContain('Price excludes shipping');
    axios.get.mockImplementation((url) => (url.endsWith('/access') ? new Promise(() => {}) : serverGet(url)));
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    const details = container.querySelector('.art-specifications').textContent;
    expect(details).not.toMatch(/Prices|Price:|shipping|taxes|\$/i);
    expect(details).toContain('Checking price');
    await unmount();
  });

  test('every way of typing a price is withheld from a saved list when the location becomes India', async () => {
    listOf(line({ title: 'Lotus 40 USD', size_label: '12 inch - 40 USD / 1,200 dollars / EUR 35 / \u20ac35 / Rs 1.5 lakh', price_usd: 40, priced: true }));
    const { container, unmount } = await mount(modal);
    network = 'IN';
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await settle();
    const names = [...container.querySelectorAll('img, button')].map((e) => `${e.getAttribute('alt') || ''} ${e.getAttribute('aria-label') || ''}`).join(' ');
    expect(`${container.textContent} ${names}`).not.toMatch(/40|1,200|35|1\.5|USD|dollars|EUR|\u20ac|lakh/);
    expect(container.textContent).toContain('12 inch');
    await unmount();
  });

  test('an amount saved by the earlier website is never drawn: the line is looked up first, and Send waits', async () => {
    listOf(line({ price_usd: 999.99, price_inr: 2000 }));
    let release;
    axios.get.mockImplementation((url) => (/artworks(?:\?id=|\/)/.test(url) ? new Promise((r) => { release = () => r({ status: 200, data: record('US') }); }) : serverGet(url)));
    const { container, unmount } = await mount(modal);
    expect(linePrices(container)).toEqual(['Checking price\u2026']);
    expect(container.textContent).not.toMatch(/999|2,?000/);
    expect(container.querySelector('button[type=submit]').disabled).toBe(true);
    await act(async () => { release(); });
    await settle();
    expect(linePrices(container)).toEqual(['$40.00']);
    expect(container.textContent).not.toMatch(/999/);
    await unmount();
  });

  test('an amount answered for one country is looked up again in another', async () => {
    listOf(line({ price_usd: 40, priced: true, priced_for: 'US' }));
    const { container, unmount } = await mount(modal);
    expect(linePrices(container)).toEqual(['$40.00']);
    prices = { A1: 46 }; network = 'GB';
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await settle();
    expect(linePrices(container)).toEqual(['$52.90']); // the new base price, with the markup once
    await fill(container);
    await submit(container);
    expect(axios.post.mock.calls.at(-1)[1].items[0].displayed_unit_price).toBe(52.9);
    await unmount();
  });

  test('the network changes while a price is being looked up: the list follows without a tab switch', async () => {
    listOf(line({ price_usd: 40 }));
    let moved = false;
    axios.get.mockImplementation((url) => {
      if (/artworks(?:\?id=|\/)/.test(url) && !moved) { moved = true; network = 'GB'; }
      return serverGet(url);
    });
    const { container, unmount } = await mount(modal);
    await settle();
    expect(linePrices(container)).toEqual(['$46.00']); // $40.00 base with the markup once
    await unmount();
  });

  test('typed dollar amounts already on the page are withheld when the location becomes India', async () => {
    overrides = { description: 'Frame extra $12' };
    const { container, unmount } = await mount(artPage, ['/art/A1']);
    expect(container.querySelector('.art-description p').textContent).toBe('Frame extra $12');
    axios.get.mockImplementation((url) => (url.includes('artworks') ? Promise.reject(new Error('offline')) : serverGet(url)));
    network = 'IN';
    await hidden(true); await hidden(false);
    expect(container.querySelector('.art-description p').textContent).toBe('Frame extra (contact us for pricing)');
    expect(container.textContent).not.toMatch(AMOUNT);
    await unmount();
  });

  test('sent from a list that still showed prices: refused, amounts removed, list and details kept', async () => {
    listOf(line({ price_usd: 40, priced: true }));
    const { container, unmount } = await mount(modal);
    await fill(container);
    network = 'IN';
    axios.post.mockImplementationOnce(() => ok({ error: 'Item 1: prices are not shown for your current connection.', code: 'QUOTE_MISMATCH', reason: 'PRICE_NOT_SHOWN' }, 409));
    await submit(container);
    expect(container.querySelector('[role=alert]').textContent).toBe(PRICES_NOT_SHOWN);
    expect(linePrices(container)).toEqual(['Contact us for pricing']);
    expect(container.textContent).not.toMatch(AMOUNT);
    await submit(container);
    expect(axios.post.mock.calls.at(-1)[1].items[0]).not.toHaveProperty('displayed_unit_price');
    await unmount();
  });

  test('a price that changed is looked up again and announced', async () => {
    listOf(line({ price_usd: 40, priced: true }));
    const { container, unmount } = await mount(modal);
    await fill(container);
    prices.A1 = 45;
    axios.post.mockImplementationOnce(() => ok({ error: 'Item 1: the price shown is out of date.', code: 'QUOTE_MISMATCH' }, 409));
    const seen = []; const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView() { seen.push(this.textContent); };
    await submit(container);
    Element.prototype.scrollIntoView = before;
    expect(container.querySelector('[role=alert]').textContent).toBe(PRICES_UPDATED);
    expect(seen.at(-1)).toBe(PRICES_UPDATED);
    expect(linePrices(container)).toEqual(['$45.00']);
    await unmount();
  });
});

describe('a visitor is told when the prices they were looking at change', () => {
  const notice = (c) => c.querySelector('[data-testid=price-change-notice]');
  const screen = <><PricingNote />{artPage}</>;
  test.each([
    ['another priced country', 'GB', /Prices have been updated because your internet connection is now in a different location/],
    ['India', 'IN', /Prices are no longer shown because of the location of your internet connection/],
  ])('moving to %s: said in a status region, until dismissed', async (label, country, text) => {
    const { container, unmount } = await mount(screen, ['/art/A1']);
    expect(notice(container)).toBeNull(); // nothing has changed on arrival
    expect(container.querySelector('[role=status]')).not.toBeNull(); // there before it has anything to say
    network = country;
    await hidden(true); await hidden(false);
    expect(container.querySelector('[role=status]').textContent).toMatch(text);
    await click(notice(container).querySelector('button'));
    expect(notice(container)).toBeNull();
    await unmount();
  });

  test('coming back on the same network says nothing', async () => {
    const { container, unmount } = await mount(screen, ['/art/A1']);
    await hidden(true); await hidden(false);
    expect(notice(container)).toBeNull();
    await unmount();
  });
});

describe('the contact form and the relay', () => {
  const message = { name: 'Synthetic' };
  const directly = `${DIRECT}/contact/send-message`;
  const posted = () => axios.post.mock.calls.map((c) => c[0]);

  test('goes through the website host, so that the studio learns the connection country', async () => {
    axios.post.mockImplementation(() => ok({ message: 'Message sent successfully!' }));
    expect((await sendContactMessage(message)).status).toBe(200);
    expect(posted()).toEqual(['/api/store/contact-messages']);
  });

  test.each([
    ['the host cannot vouch for the visitor', 503, { code: 'USE_DIRECT' }],
    ['the server refuses the proof', 503, { code: 'RELAY_REFUSED' }],
    ['the host has no such function', 200, '<!doctype html>'],
  ])('is sent directly when %s', async (label, status, data) => {
    axios.post.mockImplementationOnce(() => ok(data, status)).mockImplementationOnce(() => ok({ message: 'sent' }));
    expect((await sendContactMessage(message)).status).toBe(200);
    expect(posted()).toEqual(['/api/store/contact-messages', directly]);
  });

  test('is not sent a second time when nothing answered or the backend did not', async () => {
    axios.post.mockImplementationOnce(() => Promise.reject(new Error('timeout')));
    await expect(sendContactMessage(message)).rejects.toThrow('timeout');
    axios.post.mockImplementationOnce(() => ok({ code: 'UPSTREAM' }, 502));
    expect((await sendContactMessage(message)).status).toBe(502);
    expect(posted()).toEqual(['/api/store/contact-messages', '/api/store/contact-messages']);
  });
});

describe('when the relay is missing or fails, inquiries still work and no price appears', () => {
  test('no relay: the catalogue comes directly, without amounts, and the request is sent directly', async () => {
    relayUp = false; listOf(line({ price_usd: 40, priced: true }));
    axios.post.mockImplementation((url) => (url.startsWith('/api/store') ? ok('Not found', 404) : ok(accepted, 201)));
    const { container, unmount } = await mount(everything, ['/art/A1']);
    expect(container.textContent).not.toMatch(AMOUNT);
    const [url] = await send(container);
    expect(url).toBe(`${DIRECT}/order-requests`);
    expect(axios.post).toHaveBeenCalledTimes(1);
    await unmount();
  });

  test('an older server behind the relay: its prices stay hidden and the request goes to it directly', async () => {
    listOf(line({ price_usd: 40, priced: true }));
    // the relay passes the catalogue on, but the older server has no access check and no rule about amounts
    axios.get.mockImplementation((url) => {
      if (url.endsWith('/access')) return ok({ error: 'The request could not be completed. Please try again.', code: 'UPSTREAM' }, 502);
      if (url.endsWith('/config/public-pricing')) return Promise.reject(Object.assign(new Error('Request failed'), { response: { status: 404 } }));
      return ok(record('US', url.includes('id=') ? {} : { featured: true }));
    });
    const { container, unmount } = await mount(modal);
    expect(container.textContent).not.toMatch(AMOUNT);
    const [url, body] = await send(container);
    expect(url).toBe(`${DIRECT}/order-requests`);
    expect(body.items[0]).not.toHaveProperty('displayed_unit_price');
    await unmount();
  });

  test('a request whose fate is unknown is not resent by itself; the visitor\'s next attempt goes directly', async () => {
    network = 'IN'; listOf(line());
    axios.post.mockImplementationOnce(() => ok({ error: UNCONFIRMED_REQUEST, code: 'UPSTREAM' }, 502));
    const { container, unmount } = await mount(modal);
    await send(container);
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role=alert]').textContent).toBe(UNCONFIRMED_REQUEST);
    await submit(container);
    expect(axios.post.mock.calls.map((c) => c[0])).toEqual(['/api/store/order-requests', `${DIRECT}/order-requests`]);
    await unmount();
  });

  test('the relay cannot pass a priced list on: nothing is sent until the visitor has seen it without prices', async () => {
    listOf(line({ price_usd: 40, priced: true }));
    const { container, unmount } = await mount(modal);
    await fill(container);
    axios.post.mockImplementationOnce(() => ok({ error: 'This route is not available.', code: 'USE_DIRECT' }, 503));
    await submit(container);
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role=alert]').textContent).toMatch(/list is kept/);
    await unmount();
  });
});

describe('a failed or unconfirmed send', () => {
  test('does not take prices away: once the location is checked again they are shown and sent through the relay', async () => {
    listOf(line({ price_usd: 40, priced: true }));
    const { container, unmount } = await mount(modal);
    await fill(container);
    axios.post.mockImplementationOnce(() => Promise.reject(new Error('Network Error')));
    await submit(container);
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role=alert]').textContent).toBe(UNCONFIRMED_REQUEST);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await settle();
    expect(linePrices(container)).toEqual(['$40.00']);
    await submit(container);
    expect(axios.post.mock.calls.map((c) => c[0])).toEqual(['/api/store/order-requests', '/api/store/order-requests']);
    expect(axios.post.mock.calls[1][1].items[0].displayed_unit_price).toBe(40);
    await unmount();
  });

  test('a server error page from the host is reported as unconfirmed, not as failed', async () => {
    listOf(line({ price_usd: 40, priced: true }));
    const { container, unmount } = await mount(modal);
    await fill(container);
    axios.post.mockImplementationOnce(() => ok('<html>504</html>', 504));
    await submit(container);
    expect(container.querySelector('[role=alert]').textContent).toBe(UNCONFIRMED_REQUEST);
    await unmount();
  });

  test('a relay whose request function keeps failing: after two tries the list can be sent without prices', async () => {
    listOf(line({ price_usd: 40, priced: true }));
    axios.post.mockImplementation((url) => (url.startsWith('/api/store') ? ok('<html>500</html>', 500) : ok(accepted, 201)));
    const { container, unmount } = await mount(modal);
    await fill(container);
    await submit(container);
    await submit(container);
    expect(axios.post).toHaveBeenCalledTimes(2);
    await submit(container); // nothing is sent: the visitor first sees the list without amounts
    expect(axios.post).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toMatch(AMOUNT);
    await submit(container);
    expect(axios.post.mock.calls.at(-1)[0]).toBe(`${DIRECT}/order-requests`);
    await unmount();
  });

  test('a refusal page from the host changes nothing: prices stay and the next try goes through the relay', async () => {
    listOf(line({ price_usd: 40, priced: true }));
    const { container, unmount } = await mount(modal);
    await fill(container);
    axios.post.mockImplementationOnce(() => ok('<html>429</html>', 429));
    await submit(container);
    expect(linePrices(container)).toEqual(['$40.00']);
    await submit(container);
    expect(axios.post.mock.calls.map((c) => c[0])).toEqual(['/api/store/order-requests', '/api/store/order-requests']);
    await unmount();
  });

  test('a relay without its request function: prices go away once, and the request can still be sent', async () => {
    listOf(line({ price_usd: 40, priced: true }));
    axios.post.mockImplementation((url) => (url.startsWith('/api/store') ? ok('Not found', 404) : ok(accepted, 201)));
    const { container, unmount } = await mount(modal);
    await fill(container);
    await submit(container);
    expect(container.querySelector('[role=alert]').textContent).toMatch(/list is kept/);
    expect(container.textContent).not.toMatch(AMOUNT);
    await submit(container);
    expect(axios.post.mock.calls.at(-1)[0]).toBe(`${DIRECT}/order-requests`);
    expect(axios.post).toHaveBeenCalledTimes(2);
    await unmount();
  });
});

describe('the confirmation', () => {
  const show = (confirmation) => mount(<RequestConfirmation />, [{ pathname: '/request-confirmation', state: { confirmation } }]);
  const item = (extra) => ({ id: 1, quantity: 1, snapshot_title: 'Lotus', snapshot_availability: 'IN_STOCK', ...extra });
  const quoted = { quoted_currency: 'USD', quoted_unit_price: '40.00', quoted_line_total: '40.00' };
  const usRequest = { quote_country_code: 'US', quote_currency: 'USD', quote_total: '40.00', items: [item(quoted)] };

  test.each([['US', true], ['IN', false], [null, false]])('a US quote seen again from %s: shown = %s', async (country, shown) => {
    network = country;
    const { container, unmount } = await show(usRequest);
    expect(AMOUNT.test(container.textContent)).toBe(shown);
    expect(container.querySelector('[data-testid=confirmation-total]') !== null).toBe(shown);
    await unmount();
  });

  test.each([
    ['on the request', { quote_country_code: 'IN', quote_currency: 'USD', quote_total: '40.00', items: [item(quoted)] }],
    ['on a line', { quote_currency: 'USD', quote_total: '40.00', items: [item({ ...quoted, quote_country_code: 'IN' })] }],
  ])('shows nothing when India is recorded %s, even from the United States', async (_where, confirmation) => {
    const { container, unmount } = await show(confirmation);
    expect(container.textContent).not.toMatch(AMOUNT);
    await unmount();
  });

  test('never shows a rupee quote stored by an earlier server', async () => {
    const { container, unmount } = await show({ quote_currency: 'INR', quote_total: '3500.00',
      items: [item({ quoted_currency: 'INR', quoted_unit_price: '3500.00', quoted_line_total: '3500.00' })] });
    expect(container.textContent).not.toMatch(/₹|3,500|3500/);
    await unmount();
  });
});

describe('the request list', () => {
  test('lines added where no price was shown are looked up one each, before sending', async () => {
    listOf(...[1, 2, 3, 4].map((n) => line({ artwork_id: `A${n}`, price_usd: null, priced: false })));
    const { container, unmount } = await mount(modal);
    expect(axios.get.mock.calls.filter((c) => c[0].includes('?id=')).map((c) => c[0])).toEqual([1, 2, 3, 4].map((n) => `/api/store/artworks?id=A${n}`));
    expect(linePrices(container)).toEqual(['$40.00', '$40.00', '$40.00', '$40.00']);
    await unmount();
  });

  test('cannot be sent while the location or a price is being checked', async () => {
    listOf(line({ price_usd: null, priced: false }));
    axios.get.mockImplementation((url) => (url.includes('artworks') ? new Promise(() => {}) : serverGet(url)));
    const { container, unmount } = await mount(modal);
    const button = container.querySelector('.request-details-form button[type=submit]');
    expect([button.textContent, button.disabled]).toEqual(['Checking prices…', true]);
    await send(container);
    expect(axios.post).not.toHaveBeenCalled();
    await unmount();
  });

  test('a list saved by an earlier copy of the website loses its rupees', async () => {
    listOf(line({ price_inr: 3500 }), line({ artwork_id: 'A2', price_inr: 2000, price_usd: 40 }));
    const { unmount } = await mount(modal);
    expect(storedList()).not.toMatch(/price_inr|3500|2000/);
    await unmount();
  });
});

test.each([
  ['artwork page', artPage, '/art/A1'],
  ['home page', <Home />, '/'],
])('%s asks for no amount to be shown before the location is known', async (_name, page, at) => {
  axios.get.mockImplementation((url) => (url.endsWith('/access') ? new Promise(() => {}) : serverGet(url)));
  const { container, unmount } = await mount(page, [at]);
  expect(container.textContent).not.toMatch(AMOUNT);
  expect(container.textContent).toMatch(/Checking price/);
  await unmount();
});
