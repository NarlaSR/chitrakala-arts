'use strict';
// ARCH-INV-10 Gate 3A remediation — backend regression tests (HTTP against the REAL backend).
// Node built-in runner:  node --test server/tests/gate3a_remediation.test.js
//
// Covers: D4 damaged-inventory recovery (W6.5-W6.7 revised), shipment DELIVERED -> CLOSED and read-only
// terminal shipments (W5.12/W5.13), terminal order protection (W8.14), USD price preservation on save
// (W4.9), the About API when no content row exists (W10.6), and the origin of ADJUSTED movements (W7.3).
//
// SAFETY: identical to arch_inv10_shipment_lifecycle.test.js. The suite spawns the backend, whose startup
// writes default rows and (on an empty users table) creates the default admin, so it REFUSES to run unless
// DATABASE_URL is a loopback database named chitrakala_scratch_*. Never point it at dev, staging or production.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');
const { calculateUsdPrice, calculateLegacyUsdPrice } = require('../priceUtils');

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

const TAG = `G3A${crypto.randomBytes(3).toString('hex')}`;
const ADMIN_PW = crypto.randomBytes(12).toString('hex');
const JWT = crypto.randomBytes(24).toString('hex');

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
// Runs a request that must be rejected and asserts it changed nothing in any inventory/order table.
async function rejected(expectStatus, method, url, body, expectCode) {
  const before = await snap();
  const r = await api(method, url, body);
  assert.equal(r.status, expectStatus, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  if (expectCode) assert.equal(r.body.code, expectCode, JSON.stringify(r.body));
  assert.deepEqual(await snap(), before, `rejected ${method} ${url} left partial changes`);
  return r;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function mkArtwork(title, extra = {}) {
  await sleep(5); // artwork ids are art-<Date.now()>
  const r = await api('POST', '/api/artworks', {
    title: `${TAG} ${title}`, category: 'g3a-test', description: 'Synthetic Gate 3A remediation fixture artwork',
    status: 'IN_STOCK', sizes: [], ...extra,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const mkUnit = async (artworkId, status, sizeId = null) => (await q(
  `INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, source, created_at, updated_at)
   VALUES ($1,$2,$3,'g3a-test',now(),now()) RETURNING id`, [artworkId, sizeId, status]))[0].id;
const piPatch = (id, b) => api('PATCH', `/api/admin/physical-inventory/${id}/status`, b);
const piStatus = async (id) => (await q('SELECT status FROM physical_inventory WHERE id=$1', [id]))[0].status;
const movs = (id) => q('SELECT * FROM inventory_movements WHERE physical_inventory_id=$1 ORDER BY id', [id]);
const movTypes = async (id) => (await movs(id)).map(m => m.movement_type);
const adjustedTotal = async () => (await q(`SELECT count(*)::int n FROM inventory_movements WHERE movement_type='ADJUSTED'`))[0].n;
const piRow = async (id) => (await api('GET', '/api/admin/physical-inventory')).body.find(r => r.id === id);

describe('Gate 3A remediation — backend regression', { skip: SKIP || false }, () => {
  const S = {};

  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    assert.match((await q('SELECT current_database() d'))[0].d, /^chitrakala_scratch_/);
    await q('DELETE FROM users'); // scratch only (gate above): startup recreates the default admin with this run's password
    const port = await freePort(); base = `http://127.0.0.1:${port}`;
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      DATABASE_URL: process.env.DATABASE_URL, PORT: String(port), JWT_SECRET: JWT, DEFAULT_ADMIN_PASSWORD: ADMIN_PW, NODE_ENV: 'test' };
    server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('backend did not start: ' + serverLog.slice(-500))), 40000);
      const on = (d) => { serverLog += d.toString(); if (serverLog.includes('Server running')) { clearTimeout(t); res(); } };
      server.stdout.on('data', on); server.stderr.on('data', (d) => { serverLog += d.toString(); });
      server.on('exit', (c) => { clearTimeout(t); rej(new Error('backend exited ' + c + ': ' + serverLog.slice(-500))); });
    });
    const login = await api('POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW }, false);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    token = login.body.token;
  });

  after(async () => {
    if (server) { server.removeAllListeners('exit'); server.kill(); }
    if (pool) await pool.end();
  });

  // ── D4: damaged inventory recovery (revised W6.7) ──────────────────────────
  describe('D4 damaged inventory recovery', () => {
    before(async () => {
      S.U = await mkArtwork('D4 unsized');
      S.u1 = await mkUnit(S.U.id, 'RECEIVED');
      S.keepAvail = await mkUnit(S.U.id, 'AVAILABLE'); // lets the artwork be published without an inventory warning
      const pub = await api('PUT', `/api/artworks/${S.U.id}`, { show_on_website: true });
      assert.equal(pub.status, 200, JSON.stringify(pub.body));
    });

    it('a never-damaged unit still follows RECEIVED -> INSPECTED -> AVAILABLE with no notes required', async () => {
      const adjBefore = await adjustedTotal();
      assert.equal((await piPatch(S.u1, { status: 'INSPECTED' })).status, 200);
      assert.equal((await piPatch(S.u1, { status: 'AVAILABLE' })).status, 200);
      assert.deepEqual(await movTypes(S.u1), ['INSPECTED', 'ADJUSTED']);
      assert.equal(await adjustedTotal(), adjBefore + 1, 'W7.3: Mark Available writes exactly one ADJUSTED movement');
    });

    it('W6.5: damage without notes is refused; with notes it is recorded', async () => {
      await rejected(400, 'PATCH', `/api/admin/physical-inventory/${S.u1}/status`, { status: 'DAMAGED' });
      await rejected(400, 'PATCH', `/api/admin/physical-inventory/${S.u1}/status`, { status: 'DAMAGED', condition_notes: '   ' });
      const ok = await piPatch(S.u1, { status: 'DAMAGED', condition_notes: 'G3A test: cracked frame' });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(await piStatus(S.u1), 'DAMAGED');
      assert.equal((await piRow(S.u1)).needs_recovery_inspection, true);
    });

    it('revised W6.7: DAMAGED -> AVAILABLE is refused even though an EARLIER inspection exists; nothing changes', async () => {
      assert.ok((await movTypes(S.u1)).includes('INSPECTED'), 'precondition: an earlier inspection record exists');
      await rejected(400, 'PATCH', `/api/admin/physical-inventory/${S.u1}/status`, { status: 'AVAILABLE' }, 'INVALID_PI_TRANSITION');
      await rejected(400, 'PATCH', `/api/admin/physical-inventory/${S.u1}/status`, { status: 'AVAILABLE', condition_notes: 'looks fine' }, 'INVALID_PI_TRANSITION');
      await rejected(400, 'PATCH', `/api/admin/physical-inventory/${S.u1}/status`, { status: 'INSPECTED', condition_notes: 'skip the queue' }, 'INVALID_PI_TRANSITION');
      assert.equal(await piStatus(S.u1), 'DAMAGED');
    });

    it('a DAMAGED unit cannot be reserved while recovery is incomplete', async () => {
      const created = await api('POST', '/api/order-requests', { name: 'G3A D4', email: 'd4@example.invalid', items: [{ artwork_id: S.U.id, quantity: 1 }] }, false);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const o = (await api('GET', `/api/admin/order-requests/${created.body.orderRequest.id}`)).body;
      assert.equal((await api('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'CONFIRMED' })).status, 200);
      await rejected(409, 'POST', `/api/admin/order-requests/${o.id}/reserve`, { item_id: o.items[0].id, physical_inventory_id: S.u1 });
      const cands = (await api('GET', `/api/admin/order-requests/${o.id}/items/${o.items[0].id}/reservation-candidates`)).body;
      assert.ok(!cands.some(c => c.id === S.u1), 'damaged unit must not be a reservation candidate');
      S.d4Order = o;
    });

    it('recovery path: re-inspection requested -> recovery inspection REQUIRES notes -> AVAILABLE; history preserved', async () => {
      const adjBefore = await adjustedTotal();
      const req = await piPatch(S.u1, { status: 'INSPECTION_REQUIRED', condition_notes: 'sent to restorer' });
      assert.equal(req.status, 200, JSON.stringify(req.body));
      assert.equal((await piRow(S.u1)).needs_recovery_inspection, true, 'still pending until a NEW inspection is recorded');
      // AVAILABLE is not reachable from INSPECTION_REQUIRED, and the inspection itself needs documentation
      await rejected(400, 'PATCH', `/api/admin/physical-inventory/${S.u1}/status`, { status: 'AVAILABLE' }, 'INVALID_PI_TRANSITION');
      await rejected(400, 'PATCH', `/api/admin/physical-inventory/${S.u1}/status`, { status: 'INSPECTED' }, 'RECOVERY_NOTES_REQUIRED');
      await rejected(400, 'PATCH', `/api/admin/physical-inventory/${S.u1}/status`, { status: 'INSPECTED', condition_notes: '  ' }, 'RECOVERY_NOTES_REQUIRED');

      const before = (await q('SELECT inspected_date FROM physical_inventory WHERE id=$1', [S.u1]))[0].inspected_date;
      const insp = await piPatch(S.u1, { status: 'INSPECTED', condition_notes: 'frame repaired; inspected OK' });
      assert.equal(insp.status, 200, JSON.stringify(insp.body));
      const after = (await q('SELECT inspected_date, condition_notes FROM physical_inventory WHERE id=$1', [S.u1]))[0];
      assert.ok(new Date(after.inspected_date) > new Date(before), 'inspection date/time is refreshed by the recovery inspection');
      assert.equal(after.condition_notes, 'frame repaired; inspected OK');
      assert.equal((await piRow(S.u1)).needs_recovery_inspection, false);

      assert.equal((await piPatch(S.u1, { status: 'AVAILABLE' })).status, 200);
      assert.equal(await piStatus(S.u1), 'AVAILABLE');

      const m = await movs(S.u1);
      assert.deepEqual(m.map(x => x.movement_type),
        ['INSPECTED', 'ADJUSTED', 'DAMAGED', 'ADJUSTED', 'INSPECTED', 'ADJUSTED'], 'complete, append-only history');
      assert.ok(m.every(x => x.created_by === 'admin'), 'administrator identity recorded on every movement');
      assert.ok(m.every(x => x.created_at), 'date/time recorded on every movement');
      assert.equal(m[2].notes, 'G3A test: cracked frame', 'the original damage record is preserved untouched');
      assert.match(m[3].notes, /^Re-inspection required after damage.*sent to restorer/);
      assert.match(m[4].notes, /^Recovery inspection after damage: frame repaired; inspected OK$/);
      assert.match(m[5].notes, /recovered after damage; new inspection recorded/);
      assert.equal(await adjustedTotal(), adjBefore + 2, 'W7.3: one ADJUSTED for INSPECTION_REQUIRED and one for AVAILABLE');
    });

    it('a second damage event needs a second new inspection (the first recovery does not carry over)', async () => {
      assert.equal((await piPatch(S.u1, { status: 'DAMAGED', condition_notes: 'G3A test: dropped again' })).status, 200);
      assert.equal((await piRow(S.u1)).needs_recovery_inspection, true);
      await rejected(400, 'PATCH', `/api/admin/physical-inventory/${S.u1}/status`, { status: 'AVAILABLE' }, 'INVALID_PI_TRANSITION');
    });

    it('defence in depth: even a unit forced into INSPECTED by bad data cannot become AVAILABLE without a post-damage inspection', async () => {
      const u = await mkUnit(S.U.id, 'AVAILABLE');
      assert.equal((await piPatch(u, { status: 'DAMAGED', condition_notes: 'G3A test: chipped' })).status, 200);
      await q(`UPDATE physical_inventory SET status='INSPECTED' WHERE id=$1`, [u]); // simulated corruption (scratch DB only)
      await rejected(400, 'PATCH', `/api/admin/physical-inventory/${u}/status`, { status: 'AVAILABLE' }, 'RECOVERY_INSPECTION_REQUIRED');
      assert.equal(await piStatus(u), 'INSPECTED');
    });

    it('DAMAGED units can still be archived (unchanged), and archiving writes its movement', async () => {
      const u = await mkUnit(S.U.id, 'AVAILABLE');
      assert.equal((await piPatch(u, { status: 'DAMAGED', condition_notes: 'G3A test: beyond repair' })).status, 200);
      assert.equal((await piPatch(u, { status: 'ARCHIVED' })).status, 200);
      assert.deepEqual(await movTypes(u), ['DAMAGED', 'ARCHIVED']);
    });
  });

  // ── W5.12 / W5.13: shipment lifecycle ──────────────────────────────────────
  describe('shipment DELIVERED -> CLOSED and read-only terminal shipments', () => {
    it('lists the legal next statuses with each shipment (the UI builds its dropdown from this)', async () => {
      const r = await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-LC` });
      assert.equal(r.status, 201);
      S.ship = r.body.id;
      const g = (await api('GET', `/api/admin/shipments/${S.ship}`)).body;
      assert.deepEqual(g.allowed_next_statuses, ['READY_TO_SHIP', 'SHIPPED', 'CANCELLED']);
    });

    it('W5.12: DRAFT ... DELIVERED -> CLOSED succeeds; CLOSED is final', async () => {
      const U2 = await mkArtwork('Shipment unsized');
      const add = await api('POST', `/api/admin/shipments/${S.ship}/items`, { artwork_id: U2.id, quantity: 1 });
      assert.equal(add.status, 201, JSON.stringify(add.body));
      const p = (b) => api('PATCH', `/api/admin/shipments/${S.ship}`, b);
      assert.equal((await p({ status: 'SHIPPED', carrier: 'G3A Carrier' })).status, 200);
      assert.equal((await p({ status: 'IN_TRANSIT' })).status, 200);
      assert.equal((await p({ status: 'CUSTOMS' })).status, 200);
      const delivered = await p({ status: 'DELIVERED' });
      assert.equal(delivered.status, 200);
      assert.deepEqual(delivered.body.allowed_next_statuses, ['CLOSED']);
      assert.deepEqual((await api('GET', `/api/admin/shipments/${S.ship}`)).body.allowed_next_statuses, ['CLOSED']);

      const closed = await p({ status: 'CLOSED' });
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      assert.equal(closed.body.status, 'CLOSED');
      assert.deepEqual(closed.body.allowed_next_statuses, []);
      S.closedUnits = (await q('SELECT status FROM physical_inventory WHERE shipment_id=$1', [S.ship])).map(x => x.status);
      assert.deepEqual(S.closedUnits, ['RECEIVED'], 'closing does not touch units');
    });

    it('W5.13: a CLOSED shipment rejects every change (status, fields, items) and changes nothing', async () => {
      const url = `/api/admin/shipments/${S.ship}`;
      for (const status of ['DRAFT', 'READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED', 'CLOSED', 'CANCELLED']) {
        await rejected(400, 'PATCH', url, { status, carrier: 'X' }, 'SHIPMENT_READ_ONLY');
      }
      await rejected(400, 'PATCH', url, { notes: 'edit after close' }, 'SHIPMENT_READ_ONLY');
      await rejected(400, 'PATCH', url, { carrier: 'Other', tracking_number: 'T1' }, 'SHIPMENT_READ_ONLY');
      await rejected(400, 'POST', `${url}/items`, { artwork_id: (await q('SELECT artwork_id FROM shipment_items WHERE shipment_id=$1', [S.ship]))[0].artwork_id, quantity: 1 });
      const itemId = (await q('SELECT id FROM shipment_items WHERE shipment_id=$1', [S.ship]))[0].id;
      await rejected(400, 'DELETE', `${url}/items/${itemId}`);
    });

    it('a CANCELLED shipment is also read-only (cancellation semantics for its units are unchanged: decision D3 pending)', async () => {
      const r = await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-CX` });
      const id = r.body.id;
      const cancelled = await api('PATCH', `/api/admin/shipments/${id}`, { status: 'CANCELLED', cancellation_reason: 'gate-3a regression' });
      assert.equal(cancelled.status, 200);
      assert.deepEqual(cancelled.body.allowed_next_statuses, []);
      await rejected(400, 'PATCH', `/api/admin/shipments/${id}`, { notes: 'x' }, 'SHIPMENT_READ_ONLY');
      await rejected(400, 'PATCH', `/api/admin/shipments/${id}`, { status: 'DRAFT' }, 'SHIPMENT_READ_ONLY');
    });

    it('unchanged guards: skipping steps and unknown statuses are still rejected before CLOSED', async () => {
      const r = await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-SK` });
      await rejected(400, 'PATCH', `/api/admin/shipments/${r.body.id}`, { status: 'CLOSED' });
      await rejected(400, 'PATCH', `/api/admin/shipments/${r.body.id}`, { status: 'DELIVERED' });
      await rejected(400, 'PATCH', `/api/admin/shipments/${r.body.id}`, { status: 'BOGUS' });
    });
  });

  // ── W8.14: terminal order protection (backend 409 verified over HTTP) ──────
  describe('terminal orders (FULFILLED / CANCELLED) reject every status change with HTTP 409', () => {
    const ALL = ['NEW', 'REVIEWING', 'QUOTE_SENT', 'CONFIRMED', 'CANCELLED', 'FULFILLED'];

    it('W8.14 FULFILLED order: every target status is 409 and nothing changes', async () => {
      const A = await mkArtwork('Order fulfil');
      const unit = await mkUnit(A.id, 'AVAILABLE');
      assert.equal((await api('PUT', `/api/artworks/${A.id}`, { show_on_website: true })).status, 200);
      const created = await api('POST', '/api/order-requests', { name: 'G3A Fulfil', email: 'f@example.invalid', items: [{ artwork_id: A.id, quantity: 1 }] }, false);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const o = (await api('GET', `/api/admin/order-requests/${created.body.orderRequest.id}`)).body;
      assert.equal((await api('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'CONFIRMED' })).status, 200);
      assert.equal((await api('POST', `/api/admin/order-requests/${o.id}/reserve`, { item_id: o.items[0].id, physical_inventory_id: unit })).status, 200);
      assert.equal((await api('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'FULFILLED' })).status, 200);
      assert.equal(await piStatus(unit), 'SOLD');
      for (const status of ALL) {
        const r = await rejected(409, 'PATCH', `/api/admin/order-requests/${o.id}/status`, { status });
        assert.match(r.body.error, /Cannot change the status of a FULFILLED order/);
      }
      assert.equal((await api('GET', `/api/admin/order-requests/${o.id}`)).body.status, 'FULFILLED');
    });

    it('W8.14 CANCELLED order: every target status is 409 and nothing changes', async () => {
      const A = await mkArtwork('Order cancel');
      await mkUnit(A.id, 'AVAILABLE');
      assert.equal((await api('PUT', `/api/artworks/${A.id}`, { show_on_website: true })).status, 200);
      const created = await api('POST', '/api/order-requests', { name: 'G3A Cancel', email: 'c@example.invalid', items: [{ artwork_id: A.id, quantity: 1 }] }, false);
      assert.equal(created.status, 201);
      const id = created.body.orderRequest.id;
      assert.equal((await api('PATCH', `/api/admin/order-requests/${id}/status`, { status: 'CANCELLED' })).status, 200);
      for (const status of ALL) {
        const r = await rejected(409, 'PATCH', `/api/admin/order-requests/${id}/status`, { status });
        assert.match(r.body.error, /Cannot change the status of a CANCELLED order/);
      }
    });
  });

  // ── W4.9: USD price preserved when INR is unchanged ────────────────────────
  describe('USD price is preserved when an artwork is saved without changing its INR price', () => {
    const setSetting = (key, value) => q(`INSERT INTO pricing_settings (key, value, updated_at) VALUES ($1,$2,now())
                                          ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=now()`, [key, value]);
    const art = async (id) => (await q('SELECT price_inr, price_usd, fx_rate_used, multiplier_used FROM artworks WHERE id=$1', [id]))[0];
    const adminArt = async (id) => (await api('GET', '/api/admin/artworks')).body.find(a => a.id === id);

    it('creates with the current settings, then a no-change save keeps USD / FX / multiplier and size USD prices', async () => {
      await setSetting('fx_rate', '83'); await setSetting('usd_multiplier', '1.75');
      const a = await mkArtwork('Priced', { price: '10000', sizes: [{ size: 'Small', price: '10000' }, { size: 'Large', price: '20000' }] });
      S.P = a.id;
      // Force LEGACY size rows (NULL persisted USD): these tests describe how pre-existing sizes behave, in either schema state.
      await q(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='artwork_sizes' AND column_name='price_usd') THEN UPDATE artwork_sizes SET price_usd = NULL WHERE artwork_id = '${S.P}'; END IF; END $$`);
      const created = await art(S.P);
      assert.equal(Number(created.price_usd), calculateUsdPrice(10000, 83, 1.75));
      assert.equal(Number(created.fx_rate_used), 83);
      const sizesBefore = (await adminArt(S.P)).sizes.map(s => [s.size_label, Number(s.price_usd)]);
      assert.deepEqual(sizesBefore, [['Small', 211], ['Large', 422]]);

      // pricing settings change AFTER the artwork was priced
      await setSetting('fx_rate', '90'); await setSetting('usd_multiplier', '2');

      // W4.9: save with the same INR price (the admin form always re-sends it) and an unrelated edit
      const save = await api('PUT', `/api/artworks/${S.P}`, { price: '10000', description: 'Synthetic Gate 3A description edited' });
      assert.equal(save.status, 200, JSON.stringify(save.body));
      const afterSame = await art(S.P);
      assert.deepEqual(afterSame, created, 'price_usd / fx_rate_used / multiplier_used must be untouched');
      assert.deepEqual((await adminArt(S.P)).sizes.map(s => [s.size_label, Number(s.price_usd)]), sizesBefore, 'size USD prices unchanged');
    });

    it('a no-change save that also re-sends the size rows does not reprice either', async () => {
      const sizes = await q('SELECT id,size_label,price FROM artwork_sizes WHERE artwork_id=$1 ORDER BY price', [S.P]);
      const before = await art(S.P);
      const r = await api('PUT', `/api/artworks/${S.P}`, { price: '10000.00', sizes: JSON.stringify(sizes.map(s => ({ id: s.id, size_label: s.size_label, price: s.price }))) });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await art(S.P), before);
    });

    it('a REAL INR change still recomputes USD with the current settings', async () => {
      const r = await api('PUT', `/api/artworks/${S.P}`, { price: '12000' });
      assert.equal(r.status, 200);
      const a = await art(S.P);
      assert.equal(Number(a.price_inr), 12000);
      assert.equal(Number(a.price_usd), calculateUsdPrice(12000, 90, 2));
      assert.equal(Number(a.fx_rate_used), 90);
      assert.equal(Number(a.multiplier_used), 2);
    });

    it('clearing the price still means "Price on request"; a legacy row with no stored USD is filled on save', async () => {
      const cleared = await api('PUT', `/api/artworks/${S.P}`, { price: '' });
      assert.equal(cleared.status, 200);
      const a = await art(S.P);
      assert.equal(a.price_inr, null); assert.equal(a.price_usd, null);

      const L = await mkArtwork('Legacy no USD', { price: '5000' });
      await q('UPDATE artworks SET price_usd = NULL, fx_rate_used = NULL, multiplier_used = NULL WHERE id=$1', [L.id]);
      assert.equal((await api('PUT', `/api/artworks/${L.id}`, { price: '5000' })).status, 200);
      // The edit path reads the artwork with its read-time derived USD (what customers were already shown, legacy
      // whole-dollar rounding) and keeps it: an unchanged INR price never reprices (D2 item 7), even a derived one.
      assert.equal(Number((await art(L.id)).price_usd), calculateLegacyUsdPrice(5000, 90, 2));
    });

    it('order price snapshots are never rewritten by an artwork save', async () => {
      const before = await q('SELECT id, snapshot_price_inr, snapshot_price_usd FROM order_request_items ORDER BY id');
      await api('PUT', `/api/artworks/${S.P}`, { price: '15000' });
      assert.deepEqual(await q('SELECT id, snapshot_price_inr, snapshot_price_usd FROM order_request_items ORDER BY id'), before);
    });
  });

  // ── W10.6: About API with no content row ───────────────────────────────────
  describe('About page API', () => {
    it('answers 404 with a JSON error (not a crash) when no About content exists; the page shows a graceful message', async () => {
      await q('DELETE FROM art_forms'); await q('DELETE FROM about'); // scratch only
      const r = await api('GET', '/api/about', undefined, false);
      assert.equal(r.status, 404);
      assert.equal(typeof r.body.error, 'string');
    });
  });
});
