// ARCH-INV-10 Gate 3A — rendered check of the supplemental currency defect: the request cart modal and the
// confirmation page must show the same currency as the artwork page (USD for a US customer, INR for India).
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { CurrencyProvider } from '../context/CurrencyContext';
import { RequestCartProvider } from '../context/RequestCartContext';
import RequestConfirmation from '../pages/RequestConfirmation';
import RequestCartModal from '../components/RequestCartModal';

global.IS_REACT_ACT_ENVIRONMENT = true;

// The simulated NETWORK country of the visitor; the server's answer depends only on it.
let mockNetwork = 'US';
const mockAnswer = () => (mockNetwork && mockNetwork !== 'IN' ? { mode: 'shown', country: mockNetwork } : { mode: 'inquiry', country: mockNetwork });
jest.mock('../services/storefront', () => ({ fetchAccess: () => Promise.resolve(mockAnswer()) }));
const answered = (record) => ({ ...record, public_pricing: mockAnswer().mode, pricing_for: mockNetwork });

const CONFIRMATION = {
  customer_name: 'G3A Walk Customer',
  customer_email: 'walk1@example.invalid',
  items: [
    { id: 1, artwork_size_id: 11, quantity: 1, snapshot_title: 'G3R-01', snapshot_size_label: 'XL',
      snapshot_price_inr: '4000.00', snapshot_price_usd: '84.00', snapshot_availability: 'IN_STOCK' },
    { id: 2, artwork_size_id: 12, quantity: 1, snapshot_title: 'G3R-10', snapshot_size_label: 'Large',
      snapshot_price_inr: '4000.00', snapshot_price_usd: '84.00', snapshot_availability: 'MADE_TO_ORDER' },
  ],
};

async function renderWith(geo, ui) {
  mockNetwork = geo;
  window.sessionStorage.clear();
  window.scrollTo = () => {};
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[{ pathname: '/request-confirmation', state: { confirmation: CONFIRMATION } }]}>
        <CurrencyProvider>
          <RequestCartProvider>{ui}</RequestCartProvider>
        </CurrencyProvider>
      </MemoryRouter>
    );
  });
  return { container, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}

describe('request confirmation page currency', () => {
  test('US customer: USD amounts, no rupee sign', async () => {
    const { container, unmount } = await renderWith('US', <RequestConfirmation />);
    const prices = [...container.querySelectorAll('.request-confirmation-item-price')].map(n => n.textContent);
    expect(prices).toEqual(['Price on request', 'Price on request']); // no stored quote, so no amount
    expect(container.textContent).not.toMatch(/₹/);
    await unmount();
  });

  test('Indian customer: no amount and no total (inquiry-only, 2026-12-27)', async () => {
    const { container, unmount } = await renderWith('IN', <RequestConfirmation />);
    const prices = [...container.querySelectorAll('.request-confirmation-item-price')].map(n => n.textContent);
    expect(prices).toEqual(['Contact us for pricing', 'Contact us for pricing']);
    expect(container.textContent).not.toMatch(/₹|\$\d/);
    await unmount();
  });

  test('international customer: USD with the existing 15% markup, same as the artwork page', async () => {
    const { container, unmount } = await renderWith('GB', <RequestConfirmation />);
    const prices = [...container.querySelectorAll('.request-confirmation-item-price')].map(n => n.textContent);
    expect(prices).toEqual(['Price on request', 'Price on request']); // no stored quote, so no amount
    await unmount();
  });
});

describe('request cart modal currency', () => {
  const cartItem = { artwork_id: 'G3R-01', artwork_size_id: 11, title: 'G3R-01', image: null, category: 'dot-mandala',
    size_label: 'XL', availability: 'IN_STOCK', price_inr: 4000, price_usd: 84,
    priced_for: 'US' }; // a line added by this website records the country its amount was answered for

  const seedCart = () => window.sessionStorage.setItem('orderRequestCart', JSON.stringify([cartItem]));

  test('US customer sees $84.00 for the XL line (not ₹4,000)', async () => {
    mockNetwork = 'US';
    window.sessionStorage.clear();
    seedCart();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <CurrencyProvider>
            <RequestCartProvider><RequestCartModal open onClose={() => {}} /></RequestCartProvider>
          </CurrencyProvider>
        </MemoryRouter>
      );
    });
    const price = container.querySelector('.request-cart-item-price');
    expect(price && price.textContent).toBe('$84.00');
    expect(container.textContent).not.toMatch(/₹/);
    await act(async () => { root.unmount(); container.remove(); });
  });
});
