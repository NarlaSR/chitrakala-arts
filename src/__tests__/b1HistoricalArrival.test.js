// ARCH-INV-10 release blocker B1 (2026-12-02): "Departure date unknown" and the historical arrival date.
// The departure date stays blank ("Not recorded") instead of the day of entry; the arrival date (the shipment's
// delivered date, a calendar date) is shown apart from the moment the receipt was recorded.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import {
  buildShipmentStatusFields, describeUnitArrival, formatRecordedDate, formatCalendarDate, describeShipmentDate,
} from '../utils/shipmentStatus';
import AdminPhysicalInventory from '../pages/AdminPhysicalInventory';

jest.mock('../services/api', () => ({
  inventoryAPI: { getInventoryAlerts: jest.fn(), getPhysicalInventory: jest.fn() },
}));
const mockAuth = { logout: () => {}, isAdmin: () => true, loading: false };
jest.mock('../context/AuthContext', () => ({ useAuth: () => mockAuth }));
const { inventoryAPI } = require('../services/api');
global.IS_REACT_ACT_ENVIRONMENT = true;

const form = (o) => ({ status: 'SHIPPED', carrier: '', shipped_date: '', delivered_date: '', ...o });

describe('B1 status request body', () => {
  test('departure unknown on the move into Shipped sends the flag and no date', () => {
    expect(buildShipmentStatusFields(form({ carrier: ' DHL ', shipped_date_unknown: true }), 'DRAFT'))
      .toEqual({ status: 'SHIPPED', carrier: 'DHL', shipped_date_unknown: true });
    // a date typed before ticking the box is never sent with the flag
    expect(buildShipmentStatusFields(form({ carrier: 'Hand-carried', shipped_date: '2026-11-01', shipped_date_unknown: true }), 'READY_TO_SHIP'))
      .toEqual({ status: 'SHIPPED', carrier: 'Hand-carried', shipped_date_unknown: true });
  });

  test('normal shipments are unchanged: a supplied date, or nothing (server records today)', () => {
    expect(buildShipmentStatusFields(form({ carrier: 'DHL', shipped_date: '2026-11-25' }), 'DRAFT'))
      .toEqual({ status: 'SHIPPED', carrier: 'DHL', shipped_date: '2026-11-25' });
    expect(buildShipmentStatusFields(form({ carrier: 'DHL' }), 'DRAFT')).toEqual({ status: 'SHIPPED', carrier: 'DHL' });
  });

  test('the flag is never sent outside the transition into Shipped', () => {
    expect(buildShipmentStatusFields(form({ carrier: 'DHL', shipped_date_unknown: true }), 'SHIPPED'))
      .toEqual({ status: 'SHIPPED', carrier: 'DHL' });
    expect(buildShipmentStatusFields(form({ status: 'IN_TRANSIT', carrier: 'DHL', shipped_date_unknown: true }), 'SHIPPED'))
      .toEqual({ status: 'IN_TRANSIT', carrier: 'DHL' });
  });

  test('a historical delivered date is sent as typed; cancellation keeps its reason', () => {
    expect(buildShipmentStatusFields(form({ status: 'DELIVERED', delivered_date: '2026-11-09' }), 'CUSTOMS'))
      .toEqual({ status: 'DELIVERED', delivered_date: '2026-11-09' });
    expect(buildShipmentStatusFields(form({ status: 'CANCELLED', cancellation_reason: '  duplicate ' }), 'DRAFT'))
      .toEqual({ status: 'CANCELLED', cancellation_reason: 'duplicate' });
  });
});

describe('B1 dates on screen', () => {
  const realTZ = process.env.TZ;
  afterEach(() => { process.env.TZ = realTZ; });

  test('an unknown departure is "Not recorded" once shipped; the arrival shows its calendar date', () => {
    const s = { status: 'DELIVERED', shipped_date: null, delivered_date: '2026-11-09' };
    expect(describeShipmentDate(s, 'shipped')).toBe('Not recorded');
    expect(describeShipmentDate(s, 'delivered')).toBe(new Date(2026, 10, 9).toLocaleDateString());
    expect(describeShipmentDate({ status: 'CLOSED', shipped_date: null }, 'shipped')).toBe('Not recorded');
  });

  test.each(['Pacific/Kiritimati', 'Etc/GMT+12', 'UTC', 'Asia/Kolkata', 'America/Los_Angeles'])(
    'arrival dates never shift across the date line (%s)', (tz) => {
      process.env.TZ = tz;
      const expected = new Date(2026, 10, 9).toLocaleDateString();
      expect(formatCalendarDate('2026-11-09')).toBe(expected);
      expect(describeUnitArrival({ shipment_delivered_date: '2026-11-09' })).toBe(expected);
      expect(describeUnitArrival({ shipment_delivered_date: '2026-11-07' })).toBe(new Date(2026, 10, 7).toLocaleDateString());
    });

  test('the naive conversion would have shifted the day at UTC-12 (why calendar dates are not parsed as instants)', () => {
    process.env.TZ = 'Etc/GMT+12';
    expect(new Date('2026-11-09').getDate()).toBe(8);
    expect(formatCalendarDate('2026-11-09')).toBe(new Date(2026, 10, 9).toLocaleDateString());
  });

  test('units without a delivered shipment show "—"; the recording moment is a real timestamp', () => {
    expect(describeUnitArrival({ shipment_delivered_date: null })).toBe('—');
    expect(describeUnitArrival(null)).toBe('—');
    expect(formatRecordedDate(null)).toBe('—');
    expect(formatRecordedDate('not a date')).toBe('—');
    const ts = '2026-12-02T15:04:05.000Z';
    expect(formatRecordedDate(ts)).toBe(new Date(ts).toLocaleDateString());
  });
});

describe('Physical Inventory — arrival versus receipt recorded (whole screen)', () => {
  afterEach(() => { document.body.innerHTML = ''; });
  test('each unit shows the shipment arrival date and, separately, when its receipt was recorded', async () => {
    inventoryAPI.getInventoryAlerts.mockResolvedValue({ depleted: [], untracked: [], summary: {} });
    const unit = (id, ref, delivered, received, status) => ({
      id, artwork_id: `A${id}`, artwork_title: `T${id}`, artwork_sku: null, size_label: null, artwork_size_id: null,
      artwork_has_sizes: false, status, shipment_id: 1, shipment_reference: ref, shipment_delivered_date: delivered,
      received_date: received, inspected_date: null, source: 'shipment',
    });
    inventoryAPI.getPhysicalInventory.mockResolvedValue([
      unit(1, 'SHIP-2026-002', '2026-11-09', '2026-12-02T15:00:00.000Z', 'RECEIVED'),
      unit(2, 'SHIP-2026-003', '2026-11-07', '2026-12-02T15:05:00.000Z', 'RECEIVED'),
      unit(3, 'SHIP-2026-001', null, null, 'PENDING_SHIPMENT'),
    ]);
    const container = document.createElement('div'); document.body.appendChild(container);
    await act(async () => { createRoot(container).render(<MemoryRouter><AdminPhysicalInventory /></MemoryRouter>); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    const heads = [...container.querySelectorAll('thead th')].map((th) => th.textContent.trim());
    const iArr = heads.indexOf('Arrived'); const iRec = heads.indexOf('Receipt recorded');
    expect(iArr).toBeGreaterThan(-1);
    expect(iRec).toBe(iArr + 1);
    expect(heads).not.toContain('Received');
    const cells = (id) => {
      const row = [...container.querySelectorAll('tbody tr')].find((tr) => tr.textContent.includes(`#${id}`));
      const td = [...row.querySelectorAll('td')].map((x) => x.textContent.trim());
      return [td[iArr], td[iRec]];
    };
    expect(cells(1)).toEqual([new Date(2026, 10, 9).toLocaleDateString(), new Date('2026-12-02T15:00:00.000Z').toLocaleDateString()]);
    expect(cells(2)).toEqual([new Date(2026, 10, 7).toLocaleDateString(), new Date('2026-12-02T15:05:00.000Z').toLocaleDateString()]);
    expect(cells(3)).toEqual(['—', '—']);
  });
});
