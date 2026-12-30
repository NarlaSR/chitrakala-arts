'use strict';
// ARCH-POS-01 (POS-4): recording and verifying payments, on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos01_payments.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Payment records can never be
// deleted, so the suite works in its own database named <that name>_p_pos01 and drops it.
// Every rate, reference, fee and figure here is invented.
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
const NAME = `${BASE_DB}_p_pos01`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos4owner', password: password() };
const STAFF = { username: 'pos4seller', password: password() };

let db; let server; let ownerToken; let staffToken; let today; let yesterday; let venue;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos4-request-${next()}`;
const reference = () => `SYNREF${next()}`;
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
async function api(method, url, body, token = staffToken) {
  // POS-9: a refund states why and what the screen had seen; these older tests are about other things, so it is filled in here.
  const refunding = method === 'POST' && /^\/api\/payments\/(\d+)\/refund$/.exec(url);
  if (refunding && body) {
    const row = await one('SELECT sale_id FROM payments WHERE id = $1', [Number(refunding[1])]);
    const seen = row ? await api('GET', `/api/sales/${row.sale_id}`, undefined, ownerToken) : null;
    body = { reason: 'Synthetic: money returned', ...(seen && seen.body && !('entries_seen' in body) ? { entries_seen: seen.body.entry_count } : {}), ...body };
  }
  const paying = method === 'POST' && /^\/api\/sales\/(\d+)\/payments$/.exec(url);
  if (paying && body && !('entries_seen' in body)) {
    const seen = await api('GET', `/api/sales/${paying[1]}`, undefined, ownerToken);
    body = { ...body, entries_seen: seen.body?.entry_count ?? 0 };
  }
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(server.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text };
}
const owner = (method, url, body) => api(method, url, body, ownerToken);
const is = (response, status, code, what) => {
  assert.equal(response.status, status, `${what || ''} ${response.text}`);
  if (code) assert.equal(response.body.code, code, `${what || ''} ${response.text}`);
  return response.body;
};

// ─── synthetic sales and payments ──────────────────────────────────────────
const rateBody = (extra = {}) => ({ state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented for testing', ...extra });
async function mkVenue(rate = {}) {
  const place = is(await owner('POST', '/api/admin/tax/locations', { name: `Synthetic venue ${next()}`, kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests' }), 201);
  return is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, rateBody(rate)), 201);
}
const custom = (price) => ({ line_type: 'CUSTOM', title: 'Synthetic work', unit_price: price });
// Carts of typed custom items are the owner's to make; holding, paying and completing them is anyone's who sells.
const draft = async (lines, place = venue) => is(await owner('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: place.id, lines }), 201);
const held = async (lines = [custom('100.00')], place = venue) => is(await api('POST', `/api/sales/${(await draft(lines, place)).id}/hold`, {}), 200);
const read = async (sale, token = staffToken) => is(await api('GET', `/api/sales/${sale.id}`, undefined, token), 200);
async function mkUnit() {
  const id = `pos4-art-${next()}`;
  await q("INSERT INTO artworks (id, title, category, price, price_usd) VALUES ($1, $2, 'warli-art', 5000, 100)", [id, `POS4 ${id}`]);
  return (await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [id])).id;
}
const unitSale = async () => { const unit = await mkUnit(); return { unit, sale: await held([{ line_type: 'UNIT', physical_inventory_id: unit }]) }; };
const unitStatus = async (id) => (await one('SELECT status FROM physical_inventory WHERE id = $1', [id])).status;

const tapped = (extra) => (extra.method === 'CHASE' && !('chase_channel' in extra) ? { chase_channel: 'TAP_TO_PAY', ...extra } : extra);
const feeRate = (extra = {}) => tapped({ method: 'CHASE', percent: '2.9', fixed_amount: '0.30', effective_from: '2020-01-01', source_note: 'invented for testing', ...extra });
const body = (extra = {}) => tapped({ client_request_id: requestId(), method: 'CASH', amount: '107.00', ...extra });
const record = (sale, extra, token = staffToken) => api('POST', `/api/sales/${sale.id}/payments`, body(extra), token);
const recorded = async (sale, extra, token) => is(await record(sale, extra, token), 201);
const last = (sale) => sale.payments[sale.payments.length - 1];
const verify = (payment, extra = {}, token = staffToken) => api('POST', `/api/payments/${payment.id}/verify`, extra, token);
const voided = (payment, token = staffToken, reason = 'synthetic: not received') => api('POST', `/api/payments/${payment.id}/void`, { reason, evidence: 'synthetic: the statement shows nothing moved', confirm_no_money_moved: true }, token);
const refund = (payment, extra = {}, token = ownerToken) => api('POST', `/api/payments/${payment.id}/refund`, { client_request_id: requestId(), method: payment.method, amount: payment.amount, ...(payment.method !== 'CASH' ? { reference: `SYNRET-${requestId()}` } : {}), ...extra }, token);
const paid = async (sale, extra = {}) => {
  const after = await recorded(sale, extra);
  return is(await verify(last(after)), 200);
};
const complete = (sale, extra, token = staffToken) => api('POST', `/api/sales/${sale.id}/complete`, extra, token);
const money = (s) => [s.money.recorded, s.money.verified, s.money.to_collect, s.money.balance_due, s.money.owed_back];
const parts = (s) => s.payments.map((p) => [p.kind, p.method, p.amount, p.status]);

// A sale set aside yesterday. The server clock cannot be moved, so the held state is written as the sales code writes it.
async function heldYesterday(place) {
  const sale = await draft([custom('100.00')], place);
  await q(`UPDATE sales s SET status = 'OPEN', state_rate = r.state_rate, local_rate = r.local_rate, county_code = l.county_code,
                            tax_rate_id = r.id, tax_date = $3, version = s.version + 1
             FROM tax_rates r JOIN tax_locations l ON l.id = r.tax_location_id WHERE s.id = $1 AND r.id = $2`, [sale.id, place.rates[0].id, yesterday]);
  return read(sale);
}
const newRate = async (place, state, local) => is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, rateBody({ state_rate_percent: state, local_rate_percent: local, effective_from: today })), 201);

async function failing(table, condition, work) {
  await q(`CREATE FUNCTION pos4_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${condition} THEN RAISE EXCEPTION 'synthetic failure'; END IF; RETURN NEW; END $$`);
  await q(`CREATE TRIGGER pos4_boom BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION pos4_boom()`);
  try { return await work(); } finally {
    await q(`DROP TRIGGER pos4_boom ON ${table}`);
    await q('DROP FUNCTION pos4_boom()');
  }
}

describe('POS-4: payments', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 8 });
    await q("DELETE FROM pricing_settings WHERE key IN ('fx_rate', 'usd_multiplier')");
    await q("INSERT INTO pricing_settings (key, value) VALUES ('fx_rate', '1'), ('usd_multiplier', '1')");
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos4-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    ({ today, yesterday } = await one(`SELECT d::text AS today, (d - 1)::text AS yesterday FROM (SELECT (now() AT TIME ZONE 'America/New_York')::date AS d) x`));
    server = await startServer();
    ownerToken = (await api('POST', '/api/auth/login', OWNER, null)).body.token;
    staffToken = (await api('POST', '/api/auth/login', STAFF, null)).body.token;
    assert.ok(ownerToken && staffToken);
    venue = await mkVenue();
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  it('a deposit, a split and the rest add up to the cent; the sale completes only when all of it is verified', async () => {
    const cart = await draft([custom('100.00')]);
    is(await record(cart, { amount: '1.00' }), 409, 'NOT_OPEN');
    const sale = is(await api('POST', `/api/sales/${cart.id}/hold`, {}), 200);
    assert.deepEqual([sale.total, sale.payment_state, ...money(sale)], ['107.00', 'UNPAID', '0.00', '0.00', '107.00', '107.00', '0.00']);

    const deposit = await recorded(sale, { amount: '30.00' });
    assert.deepEqual([deposit.payment_state, deposit.money.unverified, ...money(deposit)], ['PARTIALLY_PAID', '30.00', '30.00', '0.00', '77.00', '107.00', '0.00']);
    await recorded(sale, { method: 'ZELLE', amount: '50.00' }); // the reference is not known yet
    const all = await recorded(sale, { method: 'CHASE', amount: '27.00', reference: reference() });
    assert.deepEqual([all.payment_state, ...money(all)], ['AWAITING_VERIFICATION', '107.00', '0.00', '0.00', '107.00', '0.00']);
    is(await complete(sale), 409, 'PAYMENT_INCOMPLETE');

    const [cash, zelle, chase] = all.payments;
    is(await verify(cash), 200);
    is(await verify(zelle), 400, 'REFERENCE_REQUIRED');
    const known = reference();
    is(await verify(zelle, { reference: known }), 200);
    is(await verify(zelle, { reference: `${known}X` }), 409, 'REFERENCE_MISMATCH');
    is(await verify(zelle, { reference: known.toLowerCase() }), 200, null, 'verifying twice changes nothing');
    is(await complete(sale), 409, 'PAYMENT_INCOMPLETE');
    const ready = is(await verify(chase), 200);
    assert.deepEqual([ready.payment_state, ...money(ready)], ['PAID', '107.00', '107.00', '0.00', '0.00', '0.00']);
    assert.deepEqual(ready.payments.map((p) => [p.status, p.verified_by, p.self_verified]), Array(3).fill(['VERIFIED', 'pos4seller', true]));
    assert.equal(is(await complete(sale), 200).status, 'COMPLETED');
    assert.equal(await count('sales_audit', "sale_id = $1 AND action = 'PAYMENT_VERIFIED'", [sale.id]), 3);
  });

  it('refuses payments that are not money, and stores nothing', async () => {
    const sale = await held();
    const bad = [{ method: 'CHECK' }, { method: undefined }, { amount: '0' }, { amount: '-5' }, { amount: '1.234' }, { amount: '1,000.00' },
      { client_request_id: 'short' }, { client_request_id: 'x'.repeat(57) }, { received_date: '2026-02-30' }];
    for (const extra of bad) is(await record(sale, extra), 400, 'INVALID_INPUT', JSON.stringify(extra));
    is(await record(sale, { received_date: '2999-01-01' }), 400, 'FUTURE_DATE');
    is(await record({ id: 999999 }), 404, 'SALE_NOT_FOUND');
    is(await record(sale, {}, null), 401);
    is(await verify({ id: 999999 }), 404, 'PAYMENT_NOT_FOUND');
    assert.equal(await count('payments', 'sale_id = $1', [sale.id]), 0);
  });

  it('one payment is recorded once: retries, double taps, repeated references and look-alikes', async () => {
    const sale = await held();
    const first = body({ amount: '10.00' });
    const send = () => api('POST', `/api/sales/${sale.id}/payments`, first);
    is(await send(), 201);
    is(await send(), 200);
    is(await api('POST', `/api/sales/${sale.id}/payments`, { ...first, amount: '11.00' }), 409, 'IDEMPOTENCY_CONFLICT');
    is(await api('POST', `/api/sales/${(await held()).id}/payments`, first), 409, 'IDEMPOTENCY_CONFLICT');
    const same = body({ amount: '20.00' });
    const burst = await Promise.all([1, 2, 3, 4].map(() => api('POST', `/api/sales/${sale.id}/payments`, same)));
    assert.deepEqual(burst.map((r) => r.status).sort(), [200, 200, 200, 201], burst.map((r) => r.text).join(' | '));
    assert.equal(await count('payments', 'sale_id = $1', [sale.id]), 2);

    // The same cash amount again, typed as a new payment, needs the owner: a tick from the seller is not enough.
    is(await record(sale, { amount: '10.00', confirm_duplicate: true }), 409, 'POSSIBLE_DUPLICATE');

    const used = 'Syn Ref 0001';
    await recorded(sale, { method: 'ZELLE', amount: '5.00', reference: used });
    is(await record(sale, { method: 'ZELLE', amount: '6.00', reference: 'synref0001' }), 409, 'REFERENCE_USED');
    is(await record(await held(), { method: 'ZELLE', amount: '6.00', reference: 'SYNREF 0001' }), 409, 'REFERENCE_USED');
    for (let round = 0; round < 4; round++) {
      const ref = reference();
      const two = [await held(), await held()];
      // One pays it as part of the sale, the other as money beyond a sale that is already covered.
      await recorded(two[1], { method: 'CASH' });
      const answers = await Promise.all([
        record(two[0], { method: 'ZELLE', reference: ref }),
        record(two[1], { method: 'ZELLE', amount: '1.00', reference: ref, record_excess_as_overpayment: true }),
      ]);
      assert.deepEqual(answers.map((r) => r.status).sort(), [201, 409], answers.map((r) => r.text).join(' | '));
    }
  });

  it('money above the total is recorded only when confirmed, as owed back, and returned by the owner', async () => {
    const sale = await held();
    const over = is(await record(sale, { method: 'ZELLE', amount: '120.00', reference: reference() }), 409, 'AMOUNT_EXCEEDS_BALANCE');
    assert.deepEqual([over.to_collect, over.excess], ['107.00', '13.00']);
    assert.equal(await count('payments', 'sale_id = $1', [sale.id]), 0);
    const split = await recorded(sale, { method: 'ZELLE', amount: '120.00', reference: reference(), record_excess_as_overpayment: true });
    assert.deepEqual(parts(split), [['PAYMENT', 'ZELLE', '107.00', 'RECORDED'], ['OVERPAYMENT', 'ZELLE', '13.00', 'RECORDED']]);
    assert.equal(split.money.owed_back, '13.00');
    const verified = is(await verify(split.payments[0]), 200);
    assert.deepEqual(verified.payments.map((p) => p.status), ['VERIFIED', 'VERIFIED'], 'one transfer, verified as one');
    const done = is(await complete(sale), 200);
    assert.deepEqual([done.total, done.money.verified, done.money.owed_back], ['107.00', '107.00', '13.00']);
    const returned = is(await refund(done.payments[1]), 201);
    assert.equal(returned.money.owed_back, '0.00');

    // Money that arrives after a sale is closed is owed back too.
    const gone = await held();
    is(await api('POST', `/api/sales/${gone.id}/cancel`, { reason: 'synthetic' }), 200);
    is(await record(gone, { amount: '5.00' }), 409, 'AMOUNT_EXCEEDS_BALANCE');
    const late = await recorded(gone, { amount: '5.00', record_excess_as_overpayment: true });
    assert.deepEqual([late.status, parts(late), late.money.owed_back], ['CANCELLED', [['OVERPAYMENT', 'CASH', '5.00', 'RECORDED']], '5.00']);
    const twice = await recorded(done, { amount: '2.00', record_excess_as_overpayment: true });
    assert.equal(twice.money.owed_back, '2.00');

    // Voiding a transfer that was split voids both parts.
    const other = await held();
    const both = await recorded(other, { amount: '110.00', record_excess_as_overpayment: true });
    assert.deepEqual(is(await voided(both.payments[1]), 200).payments.map((p) => p.status), ['VOID', 'VOID']);
  });

  it('a payment cannot be voided or returned from under money held beyond the total', async () => {
    const sale = await held();
    const first = await recorded(sale, {});
    const second = await recorded(sale, { method: 'ZELLE', amount: '7.00', reference: reference(), record_excess_as_overpayment: true });
    is(await voided(first.payments[0]), 409, 'OVERPAYMENT_HELD');
    is(await voided(last(second)), 200);
    is(await voided(first.payments[0]), 200);
  });

  it('staff record, verify and withdraw their own unverified entry; the rest is the owner\'s', async () => {
    const sale = await held();
    const mine = last(await recorded(sale, { amount: '10.00' }));
    const owners = last(await recorded(sale, { amount: '11.00' }, ownerToken));
    const attempts = [
      ['POST', `/api/payments/${mine.id}/refund`, { client_request_id: requestId(), method: 'CASH', amount: '1.00' }],
      ['PUT', `/api/admin/payments/${mine.id}/fees`, { fee_estimated: '1.00' }],
      ['POST', `/api/sales/${sale.id}/reprice`, { reason: 'synthetic' }],
      ['GET', `/api/admin/sales/${sale.id}/history`], ['GET', '/api/admin/payments/review'],
      ['GET', '/api/admin/payments/fee-rates'], ['POST', '/api/admin/payments/fee-rates', feeRate()],
      ['GET', '/api/admin/payments/duplicates'], ['POST', '/api/admin/payments/duplicates/1/approve', { note: 'x' }],
      ['POST', '/api/admin/payments/duplicates/1/reject', { note: 'x' }],
    ];
    for (const [method, url, send] of attempts) {
      is(await api(method, url, send), 403, 'OWNER_ONLY', `staff ${method} ${url}`);
      is(await api(method, url, send, null), 401, null, `anonymous ${method} ${url}`);
    }
    is(await voided(owners), 403, 'OWNER_ONLY');
    is(await voided(mine), 200);
    is(await voided(mine), 200, null, 'twice changes nothing');
    is(await verify(mine), 409, 'PAYMENT_VOID');
    is(await voided(owners, ownerToken, ''), 400, 'INVALID_INPUT');

    const kept = last(await recorded(sale, { amount: '12.00' }));
    is(await verify(kept), 200);
    is(await voided(kept), 403, 'OWNER_ONLY');
    is(await voided(kept, ownerToken), 200);
    const history = is(await owner('GET', `/api/admin/sales/${sale.id}/history`), 200).history;
    assert.deepEqual(history.filter((h) => h.entity === 'payment').map((h) => `${h.action} ${h.by}`), [
      'PAYMENT_RECORDED pos4seller', 'PAYMENT_RECORDED pos4owner', 'PAYMENT_VOIDED pos4seller',
      'PAYMENT_RECORDED pos4seller', 'PAYMENT_VERIFIED pos4seller', 'PAYMENT_VOIDED pos4owner']);
    assert.equal(history.find((h) => h.action === 'PAYMENT_VOIDED').details.reason, 'synthetic: not received');
  });

  it('fees are what the owner enters, estimated and actual, and staff never see them', async () => {
    const sale = await held();
    const payment = last(await recorded(sale, { method: 'CHASE', reference: reference() }));
    assert.equal(await count('payments', 'sale_id = $1 AND (fee_estimated IS NOT NULL OR fee_amount IS NOT NULL)', [sale.id]), 0, 'no fee is assumed');
    for (const bad of [{}, { fee_estimated: '-1' }, { fee_actual: '1.234' }]) is(await owner('PUT', `/api/admin/payments/${payment.id}/fees`, bad), 400, 'INVALID_INPUT', JSON.stringify(bad));
    is(await owner('PUT', `/api/admin/payments/${payment.id}/fees`, { fee_estimated: '3.21' }), 200);
    const after = is(await owner('PUT', `/api/admin/payments/${payment.id}/fees`, { fee_actual: '3.05' }), 200);
    assert.deepEqual([after.payments[0].fee_estimated, after.payments[0].fee_actual, after.total, after.money.recorded], ['3.21', '3.05', '107.00', '107.00']);
    for (const seen of [await read(sale), is(await verify(payment), 200), is(await complete(sale), 200)]) {
      assert.ok(!/fee_(estimated|actual|amount)/.test(JSON.stringify(seen)), JSON.stringify(seen));
    }
    const review = is(await owner('GET', '/api/admin/payments/review'), 200);
    assert.ok(review.self_verified.some((p) => p.id === payment.id));
  });

  it('fees are estimated from the owner\'s rates when a payment is recorded; the actual fee is kept apart', async () => {
    const add = (extra) => owner('POST', '/api/admin/payments/fee-rates', feeRate(extra));
    for (const bad of [{ method: 'CHECK' }, { percent: '21' }, { percent: '2.9%' }, { fixed_amount: '-1' }, { effective_from: undefined }, { source_note: '' }]) {
      is(await add(bad), 400, 'INVALID_INPUT', JSON.stringify(bad));
    }
    is(await add({}), 201);
    is(await add({ percent: '9', fixed_amount: '9', effective_from: '2999-01-01' }), 201, null, 'a future rate is not used yet');

    const sale = await held();
    const chase = last(await recorded(sale, { method: 'CHASE', amount: '100.00', reference: reference() }));
    const cash = last(await recorded(sale, { amount: '7.00' }));
    const fee = async (id) => one('SELECT fee_estimated, fee_amount FROM payments WHERE id = $1', [id]);
    assert.deepEqual([await fee(chase.id), await fee(cash.id)],
      [{ fee_estimated: '3.20', fee_amount: null }, { fee_estimated: null, fee_amount: null }], '2.9% of 100.00 plus 0.30; no rate for cash');
    is(await owner('PUT', `/api/admin/payments/${chase.id}/fees`, { fee_actual: '3.05' }), 200);
    assert.deepEqual(await fee(chase.id), { fee_estimated: '3.20', fee_amount: '3.05' });
    assert.ok(!/fee_(estimated|actual|amount)/.test(JSON.stringify(await read(sale))));

    // A later rate changes only later payments. A transfer split in two is estimated once, on the whole amount.
    is(await add({ percent: '1', fixed_amount: '0' }), 201);
    const two = await recorded(await held(), { method: 'CHASE', amount: '120.00', reference: reference(), record_excess_as_overpayment: true });
    assert.deepEqual([(await fee(two.payments[0].id)).fee_estimated, (await fee(two.payments[1].id)).fee_estimated], ['1.20', null]);
    assert.equal((await fee(chase.id)).fee_estimated, '3.20');

    const past = is(await owner('POST', '/api/sales/historical', {
      client_request_id: requestId(), sale_date: '2025-11-02', already_reported: false, state_tax: '0', local_tax: '0',
      lines: [custom('50.00')], payments: [{ method: 'CHASE', chase_channel: 'TAP_TO_PAY', amount: '50.00', reference: reference() }],
    }), 201);
    assert.equal((await fee(past.payments[0].id)).fee_estimated, '0.50', 'the rate of the day the money was received');

    const rates = is(await owner('GET', '/api/admin/payments/fee-rates'), 200).rates;
    assert.deepEqual(rates.filter((r) => r.in_force).map((r) => [r.method, r.percent, r.fixed_amount]), [['CHASE', '1', '0.00']]);
    await assert.rejects(q('UPDATE payment_fee_rates SET percent_rate = 0'), /POS01/);
  });

  it('Chase keeps one fee rate for each way of taking the card', async () => {
    const ways = ['TAP_TO_PAY', 'CARD_READER', 'PAYMENT_LINK', 'MANUAL_ENTRY'];
    const sale = await held();
    const take = (chase_channel) => ({ method: 'CHASE', chase_channel, amount: '10.00', reference: reference(), duplicate_evidence: 'synthetic: a separate card each time' });
    for (const bad of [undefined, '', 'CHEQUE']) is(await record(sale, take(bad), ownerToken), 400, 'INVALID_INPUT', String(bad));
    is(await record(sale, { chase_channel: 'CARD_READER', amount: '10.00' }), 400, 'INVALID_INPUT', 'only Chase has one');
    is(await owner('POST', '/api/admin/payments/fee-rates', feeRate({ chase_channel: undefined })), 400, 'INVALID_INPUT');
    is(await owner('POST', '/api/admin/payments/fee-rates', feeRate({ method: 'ZELLE', chase_channel: 'TAP_TO_PAY' })), 400, 'INVALID_INPUT');
    assert.equal(await count('payments', 'sale_id = $1', [sale.id]), 0);

    // Entries starting today replace what the earlier tests entered; manual entry is left without a rate.
    for (const [i, way] of ways.slice(0, 3).entries()) {
      is(await owner('POST', '/api/admin/payments/fee-rates', feeRate({ chase_channel: way, percent: String(i + 2), fixed_amount: '0', effective_from: today })), 201, null, way);
    }
    for (const way of ways) await recorded(sale, take(way), ownerToken);
    const taken = await q('SELECT chase_channel, fee_estimated FROM payments WHERE sale_id = $1 ORDER BY id', [sale.id]);
    assert.deepEqual(taken.map((p) => [p.chase_channel, p.fee_estimated]),
      [['TAP_TO_PAY', '0.20'], ['CARD_READER', '0.30'], ['PAYMENT_LINK', '0.40'], ['MANUAL_ENTRY', null]], 'no rate is borrowed from another way');
    assert.equal((await read(sale)).payments[1].chase_channel, 'CARD_READER');
  });

  it('after a lost answer the request can be looked up, and the look-up waits for a request still being written', async () => {
    const sale = await held();
    const sent = body({ amount: '10.00' });
    const look = (id, token = staffToken) => api('GET', `/api/sales/${sale.id}/payments/outcome?client_request_id=${id}`, undefined, token);
    const nothing = is(await look(sent.client_request_id), 200);
    assert.deepEqual([nothing.outcome, nothing.recorded], ['NOT_RECORDED', null]);
    is(await api('POST', `/api/sales/${sale.id}/payments`, sent), 201);
    const found = is(await look(sent.client_request_id), 200);
    assert.deepEqual([found.outcome, found.sale.money.recorded], ['RECORDED', '10.00']);
    // What the id holds is the server's to say: a screen that sent it twice cannot know which sending this was.
    assert.deepEqual(found.recorded, { method: 'CASH', chase_channel: null, amount: '10.00' });
    assert.ok(!/fee_(estimated|actual|amount)/.test(JSON.stringify(found)));
    const second = body({ amount: '10.00', duplicate_evidence: 'synthetic: a second note' });
    is(await api('POST', `/api/sales/${sale.id}/payments`, second), 202);
    const waiting = is(await look(second.client_request_id), 200);
    assert.deepEqual([waiting.outcome, waiting.recorded], ['WAITING_FOR_OWNER', { method: 'CASH', chase_channel: null, amount: '10.00' }]);
    // A transfer above the balance is two rows under one id; it is answered as the one amount that was sent.
    const big = await held();
    const over = body({ method: 'ZELLE', amount: '999.00', reference: reference(), record_excess_as_overpayment: true });
    is(await api('POST', `/api/sales/${big.id}/payments`, over), 201);
    assert.deepEqual(is(await api('GET', `/api/sales/${big.id}/payments/outcome?client_request_id=${over.client_request_id}`, undefined, staffToken), 200).recorded,
      { method: 'ZELLE', chase_channel: null, amount: '999.00' });
    is(await look('short'), 400, 'INVALID_INPUT');
    is(await look(sent.client_request_id, null), 401);

    const writing = await db.connect();
    let answered = false;
    try {
      await writing.query('BEGIN');
      await writing.query('SELECT 1 FROM sales WHERE id = $1 FOR UPDATE', [sale.id]);
      const asked = look(sent.client_request_id).then((r) => { answered = true; return r; });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(answered, false, 'waits while the sale is being written to');
      await writing.query('COMMIT');
      assert.equal(is(await asked, 200).outcome, 'RECORDED');
    } finally { writing.release(); }
  });

  it('a delayed request and a retry with changed details never both pay: under one request id, the first to land wins', async () => {
    const changes = [{ amount: '20.00' }, { amount: '30.00' }, { method: 'ZELLE', reference: reference() }, { method: 'CHASE', reference: reference() }];
    for (const change of changes) {
      for (const lateFirst of [true, false]) {
        const sale = await held();
        const original = body({ amount: '20.00', entries_seen: sale.entry_count });
        // The retry keeps the id. Where nothing was changed (the first case) it is made a different request by a note.
        const retry = tapped({ ...original, note: 'synthetic: typed again', ...change });
        const [a, b] = lateFirst ? [original, retry] : [retry, original];
        is(await api('POST', `/api/sales/${sale.id}/payments`, a), 201);
        is(await api('POST', `/api/sales/${sale.id}/payments`, b), 409, 'IDEMPOTENCY_CONFLICT');
        is(await api('POST', `/api/sales/${sale.id}/payments`, a), 200, undefined, 'the same request again');
        assert.equal((await read(sale)).payments.length, 1);
      }
    }
  });

  it('a request entered before the latest entry is refused, whatever id, method or amount it carries', async () => {
    for (const change of [{ amount: '30.00' }, { method: 'ZELLE', reference: reference() }]) {
      for (const lateFirst of [true, false]) {
        const sale = await held();
        assert.equal(sale.entry_count, 0);
        const original = body({ amount: '20.00', entries_seen: 0 });
        const other = body({ amount: '20.00', entries_seen: 0, ...change }); // a second device, or cleared storage
        const [a, b] = lateFirst ? [original, other] : [other, original];
        is(await api('POST', `/api/sales/${sale.id}/payments`, a), 201);
        is(await api('POST', `/api/sales/${sale.id}/payments`, b), 409, 'PAYMENTS_CHANGED');
        is(await api('POST', `/api/sales/${sale.id}/payments`, a), 200, undefined, 'a repeat still finds what it did');
        assert.equal((await read(sale)).payments.length, 1);
      }
    }
    // Voiding does not take the sale back to where the delayed request was typed; a request for the owner counts too.
    const sale = await held();
    const late = body({ amount: '20.00', method: 'ZELLE', reference: reference(), entries_seen: 0 });
    const made = last(await recorded(sale, { amount: '10.00', entries_seen: 0 }));
    is(await voided(made), 200);
    assert.equal((await read(sale)).entry_count, 2); // the payment, and its void (ARCH-POS-14)
    is(await api('POST', `/api/sales/${sale.id}/payments`, late), 409, 'PAYMENTS_CHANGED');
    await recorded(sale, { amount: '10.00', entries_seen: 2 });
    is(await record(sale, { amount: '10.00', entries_seen: 3, duplicate_evidence: 'synthetic: a second note' }), 202);
    assert.equal((await read(sale)).entry_count, 4);
    is(await record(sale, { amount: '5.00', entries_seen: 3 }), 409, 'PAYMENTS_CHANGED');
    is(await record(sale, { amount: '5.00', entries_seen: -1 }), 400, 'INVALID_INPUT');
  });

  it('submissions at the same moment record one payment, with one request id or several', async () => {
    const changed = () => [{ amount: '10.00' }, { amount: '20.00' }, { method: 'ZELLE', amount: '30.00', reference: reference() }, { method: 'CHASE', amount: '40.00', reference: reference() }];
    for (let round = 0; round < 3; round++) {
      for (const oneId of [true, false]) {
        const sale = await held();
        const id = requestId();
        const answers = await Promise.all(changed().map((c) => record(sale, { ...c, entries_seen: 0, ...(oneId ? { client_request_id: id } : {}) })));
        const refused = oneId ? 'IDEMPOTENCY_CONFLICT' : 'PAYMENTS_CHANGED';
        assert.deepEqual(answers.map((r) => (r.status === 201 ? 'made' : r.body.code)).sort(), ['made', refused, refused, refused].sort(), answers.map((r) => r.text).join(' | '));
        assert.equal((await read(sale)).payments.length, 1);
      }
      // One id sent to two sales at once pays only one of them.
      const two = [await held(), await held()];
      const same = body({ amount: '10.00', entries_seen: 0 });
      const both = await Promise.all(two.map((s) => api('POST', `/api/sales/${s.id}/payments`, same)));
      assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], both.map((r) => r.text).join(' | '));
    }
  });

  it('no payment is recorded without the number of entries the seller had seen, by seller or owner', async () => {
    const sale = await held();
    const send = (extra, token) => api('POST', `/api/sales/${sale.id}/payments`, body({ amount: '10.00', ...extra }), token);
    for (const token of [staffToken, ownerToken]) {
      for (const entries_seen of [undefined, null, '', 'none', 1.5]) is(await send({ entries_seen }, token), 400, 'INVALID_INPUT', `entries_seen ${entries_seen}`);
      is(await send({ entries_seen: 1 }, token), 409, 'PAYMENTS_CHANGED', 'more than the sale has');
    }
    is(await send({ entries_seen: undefined, duplicate_evidence: 'synthetic: a second note', record_excess_as_overpayment: true }), 400, 'INVALID_INPUT');
    assert.deepEqual([await count('payments', 'sale_id = $1', [sale.id]), await count('payment_approvals', 'sale_id = $1', [sale.id])], [0, 0]);

    // A repeat of a recorded request is still answered, with the count it was first sent with; without any it is refused.
    const first = body({ amount: '10.00', entries_seen: 0 });
    is(await api('POST', `/api/sales/${sale.id}/payments`, first), 201);
    is(await api('POST', `/api/sales/${sale.id}/payments`, first), 200);
    is(await api('POST', `/api/sales/${sale.id}/payments`, { ...first, entries_seen: 1 }), 200);
    is(await api('POST', `/api/sales/${sale.id}/payments`, { ...first, entries_seen: undefined }), 400, 'INVALID_INPUT');
    assert.equal((await read(sale)).payments.length, 1);
  });

  it('a split payment goes through part by part, and a second device is refused until it has seen the first part', async () => {
    const sale = await held(); // 107.00
    const parts = [{ amount: '40.00' }, { method: 'ZELLE', amount: '30.00', reference: reference() }, { method: 'CHASE', amount: '37.00', reference: reference() }];
    let seen = 0;
    for (const part of parts) {
      const after = await recorded(sale, { ...part, entries_seen: seen });
      assert.equal(after.entry_count, seen + 1);
      seen = after.entry_count;
    }
    assert.deepEqual([(await read(sale)).money.recorded, (await read(sale)).money.to_collect], ['107.00', '0.00']);

    // Two devices take different parts at once: one is recorded; the other, sent again after looking, is too.
    const shared = await held();
    const two = [body({ amount: '40.00', entries_seen: 0 }), body({ method: 'ZELLE', amount: '67.00', reference: reference(), entries_seen: 0 })];
    const answers = await Promise.all(two.map((b) => api('POST', `/api/sales/${shared.id}/payments`, b)));
    assert.deepEqual(answers.map((r) => r.status).sort(), [201, 409], answers.map((r) => r.text).join(' | '));
    const lost = answers.findIndex((r) => r.status === 409);
    assert.equal(answers[lost].body.code, 'PAYMENTS_CHANGED');
    is(await api('POST', `/api/sales/${shared.id}/payments`, { ...two[lost], entries_seen: (await read(shared)).entry_count }), 201);
    assert.deepEqual([(await read(shared)).money.recorded, (await read(shared)).payments.length], ['107.00', 2]);

    // Money above the total is two entries at once, and the count says so.
    const over = await held();
    const paidOver = await recorded(over, { method: 'ZELLE', amount: '120.00', reference: reference(), record_excess_as_overpayment: true, entries_seen: 0 });
    assert.equal(paidOver.entry_count, 2);
  });

  it('cash handed back as change is not money received, and is not money owed', async () => {
    const sale = await held();
    const over = is(await record(sale, { amount: '120.00' }), 409, 'AMOUNT_EXCEEDS_BALANCE');
    assert.match(over.error, /under “Cash handed over”/); // the field as the screen names it, not the request's field name
    for (const bad of [{ cash_tendered: '100.00' }, { method: 'ZELLE', cash_tendered: '120.00' }, { cash_tendered: 'x' }]) {
      is(await record(sale, bad), 400, 'INVALID_INPUT', JSON.stringify(bad));
    }
    const first = body({ cash_tendered: '120.00' });
    const done = is(await api('POST', `/api/sales/${sale.id}/payments`, first), 201);
    assert.deepEqual([done.payments.length, done.payments[0].amount, done.payments[0].change_given, ...money(done)],
      [1, '107.00', '13.00', '107.00', '0.00', '0.00', '107.00', '0.00']);
    is(await api('POST', `/api/sales/${sale.id}/payments`, first), 200);
    is(await api('POST', `/api/sales/${sale.id}/payments`, { ...first, cash_tendered: '110.00' }), 409, 'IDEMPOTENCY_CONFLICT');

    // Some change given, the rest still owed because there was no change for it.
    const short = await held();
    const both = await recorded(short, { amount: '110.00', cash_tendered: '120.00', record_excess_as_overpayment: true });
    assert.deepEqual(both.payments.map((p) => [p.kind, p.amount, p.change_given]), [['PAYMENT', '107.00', '10.00'], ['OVERPAYMENT', '3.00', null]]);
    assert.equal(both.money.owed_back, '3.00');
    const exact = await recorded(await held(), { cash_tendered: '107.00' });
    assert.equal(exact.payments[0].change_given, null);
    await assert.rejects(q("INSERT INTO payments (sale_id, kind, method, amount, change_given, client_request_id, received_at, created_by) VALUES ($1, 'PAYMENT', 'ZELLE', 1, 1, 'synthetic-change', now(), 'x')", [(await held()).id]), /ck_payments_change/);
  });

  it('a possible duplicate is recorded only when the owner approves it, on evidence, and the trail stays', async () => {
    const sale = await held();
    await recorded(sale, { amount: '10.00' });
    const asked = is(await record(sale, { amount: '10.00' }), 409, 'POSSIBLE_DUPLICATE');
    assert.equal(asked.matches.length, 1);
    is(await record(sale, { amount: '10.00', duplicate_evidence: 'short' }), 400, 'INVALID_INPUT');

    const second = body({ amount: '10.00', duplicate_evidence: 'synthetic: two notes counted at the stall' });
    const send = () => api('POST', `/api/sales/${sale.id}/payments`, second);
    const burst = await Promise.all([send(), send(), send(), send()]);
    assert.deepEqual(burst.map((r) => r.status), [202, 202, 202, 202], burst.map((r) => r.text).join(' | '));
    const waiting = burst[0].body;
    assert.deepEqual([waiting.payments.length, waiting.money.recorded, waiting.pending_approvals.length], [1, '10.00', 1]);
    const [ask] = waiting.pending_approvals;
    assert.deepEqual([ask.amount, ask.requested_by, ask.evidence], ['10.00', 'pos4seller', 'synthetic: two notes counted at the stall']);
    is(await api('POST', `/api/sales/${sale.id}/payments`, { ...second, amount: '11.00' }), 409, 'IDEMPOTENCY_CONFLICT');
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 409, 'PAYMENTS_HELD', 'money may be in hand');
    assert.equal(is(await api('GET', '/api/sales/unfinished'), 200).sales.find((s) => s.id === sale.id).next_step, 'OWNER_DUPLICATE_APPROVAL');

    const decide = (what, id, send_ = { note: 'synthetic: checked the cash' }) => owner('POST', `/api/admin/payments/duplicates/${id}/${what}`, send_);
    is(await decide('approve', ask.id, {}), 400, 'INVALID_INPUT');
    is(await decide('approve', 999999), 404, 'APPROVAL_NOT_FOUND');
    const both = await Promise.all([decide('approve', ask.id), decide('approve', ask.id)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 201], both.map((r) => r.text).join(' | '));
    const approved = await read(sale);
    assert.deepEqual([approved.payments.length, approved.money.recorded, approved.pending_approvals, approved.payments[1].created_by], [2, '20.00', [], 'pos4seller']);
    is(await send(), 200, null, 'the seller sending it again finds it recorded');
    is(await decide('reject', ask.id), 409, 'NOT_PENDING');

    const third = body({ amount: '10.00', duplicate_evidence: 'synthetic: a third note, unsure' });
    const pending = is(await api('POST', `/api/sales/${sale.id}/payments`, third), 202).pending_approvals[0];
    is(await decide('reject', pending.id), 200);
    is(await decide('reject', pending.id), 200, null, 'twice changes nothing');
    is(await decide('approve', pending.id), 409, 'NOT_PENDING');
    is(await api('POST', `/api/sales/${sale.id}/payments`, third), 409, 'DUPLICATE_REJECTED');

    const own = body({ amount: '10.00', duplicate_evidence: 'synthetic: the owner saw it handed over' });
    assert.equal(is(await owner('POST', `/api/sales/${sale.id}/payments`, own), 201).money.recorded, '30.00');

    const list = is(await owner('GET', '/api/admin/payments/duplicates'), 200).requests.filter((r) => r.sale_id === sale.id);
    assert.deepEqual(list.map((r) => [r.status, r.requested_by, r.decided_by, r.decision_note !== null]).sort(),
      [['APPROVED', 'pos4owner', 'pos4owner', false], ['APPROVED', 'pos4seller', 'pos4owner', true], ['REJECTED', 'pos4seller', 'pos4owner', true]]);
    const history = is(await owner('GET', `/api/admin/sales/${sale.id}/history`), 200).history;
    for (const action of ['DUPLICATE_APPROVAL_REQUESTED', 'DUPLICATE_APPROVED', 'DUPLICATE_REJECTED']) {
      assert.ok(history.some((h) => h.action === action), action);
    }
    await assert.rejects(q("UPDATE payment_approvals SET status = 'PENDING', decided_by = NULL, decided_at = NULL, decision_note = NULL, payment_id = NULL WHERE id = $1", [pending.id]), /POS01/);
    await assert.rejects(q('DELETE FROM payment_approvals'), /POS01/);
  });

  it('a duplicate approved after the sale is covered has to be recorded as money owed back', async () => {
    const sale = await held();
    await recorded(sale, {});
    const again = body({ duplicate_evidence: 'synthetic: the customer paid twice' });
    const ask = is(await api('POST', `/api/sales/${sale.id}/payments`, again), 202).pending_approvals[0];
    const approve = (extra) => owner('POST', `/api/admin/payments/duplicates/${ask.id}/approve`, { note: 'synthetic', ...extra });
    is(await approve({}), 409, 'AMOUNT_EXCEEDS_BALANCE');
    assert.equal((await read(sale)).pending_approvals.length, 1);
    assert.equal(is(await approve({ record_excess_as_overpayment: true }), 201).money.owed_back, '107.00');
  });

  it('a sale is not completed while a possible duplicate waits for the owner', async () => {
    const ask = async (sale) => api('POST', `/api/sales/${sale.id}/payments`, body({ duplicate_evidence: 'synthetic: the customer may have paid twice' }));
    const reject = (s) => owner('POST', `/api/admin/payments/duplicates/${s.pending_approvals[0].id}/reject`, { note: 'synthetic' });
    const { unit, sale } = await unitSale();
    await paid(sale);
    const waiting = is(await ask(sale), 202);
    for (const token of [staffToken, ownerToken]) is(await complete(sale, undefined, token), 409, 'APPROVAL_PENDING');
    assert.deepEqual([(await read(sale)).status, await unitStatus(unit)], ['OPEN', 'RESERVED']);
    await assert.rejects(q("UPDATE sales SET status = 'COMPLETED' WHERE id = $1", [sale.id]), /POS01: a payment is waiting/);
    is(await reject(waiting), 200);
    assert.equal(is(await complete(sale), 200).status, 'COMPLETED');

    // Approved instead: the money is recorded as owed back, then the sale completes.
    const other = await held();
    await paid(other);
    const second = is(await ask(other), 202);
    is(await owner('POST', `/api/admin/payments/duplicates/${second.pending_approvals[0].id}/approve`, { note: 'synthetic', record_excess_as_overpayment: true }), 201);
    assert.equal(is(await complete(other), 200).money.owed_back, '107.00');

    // At the same moment: the request is either seen by completion, or made on the sale already completed.
    for (let round = 0; round < 6; round++) {
      const next_ = await held();
      await paid(next_);
      const calls = [() => complete(next_), () => ask(next_)];
      if (round % 2) calls.reverse();
      const answers = await Promise.all(calls.map((c) => c()));
      const [done, asked] = round % 2 ? answers.reverse() : answers;
      is(asked, 202);
      if (done.status === 200) assert.equal(asked.body.status, 'COMPLETED', asked.text);
      else { is(done, 409, 'APPROVAL_PENDING'); assert.equal(asked.body.status, 'OPEN'); }
    }
  });

  it('money never moves a piece: it stays set aside while payment is confirmed or uncertain', async () => {
    const { unit, sale } = await unitSale();
    const claim = last(await recorded(sale, { method: 'ZELLE' }));
    assert.equal(await unitStatus(unit), 'RESERVED');
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 409, 'PAYMENTS_HELD', 'an unverified payment is enough');
    is(await refund(claim), 409, 'NOT_VERIFIED');
    is(await verify(claim, { reference: reference() }), 200);
    assert.deepEqual([await unitStatus(unit), (await read(sale)).status], ['RESERVED', 'OPEN'], 'paid in full is not completed by itself');
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 409, 'PAYMENTS_HELD');

    is(await refund(claim, { amount: '107.01' }), 409, 'REFUND_TOO_LARGE');
    is(await refund(claim, { method: 'ZELLE', reference: undefined }), 400, 'REFERENCE_REQUIRED');
    const back = { client_request_id: requestId(), method: 'ZELLE', amount: '7.00', reference: reference() };
    is(await owner('POST', `/api/payments/${claim.id}/refund`, back), 201);
    is(await owner('POST', `/api/payments/${claim.id}/refund`, back), 200);
    is(await owner('POST', `/api/payments/${claim.id}/refund`, { ...back, client_request_id: requestId() }), 409, 'REFERENCE_USED');
    const rest = is(await refund(claim, { amount: '100.00' }), 201);
    assert.deepEqual([...money(rest), await unitStatus(unit)], ['0.00', '0.00', '107.00', '107.00', '0.00', 'RESERVED']);
    // Voiding a return that did not happen puts the money back.
    assert.equal(is(await voided(last(rest), ownerToken), 200).money.recorded, '100.00');
    is(await refund(claim, { amount: '100.00' }), 201);
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 200);
    assert.equal(await unitStatus(unit), 'AVAILABLE');

    // A return that turns out not to have arrived, found after the sale was cancelled: still owed, listed, and returnable.
    const cancelled = await read(sale);
    const failed = cancelled.payments.filter((p) => p.kind === 'REFUND' && p.status === 'VERIFIED').pop();
    const owing = is(await voided(failed, ownerToken), 200);
    assert.deepEqual([owing.status, owing.money.owed_back], ['CANCELLED', '100.00']);
    const queued = is(await api('GET', '/api/sales/unfinished'), 200).sales.find((s) => s.id === sale.id);
    assert.equal(queued.next_step, 'RETURN_MONEY');
    assert.equal(is(await refund(claim, { amount: '100.00' }), 201).money.owed_back, '0.00');

    const done = await unitSale();
    await paid(done.sale);
    const sold = is(await complete(done.sale), 200);
    assert.equal(await unitStatus(done.unit), 'SOLD');
    // A payment on a completed sale is voided only as the owner's correction, with the evidence and a confirmation (see the corrections suite).
    is(await api('POST', `/api/payments/${sold.payments[0].id}/void`, { reason: 'Synthetic: wrong entry' }, ownerToken), 400, 'CONFIRM_NO_MONEY_MOVED');
    is(await refund(sold.payments[0]), 409, 'NOTHING_OWED'); // money comes back only against a recorded return
  });

  it('a rate change never alters money collected: the owner applies the new rate or keeps the held one', async () => {
    const place = await mkVenue();
    const sale = await heldYesterday(place);
    const partly = await recorded(sale, { amount: '50.00' });
    is(await owner('POST', `/api/sales/${sale.id}/reprice`, { reason: 'synthetic' }), 409, 'RATE_UNCHANGED');
    await newRate(place, '6', '3');
    const still = await recorded(sale, { amount: '7.00' }); // money that arrived is still recorded, against the held total
    assert.deepEqual([still.total, still.tax_rate_changed, still.money.to_collect], ['107.00', true, '50.00']);
    is(await owner('POST', `/api/sales/${sale.id}/reprice`, {}), 400, 'INVALID_INPUT');
    const asCollected = parts(still);
    const after = is(await owner('POST', `/api/sales/${sale.id}/reprice`, { reason: 'synthetic: new rate' }), 200);
    assert.deepEqual([after.total, after.tax_total, after.state_rate, after.tax_date, after.tax_rate_changed, after.status], ['109.00', '9.00', '0.060000', today, false, 'OPEN']);
    assert.deepEqual([parts(after), ...money(after)], [asCollected, '57.00', '0.00', '52.00', '109.00', '0.00']);
    assert.equal(after.lines.reduce((t, l) => t + Math.round(Number(l.tax_amount) * 100), 0), 900);
    const audit = await one("SELECT details FROM sales_audit WHERE sale_id = $1 AND action = 'SALE_REPRICED'", [sale.id]);
    assert.deepEqual([audit.details.before.total, audit.details.after.total, audit.details.reason], ['107.00', '109.00', 'synthetic: new rate']);
    assert.deepEqual([audit.details.before.to_collect, audit.details.after.to_collect], ['50.00', '52.00']);
    for (const p of after.payments) is(await verify(p), 200);
    await paid(sale, { amount: '52.00' });
    const done = is(await complete(sale), 200);
    assert.deepEqual([done.total, done.tax_flags], ['109.00', ['RATE_CHANGE_APPLIED']]);
    const listed = is(await owner('GET', '/api/admin/tax/reconciliation'), 200).sales;
    assert.deepEqual(listed.find((s) => s.id === sale.id).reasons, ['RATE_CHANGE_APPLIED']);
  });

  it('a new rate is not applied below the money already collected, nor without a rate in force', async () => {
    const place = await mkVenue();
    const sale = await heldYesterday(place);
    await paid(sale);
    await newRate(place, '1', '0');
    is(await owner('POST', `/api/sales/${sale.id}/reprice`, { reason: 'synthetic' }), 409, 'TOTAL_BELOW_COLLECTED');
    const unchanged = await read(sale);
    assert.deepEqual([unchanged.total, unchanged.state_rate, unchanged.money.verified], ['107.00', '0.050000', '107.00']);
    // The owner returns the difference first; then the lower rate can be applied.
    is(await refund(unchanged.payments[0], { amount: '6.00' }), 201);
    const lower = is(await owner('POST', `/api/sales/${sale.id}/reprice`, { reason: 'synthetic: lower rate' }), 200);
    assert.deepEqual([lower.total, lower.payment_state, lower.money.verified, lower.money.to_collect], ['101.00', 'PAID', '101.00', '0.00']);

    const ended = await mkVenue();
    const orphan = await heldYesterday(ended);
    is(await owner('PUT', `/api/admin/tax/rates/${ended.rates[0].id}`, rateBody({ effective_to: yesterday })), 200);
    is(await owner('POST', `/api/sales/${orphan.id}/reprice`, { reason: 'synthetic' }), 409, 'NO_TAX_RATE');
    await assert.rejects(q("UPDATE sales SET state_rate = 0.01 WHERE id = $1", [orphan.id]), /POS01: the tax basis/);
  });

  it('unfinished sales are listed with what to do next, and a failed request leaves nothing behind', async () => {
    const cart = await draft([custom('100.00')]);
    const unpaid = await held();
    const claimed = await held(); await recorded(claimed, {});
    const ready = await held(); await paid(ready);
    const owed = await held(); is(await api('POST', `/api/sales/${owed.id}/cancel`, { reason: 'synthetic' }), 200);
    await recorded(owed, { amount: '4.00', record_excess_as_overpayment: true });
    const done = await held(); await paid(done); is(await complete(done), 200);
    const place = await mkVenue();
    const moved = await heldYesterday(place);
    await newRate(place, '6', '3');

    const queue = is(await api('GET', '/api/sales/unfinished'), 200).sales;
    const step = (s) => (queue.find((x) => x.id === s.id) || {}).next_step;
    assert.deepEqual([cart, unpaid, claimed, ready, owed, moved, done].map(step),
      ['HOLD_OR_CANCEL', 'COLLECT_PAYMENT', 'VERIFY_PAYMENT', 'COMPLETE', 'VERIFY_PAYMENT', 'OWNER_TAX_DECISION', undefined]);
    assert.ok(!/fee_|exempt_document/.test(JSON.stringify(queue)));
    is(await verify((await read(owed)).payments[0]), 200);
    assert.equal(is(await api('GET', '/api/sales/unfinished'), 200).sales.find((s) => s.id === owed.id).next_step, 'RETURN_MONEY');

    const sale = await held();
    const first = body();
    await failing('sales_audit', "NEW.action = 'PAYMENT_RECORDED'", async () => {
      is(await api('POST', `/api/sales/${sale.id}/payments`, first), 500, 'SERVER_ERROR');
    });
    assert.equal(await count('payments', 'sale_id = $1', [sale.id]), 0);
    const saved = is(await api('POST', `/api/sales/${sale.id}/payments`, first), 201);
    await failing('sales_audit', "NEW.action = 'PAYMENT_VERIFIED'", async () => { is(await verify(saved.payments[0]), 500, 'SERVER_ERROR'); });
    assert.equal((await read(sale)).payments[0].status, 'RECORDED');
    is(await verify(saved.payments[0]), 200);
  });

  it('actions at the same moment never leave money and sale disagreeing', async () => {
    for (let round = 0; round < 4; round++) {
      const sale = await held();
      const two = await Promise.all([record(sale, { method: 'ZELLE', reference: reference() }), record(sale, { method: 'ZELLE', reference: reference() })]);
      assert.deepEqual(two.map((r) => r.status).sort(), [201, 409], two.map((r) => r.text).join(' | '));
    }
    for (let round = 0; round < 6; round++) {
      const { unit, sale } = await unitSale();
      const calls = [() => record(sale), () => api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' })];
      if (round % 2) calls.reverse();
      await Promise.all(calls.map((c) => c()));
      const after = await read(sale);
      const live = after.payments.filter((p) => p.kind === 'PAYMENT' && p.status !== 'VOID').length;
      assert.deepEqual([after.status, live, await unitStatus(unit)], after.status === 'OPEN' ? ['OPEN', 1, 'RESERVED'] : ['CANCELLED', 0, 'AVAILABLE']);
    }
    for (let round = 0; round < 6; round++) {
      const { unit, sale } = await unitSale();
      const payment = last(await paid(sale));
      const calls = [() => complete(sale), () => voided(payment, ownerToken)];
      if (round % 2) calls.reverse();
      await Promise.all(calls.map((c) => c()));
      const after = await read(sale);
      assert.deepEqual([after.status, after.money.verified, await unitStatus(unit)],
        after.status === 'COMPLETED' ? ['COMPLETED', '107.00', 'SOLD'] : ['OPEN', '0.00', 'RESERVED']);
    }
  });
});
