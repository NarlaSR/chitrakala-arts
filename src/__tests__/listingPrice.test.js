// ARCH-POS-14 F-12: the listing card, the artwork page, the request list and the server's quote give one price.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import ArtCard from '../components/ArtCard';
import { useCurrency } from '../context/CurrencyContext';
import { getListingPrice, getLinePrice, getDisplayedPricePayload, formatPrice, US_PRICED_COUNTRIES } from '../utils/priceUtils';

jest.mock('../context/CurrencyContext', () => ({ useCurrency: jest.fn() }));
const { computeUnitQuote } = require('../../server/quotePricing');

// The artwork's own stored price differs from its size price on purpose (as on staging: $75 stored, $76 for the size).
const single = { id: 'a1', title: 'One size', price_inr: 3500, price_usd: 75,
  sizes: [{ id: 1, size_label: '12 x 12 in', price: 4000, price_usd: 76 }] };
const several = { id: 'a2', title: 'Two sizes', price_inr: 9000, price_usd: 200,
  sizes: [{ id: 2, size_label: 'Large', price: 8300, price_usd: 209 }, { id: 3, size_label: 'Small', price: 4000, price_usd: 76 }] };
const unsized = { id: 'a3', title: 'No sizes', price_inr: 3500, price_usd: 75, sizes: [] };
const unpricedSize = { id: 'a4', title: 'Size without a price', price_inr: 3500, price_usd: 75,
  sizes: [{ id: 4, size_label: 'Small', price: null, price_usd: null }] };

const COUNTRIES = ['US', 'GB']; // priced markets; India is inquiry-only (below)
const frozen = JSON.stringify([single, several, unsized, unpricedSize]);

const card = (artwork, country) => {
  const shows = country !== 'IN';
  useCurrency.mockReturnValue({ status: 'ready', showsAmounts: shows, countryCode: country });
  const answered = { ...artwork, public_pricing: shows ? 'shown' : 'inquiry', pricing_for: country };
  const page = document.createElement('div');
  page.innerHTML = renderToStaticMarkup(<MemoryRouter><ArtCard artwork={answered} /></MemoryRouter>);
  return page.querySelector('.art-card-price').textContent;
};
// What the server saves for one size (or for the artwork itself when it has none).
const quoted = (artwork, size, country) => computeUnitQuote(country,
  size ? { priceInr: size.price, priceUsd: size.price_usd } : { priceInr: artwork.price_inr, priceUsd: artwork.price_usd });
// What the request list sends at submission for that line.
const sent = (artwork, size, country) => getDisplayedPricePayload(
  { price_inr: size ? size.price : artwork.price_inr, price_usd: size ? size.price_usd : artwork.price_usd }, country);

describe.each(COUNTRIES)('one price for a visitor in %s', (country) => {
  test.each([['one size', single, single.sizes[0]], ['no sizes', unsized, null]])('%s', (_name, artwork, size) => {
    const quote = quoted(artwork, size, country);
    expect(card(artwork, country)).toBe(formatPrice(quote.unit_price, quote.currency));
    expect(sent(artwork, size, country)).toEqual({ displayed_unit_price: quote.unit_price, displayed_currency: quote.currency });
    if (size) {
      const line = getLinePrice({ inr: size.price, usd: size.price_usd }, country); // artwork page and size selector
      expect(line.amount).toBe(quote.unit_price);
    }
  });

  test('several sizes: "Prices from" the lowest size quote', () => {
    const lowest = Math.min(...several.sizes.map((s) => quoted(several, s, country).unit_price));
    const { currency } = quoted(several, several.sizes[0], country);
    expect(card(several, country)).toBe(`Prices from ${formatPrice(lowest, currency)}`);
  });

  test('a size with no price is "Price on request", never the artwork price', () => {
    expect(card(unpricedSize, country)).toBe('Price on request');
    expect(quoted(unpricedSize, unpricedSize.sizes[0], country)).toBeNull();
  });
});

// Owner decision 2026-12-27: the website and the server agree that India has no price and no quote.
describe('a visitor in India', () => {
  test.each([['one size', single, single.sizes[0]], ['no sizes', unsized, null], ['several sizes', several, several.sizes[0]], ['a size with no price', unpricedSize, unpricedSize.sizes[0]]])(
    '%s: "Contact us for pricing", nothing sent as shown, and no quote on the server', (_name, artwork, size) => {
      expect(card(artwork, 'IN')).toBe('Contact us for pricing');
      expect(sent(artwork, size, 'IN')).toEqual({});
      expect(quoted(artwork, size, 'IN')).toBeNull();
    });
});

test('the staging example reads $76 on the card for a US visitor', () => {
  expect(card(single, 'US')).toBe('$76.00');
  expect(card(single, 'GB')).toBe('$87.40');
});

test('working out a listing price changes nothing stored', () => {
  [single, several, unsized, unpricedSize].forEach((a) => ['IN', ...COUNTRIES].forEach((c) => getListingPrice(a, c)));
  expect(JSON.stringify([single, several, unsized, unpricedSize])).toBe(frozen);
});

// D1-TERRITORY (2026-12-29): the US territories are given the United States price, with no international markup.
const TERRITORIES = ['PR', 'GU', 'VI', 'AS', 'MP', 'UM'];

test.each(TERRITORIES)('%s sees and is quoted the United States price', (country) => {
  expect(card(single, country)).toBe('$76.00');
  expect(card(several, country)).toBe(card(several, 'US'));
  expect(getLinePrice({ usd: 76 }, country)).toEqual({ amount: 76, currency: 'USD' });
  expect(computeUnitQuote(country, { priceUsd: 76 })).toEqual({ currency: 'USD', unit_price: 76, basis: 'USD_BASE', country_code: country });
});

test('the website and the server name the same countries, and no other country is added to them', () => {
  const { US_PRICED_COUNTRIES: server } = require('../../server/quotePricing');
  expect(US_PRICED_COUNTRIES).toEqual([...server]);
  expect(US_PRICED_COUNTRIES).toEqual(['US', ...TERRITORIES]);
  for (const country of ['CA', 'MX', 'GB', 'VG', 'DO', 'BS']) expect(getLinePrice({ usd: 100 }, country).amount).toBe(115);
  expect(getLinePrice({ usd: 100, inr: 8000 }, 'IN')).toBeNull();
});
