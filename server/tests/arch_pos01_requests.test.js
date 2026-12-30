'use strict';
// ARCH-POS-01 (POS-8): a confirmed website request becomes a sale, on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos01_requests.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Sales records can never be
// deleted, so the suite works in its own database named <that name>_w_pos01 and drops it. Synthetic data only.
// On the older schema (no customer-pricing migration) a request carries no quote, so the owner supplies the price.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const BASE_DB = require('./helpers/dbTargetSafety').assertScratchDatabase();
const { RELAY_SECRET, networkStatedBy } = require('./helpers/relayNetwork');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const PROFILE = process.env.CHITRAKALA_SCHEMA_PROFILE;
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const NAME = `${BASE_DB}_w_pos01`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos8owner', password: password() };
const STAFF = { username: 'pos8seller', password: password() };

let db; let server; let ownerToken; let staffToken; let venue; let quoting;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos8-request-${next()}`;

const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const count = async (table, where = 'true', params = []) => (await one(`SELECT count(*)::int n FROM ${table} WHERE ${where}`, params)).n;

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
async function startServer() {
  const port = await freePort();
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: URL_, PORT: String(port), JWT_SECRET: JWT, NODE_ENV: 'test', POS_RECORDING: 'on', PRICING_EDGE_SECRET: RELAY_SECRET, ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) };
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
  // A country stated by the website is given as the relay would give it (ARCH-POS-14: only that is believed).
  const headers = { ...networkStatedBy(url, body), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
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

// ─── synthetic catalogue and requests ──────────────────────────────────────
async function mkArtwork(priceUsd = '100.00', { status = 'IN_STOCK' } = {}) {
  const id = `pos8-art-${next()}`;
  await q("INSERT INTO artworks (id, title, category, status, show_on_website, price, price_usd) VALUES ($1, $2, 'warli-art', $3, true, 5000, $4)",
    [id, `POS8 ${id}`, status, priceUsd]);
  return id;
}
async function mkUnit(artwork, { sizeId = null, status = 'AVAILABLE' } = {}) {
  return (await one('INSERT INTO physical_inventory (artwork_id, artwork_size_id, status) VALUES ($1, $2, $3) RETURNING id', [artwork, sizeId, status])).id;
}
const unitStatus = async (id) => (await one('SELECT status FROM physical_inventory WHERE id = $1', [id])).status;
const statuses = async (...ids) => Promise.all(ids.map(unitStatus));
const movements = async (id) => (await q('SELECT movement_type, reference_type FROM inventory_movements WHERE physical_inventory_id = $1 ORDER BY id', [id]))
  .map((m) => `${m.movement_type} ${m.reference_type}`);
const orderStatus = async (id) => (await one('SELECT status FROM order_requests WHERE id = $1', [id])).status;

// A request as the website records it: `quoted` is the US dollar price shown to the customer (null: none recorded).
async function mkRequest(lines, { status = 'CONFIRMED' } = {}) {
  const order = (await one("INSERT INTO order_requests (customer_name, customer_email, customer_phone, customer_message, status) VALUES ('Synthetic Buyer', 'buyer@example.invalid', '555 0100', 'Synthetic note', $1) RETURNING id", [status])).id;
  const items = [];
  for (const l of lines) {
    const item = (await one(
      `INSERT INTO order_request_items (order_request_id, artwork_id, artwork_size_id, quantity, snapshot_title, snapshot_price_usd, snapshot_availability)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [order, l.artwork, l.sizeId || null, l.quantity || 1, l.title || `Requested ${l.artwork}`, l.quoted === undefined ? '100.00' : l.quoted, l.availability || 'IN_STOCK'])).id;
    const quoted = l.quoted === undefined ? '100.00' : l.quoted;
    // These requests came from the United States, priced or not.
    if (quoting) await q("UPDATE order_request_items SET quote_country_code = 'US' WHERE id = $1", [item]);
    if (quoting && quoted !== null) {
      await q("UPDATE order_request_items SET quoted_currency = $2, quoted_unit_price = $3, quoted_line_total = $3::numeric * quantity, quote_country_code = 'US', quote_basis = 'USD_BASE' WHERE id = $1",
        [item, l.currency || 'USD', quoted]);
    }
    items.push(item);
  }
  return { id: order, items };
}
const reserve = async (request, item, unit) => is(await owner('POST', `/api/admin/order-requests/${request.id}/reserve`, { item_id: item, physical_inventory_id: unit }), 200);

// One item's choice. Without a recorded quote the owner gives the price.
const give = (item_id, { reserved = false, units = [], mto = 0, notSold = 0, price, discount, agreed = true, reason = 'synthetic: the customer agreed', decision } = {}) => ({
  item_id, include_reserved: reserved, unit_ids: units, made_to_order: mto, not_sold: notSold,
  ...(notSold > 0 && agreed ? { customer_agreed: true, not_sold_reason: reason } : {}),
  ...(decision ? { reserved_decision: decision } : {}),
  ...(price !== undefined ? { unit_price: price } : quoting || reserved + units.length + mto === 0 ? {} : { unit_price: '100.00' }),
  ...(discount ? { discount_amount: discount, discount_reason: 'synthetic goodwill' } : {}),
});
// Where the order items have no quote columns, no request's location is known, so each conversion states the US sale (D2).
const body = (items, extra = {}) => ({ client_request_id: requestId(), tax_location_id: venue, items, ...(quoting ? {} : { confirm_us_sale: true }), ...extra });
// Whoever may convert the request: a seller when it is quoted in US dollars, otherwise only the owner.
const seller = (method, url, payload) => (quoting ? api : owner)(method, url, payload);
const convert = async (request, items, extra) => is(await seller('POST', `/api/sales/requests/${request.id}`, body(items, extra)), 201);

async function pay(sale, amount, { verify = true, clientId = requestId(), token = staffToken } = {}) {
  const seen = is(await api('GET', `/api/sales/${sale.id}`, undefined, token), 200);
  const paid = is(await api('POST', `/api/sales/${sale.id}/payments`, { client_request_id: clientId, method: 'CASH', amount, entries_seen: seen.entry_count }, token), 201);
  if (verify) is(await api('POST', `/api/payments/${paid.payments.at(-1).id}/verify`, {}, token), 200);
  return paid;
}
// A website sale with made-to-order work or a delivery is completed only once the hand-over is confirmed.
const complete = (sale, body = { fulfilment_confirmed: true }) => api('POST', `/api/sales/${sale.id}/complete`, body);

async function failing(table, condition, work) {
  await q(`CREATE FUNCTION pos8_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`);
  await q(`CREATE TRIGGER pos8_fail BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW ${condition} EXECUTE FUNCTION pos8_fail()`);
  try { return await work(); } finally {
    await q(`DROP TRIGGER pos8_fail ON ${table}`);
    await q('DROP FUNCTION pos8_fail()');
  }
}

describe('POS-8: a website request becomes a sale', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 8 });
    db.on('error', () => {});
    quoting = await count('information_schema.columns', "table_name = 'order_request_items' AND column_name = 'quoted_unit_price'") === 1;
    await q("DELETE FROM pricing_settings WHERE key IN ('fx_rate', 'usd_multiplier')");
    await q("INSERT INTO pricing_settings (key, value) VALUES ('fx_rate', '1'), ('usd_multiplier', '1')");
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos8-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    server = await startServer();
    ownerToken = (await api('POST', '/api/auth/login', OWNER, null)).body.token;
    staffToken = (await api('POST', '/api/auth/login', STAFF, null)).body.token;
    assert.ok(ownerToken && staffToken);
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  it('before sales recording is turned on, a request is still fulfilled the old way', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }]);
    const unit = await mkUnit(art);
    await reserve(request, request.items[0], unit);
    assert.equal(is(await owner('GET', `/api/admin/order-requests/${request.id}`), 200).sales_required, false);
    is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'FULFILLED' }), 200);
    assert.deepEqual([await orderStatus(request.id), await unitStatus(unit)], ['FULFILLED', 'SOLD']);

    venue = (await one("INSERT INTO tax_locations (name, kind, state, county_code, delivery_taxable, created_by) VALUES ('POS8 synthetic venue', 'VENUE', 'TX', '121', false, 'synthetic') RETURNING id")).id;
    // A tax rate alone changes nothing: the owner has to turn sales recording on.
    const waiting = await mkRequest([{ artwork: await mkArtwork(), availability: 'MADE_TO_ORDER' }]);
    await q("INSERT INTO tax_rates (tax_location_id, state_rate, local_rate, effective_from, created_by) VALUES ($1, 0.0625, 0.02, '2020-01-01', 'synthetic')", [venue]);
    assert.equal(is(await owner('GET', `/api/admin/order-requests/${waiting.id}`), 200).sales_required, false, 'a tax rate does not switch it on');
    is(await owner('PATCH', `/api/admin/order-requests/${waiting.id}/status`, { status: 'FULFILLED' }), 200);
  });

  it('turning it on is the owner\'s explicit, permanent decision; it needs a tax rate and a reason', async () => {
    const before = is(await api('GET', '/api/sales/activation'), 200);
    assert.deepEqual([before.active, before.tax_ready], [false, true]);
    is(await api('POST', '/api/sales/activation', { confirm: true, note: 'Synthetic: rates verified' }), 403);
    is(await owner('POST', '/api/sales/activation', { note: 'Synthetic: rates verified' }), 400, 'INVALID_INPUT');
    is(await owner('POST', '/api/sales/activation', { confirm: true, note: 'short' }), 400);
    assert.equal(await count('pos_activation'), 0);
    // No rate in force: refused. (Retire the venue for a moment.)
    await q('UPDATE tax_locations SET active = false WHERE id = $1', [venue]);
    is(await owner('POST', '/api/sales/activation', { confirm: true, note: 'Synthetic: rates verified' }), 409, 'SETUP_INCOMPLETE');
    await q('UPDATE tax_locations SET active = true WHERE id = $1', [venue]);

    const both = await Promise.all([1, 2, 3].map(() => owner('POST', '/api/sales/activation', { confirm: true, note: 'Synthetic: rates verified' })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 200, 201], both.map((r) => r.text).join(' | '));
    assert.equal(await count('pos_activation'), 1);
    assert.equal(await count('sales_audit', "action = 'POS_ACTIVATED'"), 1);
    const now = is(await api('GET', '/api/sales/activation'), 200);
    assert.deepEqual([now.active, now.activated_by, now.note], [true, 'pos8owner', 'Synthetic: rates verified']);
    // It cannot be undone, by anyone, in the database.
    await assert.rejects(q('UPDATE pos_activation SET note = \'Synthetic: changed later\''), /permanent records/);
    await assert.rejects(q('DELETE FROM pos_activation'), /permanent records/);
    await assert.rejects(q('TRUNCATE pos_activation'), /permanent records/);
  });

  it('then a US request is fulfilled only through a sale, on the server and in the database', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art, availability: 'MADE_TO_ORDER' }]);
    const shown = is(await owner('GET', `/api/admin/order-requests/${request.id}`), 200);
    assert.deepEqual([shown.sales_required, shown.sale], [true, null]);
    is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'FULFILLED' }), 409, 'SALE_REQUIRED');
    await assert.rejects(q("UPDATE order_requests SET status = 'FULFILLED' WHERE id = $1", [request.id]), /record a sale to fulfil/);
    assert.equal(await orderStatus(request.id), 'CONFIRMED');
    // Everything else about an unsold request works as before.
    is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'QUOTE_SENT' }), 200);
    is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'CONFIRMED' }), 200);
    is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'CANCELLED' }), 200);
  });

  it('a request sent from the website, confirmed by the owner, becomes a held sale with its customer and quote', async () => {
    const art = await mkArtwork('120.00');
    const units = [await mkUnit(art), await mkUnit(art)];
    const sent = is(await api('POST', '/api/order-requests', {
      name: 'Synthetic Visitor', email: 'visitor@example.invalid', phone: '555 0111', country_code: 'US', items: [{ artwork_id: art, quantity: 2, displayed_unit_price: 120, displayed_currency: 'USD' }],
    }, null), 201).orderRequest;
    is(await seller('POST', `/api/sales/requests/${sent.id}`, body([give(sent.items[0].id, { units })])), 409, 'REQUEST_NOT_CONFIRMED', 'a new request is not sold');
    is(await owner('PATCH', `/api/admin/order-requests/${sent.id}/status`, { status: 'CONFIRMED' }), 200);

    // The catalogue price moves after the quote: the quote is what is charged.
    await q('UPDATE artworks SET price_usd = 500 WHERE id = $1', [art]);
    const listed = is(await api('GET', '/api/sales/requests'), 200).requests.find((r) => r.id === sent.id);
    assert.deepEqual([listed.sale_id, listed.pieces, listed.customer_name], [null, 2, 'Synthetic Visitor']);
    const preview = is(await api('GET', `/api/sales/requests/${sent.id}`), 200);
    assert.deepEqual([preview.items[0].quoted_price, preview.items[0].catalogue_price, preview.items[0].available_units, preview.items[0].made_to_order_allowed],
      [quoting ? '120.00' : null, '500.00', units, false]);

    const price = quoting ? undefined : '120.00';
    const sale = await convert({ id: sent.id }, [give(sent.items[0].id, { units, price })]);
    assert.deepEqual([sale.status, sale.channel, sale.order_request_id, sale.customer_name, sale.customer_email, sale.customer_phone, sale.total],
      ['OPEN', 'WEBSITE', sent.id, 'Synthetic Visitor', 'visitor@example.invalid', '555 0111', '259.80']);
    assert.deepEqual(sale.lines.map((l) => [l.line_type, l.unit_price, l.list_price, l.was_reserved_by_request]), [['UNIT', '120.00', '500.00', false], ['UNIT', '120.00', '500.00', false]]);
    assert.deepEqual(await statuses(...units), ['RESERVED', 'RESERVED']);
    assert.equal(await orderStatus(sent.id), 'CONFIRMED', 'fulfilled only when the sale is completed');
    if (quoting) {
      const quote = await one('SELECT quoted_unit_price, quoted_currency FROM order_request_items WHERE id = $1', [sent.items[0].id]);
      assert.deepEqual([quote.quoted_unit_price, quote.quoted_currency], ['120.00', 'USD'], 'the quote is not rewritten');
    }
  });

  it('a reserved piece passes to the sale without being released or reserved twice; deposit, balance, completion', async () => {
    const stock = await mkArtwork();
    const made = await mkArtwork('50.00', { status: 'MADE_TO_ORDER' });
    const request = await mkRequest([{ artwork: stock, quantity: 2 }, { artwork: made, quoted: '50.00', availability: 'MADE_TO_ORDER', quantity: 3 }]);
    const held = await mkUnit(stock); const extra = await mkUnit(stock);
    await reserve(request, request.items[0], held);
    const sale = await convert(request, [give(request.items[0], { reserved: true, units: [extra] }), give(request.items[1], { mto: 3, price: quoting ? undefined : '50.00' })]);

    assert.equal(sale.total, '378.88', '350.00 and 8.25% tax');
    assert.deepEqual(sale.lines.map((l) => [l.line_type, l.quantity, l.was_reserved_by_request]), [['UNIT', 1, true], ['UNIT', 1, false], ['MADE_TO_ORDER', 3, false]]);
    assert.deepEqual(await statuses(held, extra), ['RESERVED', 'RESERVED']);
    assert.deepEqual(await movements(held), ['RESERVED order_request'], 'no second hold and no release');
    assert.deepEqual(await movements(extra), ['RESERVED sale']);
    const audit = await one("SELECT details FROM sales_audit WHERE sale_id = $1 AND action = 'REQUEST_CONVERTED'", [sale.id]);
    assert.deepEqual([audit.details.order_request_id, audit.details.transferred, audit.details.reserved], [request.id, [held], [extra]]);

    await pay(sale, '100.00');
    const part = is(await api('GET', `/api/sales/${sale.id}`), 200);
    assert.deepEqual([part.status, part.payment_state, part.money.to_collect], ['OPEN', 'PARTIALLY_PAID', '278.88']);
    is(await complete(sale), 409, 'PAYMENT_INCOMPLETE');
    assert.equal(await orderStatus(request.id), 'CONFIRMED');

    // The older order actions are refused while the request is on a sale.
    for (const status of ['FULFILLED', 'CANCELLED', 'REVIEWING']) {
      const refused = is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status }), 409, 'ORDER_ON_SALE', status);
      assert.equal(refused.sale_id, sale.id);
    }
    is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'CONFIRMED' }), 200, undefined, 'no change is not a change');
    is(await owner('POST', `/api/admin/order-requests/${request.id}/release`, { item_id: request.items[0] }), 409, 'ORDER_ON_SALE');
    is(await owner('POST', `/api/admin/order-requests/${request.id}/reserve`, { item_id: request.items[1], physical_inventory_id: await mkUnit(made) }), 409, 'ORDER_ON_SALE');
    assert.equal(is(await owner('GET', `/api/admin/order-requests/${request.id}`), 200).sale.id, sale.id);
    assert.equal(is(await owner('GET', '/api/admin/order-requests'), 200).find((o) => o.id === request.id).sale.status, 'OPEN');

    await pay(sale, '278.88');
    const done = is(await complete(sale), 200);
    assert.deepEqual([done.status, done.money.balance_due], ['COMPLETED', '0.00']);
    assert.deepEqual(await statuses(held, extra), ['SOLD', 'SOLD']);
    assert.equal(await orderStatus(request.id), 'FULFILLED');
    assert.equal(await count('receipts', 'sale_id = $1', [sale.id]), 1, 'the receipt is issued by the usual service');
    assert.equal(is(await owner('GET', `/api/admin/order-requests/${request.id}`), 200).sale.status, 'COMPLETED');
    is(await complete(sale), 200, undefined, 'asked twice, completed once');
    assert.equal(await count('sales_audit', "sale_id = $1 AND action = 'REQUEST_FULFILLED'", [sale.id]), 1);
    is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'CANCELLED' }), 409);
    is(await seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[0], { notSold: 2 }), give(request.items[1], { notSold: 3 })])), 409, 'ALREADY_CONVERTED');
    assert.equal(is(await api('GET', `/api/sales/${sale.id}`), 200).request_record.outcome, 'FULFILLED');
  });

  it('a made-to-order request needs no piece: deposit now, balance before completion', async () => {
    const made = await mkArtwork('200.00', { status: 'MADE_TO_ORDER' });
    const request = await mkRequest([{ artwork: made, quoted: '200.00', availability: 'MADE_TO_ORDER' }]);
    const preview = is(await api('GET', `/api/sales/requests/${request.id}`), 200);
    assert.deepEqual([preview.items[0].made_to_order_allowed, preview.items[0].available_units], [true, []]);
    const sale = await convert(request, [give(request.items[0], { mto: 1, price: quoting ? undefined : '200.00' })],
      { delivery_charge: '10.00', ship_to: { state: 'TX', postal: '76201' } });
    assert.equal(sale.total, '226.50', 'delivery is not taxed at this venue');
    await pay(sale, '50.00');
    is(await complete(sale), 409, 'PAYMENT_INCOMPLETE');
    await pay(sale, '176.50');
    is(await complete(sale), 200);
    assert.equal(await orderStatus(request.id), 'FULFILLED');
  });

  it('the same conversion sent again, at once or later, makes one sale; a second conversion is refused', async () => {
    const art = await mkArtwork();
    const units = [await mkUnit(art), await mkUnit(art)];
    const request = await mkRequest([{ artwork: art }]);
    const same = body([give(request.items[0], { units: [units[0]] })]);
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => seller('POST', `/api/sales/requests/${request.id}`, same)));
    assert.deepEqual(answers.map((r) => r.status).sort(), [200, 200, 200, 200, 201], answers.map((r) => r.text).join(' | '));
    assert.equal(new Set(answers.map((r) => r.body.id)).size, 1);
    assert.equal(is(await seller('POST', `/api/sales/requests/${request.id}`, same), 200).id, answers[0].body.id);
    assert.equal(await count('sales', 'order_request_id = $1', [request.id]), 1);
    assert.equal(await count('sale_lines', 'sale_id = $1', [answers[0].body.id]), 1);
    const other = is(await seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[0], { units: [units[1]] })])), 409, 'ALREADY_CONVERTED');
    assert.equal(other.sale_id, answers[0].body.id);
    is(await seller('POST', `/api/sales/requests/${request.id}`, { ...same, items: [give(request.items[0], { units: [units[1]] })] }), 409, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await unitStatus(units[1]), 'AVAILABLE');
  });

  it('two conversions of one request at once, or two sales wanting one piece: exactly one wins', async () => {
    const art = await mkArtwork();
    const units = [await mkUnit(art), await mkUnit(art)];
    const request = await mkRequest([{ artwork: art }]);
    const both = await Promise.all(units.map((u) => seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[0], { units: [u] })]))));
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], both.map((r) => r.text).join(' | '));
    assert.equal(await count('sales', 'order_request_id = $1', [request.id]), 1);
    assert.equal(await count('physical_inventory', "artwork_id = $1 AND status = 'RESERVED'", [art]), 1);

    const art2 = await mkArtwork();
    const wanted = await mkUnit(art2);
    const [a, b] = [await mkRequest([{ artwork: art2 }]), await mkRequest([{ artwork: art2 }])];
    const race = await Promise.all([a, b].map((r) => seller('POST', `/api/sales/requests/${r.id}`, body([give(r.items[0], { units: [wanted] })]))));
    assert.deepEqual(race.map((r) => r.status).sort(), [201, 409], race.map((r) => r.text).join(' | '));
    assert.equal(await count('sale_lines', 'physical_inventory_id = $1 AND active', [wanted]), 1);
  });

  it('a conversion racing a cancellation of the request leaves one consistent result', async () => {
    for (let round = 0; round < 4; round += 1) {
      const art = await mkArtwork();
      const request = await mkRequest([{ artwork: art }]);
      const unit = await mkUnit(art);
      await reserve(request, request.items[0], unit);
      const [made, dropped] = await Promise.all([
        seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[0], { reserved: true })])),
        owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'CANCELLED' }),
      ]);
      if (made.status === 201) {
        is(dropped, 409, 'ORDER_ON_SALE');
        assert.deepEqual([await orderStatus(request.id), await unitStatus(unit)], ['CONFIRMED', 'RESERVED']);
      } else {
        is(dropped, 200);
        is(made, 409);
        assert.deepEqual([await orderStatus(request.id), await unitStatus(unit), await count('sales', 'order_request_id = $1', [request.id])], ['CANCELLED', 'AVAILABLE', 0]);
      }
    }
  });

  it('cancelling the sale needs the money handled first, keeps the request pieces reserved, and allows a new sale', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art, quantity: 2 }]);
    const held = await mkUnit(art); const extra = await mkUnit(art);
    await reserve(request, request.items[0], held);
    const sale = await convert(request, [give(request.items[0], { reserved: true, units: [extra] })]);
    const paid = await pay(sale, '20.00');
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 409, 'PAYMENTS_HELD');
    is(await owner('POST', `/api/payments/${paid.payments[0].id}/void`, { reason: 'synthetic: returned' }), 200);
    const gone = is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 200);
    assert.deepEqual([gone.status, gone.lines.map((l) => l.was_reserved_by_request)], ['CANCELLED', [true, false]]);
    assert.deepEqual(await statuses(held, extra), ['RESERVED', 'AVAILABLE']);
    assert.equal(await orderStatus(request.id), 'CONFIRMED');
    assert.equal((await one('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [request.items[0]])).physical_inventory_id, held);

    const again = await convert(request, [give(request.items[0], { reserved: true, units: [extra] })]);
    assert.notEqual(again.id, sale.id);
    assert.deepEqual(await movements(held), ['RESERVED order_request']);
    is(await api('POST', `/api/sales/${again.id}/cancel`, { reason: 'synthetic' }), 200);
    is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'CANCELLED' }), 200);
    assert.deepEqual(await statuses(held, extra), ['AVAILABLE', 'AVAILABLE']);
  });

  it('a reserved piece the customer does not take goes back on sale only when the sale is completed, and is listed', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }, { artwork: art }]);
    const held = await mkUnit(art); const other = await mkUnit(art);
    await reserve(request, request.items[0], held);
    await reserve(request, request.items[1], other);
    is(await seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[0], { reserved: true }), give(request.items[1], { notSold: 1 })])), 400, 'RESERVED_DECISION_REQUIRED');
    const sale = await convert(request, [give(request.items[0], { reserved: true }), give(request.items[1], { notSold: 1, decision: 'RELEASE' })]);
    assert.deepEqual(await statuses(held, other), ['RESERVED', 'RESERVED']);
    await pay(sale, sale.total);
    is(await complete(sale), 200);
    assert.deepEqual(await statuses(held, other), ['SOLD', 'AVAILABLE']);
    assert.equal((await one('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [request.items[1]])).physical_inventory_id, null);
    assert.deepEqual(await movements(other), ['RESERVED order_request', 'RESERVATION_RELEASED order_request']);
    const audit = await one("SELECT details FROM sales_audit WHERE sale_id = $1 AND action = 'REQUEST_FULFILLED'", [sale.id]);
    assert.deepEqual(audit.details.released, [other]);
  });

  it('a quoted price is not changed; only the owner gives a discount or prices a request without a dollar quote', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }]);
    const unit = await mkUnit(art);
    const post = (who, choice) => who('POST', `/api/sales/requests/${request.id}`, body([choice]));
    if (quoting) {
      is(await post(api, give(request.items[0], { units: [unit], price: '80.00' })), 400, 'QUOTED_PRICE_FIXED');
      is(await post(owner, give(request.items[0], { units: [unit], price: '80.00' })), 400, 'QUOTED_PRICE_FIXED', 'the owner too');
      is(await post(api, give(request.items[0], { units: [unit], discount: '5.00' })), 403, 'DISCOUNT_OWNER_ONLY');
    }

    const rupees = await mkRequest([{ artwork: art, quoted: '8000.00', currency: 'INR' }]);
    const unquoted = await mkRequest([{ artwork: art, quoted: null }]);
    for (const other of [rupees, unquoted]) {
      const u = await mkUnit(art);
      const send = (who, price) => who('POST', `/api/sales/requests/${other.id}`, body([{ item_id: other.items[0], unit_ids: [u], unit_price: price }]));
      is(await send(api, undefined), 403, 'OWNER_PRICE_REQUIRED');
      is(await send(api, '90.00'), 403, 'OWNER_PRICE_REQUIRED', 'a seller cannot set one');
      is(await send(owner, undefined), 400, 'PRICE_REQUIRED', 'nothing is converted from rupees or taken from the catalogue');
      assert.equal(await unitStatus(u), 'AVAILABLE');
      assert.equal(is(await send(owner, '95.00'), 201).lines[0].unit_price, '95.00');
    }

    const sale = is(await post(owner, give(request.items[0], { units: [unit], discount: '5.00' })), 201);
    assert.deepEqual([sale.lines[0].unit_price, sale.lines[0].discount_amount, sale.lines[0].line_total], ['100.00', '5.00', '95.00']);
  });

  it('refuses what does not fit the request, and changes nothing', async () => {
    const art = await mkArtwork();
    const elsewhere = await mkUnit(await mkArtwork());
    const request = await mkRequest([{ artwork: art, quantity: 2 }]);
    const unit = await mkUnit(art);
    const item = request.items[0];
    const send = (items, extra) => seller('POST', `/api/sales/requests/${request.id}`, body(items, extra));
    is(await send([give(item, { units: [unit] })]), 400, 'QUANTITY_MISMATCH');
    is(await send([give(item, { units: [unit], notSold: 2 })]), 400, 'QUANTITY_MISMATCH');
    is(await send([give(item, { notSold: 2 })]), 400, 'NOTHING_TO_SELL');
    is(await send([give(item, { units: [unit, elsewhere] })]), 409, 'UNIT_MISMATCH');
    is(await send([give(item, { mto: 2 })]), 409, 'NOT_MADE_TO_ORDER');
    is(await send([give(item, { reserved: true, units: [unit] })]), 409, 'REQUEST_CHANGED');
    is(await send([give(item, { units: [unit], notSold: 1 }), give(item + 100000, { notSold: 1 })]), 409, 'REQUEST_CHANGED');
    is(await send([give(item, { units: [unit, unit] })]), 400, 'INVALID_INPUT');
    is(await send([give(item, { units: [unit], notSold: 1 })], { tax_location_id: undefined }), 400, 'INVALID_INPUT');
    is(await send([give(item, { units: [unit], notSold: 1 })], { delivery_charge: '5.00', ship_to: { state: 'CA' } }), 409, 'DELIVERY_STATE_MISMATCH');
    is(await send([give(item, { units: [await mkUnit(art, { status: 'SOLD' })], notSold: 1 })]), 409, 'UNIT_NOT_AVAILABLE');
    is(await seller('POST', '/api/sales/requests/999999', body([give(item, { notSold: 2 })])), 404, 'REQUEST_NOT_FOUND');
    for (const status of ['NEW', 'QUOTE_SENT', 'CANCELLED', 'FULFILLED']) {
      const old = await mkRequest([{ artwork: art }], { status });
      is(await seller('POST', `/api/sales/requests/${old.id}`, body([give(old.items[0], { units: [unit] })])), 409, 'REQUEST_NOT_CONFIRMED', status);
      assert.equal(await orderStatus(old.id), status, 'history is left as it was');
    }
    assert.deepEqual([await count('sales', 'order_request_id = $1', [request.id]), await unitStatus(unit), await orderStatus(request.id)], [0, 'AVAILABLE', 'CONFIRMED']);
    assert.equal((await api('GET', `/api/sales/requests/${request.id}`, undefined, null)).status, 401);
  });

  it('a failure in the middle of a conversion or a completion leaves nothing half done', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art, quantity: 2 }]);
    const held = await mkUnit(art); const extra = await mkUnit(art);
    await reserve(request, request.items[0], held);
    const payload = body([give(request.items[0], { reserved: true, units: [extra] })]);
    await failing('physical_inventory', `WHEN (NEW.id = ${extra})`, async () => {
      is(await seller('POST', `/api/sales/requests/${request.id}`, payload), 500, 'SERVER_ERROR');
    });
    assert.deepEqual([await count('sales', 'order_request_id = $1', [request.id]), ...await statuses(held, extra)], [0, 'RESERVED', 'AVAILABLE']);

    const sale = is(await seller('POST', `/api/sales/requests/${request.id}`, payload), 201, undefined, 'the same submission then succeeds');
    await pay(sale, sale.total);
    await failing('order_requests', `WHEN (NEW.id = ${request.id})`, async () => { is(await complete(sale), 500, 'SERVER_ERROR'); });
    assert.deepEqual([is(await api('GET', `/api/sales/${sale.id}`), 200).status, await orderStatus(request.id), ...await statuses(held, extra)],
      ['OPEN', 'CONFIRMED', 'RESERVED', 'RESERVED']);
    is(await complete(sale), 200);
    assert.deepEqual([await orderStatus(request.id), ...await statuses(held, extra)], ['FULFILLED', 'SOLD', 'SOLD']);
  });

  it('a payment whose answer was lost is found again and never recorded twice', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }]);
    const sale = await convert(request, [give(request.items[0], { units: [await mkUnit(art)] })]);
    const clientId = requestId();
    const entry = { client_request_id: clientId, method: 'ZELLE', amount: '25.00', reference: `SYN-${clientId}`, entries_seen: 0 };
    assert.equal(is(await api('GET', `/api/sales/${sale.id}/payments/outcome?client_request_id=${clientId}`), 200).outcome, 'NOT_RECORDED');
    is(await api('POST', `/api/sales/${sale.id}/payments`, entry), 201);
    is(await api('POST', `/api/sales/${sale.id}/payments`, entry), 200);
    assert.equal(is(await api('GET', `/api/sales/${sale.id}/payments/outcome?client_request_id=${clientId}`), 200).outcome, 'RECORDED');
    assert.equal(await count('payments', 'sale_id = $1', [sale.id]), 1);
  });

  // ─── POS-8 finalisation ──────────────────────────────────────────────────
  const place = async (name, extra = {}) => {
    const made = is(await owner('POST', '/api/admin/tax/locations', { name, kind: 'VENUE', state: 'TX', county_code: '121', ...extra }), 201);
    const id = made.id || (made.location && made.location.id);
    is(await owner('POST', `/api/admin/tax/locations/${id}/rates`, { state_rate_percent: '7', local_rate_percent: '0', effective_from: '2020-01-01', source_note: 'Synthetic rate' }), 201);
    return id;
  };
  const cents = (text) => Math.round(Number(text) * 100);

  it('delivery is taxed with the artwork by default; leaving it untaxed is a documented exception', async () => {
    is(await owner('POST', '/api/admin/tax/locations', { name: 'POS8 bad exception', kind: 'VENUE', state: 'TX', delivery_taxable: false }), 400);
    is(await owner('POST', '/api/admin/tax/locations', { name: 'POS8 bad exception', kind: 'VENUE', state: 'TX', delivery_taxable: false, delivery_exception_note: 'short' }), 400);
    const taxedId = await place('POS8 taxed venue');
    const exceptionId = await place('POS8 exception venue', { delivery_taxable: false, delivery_exception_note: 'Synthetic: rule verified for this place' });
    const rows_ = await q('SELECT id, delivery_taxable, delivery_exception_note FROM tax_locations WHERE id = ANY($1) ORDER BY id', [[taxedId, exceptionId]]);
    assert.deepEqual(rows_.map((r) => [r.delivery_taxable, r.delivery_exception_note]), [[true, null], [false, 'Synthetic: rule verified for this place']]);

    // $65 artwork + $10 delivery at 7%: tax is on $75 where delivery is taxed.
    const sell = async (location) => {
      const made = await mkArtwork('65.00', { status: 'MADE_TO_ORDER' });
      const request = await mkRequest([{ artwork: made, quoted: '65.00', availability: 'MADE_TO_ORDER' }]);
      return convert(request, [give(request.items[0], { mto: 1, price: quoting ? undefined : '65.00' })],
        { tax_location_id: location, delivery_charge: '10.00', ship_to: { state: 'TX', postal: '76201' } });
    };
    const taxed = await sell(taxedId);
    assert.deepEqual([taxed.tax_total, taxed.total, taxed.lines.map((l) => [l.line_type, l.taxable])], ['5.25', '80.25', [['MADE_TO_ORDER', true], ['DELIVERY', true]]]);
    const exempt = await sell(exceptionId);
    assert.deepEqual([exempt.tax_total, exempt.total, exempt.lines.map((l) => [l.line_type, l.taxable])], ['4.55', '79.55', [['MADE_TO_ORDER', true], ['DELIVERY', false]]]);
    // A location can be turned back to taxable; the exception note is then cleared.
    is(await owner('PUT', `/api/admin/tax/locations/${exceptionId}`, { name: 'POS8 exception venue', kind: 'VENUE', state: 'TX', county_code: '121', delivery_taxable: true, active: true }), 200);
    assert.deepEqual(Object.values(await one('SELECT delivery_taxable, delivery_exception_note FROM tax_locations WHERE id = $1', [exceptionId])), [true, null]);
  });

  it('a part left out must be agreed by the customer and explained, and is written on the sale', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }, { artwork: art }]);
    const a = await mkUnit(art);
    const send = (items) => seller('POST', `/api/sales/requests/${request.id}`, body(items));
    is(await send([give(request.items[0], { units: [a] }), give(request.items[1], { notSold: 1, agreed: false })]), 400, 'EXCLUSION_NOT_AGREED');
    is(await send([give(request.items[0], { units: [a] }), give(request.items[1], { notSold: 1, reason: 'no' })]), 400, 'EXCLUSION_REASON_REQUIRED');
    assert.deepEqual([await count('sales', 'order_request_id = $1', [request.id]), await unitStatus(a)], [0, 'AVAILABLE']);
    const sale = is(await send([give(request.items[0], { units: [a] }), give(request.items[1], { notSold: 1, reason: 'Synthetic: out of stock, customer agreed' })]), 201);
    const shown = is(await api('GET', `/api/sales/${sale.id}`), 200).request_record;
    assert.deepEqual(shown.exclusions.map((x) => [x.item_id, x.quantity, x.reason]), [[request.items[1], 1, 'Synthetic: out of stock, customer agreed']]);
    await pay(sale, sale.total);
    is(await complete(sale), 200);
    const done = is(await api('GET', `/api/sales/${sale.id}`), 200).request_record;
    assert.deepEqual([done.outcome, done.exclusions.length], ['FULFILLED', 1], 'the exclusion is still on the record after completion');
    assert.equal(await orderStatus(request.id), 'FULFILLED');
  });

  it('a reserved piece the customer does not take can be kept: the request stays open until the owner closes it', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }, { artwork: art }]);
    const sold = await mkUnit(art); const kept = await mkUnit(art);
    await reserve(request, request.items[0], sold);
    await reserve(request, request.items[1], kept);
    const sale = await convert(request, [give(request.items[0], { reserved: true }), give(request.items[1], { notSold: 1, decision: 'KEEP' })]);
    await pay(sale, sale.total);
    is(await complete(sale), 200);
    assert.deepEqual(await statuses(sold, kept), ['SOLD', 'RESERVED']);
    assert.equal(await orderStatus(request.id), 'CONFIRMED', 'not fulfilled: a piece is still owed');
    const record = is(await api('GET', `/api/sales/${sale.id}`), 200).request_record;
    assert.deepEqual([record.outcome, record.kept, record.reserved_decisions.map((d) => d.decision)], ['PART_SOLD', [kept], ['KEEP']]);
    assert.equal(is(await api('GET', '/api/sales/requests'), 200).requests.find((r) => r.id === request.id).part_sold, true);
    // No second sale, and the older actions still refuse.
    is(await seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[0], { notSold: 1 }), give(request.items[1], { units: [await mkUnit(art)] })])), 409, 'REQUEST_CHANGED');
    assert.equal(await count('sales', 'order_request_id = $1', [request.id]), 1, 'what was already sold cannot be sold again');
    is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'FULFILLED' }), 409);
    // Only the owner closes it, with a note; the piece goes back on sale with a movement.
    is(await api('POST', `/api/sales/requests/${request.id}/close`, { note: 'Synthetic: customer will not take it' }), 403);
    is(await owner('POST', `/api/sales/requests/${request.id}/close`, {}), 400);
    is(await owner('POST', `/api/sales/requests/${request.id}/close`, { note: 'Synthetic: customer will not take it' }), 200);
    assert.deepEqual([await orderStatus(request.id), ...await statuses(sold, kept)], ['FULFILLED', 'SOLD', 'AVAILABLE']);
    assert.ok((await movements(kept)).at(-1).startsWith('RESERVATION_RELEASED'));
    assert.equal((await one('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [request.items[1]])).physical_inventory_id, null);
    assert.equal((await one('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [request.items[0]])).physical_inventory_id, sold, 'the piece that was sold stays with its item');
    is(await owner('POST', `/api/sales/requests/${request.id}/close`, { note: 'Synthetic: customer will not take it' }), 200);
    assert.equal(await count('sales_audit', "sale_id = $1 AND action = 'REQUEST_REMAINDER_CLOSED'", [sale.id]), 1, 'closed once');
    assert.equal(is(await api('GET', `/api/sales/${sale.id}`), 200).request_record.outcome, 'CLOSED');
  });

  it('the customer later buys the piece that was kept: its reservation is carried into a follow-on sale and nothing is recorded twice', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }, { artwork: art }]);
    const sold = await mkUnit(art); const kept = await mkUnit(art);
    await reserve(request, request.items[0], sold);
    await reserve(request, request.items[1], kept);
    const first = await convert(request, [give(request.items[0], { reserved: true }), give(request.items[1], { notSold: 1, decision: 'KEEP' })]);
    await pay(first, first.total);
    is(await complete(first), 200);
    assert.deepEqual([await orderStatus(request.id), ...await statuses(sold, kept)], ['CONFIRMED', 'SOLD', 'RESERVED']);
    const firstFigures = { total: first.total, payments: await count('payments', 'sale_id = $1', [first.id]) };
    const keptMovements = await movements(kept);

    // The screen offers only what is left, and says what the earlier sale already dealt with.
    const offer = is(await seller('GET', `/api/sales/requests/${request.id}`), 200);
    assert.deepEqual([offer.sale, offer.follow_on.sale_id, offer.items.map((i) => i.item_id), offer.items[0].reserved_unit],
      [null, first.id, [request.items[1]], { id: kept, usable: true }]);
    assert.deepEqual(offer.follow_on.settled.map((x) => x.item_id), [request.items[0]]);
    assert.equal(is(await api('GET', '/api/sales/requests'), 200).requests.find((r) => r.id === request.id).part_sold, true);
    // The whole request cannot be sold again, nor recorded as a past sale; the older actions still refuse.
    is(await seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[0], { units: [await mkUnit(art)] }), give(request.items[1], { reserved: true })])), 409, 'REQUEST_CHANGED');
    is(await owner('POST', `/api/sales/requests/${request.id}`, { ...body([give(request.items[1], { reserved: true })]), historical: { sale_date: '2026-03-10', already_reported: false, state_tax: '0', local_tax: '0', payments: [{ method: 'CASH', amount: '100.00' }] } }), 409, 'ALREADY_CONVERTED');
    is(await owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'FULFILLED' }), 409);
    // Only the kept piece of this request can be sold: not other stock, not the piece already sold, not another request's piece.
    const other = await mkUnit(art);
    is(await seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[1], { units: [other] })])), 400, 'KEPT_PIECES_ONLY');
    is(await seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[0], { reserved: true })])), 409, 'REQUEST_CHANGED');
    const stranger = await mkRequest([{ artwork: art }]);
    const strangerUnit = await mkUnit(art); await reserve(stranger, stranger.items[0], strangerUnit);
    is(await seller('POST', `/api/sales/requests/${request.id}`, body([give(stranger.items[0], { reserved: true })])), 409, 'REQUEST_CHANGED');
    is(await seller('POST', `/api/sales/requests/${request.id}`, body([{ ...give(request.items[1], { reserved: true }), unit_ids: [strangerUnit] }])), 400, 'KEPT_PIECES_ONLY');
    assert.deepEqual([await count('sales', 'order_request_id = $1', [request.id]), ...await statuses(sold, other, strangerUnit)], [1, 'SOLD', 'AVAILABLE', 'RESERVED']);
    // The older screen reports the real status of each linked piece.
    const shown = is(await owner('GET', `/api/admin/order-requests/${request.id}`), 200).items.map((i) => [i.physical_inventory_id, i.physical_inventory_status]);
    assert.deepEqual(shown, [[sold, 'SOLD'], [kept, 'RESERVED']]);

    // The follow-on sale: one line, the kept piece, at its quoted price; the reservation passes to it without a new hold.
    const asked = body([give(request.items[1], { reserved: true })]);
    const second = is(await seller('POST', `/api/sales/requests/${request.id}`, asked), 201);
    assert.notEqual(second.id, first.id);
    assert.deepEqual(second.lines.map((l) => [l.physical_inventory_id, l.was_reserved_by_request, l.unit_price]), [[kept, true, '100.00']]);
    assert.deepEqual(await statuses(kept), ['RESERVED'], 'still reserved for the customer');
    assert.deepEqual(await movements(kept), keptMovements, 'no second hold, no release');
    assert.equal(is(await api('GET', `/api/sales/${second.id}`), 200).request_record.follow_on_of, first.id);
    // Sent again: the same sale. With a new id while it is open: refused. The owner cannot close the request under it.
    const made = is(await seller('POST', `/api/sales/requests/${request.id}`, asked), 200);
    assert.equal(made.id, second.id);
    is(await seller('POST', `/api/sales/requests/${request.id}`, { ...asked, client_request_id: requestId() }), 409, 'ALREADY_CONVERTED');
    is(await owner('POST', `/api/sales/requests/${request.id}/close`, { note: 'Synthetic: should be refused' }), 409, 'FOLLOW_ON_OPEN');
    assert.equal(await count('sales', "order_request_id = $1 AND status <> 'CANCELLED'", [request.id]), 2);
    // The list and the older request screen point at the sale that is open.
    assert.deepEqual([is(await api('GET', '/api/sales/requests'), 200).requests.find((r) => r.id === request.id).sale_id,
      is(await owner('GET', `/api/admin/order-requests/${request.id}`), 200).sale.id], [second.id, second.id]);

    // Its money is its own; the earlier sale is untouched.
    const paid = await pay(second, second.total);
    assert.equal(paid.payments.length, 1);
    assert.deepEqual([await count('payments', 'sale_id = $1', [first.id]), is(await api('GET', `/api/sales/${first.id}`), 200).total], [firstFigures.payments, firstFigures.total]);
    is(await complete(second), 200);
    assert.deepEqual([await orderStatus(request.id), ...await statuses(sold, kept)], ['FULFILLED', 'SOLD', 'SOLD']);
    assert.deepEqual(await movements(kept), [...keptMovements, 'SOLD sale'], 'one hold, one sale');
    assert.equal((await one('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [request.items[0]])).physical_inventory_id, sold, 'the first piece stays linked to its item');
    assert.equal(await count('sales_audit', "action = 'REQUEST_PART_FULFILLED' AND (details->>'order_request_id')::int = $1", [request.id]), 1);
    assert.equal(await count('sales_audit', "action = 'REQUEST_FULFILLED' AND (details->>'order_request_id')::int = $1", [request.id]), 1);
    assert.equal(await count('payments', 'sale_id = ANY($1)', [[first.id, second.id]]), 2, 'one payment each, none duplicated');
    const earlier = is(await api('GET', `/api/sales/${first.id}`), 200).request_record;
    assert.deepEqual([earlier.follow_on_sales.map((f) => f.id), earlier.request_status], [[second.id], 'FULFILLED']);
    // Finished: nothing more to sell, nothing to close.
    is(await seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[1], { reserved: true })])), 409, 'ALREADY_CONVERTED');
    is(await owner('POST', `/api/sales/requests/${request.id}/close`, { note: 'Synthetic: nothing is kept' }), 200);
    assert.equal(await count('sales_audit', "action = 'REQUEST_REMAINDER_CLOSED' AND (details->>'order_request_id')::int = $1", [request.id]), 0, 'nothing was kept, so nothing was closed');
    // The database itself refuses a further sale for a request with nothing kept, even from a build that knows nothing of this rule.
    await assert.rejects(q("INSERT INTO sales (client_request_id, channel, order_request_id, created_by) VALUES ($1, 'WEBSITE', $2, 'synthetic')", [requestId(), request.id]), /already on a sale/);
  });

  it('a follow-on sale may keep a further piece again; the request is fulfilled only when none is kept', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }, { artwork: art }, { artwork: art }]);
    const units = [await mkUnit(art), await mkUnit(art), await mkUnit(art)];
    for (let i = 0; i < 3; i += 1) await reserve(request, request.items[i], units[i]);
    const one_ = await convert(request, [give(request.items[0], { reserved: true }), give(request.items[1], { notSold: 1, decision: 'KEEP' }), give(request.items[2], { notSold: 1, decision: 'KEEP' })]);
    await pay(one_, one_.total); is(await complete(one_), 200);
    assert.equal(is(await seller('GET', `/api/sales/requests/${request.id}`), 200).items.length, 2);
    const two = await convert(request, [give(request.items[1], { reserved: true }), give(request.items[2], { notSold: 1, decision: 'KEEP' })]);
    await pay(two, two.total); is(await complete(two), 200);
    assert.deepEqual([await orderStatus(request.id), ...await statuses(...units)], ['CONFIRMED', 'SOLD', 'SOLD', 'RESERVED']);
    assert.equal((await one('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [request.items[0]])).physical_inventory_id, units[0]);
    assert.equal(is(await seller('GET', `/api/sales/requests/${request.id}`), 200).items.length, 1);
    const three = await convert(request, [give(request.items[2], { reserved: true })]);
    await pay(three, three.total); is(await complete(three), 200);
    assert.deepEqual([await orderStatus(request.id), ...await statuses(...units)], ['FULFILLED', 'SOLD', 'SOLD', 'SOLD']);
    assert.equal(await count('sales', 'order_request_id = $1', [request.id]), 3);
  });

  it('a follow-on sale cancelled leaves the piece kept; the owner may let it go instead; the two never both happen', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }, { artwork: art }]);
    const sold = await mkUnit(art); const kept = await mkUnit(art);
    await reserve(request, request.items[0], sold); await reserve(request, request.items[1], kept);
    const first = await convert(request, [give(request.items[0], { reserved: true }), give(request.items[1], { notSold: 1, decision: 'KEEP' })]);
    await pay(first, first.total); is(await complete(first), 200);
    const second = await convert(request, [give(request.items[1], { reserved: true })]);
    is(await api('POST', `/api/sales/${second.id}/cancel`, { reason: 'synthetic: customer changed their mind' }), 200);
    assert.deepEqual([await orderStatus(request.id), ...await statuses(kept)], ['CONFIRMED', 'RESERVED'], 'still kept for the customer');
    // Offered again; and the owner can still let it go.
    assert.equal(is(await seller('GET', `/api/sales/requests/${request.id}`), 200).follow_on.sale_id, first.id);
    // A conversion and a close at the same moment: exactly one wins, and the pieces agree with it.
    const [bought, closed] = await Promise.all([
      seller('POST', `/api/sales/requests/${request.id}`, body([give(request.items[1], { reserved: true })])),
      owner('POST', `/api/sales/requests/${request.id}/close`, { note: 'Synthetic: let it go' }),
    ]);
    assert.equal([bought, closed].filter((r) => r.status === 201 || r.status === 200).length >= 1, true, [bought.text, closed.text].join(' | '));
    if (bought.status === 201) {
      assert.equal(closed.status, 409, closed.text);
      assert.deepEqual([await orderStatus(request.id), ...await statuses(kept)], ['CONFIRMED', 'RESERVED']);
    } else {
      assert.equal(bought.status, 409, bought.text);
      assert.deepEqual([await orderStatus(request.id), ...await statuses(kept)], ['FULFILLED', 'AVAILABLE']);
    }
    // Two follow-ons at the same moment: one sale.
    const again = await mkRequest([{ artwork: art }, { artwork: art }]);
    const a = await mkUnit(art); const b = await mkUnit(art);
    await reserve(again, again.items[0], a); await reserve(again, again.items[1], b);
    const f = await convert(again, [give(again.items[0], { reserved: true }), give(again.items[1], { notSold: 1, decision: 'KEEP' })]);
    await pay(f, f.total); is(await complete(f), 200);
    const both = await Promise.all([1, 2, 3].map(() => seller('POST', `/api/sales/requests/${again.id}`, body([give(again.items[1], { reserved: true })]))));
    assert.equal(both.filter((r) => r.status === 201).length, 1, both.map((r) => r.text).join(' | '));
    assert.equal(await count('sales', "order_request_id = $1 AND status <> 'CANCELLED'", [again.id]), 2);
  });

  it('a discount is shared exactly across the quantity, the reserved piece and made-to-order items', async () => {
    const art = await mkArtwork('100.00');
    const three = await mkRequest([{ artwork: art, quantity: 3 }]);
    const units = [await mkUnit(art), await mkUnit(art), await mkUnit(art)];
    is(await owner('POST', `/api/sales/requests/${three.id}`, body([give(three.items[0], { units, discount: '300.01' })])), 400, 'DISCOUNT_TOO_LARGE');
    const sale = is(await owner('POST', `/api/sales/requests/${three.id}`, body([give(three.items[0], { units, discount: '10.00' })])), 201);
    const parts = sale.lines.map((l) => cents(l.discount_amount));
    assert.equal(parts.reduce((a, b) => a + b, 0), 1000, 'the whole discount, no more, no less');
    assert.ok(Math.max(...parts) - Math.min(...parts) <= 1, 'shared evenly to the cent');
    assert.equal(sale.lines.reduce((a, l) => a + cents(l.line_total), 0), 29000);
    assert.equal(cents(sale.total), 29000 + cents(sale.tax_total), 'the total and the tax agree with the lines');
    assert.deepEqual(sale.lines.map((l) => l.unit_price), ['100.00', '100.00', '100.00'], 'the quoted price is untouched');

    const art2 = await mkArtwork('100.00');
    const mixed = await mkRequest([{ artwork: art2, quantity: 2 }]);
    const held = await mkUnit(art2); const extra = await mkUnit(art2);
    await reserve(mixed, mixed.items[0], held);
    const two = is(await owner('POST', `/api/sales/requests/${mixed.id}`, body([give(mixed.items[0], { reserved: true, units: [extra], discount: '5.01' })])), 201);
    assert.deepEqual(two.lines.map((l) => cents(l.discount_amount)).sort(), [250, 251]);
    assert.equal(two.lines.reduce((a, l) => a + cents(l.line_total), 0), 19499);

    const made = await mkArtwork('100.00', { status: 'MADE_TO_ORDER' });
    const order = await mkRequest([{ artwork: made, quoted: '100.00', availability: 'MADE_TO_ORDER', quantity: 3 }]);
    const mto = is(await owner('POST', `/api/sales/requests/${order.id}`, body([give(order.items[0], { mto: 3, price: quoting ? undefined : '100.00', discount: '10.00' })])), 201);
    assert.deepEqual(mto.lines.map((l) => [l.line_type, l.quantity, l.discount_amount, l.line_total]), [['MADE_TO_ORDER', 3, '10.00', '290.00']]);
  });

  it('made-to-order and delivered work is completed only once the hand-over is confirmed', async () => {
    const made = await mkArtwork('200.00', { status: 'MADE_TO_ORDER' });
    const request = await mkRequest([{ artwork: made, quoted: '200.00', availability: 'MADE_TO_ORDER' }]);
    const sale = await convert(request, [give(request.items[0], { mto: 1, price: quoting ? undefined : '200.00' })], { delivery_charge: '10.00', ship_to: { state: 'TX', postal: '76201' } });
    await pay(sale, sale.total);
    const open = is(await api('GET', `/api/sales/${sale.id}`), 200);
    assert.deepEqual(open.fulfilment_needed, { made_to_order: true, delivered: true });
    is(await complete(sale, {}), 409, 'FULFILMENT_NOT_CONFIRMED');
    assert.deepEqual([is(await api('GET', `/api/sales/${sale.id}`), 200).status, await orderStatus(request.id)], ['OPEN', 'CONFIRMED']);
    is(await complete(sale), 200);
    assert.equal(await count('sales_audit', "sale_id = $1 AND action = 'SALE_COMPLETED' AND details ? 'fulfilment_confirmed'", [sale.id]), 1, 'the confirmation is audited');

    // A piece handed over at once needs no such confirmation.
    const art = await mkArtwork();
    const plain = await convert(await mkRequest([{ artwork: art }]), [give((await one('SELECT id FROM order_request_items ORDER BY id DESC LIMIT 1')).id, { units: [await mkUnit(art)] })]);
    await pay(plain, plain.total);
    assert.equal(is(await api('GET', `/api/sales/${plain.id}`), 200).fulfilment_needed, null);
    is(await complete(plain, {}), 200);
  });

  it('a request already paid for and delivered is recorded with its real dates, once, and moves stock once', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }]);
    const unit = await mkUnit(art);
    await reserve(request, request.items[0], unit);
    const past = { sale_date: '2026-03-10', already_reported: false, state_tax: '6.25', local_tax: '2.00', payments: [{ method: 'CASH', amount: '50.00', received_date: '2026-03-10' }, { method: 'ZELLE', amount: '58.25', reference: 'SYN-PAST-1', received_date: '2026-03-12' }] };
    const asked = { ...body([give(request.items[0], { reserved: true })]), historical: past };
    is(await api('POST', `/api/sales/requests/${request.id}`, asked), 403, 'OWNER_ONLY');
    is(await owner('POST', `/api/sales/requests/${request.id}`, { ...asked, historical: { ...past, payments: [past.payments[0]] } }), 409, 'PAYMENT_INCOMPLETE');
    is(await owner('POST', `/api/sales/requests/${request.id}`, { ...asked, historical: { ...past, sale_date: '2999-01-01' } }), 400);
    assert.deepEqual([await count('sales', 'order_request_id = $1', [request.id]), await unitStatus(unit), await orderStatus(request.id)], [0, 'RESERVED', 'CONFIRMED']);

    const sale = is(await owner('POST', `/api/sales/requests/${request.id}`, asked), 201);
    assert.deepEqual([sale.status, sale.channel, sale.sale_date, sale.order_request_id, sale.total], ['COMPLETED', 'HISTORICAL', '2026-03-10', request.id, '108.25']);
    assert.deepEqual(sale.payments.map((p) => [p.method, p.amount, p.status]), [['CASH', '50.00', 'VERIFIED'], ['ZELLE', '58.25', 'VERIFIED']]);
    const days = await q("SELECT (received_at AT TIME ZONE 'America/New_York')::date::text AS day FROM payments WHERE sale_id = $1 ORDER BY id", [sale.id]);
    assert.deepEqual(days.map((d) => d.day), ['2026-03-10', '2026-03-12'], 'the real payment dates');
    assert.deepEqual([await orderStatus(request.id), await unitStatus(unit)], ['FULFILLED', 'SOLD']);
    assert.deepEqual(await movements(unit), ['RESERVED order_request', 'SOLD sale'], 'one hold, one sale, nothing twice');

    // Sent again, or again with a new id: nothing is recorded twice.
    assert.equal(is(await owner('POST', `/api/sales/requests/${request.id}`, asked), 200).id, sale.id);
    is(await owner('POST', `/api/sales/requests/${request.id}`, { ...asked, client_request_id: requestId() }), 409, 'ALREADY_CONVERTED');
    is(await owner('POST', '/api/sales/historical', { client_request_id: requestId(), sale_date: '2026-03-10', already_reported: false, tax_location_id: venue, state_tax: '6.25', local_tax: '2.00',
      lines: [{ line_type: 'UNIT', physical_inventory_id: unit, unit_price: '100.00' }], payments: past.payments }), 409);
    assert.deepEqual([await count('sales', 'order_request_id = $1', [request.id]), await count('payments', 'sale_id = $1', [sale.id]), (await movements(unit)).length], [1, 2, 2]);
    assert.equal(await count('sales_audit', "sale_id = $1 AND action = 'REQUEST_CONVERTED'", [sale.id]), 1);

    // Made-to-order or delivered work is recorded only with the owner's word that the customer has it.
    const made = await mkArtwork('100.00', { status: 'MADE_TO_ORDER' });
    const order = await mkRequest([{ artwork: made, quoted: '100.00', availability: 'MADE_TO_ORDER' }]);
    const wanted = { ...body([give(order.items[0], { mto: 1, price: quoting ? undefined : '100.00' })]), historical: { ...past, payments: [{ method: 'CASH', amount: '108.25', received_date: '2026-03-11' }] } };
    is(await owner('POST', `/api/sales/requests/${order.id}`, wanted), 409, 'FULFILMENT_NOT_CONFIRMED');
    const delivered = is(await owner('POST', `/api/sales/requests/${order.id}`, { ...wanted, historical: { ...wanted.historical, fulfilment_confirmed: true } }), 201);
    assert.deepEqual([delivered.status, await orderStatus(order.id)], ['COMPLETED', 'FULFILLED']);
  });

  it('a past-sale entry racing an ordinary conversion or a cancellation leaves exactly one result', async () => {
    for (let round = 0; round < 3; round += 1) {
      const art = await mkArtwork();
      const request = await mkRequest([{ artwork: art }]);
      const unit = await mkUnit(art);
      await reserve(request, request.items[0], unit);
      const past = { sale_date: '2026-03-10', already_reported: false, state_tax: '6.25', local_tax: '2.00', payments: [{ method: 'CASH', amount: '108.25' }] };
      const [asPast, asSale, dropped] = await Promise.all([
        owner('POST', `/api/sales/requests/${request.id}`, { ...body([give(request.items[0], { reserved: true })]), historical: past }),
        owner('POST', `/api/sales/requests/${request.id}`, body([give(request.items[0], { reserved: true })])),
        owner('PATCH', `/api/admin/order-requests/${request.id}/status`, { status: 'CANCELLED' }),
      ]);
      const wins = [asPast, asSale].filter((r) => r.status === 201).length;
      assert.ok(wins <= 1, [asPast.text, asSale.text].join(' | '));
      assert.equal(await count('sales', "order_request_id = $1 AND status <> 'CANCELLED'", [request.id]), wins);
      assert.equal(await count('sales', 'order_request_id = $1', [request.id]) <= 1, true);
      if (wins) assert.equal(dropped.status, 409);
      assert.equal(await count('inventory_movements', "physical_inventory_id = $1 AND movement_type = 'SOLD'", [unit]) <= 1, true);
    }
  });

  it('a request quoted for another country keeps the older way; an unknown country is treated as the US', async () => {
    if (!quoting) return;
    const art = await mkArtwork();
    const abroad = await mkRequest([{ artwork: art }]);
    await q("UPDATE order_request_items SET quote_country_code = 'GB', quote_basis = 'USD_INTL_15' WHERE order_request_id = $1", [abroad.id]);
    const unit = await mkUnit(art);
    await reserve(abroad, abroad.items[0], unit);
    assert.equal(is(await owner('GET', `/api/admin/order-requests/${abroad.id}`), 200).sales_required, false);
    is(await owner('PATCH', `/api/admin/order-requests/${abroad.id}/status`, { status: 'FULFILLED' }), 200);
    assert.deepEqual([await orderStatus(abroad.id), await unitStatus(unit)], ['FULFILLED', 'SOLD']);

    const unknown = await mkRequest([{ artwork: art }]);
    await q('UPDATE order_request_items SET quote_country_code = NULL WHERE order_request_id = $1', [unknown.id]);
    assert.equal(is(await owner('GET', `/api/admin/order-requests/${unknown.id}`), 200).sales_required, true);
    is(await owner('PATCH', `/api/admin/order-requests/${unknown.id}/status`, { status: 'FULFILLED' }), 409, 'SALE_REQUIRED');

    const mixed = await mkRequest([{ artwork: art }, { artwork: art }]);
    await q("UPDATE order_request_items SET quote_country_code = 'GB' WHERE id = $1", [mixed.items[0]]);
    assert.equal(is(await owner('GET', `/api/admin/order-requests/${mixed.id}`), 200).sales_required, true, 'only a request that is wholly non-US keeps the older way');
    await assert.rejects(q("UPDATE order_requests SET status = 'FULFILLED' WHERE id = $1", [mixed.id]), /record a sale to fulfil/);
    assert.equal(is(await api('GET', '/api/sales/activation'), 200).open_us_requests >= 2, true);
  });

  it('a blank, malformed, lower-case or unknown quote country can never get a request out of recording its sale', async () => {
    if (!quoting) return;
    const art = await mkArtwork();
    const required = async (code) => {
      const r = await mkRequest([{ artwork: art }]);
      await q('UPDATE order_request_items SET quote_country_code = $2 WHERE order_request_id = $1', [r.id, code]);
      const unit = await mkUnit(art);
      await reserve(r, r.items[0], unit);
      const shown = is(await owner('GET', `/api/admin/order-requests/${r.id}`), 200).sales_required;
      const answer = await owner('PATCH', `/api/admin/order-requests/${r.id}/status`, { status: 'FULFILLED' });
      const direct = await q("UPDATE order_requests SET status = 'FULFILLED' WHERE id = $1", [r.id]).then(() => 'allowed', (e) => (/record a sale to fulfil/.test(e.message) ? 'refused' : e.message));
      const left = [await orderStatus(r.id), await unitStatus(unit)];
      return { shown, answer: answer.status, code: answer.body && answer.body.code, direct, left };
    };
    for (const code of [null, '', ' ', 'XX', 'ZZ', '00', '1A', 'us', 'Us', 'u', 'gb', 'in', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'US']) {
      assert.deepEqual(await required(code), { shown: true, answer: 409, code: 'SALE_REQUIRED', direct: 'refused', left: ['CONFIRMED', 'RESERVED'] }, `code ${JSON.stringify(code)} counts as the US`);
    }
    // The column itself takes no longer text, so 'USA' never reaches it.
    const long = await mkRequest([{ artwork: art }]);
    await assert.rejects(q("UPDATE order_request_items SET quote_country_code = 'USA' WHERE order_request_id = $1", [long.id]), /too long/);
    // A request with no items at all is also treated as the US.
    const empty = (await one("INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('Synthetic Buyer', 'buyer@example.invalid', 'CONFIRMED') RETURNING id")).id;
    assert.equal(is(await owner('GET', `/api/admin/order-requests/${empty}`), 200).sales_required, true);
    // Only a listed country other than the US keeps the older way, and only when every item is quoted for one.
    for (const code of ['GB', 'IN', 'CA', 'DE', 'AU']) {
      const r = await mkRequest([{ artwork: art }]);
      await q('UPDATE order_request_items SET quote_country_code = $2 WHERE order_request_id = $1', [r.id, code]);
      assert.equal(is(await owner('GET', `/api/admin/order-requests/${r.id}`), 200).sales_required, false, code);
    }
    const half = await mkRequest([{ artwork: art }, { artwork: art }]);
    await q("UPDATE order_request_items SET quote_country_code = 'GB' WHERE id = $1", [half.items[0]]);
    await q("UPDATE order_request_items SET quote_country_code = '' WHERE id = $1", [half.items[1]]);
    assert.equal(is(await owner('GET', `/api/admin/order-requests/${half.id}`), 200).sales_required, true, 'one blank item makes the whole request US');
    // The same rule counts what the owner is warned about at activation.
    assert.equal(await one('SELECT pos01_request_is_us($1) AS us', [half.id]).then((x) => x.us), true);
  });

  it('an India website inquiry stays unpriced and becomes a sale only when a United States sale is stated', async () => {
    if (!quoting) return;
    const art = await mkArtwork('120.00');
    // Sent from a connection in India, as the website's relay reports it: no price is recorded, whatever the body says.
    const sent = is(await api('POST', '/api/order-requests', {
      name: 'Synthetic India Visitor', email: 'india@example.invalid', country_code: 'IN', items: [{ artwork_id: art, quantity: 1 }],
    }, null), 201).orderRequest;
    const stored = await one('SELECT quoted_unit_price, quoted_currency, quote_country_code FROM order_request_items WHERE order_request_id = $1', [sent.id]);
    assert.deepEqual([stored.quoted_unit_price, stored.quoted_currency, stored.quote_country_code], [null, null, 'IN']);
    is(await owner('PATCH', `/api/admin/order-requests/${sent.id}/status`, { status: 'CONFIRMED' }), 200);
    assert.equal(await count('sales', 'order_request_id = $1', [sent.id]), 0, 'confirming it records no sale');

    const preview = is(await api('GET', `/api/sales/requests/${sent.id}`), 200);
    assert.deepEqual([preview.request.outside_us, preview.request.access_country, preview.items[0].quoted_price], [true, 'IN', null]);
    const listed = is(await api('GET', '/api/sales/requests'), 200).requests.find((r) => r.id === sent.id);
    assert.deepEqual([listed.outside_us, listed.access_country], [true, 'IN']);

    const unit = await mkUnit(art);
    const item = sent.items[0].id;
    const asked = () => body([give(item, { units: [unit], price: '120.00' })]);
    for (const extra of [{}, { confirm_us_sale: false }]) {
      is(await owner('POST', `/api/sales/requests/${sent.id}`, { ...asked(), ...extra }), 409, 'US_SALE_NOT_CONFIRMED');
    }
    const past = { historical: { sale_date: (await one("SELECT ((now() AT TIME ZONE 'America/New_York')::date - 3)::text AS d")).d, state_tax: '0', local_tax: '0', already_reported: false, payments: [] } };
    is(await owner('POST', `/api/sales/requests/${sent.id}`, { ...asked(), ...past }), 409, 'US_SALE_NOT_CONFIRMED', 'the past-sale entry asks the same');
    assert.deepEqual([await count('sales', 'order_request_id = $1', [sent.id]), await unitStatus(unit)], [0, 'AVAILABLE']);

    const sale = is(await owner('POST', `/api/sales/requests/${sent.id}`, { ...asked(), confirm_us_sale: true }), 201);
    assert.equal(sale.status, 'OPEN');
    const written = await one("SELECT details FROM sales_audit WHERE action = 'SALE_CREATED' AND sale_id = $1", [sale.id]);
    assert.equal(written.details.us_sale_confirmed_for_connection_in, 'IN');
  });

  it('only a request known to come from the United States needs no such statement', async () => {
    if (!quoting) return;
    const art = await mkArtwork();
    // [stored country, outside the United States, location unknown]
    for (const [code, outside, unknown] of [['US', false, false], ['PR', false, false], ['GB', true, false], ['XK', true, false], ['ZZ', false, true], [null, false, true], ['', false, true]]) {
      const r = await mkRequest([{ artwork: art }]);
      await q('UPDATE order_request_items SET quote_country_code = $2 WHERE order_request_id = $1', [r.id, code]);
      const seen = is(await api('GET', `/api/sales/requests/${r.id}`), 200).request;
      assert.deepEqual([seen.outside_us, seen.location_unknown], [outside, unknown], String(code));
      const listed = is(await api('GET', '/api/sales/requests'), 200).requests.find((x) => x.id === r.id);
      assert.deepEqual([listed.outside_us, listed.location_unknown], [outside, unknown], `list: ${code}`);
      const answer = await owner('POST', `/api/sales/requests/${r.id}`, body([give(r.items[0], { units: [await mkUnit(art)] })]));
      if (outside || unknown) is(answer, 409, 'US_SALE_NOT_CONFIRMED', String(code));
      else is(answer, 201, null, String(code));
    }
  });

  it('a request from an unconfirmed location is recorded once it is stated to be a United States sale, and the history says so', async () => {
    if (!quoting) return;
    const art = await mkArtwork();
    const r = await mkRequest([{ artwork: art }]);
    await q("UPDATE order_request_items SET quote_country_code = 'ZZ' WHERE order_request_id = $1", [r.id]);
    const sale = is(await owner('POST', `/api/sales/requests/${r.id}`, { ...body([give(r.items[0], { units: [await mkUnit(art)] })]), confirm_us_sale: true }), 201);
    assert.equal((await one("SELECT details FROM sales_audit WHERE action = 'SALE_CREATED' AND sale_id = $1", [sale.id])).details.us_sale_confirmed_for_connection_in, 'unknown');
  });

  it('where no quote country is stored, the location is never assumed to be the United States', async () => {
    if (quoting) return;
    const art = await mkArtwork();
    const r = await mkRequest([{ artwork: art }]);
    const seen = is(await api('GET', `/api/sales/requests/${r.id}`), 200).request;
    assert.deepEqual([seen.outside_us, seen.location_unknown, seen.access_country], [false, true, null]);
    const unit = await mkUnit(art);
    is(await owner('POST', `/api/sales/requests/${r.id}`, body([give(r.items[0], { units: [unit] })], { confirm_us_sale: false })), 409, 'US_SALE_NOT_CONFIRMED');
    assert.deepEqual([await count('sales', 'order_request_id = $1', [r.id]), await unitStatus(unit)], [0, 'AVAILABLE']);
  });

  it('each discount is kept in the history with its amount and reason, and the quote itself is not rewritten', async () => {
    const art = await mkArtwork('120.00');
    const r = await mkRequest([{ artwork: art }]);
    const sale = is(await owner('POST', `/api/sales/requests/${r.id}`, body([give(r.items[0], { units: [await mkUnit(art)], discount: '10.00' })])), 201);
    const written = await one("SELECT created_by, details FROM sales_audit WHERE action = 'SALE_CREATED' AND sale_id = $1", [sale.id]);
    assert.deepEqual(written.details.discounts.map((d) => [d.amount, d.reason]), [['10.00', 'synthetic goodwill']]);
    assert.ok(written.created_by, 'who gave it');
    if (quoting) assert.equal((await one('SELECT quoted_unit_price FROM order_request_items WHERE id = $1', [r.items[0]])).quoted_unit_price, '100.00');
  });

  it('returned money is its own record, distinct from a payment voided as a mistake', async () => {
    const art = await mkArtwork();
    const request = await mkRequest([{ artwork: art }]);
    const sale = await convert(request, [give(request.items[0], { units: [await mkUnit(art)] })]);
    const paid = await pay(sale, '40.00');
    const payment = paid.payments[0];
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 409, 'PAYMENTS_HELD');
    const returned = is(await owner('POST', `/api/payments/${payment.id}/refund`, { client_request_id: requestId(), method: 'CASH', amount: '40.00' }), 201);
    assert.deepEqual(returned.payments.map((p) => [p.kind, p.amount]), [['PAYMENT', '40.00'], ['REFUND', '40.00']]);
    // The same return sent again is one return.
    const again = is(await owner('POST', `/api/payments/${payment.id}/refund`, { client_request_id: returned.payments[1].client_request_id || (await one("SELECT client_request_id FROM payments WHERE kind = 'REFUND' AND sale_id = $1", [sale.id])).client_request_id, method: 'CASH', amount: '40.00' }), 200);
    assert.equal(again.payments.filter((p) => p.kind === 'REFUND').length, 1);
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic: customer withdrew' }), 200);
    assert.equal(await count('payments', "sale_id = $1 AND status = 'VOID'", [sale.id]), 0, 'a return is not a void');
  });
});
