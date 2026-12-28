'use strict';
// ARCH-INV-10 launch decisions (2026-11-28): D2-M, D1-Q, D3b, D6-R — HTTP regression tests against the REAL backend,
// plus the additive migration (apply, idempotency, rollback, existing-row treatment) and pre-migration compatibility.
// Run: node --test --test-concurrency=1 server/tests/gate3c_launch_decisions.test.js
//
// SAFETY: loopback database named chitrakala_scratch_* only (same gate as the other HTTP suites). This file applies and
// rolls back the migration on that scratch database; it never touches any other database.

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
const { internationalUsd, computeUnitQuote } = require('../quotePricing');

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
const MIGRATION = fs.existsSync(path.join(__dirname, '..', 'dbMigration', 'migrate_arch_inv10_customer_pricing.sql'))
  ? fs.readFileSync(path.join(__dirname, '..', 'dbMigration', 'migrate_arch_inv10_customer_pricing.sql'), 'utf8') : '';
const ROLLBACK = fs.readFileSync(path.join(__dirname, '..', 'dbMigration', 'rollback_arch_inv10_customer_pricing.sql'), 'utf8');

const TAG = `G3C${crypto.randomBytes(3).toString('hex')}`;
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
async function snap(tables = TABLES) {
  const out = {};
  for (const t of tables) {
    const r = await q(`SELECT count(*)::int n, coalesce(md5(string_agg(x::text,'|' ORDER BY x::text)),'') h FROM "${t}" x`);
    out[t] = `${r[0].n}:${r[0].h}`;
  }
  return out;
}
async function rejected(expectStatus, method, url, body, expectCode, auth = true) {
  const before = await snap();
  const r = await api(method, url, body, auth);
  assert.equal(r.status, expectStatus, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  if (expectCode) assert.equal(r.body.code, expectCode, JSON.stringify(r.body));
  assert.deepEqual(await snap(), before, `rejected ${method} ${url} left partial changes`);
  return r;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function mkArtwork(title, extra = {}) {
  await sleep(5);
  const r = await api('POST', '/api/artworks', {
    title: `${TAG} ${title}`, category: 'g3c-test', description: 'Synthetic launch-decision fixture artwork',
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
   VALUES ($1,$2,$3,'g3c-test',now(),now()) RETURNING id`, [artworkId, sizeId, status]))[0].id;
const sizeRows = async (artworkId) => q(`SELECT id, size_label, price${(await hasCol('artwork_sizes', 'price_usd')) ? ', price_usd' : ''} FROM artwork_sizes WHERE artwork_id=$1 ORDER BY price`, [artworkId]);
// Public amounts are sent only to a stated priced country (owner decision 2026-12-27), so these read as a US visitor.
const pub = async (id) => (await api('GET', `/api/artworks/${id}?country=US`, undefined, false)).body;
const adminArt = async (id) => (await api('GET', '/api/admin/artworks')).body.find(a => a.id === id);
const setSetting = (key, value) => q(`INSERT INTO pricing_settings (key, value, updated_at) VALUES ($1,$2,now())
                                      ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=now()`, [key, value]);
const movs = (id) => q('SELECT * FROM inventory_movements WHERE physical_inventory_id=$1 ORDER BY id', [id]);
async function hasCol(t, c) { return (await q(`SELECT 1 FROM information_schema.columns WHERE table_name=$1 AND column_name=$2`, [t, c])).length === 1; }
// The visitor's response no longer carries base prices or the pricing basis, so what was SAVED is read from the staff record.
const placeOrder = async (items, extra = {}) => {
  const r = await api('POST', '/api/order-requests', { name: 'G3C Customer', email: 'g3c@example.invalid', items, ...extra }, false);
  if (r.status === 201) r.body.orderRequest = (await api('GET', `/api/admin/order-requests/${r.body.orderRequest.id}`)).body;
  return r;
};
// What the website showed for a line, sent with the request: a line that does not say so is saved without a quote.
const saw = (amount) => ({ displayed_unit_price: amount, displayed_currency: 'USD' });

async function startServer() {
  stopServer(); // never leave an earlier backend running if a previous test failed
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

describe('Launch decisions — migration and compatibility', { skip: SKIP || false }, () => {
  const H = {}; // historical (pre-migration) rows

  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    assert.match((await q('SELECT current_database() d'))[0].d, /^chitrakala_scratch_/);
    await q('DELETE FROM users');
  });
  after(async () => { stopServer(); if (pool) await pool.end(); });

  it('the migration file exists, is additive and wrapped in a transaction', () => {
    assert.ok(MIGRATION.length > 0, 'migrate_arch_inv10_customer_pricing.sql must exist');
    assert.match(MIGRATION, /^BEGIN;/m); assert.match(MIGRATION, /^COMMIT;/m);
    assert.ok(!/\bDROP\b|\bDELETE\b|\bUPDATE\b|\bTRUNCATE\b/i.test(MIGRATION.replace(/--.*$/gm, '')), 'no destructive or rewriting statement');
  });

  it('PRE-MIGRATION: with the columns absent the application keeps working exactly as before (no quote, legacy sizes)', async () => {
    await q(ROLLBACK);
    for (const [t, c] of [['artwork_sizes', 'price_usd'], ['order_request_items', 'quoted_unit_price'], ['order_request_items', 'inquiry_type'], ['order_requests', 'quote_total']]) {
      assert.equal(await hasCol(t, c), false, `${t}.${c} should be absent`);
    }
    await startServer();
    await setSetting('fx_rate', '92.4'); await setSetting('usd_multiplier', '2.25');
    const A = await mkArtwork('Pre migration', { price: '2000', sizes: [{ size: 'Small', price: '2000' }, { size: 'Large', price: '8000' }] });
    const [small] = await sizeRows(A.id);
    await mkUnit(A.id, 'AVAILABLE', small.id);
    await publish(A.id);
    const body = await pub(A.id);
    assert.deepEqual(body.sizes.map(s => s.price_usd), [calculateLegacyUsdPrice(2000, 92.4, 2.25), calculateLegacyUsdPrice(8000, 92.4, 2.25)], 'legacy derivation without the column');
    const order = await placeOrder([{ artwork_id: A.id, artwork_size_id: small.id, quantity: 1 }], { country_code: 'GB' });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    const item = order.body.orderRequest.items[0];
    assert.equal(item.quoted_unit_price, undefined, 'no quote columns without the migration');
    assert.equal(Number(item.snapshot_price_inr), 2000);
    H.artwork = A.id; H.small = small.id; H.orderId = order.body.orderRequest.id;
    H.itemBefore = (await q('SELECT * FROM order_request_items WHERE order_request_id=$1', [H.orderId]))[0];
    H.sizesBefore = await q('SELECT id, artwork_id, size_label, price FROM artwork_sizes WHERE artwork_id=$1 ORDER BY id', [A.id]);
    stopServer();
  });

  it('apply: existing rows get NULL in every new column and no historical value changes; re-running is a no-op', async () => {
    const before = await snap(['order_requests', 'order_request_items']);
    await q(MIGRATION);
    await q(MIGRATION); // idempotent
    assert.equal((await q(`SELECT count(*)::int n FROM pg_constraint WHERE conname IN ('ck_ori_quote_basis','ck_ori_quoted_currency','ck_ori_inquiry_type','ck_or_quote_currency')`))[0].n, 4);
    const item = (await q('SELECT * FROM order_request_items WHERE order_request_id=$1', [H.orderId]))[0];
    for (const c of ['quoted_currency', 'quoted_unit_price', 'quoted_line_total', 'quote_country_code', 'quote_basis', 'inquiry_type']) assert.equal(item[c], null, c);
    const hist = { ...item }; for (const c of ['quoted_currency', 'quoted_unit_price', 'quoted_line_total', 'quote_country_code', 'quote_basis', 'inquiry_type']) delete hist[c];
    assert.deepEqual(hist, H.itemBefore, 'every pre-existing column of the historical line is unchanged');
    const order = (await q('SELECT quote_country_code, quote_currency, quote_total FROM order_requests WHERE id=$1', [H.orderId]))[0];
    assert.deepEqual(order, { quote_country_code: null, quote_currency: null, quote_total: null });
    assert.deepEqual(await q('SELECT id, artwork_id, size_label, price FROM artwork_sizes WHERE artwork_id=$1 ORDER BY id', [H.artwork]), H.sizesBefore);
    assert.ok((await q('SELECT price_usd FROM artwork_sizes WHERE artwork_id=$1', [H.artwork])).every(r => r.price_usd === null), 'legacy sizes stay NULL (no backfill)');
    assert.notEqual(await snap(['order_requests', 'order_request_items']), before); // new columns change the row text, not the data (sanity)
  });

  it('constraints accept NULL (historical rows) and reject invalid values', async () => {
    await assert.rejects(q(`UPDATE order_request_items SET quote_basis='NOPE' WHERE order_request_id=$1`, [H.orderId]));
    await assert.rejects(q(`UPDATE order_request_items SET inquiry_type='MAYBE' WHERE order_request_id=$1`, [H.orderId]));
    await assert.rejects(q(`UPDATE order_request_items SET quoted_currency='EUR' WHERE order_request_id=$1`, [H.orderId]));
    await assert.rejects(q(`UPDATE order_requests SET quote_currency='EUR' WHERE id=$1`, [H.orderId]));
    await q(`UPDATE order_request_items SET quote_basis=NULL WHERE order_request_id=$1`, [H.orderId]); // NULL is allowed
  });

  it('a historical (pre-migration) order is still served unchanged by the API after the migration', async () => {
    await startServer();
    const r = await api('GET', `/api/admin/order-requests/${H.orderId}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].quoted_unit_price, null);
    assert.equal(Number(r.body.items[0].snapshot_price_inr), 2000);
    const list = (await api('GET', '/api/admin/order-requests')).body.find(o => o.id === H.orderId);
    assert.equal(list.has_availability_request, false, 'NULL inquiry_type is treated as an ordinary request');
    const pubBody = await pub(H.artwork);
    assert.deepEqual(pubBody.sizes.map(s => s.price_usd), [calculateLegacyUsdPrice(2000, 92.4, 2.25), calculateLegacyUsdPrice(8000, 92.4, 2.25)],
      'legacy sizes keep their published USD after the migration');
    stopServer();
  });

  it('rollback removes only the new columns, keeps all original data, and the code falls back to legacy behaviour', async () => {
    await q(ROLLBACK);
    for (const [t, c] of [['artwork_sizes', 'price_usd'], ['order_request_items', 'quoted_unit_price'], ['order_requests', 'quote_total']]) assert.equal(await hasCol(t, c), false);
    assert.deepEqual(await q('SELECT id, artwork_id, size_label, price FROM artwork_sizes WHERE artwork_id=$1 ORDER BY id', [H.artwork]), H.sizesBefore);
    assert.deepEqual((await q('SELECT * FROM order_request_items WHERE order_request_id=$1', [H.orderId]))[0], H.itemBefore);
    await startServer();
    assert.equal((await api('GET', `/api/admin/order-requests/${H.orderId}`)).status, 200);
    stopServer();
    await q(MIGRATION); // leave the scratch database migrated for the rest of the run
    assert.equal(await hasCol('artwork_sizes', 'price_usd'), true);
  });
});

describe('Launch decisions — D2-M, D1-Q, D6-R, D3b (migration applied)', { skip: SKIP || false }, () => {
  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    await q('DELETE FROM users');
    await q(MIGRATION);
    await startServer();
  });
  after(async () => {
    try { await q('DROP TRIGGER IF EXISTS g3c_fail ON inventory_movements'); await q('DROP FUNCTION IF EXISTS g3c_fail_movement()'); } catch { /* best effort */ }
    stopServer(); if (pool) await pool.end();
  });

  // ── D2-M ───────────────────────────────────────────────────────────────────
  describe('D2-M artwork-size pricing', () => {
    it('new sizes persist the tiered USD price; admin, public page, selector data and order snapshot agree', async () => {
      await setSetting('fx_rate', '92.4'); await setSetting('usd_multiplier', '2.25');
      const A = await mkArtwork('D2M new', { price: '2000', sizes: [{ size: 'Small', price: '2000' }, { size: 'XL', price: '8000' }] });
      const rows = await sizeRows(A.id);
      assert.deepEqual(rows.map(r => Number(r.price_usd)), [calculateUsdPrice(2000, 92.4, 2.25), calculateUsdPrice(8000, 92.4, 2.25)]);
      assert.deepEqual(rows.map(r => Number(r.price_usd)), [48.99, 199]);
      const [small] = rows;
      await mkUnit(A.id, 'AVAILABLE', small.id);
      await publish(A.id);
      const publicSizes = (await pub(A.id)).sizes;
      assert.deepEqual(publicSizes.map(s => s.price_usd), [48.99, 199]);
      const adminSizes = (await adminArt(A.id)).sizes;
      assert.deepEqual(adminSizes.map(s => s.price_usd), [48.99, 199]);
      assert.ok(adminSizes.every(s => s.price_usd_stored === true));
      assert.ok(publicSizes.every(s => !('price_usd_stored' in s)), 'internal flag is not public');
      const order = await placeOrder([{ artwork_id: A.id, artwork_size_id: small.id, quantity: 1, ...saw(48.99) }], { country_code: 'US' });
      assert.equal(Number(order.body.orderRequest.items[0].snapshot_price_usd), 48.99);
      assert.equal(Number(order.body.orderRequest.items[0].quoted_unit_price), 48.99);
    });

    it('every price band and the $100 / $500 boundaries (fx 100, multiplier 1: USD = INR / 100)', async () => {
      await setSetting('fx_rate', '100'); await setSetting('usd_multiplier', '1');
      const cases = [[4430, 44.99], [9999, 99.99], [10000, 109], [14000, 149], [24001, 249], [39900, 399], [49900, 499], [49901, 500], [50000, 500], [50001, 550], [125000, 1250]];
      const A = await mkArtwork('D2M bands', { sizes: cases.map(([inr]) => ({ size: `S${inr}`, price: String(inr) })) });
      const byLabel = Object.fromEntries((await sizeRows(A.id)).map(r => [r.size_label, Number(r.price_usd)]));
      for (const [inr, want] of cases) assert.equal(byLabel[`S${inr}`], want, `INR ${inr}`);
    });

    it('an unchanged INR keeps the persisted USD (even when settings changed); a label-only edit keeps it; only the edited INR is repriced', async () => {
      await setSetting('fx_rate', '100'); await setSetting('usd_multiplier', '1');
      const A = await mkArtwork('D2M edit', { sizes: [{ size: 'Small', price: '7000' }, { size: 'Large', price: '14000' }] });
      let [s, l] = await sizeRows(A.id);
      assert.deepEqual([Number(s.price_usd), Number(l.price_usd)], [70.99, 149]);
      await setSetting('fx_rate', '90'); await setSetting('usd_multiplier', '2');       // settings move: nothing may reprice
      const put = (sizes, extra = {}) => api('PUT', `/api/artworks/${A.id}`, { sizes: JSON.stringify(sizes), ...extra });
      assert.equal((await put([{ id: s.id, size: 'Small', price: '7000' }, { id: l.id, size: 'Large', price: '14000' }], { title: `${TAG} D2M edit renamed` })).status, 200);
      [s, l] = await sizeRows(A.id);
      assert.deepEqual([Number(s.price_usd), Number(l.price_usd)], [70.99, 149], 'unchanged INR: persisted USD kept');
      assert.equal((await put([{ id: s.id, size: 'Small (renamed)', price: '7000' }, { id: l.id, size: 'Large', price: '14000' }])).status, 200);
      [s, l] = await sizeRows(A.id);
      assert.equal(Number(s.price_usd), 70.99, 'label-only edit keeps the USD');
      assert.equal((await put([{ id: s.id, size: 'Small (renamed)', price: '7000' }, { id: l.id, size: 'Large', price: '16000' }])).status, 200);
      [s, l] = await sizeRows(A.id);
      assert.equal(Number(s.price_usd), 70.99, 'the other size is untouched');
      assert.equal(Number(l.price_usd), calculateUsdPrice(16000, 90, 2), 'edited INR is repriced with the tiers and CURRENT settings');
      assert.equal(Number(l.price_usd), 359);
      // a newly added size is priced by the tiers too
      assert.equal((await put([{ id: s.id, size: 'Small (renamed)', price: '7000' }, { id: l.id, size: 'Large', price: '16000' }, { size: 'XL', price: '30000' }])).status, 200);
      const xl = (await sizeRows(A.id)).find(r => r.size_label === 'XL');
      assert.equal(Number(xl.price_usd), calculateUsdPrice(30000, 90, 2));
    });

    it('LEGACY sizes (NULL persisted USD) keep their published price until their INR is explicitly edited — no silent repricing', async () => {
      await setSetting('fx_rate', '92.4'); await setSetting('usd_multiplier', '2.25');
      const A = await mkArtwork('D2M legacy', { price: '2000', sizes: [{ size: 'Small', price: '2000' }, { size: 'Large', price: '8000' }] });
      await q('UPDATE artwork_sizes SET price_usd = NULL WHERE artwork_id=$1', [A.id]);   // simulate pre-migration rows
      await q(`UPDATE artworks SET fx_rate_used = 92.4, multiplier_used = 2.25 WHERE id=$1`, [A.id]);
      await publish(A.id);
      const legacy = [calculateLegacyUsdPrice(2000, 92.4, 2.25), calculateLegacyUsdPrice(8000, 92.4, 2.25)];
      assert.deepEqual((await pub(A.id)).sizes.map(s => s.price_usd), legacy);
      assert.ok((await adminArt(A.id)).sizes.every(s => s.price_usd_stored === false));
      const [s, l] = await sizeRows(A.id);
      // an artwork save that re-sends the same sizes (what the admin form always does) changes nothing
      assert.equal((await api('PUT', `/api/artworks/${A.id}`, { price: '2000', sizes: JSON.stringify([{ id: s.id, size: 'Small', price: '2000' }, { id: l.id, size: 'Large', price: '8000' }]) })).status, 200);
      assert.ok((await sizeRows(A.id)).every(r => r.price_usd === null), 'still NULL');
      assert.deepEqual((await pub(A.id)).sizes.map(x => x.price_usd), legacy, 'published prices unchanged');
      // explicit INR edit of ONE size adopts the tiers for that size only
      assert.equal((await api('PUT', `/api/artworks/${A.id}`, { sizes: JSON.stringify([{ id: s.id, size: 'Small', price: '2100' }, { id: l.id, size: 'Large', price: '8000' }]) })).status, 200);
      const after = await sizeRows(A.id);
      assert.equal(Number(after[0].price_usd), calculateUsdPrice(2100, 92.4, 2.25));
      assert.equal(after[1].price_usd, null);
      assert.equal((await pub(A.id)).sizes[1].price_usd, legacy[1]);
    });

    it('the explicit bulk "recalculate" never touches persisted size prices; historical order snapshots never change', async () => {
      await setSetting('fx_rate', '100'); await setSetting('usd_multiplier', '1');
      const A = await mkArtwork('D2M bulk', { price: '5000', sizes: [{ size: 'Small', price: '5000' }] });
      const [small] = await sizeRows(A.id);
      await mkUnit(A.id, 'AVAILABLE', small.id); await publish(A.id);
      const order = await placeOrder([{ artwork_id: A.id, artwork_size_id: small.id, quantity: 1 }], { country_code: 'US' });
      assert.equal(order.status, 201);
      const orderBefore = await q('SELECT * FROM order_request_items WHERE order_request_id=$1', [order.body.orderRequest.id]);
      await setSetting('fx_rate', '50'); await setSetting('usd_multiplier', '3');
      // FIX-06: a change this large needs the explicit acknowledgement the admin screen sends after showing the preview
      assert.equal((await api('POST', '/api/artworks/recalculate-prices', {})).status, 409);
      assert.equal((await api('POST', '/api/artworks/recalculate-prices', { acknowledge_material_change: true })).status, 200);
      assert.equal(Number((await sizeRows(A.id))[0].price_usd), 50.99, 'persisted size USD unchanged by the bulk action');
      assert.equal((await api('PUT', `/api/artworks/${A.id}`, { sizes: JSON.stringify([{ id: small.id, size: 'Small', price: '6000' }]) })).status, 200);
      assert.deepEqual(await q('SELECT * FROM order_request_items WHERE order_request_id=$1', [order.body.orderRequest.id]), orderBefore, 'the submitted quote and snapshot are never rewritten');
    });
  });

  // ── D1-Q ───────────────────────────────────────────────────────────────────
  describe('D1-Q exact customer quotes', () => {
    let A; let small; let large;
    before(async () => {
      await setSetting('fx_rate', '100'); await setSetting('usd_multiplier', '1');
      A = await mkArtwork('D1Q', { price: '4000', sizes: [{ size: 'Small', price: '4000' }, { size: 'Large', price: '8000' }] });
      [small, large] = await sizeRows(A.id);           // USD 40 -> 40.99 ; 80 -> 80.99
      await mkUnit(A.id, 'AVAILABLE', small.id); await mkUnit(A.id, 'AVAILABLE', large.id);
      await publish(A.id);
      assert.deepEqual([Number(small.price_usd), Number(large.price_usd)], [40.99, 80.99]);
    });
    const line = (size, quantity = 1, extra = {}) => ({ artwork_id: A.id, artwork_size_id: size.id, quantity, ...extra });

    it('India: no quote; USA: USD; other countries: USD + 15% rounded to the nearest cent exactly once', async () => {
      const india = (await placeOrder([line(small, 2)], { country_code: 'IN' })).body.orderRequest;
      assert.deepEqual([india.items[0].quoted_currency, india.items[0].quoted_unit_price, india.items[0].quoted_line_total, india.items[0].quote_basis, india.items[0].quote_country_code],
        [null, null, null, null, 'IN']);
      assert.deepEqual([india.quote_currency, india.quote_total, india.quote_country_code], [null, null, 'IN']);
      assert.equal(Number(india.items[0].snapshot_price_inr), 4000, 'staff still see the catalogue price');

      const us = (await placeOrder([line(small, 3, saw(40.99))], { country_code: 'us' })).body.orderRequest;     // lower case is normalised
      assert.deepEqual([us.items[0].quoted_currency, Number(us.items[0].quoted_unit_price), Number(us.items[0].quoted_line_total), us.items[0].quote_basis],
        ['USD', 40.99, 122.97, 'USD_BASE']);

      const gb = (await placeOrder([line(small, 1, saw(47.14))], { country_code: 'GB' })).body.orderRequest;
      const want = internationalUsd(40.99);                                                           // 47.14 (40.99 x 1.15 = 47.1385)
      assert.equal(want, 47.14);
      assert.deepEqual([gb.items[0].quoted_currency, Number(gb.items[0].quoted_unit_price), gb.items[0].quote_basis, gb.items[0].quote_country_code], ['USD', 47.14, 'USD_INTL_15', 'GB']);
      assert.notEqual(Number(gb.items[0].quoted_unit_price), internationalUsd(want), 'the markup is applied once');
      assert.equal(Number(gb.items[0].snapshot_price_usd), 40.99, 'the base USD snapshot stays unmarked');
      assert.equal(Number(gb.items[0].snapshot_price_inr), 4000);
    });

    it('the request total sums the lines; quantities multiply in whole cents; a mixed or unpriced request has no total', async () => {
      const unit = (x) => internationalUsd(x);
      const r = (await placeOrder([line(small, 2, saw(unit(40.99))), line(large, 3, saw(unit(80.99)))], { country_code: 'AU' })).body.orderRequest;
      assert.deepEqual(r.items.map(i => Number(i.quoted_line_total)), [Math.round(unit(40.99) * 200) / 100, Math.round(unit(80.99) * 300) / 100]);
      assert.equal(Number(r.quote_total), Math.round((Math.round(unit(40.99) * 200) + Math.round(unit(80.99) * 300))) / 100);
      const nopriceArt = await mkArtwork('D1Q no price', {});
      await mkUnit(nopriceArt.id, 'AVAILABLE'); await publish(nopriceArt.id);
      const mixed = (await placeOrder([line(small, 1, saw(40.99)), { artwork_id: nopriceArt.id, quantity: 1, displayed_unit_price: null }], { country_code: 'US' })).body.orderRequest;
      assert.equal(mixed.items[1].quoted_unit_price, null, 'Price on request has no quote');
      assert.equal(mixed.quote_total, null, 'a partly unpriced request has no total');
    });

    it('the server is authoritative: a stale or tampered displayed price is refused (409) and nothing is saved', async () => {
      await rejected(409, 'POST', '/api/order-requests', { name: 'G3C Customer', email: 'g3c@example.invalid', country_code: 'GB',
        items: [line(small, 1, { displayed_unit_price: 40.99, displayed_currency: 'USD' })] }, 'QUOTE_MISMATCH', false);   // forgot the markup
      await rejected(409, 'POST', '/api/order-requests', { name: 'G3C Customer', email: 'g3c@example.invalid', country_code: 'US',
        items: [line(small, 1, { displayed_unit_price: 1, displayed_currency: 'USD' })] }, 'QUOTE_MISMATCH', false);
      // India is inquiry-only: an amount still on the visitor's screen is one that disappeared, so it is refused for review;
      // without it the inquiry is saved and nothing is quoted.
      await rejected(409, 'POST', '/api/order-requests', { name: 'G3C Customer', email: 'g3c@example.invalid', country_code: 'IN',
        items: [line(small, 1, { displayed_unit_price: 4000, displayed_currency: 'INR' })] }, 'QUOTE_MISMATCH', false);
      const india = await placeOrder([line(small, 1)], { country_code: 'IN' });
      assert.equal(india.status, 201, JSON.stringify(india.body));
      assert.deepEqual([india.body.orderRequest.items[0].quoted_unit_price, india.body.orderRequest.quote_total], [null, null]);
      // Shown “Price on request”, and priced since: not quoted unseen.
      await rejected(409, 'POST', '/api/order-requests', { name: 'G3C Customer', email: 'g3c@example.invalid', country_code: 'US',
        items: [line(small, 1, { displayed_unit_price: null })] }, 'QUOTE_MISMATCH', false);
      const ok = await placeOrder([line(small, 1, { displayed_unit_price: 47.14, displayed_currency: 'USD' })], { country_code: 'GB' });
      assert.equal(ok.status, 201, JSON.stringify(ok.body));
    });

    // ARCH-POS-14 F-12: an older unsized artwork may hold its rupee price only in `price`. That amount is no longer public.
    it('an unsized artwork priced only in the older price column is never quoted in rupees; staff still see its price', async () => {
      const U = await mkArtwork('D1Q unsized', { price: '3500' });
      await mkUnit(U.id, 'AVAILABLE'); await publish(U.id);
      await q('UPDATE artworks SET price = 3500, price_inr = NULL WHERE id = $1', [U.id]);
      const seen = await placeOrder([{ artwork_id: U.id, quantity: 1, displayed_currency: 'INR', displayed_unit_price: 3500 }], { country_code: 'IN' });
      assert.deepEqual([seen.status, seen.body.reason], [409, 'PRICE_NOT_SHOWN'], JSON.stringify(seen.body));
      assert.ok(!JSON.stringify(seen.body).includes('3500'), 'the refusal repeats no amount');
      const r = await placeOrder([{ artwork_id: U.id, quantity: 1 }], { country_code: 'IN' });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const saved = r.body.orderRequest.items[0];
      assert.deepEqual([saved.quoted_unit_price, Number(saved.snapshot_price_inr)], [null, 3500]);
    });

    it('a price withdrawn after the visitor saw it is refused too, and nothing is saved; price on request still goes through', async () => {
      const W = await mkArtwork('D1Q withdrawn', { price: '3500' });
      await mkUnit(W.id, 'AVAILABLE'); await publish(W.id);
      const email = 'g3c-withdrawn@example.invalid';
      const saved = async () => (await q('SELECT count(*)::int AS n FROM order_requests WHERE customer_email = $1', [email]))[0].n;
      const ask = (country, item) => api('POST', '/api/order-requests', { name: 'G3C Customer', email, country_code: country, items: [{ artwork_id: W.id, quantity: 1, ...item }] }, false);
      // Priced, then withdrawn while the artwork stays public.
      await q('UPDATE artworks SET price = NULL, price_inr = NULL, price_usd = NULL WHERE id = $1', [W.id]);
      for (const [country, amount, currency] of [['US', 60, 'USD'], ['GB', 69, 'USD']]) {
        for (const shown of [amount, String(amount), 0, 'sixty', '']) {
          const r = await ask(country, { displayed_unit_price: shown, displayed_currency: currency });
          assert.deepEqual([r.status, r.body.code], [409, 'QUOTE_MISMATCH'], `${country} ${JSON.stringify(shown)}: ${JSON.stringify(r.body)}`);
        }
      }
      assert.equal(await saved(), 0);
      // The visitor who was shown "Price on request", and an older client that mentions no price, can still ask.
      for (const item of [{ displayed_unit_price: null }, {}]) {
        const r = await ask('US', item);
        assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.deepEqual([r.body.orderRequest.items[0].quoted_unit_price, r.body.orderRequest.quote_total], [null, null]);
      }
      assert.equal(await saved(), 2);
      // One line of several is out of date: the whole request is refused.
      const mixed = await api('POST', '/api/order-requests', { name: 'G3C Customer', email, country_code: 'US',
        items: [line(small, 1, { displayed_unit_price: 40.99, displayed_currency: 'USD' }), { artwork_id: W.id, quantity: 1, displayed_unit_price: 60, displayed_currency: 'USD' }] }, false);
      assert.equal(mixed.status, 409, JSON.stringify(mixed.body));
      assert.equal(await saved(), 2);
    });

    it('client-supplied amounts, totals and currencies are ignored', async () => {
      const r = await placeOrder([line(small, 1, { ...saw(40.99), quoted_unit_price: 1, quoted_line_total: 1, quoted_currency: 'INR' })],
        { country_code: 'US', quote_total: 1, quote_currency: 'INR' });
      assert.equal(r.status, 201);
      const o = r.body.orderRequest;
      assert.deepEqual([Number(o.items[0].quoted_unit_price), o.items[0].quoted_currency, Number(o.quote_total), o.quote_currency], [40.99, 'USD', 40.99, 'USD']);
    });

    it('without a valid country (older client) no quote is recorded and the request is still accepted', async () => {
      for (const extra of [{}, { country_code: '' }, { country_code: 'USA' }, { country_code: '1' }, { country_code: 5 }]) {
        const r = await placeOrder([line(small)], extra);
        assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.equal(r.body.orderRequest.items[0].quoted_unit_price, null);
        assert.equal(r.body.orderRequest.quote_total, null);
        assert.equal(Number(r.body.orderRequest.items[0].snapshot_price_inr), 4000, 'base snapshot still recorded');
      }
    });

    it('the quote is a snapshot: later price changes never alter it; administrators see it (detail and list)', async () => {
      const r = (await placeOrder([line(large, 2, saw(internationalUsd(80.99)))], { country_code: 'GB' })).body.orderRequest;
      const before = (await q('SELECT quoted_currency, quoted_unit_price, quoted_line_total, quote_basis, quote_country_code FROM order_request_items WHERE order_request_id=$1', [r.id]))[0];
      await setSetting('fx_rate', '50');
      assert.equal((await api('PUT', `/api/artworks/${A.id}`, { sizes: JSON.stringify([{ id: small.id, size: 'Small', price: '4000' }, { id: large.id, size: 'Large', price: '12000' }]) })).status, 200);
      assert.deepEqual((await q('SELECT quoted_currency, quoted_unit_price, quoted_line_total, quote_basis, quote_country_code FROM order_request_items WHERE order_request_id=$1', [r.id]))[0], before);
      const detail = (await api('GET', `/api/admin/order-requests/${r.id}`)).body;
      assert.deepEqual([detail.items[0].quoted_currency, Number(detail.items[0].quoted_unit_price), Number(detail.items[0].quoted_line_total), detail.items[0].quote_basis, detail.items[0].quote_country_code],
        ['USD', internationalUsd(80.99), Math.round(internationalUsd(80.99) * 200) / 100, 'USD_INTL_15', 'GB']);
      assert.equal(Number(detail.quote_total), Math.round(internationalUsd(80.99) * 200) / 100);
      const listed = (await api('GET', '/api/admin/order-requests')).body.find(o => o.id === r.id);
      assert.equal(Number(listed.quote_total), Number(detail.quote_total));
      assert.equal(listed.quote_currency, 'USD');
      await setSetting('fx_rate', '100');
    });

    it('the pure quote rule matches the frontend (shared fixtures) and never double-marks', () => {
      for (const usd of [0.99, 21, 40.99, 84, 109, 199, 499, 500, 1250]) {
        const q1 = computeUnitQuote('GB', { priceInr: 1, priceUsd: usd });
        assert.equal(q1.unit_price, Math.round(Math.round(usd * 100) * 115 / 100) / 100);
      }
      assert.equal(computeUnitQuote('IN', { priceInr: 4000, priceUsd: 84 }), null); // inquiry-only
      assert.equal(computeUnitQuote('US', { priceInr: 4000, priceUsd: null }), null);
      assert.equal(computeUnitQuote('', { priceInr: 4000, priceUsd: 84 }), null);
    });

    it('the owner e-mail template carries the quote and availability markers (static check; no e-mail is sent here)', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
      assert.match(src, /Quoted to customer/); assert.match(src, /Quoted total/); assert.match(src, /AVAILABILITY REQUEST/);
    });
  });

  // ── D6-R ───────────────────────────────────────────────────────────────────
  describe('D6-R Request Availability', () => {
    it('an unavailable size becomes an AVAILABILITY inquiry; stocked, made-to-order and sold-out lines are classified by the server', async () => {
      await setSetting('fx_rate', '100'); await setSetting('usd_multiplier', '1');
      const A = await mkArtwork('D6R sized', { sizes: [{ size: 'Small', price: '4000' }, { size: 'Large', price: '8000' }] });
      const [small, large] = await sizeRows(A.id);
      await mkUnit(A.id, 'AVAILABLE', small.id); await mkUnit(A.id, 'SOLD', large.id); await mkUnit(A.id, 'AVAILABLE', null);
      await publish(A.id);
      const M = await mkArtwork('D6R mto', { status: 'MADE_TO_ORDER', price: '3000' }); await publish(M.id);
      const S = await mkArtwork('D6R soldout', { price: '3000' }); await mkUnit(S.id, 'SOLD'); await publish(S.id);

      const r = await placeOrder([
        { artwork_id: A.id, artwork_size_id: small.id, quantity: 1 },
        { artwork_id: A.id, artwork_size_id: large.id, quantity: 1, ...saw(Number((await pub(A.id)).sizes[1].price_usd)) },
        { artwork_id: M.id, quantity: 1 },
        { artwork_id: S.id, quantity: 1 },
      ], { country_code: 'US' });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.deepEqual(r.body.orderRequest.items.map(i => i.inquiry_type), ['ORDER', 'AVAILABILITY', 'ORDER', 'AVAILABILITY']);
      assert.ok(r.body.orderRequest.items.every(i => i.snapshot_availability === 'IN_STOCK' || i.snapshot_availability === 'MADE_TO_ORDER'), 'snapshot semantics unchanged');
      assert.ok(r.body.orderRequest.items[1].quoted_unit_price !== null, 'the shown price is quoted for availability inquiries too');
    });

    it('an availability inquiry reserves nothing and changes no inventory, artwork or availability', async () => {
      const A = await mkArtwork('D6R no reservation', { price: '3000' });
      await mkUnit(A.id, 'SOLD'); await publish(A.id);
      const invBefore = await snap(['physical_inventory', 'inventory_movements', 'artworks', 'artwork_sizes', 'shipments', 'shipment_items']);
      const r = await placeOrder([{ artwork_id: A.id, quantity: 1 }], { country_code: 'US' });
      assert.equal(r.status, 201);
      assert.deepEqual(await snap(['physical_inventory', 'inventory_movements', 'artworks', 'artwork_sizes', 'shipments', 'shipment_items']), invBefore);
      assert.equal(r.body.orderRequest.items[0].physical_inventory_id, null);
      assert.equal((await pub(A.id)).availability, 'UNAVAILABLE', 'still currently unavailable');
    });

    it('administrators can distinguish it (list flag and per-line type) and the order is not a reservation', async () => {
      const A = await mkArtwork('D6R admin', { price: '3000' });
      await mkUnit(A.id, 'SOLD'); await publish(A.id);
      const B = await mkArtwork('D6R admin stock', { price: '3000' });
      await mkUnit(B.id, 'AVAILABLE'); await publish(B.id);
      const onlyAvail = (await placeOrder([{ artwork_id: A.id, quantity: 1 }], { country_code: 'US' })).body.orderRequest;
      const onlyStock = (await placeOrder([{ artwork_id: B.id, quantity: 1 }], { country_code: 'US' })).body.orderRequest;
      const mixed = (await placeOrder([{ artwork_id: A.id, quantity: 1 }, { artwork_id: B.id, quantity: 1 }], { country_code: 'US' })).body.orderRequest;
      const list = (await api('GET', '/api/admin/order-requests')).body;
      const flag = (id) => list.find(o => o.id === id).has_availability_request;
      assert.deepEqual([flag(onlyAvail.id), flag(onlyStock.id), flag(mixed.id)], [true, false, true]);
      const detail = (await api('GET', `/api/admin/order-requests/${mixed.id}`)).body;
      assert.deepEqual(detail.items.map(i => i.inquiry_type), ['AVAILABILITY', 'ORDER']);
      assert.ok(detail.items.every(i => i.physical_inventory_id === null));
    });

    it('stock eligibility is still enforced when a unit is actually reserved; fulfilment needs a reserved unit', async () => {
      const A = await mkArtwork('D6R reserve', { sizes: [{ size: 'Small', price: '4000' }, { size: 'Large', price: '8000' }] });
      const [small, large] = await sizeRows(A.id);
      await mkUnit(A.id, 'AVAILABLE', small.id); await publish(A.id);
      const r = (await placeOrder([{ artwork_id: A.id, artwork_size_id: large.id, quantity: 1 }], { country_code: 'US' })).body.orderRequest;
      assert.equal(r.items[0].inquiry_type, 'AVAILABILITY');
      await api('PATCH', `/api/admin/order-requests/${r.id}/status`, { status: 'CONFIRMED' });
      const item = r.items[0].id;
      const smallUnit = (await q(`SELECT id FROM physical_inventory WHERE artwork_id=$1 AND artwork_size_id=$2`, [A.id, small.id]))[0].id;
      await rejected(400, 'POST', `/api/admin/order-requests/${r.id}/reserve`, { item_id: item, physical_inventory_id: smallUnit });    // wrong size
      await rejected(400, 'PATCH', `/api/admin/order-requests/${r.id}/status`, { status: 'FULFILLED' });                                   // no reserved unit
      const damaged = await mkUnit(A.id, 'DAMAGED', large.id);
      await rejected(409, 'POST', `/api/admin/order-requests/${r.id}/reserve`, { item_id: item, physical_inventory_id: damaged });
      // stock later arrives: an administrator can reserve it, then it follows the normal lifecycle
      const arrived = await mkUnit(A.id, 'AVAILABLE', large.id);
      assert.equal((await api('POST', `/api/admin/order-requests/${r.id}/reserve`, { item_id: item, physical_inventory_id: arrived })).status, 200);
      assert.equal((await q('SELECT status FROM physical_inventory WHERE id=$1', [arrived]))[0].status, 'RESERVED');
    });
  });

  // ── D3b ────────────────────────────────────────────────────────────────────
  describe('D3b cancelling a READY_TO_SHIP shipment', () => {
    const newShipment = async (ref, items, status) => {
      const s = (await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-${ref}` })).body;
      const units = [];
      for (const it of items) {
        const r = await api('POST', `/api/admin/shipments/${s.id}/items`, it);
        assert.equal(r.status, 201, JSON.stringify(r.body));
        units.push(...r.body.physicalInventoryRows.map(p => p.id));
      }
      if (status === 'READY_TO_SHIP') assert.equal((await api('PATCH', `/api/admin/shipments/${s.id}`, { status })).status, 200);
      return { id: s.id, units };
    };
    const cancel = (id, reason) => api('PATCH', `/api/admin/shipments/${id}`, { status: 'CANCELLED', ...(reason === undefined ? {} : { cancellation_reason: reason }) });

    it('success: all pending units archived with one append-only movement each (admin, reason, time); counts and lineage preserved', async () => {
      const A = await mkArtwork('D3b ok', { sizes: [{ size: 'Small', price: '1000' }, { size: 'Large', price: '2000' }] });
      const [small, large] = await sizeRows(A.id);
      const sh = await newShipment('OK', [{ artwork_id: A.id, artwork_size_id: small.id, quantity: 2 }, { artwork_id: A.id, artwork_size_id: large.id, quantity: 1 }], 'READY_TO_SHIP');
      await rejected(400, 'PATCH', `/api/admin/shipments/${sh.id}`, { status: 'CANCELLED' }, 'CANCELLATION_REASON_REQUIRED');
      const movBefore = (await q('SELECT count(*)::int n FROM inventory_movements'))[0].n;
      const r = await cancel(sh.id, 'buyer withdrew before dispatch');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const units = await q('SELECT id, status, shipment_id, artwork_size_id FROM physical_inventory WHERE id = ANY($1) ORDER BY id', [sh.units]);
      assert.deepEqual(units.map(u => u.status), ['ARCHIVED', 'ARCHIVED', 'ARCHIVED']);
      assert.ok(units.every(u => u.shipment_id === sh.id));
      assert.deepEqual(units.map(u => u.artwork_size_id), [small.id, small.id, large.id]);
      assert.equal((await q('SELECT count(*)::int n FROM inventory_movements'))[0].n, movBefore + 3);
      for (const id of sh.units) {
        const m = await movs(id);
        assert.deepEqual(m.map(x => x.movement_type), ['CREATED', 'ARCHIVED']);
        assert.equal(m[1].created_by, 'admin'); assert.ok(m[1].created_at);
        assert.equal(m[1].reference_id, String(sh.id));
        assert.match(m[1].notes, /Shipment cancelled from READY_TO_SHIP: buyer withdrew before dispatch/);
      }
      assert.match((await q('SELECT notes FROM shipments WHERE id=$1', [sh.id]))[0].notes, /Cancelled by admin at .*buyer withdrew before dispatch/);
      const counts = await q(`SELECT status, count(*)::int n FROM physical_inventory WHERE shipment_id=$1 GROUP BY status`, [sh.id]);
      assert.deepEqual(counts, [{ status: 'ARCHIVED', n: 3 }], 'no PENDING_SHIPMENT unit remains');
    });

    it('mixed-state protection: a unit that moved beyond PENDING_SHIPMENT blocks the cancellation for review; nothing changes', async () => {
      for (const status of ['READY_TO_SHIP', 'DRAFT']) {
        const A = await mkArtwork(`D3b mixed ${status}`);
        const sh = await newShipment(`MIX-${status}`, [{ artwork_id: A.id, quantity: 3 }], status);
        await q(`UPDATE physical_inventory SET status='RECEIVED' WHERE id=$1`, [sh.units[1]]);   // an unusual state: progressed unit
        const r = await rejected(409, 'PATCH', `/api/admin/shipments/${sh.id}`, { status: 'CANCELLED', cancellation_reason: 'should be blocked' }, 'SHIPMENT_UNITS_PROGRESSED');
        assert.match(r.body.error, new RegExp(`#${sh.units[1]} RECEIVED`));
        assert.equal((await q('SELECT status FROM shipments WHERE id=$1', [sh.id]))[0].status, status);
        assert.deepEqual((await q('SELECT status FROM physical_inventory WHERE id = ANY($1) ORDER BY id', [sh.units])).map(x => x.status), ['PENDING_SHIPMENT', 'RECEIVED', 'PENDING_SHIPMENT']);
      }
    });

    it('atomic: a failure while writing a movement rolls back the cancellation and the archiving; a retry then succeeds', async () => {
      const A = await mkArtwork('D3b rollback');
      const sh = await newShipment('RB', [{ artwork_id: A.id, quantity: 3 }], 'READY_TO_SHIP');
      await q(`CREATE OR REPLACE FUNCTION g3c_fail_movement() RETURNS trigger AS $$
               BEGIN IF NEW.notes LIKE '%G3C_FORCE_FAIL%' THEN RAISE EXCEPTION 'forced failure (test)'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
      await q('CREATE TRIGGER g3c_fail BEFORE INSERT ON inventory_movements FOR EACH ROW EXECUTE FUNCTION g3c_fail_movement()');
      try {
        const before = await snap();
        assert.equal((await cancel(sh.id, 'G3C_FORCE_FAIL')).status, 500);
        assert.deepEqual(await snap(), before);
        assert.equal((await q('SELECT status FROM shipments WHERE id=$1', [sh.id]))[0].status, 'READY_TO_SHIP');
      } finally { await q('DROP TRIGGER IF EXISTS g3c_fail ON inventory_movements'); }
      assert.equal((await cancel(sh.id, 'retry')).status, 200);
      assert.deepEqual((await q('SELECT status FROM physical_inventory WHERE id = ANY($1)', [sh.units])).map(x => x.status), ['ARCHIVED', 'ARCHIVED', 'ARCHIVED']);
    });

    it('idempotent: repeating the cancellation is refused and writes no further movement', async () => {
      const A = await mkArtwork('D3b repeat');
      const sh = await newShipment('REP', [{ artwork_id: A.id, quantity: 2 }], 'READY_TO_SHIP');
      assert.equal((await cancel(sh.id, 'first')).status, 200);
      const before = await snap();
      for (const reason of ['first', 'second']) {
        const r = await cancel(sh.id, reason);
        assert.equal(r.status, 400); assert.equal(r.body.code, 'SHIPMENT_READ_ONLY');
      }
      assert.deepEqual(await snap(), before);
      for (const id of sh.units) assert.equal((await movs(id)).filter(m => m.movement_type === 'ARCHIVED').length, 1);
    });

    it('archived units are no longer incoming or available stock and are never reusable; shipped shipments are not cancellable', async () => {
      const A = await mkArtwork('D3b counts'); await publish(A.id);
      const sh = await newShipment('CNT', [{ artwork_id: A.id, quantity: 2 }], 'READY_TO_SHIP');
      let alerts = (await api('GET', '/api/admin/inventory-alerts')).body;
      assert.equal([...alerts.depleted, ...alerts.untracked].find(x => x.artwork_id === A.id).likely_cause, 'INBOUND_ONLY');
      assert.equal((await cancel(sh.id, 'counts')).status, 200);
      alerts = (await api('GET', '/api/admin/inventory-alerts')).body;
      const after = [...alerts.depleted, ...alerts.untracked].find(x => x.artwork_id === A.id);
      assert.equal(after.likely_cause, 'ARCHIVED'); assert.equal(after.status_counts.PENDING_SHIPMENT, 0);
      assert.equal((await pub(A.id)).availability, 'UNAVAILABLE');
      for (const id of sh.units) await rejected(400, 'PATCH', `/api/admin/physical-inventory/${id}/status`, { status: 'AVAILABLE' }, 'INVALID_PI_TRANSITION');
      await rejected(400, 'POST', `/api/admin/shipments/${sh.id}/items`, { artwork_id: A.id, quantity: 1 });
      const B = await mkArtwork('D3b shipped');
      const shipped = await newShipment('SHP', [{ artwork_id: B.id, quantity: 1 }], 'READY_TO_SHIP');
      assert.equal((await api('PATCH', `/api/admin/shipments/${shipped.id}`, { status: 'SHIPPED', carrier: 'G3C' })).status, 200);
      await rejected(400, 'PATCH', `/api/admin/shipments/${shipped.id}`, { status: 'CANCELLED', cancellation_reason: 'too late' });
      assert.equal((await q('SELECT status FROM physical_inventory WHERE id=$1', [shipped.units[0]]))[0].status, 'IN_TRANSIT');
    });
  });
});

describe('Launch decisions — D2-M legacy reconciliation report (read-only)', { skip: SKIP || false }, () => {
  before(async () => { pool = new Pool({ connectionString: process.env.DATABASE_URL }); await q(MIGRATION); });
  after(async () => { if (pool) await pool.end(); });

  it('lists legacy sizes with the published and the tiered USD price and writes nothing', async () => {
    const { spawnSync } = require('node:child_process');
    await q('DELETE FROM users');
    await setSetting('fx_rate', '92.4'); await setSetting('usd_multiplier', '2.25');
    // a legacy size straight in the database (no application involved)
    const art = `${TAG}-RPT`;
    await q(`INSERT INTO artworks (id, title, category, status, price_inr, created_at, updated_at) VALUES ($1,$2,'g3c-test','IN_STOCK',2000,now(),now())`, [art, `${TAG} report`]);
    await q(`INSERT INTO artwork_sizes (artwork_id, size_label, price) VALUES ($1,'Only',2000)`, [art]);
    const before = await snap();
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'size_usd_reconciliation_report.js')],
      { env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Column artwork_sizes\.price_usd present: true/);
    const line = r.stdout.split('\n').find(l => l.includes(`${TAG} report`));
    assert.ok(line, r.stdout);
    assert.match(line, /\| 2000 \| 49 \| 48\.99 \| 48\.99 \| -0\.01/);
    assert.match(r.stdout, /=== SUMMARY/); assert.match(r.stdout, /Effect of the TIER ROUNDING alone/);
    assert.deepEqual(await snap(), before, 'the report is read-only');
  });
});
