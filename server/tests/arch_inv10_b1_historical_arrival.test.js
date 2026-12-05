'use strict';
// ARCH-INV-10 release blocker B1 (2026-12-02) — historical arrivals with an unknown departure date.
// Node built-in runner: node --test --test-concurrency=1 server/tests/arch_inv10_b1_historical_arrival.test.js
//
// Covers: the explicit "departure date unknown" option (shipped_date stays NULL, never today's date), normal shipments
// keeping the today default, a known delivery date after an unknown departure, chronology when both dates are known,
// courier and hand-carried batches (no tracking number, no invented shipping data), receipt -> inspection -> AVAILABLE,
// inquiry -> reservation -> fulfilment -> SOLD, the historical arrival date versus the recording timestamps (nothing is
// backdated), timezone boundaries, and that no duplicate units or movements are created.
//
// SAFETY: like the other backend suites this spawns the REAL backend and refuses to run unless DATABASE_URL points at a
// loopback database named chitrakala_scratch_*. Anything else => the suite is skipped.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');

function gate() {
  try {
    const u = new URL(process.env.DATABASE_URL || '');
    const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
    const name = u.pathname.slice(1);
    if (!loopback) return 'DATABASE_URL host is not loopback';
    if (!/^chitrakala_scratch_[a-z0-9_]+$/.test(name)) return `database "${name}" is not a chitrakala_scratch_* database`;
    return null;
  } catch { return 'DATABASE_URL missing or invalid'; }
}
const SKIP = gate();

const RUN = crypto.randomBytes(3).toString('hex');
const TAG = `B1${RUN}`;
const ADMIN_PW = crypto.randomBytes(12).toString('hex');
const JWT = crypto.randomBytes(24).toString('hex');
// The backend runs at UTC+14 to exercise the date-line boundary: a calendar date must never shift.
const SERVER_TZ = 'Pacific/Kiritimati';

let pool; let server; let base; let token; let serverLog = '';

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej);
});
async function q(sql, params = []) { return (await pool.query(sql, params)).rows; }
async function api(method, url, body, auth = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, body: json };
}
const TABLES = ['artworks', 'artwork_sizes', 'shipments', 'shipment_items', 'physical_inventory',
  'inventory_movements', 'order_requests', 'order_request_items'];
async function snap() {
  const out = {};
  for (const t of TABLES) {
    const r = await q(`SELECT count(*)::int n, coalesce(md5(string_agg(x::text,'|' ORDER BY x::text)),'') h FROM "${t}" x`);
    out[t] = `${r[0].n}:${r[0].h}`;
  }
  return out;
}
async function rejected(expectStatus, method, url, body, expectCode) {
  const before = await snap();
  const r = await api(method, url, body);
  assert.equal(r.status, expectStatus, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  if (expectCode) assert.equal(r.body.code, expectCode, JSON.stringify(r.body));
  assert.deepEqual(await snap(), before, `rejected ${method} ${url} left partial changes`);
  return r;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function mkArtwork(title, sizes) {
  await sleep(5);
  const r = await api('POST', '/api/artworks', {
    title: `${TAG} ${title}`, category: 'b1-test', description: 'Synthetic B1 fixture artwork', status: 'IN_STOCK', sizes,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const patchShip = (id, b) => api('PATCH', `/api/admin/shipments/${id}`, b);
const shipRow = async (id) => (await q('SELECT status, carrier, tracking_number, shipped_date::text sd, delivered_date::text dd, notes FROM shipments WHERE id=$1', [id]))[0];
const unitsOf = (shipId) => q('SELECT * FROM physical_inventory WHERE shipment_id=$1 ORDER BY id', [shipId]);
const movementsOf = (piId) => q('SELECT * FROM inventory_movements WHERE physical_inventory_id=$1 ORDER BY id', [piId]);
async function mkShipment(ref, items) {
  const r = await api('POST', '/api/admin/shipments', { reference_number: ref });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  for (const it of items) {
    const a = await api('POST', `/api/admin/shipments/${r.body.id}/items`, it);
    assert.equal(a.status, 201, JSON.stringify(a.body));
  }
  return r.body.id;
}

// ── pure validation rules (no database) ───────────────────────────────────────────────────────────────────────
const { validateDepartureUnknown, validateShipmentDates } = require('../shipmentDates');
describe('B1 validation rules (pure)', () => {
  it('flag absent/false/null is a no-op on any request', () => {
    for (const v of [undefined, null, false]) {
      assert.deepEqual(validateDepartureUnknown({ shipped_date_unknown: v }, 'SHIPPED', 'DRAFT'), { ok: true, unknown: false });
      assert.deepEqual(validateDepartureUnknown({ shipped_date_unknown: v }, 'CUSTOMS', 'IN_TRANSIT'), { ok: true, unknown: false });
    }
  });
  it('true only on the transition into Shipped, never with a shipped date, only as a boolean', () => {
    assert.deepEqual(validateDepartureUnknown({ shipped_date_unknown: true }, 'SHIPPED', 'DRAFT'), { ok: true, unknown: true });
    assert.deepEqual(validateDepartureUnknown({ shipped_date_unknown: true, shipped_date: '' }, 'SHIPPED', 'READY_TO_SHIP'), { ok: true, unknown: true });
    assert.equal(validateDepartureUnknown({ shipped_date_unknown: true }, 'SHIPPED', 'SHIPPED').code, 'DEPARTURE_UNKNOWN_NOT_APPLICABLE');
    assert.equal(validateDepartureUnknown({ shipped_date_unknown: true }, 'DELIVERED', 'CUSTOMS').code, 'DEPARTURE_UNKNOWN_NOT_APPLICABLE');
    assert.equal(validateDepartureUnknown({ shipped_date_unknown: true }, undefined, 'DRAFT').code, 'DEPARTURE_UNKNOWN_NOT_APPLICABLE');
    assert.equal(validateDepartureUnknown({ shipped_date_unknown: true, shipped_date: '2026-11-01' }, 'SHIPPED', 'DRAFT').code, 'DEPARTURE_DATE_CONFLICT');
    // a date already stored on the draft also conflicts (it would otherwise stay while the notes say "unknown")
    assert.equal(validateDepartureUnknown({ shipped_date_unknown: true }, 'SHIPPED', 'DRAFT', '2026-11-01').code, 'DEPARTURE_DATE_CONFLICT');
    for (const v of ['true', 1, 'yes', {}]) {
      assert.equal(validateDepartureUnknown({ shipped_date_unknown: v }, 'SHIPPED', 'DRAFT').code, 'INVALID_DEPARTURE_FLAG');
    }
  });
  it('a known delivery after an unknown departure passes; chronology applies when both are known', () => {
    assert.equal(validateShipmentDates({ delivered_date: '2026-11-09' }, { shipped_date: null }).ok, true);
    assert.equal(validateShipmentDates({ delivered_date: '2026-11-07' }, { shipped_date: '2026-11-08' }).code, 'DATE_ORDER_INVALID');
    assert.equal(validateShipmentDates({ delivered_date: '2026-11-08' }, { shipped_date: '2026-11-08' }).ok, true);
  });
});

describe('ARCH-INV-10 B1 — unknown departure, historical arrival', { skip: SKIP || false }, () => {
  const S = {};

  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    assert.match((await q('SELECT current_database() d'))[0].d, /^chitrakala_scratch_/);
    await q('DELETE FROM users');
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      DATABASE_URL: process.env.DATABASE_URL, PORT: String(port), JWT_SECRET: JWT,
      DEFAULT_ADMIN_PASSWORD: ADMIN_PW, NODE_ENV: 'test', TZ: SERVER_TZ,
    };
    server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('backend did not start: ' + serverLog.slice(-500))), 40000);
      const onData = (d) => { serverLog += d.toString(); if (serverLog.includes('Server running')) { clearTimeout(t); res(); } };
      server.stdout.on('data', onData); server.stderr.on('data', (d) => { serverLog += d.toString(); });
      server.on('exit', (c) => { clearTimeout(t); rej(new Error('backend exited ' + c + ': ' + serverLog.slice(-500))); });
    });
    const login = await api('POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW }, false);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    token = login.body.token;
    // Real time at the start of the run, from the database clock. The recorded columns are TIMESTAMP (no time zone),
    // so the reference is LOCALTIMESTAMP: parsed exactly like them, the comparisons are like for like.
    S.t0 = (await q('SELECT LOCALTIMESTAMP - interval \'1 second\' t'))[0].t;
    S.today = (await q('SELECT CURRENT_DATE::text d'))[0].d;
  });

  after(async () => {
    if (server) { server.removeAllListeners('exit'); server.kill(); }
    if (pool) await pool.end();
  });

  it('fixtures: a sized and an unsized artwork', async () => {
    S.A = await mkArtwork('Sized A', [{ size: 'Small', price: '1000' }, { size: 'Large', price: '2000' }]);
    S.U = await mkArtwork('Unsized U', []);
    const sizes = await q('SELECT id FROM artwork_sizes WHERE artwork_id=$1 ORDER BY price', [S.A.id]);
    S.sS = sizes[0].id; S.sL = sizes[1].id;
  });

  // ── normal shipments are unchanged ─────────────────────────────────────────────────────────────────────────
  it('normal shipment: no date given -> shipped and delivered default to today', async () => {
    S.N = await mkShipment(`${TAG}-NORMAL`, [{ artwork_id: S.U.id, quantity: 1 }]);
    assert.equal((await patchShip(S.N, { status: 'SHIPPED', carrier: 'DHL' })).status, 200);
    assert.equal((await shipRow(S.N)).sd, S.today);
    assert.equal((await patchShip(S.N, { status: 'IN_TRANSIT' })).status, 200);
    assert.equal((await patchShip(S.N, { status: 'CUSTOMS' })).status, 200);
    // a delivery before the (known) departure is refused, nothing changes
    await rejected(400, 'PATCH', `/api/admin/shipments/${S.N}`, { status: 'DELIVERED', delivered_date: '2020-01-01' }, 'DATE_ORDER_INVALID');
    assert.equal((await patchShip(S.N, { status: 'DELIVERED' })).status, 200);
    const row = await shipRow(S.N);
    assert.equal(row.dd, S.today);
    assert.ok(!/departure date unknown/.test(row.notes || ''), 'no unknown-departure audit line on a normal shipment');
    const [u] = await unitsOf(S.N);
    assert.equal(u.status, 'RECEIVED');
    const mv = await movementsOf(u.id);
    assert.equal(mv.find(m => m.movement_type === 'SHIPPED').notes, 'Shipment marked SHIPPED');
    assert.equal(mv.find(m => m.movement_type === 'RECEIVED').notes, `Shipment marked DELIVERED (arrival date ${S.today})`);
  });

  it('normal shipment: supplied shipped and delivered dates are kept; chronology enforced when both are known', async () => {
    S.K = await mkShipment(`${TAG}-KNOWN`, [{ artwork_id: S.U.id, quantity: 1 }]);
    assert.equal((await patchShip(S.K, { status: 'SHIPPED', carrier: 'DHL', shipped_date: '2026-11-01' })).status, 200);
    assert.equal((await shipRow(S.K)).sd, '2026-11-01');
    assert.equal((await patchShip(S.K, { status: 'IN_TRANSIT' })).status, 200);
    assert.equal((await patchShip(S.K, { status: 'CUSTOMS' })).status, 200);
    await rejected(400, 'PATCH', `/api/admin/shipments/${S.K}`, { status: 'DELIVERED', delivered_date: '2026-10-31' }, 'DATE_ORDER_INVALID');
    await rejected(400, 'PATCH', `/api/admin/shipments/${S.K}`, { status: 'DELIVERED', delivered_date: '2026-02-30' }, 'INVALID_DATE');
    assert.equal((await patchShip(S.K, { status: 'DELIVERED', delivered_date: '2026-11-01' })).status, 200); // same day is fine
    const row = await shipRow(S.K);
    assert.deepEqual([row.sd, row.dd], ['2026-11-01', '2026-11-01']);
  });

  // ── the explicit option is validated strictly ──────────────────────────────────────────────────────────────
  it('unknown-departure flag: invalid combinations are rejected with no partial change', async () => {
    S.C = await mkShipment(`${TAG}-COURIER`, [
      { artwork_id: S.A.id, artwork_size_id: S.sS, quantity: 2 },
      { artwork_id: S.U.id, quantity: 1 },
    ]);
    const url = `/api/admin/shipments/${S.C}`;
    await rejected(400, 'PATCH', url, { status: 'SHIPPED', carrier: 'DHL', shipped_date_unknown: 'yes' }, 'INVALID_DEPARTURE_FLAG');
    await rejected(400, 'PATCH', url, { status: 'SHIPPED', carrier: 'DHL', shipped_date_unknown: true, shipped_date: '2026-11-01' }, 'DEPARTURE_DATE_CONFLICT');
    await rejected(400, 'PATCH', url, { status: 'READY_TO_SHIP', shipped_date_unknown: true }, 'DEPARTURE_UNKNOWN_NOT_APPLICABLE');
    await rejected(400, 'PATCH', url, { shipped_date_unknown: true }, 'DEPARTURE_UNKNOWN_NOT_APPLICABLE');
    await rejected(400, 'PATCH', url, { status: 'SHIPPED', shipped_date_unknown: true });   // carrier still required
    // re-stating it on an already shipped shipment is refused (it is recorded once, on the transition)
    await rejected(400, 'PATCH', `/api/admin/shipments/${S.N}`, { status: 'DELIVERED', shipped_date_unknown: true }, 'DEPARTURE_UNKNOWN_NOT_APPLICABLE');
    // a departure date already stored on the draft conflicts with "unknown"
    const D = await mkShipment(`${TAG}-PREDATED`, [{ artwork_id: S.U.id, quantity: 1 }]);
    assert.equal((await patchShip(D, { shipped_date: '2026-11-01' })).status, 200);
    await rejected(400, 'PATCH', `/api/admin/shipments/${D}`, { status: 'SHIPPED', carrier: 'DHL', shipped_date_unknown: true }, 'DEPARTURE_DATE_CONFLICT');
    // false is the same as not giving the flag
    assert.equal((await patchShip(S.C, { notes: `${TAG} courier batch`, shipped_date_unknown: false })).status, 200);
    assert.equal((await shipRow(S.C)).sd, null);
  });

  // ── courier batch: departure unknown, arrival 2026-11-09 ───────────────────────────────────────────────────
  it('courier: Shipped with departure unknown keeps shipped_date NULL and records who/when', async () => {
    const r = await patchShip(S.C, { status: 'SHIPPED', carrier: 'DHL', shipped_date_unknown: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.shipped_date, null, 'API returns a blank shipped date');
    const row = await shipRow(S.C);
    assert.equal(row.sd, null, 'shipped_date must stay NULL, never today');
    assert.equal(row.tracking_number, null, 'no tracking number is required or invented');
    assert.match(row.notes, /^B1\w+ courier batch\nMarked Shipped by admin at \d{4}-\d{2}-\d{2}T[\d:.]+Z: departure date unknown \(not recorded\)$/);
    const units = await unitsOf(S.C);
    assert.equal(units.length, 3);
    for (const u of units) {
      assert.equal(u.status, 'IN_TRANSIT');
      const mv = await movementsOf(u.id);
      assert.deepEqual(mv.map(m => m.movement_type), ['CREATED', 'SHIPPED']);
      assert.equal(mv[1].notes, 'Shipment marked SHIPPED (departure date unknown, not recorded)');
      assert.equal(mv[1].created_by, 'admin');
      assert.ok(mv[1].created_at >= S.t0, 'movement time is the real time of entry');
    }
    S.cUnits = units.map(u => u.id);
  });

  it('courier: later saves never back-fill the unknown departure', async () => {
    assert.equal((await patchShip(S.C, { status: 'SHIPPED', carrier: 'DHL' })).status, 200);   // same-status re-save
    assert.equal((await patchShip(S.C, { status: 'IN_TRANSIT' })).status, 200);
    assert.equal((await patchShip(S.C, { status: 'CUSTOMS', notes: undefined })).status, 200);
    assert.equal((await shipRow(S.C)).sd, null);
    const g = await api('GET', `/api/admin/shipments/${S.C}`);
    assert.equal(g.body.shipped_date, null);
  });

  it('courier: Delivered with the historical date 2026-11-09 is accepted although the departure is unknown', async () => {
    const r = await patchShip(S.C, { status: 'DELIVERED', delivered_date: '2026-11-09' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.delivered_date, '2026-11-09');
    const row = await shipRow(S.C);
    assert.deepEqual([row.sd, row.dd], [null, '2026-11-09']);
    for (const id of S.cUnits) {
      const u = (await q('SELECT status, received_date, created_at FROM physical_inventory WHERE id=$1', [id]))[0];
      assert.equal(u.status, 'RECEIVED');
      // received_date is the time the receipt was RECORDED (now), not the historical arrival: never backdated
      assert.ok(u.received_date >= S.t0, `received_date ${u.received_date.toISOString()} must be the recording time`);
      assert.ok(u.created_at >= S.t0);
      const mv = await movementsOf(id);
      assert.deepEqual(mv.map(m => m.movement_type), ['CREATED', 'SHIPPED', 'RECEIVED']);
      assert.equal(mv[2].notes, 'Shipment marked DELIVERED (arrival date 2026-11-09)');
      assert.ok(mv.every(m => m.created_at >= S.t0), 'no movement is backdated');
    }
    // the historical arrival is exposed separately to the admin screens
    const list = (await api('GET', `/api/admin/physical-inventory?shipment_id=${S.C}`)).body;
    assert.equal(list.length, 3);
    assert.ok(list.every(u => u.shipment_delivered_date === '2026-11-09' && u.received_date));
    // repeating Delivered changes nothing
    const before = await snap();
    assert.equal((await patchShip(S.C, { status: 'DELIVERED' })).status, 200);
    assert.deepEqual((await snap()).inventory_movements, before.inventory_movements);
    assert.equal((await shipRow(S.C)).dd, '2026-11-09');
  });

  it('courier: a mistyped arrival date can be corrected before Closed, without touching units or movements', async () => {
    const before = await snap();
    assert.equal((await patchShip(S.C, { status: 'DELIVERED', delivered_date: '2026-11-10' })).status, 200);
    assert.equal((await shipRow(S.C)).dd, '2026-11-10');
    assert.equal((await patchShip(S.C, { status: 'DELIVERED', delivered_date: '2026-11-09' })).status, 200);
    const after = await snap();
    assert.equal((await shipRow(S.C)).dd, '2026-11-09');
    for (const t of ['physical_inventory', 'inventory_movements', 'shipment_items']) assert.equal(after[t], before[t], t);
  });

  // ── hand-carried batch: no carrier company, no tracking, arrival 2026-11-07 ────────────────────────────────
  it('hand-carried: no tracking number or shipping company; departure unknown; arrival 2026-11-07', async () => {
    S.H = await mkShipment(`${TAG}-HAND`, [{ artwork_id: S.A.id, artwork_size_id: S.sL, quantity: 1 }]);
    const r = await patchShip(S.H, { status: 'SHIPPED', carrier: 'Hand-carried', shipped_date_unknown: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await patchShip(S.H, { status: 'IN_TRANSIT' })).status, 200);
    assert.equal((await patchShip(S.H, { status: 'CUSTOMS' })).status, 200);
    assert.equal((await patchShip(S.H, { status: 'DELIVERED', delivered_date: '2026-11-07' })).status, 200);
    const row = await shipRow(S.H);
    assert.deepEqual([row.carrier, row.tracking_number, row.sd, row.dd], ['Hand-carried', null, null, '2026-11-07']);
    const s = (await q('SELECT source_location, destination_location, expected_ship_date FROM shipments WHERE id=$1', [S.H]))[0];
    assert.deepEqual(s, { source_location: null, destination_location: null, expected_ship_date: null }, 'nothing invented');
    const [u] = await unitsOf(S.H);
    assert.equal(u.status, 'RECEIVED');
    S.hUnit = u.id;
  });

  // ── receipt -> inspection -> AVAILABLE -> reservation -> SOLD ──────────────────────────────────────────────
  it('receipt -> inspection -> AVAILABLE for both batches', async () => {
    for (const id of [...S.cUnits, S.hUnit]) {
      assert.equal((await api('PATCH', `/api/admin/physical-inventory/${id}/status`, { status: 'INSPECTED' })).status, 200);
      assert.equal((await api('PATCH', `/api/admin/physical-inventory/${id}/status`, { status: 'AVAILABLE' })).status, 200);
      const u = (await q('SELECT status, received_date, inspected_date FROM physical_inventory WHERE id=$1', [id]))[0];
      assert.equal(u.status, 'AVAILABLE');
      assert.ok(u.inspected_date >= u.received_date && u.inspected_date >= S.t0);
    }
    for (const id of [S.C, S.H]) assert.equal((await patchShip(id, { status: 'CLOSED' })).status, 200);
    assert.equal((await shipRow(S.C)).sd, null, 'closing keeps the departure unknown');
  });

  it('inquiry -> reservation -> fulfilment -> SOLD from a historical-arrival unit', async () => {
    // publishing is allowed now that the artwork has AVAILABLE units (the publication safeguard accepts it)
    const pub = await api('PUT', `/api/artworks/${S.A.id}`, { show_on_website: true });
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    const created = await api('POST', '/api/order-requests', {
      name: 'B1 Buyer', email: 'b1@example.invalid', items: [{ artwork_id: S.A.id, artwork_size_id: S.sS, quantity: 1 }],
    }, false);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const o = (await api('GET', `/api/admin/order-requests/${created.body.orderRequest.id}`)).body;
    assert.equal((await api('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'CONFIRMED' })).status, 200);
    const cands = (await api('GET', `/api/admin/order-requests/${o.id}/items/${o.items[0].id}/reservation-candidates`)).body;
    const list = Array.isArray(cands) ? cands : cands.candidates;
    assert.ok(list.length >= 1 && list.every(c => c.shipment_delivered_date === '2026-11-09'), JSON.stringify(cands));
    const unit = list[0].id;
    assert.equal((await api('POST', `/api/admin/order-requests/${o.id}/reserve`, { item_id: o.items[0].id, physical_inventory_id: unit })).status, 200);
    assert.equal((await api('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'FULFILLED' })).status, 200);
    assert.equal((await q('SELECT status FROM physical_inventory WHERE id=$1', [unit]))[0].status, 'SOLD');
    assert.deepEqual((await movementsOf(unit)).map(m => m.movement_type),
      ['CREATED', 'SHIPPED', 'RECEIVED', 'INSPECTED', 'ADJUSTED', 'RESERVED', 'SOLD']);
  });

  // ── integrity ──────────────────────────────────────────────────────────────────────────────────────────────
  it('no duplicate units or movements; every timestamp is the real recording time, in order', async () => {
    const counts = await q(`SELECT s.reference_number r, count(pi.id)::int n FROM shipments s
                             LEFT JOIN physical_inventory pi ON pi.shipment_id = s.id
                            WHERE s.reference_number LIKE $1 GROUP BY 1 ORDER BY 1`, [`${TAG}-%`]);
    assert.deepEqual(Object.fromEntries(counts.map(c => [c.r.slice(TAG.length + 1), c.n])), { COURIER: 3, HAND: 1, KNOWN: 1, NORMAL: 1, PREDATED: 1 });
    const dup = await q(`SELECT physical_inventory_id, movement_type, count(*)::int n FROM inventory_movements m
                          JOIN physical_inventory pi ON pi.id = m.physical_inventory_id
                          JOIN shipments s ON s.id = pi.shipment_id
                         WHERE s.reference_number LIKE $1 AND movement_type IN ('CREATED','SHIPPED','RECEIVED','SOLD')
                         GROUP BY 1,2 HAVING count(*) > 1`, [`${TAG}-%`]);
    assert.deepEqual(dup, []);
    const mv = await q(`SELECT m.id, m.created_at FROM inventory_movements m
                          JOIN physical_inventory pi ON pi.id = m.physical_inventory_id
                          JOIN shipments s ON s.id = pi.shipment_id
                         WHERE s.reference_number LIKE $1 ORDER BY m.id`, [`${TAG}-%`]);
    assert.ok(mv.length > 0 && mv.every(m => m.created_at >= S.t0), 'no movement predates this run');
    for (let i = 1; i < mv.length; i++) assert.ok(mv[i].created_at >= mv[i - 1].created_at, 'movement times follow their order');
    // shipment rows: created/updated at the real time, never at the historical dates
    const sh = await q('SELECT created_at, updated_at FROM shipments WHERE reference_number LIKE $1', [`${TAG}-%`]);
    assert.ok(sh.every(s => s.created_at >= S.t0 && s.updated_at >= s.created_at));
  });

  it('timezone boundaries: calendar dates never shift (backend at UTC+14, sessions at UTC+14 and UTC-12)', async () => {
    for (const tz of ['Pacific/Kiritimati', 'Etc/GMT+12', 'UTC', 'Asia/Kolkata']) {
      const c = await pool.connect();
      try {
        await c.query(`SET TIME ZONE '${tz}'`);
        const r = (await c.query('SELECT delivered_date::text d, shipped_date FROM shipments WHERE id = ANY($1) ORDER BY id', [[S.C, S.H]])).rows;
        assert.deepEqual(r.map(x => [x.d, x.shipped_date]), [['2026-11-09', null], ['2026-11-07', null]], tz);
      } finally { c.release(); }
    }
    for (const [id, d] of [[S.C, '2026-11-09'], [S.H, '2026-11-07']]) {
      const g = (await api('GET', `/api/admin/shipments/${id}`)).body;
      assert.equal(g.delivered_date, d);
      assert.equal(g.shipped_date, null);
    }
    const ships = (await api('GET', '/api/admin/shipments')).body;
    const listed = (Array.isArray(ships) ? ships : ships.shipments).filter(s => [S.C, S.H].includes(s.id));
    assert.deepEqual(listed.map(s => [s.shipped_date, s.delivered_date]).sort(), [[null, '2026-11-07'], [null, '2026-11-09']]);
  });
});
