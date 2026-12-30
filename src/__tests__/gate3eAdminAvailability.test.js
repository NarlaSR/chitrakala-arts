// Manual Test 5: an availability request for an unavailable size must never carry a green "In stock" badge in the
// admin order screen. The green badge used to come from the artwork's CATALOG status, not from the size's stock.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import AdminOrderRequests from '../pages/AdminOrderRequests';
import { getRequestTimeAvailability, getCatalogStatusLabel } from '../utils/orderAvailability';

jest.mock('../services/api', () => ({
  orderRequestsAPI: { getAll: jest.fn(), getById: jest.fn(), getReservationCandidates: jest.fn() },
}));
const mockAuth = { logout: () => {}, isAdmin: () => true, loading: false };
jest.mock('../context/AuthContext', () => ({ useAuth: () => mockAuth }));
const { orderRequestsAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

describe('request-time availability helper', () => {
  test('an availability request is "not in stock", whatever the catalog status says', () => {
    const r = getRequestTimeAvailability({ inquiry_type: 'AVAILABILITY', snapshot_availability: 'IN_STOCK' });
    expect(r).toMatchObject({ key: 'NOT_IN_STOCK', tone: 'none' });
    expect(r.label).toMatch(/not in stock/i);
  });
  test('only an ORDER line can be "in stock"; made to order stays made to order', () => {
    expect(getRequestTimeAvailability({ inquiry_type: 'ORDER', snapshot_availability: 'IN_STOCK' })).toMatchObject({ key: 'IN_STOCK', tone: 'ok' });
    expect(getRequestTimeAvailability({ inquiry_type: 'ORDER', snapshot_availability: 'MADE_TO_ORDER' })).toMatchObject({ key: 'MADE_TO_ORDER', tone: 'mto' });
  });
  test('an older line with no recorded type is "not recorded", never a green in-stock claim', () => {
    const r = getRequestTimeAvailability({ inquiry_type: null, snapshot_availability: 'IN_STOCK' });
    expect(r).toMatchObject({ key: 'NOT_RECORDED', tone: 'unknown' });
    expect(r.tone).not.toBe('ok');
  });
  test('the catalog snapshot is labelled as catalog-level', () => {
    expect(getCatalogStatusLabel({ snapshot_availability: 'IN_STOCK' })).toBe('Listing type: sold from stock');
    expect(getCatalogStatusLabel({ snapshot_availability: 'MADE_TO_ORDER' })).toBe('Listing type: made to order');
    expect(getCatalogStatusLabel({})).toBeNull();
  });
});

describe('admin order detail (request #7 as reported)', () => {
  const line = (id, extra) => ({ id, artwork_id: 'G3R-01', quantity: 1, snapshot_title: 'Lotus Mandala', snapshot_price_inr: '1000.00', snapshot_price_usd: '24.00',
    physical_inventory_id: null, quoted_currency: 'USD', quoted_unit_price: '27.60', quoted_line_total: '27.60', quote_country_code: 'GB', quote_basis: 'USD_INTL_15', ...extra });
  const detail = { id: 7, customer_name: 'Manual Retest GB', customer_email: 'gb@example.invalid', status: 'NEW', item_count: 3, created_at: '2026-11-29T10:00:00Z', has_availability_request: true,
    quote_total: '140.29', quote_currency: 'USD', customer_message: null, items: [
      line(1, { snapshot_size_label: 'Small', snapshot_availability: 'IN_STOCK', inquiry_type: 'ORDER' }),
      line(2, { snapshot_size_label: 'XL', snapshot_availability: 'IN_STOCK', inquiry_type: 'AVAILABILITY' }),     // catalog IN_STOCK, but no XL stock
      line(3, { snapshot_size_label: 'Old', snapshot_availability: 'IN_STOCK', inquiry_type: null, quoted_unit_price: null }),
    ] };

  test('the XL availability-request line is red "Not in stock when requested", has no green badge, and shows the catalog status only as grey catalog text', async () => {
    orderRequestsAPI.getAll.mockResolvedValue([detail]);
    orderRequestsAPI.getById.mockResolvedValue(detail);
    window.sessionStorage.clear();
    const container = document.createElement('div'); document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(<MemoryRouter><AdminOrderRequests /></MemoryRouter>); });
    await settle();
    await act(async () => { container.querySelector('.or-table tbody tr button').click(); });
    await settle();

    const cells = [...container.querySelectorAll('[data-testid=line-availability]')];
    expect(cells.map((c) => c.getAttribute('data-availability'))).toEqual(['IN_STOCK', 'NOT_IN_STOCK', 'NOT_RECORDED']);
    const xl = cells[1];
    expect(xl.textContent).toBe('Not in stock when requested');
    expect(xl.className).toMatch(/or-avail-none/);
    expect(xl.className).not.toMatch(/or-avail-ok|or-avail-instock/);
    // nothing in the XL cell is styled green or says plainly "IN STOCK"
    const xlCell = xl.closest('td');
    expect(xlCell.querySelector('.or-avail-ok, .or-avail-instock')).toBeNull();
    expect(xlCell.textContent).not.toMatch(/^IN STOCK/i);
    expect(xlCell.querySelector('[data-testid=line-availability-request]').textContent).toMatch(/not a reservation/i);
    expect(xlCell.querySelector('[data-testid=line-catalog-status]').textContent).toBe('Listing type: sold from stock');
    // the genuinely stocked line keeps its green badge; the old line is neutral, not green
    expect(cells[0].className).toMatch(/or-avail-ok/);
    expect(cells[2].className).toMatch(/or-avail-unknown/);
    expect(cells[2].className).not.toMatch(/or-avail-ok/);
    // headers say when
    expect([...container.querySelectorAll('.or-items-table th')].map((t) => t.textContent)).toContain('Availability when requested');
    await act(async () => { root.unmount(); container.remove(); });
  });
});
