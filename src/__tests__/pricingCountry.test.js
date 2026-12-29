// ARCH-POS-14 D-4 and D-11: the visitor chooses the pricing country. No price is shown and no request is sent before that.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { CurrencyProvider, useCurrency, PRICING_COUNTRY_KEY } from '../context/CurrencyContext';
import PricingCountryBar from '../components/PricingCountry';
import ArtCard from '../components/ArtCard';
import RequestDetailsForm from '../components/RequestDetailsForm';
import { getLinePrice, getLinePriceLabel, getListingPrice, getCartTotal, getDisplayedPricePayload, CHOOSE_COUNTRY_LABEL } from '../utils/priceUtils';

global.IS_REACT_ACT_ENVIRONMENT = true;
const artwork = { id: 'A1', title: 'Lotus', description: 'Synthetic', status: 'IN_STOCK', availability: 'IN_STOCK', price_inr: 4000, price_usd: 84 };

async function mount(ui) {
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter><CurrencyProvider>{ui}</CurrencyProvider></MemoryRouter>); });
  return { container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}
const click = (el) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const button = (container, name) => [...container.querySelectorAll('button')].find((b) => b.textContent === name);

beforeEach(() => {
  window.localStorage.clear(); window.sessionStorage.clear();
  global.fetch = jest.fn();
});

test('without a chosen country there is no price, and no market is assumed', () => {
  const line = { inr: 4000, usd: 84 };
  expect(getLinePrice(line, null)).toBeNull();
  expect(getLinePriceLabel(line, null)).toBe(CHOOSE_COUNTRY_LABEL);
  expect(getListingPrice(artwork, null)).toBeNull();
  expect(getCartTotal([{ price_inr: 4000, price_usd: 84 }], null)).toBeNull();
  expect(getDisplayedPricePayload({ price_inr: 4000, price_usd: 84 }, null)).toEqual({});
});

test('a new visitor is asked; the choice prices the page, says what is not included and is remembered', async () => {
  const Currency = () => <span data-testid="currency">{String(useCurrency().currency)}</span>;
  const first = await mount(<><PricingCountryBar /><ArtCard artwork={artwork} /><Currency /></>);
  expect(first.container.textContent).toContain('Choose your country to see prices');
  expect(first.container.querySelector('.art-card-price').textContent).toBe(CHOOSE_COUNTRY_LABEL);
  expect(first.container.querySelector('[data-testid=currency]').textContent).toBe('null');
  await click(button(first.container, 'India'));
  expect(first.container.querySelector('.art-card-price').textContent).toBe('₹4,000');
  expect(first.container.textContent).toContain('Prices are for India, in Indian rupees (₹). Shipping and taxes are not included.');
  expect(window.localStorage.getItem(PRICING_COUNTRY_KEY)).toBe('IN');
  await first.unmount();

  const again = await mount(<><PricingCountryBar /><ArtCard artwork={artwork} /></>);
  expect(again.container.querySelector('.art-card-price').textContent).toBe('₹4,000');
  await click(button(again.container, 'Change country'));
  await click(button(again.container, 'United States'));
  expect(again.container.querySelector('.art-card-price').textContent).toBe('$84.00');
  // Another country: the existing international price, without stating a percentage.
  const select = again.container.querySelector('select');
  const set = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
  await act(async () => { set.call(select, 'GB'); select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(again.container.querySelector('.art-card-price').textContent).toBe('$96.60');
  expect(again.container.textContent).toContain('Prices are for United Kingdom, in US dollars ($).');
  expect(again.container.textContent).not.toMatch(/15%|markup/i);
  expect(global.fetch).not.toHaveBeenCalled(); // nothing is looked up anywhere
  await again.unmount();
});

test('a remembered value that is not a country code is ignored', async () => {
  window.localStorage.setItem(PRICING_COUNTRY_KEY, 'everywhere');
  const { container, unmount } = await mount(<PricingCountryBar />);
  expect(container.textContent).toContain('Choose your country to see prices');
  await unmount();
});

test('a request is not sent before a country is chosen', async () => {
  const sent = jest.fn();
  const { container, unmount } = await mount(<RequestDetailsForm onSubmit={sent} submitting={false} blocked />);
  await act(async () => { container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(sent).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Please choose your country above');
  await unmount();
});
