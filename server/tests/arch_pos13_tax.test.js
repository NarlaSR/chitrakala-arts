'use strict';
// ARCH-POS-01 (POS-12, Jira ARCH-POS-13): sales and use tax, filing history, the books of a period and the accountant's
// files, on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos13_tax.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). The suite works in its own database
// named <that name>_f_pos13 and drops it. Every person, rate, county and figure is invented; no rate here is a real one.
//
// The tests run in order and share one set of records, as the real books would.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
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
const NAME = `${BASE_DB}_f_pos13`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos13owner', password: password() };
const STAFF = { username: 'pos13seller', password: password() };

let db; let server; let ownerToken; let staffToken; let today;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos13-request-${next()}`;
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const count = async (table, where = 'true', params = []) => (await one(`SELECT count(*)::int n FROM ${table} WHERE ${where}`, params)).n;
const cents = (v) => Math.round(Number(v) * 100);
const money = (minor) => (minor / 100).toFixed(2);
const total = (list, pick) => money(list.reduce((a, x) => a + cents(pick(x)), 0));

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

async function send(method, url, body, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(server.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text, headers: r.headers };
}
// Money actions carry what the screen showed; a test sends it unless it says otherwise.
async function api(method, url, body, token = ownerToken) {
  const sale = /^\/api\/sales\/(\d+)\/(payments|returns|forfeit|deposit-terms)$/.exec(url);
  const payment = /^\/api\/payments\/(\d+)\/refund$/.exec(url);
  if (method === 'POST' && (sale || payment)) {
    const id = sale ? sale[1] : (await one('SELECT sale_id FROM payments WHERE id = $1', [payment[1]])).sale_id;
    body = { entries_seen: (await send('GET', `/api/sales/${id}`, undefined, ownerToken)).body.entry_count, ...body };
  }
  return send(method, url, body, token);
}
const is = (response, status, code, what) => {
  assert.equal(response.status, status, `${what || ''} ${response.text.slice(0, 700)}`);
  if (code) assert.equal(response.body.code, code, `${what || ''} ${response.text.slice(0, 700)}`);
  return response.body;
};
const ok = async (method, url, body, status = 200) => is(await api(method, url, body), status, undefined, `${method} ${url}`);
const F = '/api/admin/finance';

// ─── dates ──────────────────────────────────────────────────────────────
// Whole months before the current one: month(1) is last month.
function month(back) {
  const d = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - back, 1));
  const from = d.toISOString().slice(0, 10);
  const to = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  return { from, to, day: (n) => `${from.slice(0, 8)}${String(n).padStart(2, '0')}` };
}
const report = (m, basis = 'ACCRUAL') => ok('GET', `${F}/tax/report?from=${m.from}&to=${m.to}&basis=${basis}`);

// A record made today is moved to an earlier day: test-only time travel on the scratch database.
async function backdate(statements) {
  const c = await db.connect();
  try {
    await c.query('SET session_replication_role = replica');
    for (const [sql, params] of statements) await c.query(sql, params);
    await c.query('SET session_replication_role = origin');
  } finally { c.release(); }
}
const at = (day) => `${day}T16:00:00Z`;
const moveSale = (id, day) => backdate([
  ['UPDATE sales SET sale_date = $2, completed_at = $3, created_at = $3 WHERE id = $1', [id, day, at(day)]],
  ['UPDATE payments SET received_at = $2, created_at = $2, verified_at = $2 WHERE sale_id = $1', [id, at(day)]],
]);
const movePayment = (id, day) => backdate([['UPDATE payments SET received_at = $2, created_at = $2 WHERE id = $1', [id, at(day)]]]);

// ─── synthetic places, stock and sales ──────────────────────────────────
const P = {};
let artwork;
const custom = (price, extra = {}) => ({ line_type: 'CUSTOM', title: 'Synthetic commission', unit_price: price, quantity: 1, ...extra });
const delivery = (price, extra = {}) => ({ line_type: 'DELIVERY', unit_price: price, ...extra });
async function hold(lines, extra = {}) {
  const made = await ok('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: P.north, lines,
    ...(lines.some((l) => l.line_type === 'DELIVERY') ? { ship_to: { state: 'GA' } } : {}), ...extra }, 201);
  return ok('POST', `/api/sales/${made.id}/hold`, {});
}
async function pay(sale, amount, extra = {}) {
  const made = await ok('POST', `/api/sales/${sale.id}/payments`, { client_request_id: requestId(), method: 'CASH', amount, ...extra }, 201);
  const payment = made.payments.at(-1);
  await ok('POST', `/api/payments/${payment.id}/verify`, {});
  return payment;
}
const complete = (sale) => ok('POST', `/api/sales/${sale.id}/complete`, { fulfilment_confirmed: true });
async function sell(lines, day, extra) {
  const held = await hold(lines, extra);
  const payment = Number(held.total) > 0 ? await pay(held, held.total) : null;
  const sale = await complete(held);
  if (day) await moveSale(sale.id, day);
  return { sale: await ok('GET', `/api/sales/${sale.id}`), payment };
}
async function giveBack(sale, kind, items, day) {
  const made = await ok('POST', `/api/sales/${sale.id}/returns`, { client_request_id: requestId(), kind, reason: 'Synthetic return', ...(items ? { items } : {}), ...(kind === 'CORRECTION' ? { confirm: true } : {}) }, 201);
  const id = (await one('SELECT max(id) AS id FROM sale_returns WHERE sale_id = $1', [sale.id])).id;
  if (day) await backdate([['UPDATE sale_returns SET returned_on = $2, created_at = $3 WHERE id = $1', [id, day, at(day)]]]);
  return { id, sale: made };
}
async function refund(payment, amount, day) {
  const made = await ok('POST', `/api/payments/${payment.id}/refund`, { client_request_id: requestId(), method: 'CASH', amount, reason: 'Synthetic refund' }, 201);
  const row = await one("SELECT id, refund_tax_amount FROM payments WHERE kind = 'REFUND' AND refunds_payment_id = $1 ORDER BY id DESC LIMIT 1", [payment.id]);
  await ok('POST', `/api/payments/${row.id}/verify`, {});
  if (day) await movePayment(row.id, day);
  return { ...row, sale: made };
}
const lineId = async (saleId, n = 1) => (await one('SELECT id FROM sale_lines WHERE sale_id = $1 AND line_no = $2', [saleId, n])).id;

async function past(day, lines, { location = null, state = '0.00', local = '0.00', totalPaid, reported = false, paidOn } = {}) {
  return ok('POST', '/api/sales/historical', { client_request_id: requestId(), sale_date: day, already_reported: reported, tax_location_id: location,
    state_tax: state, local_tax: local, lines, fulfilment_confirmed: true,
    payments: [{ method: 'CASH', amount: totalPaid, ...(paidOn ? { received_date: paidOn } : {}) }] }, 201);
}

const county = (r, code) => r.jurisdictions.find((j) => j.county_code === code);
const fileBody = (r, extra = {}) => ({ client_request_id: requestId(), period_start: r.period.from, period_end: r.period.to, basis: r.basis, filed_on: today,
  reported_amount: r.summary.estimated_due, confirmation_reference: `SYN-CONF-${next()}`, expected_revision: 0, expected_hash: r.figures_hash, ...extra });
const csvRows = (text) => {
  const lines = text.replace(/^﻿/, '').trim().split('\r\n').map((l) => [...l.matchAll(/("((?:[^"]|"")*)"|)(,|$)/g)].slice(0, -1).map((m) => (m[2] || '').replace(/""/g, '"')));
  const [head, ...rows] = lines;
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
};
const download = async (url) => { const r = await send('GET', F + url, undefined, ownerToken); assert.equal(r.status, 200, r.text.slice(0, 500)); return r; };

const S = {};

describe('POS-12: sales and use tax, filings and exports', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 12 });
    db.on('error', () => {});
    await q("DELETE FROM pricing_settings WHERE key IN ('fx_rate', 'usd_multiplier')");
    await q("INSERT INTO pricing_settings (key, value) VALUES ('fx_rate', '1'), ('usd_multiplier', '1')");
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos13-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    ({ today } = await one("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today"));
    server = await startServer();
    ownerToken = (await send('POST', '/api/auth/login', OWNER)).body.token;
    staffToken = (await send('POST', '/api/auth/login', STAFF)).body.token;
    assert.ok(ownerToken && staffToken);
    const place = async (name, state, code, local) => {
      const made = await ok('POST', '/api/admin/tax/locations', { name, kind: 'VENUE', state, county_code: code, delivery_taxable: true }, 201);
      await ok('POST', `/api/admin/tax/locations/${made.id}/rates`, { state_rate_percent: '4', local_rate_percent: local, effective_from: '2020-01-01', source_note: 'invented' }, 201);
      return made.id;
    };
    P.north = await place('Synthetic north venue', 'GA', '901', '3');
    P.south = await place('Synthetic south venue', 'GA', '902', '4');
    P.outside = await place('Synthetic out-of-state venue', 'WY', '999', '1');
    await ok('POST', '/api/sales/activation', { confirm: true, note: 'Synthetic: rates verified' }, 201);
    await ok('POST', '/api/admin/payments/fee-rates', { method: 'CASH', percent: '0', fixed_amount: '0', effective_from: '2020-01-01', source_note: 'Synthetic: cash carries no fee' }, 201);
    artwork = `pos13-art-${next()}`;
    await q('INSERT INTO artworks (id, title, category, price, price_usd) VALUES ($1, $2, $3, 5000, 100)', [artwork, 'Synthetic Peacock', 'warli-art']);
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  it('every tax, books and export route is the owner’s alone', async () => {
    const m = month(1);
    const range = `from=${m.from}&to=${m.to}&basis=ACCRUAL`;
    const routes = [['GET', '/tax/periods'], ['GET', `/tax/report?${range}`], ['GET', '/tax/filings/1'], ['POST', '/tax/filings'], ['POST', '/tax/payments'],
      ['POST', '/tax/payments/1/reverse'], ['POST', '/tax/bank-confirmations'], ['POST', '/tax/bank-confirmations/1/remove'], ['GET', `/tax/use?${range}`], ['POST', '/tax/use'], ['POST', '/tax/use/1/reverse'], ['GET', `/tax/adjustments?${range}`],
      ['POST', '/tax/adjustments'], ['POST', '/tax/adjustments/1/reverse'], ['GET', `/books?${range}`], ['GET', `/export/sales?${range}`],
      ['GET', `/export/reconciliation?${range}`], ['GET', '/tax/filings/1/export']];
    for (const [method, url] of routes) {
      const body = method === 'POST' ? {} : undefined;
      is(await send(method, F + url, body, staffToken), 403, undefined, `staff ${method} ${url}`);
      is(await send(method, F + url, body, null), 401, undefined, `anonymous ${method} ${url}`);
    }
    assert.equal(await count('tax_filings') + await count('tax_payments') + await count('use_tax_items'), 0);
  });

  it('counties, a rate change, discount, delivery, exempt, zero and outside-Georgia sales add up by jurisdiction', async () => {
    const m = month(4);
    S.first = m;
    // 100 less 10 discount, plus 20 delivery: 110.00 taxable at 4% + 3% = 7.70.
    S.a = await sell([custom('100.00', { discount_amount: '10.00', discount_reason: 'Synthetic' }), delivery('20.00')], m.day(2));
    // A new local rate in the middle of the month: the next sale is made with it.
    const rateRow = await one('SELECT id, state_rate, local_rate FROM tax_rates WHERE tax_location_id = $1', [P.north]);
    await backdate([['UPDATE tax_rates SET local_rate = 0.02 WHERE id = $1', [rateRow.id]]]);
    S.b = await sell([custom('200.00')], m.day(16)); // 4% + 2% = 12.00
    await backdate([['UPDATE tax_rates SET local_rate = $2 WHERE id = $1', [rateRow.id, rateRow.local_rate]]]);
    S.c = await sell([custom('50.00')], m.day(17), { tax_location_id: P.south }); // 4% + 4% = 4.00
    S.exempt = await sell([custom('300.00')], m.day(18), { tax_exempt: true, exempt_reference: 'SYN-EXEMPT-1', exempt_document_ref: 'DOC-001' });
    S.zero = await sell([custom('40.00', { discount_amount: '40.00', discount_reason: 'Synthetic' })], m.day(19));
    S.outside = await sell([custom('60.00')], m.day(20), { tax_location_id: P.outside });

    const r = await report(m);
    assert.deepEqual(r.jurisdictions.map((j) => [j.scope, j.county_code, j.local_rate, j.taxable_sales, j.exempt_sales, j.tax_collected]), [
      ['GA', '901', '0.020000', '200.00', '0.00', '12.00'],
      ['GA', '901', '0.030000', '110.00', '300.00', '7.70'],
      ['GA', '902', '0.040000', '50.00', '0.00', '4.00'],
      ['OUTSIDE', null, null, '60.00', '0.00', '3.00'],
    ]);
    const s = r.summary;
    assert.deepEqual([s.sales_count, s.gross_sales, s.discounts, s.delivery_charges, s.exempt_sales, s.taxable_sales, s.total_sales],
      [5, '710.00', '50.00', '20.00', '300.00', '360.00', '660.00']);
    assert.deepEqual([s.tax_charged, s.tax_collected, s.state_tax_computed, s.local_tax_computed, s.sales_tax_computed, s.excess_collected, s.estimated_due],
      ['23.70', '23.70', '14.40', '9.30', '23.70', '0.00', '23.70']);
    // The worksheet's figures are Georgia's: gross − discounts = exempt + taxable.
    assert.equal(cents(s.gross_sales) - cents(s.discounts), cents(s.total_sales));
    // Against the raw records, without the report's code.
    const raw = await one("SELECT coalesce(sum(s.tax_total), 0) AS tax FROM sales s JOIN tax_locations t ON t.id = s.tax_location_id WHERE t.state = 'GA' AND s.status = 'COMPLETED' AND s.sale_date BETWEEN $1 AND $2", [m.from, m.to]);
    assert.equal(cents(raw.tax), cents(s.tax_charged));
    assert.equal(r.period.due_on, `${month(3).from.slice(0, 8)}20`);
    assert.equal(r.status, 'COMPLETE', r.reasons.join(' '));
    assert.match(r.notes.join(' '), /outside Georgia/);
  });

  it('a past sale with no county is shown as unknown, and one already reported is left out', async () => {
    const m = month(5);
    await past(m.day(3), [custom('100.00')], { location: P.north, state: '4.00', local: '3.00', totalPaid: '107.00' });
    await past(m.day(4), [custom('80.00')], { totalPaid: '80.00' });
    S.reported = await past(m.day(5), [custom('90.00')], { location: P.north, state: '3.60', local: '2.70', totalPaid: '96.30', reported: true });
    const r = await report(m);
    assert.deepEqual(r.jurisdictions.map((j) => [j.scope, j.county_code, j.state_rate, j.taxable_sales, j.tax_collected, j.local_tax_computed]),
      [['GA', '901', null, '100.00', '7.00', null], ['UNKNOWN', null, null, '80.00', '0.00', null]]);
    assert.deepEqual([r.summary.tax_without_rate, r.summary.estimated_due, r.status], ['7.00', '7.00', 'PROVISIONAL']);
    assert.match(r.reasons.join(' '), /no county recorded/);
    assert.equal(r.left_out.already_reported.length, 1);
    assert.match(r.notes.join(' '), /already reported/);
  });

  it('a deposit is not taxed until the sale, and is taxed once', async () => {
    const m = month(3);
    S.dep = m;
    const open = await hold([custom('100.00')]);
    await ok('POST', `/api/sales/${open.id}/deposit-terms`, { terms: 'REFUNDABLE', note: 'Synthetic terms' });
    const first = await pay(open, '30.00');
    await movePayment(first.id, m.day(5));
    const other = await hold([custom('200.00')]);
    await ok('POST', `/api/sales/${other.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic terms' });
    const kept = await pay(other, '50.00');
    await movePayment(kept.id, m.day(6));
    S.pending = other;

    let r = await report(m);
    assert.deepEqual([r.summary.tax_collected, r.summary.total_sales, r.deposits.refundable, r.deposits.non_refundable], ['0.00', '0.00', '30.00', '50.00']);
    assert.equal(r.status, 'PROVISIONAL');
    assert.match(r.reasons.join(' '), /2 deposits on sales not completed are held/);

    // The rest is paid and the sale completed in the following month: all of its tax is counted there, once.
    const second = await pay(open, '77.00');
    const done = await complete(open);
    const later = month(2);
    await backdate([['UPDATE sales SET sale_date = $2, completed_at = $3 WHERE id = $1', [done.id, later.day(2), at(later.day(2))]]]);
    await movePayment(second.id, later.day(2));
    r = await report(m);
    assert.deepEqual([r.summary.tax_collected, r.deposits.refundable], ['0.00', '30.00'], 'still a deposit at the end of that month');
    for (const basis of ['ACCRUAL', 'CASH']) {
      const b = await report(later, basis);
      assert.deepEqual([b.summary.taxable_sales, b.summary.tax_collected], ['100.00', '7.00'], basis);
    }
  });

  it('cash basis counts money when it arrives, never before the sale; both bases agree over all time', async () => {
    const m = month(5);
    const later = month(1);
    await past(m.day(8), [custom('100.00')], { location: P.south, state: '4.00', local: '4.00', totalPaid: '108.00', paidOn: later.day(9) });
    const accrual = await report(m);
    const cash = await report(m, 'CASH');
    assert.equal(cents(accrual.summary.tax_charged) - cents(cash.summary.tax_charged), 800);
    assert.equal((await report(later, 'CASH')).summary.tax_charged, '8.00');
    const all = { from: month(6).from, to: month(1).to };
    const [a, c] = [await report(all), await report(all, 'CASH')];
    assert.deepEqual([a.summary.taxable_sales, a.summary.tax_collected], [c.summary.taxable_sales, c.summary.tax_collected]);
  });

  it('refunds reduce the tax in the month the money goes back, part by part and to the cent; after 90 days they are not deducted', async () => {
    const sold = month(4);
    const x = await sell([custom('33.33')], sold.day(25)); // tax 2.33 (4% 1.33 + 3% 1.00)
    S.split = x;
    assert.equal(x.sale.tax_total, '2.33');
    await giveBack(x.sale, 'RETURN', [{ line_id: await lineId(x.sale.id), quantity: 1 }], month(3).day(3));
    // Nothing is deducted while nothing has gone back.
    assert.equal((await report(month(3))).summary.tax_refunded, '0.00');
    const half = await refund(x.payment, '17.00', month(3).day(10));
    const rest = await refund(x.payment, '18.66', month(2).day(11));
    const [r3, r2] = [await report(month(3)), await report(month(2))];
    assert.equal(r3.summary.tax_refunded, half.refund_tax_amount);
    assert.equal(cents(r3.summary.tax_refunded) + cents(r2.summary.tax_refunded), 233);
    assert.equal(cents(r3.summary.returned_taxable) + cents(r2.summary.returned_taxable), 3333);
    assert.ok(rest);

    const old = await sell([custom('100.00')], month(6).day(2));
    await giveBack(old.sale, 'RETURN', [{ line_id: await lineId(old.sale.id), quantity: 1 }], month(1).day(3));
    await refund(old.payment, '107.00', month(1).day(4));
    const late = await report(month(1));
    assert.deepEqual([late.summary.tax_refunded, late.summary.late_refund_tax, late.left_out.late_refunds.length], ['0.00', '7.00', 1]);
    assert.match(late.notes.join(' '), /more than 90 days/);
  });

  it('a sale reversed as entered wrongly leaves its own month, and its refund is not taken off twice', async () => {
    const m = month(4);
    const x = await sell([custom('500.00')], m.day(10));
    const before_ = await report(m);
    await giveBack(x.sale, 'CORRECTION', undefined, month(1).day(1));
    await refund(x.payment, '535.00', month(1).day(2));
    const after_ = await report(m);
    assert.deepEqual([cents(before_.summary.tax_collected) - cents(after_.summary.tax_collected), after_.summary.tax_corrected, after_.summary.tax_kept_on_reversed,
      cents(before_.summary.taxable_sales) - cents(after_.summary.taxable_sales)], [0, '35.00', '35.00', 50000], 'the sale leaves; the tax collected does not');
    const later = await report(month(1));
    assert.deepEqual([later.summary.tax_refunded, later.summary.tax_returned_on_reversed, later.summary.tax_collected === undefined], ['0.00', '35.00', false]);
    assert.equal(later.summary.late_refund_tax, '7.00');
    assert.equal((await ok('GET', `${F}/books?from=${m.from}&to=${m.to}&basis=ACCRUAL`)).tax_bridge.unexplained, '0.00');
    assert.equal((await ok('GET', `${F}/books?from=${month(1).from}&to=${month(1).to}&basis=ACCRUAL`)).tax_bridge.unexplained, '0.00');
  });

  it('a kept deposit adds no tax until the owner reviews it, and then only the owner’s figure', async () => {
    const m = month(1);
    const sale = await hold([custom('100.00')]);
    await ok('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic terms' });
    const p = await pay(sale, '40.00');
    await backdate([['UPDATE sales SET deposit_terms_at = $2, created_at = $2 WHERE id = $1', [sale.id, at(m.day(1))]]]);
    await movePayment(p.id, m.day(2));
    await ok('POST', `/api/sales/${sale.id}/forfeit`, { client_request_id: requestId(), amount: '40.00', confirm: true, override_terms: true, reason: 'Synthetic: customer did not return', forfeited_on: m.day(3),
      // The time travel leaves the agreement day at today, so these are terms agreed after payment.
      customer_agreement: { agreed_on: today, channel: 'EMAIL', amount: '40.00', words: 'Synthetic: I agree that you keep this amount' } }, 201);
    let r = await report(m);
    assert.deepEqual([r.summary.kept_deposit_tax, r.deposits.kept.length, r.status], ['0.00', 1, 'PROVISIONAL']);
    assert.match(r.reasons.join(' '), /waiting for your tax review/);
    const f = await one('SELECT id FROM deposit_forfeitures WHERE sale_id = $1', [sale.id]);
    await ok('POST', `/api/admin/forfeitures/${f.id}/tax-review`, { note: 'Synthetic review', tax_adjustment: '2.80' });
    r = await report(m);
    assert.equal(r.summary.kept_deposit_tax, '2.80');
    assert.equal(r.items.filter((i) => i.type === 'KEPT_DEPOSIT')[0].tax, '2.80');
  });

  it('a reopened sale is left out and listed, and comes back with its own date', async () => {
    const m = month(2);
    const x = await sell([custom('70.00')], m.day(12));
    const before_ = await report(m);
    await ok('POST', `/api/payments/${x.payment.id}/void`, { reason: 'Synthetic: entered twice', confirm_no_money_moved: true, evidence: 'Synthetic: the cash box was counted and holds nothing from this sale' });
    const open = await report(m);
    assert.equal(open.left_out.reopened[0].sale_id, x.sale.id);
    assert.equal(cents(before_.summary.tax_collected) - cents(open.summary.tax_collected), 490);
    assert.equal(open.status, 'PROVISIONAL');
    const held = await ok('GET', `/api/sales/${x.sale.id}`);
    await pay(held, held.total);
    await complete(held);
    const again = await report(m);
    assert.equal(again.summary.tax_collected, before_.summary.tax_collected);
    // The sale keeps its date. On the cash basis the replacement money counts when it was received (today), never
    // backdated, and both months say the legal treatment is not settled.
    const mine = (r) => r.items.filter((i) => i.sale_id === x.sale.id && i.type === 'SALE').map((i) => [i.sale_date, i.on, i.tax]);
    assert.deepEqual(mine(again), [[m.day(12), m.day(12), '4.90']]);
    const [then, now] = [await report(m, 'CASH'), await report(month(0), 'CASH')];
    assert.deepEqual([mine(then), mine(now)], [[], [[m.day(12), today, '4.90']]]);
    for (const r of [then, now]) assert.match(r.reasons.join(' '), /replacement payment received in another month.*#\d+.*not settled/);
    assert.doesNotMatch(again.reasons.join(' '), /replacement payment/);
    const books = await ok('GET', `${F}/books?from=${m.from}&to=${m.to}&basis=ACCRUAL`);
    assert.equal(books.bridge.unexplained, '0.00');
  });

  it('use tax: state and local at the rate of the day of use, credits only where allowed, never twice', async () => {
    const m = month(1);
    S.useMonth = m;
    const base = { source: 'OUT_OF_STATE', determination: 'TAXABLE', determination_note: 'Synthetic: bought online without tax', purchase_date: m.day(1),
      use_date: m.day(4), description: 'Synthetic display stands', tax_location_id: P.north };
    const add = (extra) => ({ client_request_id: requestId(), ...base, vendor: `Synthetic seller ${next()}`, purchase_amount: '800.00', taxable_amount: '800.00', ...extra });
    const get = async (id) => one('SELECT state_tax, local_tax FROM use_tax_items WHERE id = $1', [id]);
    const none = await ok('POST', `${F}/tax/use`, add({}), 201);
    assert.deepEqual(await get(none.id), { state_tax: '32.00', local_tax: '24.00' });
    const credited = await ok('POST', `${F}/tax/use`, add({ purchase_amount: '900.00', taxable_amount: '900.00', paid_in: 'OTHER_STATE', paid_state_tax: '45.00',
      claim_credit: true, reciprocity_evidence: 'Synthetic: that state’s notice gives the same credit' }), 201);
    assert.deepEqual(await get(credited.id), { state_tax: '0.00', local_tax: '27.00' });
    const unconfirmed = await ok('POST', `${F}/tax/use`, add({ paid_in: 'OTHER_STATE', paid_state_tax: '20.00' }), 201);
    assert.deepEqual(await get(unconfirmed.id), { state_tax: '32.00', local_tax: '24.00' }, 'recorded, not credited');
    const abroad = await ok('POST', `${F}/tax/use`, add({ paid_in: 'FOREIGN', paid_state_tax: '100.00' }), 201);
    assert.deepEqual(await get(abroad.id), { state_tax: '32.00', local_tax: '24.00' });
    const lower = await ok('POST', `${F}/tax/use`, add({ source: 'GEORGIA_LOWER_RATE', paid_in: 'GEORGIA', paid_state_tax: '32.00', paid_local_tax: '16.00' }), 201);
    assert.deepEqual(await get(lower.id), { state_tax: '0.00', local_tax: '8.00' });
    is(await api('POST', `${F}/tax/use`, add({ paid_in: 'OTHER_STATE', paid_state_tax: '10.00', claim_credit: true })), 400, 'INVALID_INPUT');
    is(await api('POST', `${F}/tax/use`, add({ paid_in: 'FOREIGN', paid_state_tax: '10.00', claim_credit: true, reciprocity_evidence: 'Synthetic: a long enough statement' })), 400);
    is(await api('POST', `${F}/tax/use`, add({ use_date: '2019-01-01', purchase_date: '2019-01-01' })), 409, 'NO_RATE');
    is(await api('POST', `${F}/tax/use`, add({ tax_location_id: P.outside })), 409, 'NOT_A_GEORGIA_COUNTY');

    // The same purchase again: the same request returns it, another request is refused.
    const body = add({ invoice_reference: 'SYN-INV-9', vendor: 'Synthetic Frames Co' });
    const once = await ok('POST', `${F}/tax/use`, body, 201);
    const replay = await ok('POST', `${F}/tax/use`, body);
    assert.equal(replay.id, once.id);
    is(await api('POST', `${F}/tax/use`, { ...body, client_request_id: requestId() }), 409, 'DUPLICATE_USE_TAX');
    is(await api('POST', `${F}/tax/use`, { ...body, client_request_id: requestId(), invoice_reference: '' }), 409, 'POSSIBLE_DUPLICATE');
    is(await api('POST', `${F}/tax/use`, { ...body, description: 'Changed' }), 409, 'IDEMPOTENCY_CONFLICT');

    // Linked to the expense that paid for it: the price stays there and only the tax is added to the costs.
    const expense = (await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'EXHIBITION', currency: 'USD', amount: '100.00',
      expense_date: m.day(4), description: 'Synthetic easel' }, 201)).expense;
    const profitBefore = await ok('GET', `${F}/report?from=${m.from}&to=${m.to}`);
    const linked = await ok('POST', `${F}/tax/use`, add({ purchase_amount: '100.00', taxable_amount: '100.00', finance_entry_id: expense.id }), 201);
    is(await api('POST', `${F}/tax/use`, add({ purchase_amount: '100.00', taxable_amount: '100.00', finance_entry_id: expense.id })), 409, 'DUPLICATE_USE_TAX');
    const profitAfter = await ok('GET', `${F}/report?from=${m.from}&to=${m.to}`);
    assert.equal(profitAfter.operating.expenses, profitBefore.operating.expenses);
    assert.equal(cents(profitBefore.operating.operating_profit) - cents(profitAfter.operating.operating_profit), 700);

    // Undecided and not taxable carry no amount; a mistake is reversed, never edited.
    const undecided = await ok('POST', `${F}/tax/use`, add({ determination: 'UNDECIDED', taxable_amount: '', tax_location_id: null }), 201);
    assert.deepEqual(await get(undecided.id), { state_tax: null, local_tax: null });
    let r = await report(m);
    assert.match(r.reasons.join(' '), /use tax decision/);
    await ok('POST', `${F}/tax/use/${linked.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: entered on the wrong purchase' }, 201);
    await ok('POST', `${F}/tax/use/${undecided.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: decided elsewhere' }, 201);
    r = await report(m);
    assert.deepEqual([r.summary.use_tax_state, r.summary.use_tax_local],
      [money(3200 + 0 + 3200 + 3200 + 0 + 3200), money(2400 + 2700 + 2400 + 2400 + 800 + 2400)]);
    assert.equal(total(r.use_tax_lines, (l) => l.state_tax), r.summary.use_tax_state);
    assert.equal(total(r.use_tax_lines, (l) => l.local_tax), r.summary.use_tax_local);
    assert.deepEqual([...new Set(r.use_tax_lines.map((l) => `${l.reason_code}/${l.county_code}`))].sort(), ['01/901', '03/000', '04/901']);
    await assert.rejects(q('UPDATE use_tax_items SET local_tax = 0 WHERE id = $1', [none.id]), /cannot be changed/);
    await assert.rejects(q('DELETE FROM use_tax_items WHERE id = $1', [none.id]), /permanent/);
    await assert.rejects(q(`INSERT INTO use_tax_items (client_request_id, request_hash, source, determination, determination_note, purchase_date, use_date, vendor, description,
        purchase_amount, taxable_amount, tax_location_id, county_code, state_rate, local_rate, tax_rate_id, state_tax, local_tax, created_by)
      SELECT 'pos13-direct-sql', request_hash, source, determination, determination_note, purchase_date, use_date, 'Synthetic direct', description,
        purchase_amount, taxable_amount, tax_location_id, county_code, state_rate, local_rate, tax_rate_id, 0, 0, created_by FROM use_tax_items WHERE id = $1`, [none.id]), /ck_use_tax_sums/);
  });

  it('a filing is kept as it was: one per period and revision, lost replies and simultaneous requests included', async () => {
    const m = S.first;
    const r = await report(m);
    is(await api('POST', `${F}/tax/filings`, fileBody(r, { expected_hash: 'f'.repeat(64) })), 409, 'WORKSHEET_CHANGED');
    is(await api('POST', `${F}/tax/filings`, fileBody(r, { filed_on: m.to })), 400, 'FILED_TOO_EARLY');
    is(await api('POST', `${F}/tax/filings`, fileBody(r, { period_start: m.day(2) })), 400);
    const current = { from: month(0).from, to: month(0).to };
    const now = await report(current);
    is(await api('POST', `${F}/tax/filings`, fileBody(now)), 409, 'PERIOD_NOT_ENDED');
    assert.equal(await count('tax_filings'), 0);

    const body = fileBody(r);
    const [one_, two] = await Promise.all([api('POST', `${F}/tax/filings`, body), api('POST', `${F}/tax/filings`, body)]);
    assert.deepEqual([one_.status, two.status].sort(), [200, 201], `${one_.text} ${two.text}`);
    assert.equal(one_.body.id, two.body.id);
    S.filing = one_.body.id;
    assert.equal((await ok('POST', `${F}/tax/filings`, body)).id, S.filing, 'a lost reply, sent again');
    is(await api('POST', `${F}/tax/filings`, fileBody(r)), 409, 'ALREADY_FILED');
    const overlap = await report({ from: month(5).from, to: m.to });
    is(await api('POST', `${F}/tax/filings`, fileBody(overlap)), 409, 'PERIOD_OVERLAPS');
    assert.equal(await count('tax_filings'), 1);
    await assert.rejects(q('UPDATE tax_filings SET reported_amount = 0 WHERE id = $1', [S.filing]), /permanent/);
    await assert.rejects(q('DELETE FROM tax_filings WHERE id = $1', [S.filing]), /permanent/);
    await assert.rejects(q(`INSERT INTO tax_filings (period_start, period_end, revision, figures, filed_on, basis, reported_amount, figures_hash, client_request_id, request_hash, created_by)
      VALUES ($1, $2, 1, '{}', $3, 'ACCRUAL', 0, 'x', 'pos13-direct-filing', 'x', 'direct')`, [m.from, m.to, today]), /numbered in order/);
  });

  it('payments to the state: partly paid, paid, overpaid, reversed, never twice, never also an expense', async () => {
    const m = S.first;
    const due = (await report(m)).standing.reported_amount;
    const paid = (amount, extra = {}) => ({ client_request_id: requestId(), period_start: m.from, period_end: m.to, paid_on: today, amount, reference: `SYN-PAY-${next()}`, ...extra });
    assert.equal((await report(m)).standing.status, 'UNPAID');
    is(await api('POST', `${F}/tax/payments`, { ...paid('1.00'), period_start: month(3).from, period_end: month(3).to }), 409, 'NOT_FILED');
    const part = paid('10.00');
    const first = await ok('POST', `${F}/tax/payments`, part, 201);
    assert.equal((await ok('POST', `${F}/tax/payments`, part)).id, first.id);
    is(await api('POST', `${F}/tax/payments`, { ...part, client_request_id: requestId() }), 409, 'DUPLICATE_TAX_PAYMENT');
    let r = await report(m);
    assert.deepEqual([r.standing.status, r.standing.paid, r.standing.outstanding], ['PARTLY_PAID', '10.00', money(cents(due) - 1000)]);
    await ok('POST', `${F}/tax/payments`, paid(money(cents(due) - 1000)), 201);
    assert.equal((await report(m)).standing.status, 'PAID');
    const extra = await ok('POST', `${F}/tax/payments`, paid('5.00'), 201);
    assert.deepEqual([(await report(m)).standing.status, (await report(m)).standing.outstanding], ['OVERPAID', '-5.00']);
    await ok('POST', `${F}/tax/payments/${extra.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: typed by mistake' }, 201);
    assert.equal((await report(m)).standing.status, 'PAID');
    await assert.rejects(q('UPDATE tax_payments SET amount = 1 WHERE id = $1', [first.id]), /cannot be changed/);
    await assert.rejects(q('DELETE FROM tax_payments WHERE id = $1', [first.id]), /permanent/);

    const expense = { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '10.00', expense_date: today, description: 'Synthetic tax typed as expense' };
    is(await api('POST', `${F}/expenses`, expense), 409, 'ALREADY_TAX_PAYMENT');
  });

  it('changes after a filing are flagged with their dates; the filing stays; an amendment records the new figures', async () => {
    const m = S.first;
    const kept = await ok('GET', `${F}/tax/filings/${S.filing}`);
    const filedExport = (await download(`/tax/filings/${S.filing}/export?sheet=sales`)).text;
    assert.equal((await report(m)).changes.length, 0);
    // A refund, a correction, a reopening and a past sale entered late are all still allowed.
    await giveBack(S.b.sale, 'CORRECTION', undefined, today);
    await ok('POST', `/api/payments/${S.c.payment.id}/void`, { reason: 'Synthetic: the money never arrived', confirm_no_money_moved: true, evidence: 'Synthetic: the cash box was counted and holds nothing from this sale' });
    const added = await past(m.day(27), [custom('10.00')], { location: P.north, state: '0.40', local: '0.30', totalPaid: '10.70' });

    const r = await report(m);
    assert.deepEqual(r.changes.map((c) => [c.change, c.type, c.sale_id]).sort((a, b) => a[2] - b[2] || a[1].localeCompare(b[1])), [
      ['ADDED', 'CORRECTION', S.b.sale.id], ['ADDED', 'TAX_HELD', S.b.sale.id], ['REMOVED', 'SALE', S.c.sale.id], ['ADDED', 'SALE', added.id]]);
    for (const c of r.changes) assert.equal(c.changed_on, today, `${c.type} carries the day it was recorded`);
    assert.equal(r.changes.find((c) => c.type === 'CORRECTION').on, m.day(16), 'the original date is kept');
    assert.equal(r.standing.changed_since_filing, 4);
    // The voided sale's 4.00 leaves and 0.70 arrives; the reversed sale's 12.00 stays, because its money is still held.
    assert.equal(r.standing.estimate_change, '-3.30');
    const still = await ok('GET', `${F}/tax/filings/${S.filing}`);
    assert.deepEqual(still.figures, kept.figures, 'the filing is not rewritten');
    assert.equal((await download(`/tax/filings/${S.filing}/export?sheet=sales`)).text, filedExport, 'nor is its file');

    is(await api('POST', `${F}/tax/filings`, fileBody(r, { expected_revision: 1 })), 400, 'REASON_REQUIRED');
    is(await api('POST', `${F}/tax/filings`, fileBody(r, { expected_revision: 1, amendment_reason: 'Synthetic amendment', basis: 'CASH' })), 409, 'BASIS_OF_AMENDMENT');
    const amended = await ok('POST', `${F}/tax/filings`, fileBody(r, { expected_revision: 1, amendment_reason: 'Synthetic: a correction and a late entry' }), 201);
    const after_ = await report(m);
    assert.deepEqual([after_.filings.map((f) => f.revision), after_.changes.length, after_.standing.revision, after_.standing.status], [[1, 2], 0, 2, 'OVERPAID']);
    assert.notEqual(amended.id, S.filing);
    assert.deepEqual((await ok('GET', `${F}/tax/filings/${S.filing}`)).figures, kept.figures);
    const periods = await ok('GET', `${F}/tax/periods`);
    const listed = periods.periods.find((p) => p.period_start === m.from);
    assert.deepEqual([listed.filed, listed.revision, listed.status], [true, 2, 'OVERPAID']);
    assert.equal(periods.elected_basis, 'ACCRUAL');
    assert.ok(periods.periods.some((p) => p.status === 'NOT_FILED' && p.period_start === month(1).from));
  });

  it('the owner’s own adjustment is kept, reversible, and counted once', async () => {
    const m = month(1);
    const base = (await report(m)).summary.estimated_due;
    const body = { client_request_id: requestId(), date: m.day(9), direction: 'LOWER', amount: '3.00', reason: 'Synthetic credit memorandum 14',
      evidence_reference: 'SYN-MEMO-14', tax_location_id: P.north };
    const { evidence_reference, ...unsupported } = body;
    is(await api('POST', `${F}/tax/adjustments`, { ...unsupported, client_request_id: requestId() }), 400, 'INVALID_INPUT');
    is(await api('POST', `${F}/tax/adjustments`, { ...body, client_request_id: requestId(), tax_location_id: undefined }), 400, 'INVALID_INPUT');
    is(await api('POST', `${F}/tax/adjustments`, { ...body, client_request_id: requestId(), tax_location_id: P.outside }), 409, 'NOT_A_GEORGIA_COUNTY');
    await assert.rejects(q("INSERT INTO finance_entries (kind, entry_date, amount, description, created_by) VALUES ('TAX_ADJUSTMENT', $1, 1, 'direct', 'direct')", [today]), /ck_finance_entries_evidence/);
    assert.ok(evidence_reference);
    const made = await ok('POST', `${F}/tax/adjustments`, body, 201);
    assert.equal((await ok('POST', `${F}/tax/adjustments`, body)).id, made.id);
    assert.equal(cents(base) - cents((await report(m)).summary.estimated_due), 300);
    await ok('POST', `${F}/tax/adjustments/${made.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: memorandum withdrawn' }, 201);
    assert.equal((await report(m)).summary.estimated_due, base);
    const [kept] = (await ok('GET', `${F}/tax/adjustments?from=${m.from}&to=${m.to}`)).adjustments;
    assert.deepEqual([kept.reversed_by_id > 0, kept.evidence_reference, kept.county_code], [true, 'SYN-MEMO-14', '901']);
  });

  it('the books tie sales in the tax worksheet to the profit report with nothing unexplained', async () => {
    for (let back = 6; back >= 1; back -= 1) {
      const m = month(back);
      const b = await ok('GET', `${F}/books?from=${m.from}&to=${m.to}&basis=ACCRUAL`);
      assert.equal(b.bridge.unexplained, '0.00', `${m.from} ${JSON.stringify(b.bridge)}`);
      const p = await ok('GET', `${F}/report?from=${m.from}&to=${m.to}`);
      assert.equal(b.profit.overall_profit, p.operating.overall_profit);
    }
    const all = await ok('GET', `${F}/books?from=${month(6).from}&to=${month(0).to}&basis=CASH`);
    assert.equal(all.bridge.unexplained, '0.00');
    assert.equal(all.status, 'PROVISIONAL');
    assert.ok(all.profit.missing_cost_lines > 0, 'commissions have no cost yet, and the books say so');
    assert.match(all.reasons.join(' '), /no known cost/);
  });

  it('exports tie to the reports, neutralise formulas, and carry no customer or bank details', async () => {
    const m = { from: month(6).from, to: month(0).to };
    const range = `from=${m.from}&to=${m.to}&basis=ACCRUAL`;
    await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '12.34', expense_date: today,
      description: 'Synthetic narrative one', vendor: '=HYPERLINK("http://example.invalid","x")', reference: '@SUM(A1)', duplicate_reason: 'Synthetic' }, 201);
    await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '0.99', expense_date: today,
      description: 'Synthetic narrative two', vendor: '-2+3 Synthetic', reference: '4111 1111 1111 1111' }, 201);
    await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '1.11', expense_date: today,
      description: 'Card 4111 1111 1111 1111 used', vendor: '\tTabbed' }, 201);
    const narrated = await sell([custom('15.00', { title: 'Synthetic narrative title' })], null, { customer: { name: 'Zed Private', email: 'zed@example.invalid', phone: '555-0100' } });

    const tax = await report(m);
    const sales = csvRows((await download(`/export/sales?${range}`)).text);
    const counted = sales.filter((x) => x.counted_in_tax === 'YES');
    assert.equal(total(counted, (x) => x.tax), tax.summary.tax_collected);
    assert.equal(total(counted, (x) => x.taxable), tax.summary.taxable_sales);
    assert.equal(total(counted, (x) => x.exempt), tax.summary.exempt_sales);

    const liabilities = csvRows((await download(`/export/tax-liabilities?${range}`)).text);
    assert.equal(liabilities.find((x) => x.item === 'estimated_due').amount, tax.summary.estimated_due);
    assert.equal(liabilities[0].figures_status, 'PROVISIONAL');

    const paid = csvRows((await download(`/export/payments?${range}`)).text);
    const back = csvRows((await download(`/export/refunds?${range}`)).text);
    const raw = await one("SELECT coalesce(sum(amount) FILTER (WHERE kind <> 'REFUND' AND status <> 'VOID'), 0) AS a, coalesce(sum(amount) FILTER (WHERE kind = 'REFUND' AND status <> 'VOID'), 0) AS b FROM payments");
    assert.equal(total(paid.filter((x) => x.status !== 'VOID'), (x) => x.amount), money(cents(raw.a)));
    assert.equal(total(back.filter((x) => x.status !== 'VOID'), (x) => x.amount), money(cents(raw.b)));

    const profit = await ok('GET', `${F}/report?from=${m.from}&to=${m.to}`);
    const expenses = csvRows((await download(`/export/expenses?${range}`)).text);
    assert.equal(total(expenses.filter((x) => x.nature === 'OPERATING'), (x) => x.usd_amount), profit.operating.expenses);
    const cogs = csvRows((await download(`/export/cogs?${range}`)).text);
    assert.equal(total(cogs.filter((x) => x.cogs !== 'UNKNOWN'), (x) => x.cogs), profit.sales.cogs);
    assert.equal(cogs.filter((x) => x.cogs === 'UNKNOWN').length, profit.sales.missing_cost_lines);

    const books = await ok('GET', `${F}/books?${range}`);
    const sheet = csvRows((await download(`/export/reconciliation?${range}`)).text);
    // Nothing sold in this range has a cost yet: the screens call the profit unknown, and so does the file.
    assert.equal(books.profit_scope.costed_lines, 0);
    assert.equal(sheet.find((x) => x.item === 'overall_profit').amount, 'UNKNOWN');
    assert.equal(sheet.find((x) => x.item === 'unexplained').amount, '0.00');
    // With one cost recorded the file states the profit, and it ties to the books.
    await ok('POST', `${F}/costs/lines/${await lineId(narrated.sale.id)}`, { client_request_id: requestId(), expected_version: 0, status: 'COMPLETE', amount: '5.00', currency: 'USD', reason: 'Synthetic: materials' }, 201);
    const costed = await ok('GET', `${F}/books?${range}`);
    assert.equal(costed.profit_scope.costed_lines, 1);
    const stated = csvRows((await download(`/export/reconciliation?${range}`)).text);
    for (const item of ['cogs', 'gross_profit', 'operating_profit', 'overall_profit']) assert.equal(stated.find((x) => x.item === item).amount, costed.profit[item], item);
    csvRows((await download(`/export/filings?${range}`)).text);

    const everything = await Promise.all(['sales', 'payments', 'refunds', 'expenses', 'cogs', 'tax-liabilities', 'filings', 'reconciliation']
      .map(async (n) => (await download(`/export/${n}?${range}`)).text));
    const text = everything.join('\n');
    assert.doesNotMatch(text, /Zed Private|zed@example|555-0100|4111 1111|4111111111111111/);
    assert.doesNotMatch(text, /(^|,)"[=+@\t]/m, 'no cell starts like a formula');
    assert.doesNotMatch(text, /(^|,)"-(?!\d+(\.\d+)?"(,|$))/m, 'a leading minus is only ever a plain number');
    assert.match(text, /"'=HYPERLINK/);
    assert.match(text, /"'-2\+3 Synthetic"/);
    assert.doesNotMatch(text, /narrative/i, 'no description and no custom title leaves in any file');
    const headers = (await download(`/export/sales?${range}`)).headers;
    assert.match(headers.get('content-disposition'), /attachment; filename="chitrakala-sales-.*-PROVISIONAL\.csv"/);
    assert.equal(headers.get('cache-control'), 'no-store');
    is(await send('GET', `${F}/export/users?${range}`, undefined, ownerToken), 400, 'INVALID_INPUT');
  });

  it('refunds spread over separate return records reduce goods and delivery in proportion', async () => {
    const [a, b, c] = [month(2), month(1), month(4)];
    const before_ = [await report(b), await report(month(0))];
    // Goods 100 taxed, delivery 100 not taxed, tax 7: each half of the money back carries half of each.
    const made = await ok('POST', '/api/admin/tax/locations', { name: 'Synthetic venue with untaxed delivery', kind: 'VENUE', state: 'GA', county_code: '904',
      delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests' }, 201);
    await ok('POST', `/api/admin/tax/locations/${made.id}/rates`, { state_rate_percent: '4', local_rate_percent: '3', effective_from: '2020-01-01', source_note: 'invented' }, 201);
    const x = await sell([custom('100.00'), delivery('100.00')], c.day(20), { tax_location_id: made.id });
    assert.equal(x.sale.tax_total, '7.00');
    await giveBack(x.sale, 'RETURN', [{ line_id: await lineId(x.sale.id, 1), quantity: 1 }], a.day(2));
    await giveBack(x.sale, 'RETURN', [{ line_id: await lineId(x.sale.id, 2), quantity: 1 }], a.day(3));
    await refund(x.payment, '100.00', b.day(5));
    await refund(x.payment, '107.00', b.day(6));
    const after_ = await report(b);
    assert.equal(cents(after_.summary.tax_refunded) - cents(before_[0].summary.tax_refunded), 700);
    assert.equal(cents(after_.summary.returned_taxable) - cents(before_[0].summary.returned_taxable), 10000);
    const mine = after_.items.filter((i) => i.sale_id === x.sale.id).map((i) => [i.tax, i.taxable]);
    assert.equal(mine.reduce((n, i) => n + cents(i[0]), 0), -700);
    assert.equal(mine.reduce((n, i) => n + cents(i[1]), 0), -10000);
  });

  it('on the cash basis a correction follows the month the sale was counted in, not the month of receipt', async () => {
    const m = month(3);
    const before_ = await report(m, 'CASH');
    const held = await hold([custom('200.00')]);
    const p = await pay(held, held.total);
    const sale = await complete(held);
    await moveSale(sale.id, m.day(8));
    await backdate([['UPDATE payments SET received_at = $2, created_at = $2 WHERE id = $1', [p.id, at(month(5).day(1))]]]);
    await giveBack({ id: sale.id }, 'CORRECTION', undefined, today);
    const after_ = await report(m, 'CASH');
    assert.equal(after_.summary.taxable_sales, before_.summary.taxable_sales, 'the reversal nets against the sale in its own month');
    assert.equal(cents(after_.summary.tax_collected) - cents(before_.summary.tax_collected), 1400, 'its tax stays: the money has not gone back');
    assert.match(after_.reasons.join(' '), /should go back to the customer.*sales tax on reversed sales/);
    assert.deepEqual(after_.customer_money.find((c) => c.sale_id === sale.id), { sale_id: sale.id, status: after_.customer_money.find((c) => c.sale_id === sale.id).status,
      date: m.day(8), amount: '214.00', reversed: true, tax_in_it: '14.00', tax_not_counted: '0.00' });
  });

  it('a past sale with tax but no recorded rate is unverified, not complete', async () => {
    const m = month(1);
    const added = await past(m.day(2), [custom('50.00')], { location: P.north, totalPaid: '50.00' });
    const r = await report(m);
    assert.equal(r.status, 'PROVISIONAL');
    assert.match(r.reasons.join(' '), /no rate recorded/);
    assert.ok(cents(r.summary.taxable_without_rate) >= 5000, r.summary.taxable_without_rate);
    assert.ok(added.id);
  });

  it('the cost export carries returned pieces, so its total is the profit report’s for any month', async () => {
    const { id: unit } = await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [artwork]);
    await ok('POST', `${F}/costs/units/${unit}`, { client_request_id: requestId(), expected_version: 0, status: 'COMPLETE', amount: '25.00', currency: 'USD', reason: 'Synthetic: maker’s bill' }, 201);
    const x = await sell([{ line_type: 'UNIT', physical_inventory_id: unit, unit_price: '60.00' }], month(2).day(4));
    const line = await lineId(x.sale.id);
    await giveBack(x.sale, 'RETURN', [{ line_id: line, quantity: 1 }], month(1).day(6));
    const back = csvRows((await download(`/export/cogs?from=${month(1).from}&to=${month(1).to}&basis=ACCRUAL`)).text).find((r) => r.entry_id === `L-${line}`);
    assert.deepEqual([back.movement, back.cogs, back.date, back.sale_date], ['RETURNED', '-25.00', month(1).day(6), month(2).day(4)]);
    for (let back = 6; back >= 0; back -= 1) {
      const m = month(back);
      const rows = csvRows((await download(`/export/cogs?from=${m.from}&to=${m.to}&basis=ACCRUAL`)).text);
      const p = await ok('GET', `${F}/report?from=${m.from}&to=${m.to}`);
      assert.equal(total(rows.filter((r) => r.cogs !== 'UNKNOWN'), (r) => r.cogs), p.sales.cogs, m.from);
    }
  });

  it('a purchase or deposit that starts waiting after a filing is flagged', async () => {
    const m = S.first;
    const before_ = (await report(m)).changes.length;
    await ok('POST', `${F}/tax/use`, { client_request_id: requestId(), source: 'OUT_OF_STATE', determination: 'UNDECIDED', determination_note: 'Synthetic: to be checked',
      purchase_date: m.day(1), use_date: m.day(2), description: 'Synthetic late purchase', vendor: 'Synthetic late seller', purchase_amount: '10.00', taxable_amount: '10.00',
      tax_location_id: P.north }, 201);
    const r = await report(m);
    assert.equal(r.changes.length, before_ + 1);
    assert.ok(r.changes.some((c) => c.change === 'ADDED' && c.type === 'UNDECIDED_PURCHASE'));
    assert.equal(r.standing.changed_since_filing, r.changes.length);
  });

  it('an overpaid period does not hide what another owes; months not yet filed count in what is outstanding', async () => {
    const m = S.first;
    const paid = { client_request_id: requestId(), period_start: m.from, period_end: m.to, paid_on: today, amount: '500.00', reference: `SYN-PAY-${next()}` };
    const made = await ok('POST', `${F}/tax/payments`, paid, 201);
    const b = await ok('GET', `${F}/books?from=${month(6).from}&to=${month(0).to}&basis=ACCRUAL`);
    assert.equal(b.tax.filed_outstanding, '0.00');
    assert.ok(cents(b.tax.filed_overpaid) > 0);
    assert.ok(cents(b.tax.unfiled_estimate) > 0 && b.tax.unfiled_months > 0);
    assert.equal(cents(b.tax.outstanding_total), cents(b.tax.filed_outstanding) + cents(b.tax.unfiled_estimate));
    assert.equal(b.tax_bridge.unexplained, '0.00', JSON.stringify(b.tax_bridge));
    assert.ok(b.events.past_sales.count >= 1 && b.events.reopened_sales !== undefined);
    await ok('POST', `${F}/tax/payments/${made.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: typed by mistake' }, 201);
    is(await api('POST', `${F}/tax/payments`, { ...paid, client_request_id: requestId(), paid_on: month(12).from }), 400, 'INVALID_INPUT');
  });

  it('an old record does not stop recent months from being listed', async () => {
    const made = await past('1970-01-05', [custom('10.00')], { location: P.north, totalPaid: '10.00' });
    const periods = await ok('GET', `${F}/tax/periods`);
    assert.ok(periods.periods.some((p) => p.period_start === month(1).from), 'last month is listed');
    assert.ok(made.id);
  });

  it('a filing recorded by mistake is withdrawn once, with a reason, and no longer counts; the record stays', async () => {
    const m = month(2);
    const file = async (from) => ok('POST', `${F}/tax/filings`, fileBody(await report(from), { basis: (await report(from)).expected_basis || 'ACCRUAL' }), 201);
    const wrong = await file(m);
    const payment = await ok('POST', `${F}/tax/payments`, { client_request_id: requestId(), period_start: m.from, period_end: m.to, paid_on: today, amount: '1.00', reference: `SYN-PAY-${next()}` }, 201);
    const body = { client_request_id: requestId(), confirm: true, reason: 'Synthetic: typed against the wrong month' };
    is(await api('POST', `${F}/tax/filings/${wrong.id}/withdraw`, body), 409, 'PAYMENTS_STAND');
    is(await api('POST', `${F}/tax/filings/${wrong.id}/withdraw`, { ...body, confirm: false }), 400);
    is(await api('POST', `${F}/tax/filings/${wrong.id}/withdraw`, body, staffToken), 403);
    await ok('POST', `${F}/tax/payments/${payment.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: recorded against the wrong month' }, 201);
    await ok('POST', `${F}/tax/filings/${wrong.id}/withdraw`, body, 201);
    await ok('POST', `${F}/tax/filings/${wrong.id}/withdraw`, body);
    const r = await report(m);
    assert.deepEqual([r.standing, r.filings.length, r.filings[0].withdrawn_by !== null], [null, 1, true]);
    assert.equal((await ok('GET', `${F}/tax/periods`)).periods.find((p) => p.period_start === m.from).filed, false);
    is(await api('POST', `${F}/tax/payments`, { client_request_id: requestId(), period_start: m.from, period_end: m.to, paid_on: today, amount: '1.00', reference: 'SYN-AFTER' }), 409, 'NOT_FILED');
    await assert.rejects(q('UPDATE tax_filings SET withdrawn_at = NULL, withdrawn_by = NULL, withdrawal_reason = NULL WHERE id = $1', [wrong.id]), /permanent/);
    await assert.rejects(q('DELETE FROM tax_filings WHERE id = $1', [wrong.id]), /permanent/);
    const right = await file(m);
    assert.notEqual(right.id, wrong.id);
    assert.equal((await report(m)).filings.length, 2);
    const rows = csvRows((await download(`/export/filings?from=${m.from}&to=${m.to}&basis=ACCRUAL`)).text).filter((x) => x.entry_type === 'FILING');
    assert.deepEqual(rows.map((x) => [x.amount_counted === '0.00', x.reversed_on !== '']).sort(), [[false, false], [true, true]]);
    // The second record of this month is withdrawn too, so later tests start from one filing.
    await ok('POST', `${F}/tax/filings/${right.id}/withdraw`, { ...body, client_request_id: requestId() }, 201);
  });

  it('an earlier period filed late keeps the basis of its neighbours, and does not change the basis in use', async () => {
    const early = month(5);
    const r = await report(early, 'CASH');
    is(await api('POST', `${F}/tax/filings`, fileBody(r)), 409, 'BASIS_CHANGE');
    await assert.rejects(q(`INSERT INTO tax_filings (period_start, period_end, revision, figures, filed_on, basis, reported_amount, figures_hash, client_request_id, request_hash, created_by)
      VALUES ($1, $2, 1, '{}', $3, 'CASH', 0, 'x', 'pos13-direct-basis', 'x', 'direct')`, [early.from, early.to, today]), /permission from the Department/);
    assert.equal((await ok('GET', `${F}/tax/periods`)).elected_basis, 'ACCRUAL');
  });

  it('exports remove email addresses and telephone numbers from free text, and add up what counts', async () => {
    await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '2.22', expense_date: today,
      description: 'Synthetic narrative kept in the application', vendor: 'Ask someone@example.invalid or (404) 555-0123 or +91 98765 43210' }, 201);
    const range = `from=${month(0).from}&to=${month(0).to}&basis=ACCRUAL`;
    const text = (await download(`/export/expenses?${range}`)).text;
    assert.doesNotMatch(text, /someone@example|555-0123|98765|kept in the application/);
    assert.match(text, /\[email removed\].*\[phone removed\].*\[phone removed\]/);
    const rows = csvRows((await download(`/export/payments?${range}`)).text);
    const raw = await one("SELECT coalesce(sum(amount), 0) AS a FROM payments WHERE kind <> 'REFUND' AND status <> 'VOID' AND (received_at AT TIME ZONE 'America/New_York')::date BETWEEN $1 AND $2", [month(0).from, month(0).to]);
    assert.equal(total(rows, (x) => x.amount_counted), money(cents(raw.a)));
  });

  it('a refund of a past sale already reported is tied, and leaves no unexplained tax', async () => {
    const added = await past(month(3).day(6), [custom('100.00')], { location: P.north, state: '4.00', local: '3.00', totalPaid: '107.00', reported: true });
    const sale = await ok('GET', `/api/sales/${added.id}`);
    const m = month(1);
    await giveBack(sale, 'RETURN', [{ line_id: await lineId(sale.id), quantity: 1 }], m.day(11));
    await refund(sale.payments[0], '107.00', m.day(12));
    const b = await ok('GET', `${F}/books?from=${m.from}&to=${m.to}&basis=ACCRUAL`);
    assert.equal(b.tax_bridge.unexplained, '0.00', JSON.stringify(b.tax_bridge));
    assert.doesNotMatch(b.reasons.join(' '), /not explained/);
  });

  it('a waiting purchase settled with no tax does not leave the filed month marked as changed', async () => {
    const r = await report(S.first);
    const waiting = r.changes.find((c) => c.type === 'UNDECIDED_PURCHASE');
    const item = await one("SELECT id FROM use_tax_items WHERE determination = 'UNDECIDED' ORDER BY id DESC LIMIT 1");
    assert.ok(waiting && item);
    // Filed as an amendment while it waits, then decided: nothing in the figures moves.
    await ok('POST', `${F}/tax/filings`, fileBody(r, { expected_revision: r.standing.revision, amendment_reason: 'Synthetic: filed while a purchase waits' }), 201);
    await ok('POST', `${F}/tax/use/${item.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: decided, not taxable' }, 201);
    const after_ = await report(S.first);
    assert.deepEqual(after_.changes.map((c) => c.change), ['RESOLVED']);
    assert.equal(after_.standing.changed_since_filing, 0);
  });

  it('a payment of tax on a bank statement is set aside as tax paid, not as a cost', async () => {
    const csvText = `Date,Description,Amount\n${today},GA DEPT OF REVENUE SYNTHETIC,-10.00\n`;
    const mapping = { date: 'Date', description: 'Description', amount: 'Amount', date_format: 'YMD' };
    const upload = { source: 'BANK', account: 'Synthetic checking', account_last4: '4321', new_account: true, content: csvText, mapping };
    const preview_ = await ok('POST', `${F}/bank/imports/preview`, upload);
    await ok('POST', `${F}/bank/imports`, { ...upload, client_request_id: requestId(), expected_hash: preview_.hash }, 201);
    const line = await one('SELECT id FROM bank_transactions ORDER BY id DESC LIMIT 1');
    const match = { kind: 'NO_RECORD', classification: 'TAX_PAYMENT', note: 'Synthetic sales tax for that month', lines: [{ id: line.id }], payments: [], expenses: [] };
    const shown = await ok('POST', `${F}/bank/matches/preview`, match);
    await ok('POST', `${F}/bank/matches`, { ...match, client_request_id: requestId(), expected_hash: shown.hash }, 201);
    const b = await ok('GET', `${F}/books?from=${month(0).from}&to=${month(0).to}&basis=ACCRUAL`);
    assert.deepEqual(b.money.set_aside.find((x) => x.classification === 'TAX_PAYMENT').total, '-10.00');
    assert.equal(b.profit.expenses, (await ok('GET', `${F}/report?from=${month(0).from}&to=${month(0).to}`)).operating.expenses);
  });

  it('a reversed sale keeps its tax and is named as money owed until the money goes back', async () => {
    const made = await ok('POST', '/api/admin/tax/locations', { name: 'Synthetic reversal venue', kind: 'VENUE', state: 'GA', county_code: '905', delivery_taxable: true }, 201);
    await ok('POST', `/api/admin/tax/locations/${made.id}/rates`, { state_rate_percent: '4', local_rate_percent: '3', effective_from: '2020-01-01', source_note: 'invented' }, 201);
    const [m, later] = [month(2), month(1)];
    const x = await sell([custom('100.00')], m.day(21), { tax_location_id: made.id });
    await giveBack(x.sale, 'CORRECTION', undefined, m.day(22));
    const owedOf = (r) => r.customer_money.filter((c) => c.sale_id === x.sale.id).map((c) => [c.amount, c.tax_in_it]);
    let r = await report(m);
    assert.deepEqual([county(r, '905').taxable_sales, county(r, '905').tax_collected, owedOf(r), r.status], ['0.00', '7.00', [['107.00', '7.00']], 'PROVISIONAL']);
    // A later month says so too, without counting the money twice.
    assert.match((await report(later)).notes.join(' '), /earlier periods still hold/);
    await refund(x.payment, '50.00', later.day(4));
    await refund(x.payment, '57.00', later.day(5));
    r = await report(m);
    assert.deepEqual([county(r, '905').tax_collected, owedOf(r)], ['7.00', []], 'the month of the sale does not change when the money goes back');
    const back = await report(later);
    assert.equal(county(back, '905').tax_collected, '-7.00', 'it comes off in the month it goes back');
    for (const range of [m, later]) assert.equal((await ok('GET', `${F}/books?from=${range.from}&to=${range.to}&basis=ACCRUAL`)).tax_bridge.unexplained, '0.00');
  });

  it('a payment can never stand without its filing, whichever is asked first', async () => {
    const m = month(2);
    const orphans = async () => (await one(`SELECT count(*)::int AS n FROM tax_payments p WHERE p.reversed_at IS NULL AND NOT EXISTS
      (SELECT 1 FROM tax_filings f WHERE f.withdrawn_at IS NULL AND f.period_start = p.period_start AND f.period_end = p.period_end)`)).n;
    const standingFiling = async () => {
      const r = await report(m);
      const latest = r.filings.filter((f) => !f.withdrawn_at).at(-1);
      return latest ? latest.id : (await ok('POST', `${F}/tax/filings`, fileBody(r, { basis: r.expected_basis || 'ACCRUAL' }), 201)).id;
    };
    for (let i = 0; i < 6; i += 1) {
      const id = await standingFiling();
      const paid = { client_request_id: requestId(), period_start: m.from, period_end: m.to, paid_on: today, amount: '2.00', reference: `SYN-RACE-${next()}` };
      const gone = { client_request_id: requestId(), confirm: true, reason: 'Synthetic: raced withdrawal' };
      const both = [() => api('POST', `${F}/tax/payments`, paid), () => api('POST', `${F}/tax/filings/${id}/withdraw`, gone)];
      const [a, b] = await Promise.all((i % 2 ? both.reverse() : both).map((go) => go()));
      assert.equal([a, b].filter((x) => x.status === 201).length, 1, `${a.text} ${b.text}`);
      assert.equal(await orphans(), 0);
      for (const p of await q('SELECT id FROM tax_payments WHERE period_start = $1 AND reversed_at IS NULL', [m.from])) {
        await ok('POST', `${F}/tax/payments/${p.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: tidy up' }, 201);
      }
    }
    // Straight at the database, each order: the second waits for the first and is then refused.
    const id = await standingFiling();
    const insert = (c, ref_) => c.query(`INSERT INTO tax_payments (period_start, period_end, paid_on, amount, total_paid, reference, client_request_id, request_hash, created_by)
      VALUES ($1, $2, $3, 3, 3, $4, $4, 'x', 'direct')`, [m.from, m.to, today, ref_]);
    const withdraw = (c) => c.query("UPDATE tax_filings SET withdrawn_at = now(), withdrawn_by = 'direct', withdrawal_reason = 'Synthetic direct' WHERE id = $1", [id]);
    for (const order of [['pay', 'withdraw'], ['withdraw', 'pay']]) {
      const [c1, c2] = [await db.connect(), await db.connect()];
      try {
        await c1.query('BEGIN'); await c2.query('BEGIN');
        const run = { pay: (c) => insert(c, `SYN-DIRECT-${next()}`), withdraw };
        await run[order[0]](c1);
        const second = run[order[1]](c2).then(() => 'done', (e) => e.message);
        await new Promise((res) => setTimeout(res, 300));
        await c1.query('COMMIT');
        assert.match(await second, order[0] === 'pay' ? /reverse the tax payments/ : /record the filing/);
        await c2.query('ROLLBACK');
        assert.equal(await orphans(), 0);
      } finally { c1.release(); c2.release(); }
      if (order[0] === 'pay') {
        for (const p of await q('SELECT id FROM tax_payments WHERE period_start = $1 AND reversed_at IS NULL', [m.from])) {
          await ok('POST', `${F}/tax/payments/${p.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: tidy up' }, 201);
        }
      }
    }
  });

  it('one payment is split between periods but never counted twice, and a statement line counts only when confirmed', async () => {
    const [a, b, c] = [month(2), month(3), month(4)];
    const fileOf = async (m) => {
      const r = await report(m);
      const latest = r.filings.filter((f) => !f.withdrawn_at).at(-1);
      return latest || (await ok('POST', `${F}/tax/filings`, fileBody(r, { basis: r.expected_basis || 'ACCRUAL' }), 201), (await report(m)).filings.at(-1));
    };
    const first = await fileOf(a);
    const other = await report(b);
    is(await api('POST', `${F}/tax/filings`, fileBody(await report(b, other.expected_basis || 'ACCRUAL'), { confirmation_reference: ' ' + first.confirmation_reference.toLowerCase() })), 409, 'DUPLICATE_CONFIRMATION');
    await fileOf(b);
    await fileOf(c);
    const now = `from=${month(0).from}&to=${month(0).to}&basis=ACCRUAL`;
    const books = () => ok('GET', `${F}/books?${now}`);
    const paidBefore = cents((await books()).money.tax_paid);

    // A statement line of 10.00 is already set aside. One payment of 10.00: 4.00 of it for the first period.
    const part = (m, amount, extra = {}) => ({ client_request_id: requestId(), period_start: m.from, period_end: m.to, paid_on: today, amount, total_paid: '10.00', reference: 'SYN-SHARED-1', ...extra });
    await ok('POST', `${F}/tax/payments`, part(a, '4.00'), 201);
    let bk = await books();
    assert.equal(cents(bk.money.tax_paid) - paidBefore, 1000, 'the money that left is the whole payment');
    assert.match(bk.reasons.join(' '), /\$6\.00 of money paid to the state is not recorded against any period/);

    is(await api('POST', `${F}/tax/payments`, part(a, '1.00', { reference: 'syn shared1' })), 409, 'DUPLICATE_TAX_PAYMENT', 'one part for a period');
    is(await api('POST', `${F}/tax/payments`, part(b, '6.00', { total_paid: undefined })), 409, 'CONFIRMATION_REUSED', 'another whole amount');
    is(await api('POST', `${F}/tax/payments`, part(b, '6.00', { paid_on: month(1).day(3) })), 409, 'CONFIRMATION_REUSED', 'another date');
    is(await api('POST', `${F}/tax/payments`, part(b, '7.00', { reference: 'syn.shared.1' })), 409, 'PAYMENT_ALLOCATED');
    is(await api('POST', `${F}/tax/payments`, part(b, '11.00')), 400, 'INVALID_INPUT');
    is(await api('POST', `${F}/tax/payments`, part(b, '6.00', { reference: '---' })), 400, undefined, 'a confirmation needs letters or digits');
    const direct = (client, m, amount, total, ref_, id) => client.query(`INSERT INTO tax_payments (period_start, period_end, paid_on, amount, total_paid, reference, client_request_id, request_hash, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'x', 'direct')`, [m.from, m.to, today, amount, total, ref_, id]);
    await assert.rejects(direct(db, b, 4, 11, 'syn-shared-1', 'pos14-direct-total'), /another total or date/);
    await assert.rejects(direct(db, b, 7, 10, 'syn-shared-1', 'pos14-direct-over'), /cannot take more than was paid/);
    await assert.rejects(direct(db, a, 1, 10, 'syn.shared.1', 'pos14-direct-again'), /uq_tax_payments_reference/);
    await assert.rejects(direct(db, b, 4, 3, 'SYN-OTHER', 'pos14-direct-part'), /ck_tax_payments_part|cannot take more/);

    // Two periods claiming the rest at the same moment: one gets it.
    const [c1, c2] = [await db.connect(), await db.connect()];
    try {
      await c1.query('BEGIN'); await c2.query('BEGIN');
      await direct(c1, b, 6, 10, 'SYN-SHARED-1', 'pos14-race-b');
      const second = direct(c2, c, 6, 10, 'SYN-SHARED-1', 'pos14-race-c').then(() => 'done', (e) => e.message);
      await new Promise((res) => setTimeout(res, 300));
      await c1.query('COMMIT');
      assert.match(await second, /cannot take more than was paid/);
      await c2.query('ROLLBACK');
    } finally { c1.release(); c2.release(); }
    bk = await books();
    assert.doesNotMatch(bk.reasons.join(' '), /not recorded against any period/);
    assert.equal(cents(bk.money.tax_paid) - paidBefore, 1000, 'two parts are still one payment of 10.00');

    // The line of the same amount is only suggested.
    const entry = async (m = a) => (await report(m)).payments.find((p) => p.reference === 'SYN-SHARED-1' && !p.reversed_at);
    let seen = await entry();
    assert.deepEqual([seen.confirmation, seen.total_paid, seen.unallocated], [null, '10.00', '0.00']);
    const line = seen.suggestions.find((x) => x.date === today);
    assert.ok(line && line.suggested, JSON.stringify(seen.suggestions));
    assert.equal((await report(a)).unconfirmed_bank_lines.length, 1);
    assert.match(bk.reasons.join(' '), /statement line classified as a tax payment is not matched to a recorded tax payment/);
    assert.match(bk.reasons.join(' '), /recorded tax payments? (is|are) not matched to a statement line/);

    const confirm = { client_request_id: requestId(), payment_id: seen.id, line_id: line.line_id };
    const made = await ok('POST', `${F}/tax/bank-confirmations`, confirm, 201);
    assert.equal((await ok('POST', `${F}/tax/bank-confirmations`, confirm)).id, made.id);
    assert.equal((await ok('POST', `${F}/tax/bank-confirmations`, { ...confirm, client_request_id: requestId() })).id, made.id);
    assert.equal((await entry(b)).confirmation.date, today, 'confirmed for every period the payment paid');
    assert.equal((await report(a)).unconfirmed_bank_lines.length, 0);
    assert.ok((await books()).tax_bank.unconfirmed_payments.every((p) => p.reference !== 'SYN-SHARED-1'));

    // The line stands for this payment only.
    const twin = await ok('POST', `${F}/tax/payments`, part(c, '10.00', { reference: 'SYN-TWIN-10' }), 201);
    is(await api('POST', `${F}/tax/bank-confirmations`, { client_request_id: requestId(), payment_id: twin.id, line_id: line.line_id }), 409, 'NOT_THIS_PAYMENT');
    const raw = (key, total) => q(`INSERT INTO tax_bank_confirmations (bank_transaction_id, reference_key, paid_on, total_paid, client_request_id, request_hash, created_by)
      VALUES ($1, $2, $3, $4, $5, 'x', 'direct')`, [line.line_id, key, today, total, `pos14-raw-${key}-${total}`]);
    await assert.rejects(raw('SYNTWIN10', 10), /uq_tax_bank_confirmations_line/);
    await assert.rejects(raw('SYNTWIN10', 9), /no recorded tax payment/);
    await assert.rejects(q('UPDATE tax_bank_confirmations SET total_paid = 9 WHERE id = $1', [made.id]), /cannot be changed/);
    await assert.rejects(q('DELETE FROM tax_bank_confirmations WHERE id = $1', [made.id]), /permanent/);
    await ok('POST', `${F}/tax/payments/${twin.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: tidy up' }, 201);

    // Taken back by hand, and by unmatching the statement line.
    await ok('POST', `${F}/tax/bank-confirmations/${made.id}/remove`, { client_request_id: requestId(), reason: 'Synthetic: wrong line' }, 201);
    assert.equal((await entry()).confirmation, null);
    await ok('POST', `${F}/tax/bank-confirmations`, { ...confirm, client_request_id: requestId() }, 201);
    const match = await one("SELECT m.id FROM bank_matches m JOIN bank_match_items i ON i.match_id = m.id WHERE i.bank_transaction_id = $1 AND m.reversed_at IS NULL", [line.line_id]);
    await ok('POST', `${F}/bank/matches/${match.id}/reverse`, { reason: 'Synthetic: the mark was wrong' });
    seen = await entry();
    assert.deepEqual([seen.confirmation, seen.suggestions.length], [null, 0]);
    assert.equal((await one('SELECT count(*)::int AS n FROM tax_bank_confirmations WHERE reversed_at IS NULL')).n, 0);
    await assert.rejects(raw('SYNSHARED1', 10), /not set aside/);
    const again = { kind: 'NO_RECORD', classification: 'TAX_PAYMENT', note: 'Synthetic: marked again', lines: [{ id: line.line_id }], payments: [], expenses: [] };
    const shown = await ok('POST', `${F}/bank/matches/preview`, again);
    await ok('POST', `${F}/bank/matches`, { ...again, client_request_id: requestId(), expected_hash: shown.hash }, 201);

    // Reversing one part leaves the payment confirmed; reversing the last takes the confirmation with it.
    await ok('POST', `${F}/tax/bank-confirmations`, { ...confirm, client_request_id: requestId() }, 201);
    const parts = await q("SELECT id FROM tax_payments WHERE reference = 'SYN-SHARED-1' AND reversed_at IS NULL ORDER BY id");
    const live = async () => (await one('SELECT count(*)::int AS n FROM tax_bank_confirmations WHERE reversed_at IS NULL')).n;
    await ok('POST', `${F}/tax/payments/${parts[0].id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: the statement line now has no record' }, 201);
    assert.equal(await live(), 1);
    await ok('POST', `${F}/tax/payments/${parts[1].id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: the statement line now has no record' }, 201);
    assert.equal(await live(), 0);

    const after_ = await books();
    assert.deepEqual(after_.tax_bank.unconfirmed_lines.map((l) => [l.date, l.amount]), [[today, '10.00']]);
    assert.equal((await report(a)).unconfirmed_bank_lines.length, 1);
    const tie = csvRows((await download(`/export/reconciliation?${now}`)).text);
    assert.ok(tie.some((x) => x.section === 'TAX_BANK_DIFFERENCE' && x.amount === '10.00'));
  });

  it('a longer period than a month needs the state’s approval, in the app and in the database', async () => {
    const m = { from: month(9).from, to: month(7).to };
    const r = await report(m);
    assert.equal(r.period.months, 3);
    assert.match(r.notes.join(' '), /monthly unless/);
    is(await api('POST', `${F}/tax/filings`, fileBody(r, { basis: r.expected_basis || 'ACCRUAL' })), 409, 'FREQUENCY_APPROVAL');
    await assert.rejects(q(`INSERT INTO tax_filings (period_start, period_end, revision, figures, filed_on, basis, reported_amount, basis_change_reference, figures_hash, client_request_id, request_hash, created_by)
      VALUES ($1, $2, 1, '{}', $3, 'ACCRUAL', 0, 'x', 'x', 'pos13-direct-frequency', 'x', 'direct')`, [m.from, m.to, today]), /ck_tax_filings_frequency/);
    const basis = r.expected_basis || 'ACCRUAL';
    await ok('POST', `${F}/tax/filings`, fileBody(await report(m, basis), { frequency_reference: 'SYN-DOR-APPROVAL-1' }), 201);
    assert.equal((await report(m)).filings.at(-1).frequency_reference, 'SYN-DOR-APPROVAL-1');
  });

  it('a due date on a weekend moves to the next weekday; holidays are not worked out', async () => {
    for (let back = 1; back <= 14; back += 1) {
      const p = (await report(month(back))).period;
      const weekday = new Date(`${p.due_on}T00:00:00Z`).getUTCDay();
      const roll = weekday === 6 ? 2 : weekday === 0 ? 1 : 0;
      assert.equal(p.due_next_weekday, new Date(Date.parse(`${p.due_on}T00:00:00Z`) + roll * 86400000).toISOString().slice(0, 10), p.due_on);
    }
  });

  it('a price allowance and a kept deposit keep their month provisional', async () => {
    const m = month(1);
    const x = await sell([custom('80.00')], m.day(13));
    await giveBack(x.sale, 'ALLOWANCE', [{ line_id: await lineId(x.sale.id), amount: '10.00' }], m.day(14));
    await refund(x.payment, '10.70', m.day(15));
    const r = await report(m);
    assert.match(r.reasons.join(' '), /price allowance.*not been verified/);
    assert.match(r.reasons.join(' '), /retained deposit carries your own tax review.*not been verified/);
    assert.equal(r.status, 'PROVISIONAL');
  });

  it('itemised use-tax, adjustment and deposit files add up to the worksheet, and no file repeats a header', async () => {
    const m = { from: month(6).from, to: month(0).to };
    const range = `from=${m.from}&to=${m.to}&basis=ACCRUAL`;
    await ok('POST', `${F}/tax/adjustments`, { client_request_id: requestId(), date: month(1).day(20), direction: 'RAISE', amount: '1.25', reason: 'Synthetic notice from the state',
      evidence_reference: 'SYN-NOTICE-2', tax_location_id: 'NONE' }, 201);
    const tax = await report(m);
    const use = csvRows((await download(`/export/use-tax?${range}`)).text);
    assert.equal(total(use, (x) => x.state_tax_counted), tax.summary.use_tax_state);
    assert.equal(total(use, (x) => x.local_tax_counted), tax.summary.use_tax_local);
    assert.ok(use.some((x) => x.counted_in_tax === 'NO: reversed') && use.some((x) => x.counted_in_tax === 'YES'));
    const adjustments = csvRows((await download(`/export/tax-adjustments?${range}`)).text);
    assert.equal(total(adjustments, (x) => x.amount_counted), tax.summary.adjustments);
    assert.ok(adjustments.some((x) => x.reverses_entry) && adjustments.every((x) => x.evidence_reference));
    const deposits = csvRows((await download(`/export/deposit-tax?${range}`)).text);
    assert.equal(total(deposits, (x) => x.tax_counted), tax.summary.kept_deposit_tax);
    assert.equal(deposits[0].figures_status, 'PROVISIONAL');

    const names = ['sales', 'payments', 'refunds', 'use-tax', 'tax-adjustments', 'deposit-tax', 'expenses', 'cogs', 'tax-liabilities', 'filings', 'reconciliation'];
    const files = [];
    for (const name of names) files.push([name, (await download(`/export/${name}?${range}`)).text]);
    const filing = await one('SELECT id FROM tax_filings ORDER BY id LIMIT 1');
    for (const sheet of ['sales', 'liabilities']) files.push([sheet, (await download(`/tax/filings/${filing.id}/export?sheet=${sheet}`)).text]);
    for (const [name, text] of files) {
      const head = text.replace(/^\uFEFF/, '').split('\r\n')[0].split(',');
      assert.equal(new Set(head).size, head.length, `${name}: ${head.join()}`);
    }
    const filings = csvRows(files.find(([n]) => n === 'filings')[1]);
    assert.ok(filings.filter((x) => x.entry_type === 'FILING').every((x) => ['ACCRUAL', 'CASH'].includes(x.basis)));
    assert.ok(filings.filter((x) => x.entry_type === 'PAYMENT').every((x) => x.basis === ''));
  });

  it('a customer’s recorded name and number leave no file; other transaction references are kept', async () => {
    const made = await ok('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: P.north, lines: [custom('5.00')],
      customer: { name: 'Quentin Hiddenname', phone: '(404) 555-0177' } }, 201);
    const held = await ok('POST', `/api/sales/${made.id}/hold`, {});
    await pay(held, '1.00', { method: 'ZELLE', reference: '4045550177' });
    await pay(held, '2.00', { method: 'ZELLE', reference: '7781234567' });
    await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '3.33', expense_date: today,
      description: 'Synthetic: quentin  HIDDENNAME asked, 404.555.0177', vendor: 'Quentin', reference: '404 555 0177' }, 201);
    const refs = ['QUENTIN-HIDDENNAME-2024', 'quentinhiddenname77', 'Zelle from Marigold Unrecorded', 'CONF AB12CD34', 'INV-2024-0007', 'Ck 1042', 'Pay to Georgia DOR 2026-11'];
    for (const [i, reference] of refs.entries()) {
      await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: `7.0${i}`, expense_date: today,
        description: 'Synthetic reference case', vendor: 'Synthetic supplies', reference }, 201);
    }
    const range = `from=${month(0).from}&to=${month(0).to}&basis=ACCRUAL`;
    const expenses = (await download(`/export/expenses?${range}`)).text;
    const paid = (await download(`/export/payments?${range}`)).text;
    for (const text of [expenses, paid]) assert.doesNotMatch(text.replace(/[ .()-]/g, ''), /4045550177|hiddenname/i);
    assert.match(paid, /"7781234567"/);
    const by = (amount) => csvRows(expenses).find((x) => x.usd_amount === amount);
    assert.equal(by('3.33').vendor, '[name removed]', 'a seller field holding only a customer’s name');
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((i) => by(`7.0${i}`).reference),
      ['[name removed]-[name removed]-2024', '[name removed]77', 'Zelle [text removed]', 'CONF AB12CD34', 'INV-2024-0007', 'Ck 1042', 'Pay to Georgia DOR 2026-11']);

    await q('INSERT INTO artworks (id, title, category, price, price_usd) VALUES ($1, $2, $3, 5000, 100)', ['pos13-named-art', 'Radha Krishna', 'warli-art']);
    const named = await ok('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: P.north,
      lines: [{ line_type: 'MADE_TO_ORDER', artwork_id: 'pos13-named-art', quantity: 1, unit_price: '100.00' }, custom('6.00', { title: 'Portrait commission for Radha Krishna' })], customer: { name: 'Radha Krishna', phone: '(404) 555-0188' } }, 201);
    const sale = await ok('POST', `/api/sales/${named.id}/hold`, {});
    await pay(sale, sale.total);
    await complete(sale);
    await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '4.44', expense_date: today,
      description: 'Synthetic: frames Radha Krishna asked for', vendor: 'Radha Krishna Frames' }, 201);
    const row = csvRows((await download(`/export/expenses?${range}`)).text).find((x) => x.usd_amount === '4.44');
    // ARCH-POS-14 correction: a seller's name that carries a recorded customer's name loses it, also in a supplier's name.
    assert.deepEqual([row.vendor, row.description], ['[name removed] Frames', undefined]);
    const titles = csvRows((await download(`/export/cogs?${range}`)).text).map((x) => x.title);
    assert.ok(titles.includes('Radha Krishna'), 'an artwork title is not a customer');
    assert.ok(titles.includes('Custom item') && !titles.some((t) => /commission/.test(t)), titles.join(' | '));
  });

  it('a recorded name does not leave in the forms it gets typed; transaction references stay as written', async () => {
    const made = await ok('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: P.north, lines: [custom('5.00')],
      customer: { name: 'Zoé Vantrell', email: 'zoevee1987@example.invalid', phone: '(404) 555-0188' } }, 201);
    await ok('POST', `/api/sales/${made.id}/hold`, {});
    for (const name of ['John A Smith', 'Maria de la Cruz', 'Robert J. Lee', 'Mary-Jane O\'Brien', 'Li Wei', 'Art Green', 'Bo Ng', 'Michael Scott', 'Daniel Roe']) {
      await ok('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: P.north, lines: [custom('5.00')], customer: { name } }, 201);
    }
    // [typed, what leaves]
    const sellers = [['Z. Vantrell', '[name removed]'], ['zoevantrell', '[name removed]'], ['Vantrell Frames', '[name removed] Frames'],
      ['Zoe Vantrell Framing Co', '[name removed] Framing Co'], ['Mrs Vantrell', 'Mrs [name removed]'], ['Ravi Vantrell', 'Ravi [name removed]'],
      ['VANTRELL-1042 Supplies', '[name removed]-1042 Supplies'], ['VantrellFraming', '[name removed]Framing'], ['zoevee1987', '[name removed]'],
      ['Studio @vantrell', 'Studio [email removed]'], ['Vantrellby Traders', 'Vantrellby Traders'], ['Synthetic Canvas Co', 'Synthetic Canvas Co'],
      ['The Vantrells', 'The [name removed]'], ['Vantrells', '[name removed]'], ['zvantrell', '[name removed]'], ['Li Wei', '[name removed]'],
      // Short words and initials of a name stay where nothing else of the name is beside them.
      ['J & J Paint Supply', 'J & J Paint Supply'],
      // A seller that shares a word with a recorded customer ("Art Green") loses that word: the accepted cost.
      ['J & J Art Supply', 'J & [name removed] Supply'], ['A Cut Above Framing', 'A Cut Above Framing'], ['Casa de Arte', 'Casa de Arte'], ['Building A', 'Building A'],
      ['O\'Reilly Auto Parts', 'O\'Reilly Auto Parts'], ['Frames @Atlanta', 'Frames @Atlanta'], ['2@15.00 canvas', '2@15.00 canvas'], ['O\'Brien Frames', '[name removed] Frames'],
      ['mjobrien', '[name removed]'], ['de la Cruz Supplies', '[name removed] Supplies'],
      // Two two-letter names; a shop whose name is a customer's first name in the plural is not that customer's family.
      ['Li Wei Studio', '[name removed] Studio'], ['Bo Ng Framing', '[name removed] Framing'], ['Home of Bo Ng', 'Home of [name removed]'],
      ['At Bo Ng', 'At [name removed]'], ['Daniels', 'Daniels'], ['The Smiths', 'The [name removed]'],
      // "Michaels" is also how Michael S. gets typed (first name and initial), so it goes: the accepted cost.
      ['Michaels', '[name removed]'],
      // Addresses recorded with numbers in them.
      ['sunny@1and1.invalid', '[email removed]'], ['4045550187@vtext.invalid', '[email removed]'], ['Invoice from lucky.dragon88@163.invalid', 'Invoice from [email removed]']];
    const references = [['Vantrell1042', '[name removed]1042'], ['ZVantrell1042', '[name removed]1042'], ['vantrell_2024', '[name removed]_2024'],
      ['zoevee1987', '[name removed]'], ['555-0188', '[phone removed]'], ['ZelleVantrell1042', 'Zelle[name removed]1042'], ['Bo-Ng-1042', '[name removed]-1042'], ['to-Bo-Ng-1042', 'to-[name removed]-1042'], ['88123456@qq.invalid', '[email removed]'],
      ['ZoeVantrellZelle1042', '[name removed]Zelle1042'], ['zoe@upi', '[email removed]'], ['@zoevantrell', '[email removed]'],
      // Transaction identities, unchanged: codes, traces, words of a payment, and a short word of a name standing inside a code.
      ...['BAC8JKX2P1Q', 'JPM99XQ2L7', 'BAC8ZOE2X1Q', 'Ref#12345', 'Wire 20261105-00123', 'Confirmation: WF1042', 'GTC-2026-0001', '124000098765432',
        'QuickPay 4412', 'Online Pmt 88', '5550188', 'Ck 1042', 'ART-2026-001', 'INV@1042'].map((r) => [r, r])];
    const cases = [...sellers.map(([vendor], i) => ({ vendor, reference: undefined, amount: `${200 + i}.00` })),
      ...references.map(([reference], i) => ({ vendor: 'Synthetic supplies', reference, amount: `${300 + i}.00` }))];
    for (const c of cases) {
      await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: c.amount, expense_date: today,
        description: 'Synthetic name case', vendor: c.vendor, reference: c.reference }, 201);
    }
    const range = `from=${month(0).from}&to=${month(0).to}&basis=ACCRUAL`;
    const rows = csvRows((await download(`/export/expenses?${range}`)).text);
    const by = (amount) => rows.find((x) => x.usd_amount === amount);
    assert.deepEqual(sellers.map((_, i) => by(`${200 + i}.00`).vendor), sellers.map((s) => s[1]));
    assert.deepEqual(references.map((_, i) => by(`${300 + i}.00`).reference), references.map((r) => r[1]));

    // A place of sale can be somebody's home: its name is cleaned in the live file and in a filed one.
    const home = await ok('POST', '/api/admin/tax/locations', { name: 'Vantrell residence', kind: 'VENUE', state: 'GA', county_code: '908', delivery_taxable: true }, 201);
    await ok('POST', `/api/admin/tax/locations/${home.id}/rates`, { state_rate_percent: '4', local_rate_percent: '3', effective_from: '2020-01-01', source_note: 'invented' }, 201);
    await sell([custom('10.00')], month(0).day(1), { tax_location_id: home.id });
    const liabilities = (await download(`/export/tax-liabilities?${range}`)).text;
    assert.ok(liabilities.includes('[name removed] residence') && !/vantrell/i.test(liabilities), liabilities);
  });

  it('tax that goes back from a reversed sale comes off the amount due, in its month and over all of them', async () => {
    const place = await ok('POST', '/api/admin/tax/locations', { name: 'Synthetic credit venue', kind: 'VENUE', state: 'GA', county_code: '907', delivery_taxable: true }, 201);
    await ok('POST', `/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '4', local_rate_percent: '3', effective_from: '2020-01-01', source_note: 'invented' }, 201);
    const at_ = { tax_location_id: place.id };
    const [a, b, c] = [month(20), month(19), month(18)];
    const all = { from: a.from, to: c.to };
    const first = await sell([custom('100.00')], a.day(3), at_);
    const second = await sell([custom('100.00')], a.day(4), at_);
    await sell([custom('1000.00')], b.day(3), at_);
    await giveBack(first.sale, 'CORRECTION', undefined, b.day(5));
    await refund(first.payment, '107.00', b.day(6));
    await giveBack(second.sale, 'CORRECTION', undefined, c.day(5));
    await refund(second.payment, '107.00', c.day(6));
    const due = async (range) => {
      const s = (await report(range)).summary;
      return [s.estimated_due, s.reversed_sale_tax, s.excess_collected, s.rounding_shortfall];
    };
    assert.deepEqual(await due(a), ['14.00', '14.00', '0.00', '0.00']);
    assert.deepEqual(await due(b), ['63.00', '-7.00', '0.00', '0.00']);
    assert.deepEqual(await due(c), ['-7.00', '-7.00', '0.00', '0.00']);
    assert.deepEqual(await due(all), ['70.00', '0.00', '0.00', '0.00']);
    const books = await ok('GET', `${F}/books?from=${all.from}&to=${all.to}&basis=ACCRUAL`);
    assert.deepEqual([books.tax.estimated_due, books.tax.unfiled_estimate, books.tax.unfiled_credit, books.tax_bridge.unexplained], ['70.00', '77.00', '7.00', '0.00']);
  });

  it('the tax named as still due is only the tax that is in the amount due', async () => {
    const place = await ok('POST', '/api/admin/tax/locations', { name: 'Synthetic naming venue', kind: 'VENUE', state: 'GA', county_code: '908', delivery_taxable: true }, 201);
    await ok('POST', `/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '4', local_rate_percent: '3', effective_from: '2020-01-01', source_note: 'invented' }, 201);
    const owedOf = (r, id) => r.customer_money.filter((c) => c.sale_id === id).map((c) => [c.amount, c.tax_in_it, c.tax_not_counted]);

    // An ordinary return refunded first, then the sale reversed: the tax still held is that of the reversed half.
    const m = month(17);
    const two = await sell([custom('50.00'), custom('50.00')], m.day(2), { tax_location_id: place.id });
    await giveBack(two.sale, 'RETURN', [{ line_id: await lineId(two.sale.id), quantity: 1 }], m.day(4));
    await refund(two.payment, '53.50', m.day(5));
    await giveBack(two.sale, 'CORRECTION', undefined, m.day(6));
    const r = await report(m);
    assert.deepEqual([owedOf(r, two.sale.id), r.summary.estimated_due], [[['53.50', '3.50', '0.00']], '3.50']);

    // A past sale already reported, and a sale outside Georgia, reversed and not refunded: none of their tax is due here.
    const k = month(16);
    const old = await past(k.day(2), [custom('100.00')], { location: place.id, state: '4.00', local: '3.00', totalPaid: '107.00', reported: true });
    const away = await sell([custom('100.00')], k.day(3), { tax_location_id: P.outside });
    await giveBack({ id: old.id }, 'CORRECTION', undefined, k.day(4));
    await giveBack(away.sale, 'CORRECTION', undefined, k.day(5));
    const seen = await report(k);
    assert.deepEqual([owedOf(seen, old.id), owedOf(seen, away.sale.id), seen.summary.estimated_due], [[['107.00', '0.00', '7.00']], [['105.00', '0.00', '5.00']], '0.00']);
    assert.doesNotMatch(seen.reasons.join(' '), /stays in the amount due/);
    assert.match(seen.reasons.join(' '), /\$12\.00 of it was collected as tax on reversed sales that this worksheet does not count/);
  });

  it('a statement line of the same amount is offered for a month around the payment, and counts only when confirmed', async () => {
    const { bankCheck } = require('../finance/taxRecords');
    const lines = [['2026-03-01', 1, '-7.00'], ['2026-03-20', 2, '-7.00'], ['2026-05-01', 3, '-7.00'], ['2026-03-06', 4, '-8.00']]
      .map(([date, line_id, amount]) => ({ line_id, date, amount, description: 'synthetic' }));
    const parts = [['3.00', 1], ['4.00', 2]].map(([amount, id]) => ({ id, key: 'R1', reference: 'r-1', paid_on: '2026-03-06', amount, total_paid: '7.00' }));
    const check = (confirmed) => bankCheck({ query: async (sql) => ({ rows: /FROM bank_matches/.test(sql) ? lines : /FROM tax_bank_confirmations/.test(sql) ? confirmed : parts }) });
    let r = await check([]);
    assert.deepEqual(r.unconfirmed_payments[0].suggestions.map((x) => [x.line_id, x.suggested]), [[1, true], [2, false]]);
    assert.deepEqual([r.unconfirmed_payments.length, r.unconfirmed_lines.length, r.payments.get('R1').confirmation], [1, 4, null]);
    r = await check([{ id: 9, bank_transaction_id: 2, reference_key: 'R1', paid_on: '2026-03-06', total_paid: '7.00' }]);
    assert.deepEqual([r.payments.get('R1').confirmation.line_id, r.unconfirmed_payments.length, r.unconfirmed_lines.map((l) => l.line_id)], [2, 0, [1, 3, 4]]);
  });

  it('books: the running month is shown apart, what profit covers is said, and a count of months is not exported as money', async () => {
    const first = `${today.slice(0, 7)}-01`;
    const range = `from=2020-01-01&to=${month(0).to}&basis=ACCRUAL`;
    const before = await ok('GET', `${F}/books?${range}`);
    assert.equal(before.tax.open_month.period_start, first);
    assert.match(before.tax.open_month.estimated_due, /^-?\d+\.\d\d$/);
    assert.equal(cents(before.tax.outstanding_total), cents(before.tax.filed_outstanding) + cents(before.tax.unfiled_estimate), 'the running month is not in the outstanding total');
    const closed = await ok('GET', `${F}/books?from=2020-01-01&to=2020-12-31&basis=ACCRUAL`);
    assert.equal(closed.tax.open_month, null);
    await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'INR', amount: '900.00', expense_date: today, description: 'Synthetic: no rate yet' }, 201);
    const after_ = await ok('GET', `${F}/books?${range}`);
    assert.equal(after_.profit_scope.operating_without_rate, before.profit_scope.operating_without_rate + 1);
    assert.equal(after_.profit.expenses, before.profit.expenses, 'a rupee amount with no rate is in no dollar total');
    assert.ok(Number.isInteger(after_.profit_scope.costed_lines) && Number.isInteger(after_.profit_scope.operating_categories));
    const rows = csvRows((await download(`/export/reconciliation?${range}`)).text);
    assert.equal(rows.find((r) => r.item === 'unfiled_months').currency, '');
    assert.deepEqual(rows.filter((r) => ['open_month', 'costed_lines', 'operating_without_rate', 'operating_categories'].includes(r.item)), []);
  });
});
