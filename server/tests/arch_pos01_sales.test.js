'use strict';
// ARCH-POS-01 (POS-3): the sales core on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos01_sales.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Sales records can never be
// deleted, so the suite works in its own database named <that name>_s_pos01 and drops it. Synthetic data only.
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
const NAME = `${BASE_DB}_s_pos01`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos3owner', password: password() };
const STAFF = { username: 'pos3seller', password: password() };

let db; let server; let ownerToken; let staffToken; let venue; let noRate; let sizeUsdStored;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos3-request-${next()}`;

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
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill(), running: () => child.exitCode === null };
}
async function api(method, url, body, token = staffToken) {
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

// ─── synthetic catalogue ───────────────────────────────────────────────────
async function mkArtwork(priceUsd = '100.00', { sizes } = {}) {
  const id = `pos3-art-${next()}`;
  await q("INSERT INTO artworks (id, title, category, price, price_usd) VALUES ($1, $2, 'warli-art', 5000, $3)", [id, `POS3 ${id}`, priceUsd]);
  const sizeIds = [];
  for (const [label, usd] of sizes || []) {
    // With rate and multiplier 1 (set below) a size's INR price is its USD price, also on the schema without stored USD prices.
    const sizeId = (await one('INSERT INTO artwork_sizes (artwork_id, size_label, price) VALUES ($1, $2, $3) RETURNING id', [id, label, usd])).id;
    if (sizeUsdStored) await q('UPDATE artwork_sizes SET price_usd = $2 WHERE id = $1', [sizeId, usd]);
    sizeIds.push(sizeId);
  }
  return { id, sizeIds };
}
async function mkUnit({ price = '100.00', status = 'AVAILABLE', artwork, sizeId = null } = {}) {
  const a = artwork || (await mkArtwork(price)).id;
  const u = await one('INSERT INTO physical_inventory (artwork_id, artwork_size_id, status) VALUES ($1, $2, $3) RETURNING id', [a, sizeId, status]);
  return { id: u.id, artwork: a };
}
const unitStatus = async (id) => (await one('SELECT status FROM physical_inventory WHERE id = $1', [id])).status;
const movements = async (id) => (await q("SELECT movement_type, reference_type, reference_id FROM inventory_movements WHERE physical_inventory_id = $1 ORDER BY id", [id]));

const unitLine = (unit, extra = {}) => ({ line_type: 'UNIT', physical_inventory_id: unit.id, ...extra });
const cart = (lines, extra = {}) => ({ client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: venue, lines, ...extra });
const draft = async (lines, extra) => is(await api('POST', '/api/sales', cart(lines, extra)), 201);
const hold = async (sale) => is(await api('POST', `/api/sales/${sale.id}/hold`, {}), 200);
const held = async (lines, extra) => hold(await draft(lines, extra));
// Payment screens and routes come with POS-4: the money is recorded directly, as verified.
async function payInFull(sale, amount = sale.total) {
  await q(
    `INSERT INTO payments (sale_id, kind, method, amount, status, client_request_id, received_at, verified_by, verified_at, created_by)
     VALUES ($1, 'PAYMENT', 'CASH', $2, 'VERIFIED', $3, now(), 'pos3seller', now(), 'pos3seller')`,
    [sale.id, amount, requestId()]);
}
// Makes the next write of one kind fail inside the database, to prove that nothing of the action remains.
async function failing(table, condition, work) {
  await q(`CREATE FUNCTION pos3_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`);
  await q(`CREATE TRIGGER pos3_fail BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW ${condition} EXECUTE FUNCTION pos3_fail()`);
  try { return await work(); } finally {
    await q(`DROP TRIGGER pos3_fail ON ${table}`);
    await q('DROP FUNCTION pos3_fail()');
  }
}
const state = async (saleId, units) => ({
  sale: await one('SELECT status, version, total, completed_at IS NOT NULL AS completed FROM sales WHERE id = $1', [saleId]),
  lines: await q('SELECT id, active, tax_amount FROM sale_lines WHERE sale_id = $1 ORDER BY id', [saleId]),
  units: await Promise.all(units.map((u) => unitStatus(u.id))),
  movements: await count('inventory_movements'),
  audit: await count('sales_audit'),
});

describe('POS-3: the sales core', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 8 });
    db.on('error', () => {});
    sizeUsdStored = await count('information_schema.columns', "table_name = 'artwork_sizes' AND column_name = 'price_usd'") === 1;
    await q("DELETE FROM pricing_settings WHERE key IN ('fx_rate', 'usd_multiplier')");
    await q("INSERT INTO pricing_settings (key, value) VALUES ('fx_rate', '1'), ('usd_multiplier', '1')");
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos3-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    const place = async (name, rated) => {
      const id = (await one("INSERT INTO tax_locations (name, kind, state, county_code, delivery_taxable, created_by) VALUES ($1, 'VENUE', 'TX', '121', false, 'synthetic') RETURNING id", [name])).id;
      if (rated) await q("INSERT INTO tax_rates (tax_location_id, state_rate, local_rate, effective_from, created_by) VALUES ($1, 0.0625, 0.02, '2020-01-01', 'synthetic')", [id]);
      return id;
    };
    venue = await place('POS3 synthetic venue', true);
    noRate = await place('POS3 synthetic venue without a rate', false);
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

  it('sells several artworks on one sale: piece, sized piece, made-to-order, custom and delivery lines', async () => {
    const a = await mkUnit({ price: '100.00' });
    const sized = await mkArtwork('999.00', { sizes: [['Small', '40.00'], ['Large', '80.00']] });
    const b = await mkUnit({ artwork: sized.id, sizeId: sized.sizeIds[1] });
    const made = await mkArtwork('50.00');
    const sale = is(await owner('POST', '/api/sales', cart([
      unitLine(a, { discount_amount: '10.00', discount_reason: 'synthetic exhibition offer' }),
      unitLine(b),
      { line_type: 'MADE_TO_ORDER', artwork_id: made.id, quantity: 3 },
      { line_type: 'CUSTOM', title: 'Synthetic framing', unit_price: '25.00' },
      { line_type: 'DELIVERY', unit_price: '15.00' },
    ], { ship_to: { state: 'TX' } })), 201);
    assert.deepEqual(sale.lines.map((l) => [l.line_type, l.unit_price, l.quantity, l.size_label, l.taxable, l.line_total]), [
      ['UNIT', '100.00', 1, null, true, '90.00'], ['UNIT', '80.00', 1, 'Large', true, '80.00'], ['MADE_TO_ORDER', '50.00', 3, null, true, '150.00'],
      ['CUSTOM', '25.00', 1, null, true, '25.00'], ['DELIVERY', '15.00', 1, null, false, '15.00']]);
    // taxable 345.00 at 8.25% = 28.4625 -> 28.46; state 6.25% = 21.56; local is the rest
    assert.deepEqual([sale.status, sale.subtotal, sale.discount_total, sale.taxable_total, sale.state_tax_total, sale.local_tax_total, sale.tax_total, sale.total],
      ['DRAFT', '370.00', '10.00', '345.00', '21.56', '6.90', '28.46', '388.46']);
    assert.deepEqual([await unitStatus(a.id), await unitStatus(b.id)], ['AVAILABLE', 'AVAILABLE'], 'a draft moves nothing');

    const open = await hold(sale);
    assert.deepEqual([open.status, open.total, open.state_rate, open.local_rate, open.county_code], ['OPEN', '388.46', '0.062500', '0.020000', '121']);
    assert.equal(open.lines.reduce((t, l) => t + Math.round(Number(l.tax_amount) * 100), 0), 2846, 'the lines carry exactly the tax of the sale');
    assert.deepEqual([await unitStatus(a.id), await unitStatus(b.id)], ['RESERVED', 'RESERVED']);

    is(await api('POST', `/api/sales/${sale.id}/complete`), 409, 'PAYMENT_INCOMPLETE');
    await payInFull(open, '388.45');
    is(await api('POST', `/api/sales/${sale.id}/complete`), 409, 'PAYMENT_INCOMPLETE', 'one cent short');
    await payInFull(open, '0.01');
    const done = is(await api('POST', `/api/sales/${sale.id}/complete`), 200);
    assert.deepEqual([done.status, done.money.verified, done.money.balance_due], ['COMPLETED', '388.46', '0.00']);
    assert.match(done.sale_date, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual([await unitStatus(a.id), await unitStatus(b.id)], ['SOLD', 'SOLD']);
    for (const u of [a, b]) {
      assert.deepEqual(await movements(u.id), [
        { movement_type: 'RESERVED', reference_type: 'sale', reference_id: String(sale.id) },
        { movement_type: 'SOLD', reference_type: 'sale', reference_id: String(sale.id) }]);
    }
    assert.deepEqual((await q('SELECT action, created_by FROM sales_audit WHERE sale_id = $1 ORDER BY id', [sale.id])).map((r) => `${r.action} ${r.created_by}`),
      ['SALE_CREATED pos3owner', 'SALE_HELD pos3seller', 'SALE_COMPLETED pos3seller', 'RECEIPT_ISSUED pos3seller']);
    assert.doesNotMatch(JSON.stringify(done), /cost/i, 'no cost is ever sent');
    const listed = is(await api('GET', '/api/sales?status=COMPLETED'), 200);
    assert.equal(listed.sales.find((s) => s.id === sale.id).line_count, 5);
  });

  it('a draft can be edited until it is held; a piece without a cost or a price list sells normally', async () => {
    const a = await mkUnit();
    const b = await mkUnit({ price: null });
    is(await owner('POST', '/api/sales', cart([unitLine(b)])), 400, 'PRICE_REQUIRED');
    const sale = await draft([unitLine(a)]);
    const edited = is(await owner('PUT', `/api/sales/${sale.id}`, { version: sale.version, tax_location_id: venue, lines: [unitLine(a), unitLine(b, { unit_price: '20.00' })] }), 200);
    assert.deepEqual([edited.lines.length, edited.total, edited.version], [2, '129.90', sale.version + 1]);
    is(await owner('PUT', `/api/sales/${sale.id}`, { version: sale.version, tax_location_id: venue, lines: [unitLine(a)] }), 409, 'STALE_SALE');
    await hold(edited);
    is(await owner('PUT', `/api/sales/${sale.id}`, { version: edited.version + 1, tax_location_id: venue, lines: [unitLine(a)] }), 409, 'NOT_A_DRAFT');
  });

  it('the history keeps each discount with its amount and reason, and its removal, on a draft and on a past sale', async () => {
    const a = await mkUnit();
    const given = { discount_amount: '10.00', discount_reason: 'synthetic offer' };
    const discounts = async (id, action) => (await q('SELECT details FROM sales_audit WHERE sale_id = $1 AND action = $2 ORDER BY id', [id, action])).map((r) => r.details.discounts.map((d) => [d.amount, d.reason]));
    const sale = is(await owner('POST', '/api/sales', cart([unitLine(a, given)])), 201);
    assert.deepEqual(await discounts(sale.id, 'SALE_CREATED'), [[['10.00', 'synthetic offer']]]);
    is(await owner('PUT', `/api/sales/${sale.id}`, { version: sale.version, tax_location_id: venue, lines: [unitLine(a)] }), 200);
    assert.deepEqual(await discounts(sale.id, 'SALE_UPDATED'), [[]]);
    const b = await mkUnit();
    const past = is(await owner('POST', '/api/sales/historical', {
      client_request_id: requestId(), sale_date: '2026-05-17', already_reported: true, tax_location_id: venue, state_tax: '0', local_tax: '0',
      lines: [unitLine(b, { unit_price: '80.00', ...given })], payments: [{ method: 'CASH', amount: '70.00' }],
    }), 201);
    assert.deepEqual(await discounts(past.id, 'HISTORICAL_SALE'), [[['10.00', 'synthetic offer']]]);
  });

  it('staff cannot set prices or exemptions, or enter past sales; the owner can', async () => {
    const a = await mkUnit();
    is(await api('POST', '/api/sales', cart([unitLine(a, { unit_price: '60.00' })])), 403, 'PRICE_OVERRIDE_OWNER_ONLY');
    is(await api('POST', '/api/sales', cart([unitLine(a)], { tax_exempt: true, exempt_reference: 'SYN-1', exempt_document_ref: 'SYN-DOC-1' })), 403, 'OWNER_ONLY');
    is(await api('POST', '/api/sales', cart([unitLine(a, { discount_amount: '5.00' })])), 400, 'DISCOUNT_REASON_REQUIRED');
    is(await owner('POST', '/api/sales', cart([unitLine(a, { discount_amount: '100.01', discount_reason: 'synthetic' })])), 400, 'DISCOUNT_TOO_LARGE');
    is(await api('POST', '/api/sales/historical', {}), 403, 'OWNER_ONLY');
    is(await api('POST', '/api/sales', cart([unitLine(a)]), null), 401);
    const exempt = is(await owner('POST', '/api/sales', cart([unitLine(a, { unit_price: '60.00' })], { tax_exempt: true, exempt_reference: 'SYN-1', exempt_document_ref: 'SYN-DOC-1' })), 201);
    assert.deepEqual([exempt.total, exempt.tax_total, exempt.taxable_total, exempt.lines[0].list_price], ['60.00', '0.00', '0.00', '100.00']);
    const audit = await one("SELECT details FROM sales_audit WHERE sale_id = $1 AND action = 'SALE_CREATED'", [exempt.id]);
    assert.deepEqual(audit.details.price_changes, [{ line: (await one('SELECT title FROM artworks WHERE id = $1', [a.artwork])).title, list: '100.00', charged: '60.00' }]);
    const openExempt = await hold(exempt);
    assert.deepEqual([openExempt.total, openExempt.tax_total], ['60.00', '0.00']);
  });

  it('discounts and price changes are the owner\'s alone, on every way of entering a line', async () => {
    const a = await mkUnit();
    const made = await mkArtwork('50.00');
    // Offered as made to order, so that what is refused below is the price and nothing else.
    await q("UPDATE artworks SET status = 'MADE_TO_ORDER' WHERE id = $1", [made.id]);
    const off = { discount_amount: '0.01', discount_reason: 'synthetic' };
    const refusedForStaff = [
      [unitLine(a, off), 'DISCOUNT_OWNER_ONLY'],
      [{ line_type: 'MADE_TO_ORDER', artwork_id: made.id, ...off }, 'DISCOUNT_OWNER_ONLY'],
      [{ line_type: 'CUSTOM', title: 'Synthetic', unit_price: '10.00', ...off }, 'DISCOUNT_OWNER_ONLY'],
      [{ line_type: 'DELIVERY', unit_price: '10.00', ...off }, 'DISCOUNT_OWNER_ONLY'],
      [unitLine(a, { unit_price: '99.99' }), 'PRICE_OVERRIDE_OWNER_ONLY'],
      [unitLine(a, { unit_price: '100.01' }), 'PRICE_OVERRIDE_OWNER_ONLY'],
      [{ line_type: 'MADE_TO_ORDER', artwork_id: made.id, unit_price: '1.00' }, 'PRICE_OVERRIDE_OWNER_ONLY'],
      // A custom line naming a catalogue artwork would otherwise sell it at any price.
      [{ line_type: 'CUSTOM', title: 'Synthetic', artwork_id: made.id, unit_price: '1.00' }, 'PRICE_OVERRIDE_OWNER_ONLY'],
    ];
    const salesBefore = await count('sales');
    for (const [line, code] of refusedForStaff) {
      is(await api('POST', '/api/sales', cart([line])), 403, code, JSON.stringify(line));
    }
    assert.equal(await count('sales'), salesBefore, 'nothing was written');
    const plain = await draft([unitLine(a, { unit_price: '100.00', discount_amount: '0.00' })]);
    for (const [line, code] of refusedForStaff) {
      is(await api('PUT', `/api/sales/${plain.id}`, { version: plain.version, tax_location_id: venue, lines: [line] }), 403, code, `edit ${JSON.stringify(line)}`);
    }
    assert.equal(is(await api('GET', `/api/sales/${plain.id}`), 200).total, '108.25');
  });

  it('a seller takes a made-to-order sale only of an artwork offered that way, and never a custom item, whatever the request says', async () => {
    const stocked = await mkArtwork('999.00', { sizes: [['Small', '40.00'], ['Large', '80.00']] });
    const piece = await mkUnit({ artwork: stocked.id, sizeId: stocked.sizeIds[1] });
    const offered = await mkArtwork('50.00');
    await q("UPDATE artworks SET status = 'MADE_TO_ORDER' WHERE id = $1", [offered.id]);
    const mto = (art, extra = {}) => ({ line_type: 'MADE_TO_ORDER', artwork_id: art.id, ...extra });
    const custom = { line_type: 'CUSTOM', title: 'Synthetic cheap piece', artwork_id: stocked.id, unit_price: '1.00' };
    // Fields only the server sets; sent by a screen or a script they change nothing.
    const claims = { quoted: true, reserved_for_request: true, order_request_item_id: 1, listMinor: 100, status: 'MADE_TO_ORDER' };
    const refused = [
      [mto(stocked, { artwork_size_id: stocked.sizeIds[0] }), 'MADE_TO_ORDER_OWNER_ONLY'],
      [mto(stocked, { artwork_size_id: stocked.sizeIds[0], ...claims }), 'MADE_TO_ORDER_OWNER_ONLY'],
      [custom, 'PRICE_OVERRIDE_OWNER_ONLY'],
      [{ ...custom, ...claims }, 'PRICE_OVERRIDE_OWNER_ONLY'],
    ];
    const before = await count('sales');
    for (const [line, code] of refused) {
      is(await api('POST', '/api/sales', cart([line])), 403, code, JSON.stringify(line));
      is(await api('POST', '/api/sales', cart([unitLine(piece), line])), 403, code, `beside a piece ${JSON.stringify(line)}`);
    }
    assert.equal(await count('sales'), before, 'nothing was written');
    const plain = await draft([unitLine(piece)]);
    for (const [line, code] of refused) {
      is(await api('PUT', `/api/sales/${plain.id}`, { version: plain.version, tax_location_id: venue, lines: [line] }), 403, code, `edit ${JSON.stringify(line)}`);
    }
    assert.equal(is(await api('GET', `/api/sales/${plain.id}`), 200).lines[0].line_type, 'UNIT', 'the draft is as it was');
    assert.equal(is(await api('POST', '/api/sales', cart([mto(offered)])), 201).total.length > 0, true);
    is(await api('POST', '/api/sales', cart([mto(offered, { unit_price: '49.99' })])), 403, 'PRICE_OVERRIDE_OWNER_ONLY');
    is(await api('POST', '/api/sales', cart([unitLine(piece), { line_type: 'DELIVERY', unit_price: '-5.00' }])), 400);
    // The owner decides otherwise when the customer wants one made.
    const taken = is(await owner('POST', '/api/sales', cart([mto(stocked, { artwork_size_id: stocked.sizeIds[0] })])), 201);
    assert.equal(taken.lines[0].unit_price, '40.00');
    // A seller cannot then replace the owner's lines with the same one.
    is(await api('PUT', `/api/sales/${taken.id}`, { version: taken.version, tax_location_id: venue, lines: [mto(stocked, { artwork_size_id: stocked.sizeIds[0] })] }), 403, 'MADE_TO_ORDER_OWNER_ONLY');
  });

  it('a seller cannot hold a seller\'s draft at yesterday\'s price; the owner\'s own lines and prices stand', async () => {
    const offered = await mkArtwork('50.00');
    await q("UPDATE artworks SET status = 'MADE_TO_ORDER' WHERE id = $1", [offered.id]);
    const piece = await mkUnit({ price: '100.00' });
    const mto = { line_type: 'MADE_TO_ORDER', artwork_id: offered.id };
    const early = await draft([mto]);
    const unit = await draft([unitLine(piece)]);
    const ownerLines = is(await owner('POST', '/api/sales', cart([mto])), 201);
    await q('UPDATE artworks SET price_usd = price_usd * 2 WHERE id = ANY($1)', [[offered.id, piece.artwork]]);
    for (const sale of [early, unit]) { // both refused before either is saved again
      is(await api('POST', `/api/sales/${sale.id}/hold`, {}), 409, 'CATALOGUE_CHANGED');
      assert.equal(is(await api('GET', `/api/sales/${sale.id}`), 200).status, 'DRAFT');
    }
    assert.equal(await unitStatus(piece.id), 'AVAILABLE', 'nothing was set aside');
    // Saving the cart again, as the screen's "Change the cart" does, takes today's price, and that can be held.
    const resaved = is(await api('PUT', `/api/sales/${unit.id}`, { version: unit.version, tax_location_id: venue, lines: [unitLine(piece)] }), 200);
    assert.equal(resaved.lines[0].unit_price, '200.00');
    is(await api('POST', `/api/sales/${unit.id}/hold`, {}), 200);
    assert.equal((await hold(ownerLines)).total.length > 0, true, 'what the owner wrote stands');
    is(await owner('POST', `/api/sales/${early.id}/hold`, {}), 200);
    // No longer offered as made to order: the same refusal.
    const again = await draft([mto]);
    await q("UPDATE artworks SET status = 'IN_STOCK' WHERE id = $1", [offered.id]);
    is(await api('POST', `/api/sales/${again.id}/hold`, {}), 409, 'CATALOGUE_CHANGED');
  });

  it('a demoted owner is a seller from the next request, and a deactivated one nothing, with the same sign-in', async () => {
    const second = { username: 'pos3-second-owner', password: 'synthetic-second-owner-1' };
    await q("INSERT INTO users (id, username, password, role) VALUES ('pos3-second', $1, $2, 'admin')", [second.username, await bcrypt.hash(second.password, 10)]);
    const token = (await api('POST', '/api/auth/login', second, null)).body.token;
    const custom = () => cart([{ line_type: 'CUSTOM', title: 'Synthetic', unit_price: '1.00' }]);
    const act = () => api('POST', '/api/sales', custom(), token);
    is(await act(), 201);
    is(await api('GET', '/api/admin/finance/books?from=2026-01-01&to=2026-01-31&basis=ACCRUAL', undefined, token), 200);
    const role = async (value) => q('UPDATE users SET role = $1 WHERE id = $2', [value, 'pos3-second']);
    await role('staff');
    is(await act(), 403, 'PRICE_OVERRIDE_OWNER_ONLY');
    for (const url of ['/api/admin/finance/books?from=2026-01-01&to=2026-01-31&basis=ACCRUAL', '/api/admin/artworks', '/api/pricing-settings']) {
      is(await api('GET', url, undefined, token), 403, 'OWNER_ONLY', url);
    }
    assert.equal(is(await api('GET', '/api/auth/verify', undefined, token), 200).user.role, 'staff');
    await role('staff_disabled');
    for (const response of [await act(), await api('GET', '/api/admin/artworks', undefined, token), await api('GET', '/api/auth/verify', undefined, token)]) {
      is(response, 403, 'ACCOUNT_INACTIVE');
    }
    await role('admin');
    is(await act(), 201);
    await q("DELETE FROM users WHERE id = 'pos3-second'");
    is(await act(), 403, 'ACCOUNT_INACTIVE');
    is(await api('GET', '/api/admin/artworks', undefined, token), 403, 'ACCOUNT_INACTIVE');
  });

  it('staff cannot rewrite a draft the owner priced, but can sell it as the owner left it', async () => {
    const owners = async (extra, cartExtra) => is(await owner('POST', '/api/sales', cart([unitLine(await mkUnit(), extra)], cartExtra)), 201);
    const discounted = await owners({ discount_amount: '10.00', discount_reason: 'synthetic' });
    const overridden = await owners({ unit_price: '60.00' });
    const exempt = await owners({}, { tax_exempt: true, exempt_reference: 'SYN-2', exempt_document_ref: 'SYN-DOC-2' });
    for (const sale of [discounted, overridden, exempt]) {
      const lines = [unitLine({ id: sale.lines[0].physical_inventory_id })];
      is(await api('PUT', `/api/sales/${sale.id}`, { version: sale.version, tax_location_id: venue, lines }), 403, 'OWNER_PRICED_DRAFT');
      const kept = is(await api('GET', `/api/sales/${sale.id}`), 200);
      assert.deepEqual([kept.total, kept.version, kept.tax_exempt], [sale.total, sale.version, sale.tax_exempt]);
    }
    const open = await hold(discounted);
    assert.deepEqual([open.total, open.lines[0].discount_amount], [discounted.total, '10.00']);
    await payInFull(open);
    is(await api('POST', `/api/sales/${open.id}/complete`), 200);
    const lines = [unitLine({ id: overridden.lines[0].physical_inventory_id })];
    assert.equal(is(await owner('PUT', `/api/sales/${overridden.id}`, { version: overridden.version, tax_location_id: venue, lines }), 200).total, '108.25');
  });

  it('holding needs a location with a rate, and a piece that is free and whose size is known', async () => {
    const a = await mkUnit();
    const sale = await draft([unitLine(a)], { tax_location_id: undefined });
    is(await api('POST', `/api/sales/${sale.id}/hold`, {}), 400, 'TAX_LOCATION_REQUIRED');
    is(await api('POST', `/api/sales/${sale.id}/hold`, { tax_location_id: noRate }), 409, 'NO_TAX_RATE');
    is(await api('POST', `/api/sales/${sale.id}/complete`), 409, 'NOT_OPEN');
    await q("UPDATE physical_inventory SET status = 'DAMAGED' WHERE id = $1", [a.id]);
    is(await api('POST', `/api/sales/${sale.id}/hold`, { tax_location_id: venue }), 409, 'UNIT_NOT_AVAILABLE');
    assert.equal((await one('SELECT status FROM sales WHERE id = $1', [sale.id])).status, 'DRAFT');

    const sized = await mkArtwork('90.00', { sizes: [['Small', '40.00']] });
    const unsized = await mkUnit({ artwork: sized.id });
    is(await api('POST', '/api/sales', cart([unitLine(unsized, { unit_price: '40.00' })])), 409, 'SIZE_AMBIGUOUS');
    is(await api('POST', '/api/sales', cart([{ line_type: 'MADE_TO_ORDER', artwork_id: sized.id }])), 400, 'SIZE_REQUIRED');
    for (const status of ['RESERVED', 'SOLD', 'RECEIVED']) {
      is(await api('POST', '/api/sales', cart([unitLine(await mkUnit({ status }))])), 409, 'UNIT_NOT_AVAILABLE', status);
    }
    const b = await mkUnit();
    is(await api('POST', '/api/sales', cart([unitLine(b), unitLine(b)])), 400, 'INVALID_INPUT');
    is(await api('POST', '/api/sales', cart([unitLine({ id: 999999 })])), 404, 'UNIT_NOT_FOUND');
  });

  it('two sellers reaching for one piece at the same moment: exactly one gets it', async () => {
    for (let round = 0; round < 5; round++) {
      const a = await mkUnit();
      const answers = await Promise.all([
        api('POST', '/api/sales', cart([unitLine(a)])),
        api('POST', '/api/sales', cart([unitLine(a)]), ownerToken),
      ]);
      assert.deepEqual(answers.map((r) => r.status).sort(), [201, 409], answers.map((r) => r.text).join(' | '));
      assert.equal(answers.find((r) => r.status === 409).body.code, 'UNIT_IN_ANOTHER_SALE');
      assert.equal(await count('sale_lines', 'physical_inventory_id = $1 AND active', [a.id]), 1);
    }
  });

  it('sales over overlapping pieces, held and completed at the same moment, move each piece once', async () => {
    const units = [await mkUnit(), await mkUnit(), await mkUnit()];
    const sale = await draft(units.map((u) => unitLine(u)));
    const holds = await Promise.all([1, 2, 3, 4].map(() => api('POST', `/api/sales/${sale.id}/hold`, {})));
    assert.deepEqual(holds.map((r) => r.status), [200, 200, 200, 200], holds.map((r) => r.text).join(' | '));
    await payInFull(holds[0].body);
    const completes = await Promise.all([1, 2, 3, 4].map(() => api('POST', `/api/sales/${sale.id}/complete`)));
    assert.deepEqual(completes.map((r) => r.status), [200, 200, 200, 200], completes.map((r) => r.text).join(' | '));
    assert.equal(await count('sales_audit', "sale_id = $1 AND action IN ('SALE_HELD', 'SALE_COMPLETED')", [sale.id]), 2);
    for (const u of units) assert.deepEqual((await movements(u.id)).map((m) => m.movement_type), ['RESERVED', 'SOLD']);

    const c = await mkUnit(); const d = await mkUnit();
    const both = await Promise.all([
      api('POST', '/api/sales', cart([unitLine(c), unitLine(d)])),
      api('POST', '/api/sales', cart([unitLine(d), unitLine(c)])),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], 'no deadlock, one winner');
  });

  it('a hold and a website reservation of the same piece cannot both succeed', async () => {
    const outcomes = [];
    for (let round = 0; round < 6; round++) {
      const a = await mkUnit();
      const sale = await draft([unitLine(a)]);
      const order = (await one("INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('POS3 synthetic', 'pos3@example.invalid', 'CONFIRMED') RETURNING id")).id;
      const item = (await one("INSERT INTO order_request_items (order_request_id, artwork_id, quantity, snapshot_title) VALUES ($1, $2, 1, 'POS3') RETURNING id", [order, a.artwork])).id;
      const calls = [
        () => api('POST', `/api/sales/${sale.id}/hold`, {}),
        () => owner('POST', `/api/admin/order-requests/${order}/reserve`, { item_id: item, physical_inventory_id: a.id }),
      ];
      if (round % 2) calls.reverse();
      const answers = await Promise.all(calls.map((c) => c()));
      assert.equal(answers.filter((r) => r.status === 200).length, 1, answers.map((r) => r.text).join(' | '));
      assert.equal(await unitStatus(a.id), 'RESERVED');
      assert.equal((await movements(a.id)).length, 1);
      outcomes.push((await movements(a.id))[0].reference_type);
    }
    assert.equal(outcomes.length, 6);
  });

  it('a held or sold piece cannot be moved from the old inventory screens', async () => {
    const a = await mkUnit();
    await held([unitLine(a)]);
    is(await owner('PATCH', `/api/admin/physical-inventory/${a.id}/status`, { status: 'AVAILABLE' }), 400, 'INVALID_PI_TRANSITION');
    assert.equal(await unitStatus(a.id), 'RESERVED');
  });

  it('a draft never gets in the way of the website: the piece can be reserved and released', async () => {
    const reserve = async (unit) => {
      const order = (await one("INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('POS3 synthetic', 'pos3@example.invalid', 'CONFIRMED') RETURNING id")).id;
      const item = (await one("INSERT INTO order_request_items (order_request_id, artwork_id, quantity, snapshot_title) VALUES ($1, $2, 1, 'POS3') RETURNING id", [order, unit.artwork])).id;
      is(await owner('POST', `/api/admin/order-requests/${order}/reserve`, { item_id: item, physical_inventory_id: unit.id }), 200);
      return { order, item };
    };
    const a = await mkUnit();
    const sale = await draft([unitLine(a)]);
    const first = await reserve(a);
    is(await api('POST', `/api/sales/${sale.id}/hold`, {}), 409, 'UNIT_NOT_AVAILABLE', 'the website request has it now');
    is(await owner('POST', `/api/admin/order-requests/${first.order}/release`, { item_id: first.item }), 200);
    assert.equal(await unitStatus(a.id), 'AVAILABLE');
    const second = await reserve(a);
    // Once the owner has turned sales recording on, the request is fulfilled through a sale of its own (arch_pos01_requests.test.js).
    is(await owner('POST', '/api/sales/activation', { confirm: true, note: 'Synthetic: set up for the tests' }), 201);
    is(await owner('PATCH', `/api/admin/order-requests/${second.order}/status`, { status: 'FULFILLED' }), 409, 'SALE_REQUIRED');
    is(await api('POST', `/api/sales/${sale.id}/hold`, {}), 409, 'UNIT_NOT_AVAILABLE');
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 200);
    assert.equal(await unitStatus(a.id), 'RESERVED', 'cancelling the draft does not touch it');
  });

  it('a submission sent twice, one after the other or at the same moment, makes one sale', async () => {
    const a = await mkUnit();
    const body = cart([unitLine(a)]);
    const first = is(await api('POST', '/api/sales', body), 201);
    const again = is(await api('POST', '/api/sales', body), 200);
    assert.equal(again.id, first.id);
    is(await api('POST', '/api/sales', { ...body, channel: 'STORE' }), 409, 'IDEMPOTENCY_CONFLICT');

    const together = cart([unitLine(await mkUnit()), { line_type: 'DELIVERY', unit_price: '1.00' }]);
    const before = await count('sales');
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => api('POST', '/api/sales', together)));
    assert.deepEqual(answers.map((r) => r.status).sort(), [200, 200, 200, 200, 201], answers.map((r) => r.text).join(' | '));
    assert.equal(new Set(answers.map((r) => r.body.id)).size, 1);
    assert.equal(await count('sales'), before + 1);
    assert.equal(await count('sale_lines', 'sale_id = $1', [answers[0].body.id]), 2);
  });

  it('cancelling frees the pieces exactly once and only when no money is held', async () => {
    const a = await mkUnit(); const b = await mkUnit();
    const dropped = await draft([unitLine(a)]);
    is(await api('POST', `/api/sales/${dropped.id}/cancel`, {}), 400, 'INVALID_INPUT', 'a reason is required');
    is(await api('POST', `/api/sales/${dropped.id}/cancel`, { reason: 'synthetic' }), 200);
    assert.deepEqual([await unitStatus(a.id), (await movements(a.id)).length], ['AVAILABLE', 0], 'a draft never moved it');

    const sale = await held([unitLine(a), unitLine(b)]);
    await payInFull(sale, '10.00');
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 409, 'PAYMENTS_HELD');
    await q("UPDATE payments SET status = 'VOID', voided_by = 'owner', voided_at = now(), void_reason = 'synthetic' WHERE sale_id = $1", [sale.id]);
    const results = await Promise.all([1, 2, 3].map(() => api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic customer left' })));
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200], results.map((r) => r.text).join(' | '));
    assert.deepEqual([results[0].body.status, results[0].body.lines.map((l) => l.physical_inventory_id), results[0].body.money.balance_due],
      ['CANCELLED', [a.id, b.id], '0.00'], 'the items stay on record');
    assert.equal(await count('sale_lines', 'sale_id = $1 AND active', [sale.id]), 0, 'and hold no piece');
    for (const u of [a, b]) {
      assert.equal(await unitStatus(u.id), 'AVAILABLE');
      assert.deepEqual((await movements(u.id)).map((m) => m.movement_type), ['RESERVED', 'RESERVATION_RELEASED']);
    }
    is(await api('POST', `/api/sales/${sale.id}/hold`, {}), 409, 'SALE_CLOSED');
    const sold = await held([unitLine(a)]);
    await payInFull(sold);
    is(await api('POST', `/api/sales/${sold.id}/complete`), 200, null, 'the freed piece sells again');
    is(await api('POST', `/api/sales/${sold.id}/cancel`, { reason: 'synthetic' }), 409, 'SALE_CLOSED');
  });

  it('the owner enters a past sale with what was actually charged and collected', async () => {
    const a = await mkUnit();
    const body = {
      client_request_id: requestId(), sale_date: '2026-05-17', already_reported: true, tax_location_id: venue,
      state_tax: '5.00', local_tax: '1.60', customer: { name: 'Synthetic Buyer' },
      lines: [unitLine(a, { unit_price: '80.00' })],
      payments: [{ method: 'CASH', amount: '50.00' }, { method: 'ZELLE', amount: '36.60', reference: 'SYN-HIST-1', received_date: '2026-05-18' }],
    };
    is(await owner('POST', '/api/sales/historical', { ...body, already_reported: undefined }), 400, 'INVALID_INPUT');
    is(await owner('POST', '/api/sales/historical', { ...body, sale_date: '2999-01-01' }), 400, 'FUTURE_DATE');
    is(await owner('POST', '/api/sales/historical', { ...body, payments: [body.payments[0]] }), 409, 'PAYMENT_INCOMPLETE');
    is(await owner('POST', '/api/sales/historical', { ...body, payments: [body.payments[0], { method: 'ZELLE', amount: '36.60' }] }), 400, 'INVALID_INPUT');
    assert.equal(await unitStatus(a.id), 'AVAILABLE');
    const sale = is(await owner('POST', '/api/sales/historical', body), 201);
    assert.deepEqual([sale.status, sale.channel, sale.sale_date, sale.already_reported, sale.state_tax_total, sale.local_tax_total, sale.total],
      ['COMPLETED', 'HISTORICAL', '2026-05-17', true, '5.00', '1.60', '86.60']);
    assert.deepEqual(sale.payments.map((p) => [p.method, p.amount, p.status]), [['CASH', '50.00', 'VERIFIED'], ['ZELLE', '36.60', 'VERIFIED']]);
    assert.equal(await unitStatus(a.id), 'SOLD');
    assert.deepEqual((await movements(a.id)).map((m) => m.movement_type), ['SOLD']);
    assert.equal(is(await owner('POST', '/api/sales/historical', body), 200).id, sale.id, 'sent twice, entered once');
    const future = { ...body, client_request_id: requestId(), lines: [unitLine(await mkUnit(), { unit_price: '80.00' })], payments: [{ method: 'CASH', amount: '86.60', received_date: '2999-01-01' }] };
    is(await owner('POST', '/api/sales/historical', future), 400, 'FUTURE_DATE');
    is(await owner('POST', '/api/sales/historical', { ...body, client_request_id: requestId() }), 409, 'UNIT_IN_ANOTHER_SALE');
    const reused = { ...body, client_request_id: requestId(), lines: [unitLine(await mkUnit(), { unit_price: '80.00' })] };
    is(await owner('POST', '/api/sales/historical', reused), 409, 'REFERENCE_USED', 'the same Zelle reference cannot pay twice');

    const without = is(await owner('POST', '/api/sales/historical', {
      client_request_id: requestId(), sale_date: '2025-11-02', already_reported: false, state_tax: '0', local_tax: '0',
      lines: [{ line_type: 'CUSTOM', title: 'Synthetic old stall sale', unit_price: '30.00' }], payments: [{ method: 'CASH', amount: '30.00' }],
    }), 201);
    assert.deepEqual([without.total, without.tax_location_id], ['30.00', null]);
  });

  it('a failure in the middle of an action leaves nothing behind, and the action can be repeated', async () => {
    const units = [await mkUnit(), await mkUnit()];
    const creating = cart(units.map((u) => unitLine(u)));
    const salesBefore = await count('sales');
    await failing('sales_audit', '', async () => is(await api('POST', '/api/sales', creating), 500, 'SERVER_ERROR'));
    assert.equal(await count('sales'), salesBefore);
    assert.equal(await count('sale_lines', 'physical_inventory_id = $1', [units[0].id]), 0);
    const sale = is(await api('POST', '/api/sales', creating), 201);

    // The second piece's movement fails: the first piece, the totals and the status must all be as before.
    const secondOnly = `WHEN (NEW.physical_inventory_id = ${units[1].id})`;
    let before = await state(sale.id, units);
    await failing('inventory_movements', secondOnly, async () => is(await api('POST', `/api/sales/${sale.id}/hold`, {}), 500));
    assert.deepEqual(await state(sale.id, units), before);
    const open = await hold(sale);
    await payInFull(open);

    before = await state(sale.id, units);
    await failing('inventory_movements', secondOnly, async () => is(await api('POST', `/api/sales/${sale.id}/complete`), 500));
    assert.deepEqual(await state(sale.id, units), before);
    is(await api('POST', `/api/sales/${sale.id}/complete`), 200);

    const other = await held([unitLine(await mkUnit())]);
    const otherUnit = { id: other.lines[0].physical_inventory_id };
    before = await state(other.id, [otherUnit]);
    await failing('sales_audit', '', async () => is(await api('POST', `/api/sales/${other.id}/cancel`, { reason: 'synthetic' }), 500));
    assert.deepEqual(await state(other.id, [otherUnit]), before);
  });

  it('a database connection lost during a sale changes nothing and does not stop the server', async () => {
    const a = await mkUnit();
    const sale = await draft([unitLine(a)]);
    const before = await state(sale.id, [a]);
    const blocker = await db.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM physical_inventory WHERE id = $1 FOR UPDATE', [a.id]);
      const request = api('POST', `/api/sales/${sale.id}/hold`, {});
      let pid;
      for (let i = 0; i < 100 && !pid; i++) {
        await new Promise((r) => setTimeout(r, 50));
        pid = (await one("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()"))?.pid;
      }
      assert.ok(pid, 'the hold is waiting for the piece');
      await q('SELECT pg_terminate_backend($1)', [pid]);
      is(await request, 500, 'SERVER_ERROR');
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    assert.ok(server.running());
    assert.deepEqual(await state(sale.id, [a]), before);
    await hold(sale);
    assert.equal(await unitStatus(a.id), 'RESERVED');
  });
});
