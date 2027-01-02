'use strict';
// ARCH-POS-01 (POS-9): returns, refunds, kept deposits and corrected receipts, on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos01_returns.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Sales records can never be deleted,
// so the suite works in its own database named <that name>_r_pos01 and drops it. Every name, figure and reference is invented.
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
const NAME = `${BASE_DB}_r_pos01`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos9owner', password: password() };
const STAFF = { username: 'pos9seller', password: password() };

let db; let server; let ownerToken; let staffToken; let venue; let delivering; let today; let yesterday; let quoting;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos9-request-${next()}`;
const reference = () => `SYNREF9${next()}`;
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const count = async (table, where = 'true', params = []) => (await one(`SELECT count(*)::int n FROM ${table} WHERE ${where}`, params)).n;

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

// What a screen would have seen when the owner typed the entry: sent unless the test says otherwise.
async function seenFor(url, body) {
  if (body && 'entries_seen' in body) return body;
  let saleId = null;
  const m = /^\/api\/sales\/(\d+)\/(payments|returns|forfeit|deposit-terms)$/.exec(url);
  if (m) saleId = Number(m[1]);
  const r = /^\/api\/payments\/(\d+)\/refund$/.exec(url);
  if (r) saleId = ((await one('SELECT sale_id FROM payments WHERE id = $1', [Number(r[1])])) || {}).sale_id;
  if (!saleId) return body;
  const seen = await api('GET', `/api/sales/${saleId}`, undefined, ownerToken);
  return { ...body, entries_seen: seen.body.entry_count };
}
async function api(method, url, body, token = staffToken) {
  if (method === 'POST' && body !== undefined && token) body = await seenFor(url, body);
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(server.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const buffer = Buffer.from(await r.arrayBuffer());
  const text = buffer.toString('utf8');
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text, buffer };
}
const owner = (method, url, body) => api(method, url, body, ownerToken);
const is = (response, status, code, what) => {
  assert.equal(response.status, status, `${what || ''} ${response.text.slice(0, 600)}`);
  if (code) assert.equal(response.body.code, code, `${what || ''} ${response.text.slice(0, 600)}`);
  return response.body;
};

// ─── synthetic sales ───────────────────────────────────────────────────────
// D-1: the customer's recorded agreement to the amount retained.
const agreement = (amount, extra = {}) => ({ agreed_on: today, channel: 'EMAIL', amount, words: 'Synthetic: I agree that you keep this amount', ...extra });
// A decision the owner approves against the terms carries that agreement unless the test says otherwise.
const withAgreement = (sent) => (sent.override_terms && !('customer_agreement' in sent) ? { ...sent, customer_agreement: agreement(sent.amount) } : sent);
const rateBody = (extra = {}) => ({ state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented for testing', ...extra });
async function mkVenue(location = {}) {
  const place = is(await owner('POST', '/api/admin/tax/locations', { name: `Synthetic venue ${next()}`, kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests', ...location }), 201);
  return is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, rateBody()), 201);
}
const custom = (price, extra = {}) => ({ line_type: 'CUSTOM', title: 'Synthetic work', unit_price: price, ...extra });
const draft = async (lines, extra = {}, place = venue) => is(await owner('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: place.id, lines, ...extra }), 201);
const held = async (lines = [custom('100.00')], extra = {}, place = venue) => is(await api('POST', `/api/sales/${(await draft(lines, extra, place)).id}/hold`, {}), 200);
const read = async (sale, token = ownerToken) => is(await api('GET', `/api/sales/${sale.id}`, undefined, token), 200);
async function mkUnit(price = '100.00') {
  const id = `pos9-art-${next()}`;
  await q("INSERT INTO artworks (id, title, category, price, price_usd) VALUES ($1, $2, 'warli-art', 5000, $3)", [id, `POS9 ${id}`, price]);
  return (await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [id])).id;
}
const unitStatus = async (id) => (await one('SELECT status FROM physical_inventory WHERE id = $1', [id])).status;
const movementsOf = async (id) => (await q('SELECT movement_type FROM inventory_movements WHERE physical_inventory_id = $1 ORDER BY id', [id])).map((m) => m.movement_type);

const payOf = (sale, extra = {}, token = staffToken) => api('POST', `/api/sales/${sale.id}/payments`, { client_request_id: requestId(), method: 'CASH', amount: sale.total, ...extra }, token);
async function paid(sale, extra = {}) {
  const made = is(await payOf(sale, extra), 201);
  const payment = made.payments[made.payments.length - 1];
  is(await api('POST', `/api/payments/${payment.id}/verify`, extra.method && extra.method !== 'CASH' ? {} : {}), 200);
  return payment;
}
const complete = (sale, extra = {}) => api('POST', `/api/sales/${sale.id}/complete`, extra);
// A sale that was paid in full (one cash payment) and completed.
async function completed(lines = [custom('100.00')], extra = {}, place = venue) {
  const sale = await held(lines, extra, place);
  const payment = await paid(sale);
  const done = is(await complete(sale), 200);
  return { sale: done, payment };
}
async function pieceSale(price = '100.00') {
  const unit = await mkUnit(price);
  const made = await completed([{ line_type: 'UNIT', physical_inventory_id: unit }]);
  return { ...made, unit };
}
const returnBody = (items, extra = {}) => ({ client_request_id: requestId(), reason: 'Synthetic: the customer brought it back', items, ...extra });
const giveBack = (sale, items, extra, token = ownerToken) => api('POST', `/api/sales/${sale.id}/returns`, returnBody(items, extra), token);
const refundBody = (amount, extra = {}) => ({ client_request_id: requestId(), method: 'CASH', amount, reason: 'Synthetic: money handed back', ...extra });
const refundOf = (payment, amount, extra, token = ownerToken) => api('POST', `/api/payments/${payment.id}/refund`, refundBody(amount, extra), token);
const lineOf = (sale, n = 0) => sale.lines[n];
const receiptsOf = async (sale) => is(await api('GET', `/api/sales/${sale.id}/receipts`), 200).receipts;
const stored = (id) => one('SELECT snapshot, pdf, sha256, receipt_number FROM receipts WHERE id = $1', [id]);
const figures = (sale) => [sale.status, sale.money.refund_due, sale.money.refunded_for_returns, sale.money.refund_still_owed, sale.money.tax_refunded, sale.money.owed_back];

describe('POS-9: returns, refunds and corrections', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    // The test's own SQL dates rows with current_date: it has to be the business day, whatever zone the database is in.
    db = new Pool({ connectionString: URL_, max: 12, options: '-c timezone=America/New_York' });
    db.on('error', () => {});
    quoting = await count('information_schema.columns', "table_name = 'order_request_items' AND column_name = 'quoted_unit_price'") === 1;
    await q("DELETE FROM pricing_settings WHERE key IN ('fx_rate', 'usd_multiplier')");
    await q("INSERT INTO pricing_settings (key, value) VALUES ('fx_rate', '1'), ('usd_multiplier', '1')");
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos9-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    ({ today, yesterday } = await one("SELECT d::text AS today, (d - 1)::text AS yesterday FROM (SELECT (now() AT TIME ZONE 'America/New_York')::date AS d) x"));
    server = await startServer();
    ownerToken = (await api('POST', '/api/auth/login', OWNER, null)).body.token;
    staffToken = (await api('POST', '/api/auth/login', STAFF, null)).body.token;
    assert.ok(ownerToken && staffToken);
    venue = await mkVenue();
    delivering = await mkVenue({ delivery_taxable: true, delivery_exception_note: undefined });
    is(await owner('POST', '/api/sales/activation', { confirm: true, note: 'Synthetic: rates verified' }), 201);
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  it('a piece comes back: the return, the refund with its sales tax, the refund receipt, and the piece waits for inspection', async () => {
    const { sale, payment, unit } = await pieceSale();
    assert.equal(await unitStatus(unit), 'SOLD');
    const [original] = await receiptsOf(sale);
    const before = await stored(original.id);

    // Only the owner returns goods; what would be given back is shown first, and nothing is written for a preview.
    is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }], {}, staffToken), 403);
    const preview = is(await owner('POST', `/api/sales/${sale.id}/returns/preview`, { items: [{ line_id: lineOf(sale).id, quantity: 1 }] }), 200);
    assert.deepEqual([preview.goods, preview.tax, preview.refund_due], ['100.00', '7.00', '107.00']);
    assert.equal(await count('sale_returns', 'sale_id = $1', [sale.id]), 0);
    is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }], { reason: 'no' }), 400);

    const made = is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }]), 201);
    assert.deepEqual(figures(made), ['COMPLETED', '107.00', '0.00', '107.00', '0.00', '107.00']);
    assert.deepEqual([made.returns.length, made.returns[0].kind, made.returns[0].goods_amount, made.returns[0].tax_amount], [1, 'RETURN', '100.00', '7.00']);
    assert.deepEqual([lineOf(made).returned_quantity, lineOf(made).unit_status, lineOf(made).returned_at !== null], [1, 'INSPECTION_REQUIRED', true]);
    assert.equal(await unitStatus(unit), 'INSPECTION_REQUIRED', 'held for inspection, never offered for sale');
    assert.deepEqual((await movementsOf(unit)).slice(-2), ['SOLD', 'RETURNED']);
    assert.deepEqual([made.payment_state, made.money.verified], ['PAID', '107.00'], 'the sale was paid; the refund is a separate fact');

    // The refund: the owner sent the money and types what really happened.
    is(await api('POST', `/api/payments/${payment.id}/refund`, { client_request_id: requestId(), method: 'CASH', amount: '107.00' }, ownerToken), 400, 'INVALID_INPUT');
    is(await api('POST', `/api/payments/${payment.id}/refund`, refundBody('107.00'), staffToken), 403);
    is(await refundOf(payment, '107.01'), 409, 'REFUND_EXCEEDS_RETURNS');
    const done = is(await refundOf(payment, '107.00', { refunded_date: today, note: 'Synthetic note' }), 201);
    assert.deepEqual(figures(done), ['REFUNDED', '107.00', '107.00', '0.00', '7.00', '0.00']);
    const entry = done.payments.at(-1);
    assert.deepEqual([entry.kind, entry.status, entry.refund_tax_amount, entry.for_return, entry.refund_reason], ['REFUND', 'VERIFIED', '7.00', true, 'Synthetic: money handed back']);
    assert.equal(await unitStatus(unit), 'INSPECTION_REQUIRED', 'a refund never makes the piece available');
    is(await refundOf(payment, '0.01'), 409, 'REFUND_NOT_AVAILABLE');
    is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }]), 409, 'NOT_COMPLETED');

    // The original is untouched; the refund has a receipt of its own that points at it.
    const all = await receiptsOf(sale);
    assert.deepEqual(all.map((r) => r.kind).sort(), ['REFUND', 'SALE']);
    const after = await stored(original.id);
    assert.deepEqual([after.snapshot, after.receipt_number, after.sha256], [before.snapshot, before.receipt_number, before.sha256], 'the original receipt is not changed');
    const refundReceipt = is(await api('GET', `/api/receipts/${all.find((r) => r.kind === 'REFUND').id}`), 200);
    assert.deepEqual([refundReceipt.snapshot.refund.amount, refundReceipt.snapshot.refund.tax, refundReceipt.snapshot.refund.goods, refundReceipt.snapshot.refund.purpose],
      ['107.00', '7.00', '100.00', 'RETURN']);
    assert.deepEqual(refundReceipt.snapshot.originals.map((o) => o.number), [original.number]);
    assert.deepEqual([refundReceipt.snapshot.refund.still_to_return, refundReceipt.snapshot.lines.length, refundReceipt.snapshot.lines[0].quantity], ['0.00', 1, 1]);
    const pdf = await api('GET', `/api/receipts/${refundReceipt.id}/pdf`);
    assert.equal(pdf.status, 200);
    assert.ok(pdf.buffer.subarray(0, 5).toString() === '%PDF-' && pdf.buffer.length > 1500);
    // Asked again: the same receipt.
    const again = is(await owner('POST', `/api/payments/${entry.id}/refund-receipt`, {}), 200);
    assert.equal(again.id, refundReceipt.id);
    assert.equal(await count('receipts', 'payment_id = $1', [entry.id]), 1);
    // The record of what happened.
    const history = is(await owner('GET', `/api/admin/sales/${sale.id}/history`), 200).history.map((h) => h.action);
    assert.ok(history.includes('SALE_RETURN_RECORDED') && history.includes('MONEY_RETURNED') && history.includes('SALE_REFUNDED'), history.join());
    const pieces = is(await owner('GET', '/api/admin/returns/pieces'), 200).pieces;
    assert.ok(pieces.some((p) => p.id === unit && p.status === 'INSPECTION_REQUIRED' && p.sale_id === sale.id));
    is(await api('GET', '/api/admin/returns/pieces'), 403);
  });

  it('a discounted line of three comes back piece by piece: the parts add up to exactly the price and tax charged, and the tax follows each refund', async () => {
    const { sale, payment } = await completed([custom('33.33', { quantity: 3, discount_amount: '5.00', discount_reason: 'Synthetic goodwill' })]);
    assert.deepEqual([sale.total, sale.tax_total, lineOf(sale).line_total], ['101.64', '6.65', '94.99']);
    const line = lineOf(sale).id;
    const first = is(await giveBack(sale, [{ line_id: line, quantity: 1 }]), 201);
    assert.deepEqual([first.returns[0].goods_amount, first.returns[0].tax_amount, first.money.refund_due], ['31.66', '2.22', '33.88']);
    assert.equal(lineOf(first).returned_at, null, 'two pieces are still on the sale');
    assert.equal(first.status, 'COMPLETED');

    // Ten dollars of the 33.88 goes back first: 66 cents of tax, in proportion; the rest takes the rest.
    const r1 = is(await refundOf(payment, '10.00'), 201);
    assert.equal(r1.payments.at(-1).refund_tax_amount, '0.66');
    const r2 = is(await refundOf(payment, '23.88'), 201);
    assert.equal(r2.payments.at(-1).refund_tax_amount, '1.56');
    assert.deepEqual([r2.money.refund_still_owed, r2.money.tax_refunded, r2.status], ['0.00', '2.22', 'COMPLETED']);

    is(await giveBack(sale, [{ line_id: line, quantity: 3 }]), 409, 'RETURN_TOO_MANY');
    const second = is(await giveBack(sale, [{ line_id: line, quantity: 1 }]), 201);
    assert.deepEqual([second.returns[1].goods_amount, second.returns[1].tax_amount], ['31.67', '2.22']);
    const third = is(await giveBack(sale, [{ line_id: line, quantity: 1 }]), 201);
    assert.deepEqual([third.returns[2].goods_amount, third.returns[2].tax_amount], ['31.66', '2.21']);
    assert.notEqual(lineOf(third).returned_at, null, 'every piece is back, so the line is returned');
    assert.equal(third.money.refund_due, '101.64');
    // The rest of the money, in two transfers; the tax adds up to the tax of the sale exactly.
    is(await refundOf(payment, '40.00'), 201);
    const last = is(await refundOf(payment, '27.76'), 201);
    assert.deepEqual([last.status, last.money.tax_refunded, last.money.owed_back], ['REFUNDED', '6.65', '0.00']);
    const sum = await one("SELECT sum(amount) AS money, sum(refund_tax_amount) AS tax FROM payments WHERE sale_id = $1 AND kind = 'REFUND'", [sale.id]);
    assert.deepEqual([sum.money, sum.tax], ['101.64', '6.65']);
  });

  it('a delivery charge is returned only when the owner chooses it, with its own tax', async () => {
    const { sale, payment } = await completed([custom('10.00'), { line_type: 'DELIVERY', unit_price: '5.00' }], { ship_to: { state: 'WY' } }, delivering);
    assert.deepEqual([sale.total, sale.tax_total], ['16.05', '1.05']);
    const [work, delivery] = sale.lines;
    const goods = is(await giveBack(sale, [{ line_id: work.id, quantity: 1 }]), 201);
    assert.deepEqual([goods.returns[0].goods_amount, goods.returns[0].tax_amount, goods.money.refund_due], ['10.00', '0.70', '10.70']);
    is(await refundOf(payment, '10.70'), 201);
    const middle = await read(sale);
    assert.deepEqual([middle.status, middle.money.refund_still_owed], ['COMPLETED', '0.00'], 'the delivery charge stays unless it is returned');
    const carriage = is(await giveBack(sale, [{ line_id: delivery.id, quantity: 1 }], { reason: 'Synthetic: delivery charge waived' }), 201);
    assert.deepEqual([carriage.returns[1].goods_amount, carriage.returns[1].tax_amount], ['5.00', '0.35']);
    const end = is(await refundOf(payment, '5.35'), 201);
    assert.deepEqual([end.status, end.money.tax_refunded], ['REFUNDED', '1.05']);
  });

  it('an allowance gives part of the price back and keeps the goods; a piece returned afterwards completes the refund', async () => {
    const { sale, payment, unit } = await pieceSale();
    const line = lineOf(sale).id;
    const preview = is(await owner('POST', `/api/sales/${sale.id}/returns/preview`, { kind: 'ALLOWANCE', items: [{ line_id: line, amount: '10.00' }] }), 200);
    assert.deepEqual([preview.goods, preview.tax, preview.refund_due], ['10.00', '0.70', '10.70']);
    is(await giveBack(sale, [{ line_id: line, amount: '100.01' }], { kind: 'ALLOWANCE' }), 409, 'ALLOWANCE_TOO_LARGE');
    const made = is(await giveBack(sale, [{ line_id: line, amount: '10.00' }], { kind: 'ALLOWANCE', reason: 'Synthetic: a small mark found' }), 201);
    assert.deepEqual([made.returns[0].kind, made.money.refund_due, lineOf(made).returned_at], ['ALLOWANCE', '10.70', null]);
    assert.equal(await unitStatus(unit), 'SOLD', 'the customer keeps the piece');
    const r1 = is(await refundOf(payment, '10.70'), 201);
    assert.deepEqual([r1.status, r1.payments.at(-1).refund_tax_amount, r1.money.owed_back], ['COMPLETED', '0.70', '0.00']);
    // The rest of the price, then the piece itself, which then has nothing more to give back.
    is(await giveBack(sale, [{ line_id: line, amount: '90.00' }], { kind: 'ALLOWANCE', reason: 'Synthetic: price refunded in full' }), 201);
    is(await refundOf(payment, '96.30'), 201);
    const home = is(await giveBack(sale, [{ line_id: line, quantity: 1 }], { reason: 'Synthetic: the piece is returned too' }), 201);
    assert.deepEqual([home.returns[2].refund_due, home.status, await unitStatus(unit)], ['0.00', 'REFUNDED', 'INSPECTION_REQUIRED']);
  });

  it('the whole sale can be reversed as a correction; it needs a confirmation and happens once', async () => {
    const { sale, payment } = await completed([custom('20.00'), custom('30.00')]);
    is(await giveBack(sale, [], { kind: 'CORRECTION' }), 400, 'INVALID_INPUT');
    const made = is(await giveBack(sale, [], { kind: 'CORRECTION', confirm: true, reason: 'Synthetic: the sale was entered for the wrong customer' }), 201);
    assert.deepEqual([made.returns[0].kind, made.money.refund_due, made.returns[0].lines.length], ['CORRECTION', sale.total, 2]);
    is(await giveBack(sale, [], { kind: 'CORRECTION', confirm: true }), 409, 'NOTHING_LEFT');
    is(await refundOf(payment, sale.total), 201);
    assert.equal((await read(sale)).status, 'REFUNDED');
  });

  it('the same request sent again is recorded once; a stale screen records nothing; a lost answer can be looked up', async () => {
    const { sale, payment } = await pieceSale();
    const asked = returnBody([{ line_id: lineOf(sale).id, quantity: 1 }]);
    const first = is(await api('POST', `/api/sales/${sale.id}/returns`, asked, ownerToken), 201);
    const again = is(await api('POST', `/api/sales/${sale.id}/returns`, asked, ownerToken), 200);
    assert.equal(again.return_id, first.return_id);
    assert.equal(await count('sale_returns', 'sale_id = $1', [sale.id]), 1);
    is(await api('POST', `/api/sales/${sale.id}/returns`, { ...asked, reason: 'Synthetic: a different reason' }, ownerToken), 409, 'IDEMPOTENCY_CONFLICT');
    const found = is(await owner('GET', `/api/sales/${sale.id}/returns/outcome?client_request_id=${asked.client_request_id}`), 200);
    assert.deepEqual([found.outcome, found.what, found.recorded], ['RECORDED', 'RETURN', { kind: 'RETURN' }]);
    assert.equal(is(await owner('GET', `/api/sales/${sale.id}/returns/outcome?client_request_id=${requestId()}`), 200).outcome, 'NOT_RECORDED');
    is(await api('GET', `/api/sales/${sale.id}/returns/outcome?client_request_id=${asked.client_request_id}`), 403);

    // A refund typed twice (a double tap, or after the answer was lost): one entry, the second answer is the first.
    const body = refundBody('107.00');
    const one_ = is(await api('POST', `/api/payments/${payment.id}/refund`, body, ownerToken), 201);
    const two_ = is(await api('POST', `/api/payments/${payment.id}/refund`, body, ownerToken), 200);
    assert.equal(one_.payments.length, two_.payments.length);
    assert.equal(await count('payments', "sale_id = $1 AND kind = 'REFUND'", [sale.id]), 1);
    is(await api('POST', `/api/payments/${payment.id}/refund`, { ...body, amount: '1.00' }, ownerToken), 409, 'IDEMPOTENCY_CONFLICT');
    const seen = is(await owner('GET', `/api/sales/${sale.id}/payments/outcome?client_request_id=${body.client_request_id}`), 200);
    assert.equal(seen.outcome, 'RECORDED');
    assert.deepEqual([seen.recorded.method, seen.recorded.amount], [body.method, '107.00']);
    assert.equal(await count('receipts', "sale_id = $1 AND kind = 'REFUND'", [sale.id]), 1);

    // A screen that has not seen the latest entry records nothing: an out-of-date count is refused whatever was typed.
    const other = await pieceSale();
    is(await giveBack(other.sale, [{ line_id: lineOf(other.sale).id, quantity: 1 }], { entries_seen: 0 }), 409, 'PAYMENTS_CHANGED');
    is(await owner('POST', `/api/payments/${other.payment.id}/refund`, refundBody('1.00', { entries_seen: 99 })), 409, 'PAYMENTS_CHANGED');
    assert.equal(await count('sale_returns', 'sale_id = $1', [other.sale.id]), 0);
  });

  it('the same piece returned at the same moment is returned once; so is the same refund', async () => {
    const { sale, payment, unit } = await pieceSale();
    const line = lineOf(sale).id;
    const seen = (await read(sale)).entry_count;
    // Six different requests, all typed on a screen that saw the same thing.
    const race = await Promise.all(Array.from({ length: 6 }, () => api('POST', `/api/sales/${sale.id}/returns`, returnBody([{ line_id: line, quantity: 1 }], { entries_seen: seen }), ownerToken)));
    assert.deepEqual(race.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409], race.map((r) => r.text.slice(0, 120)).join(' | '));
    assert.equal(await count('sale_returns', 'sale_id = $1', [sale.id]), 1);
    assert.equal((await movementsOf(unit)).filter((m) => m === 'RETURNED').length, 1);

    // Six different refunds of the full amount typed on the same screen: one is recorded.
    const seen2 = (await read(sale)).entry_count;
    const refunds = await Promise.all(Array.from({ length: 6 }, () => api('POST', `/api/payments/${payment.id}/refund`, refundBody('107.00', { entries_seen: seen2 }), ownerToken)));
    assert.deepEqual(refunds.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409], refunds.map((r) => r.text.slice(0, 120)).join(' | '));
    // The very same refund request sent six times at once: one entry.
    const twin = await pieceSale();
    is(await giveBack(twin.sale, [{ line_id: lineOf(twin.sale).id, quantity: 1 }]), 201);
    const same = refundBody('107.00', { entries_seen: (await read(twin.sale)).entry_count });
    const many = await Promise.all(Array.from({ length: 6 }, () => api('POST', `/api/payments/${twin.payment.id}/refund`, same, ownerToken)));
    assert.deepEqual(many.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 201], many.map((r) => r.text.slice(0, 120)).join(' | '));
    assert.equal(await count('payments', "sale_id = $1 AND kind = 'REFUND'", [twin.sale.id]), 1);
    // Whatever happened, no sale has been refunded more than it was returned or paid.
    const over = await q(`SELECT s.id FROM sales s WHERE (SELECT coalesce(sum(amount), 0) FROM payments WHERE sale_id = s.id AND kind = 'REFUND' AND status <> 'VOID')
                            > (SELECT coalesce(sum(amount), 0) FROM payments WHERE sale_id = s.id AND kind = 'PAYMENT' AND status <> 'VOID')`);
    assert.deepEqual(over, []);
  });

  it('a refund never exceeds what the returns owe or the payment it is against; every failure leaves the books as they were', async () => {
    const sale = await held([custom('100.00')]);
    const zelle = await paid(sale, { method: 'ZELLE', amount: '50.00', reference: reference() });
    const cash = await paid(sale, { amount: '57.00' });
    is(await complete(sale), 200);
    is(await refundOf(cash, '1.00'), 409, 'NOTHING_OWED');
    is(await giveBack(sale, [{ line_id: sale.lines[0].id, quantity: 1 }]), 201);
    is(await refundOf(zelle, '60.00', { method: 'ZELLE', reference: reference() }), 409, 'REFUND_TOO_LARGE');
    is(await refundOf(zelle, '50.00', { method: 'ZELLE' }), 400, 'REFERENCE_REQUIRED');
    is(await refundOf(zelle, '50.00', { method: 'ZELLE', reference: reference(), refunded_date: '2999-01-01' }), 400, 'FUTURE_DATE');
    is(await refundOf(zelle, '50.00', { method: 'ZELLE', reference: reference(), refunded_date: '2000-01-01' }), 400, 'DATE_BEFORE_PAYMENT');
    is(await refundOf({ id: 99999999 }, '1.00', { entries_seen: 0 }), 404);
    const ref = reference();
    is(await refundOf(zelle, '50.00', { method: 'ZELLE', reference: ref }), 201);
    const done = is(await refundOf(cash, '57.00'), 201);
    assert.deepEqual([done.status, done.money.tax_refunded], ['REFUNDED', '7.00']);
    assert.equal(await count('payments', "sale_id = $1 AND kind = 'REFUND'", [sale.id]), 2);
  });

  it('a refund is dated the day it was really sent; the report lists it by that day with its tax, reference and receipt', async () => {
    const sale = await held([custom('100.00')]);
    const payment = await paid(sale, { method: 'ZELLE', amount: sale.total, reference: reference(), received_date: yesterday });
    is(await complete(sale), 200);
    is(await giveBack(sale, [{ line_id: sale.lines[0].id, quantity: 1 }], { returned_on: '2000-01-01' }), 400, 'DATE_BEFORE_SALE');
    is(await giveBack(sale, [{ line_id: sale.lines[0].id, quantity: 1 }], { returned_on: '2999-01-01' }), 400, 'FUTURE_DATE');
    is(await giveBack(sale, [{ line_id: sale.lines[0].id, quantity: 1 }], { returned_on: today }), 201);
    const ref = reference();
    const done = is(await refundOf(payment, '107.00', { method: 'ZELLE', reference: ref, refunded_date: yesterday }), 201);
    const entry = done.payments.at(-1);
    assert.equal((await one("SELECT (received_at AT TIME ZONE 'America/New_York')::date::text AS d FROM payments WHERE id = $1", [entry.id])).d, yesterday);
    const report = is(await owner('GET', `/api/admin/refunds/report?from=${yesterday}&to=${yesterday}`), 200);
    const row = report.refunds.find((r) => r.id === entry.id);
    assert.deepEqual([row.refunded_on, row.amount, row.tax, row.goods, row.reference, row.method, row.against, row.bank_matched], [yesterday, '107.00', '7.00', '100.00', ref, 'ZELLE', 'PAYMENT', false]);
    assert.ok(row.receipt_number && /^SCV-/.test(row.receipt_number));
    assert.ok(is(await owner('GET', `/api/admin/refunds/report?from=${today}&to=${today}`), 200).returns.some((r) => r.sale_id === sale.id && r.returned_on === today));
    assert.ok(Number(report.totals.refunded) >= 107 && report.totals.by_method.ZELLE);
    const none = is(await owner('GET', `/api/admin/refunds/report?from=2001-01-01&to=2001-01-31`), 200);
    assert.deepEqual([none.refunds, none.returns, none.kept, none.totals.refunded], [[], [], [], '0.00']);
    is(await owner('GET', `/api/admin/refunds/report?from=${today}&to=2001-01-31`), 400);
    is(await api('GET', `/api/admin/refunds/report?from=${yesterday}&to=${today}`), 403);
  });

  it('voiding an entry is not returning money: a payment on a completed sale is voided only on the owner’s confirmation and evidence; a refund made by mistake is, and the money is owed again', async () => {
    const { sale, payment } = await pieceSale();
    is(await api('POST', `/api/payments/${payment.id}/void`, { reason: 'Synthetic: wrong entry' }, ownerToken), 400, 'CONFIRM_NO_MONEY_MOVED');
    is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }]), 201);
    const first = is(await refundOf(payment, '50.00'), 201);
    const entry = first.payments.at(-1);
    is(await api('POST', `/api/payments/${entry.id}/void`, { reason: 'Synthetic: never sent' }, staffToken), 403);
    const voided = is(await api('POST', `/api/payments/${entry.id}/void`, { reason: 'Synthetic: the money was never sent', evidence: 'Synthetic: the statement shows nothing was sent', confirm_no_money_moved: true }, ownerToken), 200);
    assert.deepEqual([voided.money.refunded_for_returns, voided.money.refund_still_owed, voided.money.owed_back], ['0.00', '107.00', '107.00']);
    const row = voided.payments.find((p) => p.id === entry.id);
    assert.deepEqual([row.status, row.void_reason, row.refund_tax_amount, row.amount], ['VOID', 'Synthetic: the money was never sent', '3.27', '50.00']);
    assert.ok(voided.payments.length >= 2, 'the entry is kept in the history');
    // Its receipt is not changed, but says so and is not sent.
    const receipt = (await receiptsOf(sale)).find((r) => r.kind === 'REFUND');
    const shown = is(await api('GET', `/api/receipts/${receipt.id}`), 200);
    assert.equal(shown.entry_voided, true);
    is(await api('POST', `/api/receipts/${receipt.id}/email`, { client_request_id: requestId(), to: 'someone@example.invalid' }), 409, 'ENTRY_VOIDED');
    // The refund can be entered again: the tax comes out the same.
    const again = is(await refundOf(payment, '107.00'), 201);
    assert.deepEqual([again.status, again.money.tax_refunded, again.money.refunded_for_returns], ['REFUNDED', '7.00', '107.00']);
    // A full refund is no longer final: voided on evidence, the sale is completed again and the money is owed again (the full flow is in the corrections suite).
    const undone = is(await api('POST', `/api/payments/${again.payments.at(-1).id}/void`, { reason: 'Synthetic: entered twice', evidence: 'Synthetic: the statement shows nothing sent', confirm_no_money_moved: true }, ownerToken), 200);
    assert.deepEqual([undone.status, undone.money.refund_still_owed], ['COMPLETED', '107.00']);
  });

  it('L1: a voided refund stays listed for the days it was recorded for, with the day it was voided, and no total counts it', async () => {
    const earlier = (await one('SELECT ($1::date - 40)::text AS d', [today])).d;
    const unit = await mkUnit();
    const sale = await held([{ line_type: 'UNIT', physical_inventory_id: unit }]);
    const payment = await paid(sale, { received_date: earlier });
    is(await complete(sale), 200);
    is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }]), 201);
    const entry = is(await refundOf(payment, '50.00', { refunded_date: earlier }), 201).payments.at(-1);
    const report = async (from, to) => is(await owner('GET', `/api/admin/refunds/report?from=${from}&to=${to}`), 200);
    const before = await report(earlier, earlier);
    assert.deepEqual([before.refunds.map((r) => r.id), before.totals.refunded, before.totals.voided_from_period], [[entry.id], '50.00', 0]);
    is(await api('POST', `/api/payments/${entry.id}/void`, { reason: 'Synthetic: never sent', evidence: 'Synthetic: the statement shows nothing', confirm_no_money_moved: true }, ownerToken), 200);
    const after = await report(earlier, earlier);
    assert.deepEqual([after.refunds, after.totals.refunded, after.net.money_returned], [[], '0.00', '0.00']);
    assert.deepEqual([after.totals.voided_from_period, after.totals.voided_from_period_amount], [1, '50.00']);
    const row = after.voided_refunds.find((v) => v.id === entry.id);
    assert.deepEqual([row.refunded_on, row.voided_on, row.amount, row.refund_reason, row.reason, row.evidence, row.created_by, row.voided_by],
      [earlier, today, '50.00', 'Synthetic: money handed back', 'Synthetic: never sent', 'Synthetic: the statement shows nothing', OWNER.username, OWNER.username]);
    const onVoidDay = await report(today, today);
    assert.ok(onVoidDay.voided_refunds.some((v) => v.id === entry.id), 'listed on the day it was voided');
    assert.equal(onVoidDay.totals.voided_from_period, onVoidDay.voided_refunds.filter((v) => v.refunded_on === today).length, 'only those recorded for the day are counted as taken from it');
    assert.ok(!(await report(yesterday, yesterday)).voided_refunds.some((v) => v.id === entry.id), 'not listed for other days');
    const both = await report(earlier, today);
    assert.equal(both.voided_refunds.filter((v) => v.id === entry.id).length, 1, 'listed once when both days are inside the dates');
  });

  it('L5: a sale keeps the time it was first completed; a past sale has none', async () => {
    const { sale, payment } = await pieceSale();
    const done = await read(sale);
    assert.ok(done.first_completed_at);
    assert.equal(done.first_completed_at, done.completed_at);
    const reopened = is(await api('POST', `/api/payments/${payment.id}/void`, { reason: 'Synthetic: wrong entry', evidence: 'Synthetic: no money came', confirm_no_money_moved: true }, ownerToken), 200);
    assert.deepEqual([reopened.status, reopened.completed_at, reopened.first_completed_at], ['OPEN', null, done.first_completed_at]);
    await paid(reopened);
    const again = is(await complete(reopened), 200);
    assert.equal(again.first_completed_at, done.first_completed_at);
    assert.notEqual(again.completed_at, done.completed_at);
    const past = is(await owner('POST', '/api/sales/historical', {
      client_request_id: requestId(), sale_date: '2026-05-17', already_reported: true, tax_location_id: venue.id, state_tax: '0', local_tax: '0',
      lines: [custom('40.00')], payments: [{ method: 'CASH', amount: '40.00' }],
    }), 201);
    assert.deepEqual([past.sale_date, past.first_completed_at, past.status], ['2026-05-17', null, 'COMPLETED']);
  });

  it('money paid before a sale is finished: refundable and non-refundable terms, and a deposit the owner keeps', async () => {
    // Refundable: the deposit goes back, with no tax, a reason, a reference and the day it was sent.
    const a = await held([custom('100.00')]);
    is(await api('POST', `/api/sales/${a.id}/deposit-terms`, { terms: 'REFUNDABLE', note: 'Synthetic: told at the stand' }, staffToken), 403);
    is(await owner('POST', `/api/sales/${a.id}/deposit-terms`, { terms: 'REFUNDABLE' }), 400);
    assert.equal(is(await owner('POST', `/api/sales/${a.id}/deposit-terms`, { terms: 'REFUNDABLE', note: 'Synthetic: told at the stand' }), 200).deposit_terms, 'REFUNDABLE');
    const aDeposit = await paid(a, { method: 'ZELLE', amount: '30.00', reference: reference() });
    const back = is(await refundOf(aDeposit, '30.00', { method: 'ZELLE', reference: reference(), reason: 'Synthetic: the customer changed their mind', refunded_date: today }), 201);
    assert.deepEqual([back.payments.at(-1).refund_tax_amount, back.payments.at(-1).for_return, back.status], ['0.00', false, 'OPEN']);
    const cancelled = is(await api('POST', `/api/sales/${a.id}/cancel`, { reason: 'Synthetic: cancelled' }), 200);
    assert.deepEqual([cancelled.status, cancelled.money.owed_back], ['CANCELLED', '0.00']);
    const receipt = (await receiptsOf(a)).find((r) => r.kind === 'REFUND');
    const printed = is(await api('GET', `/api/receipts/${receipt.id}`), 200);
    assert.deepEqual([printed.snapshot.refund.purpose, printed.snapshot.refund.amount, printed.snapshot.refund.tax, printed.snapshot.lines], ['DEPOSIT', '30.00', '0.00', []]);

    // Non-refundable: returning it takes the owner's explicit exception; keeping it is the normal way out.
    const b = await held([custom('100.00')]);
    is(await owner('POST', `/api/sales/${b.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: custom work deposit' }), 200);
    const bDeposit = await paid(b, { amount: '40.00' });
    is(await refundOf(bDeposit, '40.00'), 409, 'NON_REFUNDABLE_DEPOSIT');
    is(await owner('POST', `/api/sales/${b.id}/forfeit`, { client_request_id: requestId(), amount: '40.00', reason: 'Synthetic: the customer withdrew' }), 400, 'INVALID_INPUT');
    is(await api('POST', `/api/sales/${b.id}/forfeit`, { client_request_id: requestId(), amount: '40.00', reason: 'Synthetic: the customer withdrew', confirm: true }, staffToken), 403);
    is(await owner('POST', `/api/sales/${b.id}/forfeit`, { client_request_id: requestId(), amount: '40.01', reason: 'Synthetic: the customer withdrew', confirm: true }), 409, 'FORFEIT_TOO_LARGE');
    is(await api('POST', `/api/sales/${b.id}/cancel`, { reason: 'Synthetic: too early' }), 409, 'PAYMENTS_HELD');
    const kept = is(await owner('POST', `/api/sales/${b.id}/forfeit`, { client_request_id: requestId(), amount: '40.00', reason: 'Synthetic: the customer withdrew', confirm: true }), 201);
    assert.deepEqual([kept.forfeitures.length, kept.forfeitures[0].terms, kept.forfeitures[0].overrides_terms, kept.forfeitures[0].tax_review, kept.money.forfeited], [1, 'NON_REFUNDABLE', false, 'PENDING', '40.00']);
    is(await refundOf(bDeposit, '1.00', { override_non_refundable: true }), 409, 'REFUND_TOO_LARGE');
    is(await api('POST', `/api/sales/${b.id}/complete`, {}), 409);
    is(await owner('POST', `/api/sales/${b.id}/deposit-terms`, { terms: 'REFUNDABLE', note: 'Synthetic: change' }), 409, 'DEPOSIT_KEPT');
    const gone = is(await api('POST', `/api/sales/${b.id}/cancel`, { reason: 'Synthetic: the deposit was kept' }), 200);
    assert.deepEqual([gone.status, gone.money.owed_back, gone.money.forfeited], ['CANCELLED', '0.00', '40.00']);
    // No tax is reversed on its own: the owner reviews it, once, and what was decided is recorded.
    assert.equal(await count('payments', "sale_id = $1 AND kind = 'REFUND'", [b.id]), 0);
    assert.equal(await count('finance_entries'), 0);
    const f = gone.forfeitures[0];
    is(await api('POST', `/api/admin/forfeitures/${f.id}/tax-review`, { note: 'Synthetic: reviewed' }, staffToken), 403);
    is(await owner('POST', `/api/admin/forfeitures/${f.id}/tax-review`, { note: 'x' }), 400);
    const review = { note: 'Synthetic: kept as income; no tax change made', tax_adjustment: '0.00' };
    const reviewed = is(await owner('POST', `/api/admin/forfeitures/${f.id}/tax-review`, review), 200);
    assert.deepEqual([reviewed.forfeitures[0].tax_review, reviewed.forfeitures[0].tax_reviewed_by], ['REVIEWED', OWNER.username]);
    is(await owner('POST', `/api/admin/forfeitures/${f.id}/tax-review`, review), 200);
    is(await owner('POST', `/api/admin/forfeitures/${f.id}/tax-review`, { note: 'Synthetic: a different decision' }), 409, 'ALREADY_REVIEWED');
    await assert.rejects(q("UPDATE deposit_forfeitures SET amount = 1 WHERE id = $1", [f.id]), /permanent record/);
    await assert.rejects(q('DELETE FROM deposit_forfeitures WHERE id = $1', [f.id]), /permanent records/);

    // Terms not stated, or refundable: keeping needs the owner to say it overrides them. Part kept, part returned.
    const c = await held([custom('100.00')]);
    const cDeposit = await paid(c, { amount: '50.00' });
    const ask = (extra) => withAgreement({ client_request_id: requestId(), amount: '20.00', reason: 'Synthetic: agreed by phone', confirm: true, ...extra });
    is(await owner('POST', `/api/sales/${c.id}/forfeit`, ask({})), 409, 'TERMS_NOT_NON_REFUNDABLE');
    const half = is(await owner('POST', `/api/sales/${c.id}/forfeit`, ask({ override_terms: true, evidence: 'Synthetic: the customer’s message saying to keep it' })), 201);
    assert.deepEqual([half.forfeitures[0].terms, half.forfeitures[0].overrides_terms, half.money.forfeited], [null, true, '20.00']);
    is(await refundOf(cDeposit, '30.01'), 409, 'REFUND_TOO_LARGE');
    is(await refundOf(cDeposit, '30.00'), 201);
    assert.equal(is(await api('POST', `/api/sales/${c.id}/cancel`, { reason: 'Synthetic: cancelled' }), 200).status, 'CANCELLED');
    // A sale that is finished cannot have a deposit kept; money not yet verified must be dealt with first.
    const d = await held([custom('100.00')]);
    is(await owner('POST', `/api/sales/${d.id}/forfeit`, ask({ override_terms: true })), 409, 'FORFEIT_TOO_LARGE');
    is(await payOf(d, { amount: '20.00' }), 201);
    is(await owner('POST', `/api/sales/${d.id}/forfeit`, ask({ override_terms: true })), 409, 'UNVERIFIED_PAYMENT');
    const finished = await completed();
    is(await owner('POST', `/api/sales/${finished.sale.id}/forfeit`, ask({ override_terms: true })), 409, 'NOT_OPEN');
  });

  it('money on a held sale paid in full is kept only where the customer was told it is not refundable; no override replaces that', async () => {
    const ask = (extra) => withAgreement({ client_request_id: requestId(), amount: '1.00', reason: 'Synthetic: the customer did not collect', confirm: true, ...extra });
    const rows = async (sale) => (await q('SELECT count(*)::int n FROM deposit_forfeitures WHERE sale_id = $1', [sale.id]))[0].n;
    const full = async (terms) => {
      const sale = await held([custom('100.00')]);
      if (terms) is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms, note: 'Synthetic: said before any money' }), 200);
      await paid(sale, { amount: sale.total });
      return sale;
    };
    // Nothing said, or said to be refundable: refused with and without the owner's override, and nothing is written.
    for (const terms of [null, 'REFUNDABLE']) {
      const sale = await full(terms);
      is(await owner('POST', `/api/sales/${sale.id}/forfeit`, ask({})), 409, 'PAID_IN_FULL_NOT_DISCLOSED');
      is(await owner('POST', `/api/sales/${sale.id}/forfeit`, ask({ override_terms: true })), 409, 'PAID_IN_FULL_NOT_DISCLOSED');
      is(await owner('POST', `/api/sales/${sale.id}/forfeit`, ask({ amount: sale.total, override_terms: true })), 409, 'PAID_IN_FULL_NOT_DISCLOSED');
      assert.deepEqual([await rows(sale), (await read(sale)).money.forfeited], [0, '0.00']);
    }
    // Told before paying: kept as agreed, by the owner only.
    const told = await full('NON_REFUNDABLE');
    is(await api('POST', `/api/sales/${told.id}/forfeit`, ask({}), staffToken), 403);
    const keeping = ask({ amount: told.total });
    const kept = is(await owner('POST', `/api/sales/${told.id}/forfeit`, keeping), 201);
    const asked = is(await owner('GET', `/api/sales/${told.id}/returns/outcome?client_request_id=${keeping.client_request_id}`), 200);
    assert.deepEqual([asked.what, asked.recorded], ['FORFEIT', { amount: told.total }]);
    assert.deepEqual([kept.forfeitures[0].overrides_terms, kept.money.forfeited, await rows(told)], [false, told.total, 1]);
    // Agreed only after the money was paid, and documented: the owner's recorded exception is still asked for, as before.
    const late = await full(null);
    is(await owner('POST', `/api/sales/${late.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: agreed later', agreed_on: today, confirm_customer_agreed: true, evidence: 'Synthetic: the customer’s signed note' }), 200);
    is(await owner('POST', `/api/sales/${late.id}/forfeit`, ask({})), 409, 'TERMS_NOT_NON_REFUNDABLE');
    assert.equal(is(await owner('POST', `/api/sales/${late.id}/forfeit`, ask({ override_terms: true })), 201).forfeitures[0].overrides_terms, true);
  });

  it('money once paid in full keeps that protection after refunds; a payment voided as a mistake does not count', async () => {
    const ask = (extra) => withAgreement({ client_request_id: requestId(), amount: '1.00', reason: 'Synthetic: the customer did not collect', confirm: true, ...extra });
    const keep = (sale, extra = {}) => owner('POST', `/api/sales/${sale.id}/forfeit`, ask(extra));
    const flag = async (sale) => (await read(sale)).money.paid_in_full_once;
    const refused = async (sale, what) => {
      assert.equal(await flag(sale), true, what);
      is(await keep(sale), 409, 'PAID_IN_FULL_NOT_DISCLOSED', what);
      is(await keep(sale, { override_terms: true }), 409, 'PAID_IN_FULL_NOT_DISCLOSED', what);
      assert.equal(await count('deposit_forfeitures', 'sale_id = $1', [sale.id]), 0, what);
    };
    // One cent back.
    const cent = await held([custom('100.00')]);
    is(await refundOf(await paid(cent), '0.01'), 201);
    await refused(cent, 'one cent refunded');
    // Most of it back in several parts, with the money said to be refundable.
    const parts = await held([custom('100.00')]);
    is(await owner('POST', `/api/sales/${parts.id}/deposit-terms`, { terms: 'REFUNDABLE', note: 'Synthetic: told at the stand' }), 200);
    const whole = await paid(parts);
    for (const amount of ['50.00', '30.00', '5.00']) is(await refundOf(whole, amount), 201);
    await refused(parts, 'several partial refunds');
    // All of it back, then a part taken again.
    const again = await held([custom('100.00')]);
    const first = await paid(again);
    is(await refundOf(first, first.amount), 201);
    await paid(again, { amount: '30.00' });
    await refused(again, 'refunded whole, then part paid again');
    // Paid in two parts with money returned between the entry of the last part and its verification.
    const order = await held([custom('100.00')]);
    const most = await paid(order, { amount: '60.00' });
    const rest = is(await payOf(order, { amount: (Number(order.total) - 60).toFixed(2) }), 201).payments.at(-1);
    is(await refundOf(most, '1.00'), 201);
    is(await api('POST', `/api/payments/${rest.id}/verify`, {}), 200);
    await refused(order, 'returned before the last part was verified');

    // Entered by mistake and voided: it never happened, so the part payment that follows keeps the owner's exception.
    const mistake = await held([custom('100.00')]);
    const wrong = await paid(mistake);
    is(await api('POST', `/api/payments/${wrong.id}/void`, { reason: 'Synthetic: wrong sale', evidence: 'Synthetic: the till shows nothing was taken', confirm_no_money_moved: true }, ownerToken), 200);
    assert.equal(await flag(mistake), false);
    await paid(mistake, { amount: '30.00' });
    assert.equal(await flag(mistake), false);
    is(await keep(mistake, { override_terms: true, evidence: 'Synthetic: the customer’s message saying to keep it' }), 201);
    // Never more than part paid at any one time, whatever was taken in all.
    const never = await held([custom('100.00')]);
    const one60 = await paid(never, { amount: '60.00' });
    is(await refundOf(one60, '60.00'), 201);
    await paid(never, { amount: '59.00' });
    assert.equal(await flag(never), false);
    is(await keep(never, { override_terms: true, evidence: 'Synthetic: the customer’s message saying to keep it' }), 201);
  });

  it('paid in full is judged against the total in force at the time, and a refund voided as a mistake never went back', async () => {
    const keep = (sale) => owner('POST', `/api/sales/${sale.id}/forfeit`, withAgreement({ client_request_id: requestId(), amount: '1.00', reason: 'Synthetic: the customer did not collect', confirm: true, override_terms: true }));
    const flag = async (sale) => (await read(sale)).money.paid_in_full_once;
    // A new rate raises the total after the money was all there. A rate cannot change on the day it was used, so the two
    // sales are held as of yesterday.
    const stand = await mkVenue();
    const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
    const heldYesterday = async () => {
      const made = await draft([custom('100.00')], {}, stand);
      await q(`UPDATE sales s SET status = 'OPEN', state_rate = r.state_rate, local_rate = r.local_rate, county_code = l.county_code,
                                tax_rate_id = r.id, tax_date = $3, version = s.version + 1
                 FROM tax_rates r JOIN tax_locations l ON l.id = r.tax_location_id WHERE s.id = $1 AND r.id = $2`, [made.id, stand.rates[0].id, yesterday]);
      return read(made);
    };
    const whole = await heldYesterday();
    const short = await heldYesterday();
    is(await refundOf(await paid(whole), '0.01'), 201);
    await paid(short, { amount: '50.00' });
    is(await owner('POST', `/api/admin/tax/locations/${stand.id}/rates`, rateBody({ state_rate_percent: '6', effective_from: today })), 201);
    for (const sale of [whole, short]) assert.equal(is(await owner('POST', `/api/sales/${sale.id}/reprice`, { reason: 'Synthetic: the new rate' }), 200).total, '108.00');
    assert.equal(await flag(whole), true, 'the new total does not undo it');
    is(await keep(whole), 409, 'PAID_IN_FULL_NOT_DISCLOSED');
    const taken = (await read(whole)).payments[0];
    is(await api('POST', `/api/payments/${taken.id}/void`, { reason: 'Synthetic: after the new rate' }, ownerToken), 400, 'CONFIRM_NO_MONEY_MOVED');
    is(await api('POST', `/api/payments/${taken.id}/void`, { reason: 'Synthetic: after the new rate', evidence: 'Synthetic: the till count shows nothing', confirm_no_money_moved: true }, ownerToken), 409, 'HAS_REFUND');
    const returned = (await read(whole)).payments.at(-1);
    is(await api('POST', `/api/payments/${returned.id}/void`, { reason: 'Synthetic: nothing was handed back', evidence: 'Synthetic: the till count shows the money is there', confirm_no_money_moved: true }, ownerToken), 200);
    is(await api('POST', `/api/payments/${taken.id}/void`, { reason: 'Synthetic: after the new rate' }, ownerToken), 400, 'CONFIRM_NO_MONEY_MOVED');
    assert.equal(await flag(short), false);
    is(await keep(short), 201);
    // A refund entered by mistake and voided does not count as money that went back.
    const sale = await held([custom('100.00')]);
    const part = await paid(sale, { amount: '60.00' });
    const back = is(await refundOf(part, '60.00'), 201).payments.at(-1);
    is(await api('POST', `/api/payments/${back.id}/void`, { reason: 'Synthetic: nothing was handed back', evidence: 'Synthetic: the till count shows the money is there', confirm_no_money_moved: true }, ownerToken), 200);
    await paid(sale, { amount: (Number(sale.total) - 60).toFixed(2) });
    assert.equal(await flag(sale), true);
    is(await keep(sale), 409, 'PAID_IN_FULL_NOT_DISCLOSED');
  });

  it('terms written down after money was taken are not agreed before payment, whatever "agreed on" day is typed', async () => {
    const before = new Date(Date.parse(`${today}T12:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
    const ask = (extra) => withAgreement({ client_request_id: requestId(), amount: '10.00', reason: 'Synthetic: the customer withdrew', confirm: true, ...extra });
    for (const amount of ['30.00', undefined]) {
      const sale = await held([custom('100.00')]);
      await paid(sale, amount ? { amount } : {});
      const said = { terms: 'NON_REFUNDABLE', note: 'Synthetic: said at the stand, written down now', agreed_on: before, confirm_customer_agreed: true };
      // The customer's agreement, the day and the note are not enough once money is in: what shows it is needed too.
      is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, said), 409, 'AGREEMENT_EVIDENCE_REQUIRED');
      is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { ...said, evidence: 'short' }), 400);
      assert.equal((await read(sale)).deposit_terms, null);
      const told = is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { ...said, evidence: 'Synthetic: the customer’s signed note' }), 200);
      assert.equal(told.deposit_terms_history.at(-1).evidence, 'Synthetic: the customer’s signed note');
      is(await owner('POST', `/api/sales/${sale.id}/forfeit`, ask({})), 409, 'TERMS_NOT_NON_REFUNDABLE');
      assert.equal(is(await owner('POST', `/api/sales/${sale.id}/forfeit`, ask({ override_terms: true })), 201).forfeitures[0].overrides_terms, true);
      const kept = await one("SELECT details FROM sales_audit WHERE sale_id = $1 AND action = 'DEPOSIT_KEPT'", [sale.id]);
      assert.deepEqual([kept.details.terms_agreed_after_payment, kept.details.customer_agreement], [true, agreement('10.00')]);
    }
    // Agreed after a payment that is entered as received earlier, or recorded before this rule: the terms do not stand,
    // so the customer's agreement to the amount is recorded with the owner's approval.
    const dated = await held([custom('100.00')]);
    is(await owner('POST', `/api/sales/${dated.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: told at the stand' }), 200);
    await paid(dated, { amount: '30.00', received_date: yesterday });
    assert.equal((await read(dated)).keep_needs_agreement, true);
    is(await owner('POST', `/api/sales/${dated.id}/forfeit`, ask({ override_terms: true, customer_agreement: undefined })), 409, 'CUSTOMER_AGREEMENT_REQUIRED');
    // A note that they agreed, or a ticked box, is not their agreement.
    is(await owner('POST', `/api/sales/${dated.id}/forfeit`, ask({ override_terms: true, customer_agreement: undefined, evidence: 'Synthetic: the customer’s message', confirm_customer_agreed: true })), 409, 'CUSTOMER_AGREEMENT_REQUIRED');
    is(await owner('POST', `/api/sales/${dated.id}/forfeit`, ask({ customer_agreement: agreement('10.00') })), 409, 'TERMS_NOT_NON_REFUNDABLE');
    assert.equal(await count('deposit_forfeitures', 'sale_id = $1', [dated.id]), 0);
    is(await owner('POST', `/api/sales/${dated.id}/forfeit`, ask({ override_terms: true })), 201);
    assert.equal((await one("SELECT details->'customer_agreement'->>'channel' AS c FROM sales_audit WHERE sale_id = $1 AND action = 'DEPOSIT_KEPT'", [dated.id])).c, 'EMAIL');
  });

  it('money received before the terms were written down stays late, however early the "agreed on" day is typed', async () => {
    const sale = await held([custom('100.00')]);
    // Terms typed first, with an old day, then the money entered as received yesterday: it was in hand before they were written.
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: typed first', agreed_on: '2020-01-02' }), 200);
    await paid(sale, { amount: '40.00', received_date: yesterday });
    const ask = (extra) => withAgreement({ client_request_id: requestId(), amount: '40.00', reason: 'Synthetic: the customer withdrew', confirm: true, ...extra });
    is(await owner('POST', `/api/sales/${sale.id}/forfeit`, ask({})), 409, 'TERMS_NOT_NON_REFUNDABLE');
    is(await owner('POST', `/api/sales/${sale.id}/forfeit`, ask({ override_terms: true, customer_agreement: undefined })), 409, 'CUSTOMER_AGREEMENT_REQUIRED');
    assert.equal(await count('deposit_forfeitures', 'sale_id = $1', [sale.id]), 0);
    is(await owner('POST', `/api/sales/${sale.id}/forfeit`, ask({ override_terms: true })), 201);
  });

  it('voiding a part payment with only a reason and entering it again does not turn late terms into terms told before payment', async () => {
    const reason = 'Synthetic: entered by mistake';
    const earlier = new Date(Date.parse(`${today}T12:00:00Z`) - 5 * 86400000).toISOString().slice(0, 10);
    const keep = (sale, extra = {}) => owner('POST', `/api/sales/${sale.id}/forfeit`, withAgreement({ client_request_id: requestId(), amount: '40.00', reason: 'Synthetic: the customer withdrew', confirm: true, ...extra }));
    const tell = (sale, extra) => owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: written down now', ...extra });
    // Told refundable at first, then voided, changed with an earlier day, and entered again.
    const dated = await held([custom('100.00')]);
    is(await owner('POST', `/api/sales/${dated.id}/deposit-terms`, { terms: 'REFUNDABLE', note: 'Synthetic: told at the stand' }), 200);
    const taken = await paid(dated, { amount: '40.00', received_date: earlier });
    is(await api('POST', `/api/payments/${taken.id}/void`, { reason }, ownerToken), 200);
    assert.equal((await read(dated)).money.money_entered, true);
    is(await tell(dated, { agreed_on: earlier, confirm_customer_agreed: true }), 409, 'AGREEMENT_EVIDENCE_REQUIRED');
    // Nothing told at all, voided, then written down as if before any money.
    const untold = await held([custom('100.00')]);
    const first = await paid(untold, { amount: '40.00' });
    is(await api('POST', `/api/payments/${first.id}/void`, { reason }, ownerToken), 200);
    is(await tell(untold, {}), 409, 'AGREEMENT_REQUIRED');
    is(await tell(untold, { agreed_on: today, confirm_customer_agreed: true }), 409, 'AGREEMENT_EVIDENCE_REQUIRED');
    is(await tell(untold, { agreed_on: today, confirm_customer_agreed: true, evidence: 'Synthetic: the customer’s message' }), 200);
    await paid(untold, { amount: '40.00' });
    is(await keep(untold), 409, 'TERMS_NOT_NON_REFUNDABLE');
    assert.equal(is(await keep(untold, { override_terms: true }), 201).forfeitures[0].overrides_terms, true);
    // A payment shown never to have arrived is as if it was never entered.
    const never = await held([custom('100.00')]);
    const whole = await paid(never);
    is(await api('POST', `/api/payments/${whole.id}/void`, { reason, evidence: 'Synthetic: the till count shows nothing', confirm_no_money_moved: true }, ownerToken), 200);
    assert.equal((await read(never)).money.money_entered, false);
    is(await tell(never, {}), 200);
  });

  it('the owner can say, with what shows it, that a mistyped part payment never arrived; then it does not count as paid', async () => {
    const reason = 'Synthetic: the wrong amount was typed';
    const proof = { evidence: 'Synthetic: the till count shows nothing extra', confirm_no_money_moved: true };
    const entered = async (sale) => (await read(sale)).money.money_entered;
    const sale = await held([custom('100.00')]);
    const typo = is(await payOf(sale, { amount: '90.00' }), 201).payments.at(-1);
    is(await api('POST', `/api/payments/${typo.id}/void`, { reason, confirm_no_money_moved: true }, ownerToken), 400, 'EVIDENCE_REQUIRED');
    is(await api('POST', `/api/payments/${typo.id}/void`, { reason, ...proof }, ownerToken), 200);
    assert.equal(await entered(sale), false);
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: told at the stand' }), 200);
    await paid(sale, { amount: '40.00' });
    assert.equal(is(await owner('POST', `/api/sales/${sale.id}/forfeit`, { client_request_id: requestId(), amount: '40.00', reason: 'Synthetic: the customer withdrew', confirm: true }), 201).forfeitures[0].overrides_terms, false);
    // Staff cannot say it: their voided entry still counts.
    const other = await held([custom('100.00')]);
    const own = is(await payOf(other, { amount: '90.00' }), 201).payments.at(-1);
    is(await api('POST', `/api/payments/${own.id}/void`, { reason, ...proof }, staffToken), 200);
    assert.equal(await entered(other), true);
    assert.equal((await one("SELECT details->>'confirmed_no_money_moved' AS c FROM sales_audit WHERE sale_id = $1 AND action = 'PAYMENT_VOIDED'", [other.id])).c, null);
  });

  describe('voiding a verified payment of a sale once paid in full', () => {
    const reason = 'Synthetic: entered by mistake';
    const proof = { reason, evidence: 'Synthetic: the till count shows nothing was taken', confirm_no_money_moved: true };
    const voidIt = (payment, body, token = ownerToken) => api('POST', `/api/payments/${payment.id}/void`, body, token);
    const keep = (sale, extra = {}) => owner('POST', `/api/sales/${sale.id}/forfeit`, withAgreement({ client_request_id: requestId(), amount: '10.00', reason: 'Synthetic: the customer did not collect', confirm: true, override_terms: true, ...extra }));
    const statuses = async (sale) => (await q('SELECT status FROM payments WHERE sale_id = $1 ORDER BY id', [sale.id])).map((p) => p.status);
    const voids = (sale) => q("SELECT details, created_by FROM sales_audit WHERE sale_id = $1 AND action = 'PAYMENT_VOIDED' ORDER BY id", [sale.id]);
    // A held sale of exactly 100.00, paid 60.00 and then 40.00.
    const sixtyForty = async () => {
      const sale = await held([custom('93.46')]);
      assert.equal(sale.total, '100.00');
      const sixty = await paid(sale, { amount: '60.00' });
      const forty = await paid(sale, { amount: '40.00' });
      return { sale, sixty, forty };
    };

    it('is refused without the confirmation and the evidence, for either part, and staff cannot do it at all', async () => {
      const { sale, sixty, forty } = await sixtyForty();
      for (const payment of [forty, sixty]) {
        is(await voidIt(payment, { reason }), 400, 'CONFIRM_NO_MONEY_MOVED');
        is(await voidIt(payment, { reason, evidence: proof.evidence }), 400, 'CONFIRM_NO_MONEY_MOVED');
        is(await voidIt(payment, { reason, confirm_no_money_moved: true }), 400, 'EVIDENCE_REQUIRED');
        is(await voidIt(payment, { ...proof, evidence: 'short' }), 400);
        is(await voidIt(payment, proof, staffToken), 403, 'OWNER_ONLY');
      }
      assert.deepEqual(await statuses(sale), ['VERIFIED', 'VERIFIED']);
      assert.equal((await voids(sale)).length, 0);
      is(await keep(sale), 409, 'PAID_IN_FULL_NOT_DISCLOSED');
      // A cent going back does not open the way either.
      is(await refundOf(sixty, '0.01'), 201);
      is(await voidIt(forty, { reason }), 400, 'CONFIRM_NO_MONEY_MOVED');
      is(await keep(sale), 409, 'PAID_IN_FULL_NOT_DISCLOSED');
    });

    it('a real mistake is still corrected, on the record; what is left is then an ordinary part payment', async () => {
      const { sale, sixty, forty } = await sixtyForty();
      const after = is(await voidIt(forty, proof), 200);
      assert.deepEqual([after.money.paid_in_full_once, await statuses(sale)], [false, ['VERIFIED', 'VOID']]);
      const [entry] = await voids(sale);
      assert.deepEqual([entry.created_by, entry.details.confirmed_no_money_moved, entry.details.sale_was_paid_in_full, entry.details.evidence, entry.details.reason],
        [OWNER.username, true, true, proof.evidence, reason]);
      is(await keep(sale), 201);
      // Money kept from the 60.00 is not voided from under it.
      is(await voidIt(sixty, proof), 409, 'DEPOSIT_KEPT_FROM_IT');
    });

    it('a sale never paid in full is corrected with a reason, as before', async () => {
      const sale = await held([custom('100.00')]);
      const part = await paid(sale, { amount: '60.00' });
      is(await voidIt(part, { reason }), 200);
      assert.equal((await voids(sale))[0].details.sale_was_paid_in_full, undefined);
    });

    it('holds for a transfer that paid more than the total', async () => {
      const sale = await held([custom('93.46')]);
      const made = is(await payOf(sale, { method: 'ZELLE', amount: '120.00', reference: `Z-${requestId()}`, record_excess_as_overpayment: true }), 201);
      is(await api('POST', `/api/payments/${made.payments[0].id}/verify`, {}), 200);
      for (const payment of made.payments) is(await voidIt(payment, { reason }), 400, 'CONFIRM_NO_MONEY_MOVED');
      is(await voidIt(made.payments[0], proof), 200);
      assert.deepEqual(await statuses(sale), ['VOID', 'VOID']);
    });

    it('holds when many ask at once, and when a part is voided on evidence while the other is tried without', async () => {
      const first = await sixtyForty();
      const tries = await Promise.all([voidIt(first.sixty, { reason }), voidIt(first.forty, { reason }), voidIt(first.forty, { reason }, staffToken), keep(first.sale)]);
      assert.deepEqual(tries.map((r) => r.status), [400, 400, 403, 409]);
      assert.deepEqual(await statuses(first.sale), ['VERIFIED', 'VERIFIED']);
      const twice = await Promise.all([voidIt(first.forty, proof), voidIt(first.forty, proof)]);
      assert.deepEqual(twice.map((r) => r.status), [200, 200]);
      assert.equal((await voids(first.sale)).length, 1);
      for (let n = 0; n < 4; n += 1) {
        const { sale, sixty, forty } = await sixtyForty();
        const [plain, evidenced] = await Promise.all([voidIt(sixty, { reason }), voidIt(forty, proof)]);
        assert.equal(evidenced.status, 200);
        // Without evidence it succeeds only if it came after the 40.00 was shown never to have arrived.
        const order = (await voids(sale)).map((v) => v.details.payment_ids[0]);
        assert.deepEqual(order, plain.status === 200 ? [forty.id, sixty.id] : [forty.id]);
      }
    });
  });

  it('a returned piece is inspected, with notes, before it can be offered again, and a damaged one follows the damage rules', async () => {
    const { sale, unit } = await pieceSale();
    is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }]), 201);
    const set = (status, notes) => owner('PATCH', `/api/admin/physical-inventory/${unit}/status`, { status, condition_notes: notes });
    is(await set('AVAILABLE'), 400, 'INVALID_PI_TRANSITION');
    is(await set('INSPECTED'), 400, 'RETURN_NOTES_REQUIRED');
    assert.equal(await unitStatus(unit), 'INSPECTION_REQUIRED');
    is(await set('INSPECTED', 'Synthetic: no damage found after the return'), 200);
    assert.equal(is(await owner('GET', '/api/admin/returns/pieces'), 200).pieces.find((p) => p.id === unit).status, 'INSPECTED');
    is(await set('AVAILABLE'), 200);
    assert.equal(is(await owner('GET', '/api/admin/returns/pieces'), 200).pieces.find((p) => p.id === unit), undefined, 'decided: no longer waiting');
    assert.deepEqual((await movementsOf(unit)).slice(-4), ['SOLD', 'RETURNED', 'INSPECTED', 'ADJUSTED']);
    // A piece damaged on its way back cannot go straight back either.
    const second = await pieceSale();
    is(await giveBack(second.sale, [{ line_id: lineOf(second.sale).id, quantity: 1 }]), 201);
    assert.equal(is(await owner('PATCH', `/api/admin/physical-inventory/${second.unit}/status`, { status: 'DAMAGED', condition_notes: 'Synthetic: cracked frame' }), 200).status, 'DAMAGED');
    is(await owner('PATCH', `/api/admin/physical-inventory/${second.unit}/status`, { status: 'AVAILABLE' }), 400, 'INVALID_PI_TRANSITION');
    // It can be sold again after that, and the earlier sale keeps its line.
    const again = await held([{ line_id: undefined, line_type: 'UNIT', physical_inventory_id: unit }]);
    assert.equal(again.lines[0].physical_inventory_id, unit);
    assert.equal(lineOf(await read(sale)).returned_quantity, 1);
  });

  it('a sale from a website request: returning its piece frees the request item and leaves the other sale of the request alone', async () => {
    if (!quoting) return;
    const art = `pos9-req-${next()}`;
    await q("INSERT INTO artworks (id, title, category, status, show_on_website, price, price_usd) VALUES ($1, 'POS9 requested', 'warli-art', 'IN_STOCK', true, 5000, '100.00')", [art]);
    const request = (await one("INSERT INTO order_requests (customer_name, customer_email, customer_phone, customer_message, status) VALUES ('Synthetic Buyer', 'buyer@example.invalid', '555 0100', 'Synthetic note', 'CONFIRMED') RETURNING id")).id;
    const items = [];
    for (let i = 0; i < 2; i++) {
      const item = (await one(`INSERT INTO order_request_items (order_request_id, artwork_id, quantity, snapshot_title, snapshot_price_usd, snapshot_availability)
                               VALUES ($1, $2, 1, 'POS9 requested', '100.00', 'IN_STOCK') RETURNING id`, [request, art])).id;
      await q("UPDATE order_request_items SET quoted_currency = 'USD', quoted_unit_price = '100.00', quoted_line_total = '100.00', quote_country_code = 'US', quote_basis = 'USD_BASE' WHERE id = $1", [item]);
      items.push(item);
    }
    const units = [await mkUnit(), await mkUnit()];
    await q('UPDATE physical_inventory SET artwork_id = $1 WHERE id = ANY($2)', [art, units]);
    for (let i = 0; i < 2; i++) is(await owner('POST', `/api/admin/order-requests/${request}/reserve`, { item_id: items[i], physical_inventory_id: units[i] }), 200);
    const give = (item_id, extra) => ({ item_id, include_reserved: false, unit_ids: [], made_to_order: 0, not_sold: 0, ...extra });
    const first = is(await api('POST', `/api/sales/requests/${request}`, { client_request_id: requestId(), tax_location_id: venue.id,
      items: [give(items[0], { include_reserved: true }), give(items[1], { not_sold: 1, customer_agreed: true, not_sold_reason: 'Synthetic: kept for later', reserved_decision: 'KEEP' })] }), 201);
    await paid(first);
    is(await complete(first, { fulfilment_confirmed: true }), 200);
    const second = is(await api('POST', `/api/sales/requests/${request}`, { client_request_id: requestId(), tax_location_id: venue.id, items: [give(items[1], { include_reserved: true })] }), 201);
    const secondPayment = await paid(second);
    is(await complete(second, { fulfilment_confirmed: true }), 200);
    assert.equal((await one('SELECT status FROM order_requests WHERE id = $1', [request])).status, 'FULFILLED');
    const firstPayment = (await read(first)).payments[0];

    // The first sale's piece comes back; the follow-on sale and the request are untouched.
    const firstLine = (await read(first)).lines[0];
    const back = is(await giveBack(first, [{ line_id: firstLine.id, quantity: 1 }]), 201);
    assert.deepEqual([await unitStatus(units[0]), await unitStatus(units[1])], ['INSPECTION_REQUIRED', 'SOLD']);
    assert.equal((await one('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [items[0]])).physical_inventory_id, null, 'the item no longer points at a piece that has gone back');
    assert.equal((await one('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [items[1]])).physical_inventory_id, units[1]);
    assert.equal((await one('SELECT status FROM order_requests WHERE id = $1', [request])).status, 'FULFILLED');
    assert.equal(back.request_record.request_status, 'FULFILLED');
    const untouched = await read(second);
    assert.deepEqual([untouched.status, untouched.returns.length, untouched.money.refund_due, untouched.entry_count], ['COMPLETED', 0, '0.00', 2]); // 2: the payment and its later confirmation (ARCH-POS-14)
    is(await refundOf(firstPayment, '107.00'), 201);
    assert.deepEqual([(await read(first)).status, (await read(second)).status], ['REFUNDED', 'COMPLETED']);
    // The follow-on's own piece can come back later, independently.
    is(await giveBack(second, [{ line_id: (await read(second)).lines[0].id, quantity: 1 }]), 201);
    is(await refundOf(secondPayment, '107.00'), 201);
    assert.deepEqual([(await read(second)).status, await unitStatus(units[1])], ['REFUNDED', 'INSPECTION_REQUIRED']);
  });

  it('a corrected receipt replaces confirmed English wording without touching the original; refund receipts need wording too', async () => {
    const name = '张伟 (Synthetic)';
    const { sale, payment } = await completed([custom('100.00')], { customer: { name } });
    const [original] = await receiptsOf(sale);
    assert.equal(original.needs_wording, true);
    const confirm = (receipt, english) => api('POST', `/api/receipts/${receipt.id}/wording`, { wording: [{ original: name, english }], confirmed: true });
    const correct = (receipt, body, token = ownerToken) => api('POST', `/api/receipts/${receipt.id}/correct`, body, token);
    const asked = (english, extra = {}) => ({ wording: [{ original: name, english }], confirmed: true, reason: 'Synthetic: the spelling was wrong', ...extra });
    is(await correct(original, asked('Zhang Wei')), 409, 'WORDING_NOT_CONFIRMED');
    is(await confirm(original, 'Zhang Wai'), 200);
    const first = await stored(original.id);
    is(await correct(original, asked('Zhang Wei'), staffToken), 403);
    is(await correct(original, asked('Zhang Wai')), 409, 'NOTHING_CHANGED');
    is(await correct(original, asked('Zhang Wei', { confirmed: false })), 400);
    is(await correct(original, asked('Zhang Wei', { reason: 'no' })), 400);
    is(await correct(original, asked('张伟')), 400, 'INVALID_INPUT');
    const fixed = is(await correct(original, asked('Zhang Wei')), 201);
    assert.notEqual(fixed.number, original.number);
    assert.deepEqual([fixed.corrects.number, fixed.printed.customer.name, fixed.snapshot.correction.replaces.number], [original.number, 'Zhang Wei', original.number]);
    assert.equal(fixed.wording.confirmed.entries[0].english, 'Zhang Wei');
    // Said again: the same receipt. A different wording once it has been corrected: refused (correct the new one).
    assert.equal(is(await correct(original, asked('Zhang Wei')), 200).id, fixed.id);
    is(await correct(original, asked('Zhang Way')), 409, 'ALREADY_CORRECTED');
    // The original is exactly as it was, still says what it said, and is marked as replaced; it is not sent.
    const kept = await stored(original.id);
    assert.deepEqual([kept.snapshot, kept.sha256, kept.receipt_number], [first.snapshot, first.sha256, first.receipt_number]);
    const shown = is(await api('GET', `/api/receipts/${original.id}`), 200);
    assert.deepEqual([shown.replaced_by.number, shown.printed.customer.name], [fixed.number, 'Zhang Wai']);
    is(await api('POST', `/api/receipts/${original.id}/email`, { client_request_id: requestId(), to: 'someone@example.invalid' }), 409, 'SUPERSEDED');
    assert.equal((await receiptsOf(sale)).find((r) => r.id === original.id).replaced_by.number, fixed.number);
    const pdf = await api('GET', `/api/receipts/${fixed.id}/pdf`);
    assert.equal(pdf.status, 200);
    assert.ok(pdf.buffer.toString('latin1').includes('CORRECTED') || pdf.buffer.length > 1500);
    await assert.rejects(q("UPDATE receipts SET snapshot = '{}' WHERE id = $1", [original.id]), /cannot be changed/);
    await assert.rejects(q("INSERT INTO receipts (sale_id, receipt_number, kind, snapshot, created_by, corrects_receipt_id, correction_reason) VALUES ($1, 'SCV-9999-00001', 'SALE', '{}', 'x', $2, 'again')", [sale.id, original.id]), /uq_receipts_corrected/);

    // A receipt that prints as it is has nothing to correct this way.
    const plain = await completed([custom('10.00')]);
    is(await correct((await receiptsOf(plain.sale))[0], asked('Zhang Wei')), 409, 'NO_WORDING_NEEDED');

    // The refund receipt for this customer carries the name too: it is not given out until the wording is confirmed.
    is(await giveBack(sale, [{ line_id: sale.lines[0].id, quantity: 1 }]), 201);
    is(await refundOf(payment, '107.00'), 201);
    const refundReceipt = (await receiptsOf(sale)).find((r) => r.kind === 'REFUND');
    assert.equal(refundReceipt.needs_wording, true);
    is(await api('GET', `/api/receipts/${refundReceipt.id}/pdf`), 409, 'WORDING_NEEDED');
    is(await confirm(refundReceipt, 'Zhang Wei'), 200);
    assert.equal((await api('GET', `/api/receipts/${refundReceipt.id}/pdf`)).status, 200);
    const fixedRefund = is(await correct(refundReceipt, asked('Zhang Wei Li')), 201);
    assert.deepEqual([fixedRefund.kind, fixedRefund.payment_id, fixedRefund.corrects.number], ['REFUND', refundReceipt.payment_id || fixedRefund.payment_id, refundReceipt.number]);
    assert.equal(await count('receipts', 'payment_id = $1', [fixedRefund.payment_id]), 2, 'the refund receipt and its correction');
  });

  // Independent review, 2026-12-26.
  it('one customer agreement does not stand for a second amount, and is not dated before the money was taken', async () => {
    const sale = await held([custom('100.00')]);
    await paid(sale, { amount: '50.00' });
    const ask = (extra) => ({ client_request_id: requestId(), amount: '20.00', reason: 'Synthetic: the customer did not collect', confirm: true, override_terms: true,
      customer_agreement: agreement('20.00'), ...extra });
    const keep = (sent) => owner('POST', `/api/sales/${sale.id}/forfeit`, sent);
    is(await keep(ask()), 201);
    // The same agreement sent again, as a form left filled in would send it.
    assert.match(is(await keep(ask()), 409, 'AGREEMENT_AMOUNT_MISMATCH').error, /already retained/);
    is(await keep(ask({ customer_agreement: agreement('40.00', { agreed_on: '2001-01-01' }) })), 400, 'AGREEMENT_BEFORE_PAYMENT');
    assert.equal((await read(sale)).money.forfeited, '20.00');
    assert.equal(is(await keep(ask({ customer_agreement: agreement('40.00') })), 201).money.forfeited, '40.00');
    assert.equal(await count('deposit_forfeitures', 'sale_id = $1', [sale.id]), 2);
  });

  it('deposit terms recorded from a screen that has since changed are refused and change nothing', async () => {
    const sale = await held([custom('100.00')]);
    const seen = (await read(sale)).entry_count;
    const said = (terms) => ({ terms, note: 'Synthetic: told at the stand', entries_seen: seen });
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, said('REFUNDABLE')), 200);
    // The same request again, as after a lost reply: it is already recorded and is not said to have failed.
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, said('REFUNDABLE')), 200);
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, said('NON_REFUNDABLE')), 409, 'PAYMENTS_CHANGED');
    // The same terms with another note or evidence is not that request: it is not answered as saved.
    const other = { ...said('REFUNDABLE'), note: 'Synthetic: a signed note was added', evidence: 'Synthetic: the customer’s signed note' };
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, other), 409, 'PAYMENTS_CHANGED');
    const current = { ...other, entries_seen: (await read(sale)).entry_count };
    assert.match(is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, current), 409, 'TERMS_UNCHANGED').error, /were not saved/);
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { ...current, note: said('REFUNDABLE').note }), 409, 'TERMS_UNCHANGED');
    assert.equal((await read(sale)).deposit_terms, 'REFUNDABLE');
    assert.equal(await count('sales_audit', "sale_id = $1 AND action = 'DEPOSIT_TERMS_SET'", [sale.id]), 1);
  });

  describe('keeping a part payment where nothing says it is non-refundable', () => {
    const reason = 'Synthetic: the customer is not going ahead';
    const evidence = 'Synthetic: the customer’s message saying to keep it'; // for a change of terms
    const body = (extra = {}) => ({ client_request_id: requestId(), amount: '40.00', reason, confirm: true, override_terms: true, customer_agreement: agreement(extra.amount || '40.00'), ...extra });
    const keep = (sale, sent, token = ownerToken) => api('POST', `/api/sales/${sale.id}/forfeit`, sent, token);
    const partPaid = async (terms, ...amounts) => {
      const sale = await held([custom('100.00')]);
      if (terms) is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms, note: 'Synthetic: said before any money' }), 200);
      for (const amount of amounts.length ? amounts : ['50.00']) await paid(sale, { amount });
      return sale;
    };
    const written = async (sale) => [await count('deposit_forfeitures', 'sale_id = $1', [sale.id]), await count('sales_audit', "sale_id = $1 AND action = 'DEPOSIT_KEPT'", [sale.id])];

    it('is refused without the customer’s agreement, the reason or either confirmation, and nothing is written', async () => {
      for (const terms of [null, 'REFUNDABLE']) {
        const sale = await partPaid(terms);
        assert.equal((await read(sale)).keep_needs_agreement, true);
        for (const missing of [undefined, null]) is(await keep(sale, body({ customer_agreement: missing })), 409, 'CUSTOMER_AGREEMENT_REQUIRED', `${terms} ${JSON.stringify(missing)}`);
        is(await keep(sale, body({ customer_agreement: undefined, evidence, confirm_customer_agreed: true })), 409, 'CUSTOMER_AGREEMENT_REQUIRED');
        // Each part of the agreement is needed: the date, how, the amount, and their words or where the evidence is.
        for (const part of [{ agreed_on: undefined }, { channel: undefined }, { channel: 'GUESSED' }, { amount: undefined }, { amount: '0' },
          { words: undefined }, { words: 'ok' }, { words: undefined, evidence_reference: 'email' }]) {
          is(await keep(sale, body({ customer_agreement: agreement('40.00', part) })), 400, 'INVALID_INPUT', JSON.stringify(part));
        }
        is(await keep(sale, body({ customer_agreement: agreement('40.00', { agreed_on: '2999-01-01' }) })), 400, 'FUTURE_DATE');
        // The agreement is to one amount: more or less than it is not retained.
        is(await keep(sale, body({ customer_agreement: agreement('39.99') })), 409, 'AGREEMENT_AMOUNT_MISMATCH');
        is(await keep(sale, body({ amount: '20.00', customer_agreement: agreement('40.00') })), 409, 'AGREEMENT_AMOUNT_MISMATCH');
        for (const missing of [undefined, '', '    ', 'no']) is(await keep(sale, body({ reason: missing })), 400);
        is(await keep(sale, body({ confirm: undefined })), 400, 'INVALID_INPUT');
        is(await keep(sale, body({ confirm: 'true' })), 400, 'INVALID_INPUT');
        is(await keep(sale, body({ override_terms: undefined })), 409, 'TERMS_NOT_NON_REFUNDABLE');
        is(await keep(sale, body({ override_terms: false })), 409, 'TERMS_NOT_NON_REFUNDABLE');
        assert.deepEqual(await written(sale), [0, 0]);
        assert.equal((await read(sale)).money.forfeited, '0.00');
      }
    });

    it('is refused to staff with everything filled in, who cannot record terms to get round it either', async () => {
      const sale = await partPaid(null);
      is(await keep(sale, body(), staffToken), 403);
      is(await api('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: by staff', agreed_on: today, confirm_customer_agreed: true, evidence }, staffToken), 403);
      assert.deepEqual(await written(sale), [0, 0]);
    });

    it('is recorded once with the reason and the agreement, in an audit that cannot be changed, and reported once', async () => {
      const sale = await partPaid(null);
      const sent = body();
      const kept = is(await keep(sale, sent), 201);
      assert.deepEqual([kept.forfeitures.length, kept.forfeitures[0].overrides_terms, kept.forfeitures[0].reason, kept.forfeitures[0].tax_review, kept.money.forfeited, kept.money.kept_to_return], [1, true, reason, 'PENDING', '40.00', '10.00']);
      const audit = await one("SELECT id, created_by, details FROM sales_audit WHERE sale_id = $1 AND action = 'DEPOSIT_KEPT'", [sale.id]);
      assert.deepEqual([audit.created_by, audit.details.reason, audit.details.customer_agreement, audit.details.overrides_terms, audit.details.amount], [OWNER.username, reason, agreement('40.00'), true, '40.00']);
      assert.deepEqual(kept.forfeitures[0].customer_agreement, agreement('40.00'));
      await assert.rejects(q("UPDATE sales_audit SET details = '{}' WHERE id = $1", [audit.id]));
      await assert.rejects(q('DELETE FROM sales_audit WHERE id = $1', [audit.id]));
      // Sent again: the same answer, nothing more. The same request with another agreement is not the same request.
      is(await keep(sale, sent), 200);
      is(await keep(sale, { ...sent, customer_agreement: agreement('40.00', { words: 'Synthetic: a different message' }) }), 409, 'IDEMPOTENCY_CONFLICT');
      assert.deepEqual(await written(sale), [1, 1]);
      const report = is(await owner('GET', `/api/admin/refunds/report?from=${today}&to=${today}`), 200);
      const mine = JSON.stringify(report).split(`"sale_id":${sale.id},`).length - 1;
      assert.equal(mine, 1, 'the kept money appears once in the report');
    });

    it('holds after partial refunds and split payments, for no more than is held; a sale once paid in full is still never kept', async () => {
      const split = await partPaid(null, '30.00', '29.00');
      const [first] = (await read(split)).payments;
      is(await refundOf(first, '25.00'), 201);
      is(await keep(split, body({ amount: '34.00', customer_agreement: undefined })), 409, 'CUSTOMER_AGREEMENT_REQUIRED');
      is(await keep(split, body({ amount: '34.01' })), 409, 'FORFEIT_TOO_LARGE');
      assert.equal(is(await keep(split, body({ amount: '34.00' })), 201).money.forfeited, '34.00');
      const full = await held([custom('100.00')]);
      const all = await paid(full);
      is(await refundOf(all, '80.00'), 201);
      is(await keep(full, body({ amount: '10.00' })), 409, 'PAID_IN_FULL_NOT_DISCLOSED');
      assert.deepEqual(await written(full), [0, 0]);
    });

    // ARCH-POS-14 F-13: what looks empty on the screen is not a reason or evidence.
    it('refuses the customer’s words, a reason or a note that is only invisible characters or punctuation, and writes nothing', async () => {
      const sale = await partPaid(null);
      const blank = ['\u200B'.repeat(12), '\u3164'.repeat(12), '\u2800'.repeat(12), '.'.repeat(12), '-- -- -- -- --', 'abc\u200B\u200B\u200B\u200B\u200B\u200B\u200B\u200B'];
      for (const text of blank) {
        is(await keep(sale, body({ customer_agreement: agreement('40.00', { words: text }) })), 400, 'INVALID_INPUT', JSON.stringify(text));
        is(await keep(sale, body({ customer_agreement: agreement('40.00', { words: undefined, evidence_reference: text }) })), 400, 'INVALID_INPUT', JSON.stringify(text));
        is(await keep(sale, body({ reason: text.slice(0, 3) === 'abc' ? '\u200B'.repeat(6) : text })), 400, 'INVALID_INPUT', JSON.stringify(text));
      }
      is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'REFUNDABLE', note: '\u200B\u200B\u200B' }), 400, 'INVALID_INPUT');
      assert.deepEqual(await written(sale), [0, 0]);
      assert.equal((await read(sale)).deposit_terms, null);
      // Words in another script are words.
      is(await keep(sale, body({ customer_agreement: agreement('40.00', { words: 'ग्राहक का संदेश: रख लें' }) })), 201);
    });

    // ARCH-POS-14 F-14: a decision made before the terms changed in another tab is not recorded against the new terms.
    it('refuses a decision to keep money that was made before the terms were changed elsewhere', async () => {
      const sale = await partPaid(null);
      const before = (await read(sale)).entry_count; // the first tab, still showing no terms
      is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'REFUNDABLE', note: 'Synthetic: told in the second tab', agreed_on: today, confirm_customer_agreed: true }), 200);
      assert.equal((await read(sale)).entry_count, before + 1);
      is(await keep(sale, body({ entries_seen: before })), 409, 'PAYMENTS_CHANGED');
      assert.deepEqual(await written(sale), [0, 0]);
      // Looked at again, it is decided on what now stands.
      assert.equal(is(await keep(sale, body()), 201).forfeitures[0].terms, 'REFUNDABLE');
    });

    // ARCH-POS-14: a void or a confirmation adds no record, but it changes the money the decision was made on.
    it('refuses a decision to keep money that was made before a payment was voided elsewhere', async () => {
      const sale = await partPaid(null, '40.00', '30.00');
      const before = (await read(sale)).entry_count; // the first tab, showing 70.00 held
      const second = (await read(sale)).payments[1];
      is(await owner('POST', `/api/payments/${second.id}/void`, { reason: 'Synthetic: entered twice', evidence: 'Synthetic: the statement shows one transfer', confirm_no_money_moved: true }), 200);
      assert.equal((await read(sale)).entry_count, before + 1);
      is(await keep(sale, body({ entries_seen: before })), 409, 'PAYMENTS_CHANGED');
      assert.deepEqual(await written(sale), [0, 0]);
      is(await keep(sale, body()), 201);
    });

    // D-1: a refund recorded or a payment confirmed elsewhere changes the money the customer's agreement was about.
    it('refuses a decision made before a refund or a payment confirmation was recorded elsewhere', async () => {
      const refunded = await partPaid(null, '40.00', '30.00');
      let before = (await read(refunded)).entry_count;
      is(await refundOf((await read(refunded)).payments[1], '30.00'), 201);
      is(await keep(refunded, body({ entries_seen: before })), 409, 'PAYMENTS_CHANGED');
      const unconfirmed = await partPaid(null, '40.00');
      const made = is(await payOf(unconfirmed, { method: 'ZELLE', amount: '10.00', reference: `Z-${requestId()}` }), 201);
      before = (await read(unconfirmed)).entry_count;
      is(await keep(unconfirmed, body()), 409, 'UNVERIFIED_PAYMENT');
      is(await api('POST', `/api/payments/${made.payments.at(-1).id}/verify`, {}, ownerToken), 200);
      is(await keep(unconfirmed, body({ entries_seen: before })), 409, 'PAYMENTS_CHANGED');
      assert.deepEqual([await written(refunded), await written(unconfirmed)], [[0, 0], [0, 0]]);
    });

    it('keeps it once when asked many times at once, and asks for the agreement again after a reversal', async () => {
      const sale = await partPaid(null);
      const sent = body();
      const same = await Promise.all([keep(sale, sent), keep(sale, sent), keep(sale, sent)]);
      assert.deepEqual(same.map((r) => r.status).sort(), [200, 200, 201]);
      assert.deepEqual(await written(sale), [1, 1]);
      const other = await partPaid(null);
      const tries = await Promise.all([keep(other, body()), keep(other, body()), keep(other, body({ customer_agreement: undefined })), keep(other, body(), staffToken)]);
      assert.equal(tries.filter((r) => r.status === 201).length, 1);
      assert.deepEqual(await written(other), [1, 1]);
      const id = (await read(other)).forfeitures[0].id;
      is(await owner('POST', `/api/forfeitures/${id}/reverse`, { client_request_id: requestId(), entries_seen: (await read(other)).entry_count, reason: 'Synthetic: kept by mistake', evidence: 'Synthetic: the customer is going ahead', confirm: true }), 201);
      is(await keep(other, body({ customer_agreement: undefined })), 409, 'CUSTOMER_AGREEMENT_REQUIRED');
      is(await keep(other, body()), 201);
    });
  });

  it('only the owner returns goods, refunds, keeps a deposit, corrects a receipt or reads the refund report; nobody is let in without signing in', async () => {
    const { sale, payment } = await pieceSale();
    const owned = [
      ['POST', `/api/sales/${sale.id}/returns`, returnBody([{ line_id: lineOf(sale).id, quantity: 1 }])],
      ['POST', `/api/sales/${sale.id}/returns/preview`, { items: [{ line_id: lineOf(sale).id, quantity: 1 }] }],
      ['GET', `/api/sales/${sale.id}/returns/outcome?client_request_id=abcdefgh`],
      ['POST', `/api/sales/${sale.id}/forfeit`, { client_request_id: requestId(), amount: '1.00', reason: 'Synthetic reason', confirm: true }],
      ['POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'REFUNDABLE', note: 'Synthetic' }],
      ['POST', `/api/payments/${payment.id}/refund`, refundBody('1.00')],
      ['POST', `/api/payments/${payment.id}/refund-receipt`, {}],
      ['POST', '/api/admin/forfeitures/1/tax-review', { note: 'Synthetic note' }],
      ['POST', '/api/receipts/1/correct', { reason: 'Synthetic', wording: [], confirmed: true }],
      ['GET', `/api/admin/refunds/report?from=${today}&to=${today}`],
      ['GET', '/api/admin/returns/pieces'],
    ];
    for (const [method, url, body] of owned) {
      assert.equal((await api(method, url, body, staffToken)).status, 403, `${method} ${url} (staff)`);
      assert.equal((await api(method, url, body, null)).status, 401, `${method} ${url} (nobody)`);
    }
    assert.equal(await count('sale_returns', 'sale_id = $1', [sale.id]), 0);
    // Staff can still see the sale, with its returns, and can sell.
    assert.equal(is(await api('GET', `/api/sales/${sale.id}`, undefined, staffToken), 200).returns.length, 0);
  });

  it('the database refuses what the application would never do: refunds without returns, more than was sold, unchecked totals, edits to returns', async () => {
    const { sale, payment } = await pieceSale();
    const line = lineOf(sale).id;
    const insertRefund = (amount, tax, forReturn) => q(
      `INSERT INTO payments (sale_id, kind, method, amount, status, client_request_id, received_at, verified_by, verified_at, refunds_payment_id, refund_tax_amount, refund_reason, for_return, created_by)
       VALUES ($1, 'REFUND', 'CASH', $2, 'VERIFIED', $3, now(), 'owner', now(), $4, $5, 'synthetic', $6, 'owner')`, [sale.id, amount, requestId(), payment.id, tax, forReturn]);
    await assert.rejects(insertRefund('10.00', '0.00', true), /more than the returns/, 'no return recorded');
    await assert.rejects(insertRefund('10.00', '0.00', false), /recorded against its returns/, 'a refund of a completed sale is for its returns');
    await assert.rejects(q("INSERT INTO sale_returns (sale_id, client_request_id, request_hash, kind, returned_on, reason, goods_amount, tax_amount, refund_due, created_by) VALUES ($1, $2, 'h', 'RETURN', current_date, 'r', 100, 7, 107, 'x')", [sale.id, requestId()]), /does not match its lines/);
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      const head = (await c.query("INSERT INTO sale_returns (sale_id, client_request_id, request_hash, kind, returned_on, reason, goods_amount, tax_amount, refund_due, created_by) VALUES ($1, $2, 'h', 'RETURN', current_date, 'r', 100, 7, 107, 'x') RETURNING id", [sale.id, requestId()])).rows[0].id;
      await assert.rejects(c.query('INSERT INTO sale_return_lines (return_id, sale_line_id, quantity, goods_amount, tax_amount) VALUES ($1, $2, 1, 100.01, 7)', [head, line]), /more than was sold/);
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      const head2 = (await c.query("INSERT INTO sale_returns (sale_id, client_request_id, request_hash, kind, returned_on, reason, goods_amount, tax_amount, refund_due, created_by) VALUES ($1, $2, 'h', 'RETURN', current_date, 'r', 99, 7, 106, 'x') RETURNING id", [sale.id, requestId()])).rows[0].id;
      await assert.rejects(c.query('INSERT INTO sale_return_lines (return_id, sale_line_id, quantity, goods_amount, tax_amount) VALUES ($1, $2, 1, 99, 7)', [head2, line]), /last piece returns the rest/);
      await c.query('ROLLBACK');
    } finally { c.release(); }
    await assert.rejects(q("UPDATE sale_lines SET active = false, returned_at = now(), return_reason = 'x' WHERE id = $1", [line]), /every piece of it has been returned/);
    is(await giveBack(sale, [{ line_id: line, quantity: 1 }]), 201);
    await assert.rejects(q("UPDATE sale_returns SET reason = 'changed'"), /permanent records/);
    await assert.rejects(q('DELETE FROM sale_return_lines'), /permanent records/);
    await assert.rejects(q('TRUNCATE sale_returns CASCADE'), /permanent records/);
    await assert.rejects(insertRefund('107.01', '0.00', true), /more than the returns|exceed the money received/);
    await assert.rejects(insertRefund('10.00', '7.01', true), /exceed the tax/);
    await assert.rejects(q("INSERT INTO receipts (sale_id, receipt_number, kind, snapshot, created_by) VALUES ($1, 'SCV-9999-00002', 'REFUND', '{}', 'x')", [sale.id]), /ck_receipts_payment/);
    await assert.rejects(q("INSERT INTO payments (sale_id, kind, method, amount, status, client_request_id, received_at, verified_by, verified_at, refunds_payment_id, refund_tax_amount, for_return, created_by) VALUES ($1, 'REFUND', 'CASH', 1, 'VERIFIED', $2, now(), 'o', now(), $3, 0, true, 'o')", [sale.id, requestId(), payment.id]), /ck_payments_refund_reason/);
    // A forfeiture needs an open sale and money that was seen.
    await assert.rejects(q("INSERT INTO deposit_forfeitures (sale_id, client_request_id, request_hash, amount, forfeited_on, reason, approved_by) VALUES ($1, $2, 'h', 1, current_date, 'r', 'o')", [sale.id, requestId()]), /held sale/);
  });

  it('the money columns agree: what is owed back, kept and refunded is never counted twice, and every figure survives a reload', async () => {
    const { sale, payment } = await completed([custom('33.33', { quantity: 3 })]);
    const line = lineOf(sale).id;
    is(await giveBack(sale, [{ line_id: line, quantity: 2 }]), 201);
    const mid = is(await refundOf(payment, '40.00'), 201);
    const reread = await read(sale);
    assert.deepEqual(mid.money, reread.money);
    assert.deepEqual([reread.payment_state, reread.money.verified, reread.money.refund_due, reread.money.refunded_for_returns, reread.money.owed_back], ['PAID', '106.99', '71.33', '40.00', '31.33']);
    const owing = is(await api('GET', '/api/sales/unfinished'), 200).sales.find((s) => s.id === sale.id);
    assert.deepEqual([owing.next_step, owing.money.owed_back], ['RETURN_MONEY', '31.33']);
    is(await refundOf(payment, '31.33'), 201);
    const settled = (await q('SELECT s.id FROM sales s WHERE s.id = $1', [sale.id])).length;
    assert.equal(settled, 1);
    assert.equal(is(await api('GET', '/api/sales/unfinished'), 200).sales.find((s) => s.id === sale.id), undefined, 'nothing is owed back any more');
    assert.equal((await read(sale)).status, 'COMPLETED', 'one piece is still with the customer');
  });
});
