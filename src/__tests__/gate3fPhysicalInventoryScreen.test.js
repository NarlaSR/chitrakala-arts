// Whole-screen review of the admin Physical Inventory screen (approved D6: availability is decided per size).
// The Inventory Availability panel used to say "N artworks with no available units" for Lotus Mandala although its
// Small and Medium sizes have Available units, and called a sized artwork whose only units have no size "not yet tracked".
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import InventoryAlertsPanel, { describePublicEffect } from '../components/InventoryAlertsPanel';
import AdminPhysicalInventory from '../pages/AdminPhysicalInventory';
import { getUnitOfferability, summariseAvailable } from '../utils/unitEligibility';

jest.mock('../services/api', () => ({
  inventoryAPI: { getInventoryAlerts: jest.fn(), getPhysicalInventory: jest.fn() },
}));
const mockAuth = { logout: () => {}, isAdmin: () => true, loading: false };
jest.mock('../context/AuthContext', () => ({ useAuth: () => mockAuth }));
const { inventoryAPI } = require('../services/api');

global.IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

const counts = (o) => ({ PENDING_SHIPMENT: 0, IN_TRANSIT: 0, RECEIVED: 0, INSPECTION_REQUIRED: 0, INSPECTED: 0, AVAILABLE: 0, RESERVED: 0, SOLD: 0, DAMAGED: 0, ARCHIVED: 0, ...o });
const size = (id, label, tier, available, cause, c) => ({ size_id: id, size_label: label, tier, available, status_counts: counts(c || {}), likely_cause: cause });

// The payload the live scratch database returned for G3R-01 / G3R-03 / G3R-18.
const alerts = {
  depleted: [
    {
      artwork_id: 'G3R-01', title: 'Lotus Mandala (synthetic fixture)', sku: 'CKS-2026-DM-90001', status: 'IN_STOCK', tier: 'DEPLETED',
      has_sizes: true, available_total: 2, eligible_available_total: 2, public_state: 'SOME_SIZES', issue: 'SOME_SIZES_UNAVAILABLE', likely_cause: null,
      sizes_summary: { total: 4, available: 2, unavailable: 1, untracked: 1 },
      sizes: [
        size(1, 'Small', 'OK', 1, null, { AVAILABLE: 1, SOLD: 1 }),
        size(2, 'Medium', 'OK', 1, null, { AVAILABLE: 1 }),
        size(3, 'Large', 'DEPLETED', 0, 'DAMAGED', { DAMAGED: 1 }),
        size(4, 'XL', 'UNTRACKED', 0, 'NO_TRACKING'),
      ],
      status_counts: counts({ AVAILABLE: 2, SOLD: 1, DAMAGED: 1 }), evidence: { physical_inventory_rows: 4, movement_rows: 2 }, unspecified_size_units: null,
    },
    {
      artwork_id: 'G3R-03', title: 'Sold-out Sun Mandala (synthetic fixture)', sku: 'CKS-2026-DM-90003', status: 'IN_STOCK', tier: 'DEPLETED',
      has_sizes: false, available_total: 0, eligible_available_total: 0, public_state: 'NONE', issue: 'NO_AVAILABLE_UNITS', likely_cause: 'SOLD_OUT',
      sizes_summary: null, sizes: [], status_counts: counts({ SOLD: 1 }), evidence: { physical_inventory_rows: 1, movement_rows: 0 }, unspecified_size_units: null,
    },
    {
      artwork_id: 'G3R-18', title: 'Sized Piece With Size-less Stock (synthetic fixture)', sku: 'CKS-2026-DM-90018', status: 'IN_STOCK', tier: 'DEPLETED',
      has_sizes: true, available_total: 2, eligible_available_total: 0, public_state: 'NONE', issue: 'UNSIZED_STOCK_ONLY', likely_cause: null,
      sizes_summary: { total: 2, available: 0, unavailable: 0, untracked: 2 },
      sizes: [size(7, 'Small', 'UNTRACKED', 0, 'NO_TRACKING'), size(8, 'Large', 'UNTRACKED', 0, 'NO_TRACKING')],
      status_counts: counts({ AVAILABLE: 2 }), evidence: { physical_inventory_rows: 2, movement_rows: 0 }, unspecified_size_units: { total: 2, available: 2 },
    },
  ],
  untracked: [
    {
      artwork_id: 'G3R-30', title: 'Never tracked', sku: null, status: 'IN_STOCK', tier: 'UNTRACKED', has_sizes: false, available_total: 0,
      eligible_available_total: 0, public_state: 'NONE', issue: 'NOT_TRACKED', likely_cause: 'NO_TRACKING', sizes_summary: null, sizes: [],
      status_counts: counts({}), evidence: { physical_inventory_rows: 0, movement_rows: 0 }, unspecified_size_units: null,
    },
  ],
  summary: { depleted_count: 3, untracked_count: 1, partly_available_count: 1, none_available_count: 2, made_to_order_count: 2 },
};

const mount = async (ui) => {
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter>{ui}</MemoryRouter>); });
  await settle();
  return container;
};

describe('Inventory Availability panel — size-aware wording (D6)', () => {
  let container;
  beforeEach(async () => {
    inventoryAPI.getInventoryAlerts.mockResolvedValue(alerts);
    container = await mount(<InventoryAlertsPanel variant="full" />);
  });
  afterEach(() => { document.body.innerHTML = ''; });

  const card = (title) => [...container.querySelectorAll('.iap-card')].find((c) => c.textContent.includes(title));

  test('Lotus Mandala is "partly available", not an artwork "with no available units"', () => {
    const lotus = card('Lotus Mandala');
    expect(lotus.textContent).toMatch(/Partly available — 2 of 4 sizes can be offered/);
    expect(lotus.textContent).not.toMatch(/no available units/i);
    expect(lotus.className).toMatch(/iap-card--partial/);
  });

  test('Small and Medium are shown as available / In Stock; Large and XL as Currently Unavailable with their cause', () => {
    const rows = [...card('Lotus Mandala').querySelectorAll('.iap-size')].map((r) => r.textContent.replace(/\s+/g, ' ').trim());
    expect(rows[0]).toBe('Small1 available — shown as In Stock');
    expect(rows[1]).toBe('Medium1 available — shown as In Stock');
    expect(rows[2]).toMatch(/^Large0 available — Remaining units are damaged \(Damaged 1\) — shown as Currently Unavailable$/);
    expect(rows[3]).toMatch(/^XLNo physical inventory records for this size — shown as Currently Unavailable$/);
  });

  test('the section title no longer claims the listed artworks have "no available units"; the summary splits none / partly', () => {
    const title = container.querySelector('.iap-section--depleted .iap-section-title').textContent.replace(/\s+/g, ' ');
    expect(title).toMatch(/Action required — 3 publicly listed in-stock artworks with sizes or units that cannot be offered/);
    expect(title).not.toMatch(/with no available units/);
    expect(container.querySelector('[data-testid=iap-summary]').textContent).toMatch(/2 artworks with nothing available · 1 artwork partly available/);
  });

  test('the help text states the real D6 behaviour per size', () => {
    const help = container.querySelector('.iap-section--depleted .iap-help').textContent.replace(/\s+/g, ' ');
    expect(help).toMatch(/for each size/i);
    expect(help).toMatch(/Currently Unavailable/);
    expect(help).toMatch(/sizes that do have an Available unit still show In Stock/i);
    expect(help).not.toMatch(/still listed on the website as In Stock\./);
  });

  test('an unsized sold-out artwork says nothing is available and why', () => {
    const sun = card('Sold-out Sun Mandala');
    expect(sun.textContent).toMatch(/No available unit\. The website shows this artwork as Currently Unavailable/);
    expect(sun.textContent).toMatch(/All units have been sold/);
  });

  test('a sized artwork whose only units have no size is action required, not "never tracked"', () => {
    const g18 = card('Sized Piece With Size-less Stock');
    expect(g18.closest('.iap-section--depleted')).not.toBeNull();
    expect(g18.textContent).toMatch(/No size can be offered: every recorded unit has no size/);
    expect(g18.textContent).toMatch(/2 units are recorded without a size \(2 with status Available\); these are not counted for any size/);
    const untracked = container.querySelector('.iap-section--untracked');
    expect(untracked.textContent).toContain('Never tracked');
    expect(untracked.textContent).not.toContain('Sized Piece');
    expect(untracked.querySelector('summary').textContent).toMatch(/1 publicly listed artwork with no physical inventory records/);
  });

  test('"not yet tracked" no longer says it is harmless: it states the public effect', () => {
    const help = container.querySelector('.iap-section--untracked .iap-help').textContent.replace(/\s+/g, ' ');
    expect(help).toMatch(/shows the untracked size or artwork as Currently Unavailable/);
  });

  test('made-to-order artworks are explained, not silently omitted', () => {
    expect(container.querySelector('[data-testid=iap-mto-note]').textContent).toMatch(/2 made-to-order artworks are not listed here: they show Made to Order/);
  });

  test('describePublicEffect covers every case', () => {
    expect(describePublicEffect({ issue: 'UNSIZED_STOCK_ONLY', has_sizes: true, sizes: [] })).toMatch(/No size can be offered/);
    expect(describePublicEffect({ issue: 'NO_AVAILABLE_UNITS', has_sizes: true, public_state: 'NONE', sizes: [{}] })).toMatch(/No size has an available unit/);
    expect(describePublicEffect({ issue: 'NO_AVAILABLE_UNITS', has_sizes: false, public_state: 'NONE', sizes: [] })).toMatch(/No available unit/);
  });
});

describe('Inventory Availability panel — nothing to report', () => {
  afterEach(() => { document.body.innerHTML = ''; });
  test('shows the OK message and no MTO note when there are none', async () => {
    inventoryAPI.getInventoryAlerts.mockResolvedValue({ depleted: [], untracked: [], summary: { depleted_count: 0, untracked_count: 0, made_to_order_count: 0 } });
    const c = await mount(<InventoryAlertsPanel variant="full" />);
    expect(c.querySelector('.iap-ok').textContent).toMatch(/has an available unit for each of its sizes/);
    expect(c.querySelector('[data-testid=iap-mto-note]')).toBeNull();
  });
});

describe('unit offerability (D6) used by the inventory table', () => {
  test('exact-size rule', () => {
    expect(getUnitOfferability({ status: 'AVAILABLE', artwork_size_id: 1, artwork_has_sizes: true })).toEqual({ offerable: true, reason: null });
    expect(getUnitOfferability({ status: 'AVAILABLE', artwork_size_id: null, artwork_has_sizes: false })).toEqual({ offerable: true, reason: null });
    expect(getUnitOfferability({ status: 'AVAILABLE', artwork_size_id: null, artwork_has_sizes: true })).toEqual({ offerable: false, reason: 'NO_SIZE_ON_SIZED_ARTWORK' });
    expect(getUnitOfferability({ status: 'AVAILABLE', artwork_size_id: 3, artwork_has_sizes: false })).toEqual({ offerable: false, reason: 'SIZE_ON_UNSIZED_ARTWORK' });
    expect(getUnitOfferability({ status: 'SOLD', artwork_size_id: 1, artwork_has_sizes: true }).offerable).toBe(false);
    // made to order: stock is irrelevant to public availability; hidden artworks offer nothing
    expect(getUnitOfferability({ status: 'AVAILABLE', artwork_size_id: 1, artwork_has_sizes: true, artwork_status: 'MADE_TO_ORDER' })).toEqual({ offerable: false, reason: 'MADE_TO_ORDER_ARTWORK' });
    expect(getUnitOfferability({ status: 'AVAILABLE', artwork_size_id: null, artwork_has_sizes: false, artwork_status: 'IN_STOCK', artwork_show_on_website: false })).toEqual({ offerable: false, reason: 'ARTWORK_NOT_PUBLIC' });
  });
  test('summary counts only Available units', () => {
    const s = summariseAvailable([
      { status: 'AVAILABLE', artwork_size_id: 1, artwork_has_sizes: true },
      { status: 'AVAILABLE', artwork_size_id: null, artwork_has_sizes: true },
      { status: 'AVAILABLE', artwork_size_id: null, artwork_has_sizes: true },
      { status: 'SOLD', artwork_size_id: 1, artwork_has_sizes: true },
    ]);
    expect(s).toEqual({ available: 3, offerable: 1, notOfferable: 2, noSize: 2, sizeOnUnsized: 0, madeToOrder: 0, notPublic: 0 });
  });
});

describe('Physical Inventory page — whole screen', () => {
  const unit = (id, artwork, extra) => ({ id, artwork_id: artwork, artwork_title: `T ${artwork}`, artwork_sku: null, size_label: null, artwork_size_id: null, artwork_has_sizes: false,
    status: 'AVAILABLE', shipment_id: null, shipment_reference: null, received_date: null, inspected_date: null, source: 'test', ...extra });
  const rows = [
    unit(1, 'G3R-01', { size_label: 'Small', artwork_size_id: 1, artwork_has_sizes: true }),
    unit(2, 'G3R-01', { size_label: 'Large', artwork_size_id: 3, artwork_has_sizes: true, status: 'DAMAGED' }),
    unit(3, 'G3R-18', { artwork_has_sizes: true }),
    unit(4, 'G3R-18', { artwork_has_sizes: true }),
    unit(5, 'G3R-04'),
    unit(6, 'G3R-11', { size_label: 'Small', artwork_size_id: 9, artwork_has_sizes: true, artwork_status: 'MADE_TO_ORDER' }),
  ];
  afterEach(() => { document.body.innerHTML = ''; });

  test('status chips, the Available summary, the per-row offerability and the "Not recorded" size are shown', async () => {
    inventoryAPI.getInventoryAlerts.mockResolvedValue({ depleted: [], untracked: [], summary: {} });
    inventoryAPI.getPhysicalInventory.mockResolvedValue(rows);
    const c = await mount(<AdminPhysicalInventory />);

    const chips = [...c.querySelectorAll('.pi-filter-btn')].map((b) => b.textContent.replace(/\s+/g, ' ').trim());
    expect(chips[0]).toBe('All 6');
    expect(chips).toContain('Available 5');
    expect(chips).toContain('Damaged 1');

    const summary = c.querySelector('[data-testid=pi-available-summary]').textContent.replace(/\s+/g, ' ');
    expect(summary).toMatch(/5 units with status Available: 2 can be offered to customers, 3 cannot \(2 recorded without a size on an artwork that is sold in sizes; 1 on made-to-order artworks, which do not use stock for availability\)/);

    const tags = [...c.querySelectorAll('.pi-offer-tag')].map((t) => t.textContent);
    expect(tags.filter((t) => t === 'Offerable')).toHaveLength(2);
    expect(tags.filter((t) => t === 'Not offerable — no size recorded')).toHaveLength(2);
    expect(c.querySelectorAll('.pi-size-missing')).toHaveLength(2);
    expect(tags).toContain('Made-to-order artwork — stock not used');
  });

  test('no summary line when nothing has status Available; empty scope says so plainly', async () => {
    inventoryAPI.getInventoryAlerts.mockResolvedValue({ depleted: [], untracked: [], summary: {} });
    inventoryAPI.getPhysicalInventory.mockResolvedValue([]);
    const c = await mount(<AdminPhysicalInventory />);
    expect(c.querySelector('[data-testid=pi-available-summary]')).toBeNull();
    expect(c.querySelector('.pi-empty').textContent).toBe('No physical inventory records.');
  });
});
