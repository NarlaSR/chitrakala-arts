'use strict';
// ARCH-POS-01 (POS-2): the sales schema. Built over the schema WITHOUT it, applied, attacked, rolled back.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos01_schema.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). The suite creates and drops one
// database named <that name>_m_pos01; it writes nothing anywhere else. Synthetic data only.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const BASE_DB = require('./helpers/dbTargetSafety').assertScratchDatabase();
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const { snapshot, compare } = require('../../.github/ci/db/schema-snapshot.cjs');
const { createSalesProbe } = require('../sales/schema');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const MIGRATION = 'server/dbMigration/migrate_arch_pos01_sales.sql';
const ROLLBACK = 'server/dbMigration/rollback_arch_pos01_sales.sql';
const PROFILE = process.env.CHITRAKALA_SCHEMA_PROFILE;
const EXPECTED = require(`../../.github/ci/db/expected-schema/${PROFILE}.json`);
const POS_TABLES = ['tax_locations', 'tax_rates', 'sales', 'sale_lines', 'bank_transactions', 'payments', 'receipt_counters',
  'receipts', 'tax_filings', 'finance_entries', 'sales_audit', 'payment_fee_rates', 'payment_approvals', 'tax_payments', 'use_tax_items', 'tax_bank_confirmations'];
const EXISTING = ['users', 'categories', 'pricing_settings', 'artworks', 'artwork_sizes', 'shipments', 'shipment_items',
  'physical_inventory', 'inventory_movements', 'order_requests', 'order_request_items'];
const JWT = crypto.randomBytes(24).toString('hex');
const OWNER = { username: 'pos2owner', password: crypto.randomBytes(12).toString('hex') };

const NAME = `${BASE_DB}_m_pos01`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });

let db; let server; let token; let dir; let withoutPos;
const fixture = {};
let seq = 0;
const next = () => `${++seq}`;

const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const schemaNow = async () => { const c = await db.connect(); try { return await snapshot(c); } finally { c.release(); } };
async function fingerprint(tables) {
  const out = {};
  for (const t of tables) {
    const r = await one(`SELECT count(*)::int n, coalesce(md5(string_agg(x::text,'|' ORDER BY x::text)),'') h FROM "${t}" x`);
    out[t] = `${r.n}:${r.h}`;
  }
  return out;
}
// Refused by the database: by one of the guards (message) or by a named constraint / index.
async function refused(promise, expected, what) {
  await assert.rejects(promise, (e) => {
    const text = `${e.message} ${e.constraint || ''}`;
    assert.match(text, expected, what);
    return true;
  }, what);
}
const sql = (text, params) => db.query(text, params);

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
async function api(method, url, body) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(server.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json };
}

// ─── synthetic inventory and sales ─────────────────────────────────────────
async function mkArtwork() {
  const id = `pos2-art-${next()}`;
  await sql("INSERT INTO artworks (id, title, category, price) VALUES ($1, 'POS2 synthetic', 'warli-art', 100)", [id]);
  return id;
}
async function mkUnit(status = 'AVAILABLE', artwork) {
  const a = artwork || await mkArtwork();
  const u = await one('INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, $2) RETURNING id', [a, status]);
  return { id: u.id, artwork: a };
}
const unitStatus = async (id) => (await one('SELECT status FROM physical_inventory WHERE id=$1', [id])).status;

// Sale figures from its lines: price and discount before tax; tax 7% (4% state, 3% local) on the taxable lines.
const money = (cents) => (cents / 100).toFixed(2);
function figures(lines) {
  let subtotal = 0; let discount = 0; let taxable = 0; let tax = 0;
  const rows = lines.map((l) => {
    const price = Math.round(l.price * 100); const off = Math.round((l.discount || 0) * 100);
    const net = price * (l.quantity || 1) - off;
    const t = l.taxable === false ? 0 : Math.round(net * 7 / 100);
    subtotal += price * (l.quantity || 1); discount += off; tax += t; if (l.taxable !== false) taxable += net;
    return { ...l, price, off, net, tax: t };
  });
  const state = Math.round(tax * 4 / 7);
  return { rows, subtotal, discount, taxable, state, local: tax - state, tax, total: subtotal - discount + tax };
}
async function addLine(saleId, lineNo, l, client = db) {
  const r = figures([l]).rows[0];
  const res = await client.query(
    `INSERT INTO sale_lines (sale_id, line_no, line_type, physical_inventory_id, artwork_id, title, quantity, unit_price,
                             discount_amount, discount_reason, taxable, tax_amount, line_total, created_by)
     VALUES ($1,$2,$3,$4,$5,'POS2 synthetic line',$6,$7,$8,$9,$10,$11,$12,'seller') RETURNING id`,
    [saleId, lineNo, l.unit ? 'UNIT' : l.type || 'CUSTOM', l.unit ? l.unit.id : null, l.unit ? l.unit.artwork : l.artwork || null,
      l.quantity || 1, money(r.price), money(r.off), r.off ? 'synthetic discount' : null, l.taxable !== false, money(r.tax), money(r.net)]);
  return res.rows[0].id;
}
// An OPEN sale whose totals match its lines.
async function mkSale(lines, extra = {}) {
  const f = figures(lines);
  const s = await one(
    `INSERT INTO sales (client_request_id, status, channel, tax_location_id, state_rate, local_rate, county_code, subtotal,
                        discount_total, taxable_total, state_tax_total, local_tax_total, tax_total, total, order_request_id, created_by,
                        tax_rate_id, tax_date)
     VALUES ($1,'OPEN','EXHIBITION',$2,0.04,0.03,'121',$3,$4,$5,$6,$7,$8,$9,$10,'seller',$11,'2000-06-01') RETURNING id`,
    [`sale-${next()}`, fixture.location, money(f.subtotal), money(f.discount), money(f.taxable), money(f.state), money(f.local),
      money(f.tax), money(f.total), extra.orderId || null, fixture.rate]);
  const lineIds = [];
  for (let i = 0; i < lines.length; i++) lineIds.push(await addLine(s.id, i + 1, lines[i]));
  return { id: s.id, lines: lineIds, total: money(f.total), tax: money(f.tax) };
}
async function pay(sale, amount, { method = 'CASH', reference = null, status = 'RECORDED', client = db, kind = 'PAYMENT' } = {}) {
  const res = await client.query(
    `INSERT INTO payments (sale_id, kind, method, amount, status, reference, client_request_id, received_at, verified_by, verified_at, created_by)
     VALUES ($1,$9,$2,$3,$4::varchar,$5,$6,now(),$7,$8,'seller') RETURNING id`,
    [sale.id, method, amount, status, reference, `pay-${next()}`, status === 'VERIFIED' ? 'seller' : null, status === 'VERIFIED' ? new Date() : null, kind]);
  return res.rows[0].id;
}
// Everything on the sale taken back in one return (POS-9): refunds of a completed sale are only for what returns owe.
async function returnAll(sale, { kind = 'RETURN' } = {}) {
  const lines = (await db.query('SELECT id, quantity, line_total, tax_amount FROM sale_lines WHERE sale_id=$1 AND active ORDER BY id', [sale.id])).rows;
  const cents = (rows, key) => rows.reduce((a, r) => a + Math.round(Number(r[key]) * 100), 0);
  const goods = cents(lines, 'line_total'); const tax = cents(lines, 'tax_amount');
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const head = await c.query(
      `INSERT INTO sale_returns (sale_id, client_request_id, request_hash, kind, returned_on, reason, goods_amount, tax_amount, refund_due, created_by)
       SELECT $1, $2, 'hash', $3, sale_date, 'synthetic return', $4, $5, $6, 'owner' FROM sales WHERE id = $1 RETURNING id`,
      [sale.id, `ret-${next()}`, kind, money(goods), money(tax), money(goods + tax)]);
    for (const l of lines) {
      await c.query('INSERT INTO sale_return_lines (return_id, sale_line_id, quantity, goods_amount, tax_amount) VALUES ($1,$2,$3,$4,$5)',
        [head.rows[0].id, l.id, l.quantity, l.line_total, l.tax_amount]);
    }
    await c.query('COMMIT');
    return head.rows[0].id;
  } catch (error) { await c.query('ROLLBACK'); throw error; } finally { c.release(); }
}
async function refund(sale, against, amount, taxAmount, { method, forReturn } = {}) {
  const meta = await one('SELECT s.status, p.kind, p.method FROM sales s, payments p WHERE s.id=$1 AND p.id=$2', [sale.id, against]);
  method = method || meta.method; // money goes back by the method it came by
  if (forReturn === undefined) forReturn = meta.status === 'COMPLETED' && meta.kind === 'PAYMENT';
  const res = await sql(
    `INSERT INTO payments (sale_id, kind, method, amount, status, reference, client_request_id, received_at, refunds_payment_id, refund_tax_amount, refund_reason, for_return, created_by)
     VALUES ($1,'REFUND',$2,$3,'RECORDED',$4,$5,now(),$6,$7,'synthetic reason',$8,'owner') RETURNING id`,
    [sale.id, method, amount, method === 'CASH' ? null : `refund-${next()}`, `ref-${next()}`, against, taxAmount, forReturn]);
  return res.rows[0].id;
}
const verify = (id, reference) => sql("UPDATE payments SET status='VERIFIED', reference=coalesce($2, reference), verified_by='seller', verified_at=now() WHERE id=$1", [id, reference || null]);
const voidPayment = (id) => sql("UPDATE payments SET status='VOID', voided_by='owner', voided_at=now(), void_reason='synthetic' WHERE id=$1", [id]);
const complete = (saleId, client = db) => client.query("UPDATE sales SET status='COMPLETED', sale_date=current_date, completed_at=now(), completed_by='seller' WHERE id=$1", [saleId]);
const cancel = (saleId) => sql("UPDATE sales SET status='CANCELLED', cancelled_at=now(), cancelled_by='seller', cancel_reason='synthetic' WHERE id=$1", [saleId]);
// What the sales code does: mark the transaction, then move units.
async function asSalesCode(statement, params) {
  const c = await db.connect();
  try {
    await c.query('BEGIN'); await c.query("SET LOCAL pos.write = 'on'"); await c.query(statement, params); await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
// Two transactions on one thing: the first holds its change open, the second must wait and then be refused.
async function race(first, second, expected) {
  const a = await db.connect(); const b = await db.connect();
  try {
    await a.query('BEGIN'); await b.query('BEGIN');
    await first(a);
    let settled = false;
    const waiting = second(b).then(() => null, (e) => e).finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(settled, false, 'the second transaction waits for the first');
    await a.query('COMMIT');
    const error = await waiting;
    assert.ok(error, 'the second transaction is refused');
    assert.match(`${error.message} ${error.constraint || ''}`, expected);
  } finally {
    await b.query('ROLLBACK'); await a.query('ROLLBACK'); a.release(); b.release();
  }
}

describe('POS-2: the sales schema', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos2-'));
    const manifest = JSON.parse(read('.github/ci/db/schema-build.json'));
    manifest.profiles = { pre_pos: { exclude: [...manifest.profiles[PROFILE].exclude, MIGRATION] } };
    const file = path.join(dir, 'schema-build.json');
    fs.writeFileSync(file, JSON.stringify(manifest));
    const r = runBuilder(['--profile', 'pre_pos', '--manifest', file]);
    assert.equal(r.status, 0, r.stderr);
    db = new Pool({ connectionString: URL_, max: 6 });
    withoutPos = await schemaNow();

    // Records that exist before the migration.
    await sql('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', ['pos2-owner', OWNER.username, await bcrypt.hash(OWNER.password, 10), 'admin']);
    fixture.reserved = await mkUnit('RESERVED');
    fixture.free = await mkArtwork();
    fixture.order = (await one("INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('POS2 synthetic', 'pos2@example.invalid', 'CONFIRMED') RETURNING id")).id;
    fixture.item = (await one("INSERT INTO order_request_items (order_request_id, artwork_id, quantity, snapshot_title, physical_inventory_id) VALUES ($1, $2, 1, 'POS2 synthetic', $3) RETURNING id",
      [fixture.order, fixture.reserved.artwork, fixture.reserved.id])).id;

    server = await startServer();
    token = (await api('POST', '/api/auth/login', OWNER)).body.token;
    assert.ok(token, 'the owner signs in on the schema without the sales tables');
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(r.status, 0, r.stderr);
  });

  it('without the migration the application works as before', async () => {
    assert.equal(await createSalesProbe(db)(), false);
    const sales = await api('GET', '/api/sales');
    assert.deepEqual([sales.status, sales.body.code], [503, 'SALES_NOT_AVAILABLE']);
    assert.equal((await api('GET', '/api/artworks')).status, 200);
    assert.equal((await api('GET', `/api/admin/order-requests/${fixture.order}`)).status, 200);
    assert.equal((await api('DELETE', `/api/artworks/${fixture.free}`)).status, 200, 'an unused artwork can still be deleted');
    const kept = await api('DELETE', `/api/artworks/${fixture.reserved.artwork}`);
    assert.equal(kept.status, 409);
  });

  it('applies over the earlier schema, changes no record, gives the reviewed schema and can be run twice', async () => {
    const before0 = await fingerprint(EXISTING);
    await sql(read(MIGRATION));
    let d = compare(await schemaNow(), EXPECTED);
    assert.ok(d.same, JSON.stringify(d));
    await sql(read(MIGRATION));
    d = compare(await schemaNow(), EXPECTED);
    assert.ok(d.same, `second run: ${JSON.stringify(d)}`);
    assert.deepEqual(await fingerprint(EXISTING), before0);
    assert.equal(await createSalesProbe(db)(), true);
    assert.equal((await api('GET', `/api/admin/order-requests/${fixture.order}`)).status, 200, 'the running server needs no restart');
  });

  it('only adds objects: nothing of the earlier schema is removed or changed', () => {
    const d = compare(withoutPos, EXPECTED);
    assert.deepEqual(d.onlyInA, []);
    assert.deepEqual(d.changed, []);
    assert.ok(d.onlyInB.length > 0);
  });

  it('rollback of empty tables returns exactly the earlier schema, is repeatable, and the migration re-applies', async () => {
    const before0 = await fingerprint(EXISTING);
    await sql(read(ROLLBACK));
    let d = compare(await schemaNow(), withoutPos);
    assert.ok(d.same, JSON.stringify(d));
    await sql(read(ROLLBACK));
    d = compare(await schemaNow(), withoutPos);
    assert.ok(d.same, `second run: ${JSON.stringify(d)}`);
    assert.deepEqual(await fingerprint(EXISTING), before0);
    await sql(read(MIGRATION));
    d = compare(await schemaNow(), EXPECTED);
    assert.ok(d.same, JSON.stringify(d));
    fixture.location = (await one("INSERT INTO tax_locations (name, kind, state, county_code, delivery_taxable, created_by) VALUES ('Synthetic venue', 'VENUE', 'GA', '121', false, 'owner') RETURNING id")).id;
    await assert.rejects(sql(read(ROLLBACK)), /rollback refused: tax_locations holds records/, 'one tax location is enough to refuse');
    await db.query('ROLLBACK');
    d = compare(await schemaNow(), EXPECTED);
    assert.ok(d.same, 'a refused rollback changes nothing');
    fixture.rate = (await one("INSERT INTO tax_rates (tax_location_id, state_rate, local_rate, effective_from, effective_to, created_by) VALUES ($1, 0.04, 0.03, '2000-01-01', '2000-12-31', 'owner') RETURNING id", [fixture.location])).id;
  });

  it('a sale is completed only when lines, totals and verified payments agree, and is then fixed', async () => {
    const unit = await mkUnit();
    const sale = await mkSale([{ unit, price: 100 }, { price: 50, discount: 10 }]);
    fixture.sale = sale;
    assert.equal(sale.total, '149.80');
    await refused(complete(sale.id), /verified payments must equal the total/, 'unpaid');

    const zelle = await pay(sale, '50.00', { method: 'ZELLE', reference: 'ZL 100' });
    await refused(verify(await pay(sale, '1.00', { method: 'CHASE' })), /ck_payments_verified/, 'Zelle and Chase need a reference');
    await refused(sql(`INSERT INTO payments (sale_id, kind, method, chase_channel, amount, client_request_id, received_at, created_by)
      VALUES ($1, 'PAYMENT', 'CASH', 'CARD_READER', 1, $2, now(), 'seller')`, [sale.id, `pay-${next()}`]), /ck_payments_channel/, 'only Chase says how the card was taken');
    for (const [method, way] of [['CHASE', null], ['ZELLE', 'TAP_TO_PAY']]) {
      await refused(sql(`INSERT INTO payment_fee_rates (method, chase_channel, percent_rate, fixed_amount, effective_from, source_note, created_by)
        VALUES ($1, $2, 0.01, 0, current_date, 'invented', 'owner')`, [method, way]), /ck_payment_fee_rates_channel/, method);
    }
    const stray = (await one("SELECT id FROM payments WHERE sale_id=$1 AND method='CHASE'", [sale.id])).id;
    await voidPayment(stray);
    const cash = await pay(sale, '99.80');
    await refused(pay(sale, '0.01'), /would exceed the sale total/, 'overpayment');
    await verify(zelle);
    await refused(complete(sale.id), /verified payments must equal the total/, 'one payment unverified');
    await verify(cash); // cash is confirmed without a reference

    await refused(sql('UPDATE sales SET subtotal=subtotal+1, total=total+1 WHERE id=$1', [sale.id]).then(() => complete(sale.id)), /do not match its lines/, 'totals differ from lines');
    await sql('UPDATE sales SET subtotal=subtotal-1, total=total-1 WHERE id=$1', [sale.id]);
    await complete(sale.id);
    await asSalesCode("UPDATE physical_inventory SET status='SOLD' WHERE id=$1", [unit.id]);
    fixture.soldUnit = unit; fixture.zelle = zelle; fixture.cash = cash;

    for (const [change, what] of [
      ['total = total + 1, subtotal = subtotal + 1', 'money'], ['sale_date = current_date - 1', 'date'], ['state_rate = 0.05', 'tax rate'],
      ["county_code = '000'", 'county'], ["channel = 'STORE'", 'channel'], ['completed_by = $$someone$$', 'who completed']]) {
      await refused(sql(`UPDATE sales SET ${change} WHERE id=$1`, [sale.id]), /closed sale cannot be changed/, what);
    }
    await refused(sql("UPDATE sales SET status='OPEN' WHERE id=$1", [sale.id]), /fully paid is not reopened/);
    await refused(cancel(sale.id), /cannot go from COMPLETED to CANCELLED/);
    await sql("UPDATE sales SET customer_email='new@example.invalid', version=version+1 WHERE id=$1", [sale.id]);
    await refused(addLine(sale.id, 3, { price: 1 }), /cannot be added to a closed sale/);
    await refused(sql('UPDATE sale_lines SET unit_price=unit_price+1, line_total=line_total+1 WHERE id=$1', [sale.lines[1]]), /lines of a closed sale/);
    await refused(sql('UPDATE sale_lines SET active=false WHERE id=$1', [sale.lines[1]]), /lines of a closed sale/, 'removing without a return');
    for (const change of ['amount = amount + 1', "method = 'CHASE'", "reference = 'other'", "verified_by = 'other'", "status = 'RECORDED'", 'received_at = now()']) {
      await refused(sql(`UPDATE payments SET ${change} WHERE id=$1`, [zelle]), /cannot change|cannot become unverified/, change);
    }
    await refused(voidPayment(zelle), /only with the evidence that no money moved/);
    await refused(pay(sale, '1.00'), /recorded on an open sale/);
    await sql("UPDATE payments SET fee_amount='1.25', note='fee from statement' WHERE id=$1", [zelle]);
  });

  it('refunds never exceed the money received or the tax charged; a returned line stays returned', async () => {
    const sale = fixture.sale;
    const other = await mkSale([{ price: 10 }]);
    const otherPay = await pay(other, '10.70', { status: 'VERIFIED' });
    await refused(refund(sale, otherPay, '1.00', '0.00'), /same sale/, 'payment of another sale');
    await refused(refund(sale, fixture.zelle, '50.01', '0.00'), /exceed the money received/);
    await refused(refund(sale, fixture.cash, '99.00', '9.81'), /exceed the tax charged/);
    await refused(sql("UPDATE sales SET status='REFUNDED' WHERE id=$1", [sale.id]), /not fully refunded/);
    await refused(refund(sale, fixture.zelle, '50.00', '3.27', { method: 'ZELLE' }), /recorded against its returns|more than the returns/, 'no return recorded yet');
    await returnAll(sale);
    const r1 = await refund(sale, fixture.zelle, '50.00', '3.27', { method: 'ZELLE' });
    await refused(refund(sale, fixture.zelle, '0.01', '0.00'), /exceed the money received/, 'same payment twice');
    await verify(r1);
    const r2 = await refund(sale, fixture.cash, '99.80', '6.53');
    await verify(r2);
    await sql("UPDATE sales SET status='REFUNDED' WHERE id=$1", [sale.id]);
    await refused(sql("UPDATE payments SET status='VOID', voided_by='owner', voided_at=now(), void_reason='synthetic', void_evidence='synthetic evidence' WHERE id=$1", [r2.id || r2]), /refunded sale stays fully refunded/);
    await refused(sql('UPDATE sale_lines SET active=false, returned_at=now() WHERE id=$1', [sale.lines[0]]), /ck_sale_lines_returned/, 'a return needs a reason');
    await sql("UPDATE sale_lines SET active=false, returned_at=now(), return_reason='synthetic' WHERE id=$1", [sale.lines[0]]);
    await refused(sql('UPDATE sale_lines SET active=true, returned_at=NULL, return_reason=NULL WHERE id=$1', [sale.lines[0]]), /lines of a closed sale|only a line whose return was reversed/);
    await sql("UPDATE physical_inventory SET status='INSPECTION_REQUIRED' WHERE id=$1", [fixture.soldUnit.id]);
    const again = await mkSale([{ unit: fixture.soldUnit, price: 80 }]);
    assert.ok(again.id, 'a returned piece can be sold again; the earlier sale keeps its line');
  });

  it('cancelling needs no money held and no line holding a unit; a cancelled sale stays cancelled', async () => {
    const unit = await mkUnit('RESERVED');
    const sale = await mkSale([{ unit, price: 100 }]);
    const deposit = await pay(sale, '30.00', { status: 'VERIFIED' });
    await refused(cancel(sale.id), /refund, void or forfeit the payments/);
    await refused(sql('UPDATE sales SET subtotal=10, taxable_total=10, state_tax_total=0.40, local_tax_total=0.30, tax_total=0.70, total=10.70 WHERE id=$1', [sale.id]),
      /cannot be less than the money already received/);
    await refused(sql('UPDATE payments SET amount=1 WHERE id=$1', [deposit]), /cannot change/);
    const back = await refund(sale, deposit, '30.00', '0.00');
    await refused(cancel(sale.id), /refund, void or forfeit the payments/, 'refund not yet confirmed');
    await verify(back);
    await refused(cancel(sale.id), /release the lines/);
    await sql('UPDATE sale_lines SET active=false WHERE sale_id=$1', [sale.id]);
    await asSalesCode("UPDATE physical_inventory SET status='AVAILABLE' WHERE id=$1", [unit.id]);
    await cancel(sale.id);
    await refused(sql('UPDATE sales SET total=0, subtotal=0, taxable_total=0, tax_total=0, state_tax_total=0, local_tax_total=0 WHERE id=$1', [sale.id]), /closed sale cannot be changed/);
    await refused(sql("UPDATE sales SET status='OPEN' WHERE id=$1", [sale.id]), /cannot go from CANCELLED to OPEN/);
    await refused(addLine(sale.id, 2, { price: 1 }), /cannot be added to a closed sale/);
    await refused(sql('UPDATE sale_lines SET active=true WHERE sale_id=$1', [sale.id]), /lines of a closed sale|only a line whose return was reversed/);
    await refused(pay(sale, '1.00'), /recorded on an open sale/);
    await refused(sql("INSERT INTO sales (client_request_id, status, channel, created_by) VALUES ('born-complete', 'COMPLETED', 'STORE', 'x')"), /starts as a draft or open/);
    const voided = await mkSale([{ price: 10 }]);
    await voidPayment(await pay(voided, '10.70'));
    await sql('UPDATE sale_lines SET active=false WHERE sale_id=$1', [voided.id]);
    await cancel(voided.id);
  });

  it('a unit on an active sale line cannot be moved except by the sales code, also from the old admin actions', async () => {
    const unit = fixture.reserved;
    const sale = await mkSale([{ unit, price: 100 }], { orderId: fixture.order });
    for (const status of ['AVAILABLE', 'SOLD', 'ARCHIVED']) {
      await refused(sql('UPDATE physical_inventory SET status=$2 WHERE id=$1', [unit.id, status]), /part of a sale/, status);
    }
    const release = await api('POST', `/api/admin/order-requests/${fixture.order}/release`, { item_id: fixture.item });
    assert.deepEqual([release.status, release.body.code], [409, 'ORDER_ON_SALE'], JSON.stringify(release.body));
    const cancelled = await api('PATCH', `/api/admin/order-requests/${fixture.order}/status`, { status: 'CANCELLED' });
    assert.deepEqual([cancelled.status, cancelled.body.code], [409, 'ORDER_ON_SALE'], JSON.stringify(cancelled.body));
    const fulfilled = await api('PATCH', `/api/admin/order-requests/${fixture.order}/status`, { status: 'FULFILLED' });
    assert.ok(fulfilled.status >= 400, JSON.stringify(fulfilled.body));
    assert.equal(await unitStatus(unit.id), 'RESERVED');
    assert.equal((await one('SELECT status FROM order_requests WHERE id=$1', [fixture.order])).status, 'CONFIRMED', 'nothing is half done');
    await refused(sql('DELETE FROM physical_inventory WHERE id=$1', [unit.id]), /sale_lines|foreign key/, 'the unit cannot be deleted');
    await refused(mkSale([{ price: 1 }], { orderId: fixture.order }), /uq_sales_order_request/, 'one live sale per website request');

    await asSalesCode("UPDATE physical_inventory SET status='SOLD' WHERE id=$1", [unit.id]);
    await refused(sql("UPDATE physical_inventory SET status='AVAILABLE' WHERE id=$1", [unit.id]), /part of a sale/, 'the mark ends with its transaction');
    assert.ok(sale.id);
    const unrelated = await mkUnit('RESERVED');
    await sql("UPDATE physical_inventory SET status='AVAILABLE' WHERE id=$1", [unrelated.id]);
  });

  it('one piece is on one live sale only, and simultaneous attempts are serialised', async () => {
    const unit = await mkUnit();
    const [a, b] = [await mkSale([{ price: 10 }]), await mkSale([{ price: 10 }])];
    await race((c) => addLine(a.id, 2, { unit, price: 5 }, c), (c) => addLine(b.id, 2, { unit, price: 5 }, c), /uq_sale_lines_active_unit/);

    const paid = await mkSale([{ price: 100 }]);
    await race((c) => pay(paid, '107.00', { client: c }), (c) => pay(paid, '107.00', { client: c }), /would exceed the sale total/);

    const done = await mkSale([{ price: 100 }]);
    await pay(done, '107.00', { status: 'VERIFIED' });
    await race((c) => complete(done.id, c), (c) => addLine(done.id, 2, { price: 5 }, c), /cannot be added to a closed sale/);
  });

  it('money is exact to the cent and impossible figures are refused', async () => {
    const cents = await mkSale([{ price: 0.1, taxable: false }, { price: 0.1, taxable: false }, { price: 0.1, taxable: false }]);
    assert.equal(cents.total, '0.30');
    await pay(cents, '0.10', { status: 'VERIFIED' });
    await pay(cents, '0.20', { status: 'VERIFIED' });
    await complete(cents.id);

    const sale = await mkSale([{ price: 100 }]);
    await refused(pay(sale, 'NaN'), /ck_payments_not_nan|would exceed/, 'NaN payment');
    await refused(pay(sale, '-5.00'), /payments_amount_check/);
    await refused(pay(sale, '0.00'), /payments_amount_check/);
    await refused(sql("UPDATE sales SET subtotal='NaN', total='NaN', taxable_total=0 WHERE id=$1", [sale.id]), /ck_sales_not_nan|ck_sales_discount|sales_total_check/);
    await refused(sql('UPDATE sales SET total=total+0.01 WHERE id=$1', [sale.id]), /ck_sales_total/);
    await refused(sql('UPDATE sales SET state_tax_total=state_tax_total+0.01 WHERE id=$1', [sale.id]), /ck_sales_tax_split/);
    await refused(sql("UPDATE sales SET currency='INR' WHERE id=$1", [sale.id]), /sales_currency_check/);
    await refused(sql('UPDATE sales SET tax_exempt=true WHERE id=$1', [sale.id]), /tax basis of a held sale cannot change/);
    await refused(sql("INSERT INTO sales (client_request_id, channel, created_by, tax_exempt, subtotal, taxable_total, total) VALUES ('exempt-draft', 'STORE', 'x', true, 10, 10, 10)"), /ck_sales_exempt/);
    // An exempt sale cannot leave draft without saying where its document is filed, and the reference is not a link or path.
    const exemptSale = (status, document) => sql(`INSERT INTO sales (client_request_id, status, channel, created_by, tax_exempt, exempt_reference, exempt_document_ref)
      VALUES ('exempt-' || md5(random()::text), $1, 'HISTORICAL', 'x', true, 'SYN-CERT', $2)`, [status, document]);
    await refused(exemptSale('OPEN', null), /ck_sales_exempt/);
    await refused(exemptSale('DRAFT', 'https://example.invalid/certificate'), /exempt_document_ref/);
    await refused(sql('UPDATE sale_lines SET line_total=line_total+0.01 WHERE id=$1', [sale.lines[0]]), /ck_sale_lines_total/);
    await refused(sql('UPDATE sale_lines SET discount_amount=1, line_total=line_total-1 WHERE id=$1', [sale.lines[0]]), /ck_sale_lines_discount_reason/);
    await refused(sql('UPDATE sale_lines SET cost_amount=10 WHERE id=$1', [sale.lines[0]]), /ck_sale_lines_cost/, 'an incomplete cost has no amount');
    await refused(sql("UPDATE sale_lines SET cost_status='COMPLETE' WHERE id=$1", [sale.lines[0]]), /ck_sale_lines_cost/);

    const reused = await pay(sale, '1.00', { method: 'ZELLE', reference: 'ab 12' });
    await refused(pay(sale, '1.00', { method: 'ZELLE', reference: 'AB12' }), /uq_payments_reference/, 'same reference typed differently');
    await pay(sale, '1.00', { method: 'CHASE', reference: 'AB12' });
    await pay(sale, '1.00', { method: 'CASH', reference: 'till' });
    await pay(sale, '1.00', { method: 'CASH', reference: 'till' });
    await voidPayment(reused);
    await pay(sale, '1.00', { method: 'ZELLE', reference: 'AB12' });
    await refused(sql("UPDATE payments SET status='RECORDED' WHERE id=$1", [reused]), /stays voided/);
  });

  it('a sale is not "refunded" while any of its money is still held', async () => {
    const sale = await mkSale([{ price: 100 }]);
    const first = await pay(sale, '107.00', { status: 'VERIFIED' });
    await verify(await refund(sale, first, '107.00', '0.00'));
    await pay(sale, '107.00', { status: 'VERIFIED' }); // paid again before hand-over
    await complete(sale.id);
    await refused(sql("UPDATE sales SET status='REFUNDED' WHERE id=$1", [sale.id]), /not fully refunded/);
  });

  it('money returned before a sale is completed carries no tax; a full refund returns all of it', async () => {
    const open = await mkSale([{ price: 100 }]);
    const deposit = await pay(open, '30.00', { status: 'VERIFIED' });
    await refused(refund(open, deposit, '30.00', '1.96'), /carries no tax/);
    const sale = await mkSale([{ price: 100 }]);
    const paid = await pay(sale, '107.00', { status: 'VERIFIED' });
    await complete(sale.id);
    await returnAll(sale);
    await verify(await refund(sale, paid, '107.00', '0.00'));
    await refused(sql("UPDATE sales SET status='REFUNDED' WHERE id=$1", [sale.id]), /all of its tax/);
  });

  it('money received beyond the total is held for the customer: never part of the sale, returned without tax', async () => {
    const sale = await mkSale([{ price: 100 }]);
    const over = (amount, extra = {}) => pay(sale, amount, { kind: 'OVERPAYMENT', ...extra });
    await refused(over('5.00'), /record it as a payment/, 'nothing is "extra" while the sale is unpaid');
    const paid = await pay(sale, '107.00', { method: 'ZELLE', reference: 'OV-1', status: 'VERIFIED' });
    await refused(pay(sale, '50.00', { method: 'ZELLE', reference: 'OV-2' }), /would exceed the sale total/);
    const extra = await over('50.00', { method: 'ZELLE', reference: 'OV-1' }); // the same transfer, split
    await refused(over('50.00', { method: 'ZELLE', reference: 'ov-1' }), /uq_payments_reference/);
    await verify(extra);
    assert.deepEqual(await one('SELECT total, tax_total, status FROM sales WHERE id=$1', [sale.id]), { total: '107.00', tax_total: '7.00', status: 'OPEN' });
    await refused(sql('UPDATE sales SET subtotal=150, taxable_total=150, state_tax_total=6, local_tax_total=4.50, tax_total=10.50, total=160.50 WHERE id=$1', [sale.id]),
      /while money beyond it is held/, 'the excess cannot be absorbed by raising the sale');
    await complete(sale.id);
    await pay(sale, '10.00', { kind: 'OVERPAYMENT', status: 'VERIFIED' }); // a second transfer arriving later
    await refused(refund(sale, extra, '50.00', '1.00'), /carries no tax/);
    await refused(refund(sale, extra, '50.01', '0.00'), /exceed the money received/);
    await verify(await refund(sale, extra, '50.00', '0.00'));
    await refused(sql("UPDATE sales SET status='REFUNDED' WHERE id=$1", [sale.id]), /not fully refunded/, 'returning the excess is not a refund of the sale');
    await returnAll(sale);
    await verify(await refund(sale, paid, '107.00', '7.00'));
    await sql("UPDATE sales SET status='REFUNDED' WHERE id=$1", [sale.id]);

    const dropped = await mkSale([{ price: 10 }]);
    await sql('UPDATE sale_lines SET active=false WHERE sale_id=$1', [dropped.id]);
    await cancel(dropped.id);
    const late = await pay(dropped, '10.70', { kind: 'OVERPAYMENT', status: 'VERIFIED' }); // money arriving after a cancellation
    await verify(await refund(dropped, late, '10.70', '0.00'));

    const held = await mkSale([{ price: 10 }]);
    const cash = await pay(held, '10.70', { status: 'VERIFIED' });
    const change = await pay(held, '1.00', { kind: 'OVERPAYMENT', status: 'VERIFIED' });
    await verify(await refund(held, cash, '10.70', '0.00'));
    await sql('UPDATE sale_lines SET active=false WHERE sale_id=$1', [held.id]);
    await refused(cancel(held.id), /refund, void or forfeit the payments/, 'the excess is still owed');
    await verify(await refund(held, change, '1.00', '0.00'));
    await cancel(held.id);
  });

  it('receipts are numbered without gaps, never reused and never changed', async () => {
    const take = 'INSERT INTO receipt_counters (series, last_number) VALUES ($1, 1) ON CONFLICT (series) DO UPDATE SET last_number = receipt_counters.last_number + 1 RETURNING last_number';
    assert.equal((await one(take, ['S'])).last_number, 1);
    const c = await db.connect();
    try { await c.query('BEGIN'); assert.equal((await c.query(take, ['S'])).rows[0].last_number, 2); await c.query('ROLLBACK'); } finally { c.release(); }
    assert.equal((await one(take, ['S'])).last_number, 2, 'a number given back is used next');
    await refused(sql("UPDATE receipt_counters SET last_number=1 WHERE series='S'"), /never reused/);
    await refused(sql("UPDATE receipt_counters SET last_number=10 WHERE series='S'"), /never reused/);
    await refused(sql("INSERT INTO receipt_counters (series, last_number) VALUES ('T', 5)"), /never reused/);

    const sale = await mkSale([{ price: 10 }]);
    const issue = (number) => one("INSERT INTO receipts (sale_id, receipt_number, kind, snapshot, created_by) VALUES ($1, $2, 'SALE', '{\"total\":\"10.70\"}', 'seller') RETURNING id", [sale.id, number]);
    const receipt = await issue('S-0001');
    await refused(issue('S-0001'), /uq_receipts_number/);
    await refused(sql("UPDATE receipts SET snapshot='{}' WHERE id=$1", [receipt.id]), /cannot be changed/);
    await refused(sql("UPDATE receipts SET pdf='\\x01'::bytea WHERE id=$1", [receipt.id]), /ck_receipts_pdf/);
    await sql("UPDATE receipts SET pdf='\\x01'::bytea, sha256=$2 WHERE id=$1", [receipt.id, 'a'.repeat(64)]);
    await refused(sql("UPDATE receipts SET pdf='\\x02'::bytea WHERE id=$1", [receipt.id]), /cannot be changed/);
  });

  it('rate periods never overlap, also when added at the same moment', async () => {
    const add = (from, to, client = db) => client.query('INSERT INTO tax_rates (tax_location_id, state_rate, local_rate, effective_from, effective_to, created_by) VALUES ($1, 0.04, 0.03, $2, $3, $$owner$$)',
      [fixture.location, from, to]);
    await add('2026-01-01', '2026-06-30');
    await add('2026-07-01', '2026-12-31');
    await refused(add('2026-06-30', '2026-08-01'), /already has a rate/);
    await refused(add('2025-01-01', null), /already has a rate/);
    await refused(add('2027-02-01', '2027-01-01'), /ck_tax_rates_period|range lower bound/);
    await race((c) => add('2027-01-01', null, c), (c) => add('2027-03-01', null, c), /already has a rate/);
    await refused(sql("UPDATE tax_rates SET state_rate=4 WHERE tax_location_id=$1 AND effective_from='2026-01-01'", [fixture.location]), /state_rate_check/, 'a percentage typed as a rate');
    await refused(sql('UPDATE tax_rates SET state_rate=0.05 WHERE id=$1', [fixture.rate]), /sales have used this rate/);
    await refused(sql("UPDATE tax_locations SET state='AL' WHERE id=$1", [fixture.location]), /sales have used this location/);
  });

  it('expenses are corrected by reversal; bank lines and filed figures are fixed; the audit history is append-only', async () => {
    const entry = (amount, extra = {}) => one('INSERT INTO finance_entries (kind, entry_date, amount, description, reverses_id, created_by) VALUES ($1, current_date, $2, $$synthetic$$, $3, $$owner$$) RETURNING id',
      [extra.kind || 'EXPENSE', amount, extra.reverses || null]);
    const expense = await entry('25.00');
    await refused(entry('-25.00'), /ck_finance_entries_sign/);
    await refused(entry('-24.99', { reverses: expense.id }), /exactly cancel/);
    await refused(entry('-25.00', { reverses: expense.id, kind: 'USE_TAX' }), /exactly cancel/);
    const reversal = await entry('-25.00', { reverses: expense.id });
    await refused(entry('-25.00', { reverses: expense.id }), /uq_finance_entries_reversal/);
    await refused(entry('25.00', { reverses: reversal.id }), /exactly cancel/);
    await refused(sql('UPDATE finance_entries SET amount=1 WHERE id=$1', [expense.id]), /reverse it/);

    const bank = (hash, amount = '107.00') => one('INSERT INTO bank_transactions (source, import_batch, row_hash, txn_date, amount, created_by) VALUES ($$BANK$$, $$b1$$, $1, current_date, $2, $$owner$$) RETURNING id', [hash, amount]);
    const line = await bank('h1');
    await bank('h2'); // an identical second deposit is a different row
    await refused(bank('h1'), /uq_bank_transactions_row/, 'importing the same file again');
    await refused(sql('UPDATE bank_transactions SET amount=1 WHERE id=$1', [line.id]), /cannot be changed/);
    await refused(sql("UPDATE bank_transactions SET status='EXCLUDED' WHERE id=$1", [line.id]), /ck_bank_transactions_excluded/);
    await sql("UPDATE bank_transactions SET status='MATCHED', difference_amount=0 WHERE id=$1", [line.id]);
    await sql('UPDATE finance_entries SET bank_transaction_id=$2 WHERE id=$1', [expense.id, line.id]);

    // Filed on the business day: the database's own date is already tomorrow on a UTC server in the US evening.
    const file = () => sql("INSERT INTO tax_filings (period_start, period_end, figures, filed_on, basis, reported_amount, figures_hash, client_request_id, request_hash, created_by) VALUES ('2026-01-01', '2026-01-31', '{}', (now() AT TIME ZONE 'America/New_York')::date, 'ACCRUAL', 0, 'x', 'pos2-filing-' || nextval('tax_filings_id_seq'), 'x', 'owner')");
    await file();
    await refused(file(), /numbered in order|uq_tax_filings_period/);
    await refused(sql("UPDATE tax_filings SET figures='{\"x\":1}'"), /permanent records/);
    await sql("INSERT INTO sales_audit (action, sale_id, created_by) VALUES ('SYNTHETIC', $1, 'seller')", [fixture.sale.id]);
    await refused(sql("UPDATE sales_audit SET action='OTHER'"), /permanent records/);
  });

  it('no sales record can be deleted or truncated, and a sold artwork cannot be deleted', async () => {
    for (const table of POS_TABLES) {
      await refused(sql(`DELETE FROM ${table}`), /permanent records/, `delete ${table}`);
      await refused(sql(`TRUNCATE ${table} CASCADE`), /permanent records/, `truncate ${table}`);
    }
    await refused(sql('TRUNCATE artworks CASCADE'), /permanent records/, 'a cascade from an existing table is stopped too');

    const artwork = await mkArtwork();
    await mkSale([{ type: 'MADE_TO_ORDER', artwork, price: 40 }]);
    const r = await api('DELETE', `/api/artworks/${artwork}`);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'ARTWORK_HAS_HISTORY');
    assert.deepEqual(r.body.history, [{ record: 'sale line', count: 1 }]);
  });

  it('once anything is recorded the rollback refuses and changes nothing', async () => {
    const before0 = await fingerprint([...EXISTING, ...POS_TABLES]);
    await assert.rejects(sql(read(ROLLBACK)), /rollback refused: .* holds records/);
    await db.query('ROLLBACK');
    const d = compare(await schemaNow(), EXPECTED);
    assert.ok(d.same, JSON.stringify(d));
    assert.deepEqual(await fingerprint([...EXISTING, ...POS_TABLES]), before0);
  });

  it('the owner\'s activation is permanent, stops a request being fulfilled outside a sale, and is on the rollback\'s list of records to protect', async () => {
    assert.match(read(ROLLBACK), /'pos_activation'/);
    const artwork = (await one('SELECT id FROM artworks LIMIT 1')).id;
    const request = async () => {
      const id = (await one("INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('Synthetic', 'syn@example.invalid', 'CONFIRMED') RETURNING id")).id;
      await q("INSERT INTO order_request_items (order_request_id, artwork_id, quantity, snapshot_title) VALUES ($1, $2, 1, 'Synthetic')", [id, artwork]);
      return id;
    };
    const before = await request();
    await q("UPDATE order_requests SET status = 'FULFILLED' WHERE id = $1", [before]); // the older way, until the owner turns recording on
    const after = await request();
    await q("INSERT INTO pos_activation (id, activated_by, note) VALUES (1, 'owner', 'Synthetic: switched on for this test')");
    await assert.rejects(q("UPDATE order_requests SET status = 'FULFILLED' WHERE id = $1", [after]), /record a sale to fulfil/);
    await assert.rejects(q("UPDATE pos_activation SET note = 'Synthetic: changed later on'"), /permanent records/);
    await assert.rejects(q('DELETE FROM pos_activation'), /permanent records/);
    await assert.rejects(q('TRUNCATE pos_activation'), /permanent records/);
    await assert.rejects(q("INSERT INTO pos_activation (id, activated_by, note) VALUES (2, 'owner', 'Synthetic: a second row')"), /pos_activation_id_check/);
    await assert.rejects(q("INSERT INTO pos_activation (id, activated_by, note) VALUES (1, 'owner', 'short')"), /pos_activation_note_check/);
  });
});
