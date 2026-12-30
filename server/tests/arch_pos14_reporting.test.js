'use strict';
// ARCH-POS-14: unknown processing fees and write-off costs (F-01, F-02, W-07), cancelled-shipment recoveries across
// periods (F-04) and repeated deposit warnings (F-05), as Profit, Books and the reconciliation file report them.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos14_reporting.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). The suite works in its own database
// named <that name>_g_pos14 and drops it. Every figure is invented.
//
// The tests run in order and share one set of records, as the real books would. With POS14_CAPTURE set to a folder, each
// state's report, books and file are also written there.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const BASE_DB = require('./helpers/dbTargetSafety').assertScratchDatabase();
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const PROFILE = process.env.CHITRAKALA_SCHEMA_PROFILE;
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const NAME = `${BASE_DB}_g_pos14`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const OWNER = { username: 'pos14books', password: crypto.randomBytes(12).toString('hex') };

let db; let server; let token; let venue; let today;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos14-books-${next()}`;
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const cents = (v) => Math.round(Number(v) * 100);

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
async function startServer() {
  const port = await freePort();
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: URL_, PORT: String(port), JWT_SECRET: JWT, NODE_ENV: 'test', POS_RECORDING: 'on', ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) };
  const child = spawn(process.execPath, ['server.js'], { cwd: SERVER, env });
  let log = '';
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`backend did not start: ${log.slice(-400)}`)), 40000);
    child.stdout.on('data', (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } });
    child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error(`backend exited ${c}: ${log.slice(-400)}`)); });
  });
  child.removeAllListeners('exit');
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

async function send(method, url, body, auth = token) {
  const headers = auth ? { Authorization: `Bearer ${auth}` } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(server.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text };
}
// Money actions carry what the screen showed.
async function api(method, url, body) {
  const sale = /^\/api\/sales\/(\d+)\/(payments|returns|forfeit)$/.exec(url);
  const payment = /^\/api\/payments\/(\d+)\/refund$/.exec(url);
  if (method === 'POST' && (sale || payment)) {
    const id = sale ? sale[1] : (await one('SELECT sale_id FROM payments WHERE id = $1', [payment[1]])).sale_id;
    body = { entries_seen: (await send('GET', `/api/sales/${id}`)).body.entry_count, ...body };
  }
  return send(method, url, body);
}
const ok = async (method, url, body, status = 200) => {
  const r = await api(method, url, body);
  assert.equal(r.status, status, `${method} ${url} ${r.text.slice(0, 700)}`);
  return r.body;
};
const F = '/api/admin/finance';

// ─── dates ──────────────────────────────────────────────────────────────
const monthEnd = (day) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).toISOString().slice(0, 10);
const thisMonth = () => ({ from: `${today.slice(0, 7)}-01`, to: monthEnd(today) });
const range = (from, to) => ({ from, to });

// ─── what the three places say ──────────────────────────────────────────
const csvRows = (text) => {
  const lines = text.replace(/^﻿/, '').trim().split('\r\n').map((l) => [...l.matchAll(/("((?:[^"]|"")*)"|)(,|$)/g)].slice(0, -1).map((m) => (m[2] || '').replace(/""/g, '"')));
  const [head, ...rows] = lines;
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
};
const report = (p) => ok('GET', `${F}/report?from=${p.from}&to=${p.to}`);
const books = (p) => ok('GET', `${F}/books?from=${p.from}&to=${p.to}&basis=ACCRUAL`);
async function file(p) {
  const r = await send('GET', `${F}/export/reconciliation?from=${p.from}&to=${p.to}&basis=ACCRUAL`);
  assert.equal(r.status, 200, r.text.slice(0, 500));
  return csvRows(r.text);
}
const inFile = (rows, item, section = 'PROFIT') => rows.filter((x) => x.section === section && x.item === item).map((x) => x.amount);
async function state(name, p) {
  const all = { report: await report(p), books: await books(p), file: await file(p) };
  if (process.env.POS14_CAPTURE) {
    fs.mkdirSync(process.env.POS14_CAPTURE, { recursive: true });
    fs.writeFileSync(path.join(process.env.POS14_CAPTURE, `${name}.json`), JSON.stringify({ period: p, ...all }, null, 1));
  }
  return all;
}

// ─── synthetic stock and sales ──────────────────────────────────────────
const custom = (price) => ({ line_type: 'CUSTOM', title: 'Synthetic commission', unit_price: price, quantity: 1 });
async function hold(price) {
  const made = await ok('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: venue, lines: [custom(price)] }, 201);
  return ok('POST', `/api/sales/${made.id}/hold`, {});
}
async function pay(sale, extra) {
  const made = await ok('POST', `/api/sales/${sale.id}/payments`, { client_request_id: requestId(), method: 'CASH', amount: sale.total, ...extra }, 201);
  const payment = made.payments.at(-1);
  await ok('POST', `/api/payments/${payment.id}/verify`, {});
  return payment;
}
async function sell(price, extra) {
  const held = await hold(price);
  const payment = await pay(held, extra);
  return { sale: await ok('POST', `/api/sales/${held.id}/complete`, {}), payment };
}
const setFee = (payment, fee_actual) => ok('PUT', `/api/admin/payments/${payment.id}/fees`, { fee_actual });
const rate = (method, percent, extra = {}) => ok('POST', '/api/admin/payments/fee-rates', { method, percent, fixed_amount: '0', effective_from: '2020-01-01', source_note: 'Synthetic rate', ...extra }, 201);

async function mkArtwork(title) {
  const id = `pos14g-art-${next()}`;
  await q('INSERT INTO artworks (id, title, category, price, price_usd) VALUES ($1, $2, $3, 5000, 100)', [id, title, 'warli-art']);
  return { id, title };
}
async function mkShipment(reference, art, quantity) {
  const id = (await ok('POST', '/api/admin/shipments', { reference_number: reference, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' }, 201)).id;
  await ok('POST', `/api/admin/shipments/${id}/items`, { artwork_id: art.id, quantity }, 201);
  return id;
}
// Pieces that are on no shipment, so each takes its own recorded cost.
async function damagedPieces(art, n) {
  const ids = [];
  for (let i = 0; i < n; i += 1) ids.push((await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'DAMAGED') RETURNING id", [art.id])).id);
  return ids;
}
const unitCost = (unit, amount) => ok('POST', `${F}/costs/units/${unit}`, { client_request_id: requestId(), expected_version: 0, status: 'COMPLETE', amount, currency: 'USD', reason: 'Synthetic: cost' }, 201);
const writeOff = (unit) => ok('POST', `${F}/write-offs`, { client_request_id: requestId(), unit_id: unit, written_off_on: today, reason: 'Synthetic: torn beyond repair' }, 201);
const asMistake = (entry) => ok('POST', `${F}/write-offs/${entry.id}/reverse`, { reason: 'Synthetic: entered by mistake', kind: 'MISTAKE' }, 201);

const S = {};

describe('ARCH-POS-14: financial reporting', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 8 });
    db.on('error', () => {});
    await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', ['pos14-books', OWNER.username, await bcrypt.hash(OWNER.password, 10), 'admin']);
    ({ today } = await one("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today"));
    server = await startServer();
    token = (await send('POST', '/api/auth/login', OWNER, null)).body.token;
    assert.ok(token);
    const place = await ok('POST', '/api/admin/tax/locations', { name: 'Synthetic venue', kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests' }, 201);
    await ok('POST', `/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented' }, 201);
    venue = place.id;
    await ok('POST', '/api/sales/activation', { confirm: true, note: 'Synthetic: rates verified' }, 201);
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  // ── F-01, F-02: the five states ─────────────────────────────────────────
  it('no payments and no write-offs: nothing to count, and said as that', async () => {
    const x = await state('01-nothing', thisMonth());
    assert.equal(x.report.operating.fee_entries, 0);
    assert.deepEqual([x.books.profit_scope.fee_entries, x.books.profit_scope.losses_with_cost, x.books.profit_scope.losses_without_cost], [0, 0, 0]);
    assert.deepEqual([...inFile(x.file, 'processing_fees'), ...inFile(x.file, 'inventory_losses')], ['0.00', '0.00']);
  });

  it('18 payments and 2 refunds with no fee: unknown in Profit, Books and the file, never zero', async () => {
    S.sales = [];
    for (let i = 0; i < 18; i += 1) S.sales.push(await sell('10.00', i % 2 ? { method: 'ZELLE', reference: `SYN-Z-${i}` } : {}));
    for (const { sale, payment } of S.sales.slice(0, 2)) {
      const line = await one('SELECT id FROM sale_lines WHERE sale_id = $1', [sale.id]);
      await ok('POST', `/api/sales/${sale.id}/returns`, { client_request_id: requestId(), reason: 'Synthetic: brought back', items: [{ line_id: line.id, quantity: 1 }] }, 201);
      await ok('POST', `/api/payments/${payment.id}/refund`, { client_request_id: requestId(), method: payment.method, amount: payment.amount, reason: 'Synthetic refund',
        ...(payment.method === 'ZELLE' ? { reference: `SYN-ZR-${sale.id}` } : {}) }, 201);
    }
    const x = await state('02-all-unknown', thisMonth());
    const o = x.report.operating;
    assert.deepEqual([o.fee_entries, o.payments_without_fee.length, o.payments_with_known_fee], [20, 20, 0]);
    assert.equal(o.payments_without_fee.filter((p) => p.kind === 'REFUND').length, 2);
    assert.equal(x.report.status, 'PROVISIONAL');
    assert.ok(x.report.reasons.includes('Processing fees are unknown for 18 cash or Zelle payments and 2 refunds.'), x.report.reasons.join(' | '));
    const s = x.books.profit_scope;
    assert.deepEqual([s.fee_entries, s.payments_with_known_fee, s.refunds_without_fee, x.books.profit.payments_without_fee], [20, 0, 2, 20]);
    assert.equal(x.books.status, 'PROVISIONAL');
    assert.deepEqual([...inFile(x.file, 'processing_fees'), ...inFile(x.file, 'processing_fees_estimated')], ['UNKNOWN', 'UNKNOWN']);
    assert.deepEqual(inFile(x.file, 'payments_without_fee'), ['20']);
    assert.equal(x.file[0].figures_status, 'PROVISIONAL');
  });

  it('one fee known and the rest unknown: the known part is kept and the missing ones are counted', async () => {
    await setFee(S.sales[2].payment, '1.60');
    const x = await state('03-partly-known', thisMonth());
    assert.deepEqual([x.report.operating.processing_fees, x.report.operating.payments_with_known_fee, x.report.operating.payments_without_fee.length], ['1.60', 1, 19]);
    assert.equal(x.books.profit.processing_fees, '1.60');
    assert.equal(x.books.profit_scope.payments_with_known_fee, 1);
    assert.deepEqual([...inFile(x.file, 'processing_fees'), ...inFile(x.file, 'processing_fees_estimated'), ...inFile(x.file, 'payments_without_fee')], ['1.60', '0.00', '19']);
    assert.ok(x.report.reasons.includes('Processing fees are unknown for 17 cash or Zelle payments and 2 refunds.'), x.report.reasons.join(' | '));
  });

  it('a fee estimated as nothing is an estimate, not a confirmed zero', async () => {
    await setFee(S.sales[2].payment, '0.00');
    const others = await q("SELECT id FROM payments WHERE status <> 'VOID' AND fee_amount IS NULL ORDER BY id");
    for (const { id } of others) await ok('PUT', `/api/admin/payments/${id}/fees`, { fee_estimated: '0' });
    const x = await state('03b-estimated-zero', thisMonth());
    assert.deepEqual([x.report.operating.processing_fees, x.report.operating.payments_without_fee.length, x.report.operating.payments_with_estimated_fee], ['0.00', 0, others.length]);
    assert.equal(x.books.profit_scope.payments_with_estimated_fee, others.length);
    assert.ok(x.report.reasons.includes('Some processing fees are estimates.'));
    assert.equal(x.report.operating.fees_charged, false); // nothing was charged or credited
    await q('UPDATE payments SET fee_estimated = NULL');
  });

  it('every fee confirmed as zero: zero, with nothing missing', async () => {
    await setFee(S.sales[2].payment, '0.00');
    await rate('CASH', '0');
    await rate('ZELLE', '0');
    const x = await state('04-confirmed-zero', thisMonth());
    assert.deepEqual([x.report.operating.fee_entries, x.report.operating.processing_fees, x.report.operating.payments_without_fee.length], [20, '0.00', 0]);
    assert.ok(!x.report.reasons.join(' ').includes('Processing fee'));
    assert.deepEqual([...inFile(x.file, 'processing_fees'), ...inFile(x.file, 'payments_without_fee')], ['0.00', '0']);
  });

  it('known fees: the actual and the estimated stay apart', async () => {
    await setFee(S.sales[2].payment, '1.60');
    await rate('CHASE', '2.6', { chase_channel: 'TAP_TO_PAY' });
    await sell('100.00', { method: 'CHASE', chase_channel: 'TAP_TO_PAY', reference: 'SYN-CARD-1' });
    const x = await state('05-positive', thisMonth());
    const o = x.report.operating;
    assert.deepEqual([o.processing_fees_actual, o.processing_fees_estimated, o.processing_fees], ['1.60', '2.78', '4.38']);
    assert.equal(o.fees_charged, true);
    assert.deepEqual([x.books.profit_scope.processing_fees_actual, x.books.profit.processing_fees_estimated, x.books.profit.processing_fees], ['1.60', '2.78', '4.38']);
    assert.deepEqual([...inFile(x.file, 'processing_fees'), ...inFile(x.file, 'processing_fees_estimated')], ['4.38', '2.78']);
  });

  it('write-offs with no recorded cost are unknown, partly known keeps the known part, and zero can be confirmed', async () => {
    const art = await mkArtwork('Synthetic Ibis');
    const units = await damagedPieces(art, 5);
    S.first = await writeOff(units[0]);
    let x = await state('06-writeoff-unknown', thisMonth());
    assert.deepEqual([x.report.operating.inventory_losses, x.report.operating.losses_with_cost, x.report.operating.losses_without_cost, x.report.operating.pieces_without_cost], ['0.00', 0, 1, 1]);
    assert.deepEqual([x.books.profit_scope.losses_with_cost, x.books.profit_scope.losses_without_cost, x.books.profit_scope.pieces_without_cost], [0, 1, 1]);
    assert.deepEqual(inFile(x.file, 'inventory_losses'), ['UNKNOWN']);
    assert.ok(x.books.reasons.includes('1 written-off piece has no known cost.'), x.books.reasons.join(' | '));

    await unitCost(units[1], '12.00');
    S.second = await writeOff(units[1]);
    x = await state('07-writeoff-partly-known', thisMonth());
    assert.deepEqual([x.books.profit.inventory_losses, x.books.profit_scope.losses_with_cost, x.books.profit_scope.pieces_without_cost], ['12.00', 1, 1]);
    assert.deepEqual(inFile(x.file, 'inventory_losses'), ['12.00']);
    assert.equal(x.file.filter((r) => r.section === 'UNRESOLVED' && r.item === '1 written-off piece has no known cost.').length, 1);

    await asMistake(S.first);
    await asMistake(S.second);
    await unitCost(units[2], '0.00');
    await writeOff(units[2]);
    x = await state('08-writeoff-confirmed-zero', thisMonth());
    assert.deepEqual([x.report.operating.inventory_losses, x.report.operating.losses_with_cost, x.report.operating.losses_without_cost], ['0.00', 1, 0]);
    assert.deepEqual(inFile(x.file, 'inventory_losses'), ['0.00']);

    await ok('POST', `${F}/costs/units/${units[4]}`, { client_request_id: requestId(), expected_version: 0, status: 'ESTIMATED', amount: '0.00', currency: 'USD', reason: 'Synthetic: estimate' }, 201);
    const estimate = await writeOff(units[4]);
    x = await state('08b-writeoff-estimated-zero', thisMonth());
    assert.deepEqual([x.report.operating.inventory_losses, x.books.profit_scope.pieces_estimated], ['0.00', 1]);
    assert.ok(x.books.reasons.includes('Some written-off costs are estimates.'), x.books.reasons.join(' | '));
    await asMistake(estimate);

    await unitCost(units[3], '23.50');
    await writeOff(units[3]);
    x = await state('09-writeoff-positive', thisMonth());
    assert.deepEqual([x.report.operating.inventory_losses, x.books.profit.inventory_losses, ...inFile(x.file, 'inventory_losses')], ['23.50', '23.50', '23.50']);
  });

  // ── F-04: shipment #30's example and recoveries across periods ──────────
  const costing = (id) => ok('GET', `/api/admin/shipments/${id}/costing`);
  async function cancelledShipment(reference, cancelledOn) {
    const id = await mkShipment(reference, await mkArtwork(`Synthetic ${reference}`), 1);
    const paid = await ok('POST', `/api/admin/shipments/${id}/expenses`, { treatment: 'SEPARATE', currency: 'USD', category: 'FREIGHT', amount: '50.00', reference: `${reference}-FR` }, 201);
    await ok('PATCH', `/api/admin/shipments/${id}`, { status: 'CANCELLED', cancellation_reason: 'Synthetic: the supplier could not ship' });
    // The cancellation is dated in the past, so that periods before and after it exist.
    if (cancelledOn) await q('UPDATE shipments SET notes = $2 WHERE id = $1', [id, `Cancelled by owner at ${cancelledOn}T16:00:00.000Z: Synthetic`]);
    return { id, paid };
  }
  const recover = (ship, amount, received_on) => ok('POST', `/api/admin/expenses/${ship.paid.id}/recoveries`,
    { client_request_id: requestId(), currency: 'USD', amount, received_on, reference: `CLAIM-${next()}` }, 201);
  const reverse = (made) => ok('POST', `/api/admin/recoveries/${made.id}/reverse`, { reason: 'Synthetic: entered by mistake' });
  const of = (r, ship) => r.operating.cancelled_shipments.shipments.find((s) => s.shipment_id === ship.id);

  it('$50 paid and $30 recovered is a $20 loss; reversing the recovery restores $50; the expense and history stay', async () => {
    const before_ = await report(thisMonth());
    S.example = await cancelledShipment('POS14G-EXAMPLE');
    const made = await recover(S.example, '30.00', today);
    let x = await state('10-recovered-30', thisMonth());
    assert.deepEqual([of(x.report, S.example).paid, of(x.report, S.example).recovered, of(x.report, S.example).not_recovered], ['50.00', '30.00', '20.00']);
    assert.deepEqual([x.report.operating.cancelled_shipment_costs, x.books.profit.cancelled_shipment_costs, ...inFile(x.file, 'cancelled_shipment_costs')], ['20.00', '20.00', '20.00']);
    const detail = x.file.filter((r) => r.section === 'CANCELLED_SHIPMENT' && r.item.includes('POS14G-EXAMPLE'));
    assert.deepEqual(detail.map((r) => [r.amount, r.item.replace(/#\d+/, '#N')]), [['20.00', `shipment #N POS14G-EXAMPLE, cancelled ${today}, net loss`]]);
    // Counted once: not an operating expense and not a write-off as well.
    assert.deepEqual([x.report.operating.expenses, x.report.operating.inventory_losses], [before_.operating.expenses, before_.operating.inventory_losses]);
    assert.equal(cents(before_.operating.operating_profit) - cents(x.report.operating.operating_profit), 2000);

    await reverse(made);
    x = await state('11-recovery-reversed', thisMonth());
    assert.deepEqual([of(x.report, S.example).recovered, of(x.report, S.example).not_recovered], ['0.00', '50.00']);
    assert.deepEqual([x.books.profit.cancelled_shipment_costs, ...inFile(x.file, 'cancelled_shipment_costs')], ['50.00', '50.00']);
    const view = await costing(S.example.id);
    assert.deepEqual(view.expenses.map((e) => [e.amount, e.status, e.recoveries.length]), [['50.00', 'ACTIVE', 0]]);
    const history = await q("SELECT action, details->>'amount' AS amount, details->>'reason' AS reason FROM shipment_invoicing_audit WHERE shipment_id = $1 AND action LIKE 'RECOVERY%' ORDER BY id", [S.example.id]);
    assert.deepEqual(history, [{ action: 'RECOVERY_RECORDED', amount: '30.00', reason: null }, { action: 'RECOVERY_REVERSED', amount: null, reason: 'Synthetic: entered by mistake' }]);
  });

  it('cancelled in December, recovered in January: each period says its own part and the lifetime ties', async () => {
    S.split = await cancelledShipment('POS14G-SPLIT', '2025-12-10');
    const made = await recover(S.split, '30.00', '2026-01-15');
    const periods = { november: range('2025-11-01', '2025-11-30'), december: range('2025-12-01', '2025-12-31'), january: range('2026-01-01', '2026-01-31'), both: range('2025-12-01', '2026-01-31') };
    const seen = {};
    for (const [name, p] of Object.entries(periods)) {
      const x = await state(`12-${name}`, p);
      const total = x.report.operating.cancelled_shipment_costs;
      assert.deepEqual([x.books.profit.cancelled_shipment_costs, ...inFile(x.file, 'cancelled_shipment_costs')], [total, total], name);
      seen[name] = [total, ...x.file.filter((r) => r.section === 'CANCELLED_SHIPMENT' && r.item.includes('POS14G-SPLIT')).map((r) => `${r.item.split(', ').pop()} ${r.amount}`)];
    }
    assert.deepEqual(seen, { november: ['0.00'], december: ['50.00', 'net loss 50.00'], january: ['-30.00', 'net recovery (negative amount) -30.00'], both: ['20.00', 'net loss 20.00'] });

    // Reversed today: the recovery leaves January, and December is unchanged.
    await reverse(made);
    assert.equal((await report(periods.january)).operating.cancelled_shipment_costs, '0.00');
    assert.equal((await report(periods.december)).operating.cancelled_shipment_costs, '50.00');
    assert.equal((await books(periods.both)).profit.cancelled_shipment_costs, '50.00');
  });

  it('a recovery received before or on the cancellation date counts on that date; a full recovery leaves no loss', async () => {
    const early = await cancelledShipment('POS14G-EARLY', '2025-10-10');
    await recover(early, '20.00', '2025-09-20');
    await recover(early, '30.00', '2025-10-10');
    assert.equal((await report(range('2025-09-01', '2025-09-30'))).operating.cancelled_shipment_costs, '0.00');
    const x = await state('13-full-recovery', range('2025-10-01', '2025-10-31'));
    assert.deepEqual([of(x.report, early).paid, of(x.report, early).recovered, of(x.report, early).not_recovered], ['50.00', '50.00', '0.00']);
    assert.deepEqual([x.report.operating.cancelled_shipment_costs, x.books.profit.cancelled_shipment_costs, ...inFile(x.file, 'cancelled_shipment_costs')], ['0.00', '0.00', '0.00']);
  });

  it('a cancelled-shipment cost in rupees with no rate is unknown in the file, not zero', async () => {
    const id = await mkShipment('POS14G-NORATE', await mkArtwork('Synthetic no rate'), 1);
    await ok('POST', `/api/admin/shipments/${id}/expenses`, { treatment: 'SEPARATE', currency: 'INR', category: 'FREIGHT', amount: '4000.00', reference: 'NORATE-FR' }, 201);
    await ok('PATCH', `/api/admin/shipments/${id}`, { status: 'CANCELLED', cancellation_reason: 'Synthetic: the supplier could not ship' });
    await q('UPDATE shipments SET notes = $2 WHERE id = $1', [id, 'Cancelled by owner at 2025-08-05T16:00:00.000Z: Synthetic']);
    const august = range('2025-08-01', '2025-08-31');
    const detail = (rows) => rows.filter((r) => r.section === 'CANCELLED_SHIPMENT' && r.item.includes('POS14G-NORATE')).map((r) => [r.item.split(', ').pop(), r.amount]);
    let x = await state('14-no-rate', august);
    assert.equal(x.report.status, 'PROVISIONAL');
    assert.deepEqual(inFile(x.file, 'cancelled_shipment_costs'), ['UNKNOWN']);
    assert.deepEqual(detail(x.file), [['net loss', 'UNKNOWN']]);
    // A dollar cost beside it: that part is known, and said to be only part.
    await ok('POST', `/api/admin/shipments/${id}/expenses`, { treatment: 'SEPARATE', currency: 'USD', category: 'CUSTOMS_DUTY', amount: '50.00', reference: 'NORATE-USD',
      after_cancellation: { incurred_on: '2025-08-01', reason: 'Synthetic: billed later' } }, 201);
    x = await state('14b-partly-rated', august);
    assert.deepEqual(inFile(x.file, 'cancelled_shipment_costs'), ['50.00']);
    assert.deepEqual(detail(x.file), [['net loss (known amounts only)', '50.00']]);
  });

  it('a recovery with no rate is counted on its own side, so that side does not read as nothing', async () => {
    const id = await mkShipment('POS14G-BACK-NORATE', await mkArtwork('Synthetic no rate back'), 1);
    const paid = await ok('POST', `/api/admin/shipments/${id}/expenses`, { treatment: 'SEPARATE', currency: 'INR', category: 'FREIGHT', amount: '4000.00', inr_per_usd: '80', reference: 'BNR-FR' }, 201);
    await ok('PATCH', `/api/admin/shipments/${id}`, { status: 'CANCELLED', cancellation_reason: 'Synthetic: the supplier could not ship' });
    await q('UPDATE shipments SET notes = $2 WHERE id = $1', [id, 'Cancelled by owner at 2025-07-05T16:00:00.000Z: Synthetic']);
    await ok('POST', `/api/admin/expenses/${paid.id}/recoveries`, { client_request_id: requestId(), currency: 'INR', amount: '4000.00', received_on: '2025-07-10', reference: 'BNR-CLAIM' }, 201);
    const x = await state('14c-recovery-without-rate', range('2025-07-01', '2025-07-31'));
    const s = x.report.operating.cancelled_shipments.shipments.find((r) => r.shipment_id === id);
    assert.deepEqual([s.paid, s.recovered, s.without_rate, s.recovered_without_rate, s.paid_without_rate], ['50.00', '0.00', 1, 1, undefined]);
    assert.equal(x.books.cancelled_shipments.find((r) => r.shipment_id === id).recovered_without_rate, 1);
  });

  // ── F-05: one warning for each matter ───────────────────────────────────
  const PENDING = /waiting for (its|your) tax review/;
  const REVERSED = /reversed retained deposit.*tax adjustment review/;
  const CARRY = /(carries|carry) your own tax review/;
  async function keep(amount) {
    const sale = await hold('100.00');
    await pay(sale, { amount });
    await ok('POST', `/api/sales/${sale.id}/forfeit`, { client_request_id: requestId(), amount, reason: 'Synthetic: never collected', override_terms: true,
      customer_agreement: { agreed_on: today, channel: 'EMAIL', amount: amount, words: 'Synthetic: I agree that you keep this amount' }, confirm: true }, 201);
    return { sale, ...(await one('SELECT id FROM deposit_forfeitures WHERE sale_id = $1', [sale.id])) };
  }
  const review = (kept) => ok('POST', `/api/admin/forfeitures/${kept.id}/tax-review`, { note: 'Synthetic review', tax_adjustment: '0.00' });
  const matching = async (name, p = thisMonth()) => {
    const x = await state(name, p);
    const listed = x.file.filter((r) => r.section === 'UNRESOLVED').map((r) => r.item);
    assert.deepEqual(listed, x.books.reasons, 'the file lists what the screen lists');
    return { books: x.books, pick: (pattern) => x.books.reasons.filter((r) => pattern.test(r)) };
  };

  it('two deposits waiting for the same thing are one warning that says two; a deposit on an unfinished sale is its own', async () => {
    S.k1 = await keep('20.00');
    S.k2 = await keep('20.00');
    const waiting = await hold('100.00');
    await pay(waiting, { amount: '10.00' });
    const x = await matching('15-two-pending');
    // The warning names the sales, so that the count can be traced to them.
    assert.deepEqual(x.pick(PENDING), [`2 retained deposits are waiting for your tax review (sales #${S.k1.sale.id}, #${S.k2.sale.id}). They are not counted in overall profit.`]);
    assert.equal(x.pick(/deposits? on (a sale|sales) not completed (is|are) held/).length, 1);
    assert.equal(new Set(x.books.reasons).size, x.books.reasons.length);
  });

  it('one reviewed and one waiting are two warnings; a reversed reviewed deposit waits for one more', async () => {
    await review(S.k1);
    let x = await matching('16-one-reviewed');
    assert.deepEqual(x.pick(PENDING), [`1 retained deposit is waiting for your tax review (sale #${S.k2.sale.id}). It is not counted in overall profit.`]);
    assert.equal(x.pick(CARRY).length, 1);

    await ok('POST', `/api/forfeitures/${S.k1.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: entered by mistake', evidence: 'Synthetic: the customer is still coming', confirm: true,
      entries_seen: (await ok('GET', `/api/sales/${S.k1.sale.id}`)).entry_count }, 201);
    x = await matching('17-reversed');
    assert.equal(x.pick(REVERSED).length, 1, x.books.reasons.join(' | '));
    assert.equal(x.pick(PENDING).length, 1);
    assert.equal(x.pick(CARRY).length, 0);

    await review(S.k2);
    x = await matching('18-reviewed');
    assert.equal(x.pick(PENDING).length, 0);
    assert.equal(x.pick(CARRY).length, 1);
    assert.equal(x.pick(REVERSED).length, 1);
  });

  // ── F-20, F-22, F-23: what is not known is not shown as zero ────────────
  const exported = async (name, p) => {
    const r = await send('GET', `${F}/export/${name}?from=${p.from}&to=${p.to}&basis=ACCRUAL`);
    assert.equal(r.status, 200, r.text.slice(0, 500));
    return csvRows(r.text);
  };
  const spend = (currency, amount, expense_date) => ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency, amount,
    expense_date, description: `Synthetic ${currency} ${amount}` }, 201);

  it('operating expenses all in rupees with no rate are unknown in the file, and a known part is kept beside them', async () => {
    const february = range('2025-02-01', '2025-02-28');
    await spend('INR', '900.00', '2025-02-10');
    let x = await state('19-expense-without-rate', february);
    assert.equal(x.books.profit_scope.operating_without_rate, 1);
    assert.deepEqual(inFile(x.file, 'expenses'), ['UNKNOWN']);
    await spend('USD', '12.50', '2025-02-11');
    x = await state('20-expense-partly-rated', february);
    assert.deepEqual(inFile(x.file, 'expenses'), ['12.50']);
  });

  it('use tax on a purchase not yet decided is unknown, never 0.00, and is warned of once', async () => {
    const march = range('2025-03-01', '2025-03-31');
    await ok('POST', `${F}/tax/use`, { client_request_id: requestId(), source: 'OUT_OF_STATE', determination: 'UNDECIDED', determination_note: 'Synthetic: to be checked',
      purchase_date: '2025-03-01', use_date: '2025-03-02', description: 'Synthetic stands', vendor: 'Synthetic seller', purchase_amount: '80.00', taxable_amount: '' }, 201);
    const x = await state('21-use-tax-undecided', march);
    assert.deepEqual([x.report.operating.use_tax, x.report.operating.use_tax_undecided, x.books.profit_scope.use_tax_undecided], ['0.00', 1, 1]);
    assert.deepEqual([...inFile(x.file, 'use_tax'), ...inFile(x.file, 'use_tax', 'TAX'), ...inFile(x.file, 'estimated_due', 'TAX')], ['UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
    // The roll-up figures leave that tax out too, so their zero is not a confirmed zero either.
    assert.equal(x.books.tax.unfiled_undecided, 1);
    assert.deepEqual([...inFile(x.file, 'unfiled_estimate', 'TAX'), ...inFile(x.file, 'outstanding_total', 'TAX')], ['UNKNOWN', 'UNKNOWN']);
    assert.equal(inFile(x.file, 'unfiled_undecided', 'TAX').length, 0);
    const listed = (await ok('GET', `${F}/tax/periods?basis=ACCRUAL`)).periods.find((p) => p.period_start === march.from);
    assert.deepEqual([listed.estimate_now, listed.undecided], ['0.00', 1]);
    assert.deepEqual(x.books.reasons.filter((r) => /use tax decision/.test(r)), ['1 purchase is waiting for your use tax decision. Its tax is not counted.']);
    const totals = (await exported('tax-liabilities', march)).filter((r) => r.row_type === 'TOTAL' && ['use_tax_state', 'use_tax_local', 'estimated_due'].includes(r.item));
    assert.deepEqual(totals.map((r) => r.amount), ['UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
    assert.deepEqual((await exported('use-tax', march)).map((r) => [r.state_tax, r.local_tax, r.state_tax_counted]), [['UNKNOWN', 'UNKNOWN', '0.00']]);
  });

  it('a cost estimated as nothing is still an estimate', async () => {
    const { sale } = await sell('50.00');
    const line = await one('SELECT id FROM sale_lines WHERE sale_id = $1', [sale.id]);
    await ok('POST', `${F}/costs/lines/${line.id}`, { client_request_id: requestId(), expected_version: 0, status: 'ESTIMATED', amount: '0.00', currency: 'USD', reason: 'Synthetic: a gift', not_resale_reason: 'Synthetic: a new commission' }, 201);
    const x = await state('22-estimated-zero-cost', thisMonth());
    assert.deepEqual([x.report.sales.cogs_estimated, x.report.sales.estimated_cost_lines, x.books.profit_scope.estimated_cost_lines], ['0.00', 1, 1]);
    assert.ok(x.report.reasons.includes('Some costs of goods sold are estimates.'), x.report.reasons.join(' | '));
  });

  it('a sale holding money that should go back is warned of once, and named', async () => {
    const held = await hold('30.00');
    await pay(held, { method: 'CHASE', chase_channel: 'PAYMENT_LINK', reference: 'SYN-OWED-BACK', amount: (cents(held.total) / 100 + 13).toFixed(2), record_excess_as_overpayment: true });
    await ok('POST', `/api/sales/${held.id}/complete`, {});
    const warned = (await books(thisMonth())).reasons.filter((r) => /more or less money|should go back/.test(r));
    assert.equal(warned.length, 1, warned.join(' | '));
    assert.match(warned[0], new RegExp(`#${held.id}\\b`));
  });

  // ── an actual fee recorded on the excess row of a transfer ─────────────
  it('a fee recorded only on the excess of a transfer is a known fee, not an unknown one', async () => {
    const held = await hold('100.00');
    await ok('POST', `/api/sales/${held.id}/payments`, { client_request_id: requestId(), method: 'CHASE', chase_channel: 'PAYMENT_LINK', reference: 'SYN-OVER-FEE', amount: (cents(held.total) / 100 + 13).toFixed(2),
      record_excess_as_overpayment: true }, 201);
    const rows = await q('SELECT id, kind FROM payments WHERE sale_id = $1 ORDER BY id', [held.id]);
    assert.deepEqual(rows.map((r) => r.kind), ['PAYMENT', 'OVERPAYMENT']);
    const figures = async (name) => {
      const x = await state(name, thisMonth());
      const o = x.report.operating;
      return { actual: cents(o.processing_fees_actual), total: cents(o.processing_fees), known: x.books.profit_scope.payments_with_known_fee,
        missing: o.payments_without_fee.map((p) => p.payment_id), booksTotal: cents(x.books.profit.processing_fees),
        file: cents(inFile(x.file, 'processing_fees')[0]), fileMissing: Number(inFile(x.file, 'payments_without_fee')[0]) };
    };
    const before = await figures('23-excess-no-fee');
    assert.ok(before.missing.includes(rows[0].id) && !before.missing.includes(rows[1].id), 'one transfer, counted once');

    // Typing a fee on the excess row is refused. The report must still read one that is there (a card statement match of the
    // excess alone keeps its fee on that row), so it is written directly.
    assert.equal((await api('PUT', `/api/admin/payments/${rows[1].id}/fees`, { fee_actual: '0.75' })).body.code, 'FEE_ON_MAIN_PAYMENT');
    await q('UPDATE payments SET fee_amount = 0.75 WHERE id = $1', [rows[1].id]);
    const after = await figures('24-excess-fee-recorded');
    assert.deepEqual([after.actual - before.actual, after.total - before.total, after.booksTotal - before.booksTotal, after.file - before.file], [75, 75, 75, 75]);
    assert.equal(after.known, before.known + 1); // the recorded fee counts as a known one
    assert.deepEqual([after.missing, after.fileMissing], [before.missing, before.fileMissing]);
  });
});
