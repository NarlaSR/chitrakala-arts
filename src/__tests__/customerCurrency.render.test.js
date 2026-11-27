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
  window.history.pushState({}, '', `/?geo=${geo}`); // dev override of the currency provider; no network needed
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
    expect(prices).toEqual(['$84.00', '$84.00']);
    expect(container.textContent).not.toMatch(/₹/);
    await unmount();
  });

  test('Indian customer: INR amounts', async () => {
    const { container, unmount } = await renderWith('IN', <RequestConfirmation />);
    const prices = [...container.querySelectorAll('.request-confirmation-item-price')].map(n => n.textContent);
    expect(prices).toEqual(['₹4,000', '₹4,000']);
    await unmount();
  });

  test('international customer: USD with the existing 15% markup, same as the artwork page', async () => {
    const { container, unmount } = await renderWith('GB', <RequestConfirmation />);
    const prices = [...container.querySelectorAll('.request-confirmation-item-price')].map(n => n.textContent);
    expect(prices).toEqual(['$96.60', '$96.60']);
    await unmount();
  });
});

describe('request cart modal currency', () => {
  const cartItem = { artwork_id: 'G3R-01', artwork_size_id: 11, title: 'G3R-01', image: null, category: 'dot-mandala',
    size_label: 'XL', availability: 'IN_STOCK', price_inr: 4000, price_usd: 84 };

  const seedCart = () => window.sessionStorage.setItem('orderRequestCart', JSON.stringify([cartItem]));

  test('US customer sees $84.00 for the XL line (not ₹4,000)', async () => {
    window.history.pushState({}, '', '/?geo=US');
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
