'use strict';
// ARCH-INV-10 final Gate 3A remediation (2026-11-30) — HTTP regression tests against the REAL backend:
//   FIX-01 closed-shipment wording/behaviour   FIX-02 shipment dates   FIX-05 review-queue / publication rules
//   FIX-06 legacy-USD safeguards               FIX-07 READY_TO_SHIP manifest   FIX-08 country-integrity   Group G security
// Run: node --test --test-concurrency=1 server/tests/gate3g_final_remediation.test.js
//
// SAFETY: loopback database named chitrakala_scratch_* only; the backend is started by this file against that database.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { RELAY_SECRET, networkStatedBy } = require('./helpers/relayNetwork');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');
const { validateShipmentDates, toDateOnly } = require('../shipmentDates');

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
const TAG = `G3G${crypto.randomBytes(3).toString('hex')}`;
const ADMIN_PW = crypto.randomBytes(12).toString('hex');
const JWT = crypto.randomBytes(24).toString('hex');
let pool; let server; let base; let token; let serverLog = '';

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej);
});
const q = async (sql, params = []) => (await pool.query(sql, params)).rows;
async function api(method, url, body, auth = true, headers = {}) {
  const h = { 'Content-Type': 'application/json', ...networkStatedBy(url, body), ...headers };
  if (auth && token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(base + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, body: json };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function mkArtwork(title, extra = {}) {
  await sleep(5);
  const r = await api('POST', '/api/artworks', { title: `${TAG} ${title}`, category: 'dot-mandala', description: 'Synthetic final-remediation fixture', status: 'IN_STOCK', sizes: [], ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
// created hidden by default; most fixtures here must be public/orderable
const mkPublic = async (title, extra = {}) => {
  const a = await mkArtwork(title, extra);
  const r = await api('PUT', `/api/artworks/${a.id}`, { show_on_website: true, override_no_inventory: 'true' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return a;
};
const mkUnit = async (artworkId, status, sizeId = null) => (await q(
  `INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, source, created_at, updated_at) VALUES ($1,$2,$3,'g3g-test',now(),now()) RETURNING id`,
  [artworkId, sizeId, status]))[0].id;
const setSetting = (key, value) => q(`INSERT INTO pricing_settings (key, value, updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=now()`, [key, value]);
const today = async () => (await q('SELECT CURRENT_DATE::text AS d'))[0].d;

async function startServer() {
  const port = await freePort(); base = `http://127.0.0.1:${port}`; serverLog = '';
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: process.env.DATABASE_URL, PORT: String(port), JWT_SECRET: JWT, DEFAULT_ADMIN_PASSWORD: ADMIN_PW, NODE_ENV: 'test', PRICING_EDGE_SECRET: RELAY_SECRET };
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
}
function stopServer() { if (server) { server.removeAllListeners('exit'); server.kill(); server = null; } }

// ── pure helpers ──────────────────────────────────────────────────────────────────────────────────────────────────
describe('FIX-02 date validation (pure)', () => {
  it('accepts real calendar dates and blanks; rejects impossible ones; orders delivered after shipped', () => {
    assert.deepEqual(validateShipmentDates({ shipped_date: '2026-11-20', delivered_date: '' }, {}), { ok: true, fields: { shipped_date: '2026-11-20' } });
    assert.equal(validateShipmentDates({ shipped_date: '2026-02-30' }, {}).code, 'INVALID_DATE');
    assert.equal(validateShipmentDates({ delivered_date: 'yesterday' }, {}).code, 'INVALID_DATE');
    assert.equal(validateShipmentDates({ delivered_date: '2026-11-19' }, { shipped_date: '2026-11-20' }).code, 'DATE_ORDER_INVALID');
    assert.equal(validateShipmentDates({ delivered_date: '2026-11-20' }, { shipped_date: '2026-11-20' }).ok, true, 'same day is allowed');
    assert.equal(validateShipmentDates({ delivered_date: '2026-11-19' }, { shipped_date: new Date('2026-11-20T00:00:00Z') }).code, 'DATE_ORDER_INVALID');
    assert.equal(toDateOnly('2026-11-30T00:00:00.000Z'), '2026-11-30');
    assert.equal(toDateOnly(null), null);
  });
});

describe('Final Gate 3A remediation — HTTP', { skip: SKIP || false }, () => {
  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    assert.match((await q('SELECT current_database() d'))[0].d, /^chitrakala_scratch_/);
    await q('DELETE FROM users');
    await startServer();
  });
  after(async () => { stopServer(); if (pool) await pool.end(); });

  // ── FIX-02 ────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('FIX-02 shipped / delivered dates', () => {
    const patch = (id, b) => api('PATCH', `/api/admin/shipments/${id}`, b);
    const newShipment = async (suffix) => (await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-${suffix}`, source_location: 'India', destination_location: 'USA' })).body;
    const toStatus = async (id, steps) => { for (const s of steps) { const r = await patch(id, s); assert.equal(r.status, 200, JSON.stringify(r.body)); } };

    it('moving into SHIPPED records today when no date is given, and the date is a plain YYYY-MM-DD string', async () => {
      const sh = await newShipment('D1');
      const r = await patch(sh.id, { status: 'SHIPPED', carrier: 'Synthetic Carrier' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.shipped_date, await today());
      assert.match(r.body.shipped_date, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(r.body.delivered_date, null);
      const got = (await api('GET', `/api/admin/shipments/${sh.id}`)).body;
      assert.equal(got.shipped_date, await today(), 'persisted and returned unchanged by the read path');
    });

    it('an administrator-supplied shipped date is kept exactly; DELIVERED records today unless a date is given; later saves never alter them', async () => {
      const sh = await newShipment('D2');
      await toStatus(sh.id, [{ status: 'SHIPPED', carrier: 'C', shipped_date: '2026-10-01' }, { status: 'IN_TRANSIT' }, { status: 'CUSTOMS' }]);
      let cur = (await api('GET', `/api/admin/shipments/${sh.id}`)).body;
      assert.equal(cur.shipped_date, '2026-10-01');
      const del = await patch(sh.id, { status: 'DELIVERED', delivered_date: '2026-10-20' });
      assert.equal(del.body.delivered_date, '2026-10-20');
      const closed = await patch(sh.id, { status: 'CLOSED' });
      assert.equal(closed.body.shipped_date, '2026-10-01'); assert.equal(closed.body.delivered_date, '2026-10-20');

      const sh2 = await newShipment('D2b');
      await toStatus(sh2.id, [{ status: 'SHIPPED', carrier: 'C', shipped_date: '2026-10-01' }, { status: 'IN_TRANSIT' }, { status: 'CUSTOMS' }, { status: 'DELIVERED' }]);
      cur = (await api('GET', `/api/admin/shipments/${sh2.id}`)).body;
      assert.equal(cur.delivered_date, await today());
    });

    it('invalid dates and a delivery before the shipment are rejected with no change', async () => {
      const sh = await newShipment('D3');
      await toStatus(sh.id, [{ status: 'SHIPPED', carrier: 'C', shipped_date: '2026-10-05' }, { status: 'IN_TRANSIT' }, { status: 'CUSTOMS' }]);
      const bad = await patch(sh.id, { status: 'DELIVERED', delivered_date: '2026-10-01' });
      assert.equal(bad.status, 400); assert.equal(bad.body.code, 'DATE_ORDER_INVALID');
      const bad2 = await patch(sh.id, { delivered_date: '2026-13-45' });
      assert.equal(bad2.status, 400); assert.equal(bad2.body.code, 'INVALID_DATE');
      const after = (await api('GET', `/api/admin/shipments/${sh.id}`)).body;
      assert.equal(after.status, 'CUSTOMS'); assert.equal(after.delivered_date, null);
    });

    it('legacy shipments with no dates are never back-filled by a later transition or a read; blank text means "not supplied"', async () => {
      const sh = await newShipment('D4');
      await q(`UPDATE shipments SET status = 'DELIVERED', shipped_date = NULL, delivered_date = NULL WHERE id = $1`, [sh.id]);
      const closed = await patch(sh.id, { status: 'CLOSED', delivered_date: '' });
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      assert.equal(closed.body.shipped_date, null); assert.equal(closed.body.delivered_date, null, 'DELIVERED -> CLOSED is not a delivery event');
      const list = (await api('GET', '/api/admin/shipments')).body.find(s => s.id === sh.id);
      assert.equal(list.shipped_date, null);
    });

    it('an unsupplied date on a same-status re-save is not an event: nothing is recorded', async () => {
      const sh = await newShipment('D5');
      const r = await patch(sh.id, { notes: 'draft note' });
      assert.equal(r.status, 200); assert.equal(r.body.shipped_date, null);
    });
  });

  // ── FIX-01 / FIX-07 ──────────────────────────────────────────────────────────────────────────────────────────
  describe('FIX-01 closed shipments and FIX-07 READY_TO_SHIP manifests', () => {
    const patch = (id, b) => api('PATCH', `/api/admin/shipments/${id}`, b);
    it('a CLOSED shipment refuses shipment/manifest changes, says physical inventory is managed separately, and its units can still be managed', async () => {
      const art = await mkArtwork('closed-flow');
      const sh = (await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-CL`, source_location: 'India', destination_location: 'USA' })).body;
      const add = await api('POST', `/api/admin/shipments/${sh.id}/items`, { artwork_id: art.id, quantity: 2 });
      assert.equal(add.status, 201, JSON.stringify(add.body));
      for (const s of [{ status: 'SHIPPED', carrier: 'C' }, { status: 'IN_TRANSIT' }, { status: 'CUSTOMS' }, { status: 'DELIVERED' }, { status: 'CLOSED' }]) {
        assert.equal((await patch(sh.id, s)).status, 200);
      }
      // shipment record and manifest are locked
      const edit = await patch(sh.id, { notes: 'late edit' });
      assert.equal(edit.status, 400); assert.equal(edit.body.code, 'SHIPMENT_READ_ONLY');
      assert.match(edit.body.error, /Physical inventory records are managed separately/);
      assert.equal((await patch(sh.id, { status: 'DELIVERED' })).status, 400);
      assert.equal((await api('POST', `/api/admin/shipments/${sh.id}/items`, { artwork_id: art.id, quantity: 1 })).status, 400);
      const manifest = (await api('GET', `/api/admin/shipments/${sh.id}`)).body.items;
      assert.equal((await api('DELETE', `/api/admin/shipments/${sh.id}/items/${manifest[0].id}`)).status, 400);
      // ... but the physical units can still be inspected, damaged, recovered and made available
      const units = await q('SELECT id, status FROM physical_inventory WHERE shipment_id = $1 ORDER BY id', [sh.id]);
      assert.deepEqual(units.map(u => u.status), ['RECEIVED', 'RECEIVED']);
      const pi = (id, b) => api('PATCH', `/api/admin/physical-inventory/${id}/status`, b);
      assert.equal((await pi(units[0].id, { status: 'INSPECTED', condition_notes: 'post-closure inspection' })).status, 200);
      assert.equal((await pi(units[0].id, { status: 'AVAILABLE' })).status, 200);
      assert.equal((await pi(units[1].id, { status: 'DAMAGED', condition_notes: 'damaged after closure' })).status, 200);
      assert.equal((await pi(units[1].id, { status: 'INSPECTION_REQUIRED' })).status, 200);
      assert.equal((await pi(units[1].id, { status: 'INSPECTED', condition_notes: 'repaired and re-inspected' })).status, 200);
      assert.equal((await pi(units[1].id, { status: 'AVAILABLE' })).status, 200);
      const mv = await q(`SELECT movement_type FROM inventory_movements WHERE physical_inventory_id = ANY($1) ORDER BY id`, [units.map(u => u.id)]);
      for (const t of ['INSPECTED', 'DAMAGED']) assert.ok(mv.some(m => m.movement_type === t), `a ${t} movement is recorded after closure`);
    });

    it('READY_TO_SHIP: items may still be ADDED (pending units are created), never removed, and the shipment cannot return to DRAFT', async () => {
      const a1 = await mkArtwork('rts-1'); const a2 = await mkArtwork('rts-2');
      const sh = (await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-RTS`, source_location: 'India', destination_location: 'USA' })).body;
      assert.equal((await api('POST', `/api/admin/shipments/${sh.id}/items`, { artwork_id: a1.id, quantity: 1 })).status, 201);
      assert.equal((await patch(sh.id, { status: 'READY_TO_SHIP' })).status, 200);
      const add = await api('POST', `/api/admin/shipments/${sh.id}/items`, { artwork_id: a2.id, quantity: 2 });
      assert.equal(add.status, 201, JSON.stringify(add.body));
      const units = await q('SELECT status FROM physical_inventory WHERE shipment_id = $1', [sh.id]);
      assert.equal(units.length, 3); assert.ok(units.every(u => u.status === 'PENDING_SHIPMENT'), 'manifest and units stay consistent');
      const items = (await api('GET', `/api/admin/shipments/${sh.id}`)).body.items;
      assert.equal(items.reduce((n, i) => n + i.quantity, 0), 3, 'manifest quantity equals the number of physical units');
      const del = await api('DELETE', `/api/admin/shipments/${sh.id}/items/${items[0].id}`);
      assert.equal(del.status, 400); assert.match(del.body.error, /DRAFT/);
      const back = await patch(sh.id, { status: 'DRAFT' });
      assert.equal(back.status, 400); assert.match(back.body.error, /Cannot transition/);
      assert.equal((await q('SELECT count(*)::int n FROM physical_inventory WHERE shipment_id = $1', [sh.id]))[0].n, 3, 'nothing was removed');
    });
  });

  // ── FIX-06 ────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('FIX-06 legacy USD pricing safeguards', () => {
    const sizeUsd = async (artworkId) => q('SELECT id, size_label, price::float8 AS price, price_usd::float8 AS usd FROM artwork_sizes WHERE artwork_id = $1 ORDER BY price', [artworkId]);
    // RECOVERY BUILD: public responses carry no amount, so stored prices are read from the signed-in staff list. The finite
    // check stops two missing prices from comparing as equal.
    const pubSizes = async (id) => {
      const open = (await api('GET', `/api/artworks/${id}?country=US`, undefined, false)).body;
      assert.ok(open.sizes.every(s => !('price_usd' in s)), 'no public price');
      const rows = (await api('GET', '/api/admin/artworks')).body.find(a => a.id === id).sizes.map(s => [s.size_label, Number(s.price_usd)]);
      assert.ok(rows.length && rows.every(([, usd]) => Number.isFinite(usd)), JSON.stringify(rows));
      assert.equal(open.sizes.length, rows.length, 'the public artwork lists every stored size');
      return rows;
    };
    let legacy; let stored; let plain; const sizeIds = {};

    before(async () => {
      await setSetting('fx_rate', '92.4'); await setSetting('usd_multiplier', '2.25');
      // legacy: priced long ago at multiplier 1.75 (artwork snapshot), sizes with NO persisted USD
      legacy = await mkPublic('fix06-legacy', { price: '2000', sizes: [{ size: 'Small', price: '1000' }, { size: 'Large', price: '3000' }] });
      await q('UPDATE artworks SET fx_rate_used = 92.4, multiplier_used = 1.75, price_usd = 27 WHERE id = $1', [legacy.id]);
      await q('UPDATE artwork_sizes SET price_usd = NULL WHERE artwork_id = $1', [legacy.id]);
      stored = await mkPublic('fix06-stored', { price: '2000', sizes: [{ size: 'Small', price: '1000' }, { size: 'Large', price: '3000' }] });
      await q('UPDATE artworks SET fx_rate_used = 92.4, multiplier_used = 1.75, price_usd = 27 WHERE id = $1', [stored.id]);
      plain = await mkPublic('fix06-plain', { price: '2000' });
      await q('UPDATE artworks SET fx_rate_used = 92.4, multiplier_used = 1.75, price_usd = 27 WHERE id = $1', [plain.id]);
      for (const a of [legacy, stored]) for (const s of await sizeUsd(a.id)) sizeIds[`${a.id}/${s.size_label}`] = s.id;
    });

    it('a no-change save, a label-only edit and an unrelated-field edit never reprice any size', async () => {
      const before = await pubSizes(legacy.id);
      const sizes = (await sizeUsd(legacy.id)).map(s => ({ id: s.id, size: s.size_label, price: String(s.price) }));
      assert.equal((await api('PUT', `/api/artworks/${legacy.id}`, { price: '2000', sizes })).status, 200);
      assert.deepEqual(await pubSizes(legacy.id), before, 'no-change save');
      const renamed = sizes.map(s => (s.size_label === 'Small' || s.size === 'Small') ? { ...s, size: 'Small (renamed)' } : s);
      assert.equal((await api('PUT', `/api/artworks/${legacy.id}`, { price: '2000', sizes: renamed })).status, 200);
      assert.deepEqual((await pubSizes(legacy.id)).map(([, usd]) => usd), before.map(([, usd]) => usd), 'label-only edit');
      assert.equal((await api('PUT', `/api/artworks/${legacy.id}`, { description: 'changed description' })).status, 200);
      assert.deepEqual((await pubSizes(legacy.id)).map(([, usd]) => usd), before.map(([, usd]) => usd), 'unrelated field');
    });

    it('editing ONE size INR price reprices only that size (tiered); the others keep their published USD', async () => {
      const before = await pubSizes(stored.id);
      const sizes = (await sizeUsd(stored.id)).map(s => ({ id: s.id, size: s.size_label, price: s.size_label === 'Large' ? '3600' : String(s.price) }));
      assert.equal((await api('PUT', `/api/artworks/${stored.id}`, { price: '2000', sizes })).status, 200);
      const after = await pubSizes(stored.id);
      assert.equal(after.find(([l]) => l === 'Small')[1], before.find(([l]) => l === 'Small')[1], 'unrelated size unchanged');
      assert.notEqual(after.find(([l]) => l === 'Large')[1], before.find(([l]) => l === 'Large')[1]);
      const { calculateUsdPrice } = require('../priceUtils');
      assert.equal(after.find(([l]) => l === 'Large')[1], calculateUsdPrice(3600, 92.4, 2.25), 'new price uses the approved tiers');
    });

    it('PREVIEW writes nothing and reports what would change and what is skipped', async () => {
      const snap = async () => (await q(`SELECT md5(string_agg(id || coalesce(price_usd::text,'') || coalesce(fx_rate_used::text,'') || coalesce(multiplier_used::text,''), ',' ORDER BY id)) h FROM artworks`))[0].h;
      const sizesSnap = async () => (await q(`SELECT md5(string_agg(id::text || coalesce(price_usd::text,''), ',' ORDER BY id)) h FROM artwork_sizes`))[0].h;
      const [a, b] = [await snap(), await sizesSnap()];
      const r = await api('POST', '/api/artworks/recalculate-prices', { preview: true });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.preview, true);
      assert.ok(r.body.skipped.some(s => s.id === legacy.id && s.legacy_sizes === 2), 'the legacy-size artwork is listed as skipped');
      assert.ok(!r.body.changes.some(c => c.id === legacy.id), 'and is not in the list of changes');
      assert.ok(r.body.changes.some(c => c.id === plain.id), 'an unsized artwork is considered');
      assert.ok(r.body.material_count >= 1);
      assert.equal(await snap(), a); assert.equal(await sizesSnap(), b);
    });

    it('a material change needs explicit acknowledgement; once acknowledged, legacy-size artworks are STILL not repriced', async () => {
      const legacyBefore = await q('SELECT price_usd::float8 AS usd, fx_rate_used::float8 AS fx, multiplier_used::float8 AS m FROM artworks WHERE id = $1', [legacy.id]);
      const sizesBefore = await pubSizes(legacy.id);
      const refused = await api('POST', '/api/artworks/recalculate-prices', {});
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.code, 'MATERIAL_REPRICE_CONFIRMATION_REQUIRED');
      assert.equal(Number((await q('SELECT multiplier_used::float8 AS m FROM artworks WHERE id = $1', [plain.id]))[0].m), 1.75, 'a refused run changed nothing');

      const ok = await api('POST', '/api/artworks/recalculate-prices', { acknowledge_material_change: true });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.ok(ok.body.skipped.some(s => s.id === legacy.id));
      assert.equal(Number((await q('SELECT multiplier_used::float8 AS m FROM artworks WHERE id = $1', [plain.id]))[0].m), 2.25, 'an artwork without legacy sizes IS recalculated');
      assert.deepEqual(await q('SELECT price_usd::float8 AS usd, fx_rate_used::float8 AS fx, multiplier_used::float8 AS m FROM artworks WHERE id = $1', [legacy.id]), legacyBefore, 'legacy-size artwork untouched');
      assert.deepEqual(await pubSizes(legacy.id), sizesBefore, 'legacy size prices unchanged');
    });

    it('historical customer quotes are stored values and are not recomputed by repricing', async () => {
      const art = await mkPublic('fix06-quote', { price: '2000' });
      await q('UPDATE artworks SET fx_rate_used = 92.4, multiplier_used = 2.25, price_usd = 49.99 WHERE id = $1', [art.id]);
      await mkUnit(art.id, 'AVAILABLE');
      const order = await api('POST', '/api/order-requests', { name: 'G3G Customer', email: 'g3g@example.invalid', country_code: 'US', items: [{ artwork_id: art.id, quantity: 1 }] }, false);
      assert.equal(order.status, 201, JSON.stringify(order.body));
      // RECOVERY records no quote, so one saved before recovery is written here directly.
      await q(`UPDATE order_request_items SET quoted_currency='USD', quoted_unit_price=49.99, quoted_line_total=49.99, quote_basis='USD_BASE', quote_country_code='US' WHERE order_request_id=$1`, [order.body.orderRequest.id]);
      const before = await q('SELECT quoted_unit_price::float8 AS p, quoted_line_total::float8 AS t FROM order_request_items WHERE order_request_id = $1', [order.body.orderRequest.id]);
      await q('UPDATE artworks SET price_usd = 99.99 WHERE id = $1', [art.id]);
      await api('POST', '/api/artworks/recalculate-prices', { acknowledge_material_change: true });
      assert.deepEqual(await q('SELECT quoted_unit_price::float8 AS p, quoted_line_total::float8 AS t FROM order_request_items WHERE order_request_id = $1', [order.body.orderRequest.id]), before);
      assert.equal(before[0].p, 49.99);
    });
  });

  // ── FIX-05 ────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('FIX-05 review queue and publication rules', () => {
    const put = (id, b) => api('PUT', `/api/artworks/${id}`, b);
    const hidden = (title, extra = {}) => mkArtwork(title, { show_on_website: false, ...extra });

    it('NEEDS_REVIEW and hidden artworks are in the admin list, never in the public list or by id', async () => {
      const review = await hidden('review-piece', { status: 'NEEDS_REVIEW' });
      const hid = await hidden('hidden-piece');
      const admin = (await api('GET', '/api/admin/artworks')).body;
      assert.equal(admin.find(a => a.id === review.id).status, 'NEEDS_REVIEW');
      assert.ok(admin.some(a => a.id === hid.id));
      const pub = (await api('GET', '/api/artworks', undefined, false)).body;
      assert.ok(!pub.some(a => a.id === review.id || a.id === hid.id), 'public list excludes unpublished and review-pending');
      for (const id of [review.id, hid.id]) {
        const r = await api('GET', `/api/artworks/${id}`, undefined, false);
        assert.equal(r.status, 404); assert.ok(!JSON.stringify(r.body).includes(id) && !JSON.stringify(r.body).includes('synthetic'), 'no data about the artwork is disclosed');
      }
    });

    it('publication warnings reflect the real inventory state; INSPECTED/AVAILABLE publish without a warning', async () => {
      const cases = [['IN_TRANSIT', /currently in transit/], ['RECEIVED', /not yet been inspected/], ['PENDING_SHIPMENT', /pending shipment/]];
      for (const [status, re] of cases) {
        const a = await hidden(`warn-${status}`);
        await mkUnit(a.id, status);
        const r = await put(a.id, { show_on_website: true });
        assert.equal(r.status, 409, `${status}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.requires_override, true); assert.match(r.body.message || r.body.error, re);
        assert.equal((await q('SELECT show_on_website FROM artworks WHERE id = $1', [a.id]))[0].show_on_website, false, 'declining the warning leaves it hidden');
      }
      for (const status of ['INSPECTED', 'AVAILABLE']) {
        const a = await hidden(`nowarn-${status}`);
        await mkUnit(a.id, status);
        assert.equal((await put(a.id, { show_on_website: true })).status, 200, status);
      }
    });

    it('a NEEDS_REVIEW artwork with no inventory needs the override, then gets a valid SKU; an existing SKU is preserved', async () => {
      const a = await hidden('review-override', { status: 'NEEDS_REVIEW', category: 'textile-design' });
      assert.equal((await q('SELECT sku FROM artworks WHERE id = $1', [a.id]))[0].sku, null);
      const warn = await put(a.id, { status: 'IN_STOCK', show_on_website: true });
      assert.equal(warn.status, 409); assert.equal(warn.body.requires_override, true);
      const ok = await put(a.id, { status: 'IN_STOCK', show_on_website: true, override_no_inventory: 'true' });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      const sku = (await q('SELECT sku FROM artworks WHERE id = $1', [a.id]))[0].sku;
      assert.match(sku, /^CKS-\d{4}-TD-\d{5}$/);
      assert.equal((await put(a.id, { description: 'edited later' })).status, 200);
      assert.equal((await q('SELECT sku FROM artworks WHERE id = $1', [a.id]))[0].sku, sku, 'SKU is stable');
    });

    it('made-to-order publication needs no physical stock, gets a SKU, and a public artwork saved without a SKU is given one', async () => {
      const m = await hidden('mto', { status: 'MADE_TO_ORDER', category: 'lippan-art' });
      const r = await put(m.id, { show_on_website: true });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.match((await q('SELECT sku FROM artworks WHERE id = $1', [m.id]))[0].sku, /^CKS-\d{4}-LA-\d{5}$/);

      const p = await mkArtwork('public-no-sku', { show_on_website: true, override_no_inventory: 'true', category: 'dot-mandala' });
      await q('UPDATE artworks SET sku = NULL WHERE id = $1', [p.id]);
      assert.equal((await put(p.id, { description: 'no other change' })).status, 200);
      assert.match((await q('SELECT sku FROM artworks WHERE id = $1', [p.id]))[0].sku, /^CKS-\d{4}-DM-\d{5}$/);
    });
  });

  // ── FIX-08 + Group G ─────────────────────────────────────────────────────────────────────────────────────────
  describe('FIX-08 pricing-country integrity and Group G security', () => {
    it('the pricing country comes only from the declared country_code: spoofable location headers are ignored', async () => {
      const art = await mkPublic('geo', { price: '2000' });
      await q('UPDATE artworks SET fx_rate_used = 92.4, multiplier_used = 2.25, price_usd = 40 WHERE id = $1', [art.id]);
      await mkUnit(art.id, 'AVAILABLE');
      const spoof = { 'X-Forwarded-For': '103.21.244.5', 'CF-IPCountry': 'IN', 'X-Country-Code': 'IN', 'X-Vercel-IP-Country': 'IN', 'X-Appengine-Country': 'IN' };
      const claim = await api('POST', '/api/order-requests', { name: 'G3G Customer', email: 'g3g@example.invalid', country_code: 'GB', items: [{ artwork_id: art.id, quantity: 1, displayed_unit_price: 46, displayed_currency: 'USD' }] }, false, spoof);
      assert.equal(claim.status, 409, JSON.stringify(claim.body));
      const r = await api('POST', '/api/order-requests', { name: 'G3G Customer', email: 'g3g@example.invalid', country_code: 'GB', items: [{ artwork_id: art.id, quantity: 1 }] }, false, spoof);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const row = (await q('SELECT quote_country_code, quote_currency, quote_total::float8 AS total FROM order_requests WHERE id = $1', [r.body.orderRequest.id]))[0];
      assert.deepEqual([row.quote_country_code, row.quote_currency, row.total], ['GB', null, null], 'RECOVERY: the country is kept, nothing is quoted');
    });

    it('a quote that disagrees with the server price is rejected (QUOTE_MISMATCH) and creates nothing', async () => {
      const art = await mkPublic('mismatch', { price: '2000' });
      await q('UPDATE artworks SET fx_rate_used = 92.4, multiplier_used = 2.25, price_usd = 40 WHERE id = $1', [art.id]);
      await mkUnit(art.id, 'AVAILABLE');
      const before = (await q('SELECT count(*)::int n FROM order_requests'))[0].n;
      const r = await api('POST', '/api/order-requests', { name: 'G3G Customer', email: 'g3g@example.invalid', country_code: 'US', items: [{ artwork_id: art.id, quantity: 1, displayed_unit_price: 1, displayed_currency: 'USD' }] }, false);
      assert.equal(r.status, 409, JSON.stringify(r.body)); assert.equal(r.body.code, 'QUOTE_MISMATCH');
      assert.equal((await q('SELECT count(*)::int n FROM order_requests'))[0].n, before);
    });

    it('admin routes need a valid token: none = 401, garbage = 403, and the public list never exposes private fields', async () => {
      for (const url of ['/api/admin/artworks', '/api/admin/physical-inventory', '/api/admin/order-requests', '/api/admin/inventory-movements', '/api/admin/shipments', '/api/admin/inventory-alerts']) {
        assert.equal((await api('GET', url, undefined, false)).status, 401, url);
        const bad = await api('GET', url, undefined, false, { Authorization: 'Bearer garbage' });
        assert.equal(bad.status, 403, url); assert.match(JSON.stringify(bad.body), /Invalid or expired token/);
      }
      const pub = (await api('GET', '/api/artworks', undefined, false)).body;
      for (const a of pub) for (const k of ['sku', 'notes', 'quantity', 'show_on_website', 'image_data', 'fx_rate_used', 'multiplier_used']) assert.ok(!(k in a), `public artwork must not expose ${k}`);
    });

    it('no admin write works without a token, and an invalid status transition is rejected', async () => {
      assert.equal((await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-NOAUTH` }, false)).status, 401);
      assert.equal((await api('POST', '/api/artworks/recalculate-prices', { preview: true }, false)).status, 401);
      const sh = (await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-BADTR`, source_location: 'a', destination_location: 'b' })).body;
      const r = await api('PATCH', `/api/admin/shipments/${sh.id}`, { status: 'DELIVERED' });
      assert.equal(r.status, 400); assert.match(r.body.error, /Cannot transition shipment from DRAFT to DELIVERED/);
    });
  });
});
