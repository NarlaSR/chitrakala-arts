'use strict';
// ARCH-INV-10 customer-readiness decisions (2026-11-28) — HTTP regression tests against the REAL backend:
//   D3 cancelling a DRAFT shipment archives its units atomically, with an audit trail
//   D6 inventory-aware public availability (public API classification; backend reservation still authoritative)
//   D2 tiered USD pricing as persisted through the admin API (boundaries; sizes keep the legacy derivation)
//   D1 order snapshots (what administrators can and cannot see about the quoted amount)
//   D5 contact API and the contact form path (dry-run: no real email is ever sent)
// Run: node --test --test-concurrency=1 server/tests/gate3b_customer_ready.test.js
//
// SAFETY: same gate as the other HTTP suites — loopback database named chitrakala_scratch_* only.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { RELAY_SECRET, networkStatedBy } = require('./helpers/relayNetwork');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');
const { calculateUsdPrice, calculateLegacyUsdPrice } = require('../priceUtils');
const { classifyPublicAvailability } = require('../publicAvailability');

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

const TAG = `G3B${crypto.randomBytes(3).toString('hex')}`;
const ADMIN_PW = crypto.randomBytes(12).toString('hex');
const JWT = crypto.randomBytes(24).toString('hex');
let pool; let server; let base; let token; let serverLog = '';

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej);
});
async function q(sql, params = []) { return (await pool.query(sql, params)).rows; }
async function api(method, url, body, auth = true) {
  const headers = { 'Content-Type': 'application/json', ...networkStatedBy(url, body) };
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
async function mkArtwork(title, extra = {}) {
  await sleep(5);
  const r = await api('POST', '/api/artworks', {
    title: `${TAG} ${title}`, category: 'g3b-test', description: 'Synthetic customer-readiness fixture artwork',
    status: 'IN_STOCK', sizes: [], ...extra,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const publish = async (id) => {
  const r = await api('PUT', `/api/artworks/${id}`, { show_on_website: true, override_no_inventory: 'true' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const mkUnit = async (artworkId, status, sizeId = null) => (await q(
  `INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, source, created_at, updated_at)
   VALUES ($1,$2,$3,'g3b-test',now(),now()) RETURNING id`, [artworkId, sizeId, status]))[0].id;
const sizeIds = async (artworkId) => (await q('SELECT id,size_label FROM artwork_sizes WHERE artwork_id=$1 ORDER BY price', [artworkId]));
// Public amounts are sent only to a stated priced country (owner decision 2026-12-27), so these read as a US visitor.
const pub = async (id) => {
  const r = await api('GET', `/api/artworks/${id}?country=US`, undefined, false);
  assert.deepEqual([r.status, r.body && r.body.id], [200, id], `public artwork: ${JSON.stringify(r.body)}`);
  return r.body;
};
// RECOVERY BUILD: public responses carry no amount, so stored prices are read from the signed-in staff list.
const stored = async (id) => (await api('GET', '/api/admin/artworks')).body.find((a) => a.id === id);
const noAmount = (v) => assert.ok(!/"(price|price_inr|price_usd|quoted_unit_price|quoted_line_total|quote_total)":\s*"?\d|₹|\$\s?\d|\bRs\.?\s?\d|\b(?:INR|USD)\s?\d/.test(JSON.stringify(v)), `carries an amount: ${JSON.stringify(v)}`);
const movs = (id) => q('SELECT * FROM inventory_movements WHERE physical_inventory_id=$1 ORDER BY id', [id]);

describe('Customer-readiness decisions D1-D6 — backend regression', { skip: SKIP || false }, () => {
  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    assert.match((await q('SELECT current_database() d'))[0].d, /^chitrakala_scratch_/);
    await q('DELETE FROM users');
    const port = await freePort(); base = `http://127.0.0.1:${port}`;
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      DATABASE_URL: process.env.DATABASE_URL, PORT: String(port), JWT_SECRET: JWT, DEFAULT_ADMIN_PASSWORD: ADMIN_PW,
      NODE_ENV: 'test', CONTACT_FORM_DRY_RUN: 'true', PRICING_EDGE_SECRET: RELAY_SECRET };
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
    try { await q('DROP TRIGGER IF EXISTS g3b_fail ON inventory_movements'); await q('DROP FUNCTION IF EXISTS g3b_fail_movement()'); } catch { /* best effort */ }
    if (server) { server.removeAllListeners('exit'); server.kill(); }
    if (pool) await pool.end();
  });

  // ── D3: cancelling a DRAFT shipment ────────────────────────────────────────
  describe('D3 cancelling a DRAFT shipment archives its units', () => {
    const cancel = (id, reason) => api('PATCH', `/api/admin/shipments/${id}`, { status: 'CANCELLED', ...(reason === undefined ? {} : { cancellation_reason: reason }) });
    const newDraft = async (ref, items) => {
      const s = (await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-${ref}` })).body;
      const units = [];
      for (const it of items) {
        const r = await api('POST', `/api/admin/shipments/${s.id}/items`, it);
        assert.equal(r.status, 201, JSON.stringify(r.body));
        units.push(...r.body.physicalInventoryRows.map(p => p.id));
      }
      return { id: s.id, units };
    };

    it('a reason is mandatory; without one nothing changes', async () => {
      const A = await mkArtwork('D3 reason');
      const sh = await newDraft('REASON', [{ artwork_id: A.id, quantity: 2 }]);
      await rejected(400, 'PATCH', `/api/admin/shipments/${sh.id}`, { status: 'CANCELLED' }, 'CANCELLATION_REASON_REQUIRED');
      await rejected(400, 'PATCH', `/api/admin/shipments/${sh.id}`, { status: 'CANCELLED', cancellation_reason: '   ' }, 'CANCELLATION_REASON_REQUIRED');
      await rejected(400, 'PATCH', `/api/admin/shipments/${sh.id}`, { status: 'CANCELLED', cancellation_reason: 'x'.repeat(501) }, 'CANCELLATION_REASON_TOO_LONG');
    });

    it('success with multiple units: all ARCHIVED, shipment link kept, one append-only movement each with admin, reason and time', async () => {
      const A = await mkArtwork('D3 multi', { sizes: [{ size: 'Small', price: '1000' }, { size: 'Large', price: '2000' }] });
      const [small, large] = await sizeIds(A.id);
      const sh = await newDraft('MULTI', [
        { artwork_id: A.id, artwork_size_id: small.id, quantity: 2 },
        { artwork_id: A.id, artwork_size_id: large.id, quantity: 1 },
      ]);
      assert.equal(sh.units.length, 3);
      const movBefore = (await q('SELECT count(*)::int n FROM inventory_movements'))[0].n;
      const r = await cancel(sh.id, 'order withdrawn by the studio');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.status, 'CANCELLED');
      assert.deepEqual(r.body.allowed_next_statuses, []);

      const units = await q('SELECT id, status, shipment_id, artwork_size_id FROM physical_inventory WHERE id = ANY($1) ORDER BY id', [sh.units]);
      assert.deepEqual(units.map(u => u.status), ['ARCHIVED', 'ARCHIVED', 'ARCHIVED']);
      assert.ok(units.every(u => u.shipment_id === sh.id), 'the historical shipment association is preserved');
      assert.deepEqual(units.map(u => u.artwork_size_id), [small.id, small.id, large.id], 'sizes preserved');

      assert.equal((await q('SELECT count(*)::int n FROM inventory_movements'))[0].n, movBefore + 3, 'exactly one new movement per unit');
      for (const id of sh.units) {
        const m = await movs(id);
        assert.deepEqual(m.map(x => x.movement_type), ['CREATED', 'ARCHIVED'], 'history is appended, never rewritten');
        const a = m[1];
        assert.equal(a.created_by, 'admin');
        assert.ok(a.created_at);
        assert.equal(a.reference_type, 'shipment');
        assert.equal(a.reference_id, String(sh.id));
        assert.match(a.notes, /Shipment cancelled from DRAFT: order withdrawn by the studio/);
      }
      const ship = (await q('SELECT status, notes FROM shipments WHERE id=$1', [sh.id]))[0];
      assert.equal(ship.status, 'CANCELLED');
      assert.match(ship.notes, /Cancelled by admin at \d{4}-\d{2}-\d{2}T.*: order withdrawn by the studio/, 'shipment-level audit line (who, when, why)');
    });

    it('archived units no longer count as incoming or available stock and are never reusable', async () => {
      const A = await mkArtwork('D3 counts');
      await publish(A.id);
      const sh = await newDraft('COUNTS', [{ artwork_id: A.id, quantity: 2 }]);
      let alerts = (await api('GET', '/api/admin/inventory-alerts')).body;
      const before = [...alerts.depleted, ...alerts.untracked].find(x => x.artwork_id === A.id);
      assert.equal(before.likely_cause, 'INBOUND_ONLY', 'while the shipment is a live draft its units are incoming');

      assert.equal((await cancel(sh.id, 'counts check')).status, 200);
      alerts = (await api('GET', '/api/admin/inventory-alerts')).body;
      const after = [...alerts.depleted, ...alerts.untracked].find(x => x.artwork_id === A.id);
      assert.equal(after.likely_cause, 'ARCHIVED', 'archived units are not incoming stock');
      assert.equal(after.status_counts.PENDING_SHIPMENT, 0);
      assert.equal(after.status_counts.ARCHIVED, 2);
      assert.equal((await pub(A.id)).availability, 'UNAVAILABLE', 'never counted as saleable');

      for (const id of sh.units) {
        // no transition out of ARCHIVED, no reservation, no re-attachment
        await rejected(400, 'PATCH', `/api/admin/physical-inventory/${id}/status`, { status: 'AVAILABLE' }, 'INVALID_PI_TRANSITION');
        await rejected(400, 'PATCH', `/api/admin/physical-inventory/${id}/status`, { status: 'RECEIVED' }, 'INVALID_PI_TRANSITION');
      }
      await rejected(400, 'POST', `/api/admin/shipments/${sh.id}/items`, { artwork_id: A.id, quantity: 1 });
      await rejected(400, 'DELETE', `/api/admin/shipments/${sh.id}/items/${(await q('SELECT id FROM shipment_items WHERE shipment_id=$1', [sh.id]))[0].id}`);

      const created = await api('POST', '/api/order-requests', { name: 'G3B D3', email: 'd3@example.invalid', items: [{ artwork_id: A.id, quantity: 1 }] }, false);
      assert.equal(created.status, 201);
      const o = (await api('GET', `/api/admin/order-requests/${created.body.orderRequest.id}`)).body;
      await api('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'CONFIRMED' });
      await rejected(409, 'POST', `/api/admin/order-requests/${o.id}/reserve`, { item_id: o.items[0].id, physical_inventory_id: sh.units[0] });
      const cands = (await api('GET', `/api/admin/order-requests/${o.id}/items/${o.items[0].id}/reservation-candidates`)).body;
      assert.deepEqual(cands, [], 'no archived unit is offered as a reservation candidate');
    });

    it('repeat cancellation is refused and adds nothing', async () => {
      const A = await mkArtwork('D3 repeat');
      const sh = await newDraft('REPEAT', [{ artwork_id: A.id, quantity: 1 }]);
      assert.equal((await cancel(sh.id, 'first')).status, 200);
      const before = await snap();
      for (const reason of ['first', 'again']) {
        const r = await cancel(sh.id, reason);
        assert.equal(r.status, 400); assert.equal(r.body.code, 'SHIPMENT_READ_ONLY');
      }
      assert.deepEqual(await snap(), before);
      assert.equal((await movs(sh.units[0])).filter(m => m.movement_type === 'ARCHIVED').length, 1);
    });

    it('an empty DRAFT shipment can be cancelled (reason recorded on the shipment)', async () => {
      const sh = await newDraft('EMPTY', []);
      const r = await cancel(sh.id, 'created by mistake');
      assert.equal(r.status, 200);
      assert.match((await q('SELECT notes FROM shipments WHERE id=$1', [sh.id]))[0].notes, /created by mistake/);
    });

    it('atomic: a failure while writing a movement rolls back the cancellation AND the archiving', async () => {
      const A = await mkArtwork('D3 rollback');
      const sh = await newDraft('ROLLBACK', [{ artwork_id: A.id, quantity: 3 }]);
      await q(`CREATE OR REPLACE FUNCTION g3b_fail_movement() RETURNS trigger AS $$
               BEGIN IF NEW.notes LIKE '%G3B_FORCE_FAIL%' THEN RAISE EXCEPTION 'forced failure (test)'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
      await q('CREATE TRIGGER g3b_fail BEFORE INSERT ON inventory_movements FOR EACH ROW EXECUTE FUNCTION g3b_fail_movement()');
      try {
        const before = await snap();
        const r = await cancel(sh.id, 'G3B_FORCE_FAIL');
        assert.equal(r.status, 500);
        assert.deepEqual(await snap(), before, 'nothing may be partially applied');
        assert.equal((await q('SELECT status FROM shipments WHERE id=$1', [sh.id]))[0].status, 'DRAFT');
        assert.deepEqual((await q('SELECT status FROM physical_inventory WHERE id = ANY($1)', [sh.units])).map(x => x.status), ['PENDING_SHIPMENT', 'PENDING_SHIPMENT', 'PENDING_SHIPMENT']);
      } finally {
        await q('DROP TRIGGER IF EXISTS g3b_fail ON inventory_movements');
      }
      assert.equal((await cancel(sh.id, 'retry after the failure')).status, 200, 'the shipment is still cancellable once the fault is gone');
      assert.deepEqual((await q('SELECT status FROM physical_inventory WHERE id = ANY($1)', [sh.units])).map(x => x.status), ['ARCHIVED', 'ARCHIVED', 'ARCHIVED']);
    });

    it('D3b (approved 2026-11-28): READY_TO_SHIP cancellation needs a reason and archives its units too (full coverage in gate3c)', async () => {
      const A = await mkArtwork('D3 ready');
      const sh = await newDraft('READY', [{ artwork_id: A.id, quantity: 1 }]);
      assert.equal((await api('PATCH', `/api/admin/shipments/${sh.id}`, { status: 'READY_TO_SHIP' })).status, 200);
      await rejected(400, 'PATCH', `/api/admin/shipments/${sh.id}`, { status: 'CANCELLED' }, 'CANCELLATION_REASON_REQUIRED');
      assert.equal((await cancel(sh.id, 'ready-to-ship cancel')).status, 200);
      assert.equal((await q('SELECT status FROM physical_inventory WHERE id=$1', [sh.units[0]]))[0].status, 'ARCHIVED');
    });

    it('shipped shipments cannot be cancelled and their units are never archived by this rule', async () => {
      const A = await mkArtwork('D3 shipped');
      const sh = await newDraft('SHIPPED', [{ artwork_id: A.id, quantity: 1 }]);
      assert.equal((await api('PATCH', `/api/admin/shipments/${sh.id}`, { status: 'SHIPPED', carrier: 'G3B' })).status, 200);
      await rejected(400, 'PATCH', `/api/admin/shipments/${sh.id}`, { status: 'CANCELLED', cancellation_reason: 'too late' });
      assert.equal((await q('SELECT status FROM physical_inventory WHERE id=$1', [sh.units[0]]))[0].status, 'IN_TRANSIT');
    });
  });

  // ── D6: inventory-aware public availability ────────────────────────────────
  describe('D6 public availability', () => {
    it('pure classification: eligible stock only, exact size, made-to-order, NULL-size never eligible for sized artwork', () => {
      const sized = { status: 'IN_STOCK', sizes: [{ id: 1 }, { id: 2 }] };
      assert.deepEqual(classifyPublicAvailability(sized, [{ artwork_size_id: 1, n: 1 }]),
        { availability: 'IN_STOCK', sizes: [{ id: 1, availability: 'IN_STOCK' }, { id: 2, availability: 'UNAVAILABLE' }] });
      assert.equal(classifyPublicAvailability(sized, [{ artwork_size_id: null, n: 5 }]).availability, 'UNAVAILABLE');
      assert.equal(classifyPublicAvailability(sized, []).availability, 'UNAVAILABLE');
      assert.equal(classifyPublicAvailability({ status: 'IN_STOCK', sizes: [] }, [{ artwork_size_id: null, n: 1 }]).availability, 'IN_STOCK');
      assert.equal(classifyPublicAvailability({ status: 'IN_STOCK', sizes: [] }, [{ artwork_size_id: 9, n: 1 }]).availability, 'UNAVAILABLE');
      assert.equal(classifyPublicAvailability({ status: 'MADE_TO_ORDER', sizes: [{ id: 1 }] }, []).sizes[0].availability, 'MADE_TO_ORDER');
    });

    it('unsized artwork: IN_STOCK only with an AVAILABLE unit; every other unit status is not saleable', async () => {
      const A = await mkArtwork('D6 unsized');
      await publish(A.id);
      assert.equal((await pub(A.id)).availability, 'UNAVAILABLE', 'no inventory at all');
      for (const status of ['PENDING_SHIPMENT', 'IN_TRANSIT', 'RECEIVED', 'INSPECTION_REQUIRED', 'INSPECTED', 'RESERVED', 'SOLD', 'DAMAGED', 'ARCHIVED']) {
        const id = await mkUnit(A.id, status);
        assert.equal((await pub(A.id)).availability, 'UNAVAILABLE', `${status} must not make the artwork available`);
        await q('DELETE FROM physical_inventory WHERE id=$1', [id]);
      }
      const unit = await mkUnit(A.id, 'AVAILABLE');
      const body = await pub(A.id);
      assert.equal(body.availability, 'IN_STOCK');
      assert.equal(body.status, 'IN_STOCK', 'the catalog status field is untouched');
      await q('UPDATE physical_inventory SET status=$2 WHERE id=$1', [unit, 'SOLD']);
      assert.equal((await pub(A.id)).availability, 'UNAVAILABLE', 'sold out');
    });

    it('sized artwork: availability is per exact size; a NULL-size (historical) unit never counts', async () => {
      const A = await mkArtwork('D6 sized', { sizes: [{ size: 'Small', price: '1000' }, { size: 'Large', price: '2000' }] });
      const [small, large] = await sizeIds(A.id);
      await publish(A.id);
      await mkUnit(A.id, 'AVAILABLE', null);                 // historical NULL-size stock
      assert.equal((await pub(A.id)).availability, 'UNAVAILABLE');
      await mkUnit(A.id, 'AVAILABLE', small.id);
      await mkUnit(A.id, 'SOLD', large.id);
      await mkUnit(A.id, 'RESERVED', large.id);
      const body = await pub(A.id);
      assert.equal(body.availability, 'IN_STOCK', 'in stock when any size is');
      const bySize = Object.fromEntries(body.sizes.map(s => [s.size_label, s.availability]));
      assert.deepEqual(bySize, { Small: 'IN_STOCK', Large: 'UNAVAILABLE' });
    });

    it('made-to-order is MADE_TO_ORDER for the artwork and every size, with or without inventory', async () => {
      const M = await mkArtwork('D6 mto', { status: 'MADE_TO_ORDER', sizes: [{ size: 'Small', price: '1500' }, { size: 'Large', price: '2500' }] });
      await publish(M.id);
      const body = await pub(M.id);
      assert.equal(body.availability, 'MADE_TO_ORDER');
      assert.ok(body.sizes.every(s => s.availability === 'MADE_TO_ORDER'));
    });

    it('interaction with reservations, fulfilment and damage recovery (D4): availability follows the real units', async () => {
      const A = await mkArtwork('D6 interplay');
      await publish(A.id);
      const unit = await mkUnit(A.id, 'AVAILABLE');
      assert.equal((await pub(A.id)).availability, 'IN_STOCK');

      const created = await api('POST', '/api/order-requests', { name: 'G3B D6', email: 'd6@example.invalid', items: [{ artwork_id: A.id, quantity: 1 }] }, false);
      assert.equal(created.status, 201, 'an inquiry is still accepted: it is not a reservation');
      const o = (await api('GET', `/api/admin/order-requests/${created.body.orderRequest.id}`)).body;
      assert.equal(o.items[0].snapshot_availability, 'IN_STOCK', 'historical snapshot semantics unchanged');
      assert.equal((await pub(A.id)).availability, 'IN_STOCK', 'an inquiry alone reserves nothing');

      await api('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'CONFIRMED' });
      assert.equal((await api('POST', `/api/admin/order-requests/${o.id}/reserve`, { item_id: o.items[0].id, physical_inventory_id: unit })).status, 200);
      assert.equal((await pub(A.id)).availability, 'UNAVAILABLE', 'a reserved unit is no longer available to others');
      assert.equal((await api('POST', `/api/admin/order-requests/${o.id}/release`, { item_id: o.items[0].id })).status, 200);
      assert.equal((await pub(A.id)).availability, 'IN_STOCK', 'released back to stock');

      // D4: damage makes it unavailable until a NEW documented inspection has been recorded
      const p = (b) => api('PATCH', `/api/admin/physical-inventory/${unit}/status`, b);
      assert.equal((await p({ status: 'DAMAGED', condition_notes: 'g3b: chipped' })).status, 200);
      assert.equal((await pub(A.id)).availability, 'UNAVAILABLE');
      assert.equal((await p({ status: 'INSPECTION_REQUIRED' })).status, 200);
      assert.equal((await pub(A.id)).availability, 'UNAVAILABLE');
      assert.equal((await p({ status: 'INSPECTED', condition_notes: 'g3b: repaired' })).status, 200);
      assert.equal((await pub(A.id)).availability, 'UNAVAILABLE');
      assert.equal((await p({ status: 'AVAILABLE' })).status, 200);
      assert.equal((await pub(A.id)).availability, 'IN_STOCK');
    });

    it('the backend still revalidates eligibility at reservation time (a unit that stopped being available is refused)', async () => {
      const A = await mkArtwork('D6 revalidate');
      await publish(A.id);
      const unit = await mkUnit(A.id, 'AVAILABLE');
      const created = await api('POST', '/api/order-requests', { name: 'G3B D6b', email: 'd6b@example.invalid', items: [{ artwork_id: A.id, quantity: 1 }] }, false);
      const o = (await api('GET', `/api/admin/order-requests/${created.body.orderRequest.id}`)).body;
      await api('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'CONFIRMED' });
      await q(`UPDATE physical_inventory SET status='DAMAGED' WHERE id=$1`, [unit]); // stock changed after the customer saw "In Stock"
      await rejected(409, 'POST', `/api/admin/order-requests/${o.id}/reserve`, { item_id: o.items[0].id, physical_inventory_id: unit });
    });

    it('a sized line cannot be reserved against a NULL-size unit (exact size matching)', async () => {
      const A = await mkArtwork('D6 size match', { sizes: [{ size: 'Small', price: '1000' }, { size: 'Large', price: '2000' }] });
      const [small] = await sizeIds(A.id);
      await publish(A.id);
      await mkUnit(A.id, 'AVAILABLE', small.id);
      const nullUnit = await mkUnit(A.id, 'AVAILABLE', null);
      const created = await api('POST', '/api/order-requests', { name: 'G3B D6c', email: 'd6c@example.invalid', items: [{ artwork_id: A.id, artwork_size_id: small.id, quantity: 1 }] }, false);
      const o = (await api('GET', `/api/admin/order-requests/${created.body.orderRequest.id}`)).body;
      await api('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'CONFIRMED' });
      await rejected(400, 'POST', `/api/admin/order-requests/${o.id}/reserve`, { item_id: o.items[0].id, physical_inventory_id: nullUnit });
    });

    it('the public payload exposes only a classification — no counts, unit ids, shipments or stock records — on detail and list', async () => {
      const A = await mkArtwork('D6 privacy', { sizes: [{ size: 'Small', price: '1000' }] });
      const [small] = await sizeIds(A.id);
      await publish(A.id);
      const sh = (await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-PRIV` })).body;
      await api('POST', `/api/admin/shipments/${sh.id}/items`, { artwork_id: A.id, artwork_size_id: small.id, quantity: 1 });
      await mkUnit(A.id, 'AVAILABLE', small.id);
      const detail = await pub(A.id);
      const list = (await api('GET', '/api/artworks?country=US', undefined, false)).body.find(a => a.id === A.id);
      for (const body of [detail, list]) {
        const text = JSON.stringify(body);
        assert.ok(!/physical|shipment|unit|quantity|sku|snapshot/i.test(text.replace(new RegExp(TAG, 'g'), '')), `leaks stock detail: ${text}`);
        assert.deepEqual(Object.keys(body.sizes[0]).sort(), ['availability', 'id', 'size_label']); // RECOVERY: no price at all
        noAmount(body);
        assert.ok(['IN_STOCK', 'MADE_TO_ORDER', 'UNAVAILABLE'].includes(body.availability));
      }
      assert.equal(list.availability, detail.availability, 'listing and detail agree');
      assert.deepEqual(list.sizes.map(s => s.availability), detail.sizes.map(s => s.availability));
    });

    it('reading availability never changes artwork status/publication or any inventory record', async () => {
      const A = await mkArtwork('D6 read only');
      await publish(A.id);
      const before = await snap();
      await pub(A.id); await api('GET', '/api/artworks', undefined, false);
      assert.deepEqual(await snap(), before);
    });
  });

  // ── D2 persisted through the admin API ─────────────────────────────────────
  describe('D2 tiered USD pricing as persisted', () => {
    const setSetting = (key, value) => q(`INSERT INTO pricing_settings (key, value, updated_at) VALUES ($1,$2,now())
                                          ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=now()`, [key, value]);
    const usdOf = async (id) => Number((await q('SELECT price_usd FROM artworks WHERE id=$1', [id]))[0].price_usd);

    it('new artworks are priced by tier; boundaries around $100 and $500 (fx 100, multiplier 1 so USD = INR / 100)', async () => {
      await setSetting('fx_rate', '100'); await setSetting('usd_multiplier', '1');
      const cases = [[4430, 44.99], [9999, 99.99], [10000, 109], [14000, 149], [49900, 499], [49901, 500], [50000, 500], [50001, 550], [125000, 1250]];
      for (const [inr, want] of cases) {
        const a = await mkArtwork(`D2 ${inr}`, { price: String(inr) });
        assert.equal(await usdOf(a.id), want, `INR ${inr}`);
        assert.equal(await usdOf(a.id), calculateUsdPrice(inr, 100, 1));
      }
    });

    it('an explicit INR edit applies the new tiers; an unchanged INR keeps the stored USD (no repricing, W4.9)', async () => {
      await setSetting('fx_rate', '100'); await setSetting('usd_multiplier', '1');
      const a = await mkArtwork('D2 edit', { price: '7000' });           // 70 -> 70.99
      assert.equal(await usdOf(a.id), 70.99);
      await setSetting('fx_rate', '90'); await setSetting('usd_multiplier', '2');   // settings move; nothing may reprice
      assert.equal((await api('PUT', `/api/artworks/${a.id}`, { price: '7000', description: 'Synthetic description edited' })).status, 200);
      assert.equal(await usdOf(a.id), 70.99);
      assert.equal((await api('PUT', `/api/artworks/${a.id}`, { price: '8000' })).status, 200); // 8000/90*2 = 177.78 -> 179
      assert.equal(await usdOf(a.id), 179);
    });

    it('existing catalog is not repriced: legacy rows keep their stored USD; derived size prices keep whole-dollar rounding', async () => {
      await setSetting('fx_rate', '92.4'); await setSetting('usd_multiplier', '2.25');
      const a = await mkArtwork('D2 legacy', { price: '2000', sizes: [{ size: 'Small', price: '2000' }] });
      await q(`UPDATE artworks SET price_usd = 49, fx_rate_used = 92.4, multiplier_used = 2.25 WHERE id=$1`, [a.id]); // a pre-D2 stored price
      // Force LEGACY size rows (NULL persisted USD): these tests describe how pre-existing sizes behave, in either schema state.
      await q(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='artwork_sizes' AND column_name='price_usd') THEN UPDATE artwork_sizes SET price_usd = NULL WHERE artwork_id = '${a.id}'; END IF; END $$`);
      assert.equal((await api('PUT', `/api/artworks/${a.id}`, { price: '2000', title: `${TAG} D2 legacy renamed` })).status, 200);
      assert.equal(await usdOf(a.id), 49, 'stored USD preserved (not recomputed to 48.99)');
      await publish(a.id);
      assert.equal(await usdOf(a.id), 49, 'publishing does not reprice either');
      noAmount(await pub(a.id));
      const body = await stored(a.id);
      assert.equal(Number(body.price_usd), 49);
      assert.equal(body.sizes[0].price_usd, calculateLegacyUsdPrice(2000, 92.4, 2.25), 'size USD is derived at read time with the legacy rule (documented D2 limitation)');
      assert.equal(body.sizes[0].price_usd, 49);
    });

    it('old and new order snapshots keep the stored values', async () => {
      const before = await q('SELECT id, snapshot_price_inr, snapshot_price_usd FROM order_request_items ORDER BY id');
      const a = await mkArtwork('D2 snapshot', { price: '9000' });
      await api('PUT', `/api/artworks/${a.id}`, { price: '12000' });
      assert.deepEqual(await q('SELECT id, snapshot_price_inr, snapshot_price_usd FROM order_request_items ORDER BY id'), before);
    });
  });

  // ── D1: what an order request records about price ──────────────────────────
  describe('D1 order snapshots: what administrators can see', () => {
    it('stores the BASE INR and USD prices (never the marked-up amount); client-supplied quote fields are ignored (full D1-Q coverage in gate3c)', async () => {
      await q(`INSERT INTO pricing_settings (key, value, updated_at) VALUES ('fx_rate','100',now()),('usd_multiplier','1',now())
               ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`);
      const A = await mkArtwork('D1 snapshot', { sizes: [{ size: 'Small', price: '10000' }] });
      const [small] = await sizeIds(A.id);
      await mkUnit(A.id, 'AVAILABLE', small.id);
      await publish(A.id);
      const created = await api('POST', '/api/order-requests', { name: 'G3B D1', email: 'd1@example.invalid', items: [{ artwork_id: A.id, artwork_size_id: small.id, quantity: 1 }], country: 'GB', currency: 'USD', quoted_price: '999' }, false);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      // The base prices are no longer sent back to the visitor: what was saved is read from the staff record.
      const item = (await api('GET', `/api/admin/order-requests/${created.body.orderRequest.id}`)).body.items[0];
      assert.equal(Number(item.snapshot_price_inr), 10000);
      noAmount(await pub(A.id));
      const published = (await stored(A.id)).sizes[0].price_usd;
      assert.ok(Number(published) > 0);
      assert.equal(Number(item.snapshot_price_usd), Number(published), 'the base USD of the exact size as stored, not x1.15');
      // No stored value may be the client's quoted_price (999, '999', '999.00' ...). The check looks at every value of the
      // item exactly: a substring match on the whole JSON also matched "999" inside timestamps and failed at random.
      const values = []; (function walk(v) { if (v && typeof v === 'object') Object.values(v).forEach(walk); else values.push(v); })(item);
      assert.ok(!values.some((v) => v !== null && v !== '' && typeof v !== 'boolean' && Number(v) === 999), `client-supplied quote fields are ignored: ${JSON.stringify(item)}`);
    });
  });

  // ── D5: contact API and contact form path ──────────────────────────────────
  describe('D5 contact API and form', () => {
    const form = (over = {}) => ({ name: 'G3B Tester', email: 'g3b@example.invalid', subject: 'Synthetic subject line', message: 'This is a synthetic test message that is long enough.', honeypot: '', timestamp: Date.now() - 10000, ...over });
    const send = (b) => api('POST', '/api/contact/send-message', b, false);

    it('GET /api/contact answers 404 JSON when no contact row exists, and returns the saved details once an admin saves them', async () => {
      await q('DELETE FROM contact');
      const none = await api('GET', '/api/contact', undefined, false);
      assert.equal(none.status, 404); assert.equal(typeof none.body.error, 'string');
      const saved = await api('PUT', '/api/contact', { emails: ['info@example.invalid'], phone: '+1 555 0100', address: { street: '1 Test St', city: 'Testville', state: 'TS', zip: '00000' }, hours: { weekdays: 'Mon-Fri', weekend: 'Closed' }, social: {}, showHours: true, showAddress: true, showSocial: false });
      assert.equal(saved.status, 200);
      const got = (await api('GET', '/api/contact', undefined, false)).body;
      assert.deepEqual(got.emails, ['info@example.invalid']);
      assert.equal(got.phone, '+1 555 0100');
      assert.equal(got.address.city, 'Testville');
    });

    it('the contact routes live under /api (the page must call /api/contact and /api/contact/send-message)', async () => {
      assert.equal((await fetch(base + '/contact')).status, 404, 'there is no bare /contact route');
      assert.equal((await fetch(base + '/contact/send-message', { method: 'POST' })).status, 404);
      assert.equal((await fetch(base + '/api/contact')).status, 200);
    });

    it('a valid message is accepted end to end in dry-run mode (validated, NOT emailed)', async () => {
      const r = await send(form());
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.match(r.body.message, /sent successfully/i);
      assert.match(serverLog, /CONTACT_FORM_DRY_RUN is on: the validated contact message was NOT emailed/);
      assert.ok(!/Resend API response/.test(serverLog), 'no email provider was contacted');
    });

    it('validation protects the inbox: honeypot, speed, name, email, subject, message length, profanity', async () => {
      const bad = [
        [form({ honeypot: 'bot' }), /Spam/],
        [form({ timestamp: Date.now() }), /too quickly/],
        [form({ name: 'A' }), /Name/],
        [form({ email: 'not-an-email' }), /email/i],
        [form({ subject: 'Hi' }), /Subject/],
        [form({ message: 'too short' }), /Message/],
      ];
      for (const [body, re] of bad) {
        const r = await send(body);
        assert.equal(r.status, 400, JSON.stringify(r.body));
        assert.match(r.body.error, re);
      }
    });

    it('the dry-run switch can never be active in production (static guard) and the page uses the /api URLs (static check)', () => {
      const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
      assert.match(serverSrc, /CONTACT_FORM_DRY_RUN === 'true' && process\.env\.NODE_ENV !== 'production'/);
      for (const file of ['Contact.js', 'AdminContactPage.js']) {
        const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pages', file), 'utf8');
        assert.ok(!/\}\/contact/.test(src), `${file} must not call a bare /contact URL`);
        assert.match(src, /\/api\/contact/);
      }
    });
  });
});
