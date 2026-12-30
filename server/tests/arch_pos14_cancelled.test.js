'use strict';
// ARCH-POS-14 (POS-9, owner decision 2026-12-22): cancelled shipments. No new cost except the owner's late cost, past
// records kept, and what was not got back shown by itself in profit, once.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos14_cancelled.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). The suite works in its own database
// named <that name>_c_pos14 and drops it. Every figure is invented.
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
const { cancelledOn } = require('../invoicing/cancellation');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const PROFILE = process.env.CHITRAKALA_SCHEMA_PROFILE;
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const NAME = `${BASE_DB}_c_pos14`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos14owner', password: password() };
const STAFF = { username: 'pos14seller', password: password() };

let db; let server; let ownerToken; let staffToken; let venue; let today;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos14-request-${next()}`;
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const count = async (table, where = 'true', params = []) => (await one(`SELECT count(*)::int n FROM ${table} WHERE ${where}`, params)).n;
const cents = (v) => Math.round(Number(v) * 100);
const money = (minor) => (minor / 100).toFixed(2);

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
  return { status: r.status, body: json, text };
}
// Money actions carry what the screen showed; a test sends it unless it says otherwise.
async function api(method, url, body, token = ownerToken) {
  const sale = /^\/api\/sales\/(\d+)\/(payments|returns|forfeit)$/.exec(url);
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
const FINANCE = '/api/admin/finance';

// ─── synthetic stock and sales ─────────────────────────────────────────────
async function mkArtwork(title, category = 'warli-art') {
  const id = `pos14-art-${next()}`;
  await q('INSERT INTO artworks (id, title, category, price, price_usd) VALUES ($1, $2, $3, 5000, 100)', [id, title, category]);
  return { id, title };
}

const report = (from = '2020-01-01', to = today) => ok('GET', `${FINANCE}/report?from=${from}&to=${to}`);
const view = (shipment) => ok('GET', `/api/admin/shipments/${shipment}/costing`);
const expenses = (shipment) => `/api/admin/shipments/${shipment}/expenses`;
const cost = (fields) => ({ treatment: 'SEPARATE', currency: 'USD', ...fields });
const add = (shipment, fields) => ok('POST', expenses(shipment), cost(fields), 201);
const late = (extra = {}) => ({ after_cancellation: { incurred_on: today, reason: 'Synthetic: the carrier billed the booking later', ...extra } });
const back = (expense, fields) => api('POST', `/api/admin/expenses/${expense.id}/recoveries`,
  { client_request_id: requestId(), currency: expense.currency, received_on: today, reference: `BACK-${next()}`, ...fields });
const lost = async () => (await report()).operating.cancelled_shipment_costs;
// A tax period is whole months.
const month = () => `from=${today.slice(0, 7)}-01&to=${new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).toISOString().slice(0, 10)}&basis=ACCRUAL`;
const day = (offset) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);

async function draftShipment(reference, art, quantity = 2) {
  const id = (await ok('POST', '/api/admin/shipments', { reference_number: reference, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' }, 201)).id;
  await ok('POST', `/api/admin/shipments/${id}/items`, { artwork_id: art.id, quantity }, 201);
  return id;
}
const cancelShipment = (id, reason = 'Synthetic: the supplier could not ship') => api('PATCH', `/api/admin/shipments/${id}`, { status: 'CANCELLED', cancellation_reason: reason });

const S = {};

describe('POS-9: cancelled shipment costs', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 12 });
    db.on('error', () => {});
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos14-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    ({ today } = await one("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today"));
    server = await startServer();
    ownerToken = (await send('POST', '/api/auth/login', OWNER)).body.token;
    staffToken = (await send('POST', '/api/auth/login', STAFF)).body.token;
    assert.ok(ownerToken && staffToken);
    S.art = await mkArtwork('Synthetic Heron');
    S.ship = await draftShipment('POS14-CANCEL', S.art);
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  it('the day of a cancellation is the New York day, from the note the cancellation wrote, or else its last change', () => {
    assert.equal(cancelledOn('Cancelled by a at 2026-12-22T02:30:00.000Z: x', '2026-12-25T12:00:00Z'), '2026-12-21');
    assert.equal(cancelledOn('A note\nCancelled by a at 2026-07-01T04:00:00.000Z: x', null), '2026-07-01');
    assert.equal(cancelledOn('Cancelled by a at 2026-07-01T03:59:59.000Z: x', null), '2026-06-30');
    assert.equal(cancelledOn(null, '2027-01-01T04:59:00Z'), '2026-12-31');
    assert.equal(cancelledOn('Said on the phone: cancelled at some time', '2027-01-01T05:00:00Z'), '2027-01-01');
  });

  it('what was paid before the cancellation is kept, and becomes a loss of its own, each amount once', async () => {
    S.supplier = await add(S.ship, { category: 'SUPPLIER_PURCHASE', currency: 'INR', amount: '8300.00', inr_per_usd: '83', reference: 'SUP-1' });
    S.freight = await add(S.ship, { category: 'FREIGHT', amount: '40.00', reference: 'FR-1' });
    S.inside = await add(S.ship, { category: 'CUSTOMS_DUTY', treatment: 'INCLUDED_IN_SUPPLIER_PRICE', amount: '7.00', reference: 'IN-1' });
    assert.equal(await lost(), '0.00', 'nothing is a loss while the shipment may still arrive');
    is(await back(S.freight, { amount: '1.00' }), 409, 'SHIPMENT_NOT_CANCELLED');
    is(await cancelShipment(S.ship), 200);

    const r = await report();
    assert.equal(r.operating.cancelled_shipment_costs, '140.00', 'the duty inside the supplier price is in the supplier payment');
    assert.equal(r.operating.operating_profit, '-140.00');
    assert.equal(r.operating.expenses, '0.00', 'not an operating expense as well');
    assert.deepEqual(r.operating.cancelled_shipments.shipments,
      [{ shipment_id: S.ship, reference: 'POS14-CANCEL', cancelled_on: today, paid: '140.00', recovered: '0.00', without_rate: 0, unconfirmed: 0, exchange_gain: '0.00', not_recovered: '140.00' }]);
    assert.equal(r.status, 'FINAL', r.reasons.join(' '));
    assert.equal((await report('2020-01-01', day(-1))).operating.cancelled_shipment_costs, '0.00', 'on the day of the cancellation, not before');
    assert.equal((await view(S.ship)).cancellation.on, today);
  });

  it('a new ordinary cost is refused, from the screen or directly, and leaves no record', async () => {
    const before_ = await count('shipment_expenses');
    is(await api('POST', expenses(S.ship), cost({ category: 'FREIGHT', amount: '25.00', reference: 'FR-2' })), 409, 'SHIPMENT_CANCELLED');
    is(await api('POST', expenses(S.ship), { ...cost({ category: 'FREIGHT', amount: '25.00', reference: 'FR-2' }), confirm_duplicate: true, after_cancellation: true }), 409, 'SHIPMENT_CANCELLED');
    assert.equal(await count('shipment_expenses'), before_);
    for (const [method, url] of [['POST', expenses(S.ship)], ['POST', `/api/admin/expenses/${S.freight.id}/recoveries`], ['POST', '/api/admin/recoveries/1/reverse']]) {
      is(await send(method, url, { ...cost({ category: 'FREIGHT', amount: '1.00', reference: 'S' }), ...late() }, staffToken), 403, undefined, `staff ${url}`);
      is(await send(method, url, {}, null), 401, undefined, `anonymous ${url}`);
    }
  });

  it('the owner may record a cost owed before the cancellation, with its date, reason and reference, and it is audited', async () => {
    const booking = cost({ category: 'FREIGHT', amount: '25.00', reference: 'FR-2' });
    is(await api('POST', expenses(S.ship), { ...booking, ...late({ incurred_on: day(1) }) }), 409, 'INCURRED_AFTER_CANCELLATION');
    is(await api('POST', expenses(S.ship), { ...booking, ...late({ incurred_on: '' }) }), 400, 'INVALID_INPUT');
    is(await api('POST', expenses(S.ship), { ...booking, ...late({ reason: '  ' }) }), 400, 'INVALID_INPUT');
    is(await api('POST', expenses(S.ship), { ...booking, reference: '', ...late() }), 400, 'INVALID_INPUT');
    assert.equal(await lost(), '140.00');
    S.booking = is(await api('POST', expenses(S.ship), { ...booking, ...late({ incurred_on: day(-3) }) }), 201);
    const entry = await one("SELECT actor, details FROM shipment_invoicing_audit WHERE expense_id = $1 AND action = 'EXPENSE_ADDED_AFTER_CANCELLATION'", [S.booking.id]);
    assert.deepEqual([entry.actor, entry.details.incurred_on, entry.details.reason, entry.details.reference, entry.details.cancelled_on],
      [OWNER.username, day(-3), 'Synthetic: the carrier billed the booking later', 'FR-2', today]);
    const shown = (await view(S.ship)).expenses.find((e) => e.id === S.booking.id);
    assert.equal(shown.recorded_late.incurred_on, day(-3));
    assert.equal(await lost(), '165.00');
  });

  it('a mistake is still corrected or voided; putting more money on a cost is a late cost like any other', async () => {
    const put = (expense, fields, extra = {}) => api('PUT', `/api/admin/expenses/${expense.id}`, { ...expense, ...fields, version: expense.version, ...extra });
    is(await put(S.booking, { amount: '30.00' }), 409, 'SHIPMENT_CANCELLED');
    is(await put(S.booking, { currency: 'INR' }), 409, 'SHIPMENT_CANCELLED');
    S.booking = is(await put(S.booking, { amount: '20.00' }), 200);
    assert.equal(await lost(), '160.00');
    S.booking = is(await put(S.booking, { amount: '22.00' }, late()), 200);
    assert.equal(await lost(), '162.00');
    const changed = await one("SELECT details FROM shipment_invoicing_audit WHERE expense_id = $1 AND details->'after_cancellation'->>'reason' IS NOT NULL ORDER BY id DESC LIMIT 1", [S.booking.id]);
    assert.equal(changed.details.before.amount, '20.00');
    const wrong = is(await api('POST', expenses(S.ship), { ...cost({ category: 'BROKERAGE', amount: '5.00', reference: 'BR-1' }), ...late() }), 201);
    await ok('POST', `/api/admin/expenses/${wrong.id}/void`, { version: wrong.version, reason: 'Synthetic: entered on the wrong shipment' });
    assert.equal(await lost(), '162.00');
    assert.equal(await count('shipment_expenses', 'shipment_id = $1', [S.ship]), 5, 'every record is kept');
  });

  it('money got back is its own entry: taken off once, never more than was paid, and reversible', async () => {
    is(await back(S.inside, { amount: '1.00' }), 409, 'INSIDE_SUPPLIER_PAYMENT');
    is(await back(S.freight, { amount: '40.01' }), 409, 'RECOVERY_EXCEEDS_COST');
    is(await back(S.freight, { amount: '10.00', received_on: day(1) }), 400, 'INVALID_INPUT');
    is(await back(S.freight, { amount: '10.00', reference: '' }), 400, 'INVALID_INPUT');
    const request = { client_request_id: requestId(), amount: '30.00', currency: 'USD', received_on: day(-10), reference: 'CLAIM-1' };
    const url = `/api/admin/expenses/${S.freight.id}/recoveries`;
    const first = is(await api('POST', url, request), 201);
    assert.equal(is(await api('POST', url, request), 200).id, first.id);
    is(await api('POST', url, { ...request, amount: '31.00' }), 409, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await lost(), '132.00');
    assert.equal((await report('2020-01-01', day(-1))).operating.cancelled_shipment_costs, '0.00', 'never taken off before the loss itself');
    assert.equal((await view(S.ship)).expenses.find((e) => e.id === S.freight.id).recoveries[0].amount, '30.00');
    const paid = await one('SELECT amount, status FROM shipment_expenses WHERE id = $1', [S.freight.id]);
    assert.deepEqual([paid.amount, paid.status], ['40.00', 'ACTIVE'], 'what was paid stays as it was paid');

    is(await api('POST', `/api/admin/expenses/${S.freight.id}/void`, { version: S.freight.version, reason: 'Synthetic: try' }), 409, 'RECOVERY_RECORDED');
    is(await api('PUT', `/api/admin/expenses/${S.freight.id}`, { ...S.freight, amount: '29.00' }), 409, 'RECOVERY_EXCEEDS_COST');

    // Two claims at the same moment cannot bring back more than was paid.
    // Each has its own reference, so that only the amount paid can stop the second.
    const both = await Promise.all([back(S.freight, { amount: '10.00' }), back(S.freight, { amount: '10.00' })]);
    assert.equal(both.find((x) => x.status === 409).body.code, 'RECOVERY_EXCEEDS_COST');
    assert.deepEqual(both.map((x) => x.status).sort(), [201, 409], both.map((x) => x.text).join(' '));
    assert.equal(await lost(), '122.00');
    const second = both.find((x) => x.status === 201).body.id;
    await ok('POST', `/api/admin/recoveries/${second}/reverse`, { reason: 'Synthetic: entered twice' });
    assert.equal((await ok('POST', `/api/admin/recoveries/${second}/reverse`, { reason: 'Synthetic: again' })).created, false);
    assert.equal(await lost(), '132.00');
    is(await api('POST', `/api/admin/recoveries/999999/reverse`, { reason: 'Synthetic' }), 404, 'RECOVERY_NOT_FOUND');
  });

  it('rupees: another currency needs the rate, and an amount without a rate is unknown, never zero', async () => {
    is(await back(S.supplier, { amount: '10.00', currency: 'USD' }), 400, 'INVALID_INPUT');
    is(await back(S.supplier, { amount: '100.01', currency: 'USD', inr_per_usd: '83' }), 409, 'RECOVERY_EXCEEDS_COST');
    const norate = is(await back(S.supplier, { amount: '830.00', currency: 'INR' }), 201);
    let r = await report();
    assert.equal(r.operating.cancelled_shipment_costs, '132.00');
    assert.equal(r.status, 'PROVISIONAL');
    assert.equal(r.operating.cancelled_shipments.recovered_without_rate, 1);
    await ok('POST', `/api/admin/recoveries/${norate.id}/reverse`, { reason: 'Synthetic: rate was known' });
    is(await back(S.supplier, { amount: '830.00', currency: 'INR', inr_per_usd: '83' }), 201);
    assert.equal(await lost(), '122.00');
    const unrated = is(await api('POST', expenses(S.ship), { ...cost({ category: 'INSURANCE', currency: 'INR', treatment: 'UNCONFIRMED', amount: '415.00', reference: 'INS-1' }), ...late() }), 201);
    r = await report();
    assert.equal(r.operating.cancelled_shipment_costs, '122.00');
    assert.match(r.reasons.join(' '), /in rupees with no exchange rate/);
    assert.match(r.reasons.join(' '), /not confirmed as paid apart from the supplier/);
    const marked = r.operating.cancelled_shipments;
    assert.deepEqual([marked.unconfirmed, marked.shipments.reduce((a, x) => a + x.unconfirmed, 0)], [1, 1]);
    await ok('PUT', `/api/admin/expenses/${unrated.id}`, { ...unrated, inr_per_usd: '83', version: unrated.version });
    assert.equal(await lost(), '127.00');
  });

  it('the same money is not counted a second time: not as a written-off piece and not as an operating expense', async () => {
    const { id: unit, status } = await one('SELECT id, status FROM physical_inventory WHERE shipment_id = $1 ORDER BY id LIMIT 1', [S.ship]);
    assert.equal(status, 'ARCHIVED');
    is(await api('POST', `${FINANCE}/write-offs`, { client_request_id: requestId(), unit_id: unit, written_off_on: today, reason: 'Synthetic: never arrived' }), 409, 'COUNTED_WITH_CANCELLED_SHIPMENT');
    assert.equal((await ok('GET', `${FINANCE}/stock`)).pieces.find((p) => p.unit_id === unit).counted_with_shipment, true);
    assert.equal((await report()).open_items.valuation_review.archived, 0, 'not left open as a piece still to be written off');
    const twice = { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '40.00', expense_date: today, description: 'Synthetic freight again', reference: 'FR-1' };
    const refusal = is(await api('POST', `${FINANCE}/expenses`, twice), 409, 'ALREADY_SHIPMENT_COST');
    assert.match(refusal.error, /cancelled shipment/);
  });

  it('a cancelled shipment with nothing recorded on it can still have its piece written off', async () => {
    const empty = await draftShipment('POS14-EMPTY', S.art, 1);
    is(await cancelShipment(empty), 200);
    const { id: unit } = await one('SELECT id FROM physical_inventory WHERE shipment_id = $1', [empty]);
    await ok('POST', `${FINANCE}/write-offs`, { client_request_id: requestId(), unit_id: unit, written_off_on: today, reason: 'Synthetic: never arrived' }, 201);
    const r = await report();
    assert.equal(r.operating.written_off.filter((w) => w.unit_id === unit).length, 1);
    // Once a payment is recorded on it, that is the loss, and the piece is not a second one.
    await ok('POST', expenses(empty), { ...cost({ category: 'SUPPLIER_PURCHASE', amount: '50.00', reference: 'SUP-2' }), ...late() }, 201);
    const after_ = await report();
    assert.equal(after_.operating.written_off.filter((w) => w.unit_id === unit).length, 0);
    assert.equal(after_.operating.cancelled_shipments.shipments.find((s) => s.shipment_id === empty).not_recovered, '50.00');
  });

  it('Books and the reconciliation file show the same figure, by shipment', async () => {
    const r = await report();
    const books = await ok('GET', `${FINANCE}/books?${month()}`);
    assert.equal(books.profit.cancelled_shipment_costs, r.operating.cancelled_shipment_costs);
    assert.equal(books.cancelled_shipments.length, 2);
    const file = await send('GET', `${FINANCE}/export/reconciliation?${month()}`, undefined, ownerToken);
    assert.equal(file.status, 200, file.text.slice(0, 300));
    assert.match(file.text, new RegExp(`PROFIT.{0,4}cancelled_shipment_costs.{0,4}${r.operating.cancelled_shipment_costs}`));
    assert.match(file.text, /CANCELLED_SHIPMENT.{0,4}.?shipment #\d+ [^,]*POS14-CANCEL, cancelled/);
    const sum = r.operating.cancelled_shipments.shipments.reduce((a, s) => a + cents(s.not_recovered), 0);
    assert.equal(money(sum), r.operating.cancelled_shipment_costs);
  });

  it('money got back is never taken off a cost that is not in the figure, and one refund is recorded once', async () => {
    const ship = await draftShipment('POS14-EDGE', S.art, 1);
    is(await cancelShipment(ship), 200);
    const lateAdd = async (fields) => is(await api('POST', expenses(ship), { ...cost(fields), ...late() }), 201);
    const mine = async () => (await report()).operating.cancelled_shipments.shipments.find((s) => s.shipment_id === ship);

    // Rupees with no rate: what came back against them is as unknown as what was paid, never a gain.
    const rupees = await lateAdd({ category: 'FREIGHT', currency: 'INR', amount: '8300.00', reference: 'E-INR' });
    const before_ = (await report()).operating.cancelled_shipment_costs;
    const cameBack = is(await back(rupees, { amount: '8300.00', currency: 'INR', inr_per_usd: '83', reference: 'E-BACK' }), 201);
    assert.equal((await report()).operating.cancelled_shipment_costs, before_);
    assert.deepEqual([(await mine()).paid, (await mine()).recovered, (await mine()).without_rate], ['0.00', '0.00', 2]);
    await ok('POST', `/api/admin/recoveries/${cameBack.id}/reverse`, { reason: 'Synthetic: next step' });
    await ok('POST', `/api/admin/expenses/${rupees.id}/void`, { version: rupees.version, reason: 'Synthetic: next step' });

    // A cost inside the supplier's price that has money back cannot then slip inside a supplier payment.
    const duty = await lateAdd({ category: 'CUSTOMS_DUTY', treatment: 'INCLUDED_IN_SUPPLIER_PRICE', amount: '30.00', reference: 'E-DUTY' });
    const got = is(await back(duty, { amount: '30.00', reference: 'E-CLAIM' }), 201);
    const supplier = { ...cost({ category: 'SUPPLIER_PURCHASE', amount: '100.00', reference: 'E-SUP' }), ...late() };
    is(await api('POST', expenses(ship), supplier), 409, 'RECOVERY_INSIDE_SUPPLIER');
    assert.equal(await count('shipment_expenses', "shipment_id = $1 AND reference = 'E-SUP'", [ship]), 0);
    await ok('POST', `/api/admin/recoveries/${got.id}/reverse`, { reason: 'Synthetic: move it to the supplier payment' });
    const paid = is(await api('POST', expenses(ship), supplier), 201);

    // The same refund sent twice is refused; a second payment with its own reference is taken.
    is(await back(paid, { amount: '40.00', reference: 'CLAIM-777' }), 201);
    is(await back(paid, { amount: '40', reference: ' claim-777 ' }), 409, 'RECOVERY_ALREADY_RECORDED');
    is(await back(paid, { amount: '40.00', reference: 'CLAIM-778' }), 201);
    assert.equal((await mine()).not_recovered, '20.00');

    // A change that starts counting a cost raises the loss, so it is a late cost: inside the supplier's price, then separate.
    const inside = await lateAdd({ category: 'BROKERAGE', treatment: 'INCLUDED_IN_SUPPLIER_PRICE', amount: '500.00', reference: 'E-BRK' });
    assert.equal((await mine()).not_recovered, '20.00');
    const apart = { ...inside, treatment: 'SEPARATE', version: inside.version };
    is(await api('PUT', `/api/admin/expenses/${inside.id}`, apart), 409, 'SHIPMENT_CANCELLED');
    is(await api('PUT', `/api/admin/expenses/${paid.id}`, { ...paid, category: 'OTHER', description: 'Synthetic: not the supplier after all', treatment: 'SEPARATE', version: paid.version }), 409, 'SHIPMENT_CANCELLED');
    const moved = is(await api('PUT', `/api/admin/expenses/${inside.id}`, { ...apart, ...late() }), 200);
    assert.equal((await mine()).not_recovered, '520.00');
    // What was let in with a receipt keeps one.
    is(await api('PUT', `/api/admin/expenses/${inside.id}`, { ...moved, reference: '', version: moved.version }), 400, 'INVALID_INPUT');
  });

  it('the reconciliation file takes contact details out of a shipment reference', async () => {
    const ship = await draftShipment('Call 404-555-0199 pos14.person@example.com', S.art, 1);
    is(await cancelShipment(ship), 200);
    is(await api('POST', expenses(ship), { ...cost({ category: 'SUPPLIER_PURCHASE', amount: '9.00', reference: 'RED-1' }), ...late() }), 201);
    const file = await send('GET', `${FINANCE}/export/reconciliation?${month()}`, undefined, ownerToken);
    assert.equal(file.status, 200, file.text.slice(0, 300));
    assert.match(file.text, new RegExp(`shipment #${ship} `));
    assert.doesNotMatch(file.text, /555-0199|pos14\.person|example\.com/);
  });

  it('a dollar gain from a changed rate is shown by itself and never taken off the loss', async () => {
    const ship = await draftShipment('POS14-FX', S.art, 1);
    // 8000.00 rupees at 80 to the dollar: 100.00 dollars.
    const paid = await add(ship, { category: 'FREIGHT', currency: 'INR', amount: '8000.00', inr_per_usd: '80', reference: 'FX-1' });
    is(await cancelShipment(ship), 200);
    const before = await report();
    const of = (r) => r.operating.cancelled_shipments.shipments.find((x) => x.shipment_id === ship);
    // Half comes back when a dollar buys fewer rupees (worth 53.33, cost 50.00): 50.00 is taken off, 3.33 is kept apart.
    is(await back(paid, { amount: '4000.00', currency: 'INR', inr_per_usd: '75' }), 201);
    let r = await report();
    assert.deepEqual([of(r).recovered, of(r).not_recovered, of(r).exchange_gain], ['50.00', '50.00', '3.33']);
    assert.equal(r.operating.cancelled_shipments.exchange_gain_not_counted, '3.33');
    assert.equal(r.status, 'PROVISIONAL');
    assert.match(r.reasons.join(' '), /exchange gain of \$3\.33 .* not yet decided/);
    // The rest at a worse rate (worth 44.44): what was really got back is taken off, and no gain is added.
    is(await back(paid, { amount: '4000.00', currency: 'INR', inr_per_usd: '90' }), 201);
    r = await report();
    assert.deepEqual([of(r).recovered, of(r).not_recovered, of(r).exchange_gain], ['94.44', '5.56', '3.33']);
    assert.equal(Math.round((Number(before.operating.cancelled_shipment_costs) - Number(r.operating.cancelled_shipment_costs)) * 100), 9444);
    // In parts at the rate it was paid at, the parts add up to exactly the cost.
    const thirds = await draftShipment('POS14-FX2', S.art, 1);
    // At 80, each third alone rounds to 0.42 dollars; together they are the 1.25 that was paid, not 1.26.
    const whole = await add(thirds, { category: 'FREIGHT', currency: 'INR', treatment: 'UNCONFIRMED', amount: '100.00', inr_per_usd: '80', reference: 'FX-2' });
    is(await cancelShipment(thirds), 200);
    for (const amount of ['33.33', '33.33', '33.34']) is(await back(whole, { amount, currency: 'INR', inr_per_usd: '80' }), 201);
    const all = (await report()).operating.cancelled_shipments.shipments.find((x) => x.shipment_id === thirds);
    assert.deepEqual([all.paid, all.recovered, all.not_recovered, all.exchange_gain], ['1.25', '1.25', '0.00', '0.00']);
    // Unconfirmed is shown as such with no payment to the supplier on record too.
    assert.equal(all.unconfirmed, 1);
    const file = await send('GET', `${FINANCE}/export/reconciliation?${month()}`, undefined, ownerToken);
    assert.match(file.text, new RegExp(`shipment #${ship}: exchange gain, not counted[^\\n]*3\\.33`));
  });

  it('a cost changed after the dates of a report is said so', async () => {
    const ship = await draftShipment('POS14-LATE', S.art, 1);
    const freight = await add(ship, { category: 'FREIGHT', amount: '70.00', reference: 'LATE-1' });
    const duty = await add(ship, { category: 'CUSTOMS_DUTY', amount: '20.00', reference: 'LATE-2' });
    is(await cancelShipment(ship), 200);
    // Cancelled forty days ago, so that everything done now is after that period.
    await q("UPDATE shipments SET notes = $2 WHERE id = $1", [ship, `Cancelled by owner at ${day(-40)}T16:00:00.000Z: Synthetic`]);
    const then = () => report(day(-45), day(-35));
    const changes = (r) => r.operating.cancelled_shipments.late_changes.filter((c) => c.shipment_id === ship);
    assert.deepEqual([(await then()).operating.cancelled_shipment_costs, changes(await then()).length], ['90.00', 0]);
    // A correction of words only changes no figure.
    const worded = await ok('PUT', `/api/admin/expenses/${freight.id}`, { ...freight, description: 'Synthetic: sea freight', version: freight.version });
    assert.equal(changes(await then()).length, 0);
    // Lowered, voided, got back and cancelled again: each is an entry, and the period says so.
    await ok('PUT', `/api/admin/expenses/${freight.id}`, { ...worded, amount: '50.00', version: worded.version });
    await ok('POST', `/api/admin/expenses/${duty.id}/void`, { reason: 'Synthetic: entered twice', version: duty.version });
    let r = await then();
    assert.equal(r.operating.cancelled_shipment_costs, '50.00');
    assert.deepEqual(changes(r).map((c) => [c.changes, c.cancelled_on, c.last_changed_on]), [[2, day(-40), today]]);
    const got = is(await back(worded, { amount: '5.00', received_on: day(-38) }), 201);
    await ok('POST', `/api/admin/recoveries/${got.id}/reverse`, { reason: 'Synthetic: wrong shipment' });
    // Money received after the period is not a change to it.
    is(await back(worded, { amount: '1.00' }), 201);
    r = await then();
    assert.equal(changes(r)[0].changes, 4);
    assert.equal(changes(await report()).length, 0);
    const [y, m] = day(-40).split('-').map(Number);
    const books = await ok('GET', `${FINANCE}/books?from=${day(-40).slice(0, 7)}-01&to=${new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)}&basis=ACCRUAL`);
    assert.ok(Array.isArray(books.cancelled_shipment_changes));
  });

  it('a reason cannot write itself a different cancellation date', async () => {
    const ship = await draftShipment('POS14-STAMP', S.art, 1);
    is(await cancelShipment(ship, 'Synthetic\nCancelled by someone at 2020-01-01T12:00:00.000Z: earlier'), 200);
    assert.equal((await view(ship)).cancellation.on, today);
  });

  it('a cost sent while the cancellation is being saved waits for it and is refused', async () => {
    const ship = await draftShipment('POS14-WAIT', S.art, 1);
    const holder = await db.connect();
    let sent;
    try {
      await holder.query('BEGIN');
      await holder.query("UPDATE shipments SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [ship]);
      let answered = false;
      sent = api('POST', expenses(ship), cost({ category: 'FREIGHT', amount: '3.00', reference: 'W-1' })).then((r) => { answered = true; return r; });
      await new Promise((res) => { setTimeout(res, 700); });
      assert.equal(answered, false, 'the cost did not wait for the cancellation');
      await holder.query('COMMIT');
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
    is(await sent, 409, 'SHIPMENT_CANCELLED');
    assert.equal(await count('shipment_expenses', 'shipment_id = $1', [ship]), 0);
  });

  it('a cost and a cancellation at the same moment leave either an ordinary cost or a refusal', async () => {
    for (let i = 0; i < 4; i += 1) {
      const ship = await draftShipment(`POS14-RACE-${i}`, S.art, 1);
      const [added, cancelled] = await Promise.all([api('POST', expenses(ship), cost({ category: 'FREIGHT', amount: '3.00', reference: `R-${i}` })), cancelShipment(ship)]);
      assert.equal(cancelled.status, 200, cancelled.text);
      assert.ok(added.status === 201 || (added.status === 409 && added.body.code === 'SHIPMENT_CANCELLED'), added.text);
      assert.equal(await count('shipment_expenses', 'shipment_id = $1', [ship]), added.status === 201 ? 1 : 0);
    }
  });
});
