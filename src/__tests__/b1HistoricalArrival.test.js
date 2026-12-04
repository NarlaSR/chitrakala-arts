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

// Time zones (ARCH-CICD-01, 2026-12-04). Jest gives every test file its own copy of process.env, so assigning
// process.env.TZ inside a test never reaches Node's clock: only the zone the process started in is in effect. These checks
// therefore run the real helper in a NEW Node process whose TZ is set before it starts, and prove the zone was applied by
// its UTC offset. The UTC-12 demonstration also uses Intl with an explicit timeZone. CI additionally runs this whole suite
// in processes started in UTC, America/New_York and Asia/Kolkata.
const { spawnSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const HELPER_URL = pathToFileURL(path.join(__dirname, '..', 'utils', 'shipmentStatus.js')).href;
// Date#getTimezoneOffset on 2026-11-09 (minutes behind UTC) for each zone: the proof that the child really ran there.
const ZONE_OFFSETS = { 'Pacific/Kiritimati': -840, 'Asia/Kolkata': -330, UTC: 0, 'America/Los_Angeles': 480, 'Etc/GMT+12': 720 };
const CALENDAR_DATES = ['2026-11-09', '2026-11-07', '2027-01-01'];

/** Runs formatCalendarDate / describeUnitArrival in a fresh Node process started in `tz`. */
function inZone(tz, dates) {
  const code = `import(${JSON.stringify(HELPER_URL)}).then((m) => process.stdout.write(JSON.stringify({
    offset: new Date(Date.UTC(2026, 10, 9)).getTimezoneOffset(),
    naiveDay: new Date('2026-11-09').getDate(),
    rows: ${JSON.stringify(dates)}.map((v) => {
      const [y, mo, d] = v.split('-').map(Number);
      return { value: v, shown: m.formatCalendarDate(v), arrival: m.describeUnitArrival({ shipment_delivered_date: v }),
        expected: new Date(y, mo - 1, d).toLocaleDateString(), naive: new Date(v).toLocaleDateString() };
    }),
  })))`;
  const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, TZ: tz }, encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0 || !r.stdout) throw new Error(`child process in ${tz} failed (${r.status}): ${String(r.stderr).slice(0, 500)}`);
  return JSON.parse(r.stdout);
}

describe('B1 dates on screen', () => {
  test('an unknown departure is "Not recorded" once shipped; the arrival shows its calendar date', () => {
    const s = { status: 'DELIVERED', shipped_date: null, delivered_date: '2026-11-09' };
    expect(describeShipmentDate(s, 'shipped')).toBe('Not recorded');
    expect(describeShipmentDate(s, 'delivered')).toBe(new Date(2026, 10, 9).toLocaleDateString());
    expect(describeShipmentDate({ status: 'CLOSED', shipped_date: null }, 'shipped')).toBe('Not recorded');
  });

  test('in this process too, the arrival shows its calendar date (whatever zone the test run started in)', () => {
    expect(formatCalendarDate('2026-11-09')).toBe(new Date(2026, 10, 9).toLocaleDateString());
    expect(describeUnitArrival({ shipment_delivered_date: '2026-11-09' })).toBe(new Date(2026, 10, 9).toLocaleDateString());
    expect(describeUnitArrival({ shipment_delivered_date: '2026-11-07' })).toBe(new Date(2026, 10, 7).toLocaleDateString());
  });

  test.each(Object.keys(ZONE_OFFSETS))(
    'arrival dates never shift across the date line (%s, separate process started in that zone)', (tz) => {
      const r = inZone(tz, CALENDAR_DATES);
      expect(r.offset).toBe(ZONE_OFFSETS[tz]); // the zone really applied
      for (const row of r.rows) {
        expect(row.shown).toBe(row.expected);
        expect(row.arrival).toBe(row.expected);
      }
      // West of UTC, an implementation that parsed the date as an instant would show the previous day for every date:
      // this check would catch it there (east of UTC, and in UTC, that mistake happens to show the same day).
      if (ZONE_OFFSETS[tz] > 0) for (const row of r.rows) expect(row.naive).not.toBe(row.expected);
    });

  test('the naive conversion would have shifted the day at UTC-12 (why calendar dates are not parsed as instants)', () => {
    // Deterministic, independent of the machine's zone: "2026-11-09" parsed as an instant is UTC midnight, the 8th at UTC-12.
    const dayIn = (timeZone) => new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date('2026-11-09'));
    expect(dayIn('Etc/GMT+12')).toBe('11/08/2026');
    expect(dayIn('UTC')).toBe('11/09/2026');
    // The same fact observed in a real process started at UTC-12, where the helper still shows the 9th.
    const r = inZone('Etc/GMT+12', ['2026-11-09']);
    expect(r.offset).toBe(720);
    expect(r.naiveDay).toBe(8);
    expect(r.rows[0].shown).toBe(r.rows[0].expected);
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
