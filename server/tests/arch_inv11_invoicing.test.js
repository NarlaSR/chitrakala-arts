'use strict';
// ARCH-INV-11: shipment-linked supplier invoices, expenses, allocation and landed cost, driven over HTTP against the REAL
// backend. Synthetic data only.
//   node --test --test-concurrency=1 server/tests/arch_inv11_invoicing.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). The suite also creates and drops one
// database named <that name>_m_inv11 to prove behaviour without the migration, its rollback and re-apply.
// ARCH_INV11_FINGERPRINT_FILE (optional): where to write the before/after fingerprints of the protected tables.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const BASE_DB = require('./helpers/dbTargetSafety').assertScratchDatabase(); // fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');
const { snapshot, compare } = require('../../.github/ci/db/schema-snapshot.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATION = 'server/dbMigration/migrate_arch_inv11_invoicing.sql';
const ROLLBACK = 'server/dbMigration/rollback_arch_inv11_invoicing.sql';
const RUN = crypto.randomBytes(3).toString('hex');
const TAG = `I11${RUN}`;
const ADMIN_PW = crypto.randomBytes(12).toString('hex');
const JWT = crypto.randomBytes(24).toString('hex');
// Everything invoicing must never change.
const PROTECTED = ['artworks', 'artwork_sizes', 'categories', 'pricing_settings', 'shipments', 'shipment_items',
  'physical_inventory', 'inventory_movements', 'order_requests', 'order_request_items'];

let pool; let main; let token;

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej);
});
const q = async (sql, params = []) => (await pool.query(sql, params)).rows;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(databaseUrl) {
  const port = await freePort();
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: databaseUrl, PORT: String(port), JWT_SECRET: JWT, DEFAULT_ADMIN_PASSWORD: ADMIN_PW, NODE_ENV: 'test',
    ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env });
  let log = '';
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`backend did not start: ${log.slice(-500)}`)), 40000);
    child.stdout.on('data', (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } });
    child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error(`backend exited ${c}: ${log.slice(-500)}`)); });
  });
  return { base: `http://127.0.0.1:${port}`, stop: () => { child.removeAllListeners('exit'); child.kill(); }, log: () => log };
}

async function call(base, bearer, method, url, body) {
  const isForm = body instanceof FormData;
  const headers = {};
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined && !isForm) headers['Content-Type'] = 'application/json';
  const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body) });
  const type = r.headers.get('content-type') || '';
  if (type.includes('application/json')) return { status: r.status, body: await r.json(), headers: r.headers };
  return { status: r.status, body: null, bytes: Buffer.from(await r.arrayBuffer()), headers: r.headers };
}
const api = (method, url, body) => call(main.base, token, method, url, body);
async function ok(method, url, body, status) {
  const r = await api(method, url, body);
  assert.ok(status ? r.status === status : r.status >= 200 && r.status < 300, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.bytes || r.body;
}
async function refused(status, code, method, url, body) {
  const r = await api(method, url, body);
  assert.equal(r.status, status, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  if (code) assert.equal(r.body.code, code, JSON.stringify(r.body));
  return r.body;
}

async function fingerprint() {
  const out = {};
  for (const t of PROTECTED) {
    const r = await q(`SELECT count(*)::int n, coalesce(md5(string_agg(x::text,'|' ORDER BY x::text)),'') h FROM "${t}" x`);
    out[t] = `${r[0].n}:${r[0].h}`;
  }
  return out;
}

async function login(server) {
  const r = await call(server.base, null, 'POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
}

async function mkArtwork(title, sizes = []) {
  await sleep(5); // artwork ids are art-<Date.now()>
  return ok('POST', '/api/artworks', { title: `${TAG} ${title}`, category: 'i11-test', description: 'Synthetic fixture artwork', status: 'IN_STOCK', price: sizes.length ? undefined : '9999', sizes }, 201);
}
const mkShipment = async (ref, extra = {}) => (await ok('POST', '/api/admin/shipments', { reference_number: `${TAG}-${ref}`, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination', ...extra }, 201)).id;
const addItem = async (shipment, artwork, quantity, sizeId) => (await ok('POST', `/api/admin/shipments/${shipment}/items`, { artwork_id: artwork.id, quantity, ...(sizeId ? { artwork_size_id: sizeId } : {}) }, 201)).shipmentItem.id;
const move = async (shipment, ...statuses) => {
  for (const status of statuses) await ok('PATCH', `/api/admin/shipments/${shipment}`, { status, ...(status === 'SHIPPED' ? { carrier: 'Synthetic Carrier' } : {}) }, 200);
};
const costing = (shipment) => ok('GET', `/api/admin/shipments/${shipment}/costing`);
const lineOf = (view, itemId) => view.lines.find((l) => l.shipment_item_id === itemId);
async function saveLine(shipment, itemId, fields) {
  const current = lineOf(await costing(shipment), itemId);
  return ok('PUT', `/api/admin/shipments/${shipment}/costing/lines/${itemId}`, { ...current, ...fields, version: current.version });
}
const addExpense = (shipment, fields) => ok('POST', `/api/admin/shipments/${shipment}/expenses`, { treatment: 'SEPARATE', currency: 'INR', ...fields }, 201);
async function allocate(expense, method, extra = {}) {
  const preview = await ok('POST', `/api/admin/expenses/${expense.id}/allocation/preview`, { method, ...extra });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const current = (await q('SELECT run_no FROM expense_allocation_runs WHERE expense_id=$1 AND is_current', [expense.id]))[0];
  return ok('POST', `/api/admin/expenses/${expense.id}/allocation`, {
    method, ...extra, expense_version: expense.version, expected_run_no: current ? current.run_no : null,
    expected: Object.fromEntries(preview.lines.map((l) => [l.shipment_item_id, l.amount])),
    ...(current ? { reason: 'synthetic recalculation' } : {}),
  }, 201);
}
const amounts = (a) => a.lines.map((l) => l.amount);
const draftBody = (view, changes = {}) => ({
  lock_version: view.invoice.lock_version, invoice_number: view.invoice.invoice_number, issue_date: view.invoice.issue_date,
  currency: view.invoice.currency, header: view.invoice.header, lines: view.lines, ...changes,
});
const saveDraft = (view, changes) => ok('PUT', `/api/admin/invoices/${view.invoice.id}`, draftBody(view, changes));
const reviewed = (view) => ({ lock_version: view.invoice.lock_version, expected_total: view.totals.total, expected_currency: view.invoice.currency });
const issue = (view) => ok('POST', `/api/admin/invoices/${view.invoice.id}/issue`, { ...reviewed(view), acknowledge_warnings: view.warnings.map((w) => w.code), expected_condition: view.set_condition.key });
const pdfOf = (id) => ok('GET', `/api/admin/invoices/${id}/preview.pdf`);
const fileForm = (fields, content, filename) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([content]), filename);
  return form;
};

describe('ARCH-INV-11 shipment invoices and landed cost', () => {
  const S = {};

  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    assert.match((await q('SELECT current_database() d'))[0].d, /^chitrakala_scratch_/);
    await q('DELETE FROM users'); // scratch only: startup then creates the admin with this run's random password
    main = await startServer(process.env.DATABASE_URL);
    token = await login(main);

    S.single = await mkArtwork('Single piece');
    S.two = await mkArtwork('Two piece set');
    S.three = await mkArtwork('Three piece set');
    S.four = await mkArtwork('Four piece set');
    S.sized = await mkArtwork('Sized artwork', [{ size: 'Small', price: '1000' }, { size: 'Large', price: '2000' }]);
    const sizes = await q('SELECT id FROM artwork_sizes WHERE artwork_id=$1 ORDER BY price', [S.sized.id]);

    // The completed historical shipment used by most tests.
    S.ship = await mkShipment('HIST');
    S.items = [
      await addItem(S.ship, S.single, 1), await addItem(S.ship, S.two, 1), await addItem(S.ship, S.three, 1),
      await addItem(S.ship, S.four, 2), await addItem(S.ship, S.sized, 1, sizes[0].id), await addItem(S.ship, S.sized, 1, sizes[1].id),
    ];
    await move(S.ship, 'READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED');
    // an inquiry with a reservation, so "inquiries and reservations unchanged" means something
    const unit = (await q('SELECT id FROM physical_inventory WHERE shipment_id=$1 AND artwork_id=$2', [S.ship, S.single.id]))[0].id;
    await ok('PATCH', `/api/admin/physical-inventory/${unit}/status`, { status: 'INSPECTED' });
    await ok('PATCH', `/api/admin/physical-inventory/${unit}/status`, { status: 'AVAILABLE' });
    await ok('PUT', `/api/artworks/${S.single.id}`, { show_on_website: true });
    const order = await call(main.base, null, 'POST', '/api/order-requests', { name: 'Synthetic Person', email: 'i11@example.invalid', items: [{ artwork_id: S.single.id, quantity: 1 }] });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    const full = await ok('GET', `/api/admin/order-requests/${order.body.orderRequest.id}`);
    await ok('PATCH', `/api/admin/order-requests/${full.id}/status`, { status: 'CONFIRMED' });
    await ok('POST', `/api/admin/order-requests/${full.id}/reserve`, { item_id: full.items[0].id, physical_inventory_id: unit });
    await move(S.ship, 'CLOSED');

    // A second completed shipment whose grouping has never been recorded.
    S.unknown = await mkShipment('UNGROUPED');
    S.unknownItems = [await addItem(S.unknown, S.two, 1), await addItem(S.unknown, S.single, 1)];
    await move(S.unknown, 'READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED', 'CLOSED');
    S.cancelled = await mkShipment('CANCELLED');
    await addItem(S.cancelled, S.three, 1);
    await ok('PATCH', `/api/admin/shipments/${S.cancelled}`, { status: 'CANCELLED', cancellation_reason: 'synthetic' }, 200);
    S.open = await mkShipment('OPEN');
    S.openItem = await addItem(S.open, S.three, 1);

    // A completed courier shipment shaped like the historical case: 7 saleable artworks holding 2+2+3+1+1+1+1 = 11
    // physical pieces, sent as 1 parcel, with 8 merchandise pieces declared on the courier's proforma. All synthetic.
    S.courierPieces = [2, 2, 3, 1, 1, 1, 1];
    S.courierArt = [];
    for (let i = 0; i < 7; i += 1) S.courierArt.push(await mkArtwork(`Courier artwork ${i + 1}`));
    S.courier = await mkShipment('COURIER');
    S.courierItems = [];
    for (const art of S.courierArt) S.courierItems.push(await addItem(S.courier, art, 1));
    await move(S.courier, 'READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED', 'CLOSED');

    S.before = await fingerprint();
  });

  after(async () => {
    if (main) main.stop();
    if (pool) await pool.end();
  });

  it('every invoicing route requires an admin token', async () => {
    const routes = [
      ['GET', `/api/admin/shipments/${S.ship}/costing`], ['PUT', `/api/admin/shipments/${S.ship}/costing/settings`],
      ['PUT', `/api/admin/shipments/${S.ship}/costing/lines/${S.items[0]}`], ['POST', `/api/admin/shipments/${S.ship}/expenses`],
      ['PUT', '/api/admin/expenses/1'], ['POST', '/api/admin/expenses/1/void'], ['POST', '/api/admin/expenses/1/allocation/preview'],
      ['POST', '/api/admin/expenses/1/allocation'], ['GET', '/api/admin/expenses/1/allocation/history'], ['POST', '/api/admin/expenses/1/documents'],
      ['GET', `/api/admin/shipments/${S.ship}/invoices`], ['POST', `/api/admin/shipments/${S.ship}/invoices`], ['POST', `/api/admin/shipments/${S.ship}/invoices/external`],
      ['GET', `/api/admin/shipments/${S.ship}/invoice-audit`], ['GET', '/api/admin/invoices/1'], ['PUT', '/api/admin/invoices/1'],
      ['GET', '/api/admin/invoices/1/preview.pdf'], ['POST', '/api/admin/invoices/1/issue'], ['POST', '/api/admin/invoices/1/revise'],
      ['POST', '/api/admin/invoices/1/void'], ['GET', '/api/admin/documents/1/download'], ['GET', '/api/admin/invoice-settings'], ['PUT', '/api/admin/invoice-settings'],
    ];
    for (const [method, url] of routes) {
      for (const bearer of [null, 'not-a-token']) {
        const r = await call(main.base, bearer, method, url, method === 'GET' ? undefined : {});
        assert.ok([401, 403].includes(r.status), `${method} ${url} with ${bearer} -> ${r.status}`);
      }
    }
  });

  it('a set is one saleable unit: pieces are recorded beside it, never as extra inventory', async () => {
    let view = await costing(S.ship);
    assert.deepEqual(view.lines.map((l) => l.quantity), [1, 1, 1, 2, 1, 1]);
    assert.equal(view.lines.every((l) => l.components_per_set === null && l.total_components === null), true);
    assert.ok(view.summary.warnings.some((w) => w.code === 'GROUPING_UNRESOLVED'));
    assert.deepEqual(view.lines.map((l) => l.size_label), [null, null, null, null, 'Small', 'Large']);
    const pieces = [1, 2, 3, 4, 1, 2];
    const costs = ['500', '1000', '1500', '800', '400', '600'];
    const kg = ['1', '2', '3', '4', '0.5', '1.5'];
    for (let i = 0; i < 6; i += 1) {
      await saveLine(S.ship, S.items[i], { components_per_set: pieces[i], purchase_unit_cost: costs[i], packed_weight: kg[i], weight_unit: 'kg' });
    }
    await ok('PUT', `/api/admin/shipments/${S.ship}/costing/settings`, { version: null, purchase_currency: 'INR', purchase_inr_per_usd: '80', declared_merchandise_quantity: 17, declared_quantity_source: 'synthetic packing list', components_verified: true });
    view = await costing(S.ship);
    assert.deepEqual(view.lines.map((l) => l.total_components), [1, 2, 3, 8, 1, 2]);
    assert.equal((await q('SELECT count(*)::int n FROM physical_inventory WHERE shipment_id=$1', [S.ship]))[0].n, 7); // 7 sets, 17 pieces
    assert.equal(view.summary.totals.purchase.INR, '5600.00');
    assert.ok(!view.summary.warnings.some((w) => w.code === 'DECLARED_QUANTITY_DIFFERS'));
    assert.equal(view.costing.components_verified, true);
    assert.equal(view.costing.components_verified_by, 'admin');
    assert.equal(view.summary.statuses.quantities, 'RECONCILED');
  });

  it('piece counts, weights and incomplete sets are validated; complete and incomplete sets stay distinct', async () => {
    const view = await costing(S.ship);
    const line = lineOf(view, S.items[3]);
    const url = `/api/admin/shipments/${S.ship}/costing/lines/${S.items[3]}`;
    const body = (x) => ({ ...line, ...x });
    for (const bad of [{ components_per_set: 0 }, { components_per_set: 2.5 }, { packed_weight: '-1' }, { weight_unit: 'stone' }, { purchase_unit_cost: '1,000' },
      { incomplete_sets: 3, condition_note: 'x' }, { missing_components: 1 }, { incomplete_sets: 1 }, { incomplete_sets: 1, missing_components: 9, condition_note: 'x' }]) {
      await refused(400, 'INVALID_INPUT', 'PUT', url, body(bad));
    }
    await refused(409, 'STALE_VERSION', 'PUT', url, body({ version: null }));
    await refused(404, 'LINE_NOT_FOUND', 'PUT', `/api/admin/shipments/${S.open}/costing/lines/${S.items[3]}`, body({}));
    await saveLine(S.ship, S.items[3], { incomplete_sets: 1, missing_components: 1, condition_note: 'one panel cracked (synthetic)' });
    let now = await costing(S.ship);
    assert.ok(now.summary.warnings.some((w) => w.code === 'INCOMPLETE_SETS'));
    assert.equal(now.summary.statuses.sets, 'INCOMPLETE');
    assert.equal(lineOf(now.summary, S.items[3]).per_set, null); // an incomplete set is never costed as a complete one
    assert.equal(lineOf(now, S.items[3]).quantity, 2);
    await saveLine(S.ship, S.items[3], { incomplete_sets: 0, missing_components: 0, condition_note: null });
    await refused(409, 'PURCHASE_CURRENCY_LOCKED', 'PUT', `/api/admin/shipments/${S.ship}/costing/settings`, { ...now.costing, purchase_currency: 'USD' });
    now = await costing(S.ship);
    await ok('PUT', `/api/admin/shipments/${S.ship}/costing/settings`, { ...now.costing, declared_merchandise_quantity: 8 });
    now = await costing(S.ship);
    assert.ok(now.summary.warnings.some((w) => w.code === 'DECLARED_QUANTITY_DIFFERS'));
    assert.equal(now.summary.statuses.quantities, 'EXCEPTION');
    await ok('PUT', `/api/admin/shipments/${S.ship}/costing/settings`, { ...now.costing, declared_merchandise_quantity: 17 });
  });

  it('allocates by pieces, weight, saleable units, purchase value and by hand, reconciling exactly', async () => {
    S.paid = await addExpense(S.ship, { category: 'SUPPLIER_PURCHASE', amount: '5600' });
    S.freight = await addExpense(S.ship, { category: 'FREIGHT', amount: '1700', inr_per_usd: '80', reference: `${TAG}-AWB` });
    S.packaging = await addExpense(S.ship, { category: 'PACKAGING', amount: '1200', inr_per_usd: '80' });
    S.insurance = await addExpense(S.ship, { category: 'INSURANCE', amount: '700', inr_per_usd: '80' });
    S.brokerage = await addExpense(S.ship, { category: 'BROKERAGE', amount: '56', currency: 'USD' });
    S.customs = await addExpense(S.ship, { category: 'CUSTOMS_DUTY', amount: '10', currency: 'USD', payment_date: '2030-01-15', paid_by: 'Synthetic payer' });
    S.included = await addExpense(S.ship, { category: 'OTHER', description: 'synthetic crating', amount: '250', treatment: 'INCLUDED_IN_SUPPLIER_PRICE' });

    assert.deepEqual(amounts(await allocate(S.freight, 'PIECES')), ['100.00', '200.00', '300.00', '800.00', '100.00', '200.00']);
    assert.deepEqual(amounts(await allocate(S.packaging, 'WEIGHT')), ['100.00', '200.00', '300.00', '400.00', '50.00', '150.00']);
    const units = await allocate(S.insurance, 'UNITS');
    assert.deepEqual(amounts(units), ['100.00', '100.00', '100.00', '200.00', '100.00', '100.00']);
    assert.deepEqual(units.lines[3].per_set, [{ amount: '100.00', sets: 2 }]);
    assert.deepEqual(amounts(await allocate(S.brokerage, 'VALUE')), ['5.00', '10.00', '15.00', '16.00', '4.00', '6.00']);
    const manual = await allocate(S.customs, 'MANUAL', { manual: { [S.items[0]]: '4', [S.items[1]]: '5' } });
    assert.equal(manual.unallocated_amount, '1.00');
    let view = await costing(S.ship);
    assert.equal(view.expenses.find((e) => e.id === S.customs.id).state, 'PARTIAL');
    assert.equal(view.summary.status, 'INCOMPLETE');
    await refused(400, 'OVER_ALLOCATED', 'POST', `/api/admin/expenses/${S.customs.id}/allocation`, { method: 'MANUAL', manual: { [S.items[0]]: '11' }, expense_version: 1, expected_run_no: 1, reason: 'x' });
    await allocate(S.customs, 'MANUAL', { manual: { [S.items[0]]: '4', [S.items[1]]: '6' } });

    view = await costing(S.ship);
    assert.equal(view.summary.status, 'RECONCILED', JSON.stringify(view.summary.warnings));
    assert.deepEqual(view.summary.totals.landed, { INR: '9200.00', USD: '66.00' });
    assert.equal(view.summary.totals.landed_usd, '181.00');
    assert.equal(view.expenses.find((e) => e.id === S.included.id).state, 'INCLUDED_IN_PRICE');
    assert.equal(view.expenses.find((e) => e.id === S.paid.id).state, 'CONTROL_TOTAL');
    await refused(409, 'NOT_ALLOCATABLE', 'POST', `/api/admin/expenses/${S.included.id}/allocation/preview`, { method: 'UNITS' });
    await refused(409, 'NOT_ALLOCATABLE', 'POST', `/api/admin/expenses/${S.paid.id}/allocation/preview`, { method: 'UNITS' });
    const history = await ok('GET', `/api/admin/expenses/${S.customs.id}/allocation/history`);
    assert.deepEqual(history.map((r) => [r.run_no, r.is_current, r.allocated_amount]), [[2, true, '10.00'], [1, false, '9.00']]);
  });

  it('a preview writes nothing, overrides are recorded, and a stale or changed preview cannot be saved', async () => {
    const count = async () => (await q('SELECT count(*)::int n FROM expense_allocation_runs'))[0].n;
    const runs = await count();
    const preview = await ok('POST', `/api/admin/expenses/${S.freight.id}/allocation/preview`, { method: 'UNITS', overrides: { [S.items[0]]: '500' } });
    assert.equal(preview.lines[0].is_override, true);
    assert.equal(preview.allocated_amount, '1700.00');
    assert.equal(await count(), runs);
    const expected = Object.fromEntries(preview.lines.map((l) => [l.shipment_item_id, l.amount]));
    const url = `/api/admin/expenses/${S.freight.id}/allocation`;
    const base = { method: 'UNITS', overrides: { [S.items[0]]: '500' }, expense_version: 1, expected_run_no: 1, expected };
    await refused(400, 'INVALID_INPUT', 'POST', url, base); // replacing an allocation needs a reason
    await refused(409, 'STALE_VERSION', 'POST', url, { ...base, expected_run_no: null, reason: 'x' });
    await refused(409, 'PREVIEW_OUT_OF_DATE', 'POST', url, { ...base, expected: { ...expected, [S.items[1]]: '0' }, reason: 'x' });
    await refused(400, 'INVALID_INPUT', 'POST', url, { ...base, expected: undefined, reason: 'x' }); // saving needs the previewed amounts
    assert.equal(await count(), runs);
  });

  it('rounding remainders are deterministic and incomplete weights are never silently used', async () => {
    const extra = await addExpense(S.ship, { category: 'OTHER', description: 'synthetic rounding', amount: '100', inr_per_usd: '83.123456' });
    const first = await ok('POST', `/api/admin/expenses/${extra.id}/allocation/preview`, { method: 'UNITS' });
    const again = await ok('POST', `/api/admin/expenses/${extra.id}/allocation/preview`, { method: 'UNITS' });
    assert.deepEqual(amounts(first), amounts(again));
    assert.equal(amounts(first).reduce((a, v) => a + Math.round(Number(v) * 100), 0), 10000);
    await allocate(extra, 'UNITS');
    let view = await costing(S.ship);
    const lineUsd = view.summary.lines.reduce((a, l) => a + Math.round(Number(l.line_total_usd) * 100), 0);
    assert.equal(lineUsd, Math.round(Number(view.summary.totals.landed_usd) * 100));
    await saveLine(S.ship, S.items[2], { packed_weight: null, weight_unit: null });
    const bad = await ok('POST', `/api/admin/expenses/${extra.id}/allocation/preview`, { method: 'WEIGHT' });
    assert.equal(bad.ok, false);
    assert.equal(bad.errors[0].code, 'MISSING_WEIGHT');
    view = await costing(S.ship);
    assert.equal(view.expenses.find((e) => e.id === S.packaging.id).state, 'STALE');
    await saveLine(S.ship, S.items[2], { packed_weight: '3', weight_unit: 'kg' });
    await refused(400, 'INVALID_INPUT', 'POST', `/api/admin/expenses/${extra.id}/void`, { version: 1 });
    await ok('POST', `/api/admin/expenses/${extra.id}/void`, { version: 1, reason: 'synthetic: entered to test rounding' });
    await refused(409, 'EXPENSE_VOID', 'PUT', `/api/admin/expenses/${extra.id}`, { version: 2, category: 'OTHER', description: 'x', amount: '1', currency: 'INR', treatment: 'SEPARATE' });
    assert.equal((await costing(S.ship)).summary.status, 'RECONCILED');
  });

  it('duplicate expenses are refused unless confirmed, and amounts and currencies are validated', async () => {
    const url = `/api/admin/shipments/${S.ship}/expenses`;
    const same = { category: 'FREIGHT', amount: '1700', currency: 'INR', treatment: 'SEPARATE', reference: `${TAG}-AWB` };
    await refused(409, 'DUPLICATE_EXPENSE', 'POST', url, same);
    for (const bad of [{ amount: '0' }, { amount: '-5' }, { amount: '1.234' }, { currency: 'EUR' }, { category: 'BRIBE' }, { treatment: null }, { payment_date: '2030-02-30' }, { inr_per_usd: '0' }]) {
      await refused(400, 'INVALID_INPUT', 'POST', url, { ...same, reference: 'other', ...bad });
    }
    const unconfirmed = await addExpense(S.ship, { ...same, treatment: 'UNCONFIRMED', confirm_duplicate: true });
    const view = await costing(S.ship);
    assert.equal(view.summary.totals.landed.INR, '9200.00'); // not counted until confirmed
    assert.ok(view.summary.warnings.some((w) => w.code === 'TREATMENT_UNCONFIRMED'));
    await ok('POST', `/api/admin/expenses/${unconfirmed.id}/void`, { version: 1, reason: 'synthetic duplicate' });
  });

  it('an allocated expense is corrected explicitly: its allocation is withdrawn with a reason, never relabelled', async () => {
    const extra = await addExpense(S.ship, { category: 'OTHER', description: 'synthetic correction case', amount: '70', inr_per_usd: '80' });
    await allocate(extra, 'UNITS');
    let view = await costing(S.ship);
    assert.equal(view.summary.totals.landed.INR, '9270.00');
    const current = view.expenses.find((e) => e.id === extra.id);
    const url = `/api/admin/expenses/${extra.id}`;
    const body = { ...current, version: current.version };
    // a change of payer or reference keeps the allocation
    const renamed = await ok('PUT', url, { ...body, paid_by: 'Synthetic payer' });
    assert.equal((await costing(S.ship)).expenses.find((e) => e.id === extra.id).state, 'ALLOCATED');
    // amount, currency, type or treatment: refused without a reason, so nothing is silently relabelled
    for (const change of [{ amount: '80' }, { currency: 'USD' }, { category: 'PACKAGING' }, { treatment: 'INCLUDED_IN_SUPPLIER_PRICE' }]) {
      await refused(409, 'ALLOCATED_EXPENSE', 'PUT', url, { ...body, version: renamed.version, ...change });
    }
    await ok('PUT', url, { ...body, version: renamed.version, currency: 'USD', amount: '1', allocation_correction_reason: 'synthetic: paid in USD, not INR' });
    view = await costing(S.ship);
    const corrected = view.expenses.find((e) => e.id === extra.id);
    assert.equal(corrected.state, 'NOT_ALLOCATED');
    assert.equal(view.summary.totals.landed.INR, '9200.00'); // the INR allocation no longer counts
    assert.equal(view.summary.totals.landed.USD, '66.00'); // and was not re-read as USD
    assert.equal(view.summary.statuses.financial, 'INCOMPLETE');
    const [run] = await ok('GET', `/api/admin/expenses/${extra.id}/allocation/history`);
    assert.deepEqual([run.is_current, run.withdrawn_reason, run.withdrawn_by, run.currency], [false, 'synthetic: paid in USD, not INR', 'admin', 'INR']);
    const trail = await ok('GET', `/api/admin/shipments/${S.ship}/invoice-audit`);
    assert.equal(trail.find((a) => a.expense_id === extra.id && a.action === 'EXPENSE_CHANGED' && a.details.allocation_withdrawn).details.allocation_withdrawn.run_no, 1);
    await ok('POST', `/api/admin/expenses/${extra.id}/void`, { version: corrected.version, reason: 'synthetic: correction case done' });
    assert.equal((await costing(S.ship)).summary.statuses.financial, 'RECONCILED');
  });

  it('receipts are checked by content and downloaded only through the authenticated route', async () => {
    const url = `/api/admin/expenses/${S.freight.id}/documents`;
    await refused(400, 'INVALID_INPUT', 'POST', url, fileForm({}, 'MZ not a document', 'receipt.pdf'));
    await refused(400, 'INVALID_INPUT', 'POST', url, fileForm({}, Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(10 * 1024 * 1024)]), 'big.pdf'));
    const doc = await ok('POST', url, fileForm({}, '%PDF-1.4 synthetic receipt', '../../etc/rece"ipt.exe'), 201);
    assert.equal(doc.mime_type, 'application/pdf');
    // no path, quote or foreign extension survives (the HTTP client sends the quote as %22)
    assert.equal(doc.filename, 'rece_22ipt.pdf');
    const got = await api('GET', `/api/admin/documents/${doc.id}/download`);
    assert.equal(got.bytes.toString(), '%PDF-1.4 synthetic receipt');
    assert.match(got.headers.get('content-disposition'), /attachment/);
    await assert.rejects(q('DELETE FROM shipment_documents WHERE id=$1', [doc.id]), /permanent records/);
  });

  it('a new draft is prefilled from the shipment with supplier costs, never website prices', async () => {
    S.draft = await ok('POST', `/api/admin/shipments/${S.ship}/invoices`, {}, 201);
    const h = S.draft.invoice.header;
    assert.equal(h.seller.name, 'Chitrakala Sanskriti');
    assert.equal(h.buyer.name, 'Sainar Ventures Group LLC');
    assert.equal(h.buyer.trade_name, 'Sainar Chitrakala Ventures');
    assert.equal(h.ship_to, null);
    assert.equal(h.consignee, null);
    assert.equal(h.importer_of_record, null);
    assert.equal(h.shipment.reference, `${TAG}-HIST`);
    assert.equal(h.shipment.carrier, 'Synthetic Carrier');
    assert.equal(S.draft.invoice.currency, 'INR');
    assert.deepEqual(S.draft.lines.map((l) => l.unit_value), ['500.00', '1000.00', '1500.00', '800.00', '400.00', '600.00']);
    assert.match(S.draft.lines[3].description, /\(set of 4 pieces\)$/);
    assert.equal(S.draft.totals.total, '5600.00');
    assert.equal(S.draft.totals.sets, 7);
    assert.equal(S.draft.totals.pieces, 17);
    assert.deepEqual(S.draft.blockers.map((b) => b.code).sort(), ['MISSING_ISSUE_DATE', 'MISSING_NUMBER']);
    assert.deepEqual([S.draft.invoice.issuer_type, S.draft.invoice.intended_use], ['BUYER_PREPARED', 'INTERNAL_RECORD']);
    assert.ok(S.draft.notices.some((n) => n.code === 'CUSTOMS_DETAILS_MISSING'));
    assert.equal(S.draft.lines.every((l) => l.hs_code === null && l.country_of_origin === null), true); // never guessed
    // a draft in another currency gets no values at all: nothing is converted or guessed
    const usd = await ok('POST', `/api/admin/shipments/${S.ship}/invoices`, { currency: 'USD', additional_reason: 'synthetic currency check' }, 201);
    assert.equal(usd.lines.every((l) => l.unit_value === null), true);
    assert.equal(usd.totals.total, null);
    // a currency change never relabels amounts: allowed only while the draft holds none
    const inr = await saveDraft(usd, { currency: 'INR' });
    assert.equal(inr.invoice.currency, 'INR');
    await refused(409, 'CURRENCY_CHANGE_WITH_AMOUNTS', 'PUT', `/api/admin/invoices/${usd.invoice.id}`,
      draftBody(inr, { currency: 'USD', lines: inr.lines.map((l, i) => (i === 0 ? { ...l, unit_value: '5' } : l)) }));
    await refused(409, 'CURRENCY_CHANGE_WITH_AMOUNTS', 'PUT', `/api/admin/invoices/${usd.invoice.id}`,
      draftBody(inr, { currency: 'USD', header: { ...inr.invoice.header, charges: { shipping: '1' } } }));
    await ok('POST', `/api/admin/invoices/${usd.invoice.id}/void`, { lock_version: inr.invoice.lock_version, reason: 'synthetic' });
    await refused(409, 'ACTIVE_INVOICE_EXISTS', 'POST', `/api/admin/shipments/${S.ship}/invoices`, {});
  });

  it('a draft can be edited; stale and concurrent saves do not overwrite each other', async () => {
    const header = { ...S.draft.invoice.header, payment_terms: 'Synthetic terms', charges: { shipping: '300', packaging: '50', insurance: null, other: null }, notes: 'Synthetic note', ship_to: { name: 'Synthetic Recipient', address_lines: ['1 Example Street'], country: 'Exampleland' } };
    const [a, b] = await Promise.all([1, 2].map((n) => api('PUT', `/api/admin/invoices/${S.draft.invoice.id}`,
      draftBody(S.draft, { header, invoice_number: `${TAG}-INV-1`, issue_date: '2030-01-20', notes: n }))));
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    await refused(409, 'STALE_VERSION', 'PUT', `/api/admin/invoices/${S.draft.invoice.id}`, draftBody(S.draft));
    S.draft = await ok('GET', `/api/admin/invoices/${S.draft.invoice.id}`);
    assert.equal(S.draft.totals.total, '5950.00');
    await refused(400, 'INVALID_INPUT', 'PUT', `/api/admin/invoices/${S.draft.invoice.id}`, draftBody(S.draft, { lines: [{ shipment_item_id: S.openItem, quantity: 1 }] }));
    await refused(400, 'INVALID_INPUT', 'PUT', `/api/admin/invoices/${S.draft.invoice.id}`, draftBody(S.draft, { issue_date: '2030-13-01' }));
    S.draft = await saveDraft(S.draft, { header: { ...S.draft.invoice.header, notes: 'ధర' } }); // Telugu: no font for it
    assert.ok(S.draft.blockers.some((x) => x.code === 'UNPRINTABLE_CHARACTERS'));
    const blocked = await refused(409, 'NOT_READY_TO_ISSUE', 'POST', `/api/admin/invoices/${S.draft.invoice.id}/issue`, { lock_version: S.draft.invoice.lock_version });
    assert.equal(blocked.blockers.length, 1);
    S.draft = await saveDraft(S.draft, { header: { ...S.draft.invoice.header, notes: 'Synthetic note' } });
    const preview = (await pdfOf(S.draft.invoice.id)).toString('latin1');
    assert.match(preview, /DRAFT \x97 NOT ISSUED/);
    assert.equal((await q('SELECT count(*)::int n FROM shipment_documents WHERE invoice_id=$1', [S.draft.invoice.id]))[0].n, 0);
  });

  it('issuing needs warnings acknowledged and produces an immutable, stored PDF', async () => {
    assert.ok(S.draft.warnings.some((w) => w.code === 'SHIPPING_ON_INVOICE_AND_EXPENSE'));
    const issueUrl = `/api/admin/invoices/${S.draft.invoice.id}/issue`;
    const acknowledged = S.draft.warnings.map((w) => w.code);
    await refused(400, 'INVALID_INPUT', 'POST', issueUrl, { lock_version: S.draft.invoice.lock_version, acknowledge_warnings: acknowledged }); // no reviewed total
    await refused(409, 'PREVIEW_OUT_OF_DATE', 'POST', issueUrl, { ...reviewed(S.draft), expected_total: '5949.99', acknowledge_warnings: acknowledged });
    await refused(409, 'PREVIEW_OUT_OF_DATE', 'POST', issueUrl, { ...reviewed(S.draft), expected_currency: 'USD', acknowledge_warnings: acknowledged });
    await refused(409, 'WARNINGS_NOT_ACKNOWLEDGED', 'POST', issueUrl, reviewed(S.draft));
    const [a, b] = await Promise.all([1, 2].map(() => api('POST', `/api/admin/invoices/${S.draft.invoice.id}/issue`,
      { ...reviewed(S.draft), acknowledge_warnings: S.draft.warnings.map((w) => w.code) })));
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    S.issued = await ok('GET', `/api/admin/invoices/${S.draft.invoice.id}`);
    assert.equal(S.issued.invoice.status, 'ISSUED');
    assert.equal(S.issued.documents.length, 1);
    S.pdf = await pdfOf(S.issued.invoice.id);
    assert.equal(crypto.createHash('sha256').update(S.pdf).digest('hex'), S.issued.documents[0].sha256);
    const text = S.pdf.toString('latin1');
    assert.equal(text.startsWith('%PDF-1.4'), true);
    for (const part of [`${TAG}-INV-1`, '5,950.00', 'COMMERCIAL INVOICE', 'BUYER-PREPARED RECORD - NOT ISSUED BY THE SELLER', 'not a customs or shipping document', 'Chitrakala Sanskriti', 'Synthetic Recipient', 'Physical pieces: 17', 'does not by itself amend any customs filing']) {
      assert.ok(text.includes(part), `PDF is missing ${part}`);
    }
    assert.ok(!text.includes('DRAFT'));
    await refused(409, 'NOT_DRAFT', 'PUT', `/api/admin/invoices/${S.issued.invoice.id}`, draftBody(S.issued));
    await refused(409, 'NOT_DRAFT', 'POST', `/api/admin/invoices/${S.issued.invoice.id}/issue`, { lock_version: S.issued.invoice.lock_version });
    const id = S.issued.invoice.id;
    await assert.rejects(q("UPDATE shipment_invoices SET total_amount = 1 WHERE id=$1", [id]), /cannot be changed/);
    await assert.rejects(q("UPDATE shipment_invoices SET issuer_type = 'SUPPLIER_AUTHORIZED' WHERE id=$1", [id]), /cannot be changed/);
    await assert.rejects(q("UPDATE shipment_invoices SET status = 'DRAFT' WHERE id=$1", [id]), /not allowed/);
    await assert.rejects(q('DELETE FROM shipment_invoices WHERE id=$1', [id]), /never deleted/);
    await assert.rejects(q('UPDATE shipment_invoice_lines SET unit_value = 1 WHERE invoice_id=$1', [id]), /cannot be changed/);
    await assert.rejects(q('DELETE FROM shipment_invoice_lines WHERE invoice_id=$1', [id]), /cannot be changed/);
    await assert.rejects(q('DELETE FROM shipment_invoicing_audit'), /permanent records/);
  });

  it('later cost changes never rewrite an issued invoice', async () => {
    await saveLine(S.ship, S.items[0], { purchase_unit_cost: '9999' });
    const now = await ok('GET', `/api/admin/invoices/${S.issued.invoice.id}`);
    assert.equal(now.lines[0].unit_value, '500.00');
    assert.equal(now.totals.total, '5950.00');
    assert.deepEqual(await pdfOf(S.issued.invoice.id), S.pdf);
    await saveLine(S.ship, S.items[0], { purchase_unit_cost: '500' });
  });

  it('a correction is a new linked revision; the original and its PDF are kept', async () => {
    const url = `/api/admin/invoices/${S.issued.invoice.id}/revise`;
    const lock = { lock_version: S.issued.invoice.lock_version };
    await refused(400, 'INVALID_INPUT', 'POST', url, { ...lock, revision_type: 'INTERNAL_CORRECTION' });
    await refused(400, 'INVALID_INPUT', 'POST', url, { ...lock, reason: 'x' });
    let rev = await ok('POST', url, { ...lock, revision_type: 'SUPPLIER_AMENDMENT', reason: 'synthetic: freight line corrected' }, 201);
    assert.equal(rev.invoice.revision, 1);
    assert.equal(rev.invoice.series_id, S.issued.invoice.series_id);
    assert.equal(rev.invoice.invoice_number, `${TAG}-INV-1`);
    await refused(409, 'DRAFT_EXISTS', 'POST', url, { ...lock, revision_type: 'INTERNAL_CORRECTION', reason: 'again' });
    await refused(409, 'DRAFT_EXISTS', 'POST', `/api/admin/invoices/${S.issued.invoice.id}/void`, { ...lock, reason: 'x' });
    rev = await saveDraft(rev, { issue_date: '2030-01-25' });
    assert.ok(rev.blockers.some((b) => b.code === 'MISSING_SUPPLIER_APPROVAL'));
    rev = await saveDraft(rev, { revision_type: 'INTERNAL_CORRECTION', header: { ...rev.invoice.header, charges: { shipping: null, packaging: '50' } } });
    await issue(rev);
    const original = await ok('GET', `/api/admin/invoices/${S.issued.invoice.id}`);
    assert.equal(original.invoice.status, 'SUPERSEDED');
    assert.equal(original.totals.total, '5950.00');
    assert.deepEqual(await pdfOf(S.issued.invoice.id), S.pdf);
    S.revision = await ok('GET', `/api/admin/invoices/${rev.invoice.id}`);
    assert.equal(S.revision.invoice.status, 'ISSUED');
    assert.equal(S.revision.totals.total, '5650.00');
    const text = (await pdfOf(rev.invoice.id)).toString('latin1');
    assert.ok(text.includes('This is not a supplier-issued amendment.'));
    assert.deepEqual(S.revision.versions.map((v) => [v.revision, v.status]), [[0, 'SUPERSEDED'], [1, 'ISSUED']]);
    await refused(409, 'NOT_ISSUED', 'POST', url, { lock_version: original.invoice.lock_version, revision_type: 'INTERNAL_CORRECTION', reason: 'x' });
    await refused(409, 'CANNOT_VOID', 'POST', `/api/admin/invoices/${S.issued.invoice.id}/void`, { lock_version: original.invoice.lock_version, reason: 'x' });
  });

  it('voiding needs a reason, keeps the document and never frees the number', async () => {
    const url = `/api/admin/invoices/${S.revision.invoice.id}/void`;
    await refused(400, 'INVALID_INPUT', 'POST', url, { lock_version: S.revision.invoice.lock_version });
    const pdf = await pdfOf(S.revision.invoice.id);
    const done = await ok('POST', url, { lock_version: S.revision.invoice.lock_version, reason: 'synthetic void' });
    assert.equal(done.invoice.status, 'VOID');
    assert.deepEqual(await pdfOf(S.revision.invoice.id), pdf);
    await refused(409, 'CANNOT_VOID', 'POST', url, { lock_version: done.invoice.lock_version, reason: 'x' });
    let next = await ok('POST', `/api/admin/shipments/${S.ship}/invoices`, {}, 201);
    next = await saveDraft(next, { invoice_number: ` ${TAG.toLowerCase()}-inv-1 `, issue_date: '2030-02-01' });
    assert.ok(next.blockers.some((b) => b.code === 'NUMBER_IN_USE'));
    await refused(409, 'NOT_READY_TO_ISSUE', 'POST', `/api/admin/invoices/${next.invoice.id}/issue`, { lock_version: next.invoice.lock_version });
    await ok('POST', `/api/admin/invoices/${next.invoice.id}/void`, { lock_version: next.invoice.lock_version, reason: 'synthetic' });
    await refused(409, 'NO_DOCUMENT', 'GET', `/api/admin/invoices/${next.invoice.id}/preview.pdf`);

    // The invoice has no valid version now; voiding the revision did not bring back revision 0.
    const original = await ok('GET', `/api/admin/invoices/${S.issued.invoice.id}`);
    assert.deepEqual(original.versions.map((v) => [v.revision, v.status]), [[0, 'SUPERSEDED'], [1, 'VOID']]);
    const trail = await ok('GET', `/api/admin/shipments/${S.ship}/invoice-audit`);
    assert.equal(trail.find((a) => a.invoice_id === S.revision.invoice.id && a.action === 'VOIDED').details.series_has_valid_version, false);
    // Only its latest version can be revised; the correction keeps the number, with the next revision number.
    await refused(409, 'NOT_ISSUED', 'POST', `/api/admin/invoices/${S.issued.invoice.id}/revise`, { lock_version: original.invoice.lock_version, revision_type: 'INTERNAL_CORRECTION', reason: 'x' });
    let rev2 = await ok('POST', `/api/admin/invoices/${S.revision.invoice.id}/revise`, { lock_version: done.invoice.lock_version, revision_type: 'INTERNAL_CORRECTION', reason: 'synthetic: re-issue after the void' }, 201);
    assert.deepEqual([rev2.invoice.revision, rev2.invoice.invoice_number, rev2.invoice.issuer_type], [2, `${TAG}-INV-1`, 'BUYER_PREPARED']);
    await refused(409, 'REVISION_NUMBER_FIXED', 'PUT', `/api/admin/invoices/${rev2.invoice.id}`, draftBody(rev2, { invoice_number: `${TAG}-INV-OTHER` }));
    rev2 = await saveDraft(rev2, { issue_date: '2030-02-05' });
    await issue(rev2);
    const series = await ok('GET', `/api/admin/invoices/${rev2.invoice.id}`);
    assert.deepEqual(series.versions.map((v) => [v.revision, v.status]), [[0, 'SUPERSEDED'], [1, 'VOID'], [2, 'ISSUED']]);
    assert.deepEqual(await pdfOf(S.revision.invoice.id), pdf); // the voided version's PDF is unchanged
    await ok('POST', `/api/admin/invoices/${rev2.invoice.id}/void`, { lock_version: series.invoice.lock_version, reason: 'synthetic: end of the number policy check' });
  });

  it('two requests at once create only one invoice', async () => {
    const [a, b] = await Promise.all([1, 2].map(() => api('POST', `/api/admin/shipments/${S.open}/invoices`, {})));
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal((await q('SELECT count(*)::int n FROM shipment_invoices WHERE shipment_id=$1', [S.open]))[0].n, 1);
  });

  it('historical shipment with unestablished grouping: an aggregated draft with marked open points, shipment untouched', async () => {
    let draft = await ok('POST', `/api/admin/shipments/${S.unknown}/invoices`, {}, 201);
    assert.equal(draft.lines.every((l) => l.unresolved && l.components_per_set === null && l.unit_value === null), true);
    const header = { ...draft.invoice.header, shipment: { ...draft.invoice.header.shipment, tracking: 'SYN-AWB-1', shipment_date: '2029-11-04' } };
    draft = await saveDraft(draft, {
      header, invoice_number: `${TAG}-HIST-1`, issue_date: '2030-03-01',
      lines: [{ description: 'Artworks, grouping to be confirmed', total_components: 8, unresolved: true, unresolved_note: 'number of sets not yet verified' }],
    });
    assert.equal(draft.totals.pieces, 8);
    assert.equal(draft.totals.sets, null);
    assert.equal(draft.totals.total, null);
    const codes = draft.blockers.map((b) => b.code);
    assert.ok(codes.includes('LINE_INCOMPLETE') && codes.includes('LINE_UNRESOLVED'));
    assert.match((await pdfOf(draft.invoice.id)).toString('latin1'), /UNRESOLVED: number of sets not yet verified/);
    const record = (await q('SELECT status, tracking_number, shipped_date FROM shipments WHERE id=$1', [S.unknown]))[0];
    assert.equal(record.status, 'CLOSED');
    assert.equal(record.tracking_number, null);
    S.unknownDraft = draft;
  });

  it('historical courier case (synthetic): parcels, declared merchandise, verified pieces and saleable sets stay apart', async () => {
    for (let i = 0; i < 7; i += 1) await saveLine(S.courier, S.courierItems[i], { components_per_set: S.courierPieces[i], purchase_unit_cost: '100' });
    const url = `/api/admin/shipments/${S.courier}/costing/settings`;
    await refused(400, 'INVALID_INPUT', 'PUT', url, { version: null, components_verified: true, gross_weight: '12.5' }); // a weight needs its unit
    await ok('PUT', url, { version: null, package_count: 1, gross_weight: '12.5', gross_weight_unit: 'kg', declared_merchandise_quantity: 8, declared_quantity_source: 'synthetic courier proforma', components_verified: true, quantity_exception_note: 'synthetic: to be reviewed by the owner' });
    let view = await costing(S.courier);
    const qn = view.summary.quantities;
    assert.deepEqual([qn.package_count, qn.declared_merchandise_quantity, qn.components, qn.saleable_sets, qn.components_verified], [1, 8, 11, 7, true]);
    assert.equal(view.summary.statuses.quantities, 'EXCEPTION'); // a documentation exception ...
    assert.equal(view.summary.status, 'INCOMPLETE');
    assert.match(view.summary.warnings.find((w) => w.code === 'DECLARED_QUANTITY_DIFFERS').message, /not treated as missing inventory/);
    assert.equal(view.costing.quantity_exception_note, 'synthetic: to be reviewed by the owner');
    // ... never missing inventory: the 7 units, their statuses and the closed shipment are as they were
    assert.deepEqual(await q('SELECT status, count(*)::int n FROM physical_inventory WHERE shipment_id=$1 GROUP BY status', [S.courier]), [{ status: 'RECEIVED', n: 7 }]);
    assert.equal((await q('SELECT status FROM shipments WHERE id=$1', [S.courier]))[0].status, 'CLOSED');
    // verification lapses if a piece count is changed afterwards
    await saveLine(S.courier, S.courierItems[6], { components_per_set: 2 });
    view = await costing(S.courier);
    assert.deepEqual([view.costing.components_verified, view.summary.statuses.quantities], [false, 'INCOMPLETE']);
    await saveLine(S.courier, S.courierItems[6], { components_per_set: 1 });
    assert.equal((await costing(S.courier)).costing.components_verified, true); // the same verified basis again

    // the invoice: buyer-prepared by default; customs use needs the supplier's authorization and complete details
    let draft = await ok('POST', `/api/admin/shipments/${S.courier}/invoices`, {}, 201);
    assert.deepEqual([draft.invoice.header.packages, draft.invoice.header.gross_weight, draft.invoice.header.gross_weight_unit], [1, '12.5', 'kg']);
    draft = await saveDraft(draft, { invoice_number: `${TAG}-COURIER-1`, issue_date: '2030-04-01', intended_use: 'CUSTOMS' });
    assert.ok(draft.warnings.some((w) => w.code === 'DECLARED_QUANTITY_DIFFERS'));
    assert.deepEqual(draft.blockers.map((b) => b.code).sort(), ['CUSTOMS_DETAILS_MISSING', 'CUSTOMS_NEEDS_SUPPLIER_AUTHORIZATION']);
    await assert.rejects(q("UPDATE shipment_invoices SET status = 'ISSUED' WHERE id=$1", [draft.invoice.id]), /ck_si_customs_needs_supplier/);
    draft = await saveDraft(draft, { issuer_type: 'SUPPLIER_AUTHORIZED' });
    assert.ok(draft.blockers.some((b) => b.code === 'MISSING_SUPPLIER_AUTHORIZATION'));
    await refused(400, 'INVALID_INPUT', 'PUT', `/api/admin/invoices/${draft.invoice.id}`, draftBody(draft, { lines: draft.lines.map((l) => ({ ...l, hs_code: 'wall art' })) }));
    draft = await saveDraft(draft, {
      supplier_approval_reference: 'SYN-SUPPLIER-APPROVAL-1',
      header: { ...draft.invoice.header, incoterms: 'DAP', incoterms_place: 'Synthetic City' },
      lines: draft.lines.map((l) => ({ ...l, hs_code: '9701.10', country_of_origin: 'India' })),
    });
    assert.deepEqual(draft.blockers, []);
    assert.deepEqual(draft.notices, []);
    await issue(draft);
    const text = (await pdfOf(draft.invoice.id)).toString('latin1');
    for (const part of ["Issued with the seller's authorization. Authorization reference: SYN-SUPPLIER-APPROVAL-1.", 'HS 9701.10', 'Origin: India', 'Shipping packages:', 'Physical pieces: 11']) {
      assert.ok(text.includes(part), part);
    }
    assert.ok(!text.includes('BUYER-PREPARED'));
  });

  it('an existing external invoice can be attached and cannot be edited', async () => {
    const url = `/api/admin/shipments/${S.unknown}/invoices/external`;
    const fields = { invoice_number: `${TAG}-EXT-1`, issue_date: '2029-11-03', currency: 'INR', total_amount: '1234.50', additional_reason: 'supplier paper invoice (synthetic)', issuer_type: 'SUPPLIER_AUTHORIZED' };
    await refused(409, 'ACTIVE_INVOICE_EXISTS', 'POST', url, fileForm({ ...fields, additional_reason: '' }, '%PDF-1.4 x', 'a.pdf'));
    await refused(400, 'INVALID_INPUT', 'POST', url, fileForm(fields, 'plain text', 'a.pdf'));
    await refused(400, 'INVALID_INPUT', 'POST', url, fileForm({ ...fields, invoice_number: '' }, '%PDF-1.4 x', 'a.pdf'));
    await refused(400, 'INVALID_INPUT', 'POST', url, fileForm({ ...fields, issuer_type: '' }, '%PDF-1.4 x', 'a.pdf')); // who issued it must be stated
    const view = await ok('POST', url, fileForm(fields, '%PDF-1.4 synthetic external', 'supplier invoice.pdf'), 201);
    assert.equal(view.invoice.source, 'EXTERNAL');
    assert.equal(view.invoice.status, 'ISSUED');
    assert.equal(view.invoice.issuer_type, 'SUPPLIER_AUTHORIZED');
    assert.equal((await pdfOf(view.invoice.id)).toString(), '%PDF-1.4 synthetic external');
    await refused(409, 'NOT_DRAFT', 'PUT', `/api/admin/invoices/${view.invoice.id}`, { lock_version: 1, header: {}, lines: [] });
    await refused(409, 'EXTERNAL_INVOICE', 'POST', `/api/admin/invoices/${view.invoice.id}/revise`, { lock_version: 1, revision_type: 'INTERNAL_CORRECTION', reason: 'x' });
    const list = await ok('GET', `/api/admin/shipments/${S.unknown}/invoices`);
    assert.deepEqual(list.map((i) => [i.source, i.status, i.documents.length]), [['GENERATED', 'DRAFT', 0], ['EXTERNAL', 'ISSUED', 1]]);
  });

  it('cancelled shipments take no new invoice; unknown records are 404', async () => {
    await refused(409, 'SHIPMENT_CANCELLED', 'POST', `/api/admin/shipments/${S.cancelled}/invoices`, {});
    await refused(404, 'SHIPMENT_NOT_FOUND', 'GET', '/api/admin/shipments/999999/costing');
    await refused(404, 'INVOICE_NOT_FOUND', 'GET', '/api/admin/invoices/999999');
    await refused(400, 'INVALID_INPUT', 'GET', '/api/admin/invoices/abc');
  });

  it('configured business details prefill new drafts, with a version check', async () => {
    const first = await ok('GET', '/api/admin/invoice-settings');
    const data = { seller: { name: 'Chitrakala Sanskriti', address_lines: ['Synthetic Studio Road'], country: 'India' }, ship_to: { name: 'Synthetic Recipient' }, payment_terms: 'Synthetic default terms', signatory: { name: 'Synthetic Signer', title: 'Partner' } };
    const saved = await ok('PUT', '/api/admin/invoice-settings', { version: first.version, data });
    await refused(409, 'STALE_VERSION', 'PUT', '/api/admin/invoice-settings', { version: first.version, data });
    const draft = await ok('POST', `/api/admin/shipments/${S.ship}/invoices`, {}, 201);
    assert.deepEqual(draft.invoice.header.seller.address_lines, ['Synthetic Studio Road']);
    assert.equal(draft.invoice.header.ship_to.name, 'Synthetic Recipient');
    assert.equal(draft.invoice.header.payment_terms, 'Synthetic default terms');
    assert.equal(saved.data.signatory.name, 'Synthetic Signer');
  });

  it('every action is in the audit trail with the admin who did it', async () => {
    const trail = await ok('GET', `/api/admin/shipments/${S.ship}/invoice-audit`);
    const actions = new Set(trail.map((r) => r.action));
    for (const a of ['LINE_DETAILS_SAVED', 'COSTING_SETTINGS_SAVED', 'EXPENSE_ADDED', 'EXPENSE_VOIDED', 'ALLOCATION_SAVED', 'RECEIPT_ATTACHED', 'DRAFT_CREATED', 'DRAFT_SAVED', 'ISSUED', 'REVISION_STARTED', 'VOIDED']) assert.ok(actions.has(a), a);
    assert.ok(trail.every((r) => r.actor === 'admin'));
  });

  it('supplier costs are not visible on any public endpoint', async () => {
    for (const url of ['/api/artworks', `/api/artworks/${S.single.id}`, '/api/categories']) {
      const r = await call(main.base, null, 'GET', url);
      assert.equal(r.status, 200, url);
      assert.doesNotMatch(JSON.stringify(r.body), /purchase|landed|invoice|supplier/i, url);
    }
  });

  it('NOTHING outside invoicing changed: shipments, units, movements, inquiries, reservations and prices', async () => {
    const now = await fingerprint();
    if (process.env.ARCH_INV11_FINGERPRINT_FILE) {
      fs.writeFileSync(process.env.ARCH_INV11_FINGERPRINT_FILE, JSON.stringify({ database: BASE_DB, format: 'rows:md5', before: S.before, after: now }, null, 2));
    }
    assert.deepEqual(now, S.before);
  });

  it('an issued PDF is still the original after the artwork it describes is renamed', async () => {
    await ok('PUT', `/api/artworks/${S.single.id}`, { title: `${TAG} Renamed afterwards` });
    assert.deepEqual(await pdfOf(S.issued.invoice.id), S.pdf);
    assert.match((await ok('GET', `/api/admin/invoices/${S.issued.invoice.id}`)).lines[0].description, /Single piece$/);
  });

  it('removing a line from a DRAFT shipment still works and takes only its cost attributes with it', async () => {
    await saveLine(S.open, S.openItem, { components_per_set: 3, purchase_unit_cost: '100' });
    const expense = await addExpense(S.open, { category: 'FREIGHT', amount: '90' });
    await allocate(expense, 'PIECES');
    await ok('DELETE', `/api/admin/shipments/${S.open}/items/${S.openItem}`);
    assert.equal((await q('SELECT count(*)::int n FROM shipment_line_details WHERE shipment_item_id=$1', [S.openItem]))[0].n, 0);
    const view = await costing(S.open);
    assert.equal(view.lines.length, 0);
    assert.equal(view.expenses[0].state, 'STALE');
    assert.equal((await q('SELECT count(*)::int n FROM expense_allocation_lines WHERE shipment_item_id=$1', [S.openItem]))[0].n, 1); // history kept
  });
});

describe('ARCH-INV-11 migration: the site works without it; rollback and re-apply are clean', () => {
  const name = `${BASE_DB}_m_inv11`;
  const url = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${name}`; return u.toString(); })();
  const builder = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
  const runBuilder = (args) => spawnSync(process.execPath, [builder, ...args], { env: { ...process.env, DATABASE_URL: url }, encoding: 'utf8', timeout: 120000 });
  const sql = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  let db; let server; let bearer; let dir; let without; let shipment;
  const schemaNow = async () => { const c = await db.connect(); try { return await snapshot(c); } finally { c.release(); } };
  const restart = async () => { if (server) server.stop(); server = await startServer(url); bearer = await login(server); };
  const get = (u) => call(server.base, bearer, 'GET', u);

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv11-'));
    const manifest = JSON.parse(sql('.github/ci/db/schema-build.json'));
    manifest.profiles = { without_inv11: { exclude: [MIGRATION, 'server/dbMigration/migrate_arch_inv11_draft_void.sql'] } };
    const file = path.join(dir, 'schema-build.json');
    fs.writeFileSync(file, JSON.stringify(manifest));
    const r = runBuilder(['--profile', 'without_inv11', '--manifest', file]);
    assert.equal(r.status, 0, r.stderr);
    db = new Pool({ connectionString: url, max: 2 });
    without = await schemaNow();
    await restart();
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(r.status, 0, r.stderr);
  });

  it('without the migration: invoicing answers 503 and shipments work as before', async () => {
    const created = await call(server.base, bearer, 'POST', '/api/admin/shipments', { reference_number: `${TAG}-NOMIG` });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    shipment = created.body.id;
    assert.equal((await get(`/api/admin/shipments/${shipment}`)).status, 200);
    for (const u of [`/api/admin/shipments/${shipment}/costing`, `/api/admin/shipments/${shipment}/invoices`, '/api/admin/invoice-settings']) {
      const r = await get(u);
      assert.equal(r.status, 503, u);
      assert.equal(r.body.code, 'INVOICING_NOT_AVAILABLE');
    }
    assert.equal((await call(server.base, null, 'GET', `/api/admin/shipments/${shipment}/costing`)).status, 401);
  });

  it('apply, use, roll back to exactly the earlier schema, and re-apply', async () => {
    await db.query(sql(MIGRATION));
    await db.query(sql(MIGRATION)); // idempotent
    await restart();
    assert.equal((await get(`/api/admin/shipments/${shipment}/costing`)).status, 200);
    const shipmentsBefore = (await db.query('SELECT * FROM shipments ORDER BY id')).rows;
    await db.query(sql(ROLLBACK));
    const d = compare(await schemaNow(), without);
    assert.ok(d.same, JSON.stringify(d));
    assert.deepEqual((await db.query('SELECT * FROM shipments ORDER BY id')).rows, shipmentsBefore);
    await restart();
    assert.equal((await get(`/api/admin/shipments/${shipment}/costing`)).status, 503);
    assert.equal((await get(`/api/admin/shipments/${shipment}`)).status, 200);
    await db.query(sql(MIGRATION));
    await restart();
    assert.equal((await get(`/api/admin/shipments/${shipment}/costing`)).status, 200);
  });
});
