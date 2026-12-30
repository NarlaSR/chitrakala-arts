'use strict';
// ARCH-POS-01 (POS-9 finalisation): compensating reversals, refund reference and method rules, voids, deposit terms, superseded receipts.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos01_corrections.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Sales records can never be deleted,
// so the suite works in its own database named <that name>_r_pos01 and drops it. Every name, figure and reference is invented.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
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
const NAME = `${BASE_DB}_r_pos01c`;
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

describe('POS-9 finalisation: reversals, refund controls, deposit terms and superseded receipts', () => {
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


  const reverseBody = (sale, extra = {}) => ({ client_request_id: requestId(), reason: 'Synthetic: entered by mistake', evidence: 'Synthetic: the customer kept the piece, see the note', confirm: true, ...extra });
  const reverseReturn = async (sale, id, extra, token = ownerToken) => api('POST', `/api/returns/${id}/reverse`, reverseBody(sale, { entries_seen: (await read(sale)).entry_count, ...extra }), token);
  const reverseKept = async (sale, id, extra, token = ownerToken) => api('POST', `/api/forfeitures/${id}/reverse`, reverseBody(sale, { entries_seen: (await read(sale)).entry_count, ...extra }), token);
  const voidRefund = (entry, extra = {}, token = ownerToken) => api('POST', `/api/payments/${entry.id}/void`, { reason: 'Synthetic: never sent', evidence: 'Synthetic: the statement shows nothing was sent', confirm_no_money_moved: true, ...extra }, token);
  const actions = async (sale) => is(await owner('GET', `/api/admin/sales/${sale.id}/history`), 200).history.map((h) => h.action);

  it('a return entered by mistake is reversed, once, owner only: the original stays, the piece goes back on the sale, and no money moves', async () => {
    const { sale, unit } = await pieceSale();
    const made = is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }]), 201);
    const ret = made.returns[0];
    assert.equal(await unitStatus(unit), 'INSPECTION_REQUIRED');
    is(await reverseReturn(sale, ret.id, {}, staffToken), 403);
    is(await api('POST', `/api/returns/${ret.id}/reverse`, {}, null), 401);
    is(await reverseReturn(sale, ret.id, { confirm: false }), 400);
    is(await reverseReturn(sale, ret.id, { evidence: 'short' }), 400);
    is(await reverseReturn(sale, ret.id, { reason: 'no' }), 400);
    is(await reverseReturn(sale, 99999999, {}), 404);
    const body = reverseBody(sale, { entries_seen: (await read(sale)).entry_count });
    const done = is(await api('POST', `/api/returns/${ret.id}/reverse`, body, ownerToken), 201);
    assert.deepEqual([done.money.refund_due, done.money.owed_back, done.status, lineOf(done).returned_quantity, lineOf(done).unit_status], ['0.00', '0.00', 'COMPLETED', 0, 'SOLD']);
    assert.equal(await unitStatus(unit), 'SOLD');
    assert.deepEqual((await movementsOf(unit)).slice(-3), ['SOLD', 'RETURNED', 'ADJUSTED']);
    // The original return is kept, and so is who reversed it, why and what showed it.
    assert.equal(await count('sale_returns', 'sale_id = $1', [sale.id]), 1);
    const shown = done.returns[0];
    assert.deepEqual([shown.id, shown.goods_amount, shown.reversal_reason, shown.reversed_by, shown.units_restored], [ret.id, '100.00', body.reason, OWNER.username, [unit]]);
    assert.ok((await actions(sale)).includes('SALE_RETURN_REVERSED'));
    // Said again: nothing more happens. A new request for the same return: refused.
    const again = is(await api('POST', `/api/returns/${ret.id}/reverse`, body, ownerToken), 200);
    assert.equal(await count('sale_return_reversals', 'sale_id = $1', [sale.id]), 1);
    assert.deepEqual(again.returns[0].reversal_reason, body.reason);
    is(await reverseReturn(sale, ret.id, {}), 409, 'ALREADY_REVERSED');
    // No refund is owed any more; the same piece can be returned again, properly.
    is(await refundOf((await read(sale)).payments[0], '1.00'), 409, 'NOTHING_OWED');
    const second = is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }]), 201);
    assert.deepEqual([second.money.refund_due, await unitStatus(unit)], ['107.00', 'INSPECTION_REQUIRED']);
    // Nothing is edited or deleted underneath.
    await assert.rejects(q("UPDATE sale_return_reversals SET reason = 'changed'"), /permanent record/);
    await assert.rejects(q('DELETE FROM sale_return_reversals'), /permanent record/);
    await assert.rejects(q('TRUNCATE sale_return_reversals'), /permanent record/);
    await assert.rejects(q("UPDATE sale_returns SET reason = 'changed' WHERE id = $1", [ret.id]), /permanent record/);
  });

  it('money that really went back is never undone by a reversal; a refund entered by mistake must first be voided with evidence', async () => {
    const { sale, payment } = await completed([custom('33.33', { quantity: 3 })]);
    const made = is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 2 }]), 201);
    const refunded = is(await refundOf(payment, '40.00'), 201);
    is(await reverseReturn(sale, made.returns[0].id, {}), 409, 'MONEY_RETURNED_SINCE');
    assert.equal(await count('sale_return_reversals', 'sale_id = $1', [sale.id]), 0);
    is(await voidRefund(refunded.payments.at(-1)), 200);
    const done = is(await reverseReturn(sale, made.returns[0].id, {}), 201);
    assert.deepEqual([done.money.refund_due, done.money.owed_back, lineOf(done).returned_quantity], ['0.00', '0.00', 0]);
    const names = await actions(sale);
    assert.ok(names.includes('SALE_RETURN_REVERSED') && names.some((a) => /VOID/.test(a)), names.join());
  });

  it('a piece that was sold again or moved is not put back on the old sale; the reversal says which pieces it left alone', async () => {
    const { sale, unit } = await pieceSale();
    const made = is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }]), 201);
    const set = (status, notes) => owner('PATCH', `/api/admin/physical-inventory/${unit}/status`, { status, condition_notes: notes });
    is(await set('INSPECTED', 'Synthetic: no damage found after the return'), 200);
    is(await set('AVAILABLE'), 200);
    const resold = await completed([{ line_type: 'UNIT', physical_inventory_id: unit }]);
    assert.equal(await unitStatus(unit), 'SOLD');
    const before = (await movementsOf(unit)).length;
    const done = is(await reverseReturn(sale, made.returns[0].id, {}), 201);
    assert.deepEqual([done.returns[0].units_restored, done.returns[0].units_not_restored], [[], [unit]]);
    assert.equal((await movementsOf(unit)).length, before, 'the piece is not moved again');
    assert.equal(lineOf(await read(resold.sale)).unit_status, 'SOLD', 'the later sale keeps its piece');
    // A piece that was moved on (here: found damaged) is left alone as well.
    const other = await pieceSale();
    const back = is(await giveBack(other.sale, [{ line_id: lineOf(other.sale).id, quantity: 1 }]), 201);
    await q("UPDATE physical_inventory SET status = 'DAMAGED' WHERE id = $1", [other.unit]);
    const left = is(await reverseReturn(other.sale, back.returns[0].id, {}), 201);
    assert.deepEqual([left.returns[0].units_restored, left.returns[0].units_not_restored], [[], [other.unit]]);
    assert.equal(await unitStatus(other.unit), 'DAMAGED');
  });

  it('a deposit kept by mistake is reversed on a held or a cancelled sale; money and tax stay as they were and the tax review is recorded, never changed', async () => {
    const unit = await mkUnit();
    const sale = await held([{ line_type: 'UNIT', physical_inventory_id: unit }]);
    assert.equal(await unitStatus(unit), 'RESERVED');
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: custom work deposit' }), 200);
    await paid(sale, { amount: '40.00' });
    const kept = is(await owner('POST', `/api/sales/${sale.id}/forfeit`, { client_request_id: requestId(), amount: '40.00', reason: 'Synthetic: the customer withdrew', confirm: true }), 201);
    // The screen of a sale whose deposit is kept: nothing to collect, the money kept is stated, the next step is to cancel.
    assert.deepEqual([kept.money.forfeited, kept.money.to_collect, kept.money.balance_due, kept.money.owed_back], ['40.00', '0.00', '0.00', '0.00']);
    assert.equal(is(await api('GET', '/api/sales/unfinished'), 200).sales.find((s) => s.id === sale.id).next_step, 'CANCEL_KEPT_DEPOSIT');
    is(await payOf(sale, { amount: '10.00' }), 409, 'DEPOSIT_KEPT');
    await assert.rejects(q("INSERT INTO payments (sale_id, kind, method, amount, status, client_request_id, received_at, created_by) VALUES ($1, 'PAYMENT', 'CASH', 5, 'RECORDED', $2, now(), 'x')", [sale.id, requestId()]), /kept on this sale|takes no more money/);
    is(await api('POST', `/api/sales/${sale.id}/complete`, {}), 409);
    const gone = is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'Synthetic: the deposit was kept' }), 200);
    assert.deepEqual([gone.status, gone.money.forfeited, gone.money.owed_back], ['CANCELLED', '40.00', '0.00']);
    assert.equal(await unitStatus(unit), 'AVAILABLE', 'cancelling releases the piece');
    // The owner reviewed the tax; then finds the deposit should not have been kept.
    const f = gone.forfeitures[0];
    is(await owner('POST', `/api/admin/forfeitures/${f.id}/tax-review`, { note: 'Synthetic: kept as income; no tax change made', tax_adjustment: '0.00' }), 200);
    is(await reverseKept(sale, f.id, {}, staffToken), 403);
    is(await reverseKept(sale, f.id, { confirm: false }), 400);
    const body = reverseBody(sale, { entries_seen: (await read(sale)).entry_count });
    const back = is(await api('POST', `/api/forfeitures/${f.id}/reverse`, body, ownerToken), 201);
    assert.deepEqual([back.money.forfeited, back.money.owed_back, back.forfeitures[0].reversal_reason, back.forfeitures[0].tax_review, back.forfeitures[0].tax_review_at_reversal],
      ['0.00', '40.00', body.reason, 'REVIEWED', 'REVIEWED']);
    assert.equal(is(await api('POST', `/api/forfeitures/${f.id}/reverse`, body, ownerToken), 200).money.forfeited, '0.00', 'said again: nothing more happens');
    is(await reverseKept(sale, f.id, {}), 409, 'ALREADY_REVERSED');
    assert.equal(await count('deposit_forfeiture_reversals', 'sale_id = $1', [sale.id]), 1);
    assert.equal(await count('deposit_forfeitures', 'sale_id = $1', [sale.id]), 1, 'the original record is kept');
    assert.equal(await count('payments', "sale_id = $1 AND kind = 'REFUND'", [sale.id]), 0, 'no money moved');
    assert.equal(await count('finance_entries'), 0, 'no tax or income entry was made');
    assert.ok((await actions(sale)).includes('DEPOSIT_KEPT_REVERSED'));
    await assert.rejects(q('DELETE FROM deposit_forfeiture_reversals'), /permanent record/);
    // On a held sale the same reversal puts the deposit back to normal, and the sale can be finished.
    const h = await held([custom('100.00')]);
    is(await owner('POST', `/api/sales/${h.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: custom work deposit' }), 200);
    await paid(h, { amount: '40.00' });
    const hk = is(await owner('POST', `/api/sales/${h.id}/forfeit`, { client_request_id: requestId(), amount: '40.00', reason: 'Synthetic: the customer withdrew', confirm: true }), 201);
    const restored = is(await reverseKept(h, hk.forfeitures[0].id, {}), 201);
    assert.deepEqual([restored.status, restored.money.forfeited, restored.money.to_collect], ['OPEN', '0.00', '67.00']);
  });

  it('a refund reference is recorded once: not twice against one payment, not on two sales, but shared across the payments of one sale for a split refund', async () => {
    const sale = await held([custom('100.00')]);
    const a = await paid(sale, { method: 'ZELLE', amount: '50.00', reference: reference() });
    const b = await paid(sale, { method: 'ZELLE', amount: '57.00', reference: reference() });
    is(await complete(sale), 200);
    is(await giveBack(sale, [{ line_id: sale.lines[0].id, quantity: 1 }]), 201);
    const ref = reference();
    const zelle = (payment, amount, extra = {}) => refundOf(payment, amount, { method: 'ZELLE', reference: ref, ...extra });
    is(await zelle(a, '20.00'), 201);
    // The same external refund, typed again under another request id: refused. Spaces and letter case make no difference.
    is(await zelle(a, '10.00'), 409, 'REFERENCE_USED');
    is(await zelle(a, '10.00', { reference: ` ${ref.toLowerCase()} ` }), 409, 'REFERENCE_USED');
    // One transfer that returned money for two payments of the same sale is a legitimate split.
    is(await zelle(b, '10.00'), 201);
    assert.equal(await count('payments', "sale_id = $1 AND kind = 'REFUND' AND status <> 'VOID'", [sale.id]), 2);
    // Another sale cannot claim it, with any request id.
    const otherZ = await held([custom('100.00')]);
    const zp = await paid(otherZ, { method: 'ZELLE', amount: otherZ.total, reference: reference() });
    is(await complete(otherZ), 200);
    is(await giveBack(otherZ, [{ line_id: otherZ.lines[0].id, quantity: 1 }]), 201);
    is(await refundOf(zp, '10.00', { method: 'ZELLE', reference: ref }), 409, 'REFERENCE_USED');
    assert.equal(await count('payments', "kind = 'REFUND' AND sale_id = $1", [otherZ.id]), 0);
    // Typed at the same moment under different request ids: one is recorded.
    const fresh = await held([custom('100.00')]);
    const fp = await paid(fresh, { method: 'ZELLE', amount: fresh.total, reference: reference() });
    is(await complete(fresh), 200);
    is(await giveBack(fresh, [{ line_id: fresh.lines[0].id, quantity: 1 }]), 201);
    const same = reference();
    const seen = (await read(fresh)).entry_count;
    const race = await Promise.all(Array.from({ length: 6 }, () => refundOf(fp, '10.00', { method: 'ZELLE', reference: same, entries_seen: seen })));
    assert.equal(race.filter((r) => r.status === 201).length, 1, race.map((r) => r.text.slice(0, 100)).join(' | '));
    assert.equal(await count('payments', "sale_id = $1 AND kind = 'REFUND'", [fresh.id]), 1);
    // The database refuses it too, whatever the application does.
    const raw = (saleId, paymentId) => q(`INSERT INTO payments (sale_id, kind, method, amount, status, reference, client_request_id, received_at, refunds_payment_id, refund_tax_amount, refund_reason, for_return, created_by)
                            VALUES ($1, 'REFUND', 'ZELLE', 1, 'RECORDED', $2, $3, now(), $4, 0, 'synthetic', true, 'x')`, [saleId, same, requestId(), paymentId]);
    await assert.rejects(raw(fresh.id, fp.id), /refund reference|uq_payments_refund_reference|already/i);
    await assert.rejects(raw(otherZ.id, zp.id), /refund reference|uq_payments_refund_reference|already/i);
  });

  it('money goes back the way it came; another way is the owner\'s recorded exception, and cash refunds are not counted as unmatched bank transactions', async () => {
    const sale = await held([custom('100.00')]);
    const zelle = await paid(sale, { method: 'ZELLE', amount: '50.00', reference: reference() });
    const cash = await paid(sale, { amount: '57.00' });
    is(await complete(sale), 200);
    is(await giveBack(sale, [{ line_id: sale.lines[0].id, quantity: 1 }]), 201);
    const mismatch = is(await refundOf(zelle, '50.00', { method: 'CASH' }), 409, 'METHOD_MISMATCH');
    assert.equal(mismatch.received_by, 'ZELLE');
    is(await refundOf(zelle, '50.00', { method: 'CASH', method_exception: 'no' }), 400);
    const ex = 'Synthetic: the customer closed the account and asked for cash';
    const viaCash = is(await refundOf(zelle, '50.00', { method: 'CASH', method_exception: ex }), 201);
    assert.deepEqual([viaCash.payments.at(-1).method, viaCash.payments.at(-1).refund_method_exception], ['CASH', ex]);
    // Cash by cash needs no exception and no reference.
    const done = is(await refundOf(cash, '57.00'), 201);
    assert.equal(done.payments.at(-1).refund_method_exception, null);
    // A transfer by the original method is the one the bank will show.
    const wire = await held([custom('100.00')]);
    const wp = await paid(wire, { method: 'ZELLE', amount: wire.total, reference: reference() });
    is(await complete(wire), 200);
    is(await giveBack(wire, [{ line_id: wire.lines[0].id, quantity: 1 }]), 201);
    const wr = is(await refundOf(wp, '107.00', { method: 'ZELLE', reference: reference(), refunded_date: today }), 201);
    const report = is(await owner('GET', `/api/admin/refunds/report?from=${today}&to=${today}`), 200);
    const mine = (view) => report.refunds.find((r) => r.id === view.payments.at(-1).id);
    assert.deepEqual([mine(done).bank_expected, mine(done).other_method], [false, false]);
    assert.deepEqual([mine(wr).bank_expected, mine(wr).bank_matched], [true, false]);
    assert.deepEqual([mine(viaCash).other_method, mine(viaCash).bank_expected, mine(viaCash).method_exception], [true, false, ex]);
    const t = report.totals;
    assert.ok(t.cash_refunds >= 2 && t.other_method_refunds >= 1, JSON.stringify(t));
    const unmatchedRows = report.refunds.filter((r) => r.bank_expected && !r.bank_matched).length;
    assert.equal(t.unmatched_to_bank, unmatchedRows, 'only transfers the bank should show are unmatched');
    assert.equal(t.bank_expected, t.matched_to_bank + t.unmatched_to_bank);
    assert.ok(report.refunds.filter((r) => r.method === 'CASH' && !r.method_exception).every((r) => r.bank_expected === false), 'a cash refund is never expected at the bank');
  });

  it('a refund voided because no money moved needs the owner, a confirmation and evidence; a reconciled refund cannot be voided; its receipt is kept but no longer for the customer', async () => {
    const { sale, payment } = await pieceSale();
    is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }]), 201);
    const done = is(await refundOf(payment, '50.00', { refunded_date: today }), 201);
    const entry = done.payments.at(-1);
    const receipt = (await receiptsOf(sale)).find((r) => r.kind === 'REFUND');
    assert.equal((await api('GET', `/api/receipts/${receipt.id}/pdf`)).status, 200);
    const stored1 = await stored(receipt.id);
    is(await voidRefund(entry, {}, staffToken), 403);
    is(await voidRefund(entry, { confirm_no_money_moved: undefined }), 400, 'CONFIRM_NO_MONEY_MOVED');
    is(await voidRefund(entry, { evidence: undefined }), 400, 'EVIDENCE_REQUIRED');
    is(await voidRefund(entry, { evidence: 'short' }), 400);
    is(await voidRefund(entry, { reason: undefined }), 400);
    // A refund the bank statement already shows is final: it cannot be voided.
    const bank = (await one("INSERT INTO bank_transactions (source, import_batch, row_hash, txn_date, amount, description, status, created_by) VALUES ('BANK', 'synthetic', $1, current_date, -50, 'Synthetic refund', 'MATCHED', 'owner') RETURNING id", [crypto.randomBytes(16).toString('hex')])).id;
    await q('UPDATE payments SET bank_transaction_id = $1 WHERE id = $2', [bank, entry.id]);
    is(await voidRefund(entry), 409, 'REFUND_RECONCILED');
    assert.equal((await one('SELECT status FROM payments WHERE id = $1', [entry.id])).status, 'VERIFIED');
    await q('UPDATE payments SET bank_transaction_id = NULL WHERE id = $1', [entry.id]);
    const voided = is(await voidRefund(entry), 200);
    const row = voided.payments.find((p) => p.id === entry.id);
    assert.deepEqual([row.status, row.void_reason, row.void_evidence], ['VOID', 'Synthetic: never sent', 'Synthetic: the statement shows nothing was sent']);
    assert.equal(is(await voidRefund(entry), 200).payments.find((p) => p.id === entry.id).status, 'VOID', 'said again: nothing more happens');
    assert.ok((await actions(sale)).some((a) => /VOID/.test(a)));
    // The receipt is kept exactly as it was, but it is not a receipt to give out any more.
    const kept = await stored(receipt.id);
    assert.deepEqual([kept.snapshot, kept.sha256, kept.receipt_number], [stored1.snapshot, stored1.sha256, stored1.receipt_number]);
    assert.equal((await receiptsOf(sale)).find((r) => r.id === receipt.id).not_current.reason, 'REFUND_VOIDED');
    assert.equal(is(await api('GET', `/api/receipts/${receipt.id}`), 200).not_current.reason, 'REFUND_VOIDED');
    is(await api('GET', `/api/receipts/${receipt.id}/pdf`), 409, 'NOT_CURRENT');
    is(await api('GET', `/api/receipts/${receipt.id}/pdf?audit=1`), 403);
    const audit = await owner('GET', `/api/receipts/${receipt.id}/pdf?audit=1`);
    assert.equal(audit.status, 200);
    assert.ok(audit.buffer.subarray(0, 5).toString() === '%PDF-');
    assert.ok(audit.buffer.equals(Buffer.from(stored1.pdf)), 'the original PDF is served as it was kept');
    is(await api('POST', `/api/receipts/${receipt.id}/email`, { client_request_id: requestId(), to: 'someone@example.invalid' }), 409, 'ENTRY_VOIDED');
  });

  it('a receipt that was replaced stays readable for audit but is not offered to the customer; it points at its replacement', async () => {
    const name = '李明 (Synthetic)';
    const { sale } = await completed([custom('100.00')], { customer: { name } });
    const [original] = await receiptsOf(sale);
    is(await api('POST', `/api/receipts/${original.id}/wording`, { wording: [{ original: name, english: 'Li Ming' }], confirmed: true }), 200);
    const fixed = is(await api('POST', `/api/receipts/${original.id}/correct`, { wording: [{ original: name, english: 'Lee Ming' }], confirmed: true, reason: 'Synthetic: the spelling was wrong' }, ownerToken), 201);
    const shown = is(await api('GET', `/api/receipts/${original.id}`), 200);
    assert.deepEqual([shown.not_current.reason, shown.not_current.replaced_by.number], ['REPLACED', fixed.number]);
    const refused = is(await api('GET', `/api/receipts/${original.id}/pdf`), 409, 'NOT_CURRENT');
    assert.equal(refused.replaced_by.number, fixed.number);
    is(await api('GET', `/api/receipts/${original.id}/pdf?audit=1`), 403);
    assert.equal((await owner('GET', `/api/receipts/${original.id}/pdf?audit=1`)).status, 200);
    assert.equal((await api('GET', `/api/receipts/${fixed.id}/pdf`)).status, 200, 'the replacement is the one to give out');
    assert.ok(!is(await api('GET', `/api/receipts/${fixed.id}`), 200).not_current);
  });

  it('the database keeps each return equal to its lines: too much is refused when the work is committed, and a line added later is refused at once', async () => {
    const sale = (await completed([custom('100.00'), custom('50.00')])).sale;
    const [first, second] = sale.lines.map((l) => l.id);
    const header = (c, goods, tax) => c.query(`INSERT INTO sale_returns (sale_id, client_request_id, request_hash, kind, returned_on, reason, goods_amount, tax_amount, refund_due, created_by)
      VALUES ($1, $2, 'h', 'RETURN', current_date, 'synthetic', $3, $4, $3::numeric + $4::numeric, 'x') RETURNING id`, [sale.id, requestId(), goods, tax]).then((r) => r.rows[0].id);
    const lineOfReturn = (c, id, line, goods, tax) => c.query('INSERT INTO sale_return_lines (return_id, sale_line_id, quantity, goods_amount, tax_amount) VALUES ($1, $2, 1, $3, $4)', [id, line, goods, tax]);
    // A header whose lines do not add up cannot be committed.
    let c = await db.connect();
    try {
      await c.query('BEGIN');
      const id = await header(c, '150.00', '10.50');
      await lineOfReturn(c, id, first, '100.00', '7.00');
      await assert.rejects(c.query('COMMIT'));
    } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
    assert.equal(await count('sale_returns', 'sale_id = $1', [sale.id]), 0);
    // A correct return commits.
    c = await db.connect();
    let id;
    try {
      await c.query('BEGIN');
      id = await header(c, '100.00', '7.00');
      await lineOfReturn(c, id, first, '100.00', '7.00');
      await c.query('COMMIT');
    } finally { c.release(); }
    assert.equal(await count('sale_return_lines', 'return_id = $1', [id]), 1);
    // A line added to it afterwards, in a later transaction, is refused as it is written (the sealing suite below adds the zero-value cases).
    c = await db.connect();
    try {
      await c.query('BEGIN');
      await assert.rejects(lineOfReturn(c, id, second, '50.00', '3.50'), /written with the return and cannot be added afterwards/);
    } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
    assert.equal(await count('sale_return_lines', 'return_id = $1', [id]), 1, 'the return still has only its own line');
    // Lines are never edited.
    await assert.rejects(q('UPDATE sale_return_lines SET quantity = 2 WHERE return_id = $1', [id]), /permanent record/);
    // Two returns of the same line at the same moment: one is recorded.
    const fresh = await completed([custom('33.33', { quantity: 3 })]);
    const line = lineOf(fresh.sale).id;
    const seen = (await read(fresh.sale)).entry_count;
    const race = await Promise.all(Array.from({ length: 4 }, () => api('POST', `/api/sales/${fresh.sale.id}/returns`, returnBody([{ line_id: line, quantity: 3 }], { entries_seen: seen }), ownerToken)));
    assert.equal(race.filter((r) => r.status === 201).length, 1);
    assert.equal(await count('sale_returns', 'sale_id = $1', [fresh.sale.id]), 1);
  });

  it('terms agreed before payment are kept: changing them needs the day the customer agreed, a new note and the owner\'s confirmation; they are never silently made non-refundable', async () => {
    const sale = await held([custom('100.00')]);
    const set = (terms, extra = {}) => owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms, note: 'Synthetic: told at the stand', ...extra });
    assert.equal(is(await set('REFUNDABLE'), 200).deposit_terms, 'REFUNDABLE');
    is(await set('REFUNDABLE'), 200);
    await paid(sale, { amount: '30.00' });
    // Silent conversion is refused, by the application and by the database.
    is(await set('NON_REFUNDABLE', { note: 'Synthetic: a different note' }), 409, 'AGREEMENT_REQUIRED');
    is(await set('NON_REFUNDABLE', { note: 'Synthetic: a different note', agreed_on: today }), 409, 'AGREEMENT_REQUIRED');
    is(await set('NON_REFUNDABLE', { note: 'Synthetic: a different note', confirm_customer_agreed: true }), 409, 'AGREEMENT_REQUIRED');
    is(await set('NON_REFUNDABLE', { agreed_on: today, confirm_customer_agreed: true }), 409, 'AGREEMENT_REQUIRED');
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NONE' }), 409, 'TERMS_NOT_REMOVED');
    await assert.rejects(q("UPDATE sales SET deposit_terms = 'NON_REFUNDABLE' WHERE id = $1", [sale.id]), /documented agreement/, 'the same note is not a new agreement');
    await assert.rejects(q("UPDATE sales SET deposit_terms = 'NON_REFUNDABLE', deposit_terms_note = 'sneaky', deposit_terms_agreed_on = NULL WHERE id = $1", [sale.id]), /documented agreement/);
    await assert.rejects(q('UPDATE sales SET deposit_terms = NULL WHERE id = $1', [sale.id]), /not removed/);
    assert.equal((await read(sale)).deposit_terms, 'REFUNDABLE');
    is(await api('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: agreed', agreed_on: today, confirm_customer_agreed: true }, staffToken), 403);
    const changed = is(await set('NON_REFUNDABLE', { note: 'Synthetic: the customer agreed by phone to a non-refundable deposit', agreed_on: today, confirm_customer_agreed: true, evidence: 'Synthetic: the customer’s message' }), 200);
    assert.deepEqual([changed.deposit_terms, changed.deposit_terms_agreed_on], ['NON_REFUNDABLE', today]);
    // The history: what it was, what it became, who agreed, when, and how much money was held.
    const history = changed.deposit_terms_history;
    assert.equal(history.length, 2, JSON.stringify(history));
    const last = history.at(-1);
    assert.deepEqual([last.before, last.after, last.agreed_on, last.money_held, last.by], ['REFUNDABLE', 'NON_REFUNDABLE', today, '30.00', OWNER.username]);
    // Terms first recorded after the money was taken do not stand as terms agreed before payment: keeping the deposit is the owner's exception.
    const late = await held([custom('100.00')]);
    await paid(late, { amount: '30.00' });
    is(await owner('POST', `/api/sales/${late.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: said later' }), 409, 'AGREEMENT_REQUIRED');
    is(await owner('POST', `/api/sales/${late.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: said later', agreed_on: today, confirm_customer_agreed: true, evidence: 'Synthetic: the customer’s message' }), 200);
    const ask = (extra) => ({ client_request_id: requestId(), amount: '30.00', reason: 'Synthetic: the customer withdrew', confirm: true, ...extra });
    is(await owner('POST', `/api/sales/${late.id}/forfeit`, ask({ override_terms: true })), 409, 'CUSTOMER_AGREEMENT_REQUIRED');
    is(await owner('POST', `/api/sales/${late.id}/forfeit`, ask({})), 409, 'TERMS_NOT_NON_REFUNDABLE');
    const kept = is(await owner('POST', `/api/sales/${late.id}/forfeit`, ask({ override_terms: true, customer_agreement: { agreed_on: today, channel: 'EMAIL', amount: '30.00', words: 'Synthetic: I agree that you keep this amount' } })), 201);
    assert.equal(kept.forfeitures[0].overrides_terms, true);
    // Once a deposit is kept the terms are fixed.
    is(await owner('POST', `/api/sales/${late.id}/deposit-terms`, { terms: 'REFUNDABLE', note: 'Synthetic: change', agreed_on: today, confirm_customer_agreed: true }), 409, 'DEPOSIT_KEPT');
    // No tax rule is applied on its own to a kept deposit.
    assert.equal(await count('finance_entries'), 0);
    assert.equal(kept.forfeitures[0].tax_review, 'PENDING');
  });

  it('a split-tender sale is refunded by each method with the tax adding up exactly; a sale not fully paid cannot be finished', async () => {
    const none = await held([custom('100.00')]);
    await paid(none, { amount: '10.00' });
    is(await complete(none), 409);
    const sale = await held([custom('100.00')]);
    const z = await paid(sale, { method: 'ZELLE', amount: '50.00', reference: reference() });
    const cash = await paid(sale, { amount: '57.00' });
    is(await complete(sale), 200);
    is(await giveBack(sale, [{ line_id: sale.lines[0].id, quantity: 1 }]), 201);
    const r1 = is(await refundOf(z, '50.00', { method: 'ZELLE', reference: reference() }), 201);
    assert.equal(r1.status, 'COMPLETED');
    const r2 = is(await refundOf(cash, '57.00'), 201);
    const taxes = r2.payments.filter((p) => p.kind === 'REFUND').map((p) => p.refund_tax_amount);
    assert.equal(taxes.length, 2);
    assert.equal(taxes.reduce((n, t) => n + Math.round(Number(t) * 100), 0), 700, 'the tax of the two refunds adds up to the tax charged');
    assert.deepEqual([r2.status, r2.money.tax_refunded, r2.money.owed_back], ['REFUNDED', '7.00', '0.00']);
  });

  it('tax follows the rate of the day of the sale; a deposit refunded before the sale was finished carries no tax; net figures add up', async () => {
    const place = await mkVenue();
    const sale = await held([custom('100.00')], {}, place);
    const deposit = await paid(sale, { method: 'ZELLE', amount: '30.00', reference: reference() });
    is(await refundOf(deposit, '30.00', { method: 'ZELLE', reference: reference(), reason: 'Synthetic: the customer changed their mind' }), 201);
    const full = await paid(sale, { amount: sale.total });
    is(await complete(sale), 200);
    // The rate goes up after the sale; the refund keeps the rate the customer paid.
    const tomorrow = (await one("SELECT ((now() AT TIME ZONE 'America/New_York')::date + 1)::text AS d")).d;
    is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, rateBody({ state_rate_percent: '8', local_rate_percent: '2', effective_from: tomorrow })), 201);
    const back = is(await giveBack(sale, [{ line_id: sale.lines[0].id, quantity: 1 }]), 201);
    assert.deepEqual([back.returns[0].tax_amount, back.returns[0].refund_due], ['7.00', '107.00']);
    const done = is(await refundOf(full, '107.00', { refunded_date: today }), 201);
    assert.deepEqual([done.status, done.money.tax_refunded, done.money.owed_back], ['REFUNDED', '7.00', '0.00']);
    // Net money: what came in less what went back; sales tax charged less sales tax refunded. Not a tax return.
    const report = is(await owner('GET', `/api/admin/refunds/report?from=${today}&to=${today}`), 200);
    const n = report.net;
    assert.equal((Number(n.money_received) - Number(n.money_returned)).toFixed(2), Number(n.net_money).toFixed(2));
    assert.equal((Number(n.sales_tax_charged) - Number(n.sales_tax_refunded)).toFixed(2), Number(n.net_sales_tax).toFixed(2));
    assert.ok(Number(n.money_returned) >= 137 && Number(n.sales_tax_refunded) >= 7, JSON.stringify(n));
  });

  // ─── POS-9 final corrective iteration ─────────────────────────────────────────────────────────────
  // Evidence for the owner's review: set POS_EVIDENCE_DIR to keep the PDFs these tests read (a folder outside Git; never needed to pass).
  const keepPdf = (name, buffer) => { if (process.env.POS_EVIDENCE_DIR) { fs.mkdirSync(process.env.POS_EVIDENCE_DIR, { recursive: true }); fs.writeFileSync(path.join(process.env.POS_EVIDENCE_DIR, name), buffer); } };
  const voidPay = (entry, extra = {}, token = ownerToken) => api('POST', `/api/payments/${entry.id}/void`, { reason: 'Synthetic: the money never arrived', evidence: 'Synthetic: the statement shows nothing received', confirm_no_money_moved: true, ...extra }, token);
  const paymentRow = (id) => one('SELECT status, void_reason, void_evidence, voided_by, bank_transaction_id FROM payments WHERE id = $1', [id]);
  const bankRow = async (amount) => (await one("INSERT INTO bank_transactions (source, import_batch, row_hash, txn_date, amount, description, status, created_by) VALUES ('BANK', 'synthetic', $1, current_date, $2, 'Synthetic line', 'MATCHED', 'owner') RETURNING id", [crypto.randomBytes(16).toString('hex'), amount])).id;
  // What a database client that bypasses the application can do, in one transaction that is committed (or refused) as a whole.
  async function inTransaction(work) {
    const c = await db.connect();
    try { await c.query('BEGIN'); await work(c); return await c.query('COMMIT'); } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
  }
  const voidSql = (c, id, kind = 'PAYMENT') => c.query("UPDATE payments SET status = 'VOID', voided_by = 'owner', voided_at = now(), void_reason = 'synthetic', void_evidence = 'synthetic evidence' WHERE id = $1 AND kind = $2", [id, kind]);

  it('a full refund entered by mistake is voided on evidence: the sale is completed again, the refund is owed once more, its receipt is not for the customer and the sale receipt stands', async () => {
    const { sale, payment } = await pieceSale();
    is(await giveBack(sale, [{ line_id: lineOf(sale).id, quantity: 1 }]), 201);
    const done = is(await refundOf(payment, '107.00', { refunded_date: today }), 201);
    assert.deepEqual(figures(done), ['REFUNDED', '107.00', '107.00', '0.00', '7.00', '0.00']);
    const entry = done.payments.at(-1);
    const refundReceipt = (await receiptsOf(sale)).find((r) => r.kind === 'REFUND');
    const saleReceipt = (await receiptsOf(sale)).find((r) => r.kind === 'SALE');
    const kept = await stored(refundReceipt.id);
    // Only the owner, who confirms that no money moved and gives the evidence; a reconciled refund stays.
    is(await voidRefund(entry, {}, staffToken), 403);
    is(await voidRefund(entry, { confirm_no_money_moved: undefined }), 400, 'CONFIRM_NO_MONEY_MOVED');
    is(await voidRefund(entry, { evidence: undefined }), 400, 'EVIDENCE_REQUIRED');
    await q('UPDATE payments SET bank_transaction_id = $1 WHERE id = $2', [await bankRow(-107), entry.id]);
    is(await voidRefund(entry), 409, 'REFUND_RECONCILED');
    assert.equal((await one('SELECT status FROM sales WHERE id = $1', [sale.id])).status, 'REFUNDED');
    await q('UPDATE payments SET bank_transaction_id = NULL WHERE id = $1', [entry.id]);
    // Said twice at the same moment: one correction.
    const both = await Promise.all([voidRefund(entry), voidRefund(entry)]);
    assert.deepEqual(both.map((r) => r.status), [200, 200]);
    const back = await read(sale);
    assert.deepEqual(figures(back), ['COMPLETED', '107.00', '0.00', '107.00', '0.00', '107.00']);
    assert.equal(back.payments.find((p) => p.id === entry.id).status, 'VOID');
    assert.equal(lineOf(back) === undefined || lineOf(back).returned_quantity === 1, true, 'the return still stands');
    assert.equal(await count('sale_returns', 'sale_id = $1', [sale.id]), 1);
    assert.equal(await count('sales_audit', "sale_id = $1 AND action = 'SALE_REFUND_CORRECTED'", [sale.id]), 1);
    const names = await actions(sale);
    assert.ok(names.includes('SALE_REFUNDED') && names.includes('SALE_REFUND_CORRECTED'), names.join());
    // The receipt of the refund that never happened is kept as issued but is not for the customer; the sale receipt stands.
    const after = await receiptsOf(sale);
    assert.equal(after.find((r) => r.id === refundReceipt.id).not_current.reason, 'REFUND_VOIDED');
    assert.equal(after.find((r) => r.id === saleReceipt.id).not_current, null);
    assert.deepEqual([(await stored(refundReceipt.id)).sha256, (await stored(refundReceipt.id)).snapshot], [kept.sha256, kept.snapshot]);
    is(await api('GET', `/api/receipts/${refundReceipt.id}/pdf`), 409, 'NOT_CURRENT');
    const refundAudit = await owner('GET', `/api/receipts/${refundReceipt.id}/pdf?audit=1`);
    assert.ok(refundAudit.status === 200 && refundAudit.buffer.equals(Buffer.from(kept.pdf)), 'the original refund receipt is kept as it was issued');
    keepPdf('1_refund-receipt-of-a-voided-refund_original-kept-NOT-FOR-CUSTOMER.pdf', refundAudit.buffer);
    keepPdf('2_sale-receipt-after-the-refund-was-voided_still-valid.pdf', (await owner('GET', `/api/receipts/${saleReceipt.id}/pdf`)).buffer);
    // The refund is owed again and goes back once, with its own receipt.
    const again = is(await refundOf(payment, '107.00', { refunded_date: today }), 201);
    assert.deepEqual(figures(again), ['REFUNDED', '107.00', '107.00', '0.00', '7.00', '0.00']);
    const refunds = (await receiptsOf(sale)).filter((r) => r.kind === 'REFUND');
    assert.equal(refunds.length, 2);
    assert.equal(refunds.filter((r) => !r.not_current).length, 1, 'only the second refund receipt is for the customer');

    // A sale refunded in two parts: the first part is the one entered by mistake.
    const split = await held([custom('100.00')]);
    const z = await paid(split, { method: 'ZELLE', amount: '50.00', reference: reference() });
    const cash = await paid(split, { amount: '57.00' });
    is(await complete(split), 200);
    is(await giveBack(split, [{ line_id: split.lines[0].id, quantity: 1 }]), 201);
    const r1 = is(await refundOf(z, '50.00', { method: 'ZELLE', reference: reference() }), 201);
    const r2 = is(await refundOf(cash, '57.00'), 201);
    assert.equal(r2.status, 'REFUNDED');
    const fixed = is(await voidRefund(r1.payments.find((p) => p.kind === 'REFUND')), 200);
    assert.deepEqual([fixed.status, fixed.money.refund_still_owed, fixed.money.refunded_for_returns], ['COMPLETED', '50.00', '57.00']);
    const rest = is(await refundOf(z, '50.00', { method: 'ZELLE', reference: reference() }), 201);
    assert.deepEqual([rest.status, rest.money.tax_refunded, rest.money.refund_still_owed], ['REFUNDED', '7.00', '0.00']);

    // The database itself: a refund of a refunded sale cannot be voided and left refunded, nor the sale completed while fully refunded.
    const solid = await pieceSale();
    is(await giveBack(solid.sale, [{ line_id: lineOf(solid.sale).id, quantity: 1 }]), 201);
    const full = is(await refundOf(solid.payment, '107.00', { refunded_date: today }), 201);
    const row = full.payments.at(-1);
    await assert.rejects(inTransaction((c) => voidSql(c, row.id, 'REFUND')), /refunded sale stays fully refunded/);
    await assert.rejects(q("UPDATE sales SET status = 'COMPLETED' WHERE id = $1", [solid.sale.id]), /still fully refunded/);
    assert.equal((await one('SELECT status FROM sales WHERE id = $1', [solid.sale.id])).status, 'REFUNDED');
    // Voided and completed again in one transaction is what the application does, and it is accepted.
    await inTransaction(async (c) => { await voidSql(c, row.id, 'REFUND'); await c.query("UPDATE sales SET status = 'COMPLETED', version = version + 1 WHERE id = $1", [solid.sale.id]); });
    assert.equal((await one('SELECT status FROM sales WHERE id = $1', [solid.sale.id])).status, 'COMPLETED');
    // The payments of a refunded sale themselves are not voided: their money was received and went back.
    is(await voidPay(payment), 409, 'SALE_REFUNDED');
  });

  it('a payment entered by mistake on a completed sale is voided on evidence: the sale is held again and unpaid, its piece held for it, and a payment that moved is never voided', async () => {
    const unit = await mkUnit('100.00');
    const sale = await held([{ line_type: 'UNIT', physical_inventory_id: unit }]);
    const zelle = await paid(sale, { method: 'ZELLE', amount: '57.00', reference: reference() });
    const cash = await paid(sale, { amount: '50.00' });
    is(await complete(sale), 200);
    assert.equal(await unitStatus(unit), 'SOLD');
    const receipt = (await receiptsOf(sale)).find((r) => r.kind === 'SALE');
    assert.equal(receipt.not_current, null);
    assert.equal((await api('GET', `/api/receipts/${receipt.id}/pdf`)).status, 200);
    const stored1 = await stored(receipt.id);
    // Only the owner, with a confirmation and the evidence; money the bank shows is final.
    is(await voidPay(zelle, {}, staffToken), 403);
    is(await voidPay(zelle, { confirm_no_money_moved: undefined }), 400, 'CONFIRM_NO_MONEY_MOVED');
    is(await voidPay(zelle, { evidence: undefined }), 400, 'EVIDENCE_REQUIRED');
    is(await voidPay(zelle, { evidence: 'short' }), 400);
    is(await voidPay(zelle, { reason: undefined }), 400);
    await q('UPDATE payments SET bank_transaction_id = $1 WHERE id = $2', [await bankRow(57), zelle.id]);
    is(await voidPay(zelle), 409, 'PAYMENT_RECONCILED');
    await q('UPDATE payments SET bank_transaction_id = NULL WHERE id = $1', [zelle.id]);
    // The database refuses to leave a completed sale unpaid: a void that does not reopen the sale cannot be committed.
    await assert.rejects(inTransaction((c) => voidSql(c, zelle.id)), /completed sale stays fully paid/);
    await assert.rejects(inTransaction((c) => c.query("UPDATE payments SET status = 'VOID', voided_by = 'owner', voided_at = now(), void_reason = 'synthetic' WHERE id = $1", [zelle.id])), /evidence that no money moved/);
    assert.equal((await paymentRow(zelle.id)).status, 'VERIFIED');
    // The correction.
    const fixed = is(await voidPay(zelle), 200);
    assert.deepEqual([fixed.status, fixed.payment_state, fixed.money.to_collect, fixed.money.balance_due, fixed.completed_at, fixed.sale_date], ['OPEN', 'PARTIALLY_PAID', '57.00', '57.00', null, today]);
    assert.equal(await unitStatus(unit), 'RESERVED');
    assert.deepEqual((await movementsOf(unit)).slice(-2), ['SOLD', 'RESERVED']);
    const voided = fixed.payments.find((p) => p.id === zelle.id);
    assert.deepEqual([voided.status, voided.void_reason, voided.void_evidence], ['VOID', 'Synthetic: the money never arrived', 'Synthetic: the statement shows nothing received']);
    assert.equal(fixed.payments.find((p) => p.id === cash.id).status, 'VERIFIED', 'money that did arrive stays recorded');
    // It is not paid, so it cannot be finished; the receipt that showed the payment is kept but is not for the customer.
    is(await complete(sale), 409, 'PAYMENT_INCOMPLETE');
    assert.equal((await receiptsOf(sale)).find((r) => r.id === receipt.id).not_current.reason, 'PAYMENT_VOIDED');
    is(await api('GET', `/api/receipts/${receipt.id}/pdf`), 409, 'NOT_CURRENT');
    is(await api('POST', `/api/receipts/${receipt.id}/email`, { client_request_id: requestId(), to: 'someone@example.invalid' }), 409, 'ENTRY_VOIDED');
    const audit = await owner('GET', `/api/receipts/${receipt.id}/pdf?audit=1`);
    assert.ok(audit.status === 200 && audit.buffer.equals(Buffer.from(stored1.pdf)), 'the original PDF is kept as it was issued');
    keepPdf('3_sale-receipt-of-a-voided-payment_original-kept-NOT-FOR-CUSTOMER.pdf', audit.buffer);
    assert.deepEqual([(await stored(receipt.id)).sha256, (await stored(receipt.id)).snapshot], [stored1.sha256, stored1.snapshot]);
    const names = await actions(sale);
    assert.ok(names.includes('PAYMENT_VOIDED') && names.includes('SALE_REOPENED'), names.join());
    // Said again: nothing more happens.
    assert.equal(is(await voidPay(zelle), 200).status, 'OPEN');
    assert.equal(await count('sales_audit', "sale_id = $1 AND action = 'SALE_REOPENED'", [sale.id]), 1);
    // The right payment arrives; the sale is finished again with a receipt of its own.
    await paid(sale, { method: 'ZELLE', amount: '57.00', reference: reference() });
    const again = is(await complete(sale), 200);
    assert.deepEqual([again.status, again.payment_state], ['COMPLETED', 'PAID']);
    assert.equal(await unitStatus(unit), 'SOLD');
    const receipts = await receiptsOf(sale);
    const current = receipts.filter((r) => r.kind === 'SALE' && !r.not_current);
    assert.equal(current.length, 1);
    assert.notEqual(current[0].id, receipt.id);
    assert.equal(receipts.find((r) => r.id === receipt.id).not_current.reason, 'PAYMENT_VOIDED');
    keepPdf('4_new-sale-receipt-after-the-sale-was-paid-and-finished-again_valid.pdf', (await api('GET', `/api/receipts/${current[0].id}/pdf`)).buffer);

    // Two entries voided at the same moment, or one voided twice: the sale is reopened once, its piece held once.
    const u2 = await mkUnit('100.00');
    const s2 = await held([{ line_type: 'UNIT', physical_inventory_id: u2 }]);
    const a = await paid(s2, { method: 'ZELLE', amount: '57.00', reference: reference() });
    const b = await paid(s2, { amount: '50.00' });
    is(await complete(s2), 200);
    const race = await Promise.all([voidPay(a), voidPay(a), voidPay(b)]);
    assert.ok(race.every((r) => r.status === 200), race.map((r) => `${r.status} ${r.text.slice(0, 200)}`).join(' | '));
    const left = await read(s2);
    assert.deepEqual([left.status, left.money.to_collect, left.payments.filter((p) => p.status === 'VOID').length], ['OPEN', '107.00', 2]);
    assert.equal(await unitStatus(u2), 'RESERVED');
    assert.equal((await movementsOf(u2)).filter((m) => m === 'RESERVED').length, 2, 'held once when the sale was made, once when it was reopened');
    assert.equal(await count('sales_audit', "sale_id = $1 AND action = 'SALE_REOPENED'", [s2.id]), 1);

    // Refused, with nothing changed: returns on the sale; a piece that is no longer sold; a refunded sale.
    const withReturn = await pieceSale();
    is(await giveBack(withReturn.sale, [{ line_id: lineOf(withReturn.sale).id, quantity: 1 }]), 201);
    is(await voidPay(withReturn.payment), 409, 'RETURNS_RECORDED');
    assert.equal((await paymentRow(withReturn.payment.id)).status, 'VERIFIED');
    const moved = await pieceSale();
    await inTransaction(async (c) => { await c.query("SET LOCAL pos.write = 'on'"); await c.query("UPDATE physical_inventory SET status = 'DAMAGED' WHERE id = $1", [moved.unit]); });
    is(await voidPay(moved.payment), 409, 'PIECE_MOVED');
    assert.deepEqual([(await read(moved.sale)).status, (await paymentRow(moved.payment.id)).status, await unitStatus(moved.unit)], ['COMPLETED', 'VERIFIED', 'DAMAGED']);
    // The database: a completed sale is reopened only when it really is unpaid and has no returns.
    await assert.rejects(q("UPDATE sales SET status = 'OPEN', completed_at = NULL, completed_by = NULL, reopened_at = now() WHERE id = $1", [moved.sale.id]), /fully paid is not reopened/);
  });

  it('a reopened sale keeps its date and tax: completing it again moves nothing between periods, and until then the report says it is missing', async () => {
    const place = await mkVenue();
    const unit = await mkUnit('100.00');
    const sale = await held([{ line_type: 'UNIT', physical_inventory_id: unit }], {}, place);
    const wrong = await paid(sale, { amount: '107.00' });
    is(await complete(sale), 200);
    // Make it a sale of an earlier period (only possible here by switching the guard off in the scratch database).
    const day = '2026-01-15';
    await q('ALTER TABLE sales DISABLE TRIGGER trg_pos01_guard_sale');
    try { await q('UPDATE sales SET sale_date = $2 WHERE id = $1', [sale.id, day]); } finally { await q('ALTER TABLE sales ENABLE TRIGGER trg_pos01_guard_sale'); }
    const report = async (from = day, to = day) => is(await owner('GET', `/api/admin/refunds/report?from=${from}&to=${to}`), 200);
    const before = await report();
    assert.deepEqual([before.net.sales, before.net.sales_total, before.net.sales_tax_charged], [1, '107.00', '7.00']);
    const todayBefore = (await report(today, today)).net.sales;
    // The rate changes before the correction is finished; the sale was already made at the old one.
    const tomorrow = (await one("SELECT ((now() AT TIME ZONE 'America/New_York')::date + 1)::text AS d")).d;
    is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, rateBody({ state_rate_percent: '8', local_rate_percent: '2', effective_from: tomorrow })), 201);
    const open = is(await voidPay(wrong), 200);
    assert.deepEqual([open.status, open.sale_date, open.tax_total, open.total, open.tax_rate_changed, !!open.reopened_at], ['OPEN', day, '7.00', '107.00', false, true]);
    const meanwhile = await report();
    assert.deepEqual([meanwhile.net.sales, meanwhile.reopened_sales.map((x) => [x.sale_id, x.status, x.sale_date, x.tax_total])], [0, [[sale.id, 'OPEN', day, '7.00']]]);
    is(await owner('POST', `/api/sales/${sale.id}/reprice`, { preview: true }), 409, 'REOPENED_SALE');
    await assert.rejects(q('UPDATE sales SET sale_date = current_date WHERE id = $1', [sale.id]), /keeps its original date and figures/);
    await assert.rejects(q('UPDATE sales SET reopened_at = NULL WHERE id = $1', [sale.id]), /was reopened is not changed/);
    await assert.rejects(inTransaction(async (c) => { await c.query("SET LOCAL pos.reprice = 'on'"); await c.query('UPDATE sales SET state_rate = 0.08 WHERE id = $1', [sale.id]); }), /keeps its original date and figures|tax rate in force/);
    await paid(sale, { amount: '107.00' });
    const again = is(await complete(sale), 200);
    assert.deepEqual([again.status, again.sale_date, again.tax_total, again.total], ['COMPLETED', day, '7.00', '107.00']);
    const after = await report();
    assert.deepEqual([after.net.sales, after.net.sales_total, after.net.sales_tax_charged], [1, '107.00', '7.00']);
    assert.equal((await report(today, today)).net.sales, todayBefore, 'nothing moved into the day of the correction');
    const kept = await one("SELECT details FROM sales_audit WHERE sale_id = $1 AND action = 'SALE_REOPENED'", [sale.id]);
    assert.equal(kept.details.original.sale_date, day);
  });

  it('a reopened sale does not release its artwork until the owner confirms it is back, and then it waits for inspection', async () => {
    const unit = await mkUnit('100.00');
    const sale = await held([{ line_type: 'UNIT', physical_inventory_id: unit }]);
    const wrong = await paid(sale, { amount: '107.00' });
    is(await complete(sale), 200);
    is(await voidPay(wrong), 200);
    const cancel = (body, token = ownerToken) => api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'Synthetic: the customer did not pay', ...body }, token);
    const back = { confirm_pieces_recovered: true, recovery_note: 'Synthetic: brought back to the studio today' };
    is(await cancel({}, staffToken), 403, 'OWNER_ONLY');
    is(await cancel(back, staffToken), 403, 'OWNER_ONLY');
    is(await cancel({}), 400, 'CONFIRM_PIECES_RECOVERED');
    is(await cancel({ confirm_pieces_recovered: true }), 400, 'RECOVERY_NOTE_REQUIRED');
    assert.equal(await unitStatus(unit), 'RESERVED');
    // Direct SQL: not without the confirmation, and never straight back into stock.
    const release = (c) => c.query('UPDATE sale_lines SET active = false WHERE sale_id = $1', [sale.id]);
    const close = (c, extra) => c.query(`UPDATE sales SET status = 'CANCELLED', cancelled_by = 'x', cancelled_at = now(), cancel_reason = 'synthetic'${extra} WHERE id = $1`, [sale.id]);
    await assert.rejects(inTransaction(async (c) => { await release(c); await close(c, ''); }), /confirmed to be back/);
    await assert.rejects(inTransaction(async (c) => {
      await release(c);
      await c.query("SET LOCAL pos.write = 'on'");
      await c.query("UPDATE physical_inventory SET status = 'AVAILABLE' WHERE id = $1", [unit]);
      await close(c, ", recovery_confirmed_by = 'x', recovery_note = 'synthetic note'");
    }), /wait for inspection/);
    assert.equal((await read(sale)).status, 'OPEN');
    const gone = is(await cancel(back), 200);
    assert.deepEqual([gone.status, gone.recovery_note, gone.recovery_confirmed_by], ['CANCELLED', back.recovery_note, OWNER.username]);
    assert.equal(await unitStatus(unit), 'INSPECTION_REQUIRED');
    assert.equal((await movementsOf(unit)).at(-1), 'RETURNED');
    assert.equal(await count('payments', "sale_id = $1 AND kind = 'REFUND'", [sale.id]), 0, 'no refund is invented to correct the record');
    assert.equal(is(await cancel(back), 200).status, 'CANCELLED', 'said again: nothing more happens');
  });

  it('erroneous returns are reversed to SOLD and never to AVAILABLE; pieces that moved on legitimately are left exactly where they are', async () => {
    const first = await mkUnit('100.00');
    const second = await mkUnit('100.00');
    const made = await completed([{ line_type: 'UNIT', physical_inventory_id: first }, { line_type: 'UNIT', physical_inventory_id: second }]);
    const sale = made.sale;
    const lineFor = (unit) => sale.lines.find((l) => l.physical_inventory_id === unit);
    const ret = is(await giveBack(sale, [{ line_id: lineFor(first).id, quantity: 1 }]), 201);
    assert.deepEqual([await unitStatus(first), await unitStatus(second)], ['INSPECTION_REQUIRED', 'SOLD']);
    const done = is(await reverseReturn(sale, ret.returns[0].id, {}), 201);
    assert.deepEqual([await unitStatus(first), await unitStatus(second)], ['SOLD', 'SOLD'], 'back to sold, and nothing else touched');
    assert.deepEqual(done.returns[0].units_restored, [first]);
    const movements = await movementsOf(first);
    assert.deepEqual(movements.slice(-3), ['SOLD', 'RETURNED', 'ADJUSTED']);
    assert.ok(!movements.slice(-3).some((m) => /RELEASED|AVAILABLE/.test(m)), 'it was never released into stock');
    assert.equal((await movementsOf(second)).at(-1), 'SOLD');
    // At no point was the piece on offer for sale.
    const offered = is(await api('GET', `/api/sales/catalogue?q=${first}`), 200).artworks.flatMap((a) => a.units.map((u) => u.id));
    assert.ok(!offered.includes(first));
    assert.equal(await count('physical_inventory', "id = $1 AND status = 'AVAILABLE'", [first]), 0);
    // A piece inspected and made available afterwards (not sold again) is not taken back from stock.
    const third = await mkUnit('100.00');
    const other = await completed([{ line_type: 'UNIT', physical_inventory_id: third }]);
    const back = is(await giveBack(other.sale, [{ line_id: lineOf(other.sale).id, quantity: 1 }]), 201);
    const set = (status, notes) => owner('PATCH', `/api/admin/physical-inventory/${third}/status`, { status, condition_notes: notes });
    is(await set('INSPECTED', 'Synthetic: no damage found after the return'), 200);
    is(await set('AVAILABLE'), 200);
    const before = (await movementsOf(third)).length;
    const left = is(await reverseReturn(other.sale, back.returns[0].id, {}), 201);
    assert.deepEqual([left.returns[0].units_restored, left.returns[0].units_not_restored], [[], [third]]);
    assert.equal(await unitStatus(third), 'AVAILABLE', 'its later movement stands');
    assert.equal((await movementsOf(third)).length, before, 'and is not moved again');
  });

  it('the lines of a return are sealed when the return is written: a line added afterwards is refused at once, even one worth nothing, from any connection', async () => {
    const sale = (await completed([custom('100.00'), custom('50.00')])).sale;
    const [first, second] = sale.lines.map((l) => l.id);
    const header = (c, goods, tax) => c.query(`INSERT INTO sale_returns (sale_id, client_request_id, request_hash, kind, returned_on, reason, goods_amount, tax_amount, refund_due, created_by)
      VALUES ($1, $2, 'h', 'RETURN', current_date, 'synthetic', $3, $4, $3::numeric + $4::numeric, 'x') RETURNING id`, [sale.id, requestId(), goods, tax]).then((r) => r.rows[0].id);
    const lineOfReturn = (c, id, line, goods, tax, quantity = 1) => c.query('INSERT INTO sale_return_lines (return_id, sale_line_id, quantity, goods_amount, tax_amount) VALUES ($1, $2, $3, $4, $5)', [id, line, quantity, goods, tax]);
    let id;
    await inTransaction(async (c) => { id = await header(c, '100.00', '7.00'); await lineOfReturn(c, id, first, '100.00', '7.00'); });
    assert.equal(await count('sale_return_lines', 'return_id = $1', [id]), 1);
    // After the return is committed: a line with money, a line worth nothing, a repeat of its own line. Each is refused as it is written.
    for (const [line, goods, tax, what] of [[second, '50.00', '3.50', 'a line with money'], [second, '0.00', '0.00', 'a line worth nothing'], [first, '0.00', '0.00', 'its own line again']]) {
      const c = await db.connect();
      try {
        await c.query('BEGIN');
        await assert.rejects(lineOfReturn(c, id, line, goods, tax), /written with the return and cannot be added afterwards/, what);
      } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
    }
    // Two connections at once, nothing committed by either.
    const attempts = await Promise.allSettled([0, 1].map(() => inTransaction((c) => lineOfReturn(c, id, second, '0.00', '0.00'))));
    assert.ok(attempts.every((r) => r.status === 'rejected'));
    assert.equal(await count('sale_return_lines', 'return_id = $1', [id]), 1, 'the return still has only its own line');
    // Written together, a return with a worthless extra line for a piece that cost money is still refused: a last piece returns the rest of its price.
    const fresh = (await completed([custom('100.00'), custom('50.00')])).sale;
    await assert.rejects(inTransaction(async (c) => {
      const h = (await c.query(`INSERT INTO sale_returns (sale_id, client_request_id, request_hash, kind, returned_on, reason, goods_amount, tax_amount, refund_due, created_by)
        VALUES ($1, $2, 'h', 'RETURN', current_date, 'synthetic', 100, 7, 107, 'x') RETURNING id`, [fresh.id, requestId()])).rows[0].id;
      await lineOfReturn(c, h, fresh.lines[0].id, '100.00', '7.00');
      await lineOfReturn(c, h, fresh.lines[1].id, '0.00', '0.00');
    }), /rest of the price and tax/);
    // The application writes the return and its lines in one transaction, and still can.
    const made = is(await giveBack(sale, [{ line_id: second, quantity: 1 }]), 201);
    assert.equal(made.returns.at(-1).lines.length, 1);
  });

  it('keeping part of a deposit lets the rest go back to the customer, and the sale is then cancelled with its pieces released', async () => {
    const unit = await mkUnit('100.00');
    const sale = await held([{ line_type: 'UNIT', physical_inventory_id: unit }]);
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: custom work deposit' }), 200);
    const deposit = await paid(sale, { amount: '50.00' });
    const kept = is(await owner('POST', `/api/sales/${sale.id}/forfeit`, { client_request_id: requestId(), amount: '20.00', reason: 'Synthetic: the customer withdrew; part kept', confirm: true }), 201);
    assert.deepEqual([kept.money.forfeited, kept.money.kept_to_return, kept.money.to_collect, kept.money.owed_back], ['20.00', '30.00', '0.00', '0.00']);
    assert.equal(is(await api('GET', '/api/sales/unfinished'), 200).sales.find((s) => s.id === sale.id).next_step, 'RETURN_MONEY');
    is(await payOf(sale, { amount: '10.00' }), 409, 'DEPOSIT_KEPT');
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'Synthetic: too early' }), 409, 'PAYMENTS_HELD');
    // Only what was not kept can go back; a non-refundable deposit goes back only as the owner's recorded decision.
    is(await refundOf(deposit, '30.01', { override_non_refundable: true }), 409, 'REFUND_TOO_LARGE');
    is(await refundOf(deposit, '30.00'), 409, 'NON_REFUNDABLE_DEPOSIT');
    const sent = is(await refundOf(deposit, '30.00', { override_non_refundable: true }), 201);
    assert.deepEqual([sent.status, sent.money.forfeited, sent.money.kept_to_return, sent.money.owed_back], ['OPEN', '20.00', '0.00', '0.00']);
    assert.equal(is(await api('GET', '/api/sales/unfinished'), 200).sales.find((s) => s.id === sale.id).next_step, 'CANCEL_KEPT_DEPOSIT');
    await assert.rejects(q("UPDATE sales SET status = 'CANCELLED', cancelled_at = now(), cancelled_by = 'x', cancel_reason = 'synthetic' WHERE id = $1", [sale.id]), /release the lines/);
    const gone = is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'Synthetic: the deposit was part kept, the rest returned' }), 200);
    assert.deepEqual([gone.status, gone.money.forfeited, gone.money.owed_back, gone.money.kept_to_return], ['CANCELLED', '20.00', '0.00', '0.00']);
    assert.equal(await unitStatus(unit), 'AVAILABLE', 'cancelling releases the piece');
    assert.equal(await count('payments', "sale_id = $1 AND kind = 'REFUND' AND status = 'VERIFIED'", [sale.id]), 1);
    // If the kept part was a mistake, reversing it puts the 20.00 back in the customer's name, to be returned.
    const f = gone.forfeitures[0];
    const undone = is(await reverseKept(sale, f.id, {}), 201);
    assert.deepEqual([undone.money.forfeited, undone.money.owed_back], ['0.00', '20.00']);
    const rest = is(await refundOf(deposit, '20.00', { override_non_refundable: true }), 201);
    assert.deepEqual([rest.money.owed_back, rest.status], ['0.00', 'CANCELLED']);
  });

  it('reversing a kept deposit whose tax had been reviewed flags the tax adjustment for the owner to review again; it is recorded once and nothing is calculated', async () => {
    const pending = async () => is(await owner('GET', `/api/admin/refunds/report?from=${today}&to=${today}`), 200).totals.tax_adjustment_reviews_pending;
    const keep = async (reviewed) => {
      const sale = await held([custom('100.00')]);
      is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: custom work deposit' }), 200);
      await paid(sale, { amount: '40.00' });
      const k = is(await owner('POST', `/api/sales/${sale.id}/forfeit`, { client_request_id: requestId(), amount: '40.00', reason: 'Synthetic: the customer withdrew', confirm: true }), 201);
      if (reviewed) is(await owner('POST', `/api/admin/forfeitures/${k.forfeitures[0].id}/tax-review`, { note: 'Synthetic: kept as income; no tax change made', tax_adjustment: '2.80' }), 200);
      return { sale, id: k.forfeitures[0].id };
    };
    const before = await pending();
    // Tax never reviewed: nothing to adjust, nothing flagged.
    const plain = await keep(false);
    const unflagged = is(await reverseKept(plain.sale, plain.id, {}), 201);
    assert.equal(unflagged.forfeitures[0].tax_adjustment_review, null);
    assert.equal(await pending(), before);
    is(await owner('POST', `/api/admin/forfeiture-reversals/${unflagged.forfeitures[0].reversal_id}/tax-review`, { note: 'Synthetic: nothing' }), 409, 'NO_TAX_REVIEW_NEEDED');
    // Tax reviewed, then the deposit is found not to have been kept: flagged until the owner records the review.
    const reviewed = await keep(true);
    const flagged = is(await reverseKept(reviewed.sale, reviewed.id, {}), 201);
    const reversal = flagged.forfeitures[0];
    assert.deepEqual([reversal.tax_adjustment_review, reversal.tax_review, reversal.tax_adjustment], ['PENDING', 'REVIEWED', '2.80']);
    assert.equal(await pending(), before + 1);
    assert.ok((await actions(reviewed.sale)).includes('DEPOSIT_KEPT_REVERSED'));
    assert.equal(await count('finance_entries'), 0, 'no tax or income entry was made by the reversal');
    const review = (extra = {}) => owner('POST', `/api/admin/forfeiture-reversals/${reversal.reversal_id}/tax-review`, { note: 'Synthetic: the 2.80 adjustment is withdrawn; checked with the accountant', tax_adjustment: '0.00', ...extra });
    is(await api('POST', `/api/admin/forfeiture-reversals/${reversal.reversal_id}/tax-review`, { note: 'Synthetic: staff' }, staffToken), 403);
    is(await review({ note: '' }), 400);
    is(await review({ tax_adjustment: '-1' }), 400);
    const done = is(await review(), 200);
    assert.deepEqual([done.forfeitures[0].tax_adjustment_review, done.forfeitures[0].reversal_tax_adjustment, done.forfeitures[0].reversal_tax_reviewed_by], ['REVIEWED', '0.00', OWNER.username]);
    assert.equal(await pending(), before);
    assert.equal(is(await review(), 200).forfeitures[0].tax_adjustment_review, 'REVIEWED', 'said again: nothing more happens');
    is(await review({ note: 'Synthetic: a different decision' }), 409, 'ALREADY_REVIEWED');
    assert.equal(await count('deposit_reversal_tax_reviews', 'sale_id = $1', [reviewed.sale.id]), 1);
    assert.equal(await count('deposit_forfeitures', 'sale_id = $1', [reviewed.sale.id]), 1, 'the original record and its own review are kept');
    assert.ok((await actions(reviewed.sale)).includes('DEPOSIT_REVERSAL_TAX_REVIEWED'));
    // The database: only for a reversal of a reviewed deposit, once, and never changed.
    await assert.rejects(q("INSERT INTO deposit_reversal_tax_reviews (reversal_id, sale_id, note, reviewed_by) VALUES ($1, $2, 'x', 'x')", [unflagged.forfeitures[0].reversal_id, plain.sale.id]), /only a reversed deposit whose tax had been reviewed/);
    await assert.rejects(q("INSERT INTO deposit_reversal_tax_reviews (reversal_id, sale_id, note, reviewed_by) VALUES ($1, $2, 'x', 'x')", [reversal.reversal_id, reviewed.sale.id]), /duplicate|unique/);
    await assert.rejects(q("UPDATE deposit_reversal_tax_reviews SET note = 'changed'"), /permanent record/);
    await assert.rejects(q('DELETE FROM deposit_reversal_tax_reviews'), /permanent record/);
  });

  it('money a deposit was kept from is not voided; a voided payment withdraws the deposit receipt too; held surplus needs evidence', async () => {
    const voidIt = (entry, body = {}) => owner('POST', `/api/payments/${entry.id}/void`, { reason: 'Synthetic: entered by mistake', ...body });
    const proof = { evidence: 'Synthetic: the statement shows nothing received', confirm_no_money_moved: true };
    // A part payment with its receipt: voided as never received, the receipt is not for the customer and is not cited again.
    const sale = await held();
    const money_ = await paid(sale, { method: 'ZELLE', amount: '40.00', reference: reference() });
    const slip = is(await api('POST', `/api/sales/${sale.id}/receipts`, {}), 201);
    assert.equal(slip.kind, 'DEPOSIT');
    // While a deposit is kept from that money, in the application and in the database, it cannot be voided.
    const kept = is(await owner('POST', `/api/sales/${sale.id}/forfeit`, { client_request_id: requestId(), amount: '40.00', reason: 'Synthetic: the customer withdrew', confirm: true, override_terms: true, customer_agreement: { agreed_on: today, channel: 'EMAIL', amount: '40.00', words: 'Synthetic: I agree that you keep this amount' } }), 201);
    is(await voidIt(money_, proof), 409, 'DEPOSIT_KEPT_FROM_IT');
    await assert.rejects(q("UPDATE payments SET status = 'VOID', voided_by = 'direct', voided_at = now(), void_reason = 'Synthetic', void_evidence = 'Synthetic' WHERE id = $1", [money_.id]), /kept from this money/);
    const reversal = { client_request_id: requestId(), entries_seen: (await read(sale)).entry_count, reason: 'Synthetic: kept by mistake', evidence: 'Synthetic: the customer is still buying', confirm: true };
    is(await owner('POST', `/api/forfeitures/${kept.forfeitures[0].id}/reverse`, reversal), 201);
    is(await voidIt(money_), 200);
    const after_ = (await receiptsOf(sale)).find((r) => r.id === slip.id);
    assert.equal(after_.not_current && after_.not_current.reason, 'PAYMENT_VOIDED');
    is(await api('GET', `/api/receipts/${slip.id}/pdf`), 409, 'NOT_CURRENT');
    is(await api('POST', `/api/receipts/${slip.id}/email`, { client_request_id: requestId(), to: 'someone@example.invalid' }), 409, 'ENTRY_VOIDED');
    // Verified money beyond the total is owed to the customer.
    const full = await held([custom('100.00')]);
    await paid(full);
    const extra = is(await payOf(full, { method: 'ZELLE', amount: '13.00', reference: reference(), record_excess_as_overpayment: true }), 201).payments.at(-1);
    assert.equal(extra.kind, 'OVERPAYMENT');
    is(await owner('POST', `/api/payments/${extra.id}/verify`, {}), 200);
    is(await voidIt(extra), 400, 'CONFIRM_NO_MONEY_MOVED');
    await assert.rejects(q("UPDATE payments SET status = 'VOID', voided_by = 'direct', voided_at = now(), void_reason = 'Synthetic' WHERE id = $1", [extra.id]), /beyond the total/);
    assert.equal(is(await voidIt(extra, proof), 200).money.owed_back, '0.00');
  });

  it('a sale with nothing to pay: what is supported, and what is refused', async () => {
    // A zero-dollar sale (a piece given away: its whole price discounted) is supported. It was not covered before because the
    // helper that completes a test sale records a payment of the total, and a payment of 0.00 is refused: the set-up failed, not the sale.
    const unit = await mkUnit('100.00');
    const gift = is(await api('POST', `/api/sales/${(await draft([{ line_type: 'UNIT', physical_inventory_id: unit, discount_amount: '100.00', discount_reason: 'Synthetic: a gift' }])).id}/hold`, {}), 200);
    assert.deepEqual([gift.total, gift.tax_total, gift.money.to_collect, gift.payment_state], ['0.00', '0.00', '0.00', 'PAID']);
    is(await payOf(gift, { amount: '0.00' }), 400);
    is(await payOf(gift, { amount: '1.00' }), 409);
    await assert.rejects(q("INSERT INTO payments (sale_id, kind, method, amount, status, client_request_id, received_at, created_by) VALUES ($1, 'PAYMENT', 'CASH', 0, 'RECORDED', $2, now(), 'x')", [gift.id, requestId()]));
    const sold = is(await complete(gift), 200);
    assert.deepEqual([sold.status, sold.payments.length, await unitStatus(unit)], ['COMPLETED', 0, 'SOLD']);
    assert.equal((await receiptsOf(gift)).filter((r) => r.kind === 'SALE').length, 1);
    // Taken back as a whole (it was entered wrongly): nothing was paid, so nothing is owed and no money moves.
    const back = is(await giveBack(sold, [{ line_id: lineOf(sold).id, quantity: 1 }], { kind: 'CORRECTION', confirm: true }), 201);
    assert.deepEqual([back.status, back.money.refund_due, back.money.owed_back, back.payments.length, await unitStatus(unit)], ['REFUNDED', '0.00', '0.00', 0, 'INSPECTION_REQUIRED']);
    // The return itself was a mistake: reversed on evidence, the sale is completed again with its piece back on it.
    const again = is(await reverseReturn(back, back.returns[0].id, {}), 201);
    assert.deepEqual([again.status, await unitStatus(unit), lineOf(again).returned_quantity, again.payments.length], ['COMPLETED', 'SOLD', 0, 0]);
    assert.deepEqual((await movementsOf(unit)).slice(-3), ['SOLD', 'RETURNED', 'ADJUSTED']);
    const names = await actions(gift);
    assert.ok(names.includes('SALE_REFUNDED') && names.includes('SALE_RETURN_REVERSED') && names.includes('SALE_REFUND_CORRECTED'), names.join());
    // A refunded sale that did take money keeps its returns until the refund entered by mistake is voided.
    const paidSale = await pieceSale();
    is(await giveBack(paidSale.sale, [{ line_id: lineOf(paidSale.sale).id, quantity: 1 }]), 201);
    const full = is(await refundOf(paidSale.payment, '107.00', { refunded_date: today }), 201);
    is(await reverseReturn(full, full.returns[0].id, {}), 409, 'NOT_COMPLETED');
  });

  it('a receipt says its items are before the discount only when there is one', async () => {
    for (const [extra, expected] of [[{ discount_amount: '5.00', discount_reason: 'synthetic offer' }, true], [{}, false]]) {
      const { sale } = await completed([custom('40.00', extra)]);
      const [receipt] = await receiptsOf(sale);
      assert.equal((await stored(receipt.id)).snapshot.totals.items_before_discount, expected);
    }
  });
});
