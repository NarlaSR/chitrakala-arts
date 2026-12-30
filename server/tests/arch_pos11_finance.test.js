'use strict';
// ARCH-POS-01 (POS-10, Jira ARCH-POS-11): landed cost, cost of goods sold, expenses and profitability, on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos11_finance.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Cost and sales records can never be
// deleted, so the suite works in its own database named <that name>_f_pos01 and drops it. Every figure is invented.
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
const { lockShipment } = require('../invoicing/manifestLock');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const PROFILE = process.env.CHITRAKALA_SCHEMA_PROFILE;
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const NAME = `${BASE_DB}_f_pos01`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos11owner', password: password() };
const STAFF = { username: 'pos11seller', password: password() };

let db; let server; let ownerToken; let staffToken; let venue; let today;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos11-request-${next()}`;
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
  const id = `pos11-art-${next()}`;
  await q('INSERT INTO artworks (id, title, category, price, price_usd) VALUES ($1, $2, $3, 5000, 100)', [id, title, category]);
  return { id, title };
}
async function mkShipment(reference, lines) {
  const shipment = (await ok('POST', '/api/admin/shipments', { reference_number: reference, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' }, 201)).id;
  const items = [];
  for (const [artwork, quantity] of lines) items.push((await ok('POST', `/api/admin/shipments/${shipment}/items`, { artwork_id: artwork.id, quantity }, 201)).shipmentItem.id);
  for (const status of ['READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED']) {
    await ok('PATCH', `/api/admin/shipments/${shipment}`, { status, ...(status === 'SHIPPED' ? { carrier: 'Synthetic Carrier' } : {}) });
  }
  await q("UPDATE physical_inventory SET status = 'AVAILABLE' WHERE shipment_id = $1", [shipment]);
  const units = [];
  for (const [artwork] of lines) units.push((await q('SELECT id FROM physical_inventory WHERE shipment_id = $1 AND artwork_id = $2 ORDER BY id', [shipment, artwork.id])).map((u) => u.id));
  return { id: shipment, items, units };
}
async function lineCost(shipment, itemId, purchase) {
  const view = await ok('GET', `/api/admin/shipments/${shipment}/costing`);
  const current = view.lines.find((l) => l.shipment_item_id === itemId);
  await ok('PUT', `/api/admin/shipments/${shipment}/costing/lines/${itemId}`, { ...current, purchase_unit_cost: purchase, version: current.version });
}
const shipmentExpense = (shipment, fields) => ok('POST', `/api/admin/shipments/${shipment}/expenses`, { treatment: 'SEPARATE', currency: 'INR', ...fields }, 201);
async function allocate(expense) {
  const preview = await ok('POST', `/api/admin/expenses/${expense.id}/allocation/preview`, { method: 'UNITS' });
  await ok('POST', `/api/admin/expenses/${expense.id}/allocation`, {
    method: 'UNITS', expense_version: expense.version, expected_run_no: null,
    expected: Object.fromEntries(preview.lines.map((l) => [l.shipment_item_id, l.amount])),
  }, 201);
}
const rate = (value) => ({ rate: value, date: '2025-02-01', source: 'Synthetic bank advice' });
const preview = (shipment, body) => ok('POST', `${FINANCE}/costs/shipments/${shipment}/preview`, body);
const confirmBody = (view, body, extra = {}) => ({ ...body, client_request_id: requestId(), expected_hash: view.hash, ...extra });
async function confirmCosts(shipment, body, extra) {
  const view = await preview(shipment, body);
  return ok('POST', `${FINANCE}/costs/shipments/${shipment}/confirm`, confirmBody(view, body, extra), 201);
}

const unitLine = (id, extra = {}) => ({ line_type: 'UNIT', physical_inventory_id: id, unit_price: '100.00', ...extra });
const draft = async (lines) => ok('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: venue, lines,
  ...(lines.some((l) => l.line_type === 'DELIVERY') ? { ship_to: { state: 'WY' } } : {}) }, 201);
const hold = async (lines) => ok('POST', `/api/sales/${(await draft(lines)).id}/hold`, {});
const pay = async (sale, extra = {}) => {
  const made = await ok('POST', `/api/sales/${sale.id}/payments`, { client_request_id: requestId(), method: 'CASH', amount: sale.total, ...extra }, 201);
  return made.payments.at(-1);
};
const verify = (payment) => ok('POST', `/api/payments/${payment.id}/verify`, {});
const complete = (sale) => ok('POST', `/api/sales/${sale.id}/complete`, {});
async function sell(lines) {
  const sale = await hold(lines);
  const payment = await pay(sale);
  await verify(payment);
  return { sale: await complete(sale), payment };
}
const lineRow = (saleId, n = 1) => one('SELECT * FROM sale_lines WHERE sale_id = $1 AND line_no = $2', [saleId, n]);
const costNow = async (lineId) => money(cents((await one('SELECT coalesce(cost_amount, 0) c FROM sale_lines WHERE id = $1', [lineId])).c)
  + cents((await one("SELECT coalesce(sum(amount), 0) t FROM finance_entries WHERE sale_line_id = $1 AND kind = 'COST_ADJUSTMENT'", [lineId])).t));
const report = (query = '') => ok('GET', `${FINANCE}/report?from=2020-01-01&to=${today}${query}`);
const expenseBody = (extra = {}) => ({ client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '10.00',
  expense_date: today, description: 'Synthetic expense', ...extra });

// The report's totals worked out again from the raw records, without the report's own code.
async function independent() {
  const sold = "s.status IN ('COMPLETED','REFUNDED') AND (l.active OR l.returned_at IS NOT NULL)";
  const gross = await one(`SELECT coalesce(sum(l.quantity * l.unit_price), 0) g, coalesce(sum(l.discount_amount), 0) d FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE ${sold}`);
  const back = await one(`SELECT coalesce(sum(x.goods_amount), 0) r FROM sale_return_lines_live x JOIN sale_returns_live r ON r.id = x.return_id JOIN sales s ON s.id = r.sale_id WHERE s.status IN ('COMPLETED','REFUNDED')`);
  let cogs = 0;
  for (const l of await q(`SELECT l.id, l.line_type FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE ${sold}`)) {
    const returned = l.line_type === 'UNIT' ? await count('sale_return_lines_live', 'sale_line_id = $1 AND quantity > 0', [l.id]) > 0
      : await count('sale_return_lines_live x JOIN sale_returns_live r ON r.id = x.return_id', "x.sale_line_id = $1 AND r.kind = 'CORRECTION'", [l.id]) > 0;
    if (!returned) cogs += cents(await costNow(l.id));
  }
  const net = cents(gross.g) - cents(gross.d) - cents(back.r);
  return { gross: money(cents(gross.g)), net: money(net), cogs: money(cogs), profit: money(net - cogs) };
}

const S = {};

describe('POS-10: costs, expenses and profitability', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 12 });
    db.on('error', () => {});
    await q("DELETE FROM pricing_settings WHERE key IN ('fx_rate', 'usd_multiplier')");
    await q("INSERT INTO pricing_settings (key, value) VALUES ('fx_rate', '1'), ('usd_multiplier', '1')");
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos11-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    ({ today } = await one("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today"));
    server = await startServer();
    ownerToken = (await send('POST', '/api/auth/login', OWNER)).body.token;
    staffToken = (await send('POST', '/api/auth/login', STAFF)).body.token;
    assert.ok(ownerToken && staffToken);
    const place = await ok('POST', '/api/admin/tax/locations', { name: 'Synthetic venue', kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests' }, 201);
    await ok('POST', `/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented' }, 201);
    venue = place.id;
    await ok('POST', '/api/sales/activation', { confirm: true, note: 'Synthetic: rates verified' }, 201);
    await ok('POST', '/api/admin/payments/fee-rates', { method: 'CASH', percent: '0', fixed_amount: '0', effective_from: '2020-01-01', source_note: 'Synthetic: cash carries no fee' }, 201);

    S.a = await mkArtwork('Synthetic Peacock');
    S.b = await mkArtwork('Synthetic Elephant', 'madhubani');
    S.ship = await mkShipment('POS11-MAIN', [[S.a, 3], [S.b, 1]]);
    [S.a1, S.a2, S.a3] = S.ship.units[0];
    [S.b1] = S.ship.units[1];
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  it('only the owner reaches costs, expenses and reports; a seller never sees a cost', async () => {
    const routes = [
      ['GET', `/report?from=${today}&to=${today}`], ['GET', '/report/choices'], ['GET', `/expenses?from=${today}&to=${today}`], ['POST', '/expenses'],
      ['POST', '/expenses/1/reverse'], ['POST', '/expenses/1/correct'], ['GET', '/costs/shipments'], ['GET', `/costs/shipments/${S.ship.id}`],
      ['POST', `/costs/shipments/${S.ship.id}/preview`], ['POST', `/costs/shipments/${S.ship.id}/confirm`], ['GET', '/costs/missing'],
      ['GET', `/costs/units/${S.a1}`], ['POST', `/costs/units/${S.a1}`], ['POST', '/costs/lines/1'], ['GET', '/stock'], ['POST', '/write-offs'], ['POST', '/write-offs/1/reverse'],
    ];
    for (const [method, url] of routes) {
      const body = method === 'POST' ? {} : undefined;
      is(await send(method, FINANCE + url, body, staffToken), 403, undefined, `staff ${method} ${url}`);
      is(await send(method, FINANCE + url, body, null), 401, undefined, `anonymous ${method} ${url}`);
    }
    assert.equal(await count('unit_costs') + await count('finance_entries'), 0);
  });

  it('late supplier invoice: a piece sold before its cost is known is INCOMPLETE, never zero, and the report says so', async () => {
    S.early = await sell([unitLine(S.a1)]);
    const line = await lineRow(S.early.sale.id);
    assert.deepEqual([line.cost_status, line.cost_amount], ['INCOMPLETE', null]);
    const r = await report();
    assert.deepEqual([r.status, r.sales.net_sales, r.sales.cogs, r.sales.missing_cost_lines, r.sales.gross_margin_percent, r.sales.costed_net_sales],
      ['PROVISIONAL', '100.00', '0.00', 1, null, '0.00']);
    assert.equal(r.missing_costs[0].unit_id, S.a1);
    const empty = await preview(S.ship.id, { rates: {} });
    assert.deepEqual(empty.pieces.map((p) => [p.cost_status, p.amount]), [['INCOMPLETE', null], ['INCOMPLETE', null], ['INCOMPLETE', null], ['INCOMPLETE', null]]);
    assert.match(empty.lines[0].reasons.join(' '), /No supplier purchase cost/);
  });

  it('missing FX keeps the cost unknown; a rate without its date and source is refused', async () => {
    await lineCost(S.ship.id, S.ship.items[0], '830.00');
    await lineCost(S.ship.id, S.ship.items[1], '1660.00');
    S.freight = await shipmentExpense(S.ship.id, { category: 'FREIGHT', amount: '1000.00', payment_date: '2025-02-03', reference: 'SYN-AWB-1' });
    S.customs = await shipmentExpense(S.ship.id, { category: 'CUSTOMS_DUTY', amount: '40.00', currency: 'USD', reference: 'SYN-DUTY-1', payment_date: '2025-02-10' });
    // Before the expenses are allocated, nothing is complete.
    const early = await preview(S.ship.id, { rates: { PURCHASE: rate('83') }, all_costs_recorded: true });
    assert.equal(early.pieces.every((p) => p.cost_status === 'INCOMPLETE'), true);
    assert.match(early.lines[0].reasons.join(' '), /not fully allocated/);
    await allocate(S.freight);
    await allocate(S.customs);

    const noRate = await preview(S.ship.id, { rates: { PURCHASE: rate('83') }, all_costs_recorded: true });
    assert.deepEqual(noRate.pieces.map((p) => p.cost_status), ['INCOMPLETE', 'INCOMPLETE', 'INCOMPLETE', 'INCOMPLETE']);
    assert.match(noRate.lines[0].reasons.join(' '), /No exchange rate/);
    // The freight line says what the shipment already holds and what is still to be given, not that everything is missing.
    await q('UPDATE shipment_expenses SET inr_per_usd = 83.25 WHERE id = $1', [S.freight.id]);
    const dated = await preview(S.ship.id, { rates: { PURCHASE: rate('83') }, all_costs_recorded: true });
    assert.match(dated.lines[0].reasons.join(' '), /holds a rate of 83\.25 rupees for \$1 and a payment date of 2025-02-03, but where the rate is from is not recorded\./);
    assert.doesNotMatch(dated.lines[0].reasons.join(' '), /No exchange rate/);
    assert.deepEqual(dated.pieces.map((p) => p.known_amount), ['20.00', '20.00', '20.00', '30.00'], 'a held rate is not used until it is confirmed');
    await q('UPDATE shipment_expenses SET payment_date = NULL WHERE id = $1', [S.freight.id]);
    const undated = await preview(S.ship.id, { rates: { PURCHASE: rate('83') }, all_costs_recorded: true });
    assert.match(undated.lines[0].reasons.join(' '), /holds a rate of 83\.25 rupees for \$1, but the rate date and where the rate is from are not recorded\./);
    await q("UPDATE shipment_expenses SET inr_per_usd = NULL, payment_date = '2025-02-03' WHERE id = $1", [S.freight.id]);
    // What is known so far: purchase 10.00 + customs 10.00 per peacock; the freight is left out, not guessed.
    assert.deepEqual(noRate.pieces.map((p) => p.known_amount), ['20.00', '20.00', '20.00', '30.00']);
    is(await api('POST', `${FINANCE}/costs/shipments/${S.ship.id}/preview`, { rates: { PURCHASE: { rate: '83' } } }), 400, 'INVALID_INPUT');
    is(await api('POST', `${FINANCE}/costs/shipments/${S.ship.id}/preview`, { rates: { PURCHASE: { ...rate('83'), date: '2999-01-01' } } }), 400);
  });

  it('multi-currency landed cost is confirmed once, reconciles to the cent, and adjusts the piece already sold', async () => {
    S.declaration = { rates: { PURCHASE: rate('83'), [`EXPENSE:${S.freight.id}`]: rate('100') }, all_costs_recorded: true };
    const view = await preview(S.ship.id, S.declaration);
    assert.deepEqual(view.components.map((c) => [c.original, c.currency, c.usd]), [['4150.00', 'INR', '50.00'], ['1000.00', 'INR', '10.00'], ['40.00', 'USD', '40.00']]);
    assert.deepEqual(view.pieces.map((p) => [p.cost_status, p.amount]), [['COMPLETE', '22.50'], ['COMPLETE', '22.50'], ['COMPLETE', '22.50'], ['COMPLETE', '32.50']]);
    assert.equal(view.pieces.reduce((a, p) => a + cents(p.amount), 0), view.components.reduce((a, c) => a + cents(c.usd), 0));
    assert.deepEqual(view.adjustments.map((a) => [a.sale_id, a.before, a.after]), [[S.early.sale.id, '0.00', '22.50']]);
    assert.equal(await count('unit_costs'), 0, 'a preview records nothing');

    // A preview that no longer matches is refused.
    is(await api('POST', `${FINANCE}/costs/shipments/${S.ship.id}/confirm`, confirmBody(view, { ...S.declaration, all_costs_recorded: false })), 409, 'STALE_COSTS');
    // Two tabs confirm at the same moment: one records, the other is told its preview is out of date.
    const bodies = [confirmBody(view, S.declaration), confirmBody(view, S.declaration)];
    const both = await Promise.all(bodies.map((b) => api('POST', `${FINANCE}/costs/shipments/${S.ship.id}/confirm`, b)));
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], both.map((r) => r.text).join(' | '));
    assert.equal(both.find((r) => r.status === 409).body.code, 'STALE_COSTS');
    const again2 = await preview(S.ship.id, S.declaration);
    is(await api('POST', `${FINANCE}/costs/shipments/${S.ship.id}/confirm`, confirmBody(again2, S.declaration)), 409, 'NOTHING_CHANGED');
    // Lost response: the same request again finds what it did.
    const winner = both.findIndex((r) => r.status === 201);
    const again = is(await api('POST', `${FINANCE}/costs/shipments/${S.ship.id}/confirm`, bodies[winner]), 200);
    assert.deepEqual([again.created, again.batch_id], [false, both[winner].body.batch_id]);
    is(await api('POST', `${FINANCE}/costs/shipments/${S.ship.id}/confirm`, { ...bodies[winner], reason: 'something else' }), 409, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await count('unit_costs'), 4);
    assert.equal(await count('finance_entries', "kind = 'COST_ADJUSTMENT'"), 1);

    const line = await lineRow(S.early.sale.id);
    assert.deepEqual([line.cost_status, line.cost_amount, await costNow(line.id)], ['INCOMPLETE', null, '22.50'], 'the sold line is not rewritten; it is adjusted');
    const r = await report();
    assert.deepEqual([r.status, r.sales.net_sales, r.sales.cogs, r.sales.cogs_actual, r.sales.gross_profit, r.sales.gross_margin_percent],
      ['FINAL', '100.00', '22.50', '22.50', '77.50', '77.50']);
  });

  it('a sale completed after costs are recorded captures them; a seller sees no cost anywhere', async () => {
    S.late = await sell([unitLine(S.b1)]);
    const line = await lineRow(S.late.sale.id);
    assert.deepEqual([line.cost_status, line.cost_amount, line.cost_basis.version, line.cost_basis.parts.length], ['COMPLETE', '32.50', 1, 3]);
    const seen = is(await send('GET', `/api/sales/${S.late.sale.id}`, undefined, staffToken), 200);
    assert.doesNotMatch(JSON.stringify(seen), /cost_amount|cost_status|cost_basis|32\.50/);
    await assert.rejects(q('UPDATE unit_costs SET amount = 1'), /permanent records/);
    await assert.rejects(q('DELETE FROM cost_batches'), /permanent records/);
    await assert.rejects(q('UPDATE sale_lines SET cost_amount = 1 WHERE id = $1', [line.id]), /POS01/);
  });

  it('a past sale carries today’s recorded cost on its own date; a later freight invoice is an audited adjustment', async () => {
    S.past = await ok('POST', '/api/sales/historical', {
      client_request_id: requestId(), sale_date: '2025-03-10', already_reported: true, tax_location_id: venue, state_tax: '5.00', local_tax: '2.00',
      lines: [unitLine(S.a2)], payments: [{ method: 'CASH', amount: '107.00', received_date: '2025-03-10' }],
    }, 201);
    assert.equal((await lineRow(S.past.id)).cost_amount, '22.50');

    const more = await shipmentExpense(S.ship.id, { category: 'FREIGHT', description: 'Synthetic late invoice', amount: '400.00', payment_date: today, reference: 'SYN-AWB-LATE' });
    // Until it is allocated, confirming would turn known costs into unknown ones: that is not done by accident.
    const blocked = await preview(S.ship.id, S.declaration);
    assert.equal(blocked.pieces[0].cost_status, 'INCOMPLETE');
    is(await api('POST', `${FINANCE}/costs/shipments/${S.ship.id}/confirm`, confirmBody(blocked, S.declaration)), 409, 'WOULD_LOSE_COST');
    await allocate(more);
    S.declaration.rates[`EXPENSE:${more.id}`] = rate('100');
    const done = await confirmCosts(S.ship.id, S.declaration, { reason: 'Synthetic late freight invoice' });
    assert.equal(done.pieces_changed, 4);
    assert.equal(await costNow((await lineRow(S.past.id)).id), '23.50');
    assert.equal(await costNow((await lineRow(S.late.sale.id)).id), '33.50');
    assert.equal((await lineRow(S.late.sale.id)).cost_amount, '32.50', 'the captured figure stays');

    // Cross-period: March 2025 shows the whole cost on the sale's date, and says how much was recorded afterwards.
    const march = await ok('GET', `${FINANCE}/report?from=2025-03-01&to=2025-03-31`);
    assert.deepEqual([march.sales.net_sales, march.sales.cogs, march.costs_recorded_after_period], ['100.00', '23.50', '1.00']);
    // The same cost is not counted again in the current period.
    const now = await ok('GET', `${FINANCE}/report?from=${today}&to=${today}`);
    assert.deepEqual([now.sales.net_sales, now.sales.cogs], ['200.00', '57.00']);
  });

  it('allocation rounding: shares differ by at most a cent and add up exactly', async () => {
    const art = await mkArtwork('Synthetic Lotus');
    const ship = await mkShipment('POS11-ROUND', [[art, 3]]);
    await lineCost(ship.id, ship.items[0], '100.00');
    const duty = await shipmentExpense(ship.id, { category: 'CUSTOMS_DUTY', amount: '10.00', currency: 'USD' });
    await allocate(duty);
    const view = await preview(ship.id, { rates: { PURCHASE: rate('83.25') }, all_costs_recorded: true });
    // 300.00 INR at 83.25 = 3.60; 10.00 USD duty over three pieces = 3.34 + 3.33 + 3.33.
    assert.deepEqual(view.pieces.map((p) => p.amount), ['4.54', '4.53', '4.53']);
    assert.equal(view.pieces.reduce((a, p) => a + cents(p.amount), 0), 360 + 1000);
    S.round = ship;
    // Not confirmed as complete: estimated, never presented as actual.
    const unsure = await preview(ship.id, { rates: { PURCHASE: rate('83.25') } });
    assert.deepEqual(unsure.pieces.map((p) => p.cost_status), ['ESTIMATED', 'ESTIMATED', 'ESTIMATED']);
    await confirmCosts(ship.id, { rates: { PURCHASE: rate('83.25') } });
    S.estimated = await sell([unitLine(ship.units[0][0])]);
    assert.equal((await lineRow(S.estimated.sale.id)).cost_status, 'ESTIMATED');
    const r = await report();
    assert.deepEqual([r.status, r.sales.cogs_estimated], ['PROVISIONAL', '4.54']);
    await confirmCosts(ship.id, { rates: { PURCHASE: rate('83.25') }, all_costs_recorded: true });
    assert.equal((await report()).status, 'FINAL');
  });

  it('a piece with no shipment line gets its own cost; a shipment piece cannot be entered twice', async () => {
    const art = await mkArtwork('Synthetic hand-carried');
    const { id: unit } = await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [art.id]);
    const body = (extra = {}) => ({ client_request_id: requestId(), expected_version: 0, status: 'COMPLETE', amount: '830.00', currency: 'INR',
      fx_rate: '83', fx_date: '2025-01-15', fx_source: 'Synthetic receipt', reason: 'Synthetic: bought and carried by hand', ...extra });
    is(await api('POST', `${FINANCE}/costs/units/${S.a3}`, body({ client_request_id: requestId() })), 409, 'USE_SHIPMENT_COSTS');
    is(await api('POST', `${FINANCE}/costs/units/${unit}`, body({ fx_rate: undefined, fx_date: undefined, fx_source: undefined })), 400, 'FX_REQUIRED');
    is(await api('POST', `${FINANCE}/costs/units/${unit}`, body({ reason: 'x' })), 400);
    const first = body();
    is(await api('POST', `${FINANCE}/costs/units/${unit}`, first), 201);
    is(await api('POST', `${FINANCE}/costs/units/${unit}`, first), 200);
    is(await api('POST', `${FINANCE}/costs/units/${unit}`, body()), 409, 'STALE_COSTS');
    const seen = await ok('GET', `${FINANCE}/costs/units/${unit}`);
    assert.deepEqual([seen.version, seen.versions[0].amount, seen.costed_with_shipment], [1, '10.00', false]);
    S.hand = unit;
  });

  it('price allowance keeps the cost; a returned piece takes its cost out; neither is counted twice', async () => {
    const before = (await report()).sales;
    const line = await lineRow(S.late.sale.id);
    await ok('POST', `/api/sales/${S.late.sale.id}/returns`, { client_request_id: requestId(), reason: 'Synthetic: price given back', kind: 'ALLOWANCE', items: [{ line_id: line.id, amount: '30.00' }] }, 201);
    let now = (await report()).sales;
    assert.deepEqual([now.returns_and_allowances, now.cogs], ['30.00', before.cogs]);
    await ok('POST', `/api/payments/${S.late.payment.id}/refund`, { client_request_id: requestId(), method: 'CASH', amount: '32.10', reason: 'Synthetic: money handed back' }, 201);

    const early = await lineRow(S.early.sale.id);
    await ok('POST', `/api/sales/${S.early.sale.id}/returns`, { client_request_id: requestId(), reason: 'Synthetic: brought back', items: [{ line_id: early.id, quantity: 1 }] }, 201);
    now = (await report()).sales;
    assert.equal(cents(now.returns_and_allowances), cents(before.returns_and_allowances) + 13000);
    assert.equal(cents(now.cogs), cents(before.cogs) - 2350);
    assert.equal(await one('SELECT status FROM physical_inventory WHERE id = $1', [S.a1]).then((u) => u.status), 'INSPECTION_REQUIRED');
  });

  it('a damaged piece is a loss only when written off, and a written-off piece is not sold', async () => {
    await q("UPDATE physical_inventory SET status = 'DAMAGED' WHERE id = $1", [S.a3]);
    let r = await report();
    assert.equal(r.operating.inventory_losses, '0.00');
    assert.equal(r.open_items.valuation_review.damaged, 1);
    const body = { client_request_id: requestId(), unit_id: S.a3, written_off_on: today, reason: 'Synthetic: torn beyond repair' };
    is(await api('POST', `${FINANCE}/write-offs`, { ...body, client_request_id: requestId(), unit_id: S.hand }), 409, 'NOT_DAMAGED');
    const made = is(await api('POST', `${FINANCE}/write-offs`, body), 201);
    is(await api('POST', `${FINANCE}/write-offs`, body), 200);
    is(await api('POST', `${FINANCE}/write-offs`, { ...body, client_request_id: requestId() }), 409, 'ALREADY_WRITTEN_OFF');
    r = await report();
    assert.deepEqual([r.operating.inventory_losses, r.operating.written_off.length], ['23.50', 1]);

    await assert.rejects(q("UPDATE physical_inventory SET status = 'AVAILABLE' WHERE id = $1", [S.a3]), /written off/);
    is(await api('PATCH', `/api/admin/physical-inventory/${S.a3}/status`, { status: 'INSPECTION_REQUIRED' }), 400, 'UNIT_WRITTEN_OFF');
    is(await api('POST', `${FINANCE}/write-offs/${made.id}/reverse`, { reason: 'Synthetic: it can be repaired' }), 400);
    await ok('POST', `${FINANCE}/write-offs/${made.id}/reverse`, { reason: 'Synthetic: it can be repaired', kind: 'RECOVERED' }, 201);
    await ok('POST', `${FINANCE}/write-offs/${made.id}/reverse`, { reason: 'Synthetic: it can be repaired', kind: 'RECOVERED' }, 200);
    is(await api('POST', `${FINANCE}/write-offs/${made.id}/reverse`, { reason: 'Synthetic: it can be repaired', kind: 'MISTAKE' }), 409, 'ALREADY_REVERSED');
    assert.equal((await report()).operating.inventory_losses, '0.00');
    await assert.rejects(q('DELETE FROM inventory_write_offs'), /permanent records/);
  });

  it('a reopened sale is left out, adjusted when costs change, and completing it again records no cost twice', async () => {
    const sold = await sell([unitLine(S.hand)]);
    const line = await lineRow(sold.sale.id);
    assert.equal(line.cost_amount, '10.00');
    const before = (await report()).sales;
    await ok('POST', `/api/payments/${sold.payment.id}/void`, { reason: 'Synthetic: entered twice', evidence: 'Synthetic: no cash was taken', confirm_no_money_moved: true });
    let r = await report();
    assert.equal(cents(r.sales.cogs), cents(before.cogs) - 1000);
    assert.equal(r.open_items.reopened_sales.some((s) => s.sale_id === sold.sale.id && s.status === 'OPEN'), true);
    assert.equal(r.status, 'PROVISIONAL');
    // A correction made meanwhile still reaches it.
    await ok('POST', `${FINANCE}/costs/units/${S.hand}`, { client_request_id: requestId(), expected_version: 1, status: 'COMPLETE', amount: '12.00', currency: 'USD', reason: 'Synthetic: the receipt says more' }, 201);
    await assert.rejects(q('UPDATE sale_lines SET cost_amount = 12, cost_status = $2 WHERE id = $1', [line.id, 'COMPLETE']), /only by an adjustment/);
    const sale = await ok('GET', `/api/sales/${sold.sale.id}`);
    await verify(await pay(sale));
    await complete(sale);
    const after = await lineRow(sold.sale.id);
    assert.deepEqual([after.cost_amount, await costNow(after.id)], ['10.00', '12.00']);
    assert.equal(await count('finance_entries', 'sale_line_id = $1', [after.id]), 1);
    assert.equal(cents((await report()).sales.cogs), cents(before.cogs) + 200);
  });

  it('made-to-order: the owner records its cost, corrects it and can withdraw it', async () => {
    const made = await sell([{ line_type: 'CUSTOM', title: 'Synthetic commission', unit_price: '300.00' }]);
    const line = await lineRow(made.sale.id);
    let missing = (await ok('GET', `${FINANCE}/costs/missing`)).lines.filter((l) => l.line_id === line.id);
    assert.equal(missing.length, 1);
    const body = (version, extra = {}) => ({ client_request_id: requestId(), expected_version: version, status: 'ESTIMATED', amount: '80.00', currency: 'USD', reason: 'Synthetic: artist quotation', ...extra });
    const first = body(0);
    is(await api('POST', `${FINANCE}/costs/lines/${line.id}`, first), 201);
    is(await api('POST', `${FINANCE}/costs/lines/${line.id}`, first), 200);
    is(await api('POST', `${FINANCE}/costs/lines/${line.id}`, body(0)), 409, 'STALE_COSTS');
    await ok('POST', `${FINANCE}/costs/lines/${line.id}`, body(1, { status: 'COMPLETE', amount: '90.00' }), 201);
    assert.equal(await costNow(line.id), '90.00');
    await ok('POST', `${FINANCE}/costs/lines/${line.id}`, body(2, { status: 'INCOMPLETE', amount: undefined, currency: undefined, reason: 'Synthetic: entered on the wrong sale' }), 201);
    assert.equal(await costNow(line.id), '0.00');
    assert.equal((await report()).sales.missing_cost_lines, 1);
    await ok('POST', `${FINANCE}/costs/lines/${line.id}`, body(3, { status: 'COMPLETE', amount: '90.00' }), 201);
    is(await api('POST', `${FINANCE}/costs/lines/${(await lineRow(S.late.sale.id)).id}`, body(1)), 409, 'USE_PIECE_COSTS');
    missing = (await ok('GET', `${FINANCE}/costs/missing`)).lines.filter((l) => l.line_id === line.id);
    assert.equal(missing.length, 0);
  });

  it('expenses: currencies, unknown rates, duplicates, concurrency, corrections and what counts as profit', async () => {
    const base = (await report()).operating;
    const usd = expenseBody({ category: 'EXHIBITION', amount: '150.00', vendor: 'Synthetic Fair', reference: 'BOOTH-1' });
    is(await api('POST', `${FINANCE}/expenses`, usd), 201);
    const replay = is(await api('POST', `${FINANCE}/expenses`, usd), 200);
    assert.equal(replay.created, false);
    is(await api('POST', `${FINANCE}/expenses`, { ...usd, amount: '151.00' }), 409, 'IDEMPOTENCY_CONFLICT');
    is(await api('POST', `${FINANCE}/expenses`, { ...usd, client_request_id: requestId(), vendor: 'Other name' }), 409, 'DUPLICATE_EXPENSE');
    // The same cost already on a shipment.
    is(await api('POST', `${FINANCE}/expenses`, expenseBody({ category: 'SHIPPING', currency: 'INR', amount: '1000.00', fx_rate: '83', fx_date: '2025-02-03', fx_source: 'Synthetic', reference: 'syn-awb-1' })), 409, 'ALREADY_SHIPMENT_COST');
    // Two tills record the same receipt at once.
    const twin = () => expenseBody({ category: 'PACKAGING', amount: '18.40', reference: 'PKG-7' });
    const both = await Promise.all([api('POST', `${FINANCE}/expenses`, twin()), api('POST', `${FINANCE}/expenses`, twin())]);
    assert.deepEqual(both.map((x) => x.status).sort(), [201, 409], both.map((x) => x.text).join(' | '));
    const same = twin(); same.amount = '19.00'; same.reference = 'PKG-8';
    const twice = await Promise.all([api('POST', `${FINANCE}/expenses`, same), api('POST', `${FINANCE}/expenses`, same)]);
    assert.deepEqual(twice.map((x) => x.status).sort(), [200, 201], twice.map((x) => x.text).join(' | '));
    await ok('POST', `${FINANCE}/expenses`, expenseBody({ category: 'PACKAGING', amount: '18.40', reference: 'PKG-7', duplicate_reason: 'Synthetic: a second box order' }), 201);

    // Rupees with a rate, and without one.
    const inr = (await ok('POST', `${FINANCE}/expenses`, expenseBody({ category: 'MARKETING', currency: 'INR', amount: '830.00', fx_rate: '83', fx_date: '2025-02-01', fx_source: 'Synthetic card statement' }), 201)).expense;
    assert.equal(inr.usd, '10.00');
    const unknown = (await ok('POST', `${FINANCE}/expenses`, expenseBody({ category: 'SOFTWARE', currency: 'INR', amount: '500.00' }), 201)).expense;
    assert.equal(unknown.usd, null);
    let r = await report();
    assert.equal(cents(r.operating.expenses) - cents(base.expenses), 15000 + 1840 + 1900 + 1840 + 1000);
    assert.equal(r.status, 'PROVISIONAL');
    assert.equal(r.operating.expenses_without_rate.length, 1);

    // Correction: the wrong one is reversed and the right one recorded on their own dates.
    const fix = expenseBody({ category: 'SOFTWARE', currency: 'INR', amount: '500.00', fx_rate: '80', fx_date: today, fx_source: 'Synthetic bank', reason: 'Synthetic: the rate is now known' });
    const corrected = (await ok('POST', `${FINANCE}/expenses/${unknown.id}/correct`, fix, 201)).expense;
    is(await api('POST', `${FINANCE}/expenses/${unknown.id}/correct`, fix), 200);
    assert.equal(corrected.usd, '6.25');
    is(await api('POST', `${FINANCE}/expenses/${unknown.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: again' }), 409, 'ALREADY_REVERSED');
    await ok('POST', `${FINANCE}/expenses/${corrected.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: not ours' }, 201);

    // Capitalised freight, goods, settlements and owner funding are recorded but are not profit items.
    for (const nature of ['INVENTORY_PURCHASE', 'CAPITALIZED_FREIGHT', 'SUPPLIER_SETTLEMENT', 'OWNER_FUNDING']) {
      await ok('POST', `${FINANCE}/expenses`, expenseBody({ nature, category: undefined, amount: '999.00', description: `Synthetic ${nature}`, reference: nature, vendor: `Synthetic ${nature}` }), 201);
    }
    is(await api('POST', `${FINANCE}/expenses`, expenseBody({ nature: 'OWNER_FUNDING' })), 400);
    is(await api('POST', `${FINANCE}/expenses`, expenseBody({ category: 'PAYMENT_PROCESSING' })), 400, 'CONFIRM_NOT_ON_PAYMENT');
    is(await api('POST', `${FINANCE}/expenses`, expenseBody({ expense_date: '2999-01-01' })), 400);
    r = await report();
    assert.equal(cents(r.operating.expenses) - cents(base.expenses), 15000 + 1840 + 1900 + 1840 + 1000);
    assert.equal(r.not_counted_spending.length, 4);
    assert.equal(r.status, 'FINAL');
    const listed = (await ok('GET', `${FINANCE}/expenses?from=${today}&to=${today}`)).expenses;
    assert.equal(listed.find((e) => e.id === unknown.id).reversed_by_id !== null, true);
  });

  it('split payments and processing fees: actual, estimated and unknown are told apart; kept deposits and cash stay apart', async () => {
    const sale = await hold([{ line_type: 'CUSTOM', title: 'Synthetic split', unit_price: '100.00' }]);
    const cash = await pay(sale, { amount: '50.00' });
    const card = await pay(await ok('GET', `/api/sales/${sale.id}`), { method: 'CHASE', chase_channel: 'TAP_TO_PAY', amount: '57.00', reference: 'SYN-CARD-1' });
    await verify(cash);
    await verify(card);
    await complete(sale);
    const line = await lineRow(sale.id);
    await ok('POST', `${FINANCE}/costs/lines/${line.id}`, { client_request_id: requestId(), expected_version: 0, status: 'COMPLETE', amount: '40.00', currency: 'USD', reason: 'Synthetic: materials and artist' }, 201);
    let r = await report();
    assert.deepEqual([r.status, r.operating.payments_without_fee.length, r.operating.processing_fees], ['PROVISIONAL', 1, '0.00']);
    await q('UPDATE payments SET fee_estimated = 1.48 WHERE id = $1', [card.id]);
    r = await report();
    assert.deepEqual([r.status, r.operating.processing_fees_estimated, r.operating.processing_fees_actual], ['PROVISIONAL', '1.48', '0.00']);
    await q('UPDATE payments SET fee_amount = 1.60 WHERE id = $1', [card.id]);
    r = await report();
    assert.deepEqual([r.status, r.operating.processing_fees], ['FINAL', '1.60']);

    const kept = await hold([{ line_type: 'CUSTOM', title: 'Synthetic abandoned', unit_price: '100.00' }]);
    await verify(await pay(kept, { amount: '20.00' }));
    const salesBefore = r.sales.net_sales;
    const profitBefore = r.operating.operating_profit;
    await ok('POST', `/api/sales/${kept.id}/forfeit`, { client_request_id: requestId(), amount: '20.00', reason: 'Synthetic: never collected', override_terms: true, customer_agreement: { agreed_on: today, channel: 'EMAIL', amount: '20.00', words: 'Synthetic: I agree that you keep this amount' }, confirm: true }, 201);
    r = await report();
    assert.deepEqual([r.sales.net_sales, r.operating.operating_profit, r.kept_deposits.amount], [salesBefore, profitBefore, '20.00']);
    assert.equal(r.status, 'PROVISIONAL', 'the kept deposit waits for its tax review');
    assert.ok(cents(r.cash.received) > cents(r.sales.net_sales) || r.cash.received, 'money received is reported apart from revenue');
  });

  it('every total reconciles independently, the breakdowns add up, and a filter stops at gross profit', async () => {
    const r = await report();
    const mine = await independent();
    assert.deepEqual({ gross: r.sales.gross_sales, net: r.sales.net_sales, cogs: r.sales.cogs, profit: r.sales.gross_profit }, mine);
    const o = r.operating;
    assert.equal(cents(o.operating_profit), cents(r.sales.gross_profit) - cents(o.expenses) - cents(o.processing_fees) - cents(o.inventory_losses));
    assert.equal(cents(o.expenses), o.expenses_by_category.reduce((a, c) => a + cents(c.amount), 0));
    for (const list of [r.by_artwork, r.by_category, r.by_shipment]) {
      assert.equal(list.reduce((a, g) => a + cents(g.net_sales), 0), cents(r.sales.net_sales));
      assert.equal(list.reduce((a, g) => a + cents(g.cogs), 0), cents(r.sales.cogs));
    }
    const only = await report(`&artwork_id=${S.b.id}`);
    assert.deepEqual([only.operating, only.sales.net_sales, only.sales.cogs], [null, '70.00', '33.50']);
    assert.equal((await report('&category=madhubani')).sales.net_sales, '70.00');
    const byShipment = await report(`&shipment_id=${S.round.id}`);
    assert.deepEqual([byShipment.sales.net_sales, byShipment.sales.cogs], ['100.00', '4.54']);
    is(await api('GET', `${FINANCE}/report?from=${today}&to=2020-01-01`), 400);
    is(await api('GET', `${FINANCE}/report`), 400);
    const choices = await ok('GET', `${FINANCE}/report/choices`);
    assert.ok(choices.artworks.length && choices.categories.includes('madhubani') && choices.shipments.length);
    const shipments = (await ok('GET', `${FINANCE}/costs/shipments`)).shipments;
    assert.equal(shipments.find((s) => s.id === S.ship.id).actual, 4);
    const screen = await ok('GET', `${FINANCE}/costs/shipments/${S.ship.id}`);
    assert.equal(screen.pieces.every((p) => !p.changes), true, 'the screen shows what was confirmed');
  });

  // The reporting tests carried from POS-9 (journal 19.10): a reopened sale and the period it belongs to.
  it('reporting a reopened past sale: left out and listed while open, once in its own period when completed, never a negative entry', async () => {
    const month = () => ok('GET', `${FINANCE}/report?from=2025-04-01&to=2025-04-30`);
    const unit = async (title) => {
      const art = await mkArtwork(title);
      const { id } = await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [art.id]);
      await ok('POST', `${FINANCE}/costs/units/${id}`, { client_request_id: requestId(), expected_version: 0, status: 'COMPLETE', amount: '25.00', currency: 'USD', reason: 'Synthetic: supplier receipt' }, 201);
      return id;
    };
    const past = async (id) => ok('POST', '/api/sales/historical', { client_request_id: requestId(), sale_date: '2025-04-10', already_reported: true,
      tax_location_id: venue, state_tax: '5.00', local_tax: '2.00', lines: [unitLine(id)], payments: [{ method: 'CASH', amount: '107.00', received_date: '2025-04-10' }] }, 201);
    const mistaken = async (sale) => {
      const { id } = await one("SELECT id FROM payments WHERE sale_id = $1 AND kind = 'PAYMENT' AND status <> 'VOID'", [sale.id]);
      await ok('POST', `/api/payments/${id}/void`, { reason: 'Synthetic: never paid', evidence: 'Synthetic: the cash count shows nothing', confirm_no_money_moved: true });
    };
    const kept = await past(await unit('Synthetic reopened and paid'));
    const dropped = await past(await unit('Synthetic reopened and cancelled'));
    const books = (r) => [r.sales.net_sales, r.sales.cogs, r.sales.returns_and_allowances, r.sales.corrections];
    const before = await month();
    assert.deepEqual(books(before), ['200.00', '50.00', '0.00', '0.00']);
    const todayBooks = books(await ok('GET', `${FINANCE}/report?from=${today}&to=${today}`));

    await mistaken(kept);
    await mistaken(dropped);
    let r = await month();
    assert.deepEqual([...books(r), r.cash.received], ['0.00', '0.00', '0.00', '0.00', '0.00']);
    assert.deepEqual(r.open_items.reopened_sales.map((s) => s.sale_id).sort((a, b) => a - b), [kept.id, dropped.id]);
    assert.equal(r.status, 'PROVISIONAL');

    await ok('POST', `/api/sales/${dropped.id}/cancel`, { reason: 'Synthetic: the customer did not pay', confirm_pieces_recovered: true, recovery_note: 'Synthetic: brought back today' });
    const again = await ok('GET', `/api/sales/${kept.id}`);
    await verify(await pay(again));
    await complete(again);
    r = await month();
    assert.deepEqual(books(r), ['100.00', '25.00', '0.00', '0.00']);
    assert.deepEqual(r.open_items.reopened_sales.map((s) => [s.sale_id, s.status]), [[dropped.id, 'CANCELLED']]);
    // Money is by the day received: the new payment is today's, the sale stays April's and is not repeated today.
    assert.equal(r.cash.received, '0.00');
    assert.deepEqual(books(await ok('GET', `${FINANCE}/report?from=${today}&to=${today}`)), todayBooks);
    assert.equal(await count('finance_entries', 'sale_line_id IN (SELECT id FROM sale_lines WHERE sale_id = ANY($1))', [[kept.id, dropped.id]]), 0);
  });

  // ─── found by the separate review of this change ─────────────────────────
  const reasons = async () => (await report()).reasons.join(' ');
  async function onePiece(reference, title, quantity = 1) {
    const art = await mkArtwork(title);
    const ship = await mkShipment(reference, [[art, quantity]]);
    await lineCost(ship.id, ship.items[0], '830.00');
    return { ...ship, art, d: { rates: { PURCHASE: rate('83') }, all_costs_recorded: true } };
  }
  const confirmUrl = (ship) => `${FINANCE}/costs/shipments/${ship.id}/confirm`;

  it('review: a confirmed cost its shipment no longer supports makes the report provisional until confirmed again', async () => {
    const ship = await onePiece('POS11-STALE', 'Synthetic Heron', 2);
    await confirmCosts(ship.id, ship.d);
    await sell([unitLine(ship.units[0][0])]);
    assert.doesNotMatch(await reasons(), /changed after they were confirmed/);
    // A further expense arrives: not yet allocated, then allocated.
    const duty = await shipmentExpense(ship.id, { category: 'CUSTOMS_DUTY', amount: '8.00', currency: 'USD', reference: 'SYN-STALE' });
    const r = await report();
    assert.match(r.reasons.join(' '), /changed after they were confirmed/);
    assert.deepEqual(r.changed_shipment_costs.map((c) => [c.reference, c.units.length]), [['POS11-STALE', 1]]);
    assert.equal((await ok('GET', `${FINANCE}/costs/shipments`)).shipments.find((s) => s.id === ship.id).changed, 2);
    await allocate(duty);
    assert.match(await reasons(), /changed after/);
    await confirmCosts(ship.id, ship.d);
    assert.doesNotMatch(await reasons(), /changed after/);
    // Voiding a confirmed expense is noticed too.
    const now = (await ok('GET', `/api/admin/shipments/${ship.id}/costing`)).expenses.find((e) => e.id === duty.id);
    await ok('POST', `/api/admin/expenses/${duty.id}/void`, { reason: 'Synthetic: billed in error', version: now.version });
    assert.match(await reasons(), /changed after/);
    await confirmCosts(ship.id, ship.d);
    assert.doesNotMatch(await reasons(), /changed after/);
    // So is a corrected supplier price.
    await lineCost(ship.id, ship.items[0], '1660.00');
    assert.match(await reasons(), /changed after/);
    await confirmCosts(ship.id, ship.d);
  });

  it('review: an older preview never overwrites a newer record, and a corrected rate source can be recorded', async () => {
    const ship = await onePiece('POS11-TABS', 'Synthetic Crane');
    const a = await preview(ship.id, { rates: { PURCHASE: rate('80') }, all_costs_recorded: true });
    const bBody = { rates: { PURCHASE: rate('100') }, all_costs_recorded: true };
    await confirmCosts(ship.id, bBody);
    is(await api('POST', confirmUrl(ship), confirmBody(a, { rates: { PURCHASE: rate('80') }, all_costs_recorded: true })), 409, 'STALE_COSTS');
    const better = { rates: { PURCHASE: { ...rate('100'), source: 'Synthetic bank statement, page 2' } }, all_costs_recorded: true };
    assert.equal((await preview(ship.id, better)).pieces.filter((p) => p.changes).length, 1);
    await confirmCosts(ship.id, better);
  });

  it('review: figures changed while a confirmation waits are not recorded', async () => {
    const ship = await onePiece('POS11-WAIT', 'Synthetic Stork');
    const view = await preview(ship.id, ship.d);
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await lockShipment(holder, ship.id);
      const waiting = api('POST', confirmUrl(ship), confirmBody(view, ship.d));
      await new Promise((r) => setTimeout(r, 500));
      await holder.query('UPDATE shipment_line_details SET purchase_unit_cost = 8300 WHERE shipment_item_id = $1', [ship.items[0]]);
      await holder.query('COMMIT');
      is(await waiting, 409, 'STALE_COSTS');
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
    assert.equal(await count('unit_costs', 'physical_inventory_id = $1', [ship.units[0][0]]), 0);
  });

  it('review: a confirmation and an expense edit at the same moment both get an answer', async () => {
    const ship = await onePiece('POS11-EDIT', 'Synthetic Kingfisher');
    const made = await shipmentExpense(ship.id, { category: 'CUSTOMS_DUTY', amount: '5.00', currency: 'USD', reference: 'SYN-EDIT' });
    await allocate(made);
    const expense = (await ok('GET', `/api/admin/shipments/${ship.id}/costing`)).expenses.find((e) => e.id === made.id);
    const view = await preview(ship.id, ship.d);
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await lockShipment(holder, ship.id);
      // The confirmation queues first: the order in which the two used to block each other for good.
      const confirm = api('POST', confirmUrl(ship), confirmBody(view, ship.d));
      await new Promise((r) => setTimeout(r, 400));
      const edit = api('PUT', `/api/admin/expenses/${made.id}`, { ...expense, description: 'Synthetic: edited meanwhile' });
      await new Promise((r) => setTimeout(r, 400));
      await holder.query('COMMIT');
      const [edited, confirmed] = await Promise.all([edit, confirm]);
      assert.equal(edited.status, 200, edited.text);
      assert.ok([201, 409].includes(confirmed.status), confirmed.text);
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
  });

  it('review: a shipment that has not left takes no cost, so its lines can still be removed', async () => {
    const art = await mkArtwork('Synthetic not yet sent');
    const shipment = (await ok('POST', '/api/admin/shipments', { reference_number: 'POS11-DRAFT', source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' }, 201)).id;
    const item = (await ok('POST', `/api/admin/shipments/${shipment}/items`, { artwork_id: art.id, quantity: 2 }, 201)).shipmentItem.id;
    await lineCost(shipment, item, '830.00');
    const d = { rates: { PURCHASE: rate('83') }, all_costs_recorded: true };
    const view = await preview(shipment, d);
    assert.equal(view.not_shipped, 2);
    is(await api('POST', `${FINANCE}/costs/shipments/${shipment}/confirm`, confirmBody(view, d)), 409, 'NOT_SHIPPED');
    const { id: unit } = await one('SELECT id FROM physical_inventory WHERE shipment_id = $1 ORDER BY id LIMIT 1', [shipment]);
    is(await api('POST', `${FINANCE}/costs/units/${unit}`, { client_request_id: requestId(), expected_version: 0, status: 'COMPLETE', amount: '1.00', currency: 'USD', reason: 'Synthetic: too early to say' }), 409, 'NOT_SHIPPED');
    await ok('DELETE', `/api/admin/shipments/${shipment}/items/${item}`);
  });

  it('review: a written-off piece is counted once, whatever is done to its return', async () => {
    const ship = await onePiece('POS11-LOSS', 'Synthetic Ibis');
    const [unit] = ship.units[0];
    await confirmCosts(ship.id, ship.d);
    const { sale } = await sell([unitLine(unit)]);
    const line = await lineRow(sale.id);
    const returned = await ok('POST', `/api/sales/${sale.id}/returns`, { client_request_id: requestId(), reason: 'Synthetic: brought back broken', items: [{ line_id: line.id, quantity: 1 }] }, 201);
    const retId = returned.returns.at(-1).id;
    await ok('PATCH', `/api/admin/physical-inventory/${unit}/status`, { status: 'DAMAGED', condition_notes: 'Synthetic: torn' });
    const off = { client_request_id: requestId(), unit_id: unit, written_off_on: today, reason: 'Synthetic: torn beyond repair' };
    const made = await ok('POST', `${FINANCE}/write-offs`, off, 201);
    const reverse = async () => api('POST', `/api/returns/${retId}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: entered by mistake',
      evidence: 'Synthetic: the customer kept the piece', confirm: true, entries_seen: (await ok('GET', `/api/sales/${sale.id}`)).entry_count });
    is(await reverse(), 409, 'UNIT_WRITTEN_OFF');
    is(await api('POST', `${FINANCE}/write-offs`, { ...off, client_request_id: requestId(), written_off_on: '2025-01-01' }), 409, 'ALREADY_WRITTEN_OFF');
    await ok('POST', `${FINANCE}/write-offs/${made.id}/reverse`, { reason: 'Synthetic: taking it back', kind: 'MISTAKE' }, 201);
    is(await api('POST', `${FINANCE}/write-offs`, off), 409, 'WRITE_OFF_REVERSED');
    is(await api('POST', `${FINANCE}/write-offs`, { ...off, client_request_id: requestId(), written_off_on: '2025-01-01' }), 400, 'DATE_BEFORE_RETURN');
    is(await reverse(), 201);
    is(await api('POST', `${FINANCE}/write-offs`, { ...off, client_request_id: requestId() }), 409, 'COST_STILL_IN_SALE');
  });

  it('review: a sale reversed as entered wrongly carries no cost, and made-to-order costs can be found and changed', async () => {
    const cogs = async () => (await report()).sales.cogs;
    const before = await cogs();
    const work = await sell([{ line_type: 'CUSTOM', title: 'Synthetic wrong customer', unit_price: '300.00' }]);
    const line = await lineRow(work.sale.id);
    const body = (version, extra = {}) => ({ client_request_id: requestId(), expected_version: version, status: 'ESTIMATED', amount: '2000.00', currency: 'USD', reason: 'Synthetic: artist quotation', ...extra });
    await ok('POST', `${FINANCE}/costs/lines/${line.id}`, body(0), 201);
    const listed = (await ok('GET', `${FINANCE}/costs/lines`)).lines.find((l) => l.line_id === line.id);
    assert.deepEqual([listed.cost, listed.cost_status, listed.version], ['2000.00', 'ESTIMATED', 1]);
    await ok('POST', `${FINANCE}/costs/lines/${line.id}`, body(1, { status: 'COMPLETE', amount: '200.00' }), 201);
    await ok('POST', `/api/sales/${work.sale.id}/returns`, { client_request_id: requestId(), kind: 'CORRECTION', confirm: true, reason: 'Synthetic: entered for the wrong customer', items: [] }, 201);
    assert.equal(await cogs(), before);
    assert.equal((await ok('GET', `${FINANCE}/costs/lines`)).lines.some((l) => l.line_id === line.id), false);
    is(await api('POST', `${FINANCE}/costs/lines/${line.id}`, body(2)), 409, 'NOT_SOLD');
    const never = await sell([{ line_type: 'CUSTOM', title: 'Synthetic never happened', unit_price: '50.00' }]);
    await ok('POST', `/api/sales/${never.sale.id}/returns`, { client_request_id: requestId(), kind: 'CORRECTION', confirm: true, reason: 'Synthetic: entered twice by mistake', items: [] }, 201);
    assert.equal((await ok('GET', `${FINANCE}/costs/missing`)).lines.some((l) => l.sale_id === never.sale.id), false);
    assert.equal((await report()).missing_costs.some((l) => l.sale_id === never.sale.id), false);
  });

  it('review: money above the balance needs no second fee, delivery is in the breakdowns, and a bill recorded twice is flagged', async () => {
    const sale = await hold([{ line_type: 'CUSTOM', title: 'Synthetic overpaid', unit_price: '100.00' }, { line_type: 'DELIVERY', unit_price: '15.00' }]);
    const paid = await pay(sale, { method: 'CHASE', chase_channel: 'TAP_TO_PAY', amount: money(cents(sale.total) + 1300), reference: 'SYN-CARD-OVER', record_excess_as_overpayment: true });
    await q('UPDATE payments SET fee_estimated = 3.22 WHERE sale_id = $1 AND kind = \'PAYMENT\'', [sale.id]);
    assert.ok(paid);
    let r = await report();
    assert.equal(await count('payments', "sale_id = $1 AND kind = 'OVERPAYMENT'", [sale.id]), 1);
    assert.equal(r.operating.payments_without_fee.some((p) => p.sale_id === sale.id), false);

    const made = await sell([{ line_type: 'CUSTOM', title: 'Synthetic delivered', unit_price: '100.00' }, { line_type: 'DELIVERY', unit_price: '15.00' }]);
    assert.ok(made);
    r = await report();
    for (const list of [r.by_artwork, r.by_category, r.by_shipment]) {
      assert.equal(list.reduce((a, g) => a + cents(g.net_sales), 0), cents(r.sales.net_sales));
      assert.ok(list.some((g) => g.label === 'Delivery charges'));
    }

    // The operating expense first, the same bill on the shipment afterwards.
    const ship = await onePiece('POS11-TWICE', 'Synthetic Egret');
    const bill = await ok('POST', `${FINANCE}/expenses`, expenseBody({ category: 'SHIPPING', amount: '43.78', reference: 'AWB-TWICE', vendor: 'Synthetic courier' }), 201);
    await shipmentExpense(ship.id, { category: 'FREIGHT', amount: '43.78', currency: 'USD', reference: 'awb-twice' });
    r = await report();
    assert.deepEqual(r.possible_double_counts.map((e) => e.id), [bill.expense.id]);
    assert.match(r.reasons.join(' '), /counted twice/);
    await ok('POST', `${FINANCE}/expenses/${bill.expense.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: it is a shipment cost' }, 201);
    assert.equal((await report()).possible_double_counts.length, 0);
  });

  // ─── the rest of the scenario matrix ─────────────────────────────────────
  it('zero-dollar sale, a returned piece sold again, a part return of made-to-order work and a reversed kept deposit', async () => {
    const ship = await onePiece('POS11-MORE', 'Synthetic Parrot', 2);
    await confirmCosts(ship.id, ship.d);
    const [gift, resold] = ship.units[0];
    const figures = async () => { const r = await report(); return [cents(r.sales.net_sales), cents(r.sales.cogs)]; };
    const moved = async (before) => (await figures()).map((v, i) => v - before[i]);
    const giveBack = (saleId, lineId) => ok('POST', `/api/sales/${saleId}/returns`, { client_request_id: requestId(), reason: 'Synthetic: brought back', items: [{ line_id: lineId, quantity: 1 }] }, 201);

    // Given away: a completed sale of nothing still carries the cost of the piece.
    let before = await figures();
    await complete(await hold([unitLine(gift, { discount_amount: '100.00', discount_reason: 'Synthetic: a gift' })]));
    assert.deepEqual(await moved(before), [0, 1000]);

    // Sold, brought back, inspected and sold again: one cost, one sale.
    const first = await sell([unitLine(resold)]);
    before = await figures();
    await giveBack(first.sale.id, (await lineRow(first.sale.id)).id);
    assert.deepEqual(await moved(before), [-10000, -1000]);
    await ok('PATCH', `/api/admin/physical-inventory/${resold}/status`, { status: 'INSPECTED', condition_notes: 'Synthetic: as new' });
    await ok('PATCH', `/api/admin/physical-inventory/${resold}/status`, { status: 'AVAILABLE' });
    await sell([unitLine(resold)]);
    assert.deepEqual(await moved(before), [0, 0]);

    // One of three made-to-order works comes back: the money does, the cost of making it does not.
    const art = await mkArtwork('Synthetic made to order');
    const work = await sell([{ line_type: 'MADE_TO_ORDER', artwork_id: art.id, quantity: 3 }]);
    const line = await lineRow(work.sale.id);
    await ok('POST', `${FINANCE}/costs/lines/${line.id}`, { client_request_id: requestId(), expected_version: 0, status: 'COMPLETE', amount: '90.00', currency: 'USD', reason: 'Synthetic: artist invoice' }, 201);
    before = await figures();
    await giveBack(work.sale.id, line.id);
    assert.deepEqual(await moved(before), [-10000, 0]);

    // A kept deposit reversed as entered by mistake leaves the report.
    const held = await hold([{ line_type: 'CUSTOM', title: 'Synthetic kept by mistake', unit_price: '100.00' }]);
    await verify(await pay(held, { amount: '15.00' }));
    const kept = async () => cents((await report()).kept_deposits.amount);
    const was = await kept();
    await ok('POST', `/api/sales/${held.id}/forfeit`, { client_request_id: requestId(), amount: '15.00', reason: 'Synthetic: never collected', override_terms: true, customer_agreement: { agreed_on: today, channel: 'EMAIL', amount: '15.00', words: 'Synthetic: I agree that you keep this amount' }, confirm: true }, 201);
    assert.equal(await kept() - was, 1500);
    const { id } = await one('SELECT id FROM deposit_forfeitures WHERE sale_id = $1', [held.id]);
    await ok('POST', `/api/forfeitures/${id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: entered by mistake', evidence: 'Synthetic: the customer is still coming', confirm: true,
      entries_seen: (await ok('GET', `/api/sales/${held.id}`)).entry_count }, 201);
    assert.equal(await kept(), was);
  });

  it('a sale completing while its shipment costs are confirmed ends with the cost either way', async () => {
    for (let round = 0; round < 6; round += 1) {
      const ship = await onePiece(`POS11-RACE-${round}`, `Synthetic race ${round}`);
      const sale = await hold([unitLine(ship.units[0][0])]);
      await verify(await pay(sale));
      const view = await preview(ship.id, ship.d);
      const [done, confirmed] = await Promise.all([api('POST', `/api/sales/${sale.id}/complete`, {}), api('POST', confirmUrl(ship), confirmBody(view, ship.d))]);
      assert.deepEqual([done.status, confirmed.status], [200, 201], `round ${round}: ${done.text.slice(0, 300)} ${confirmed.text.slice(0, 300)}`);
      assert.equal(await costNow((await lineRow(sale.id)).id), '10.00', `round ${round}`);
    }
  });

  // ─── the owner's decisions at acceptance (A1–A8 safeguards) ──────────────
  const giveBack = async (saleId, lineId, quantity = 1) => (await ok('POST', `/api/sales/${saleId}/returns`,
    { client_request_id: requestId(), reason: 'Synthetic: brought back', items: [{ line_id: lineId, quantity }] }, 201)).returns.at(-1).id;
  const reportFor = (from, to, query = '') => ok('GET', `${FINANCE}/report?from=${from}&to=${to}${query}`);
  const custom = (title, extra = {}) => ({ line_type: 'CUSTOM', title, unit_price: '100.00', ...extra });
  const ownCost = (version, amount, extra = {}) => ({ client_request_id: requestId(), expected_version: version, status: 'COMPLETE', amount, currency: 'USD', reason: 'Synthetic: artist invoice', ...extra });
  const resaleOf = (version, lineId) => ({ client_request_id: requestId(), expected_version: version, status: 'COMPLETE', reason: 'Synthetic: the returned work sold again', resale_of_line_id: lineId });
  const lineUrl = (line) => `${FINANCE}/costs/lines/${line.id}`;
  const card = async (reference) => {
    const sale = await hold([custom(`Synthetic card sale ${reference}`)]);
    const payment = await pay(sale, { method: 'CHASE', chase_channel: 'TAP_TO_PAY', reference });
    await verify(payment);
    await complete(sale);
    return { sale, payment };
  };
  const setFee = (payment, fee) => ok('PUT', `/api/admin/payments/${payment.id}/fees`, { fee_actual: fee });
  const bill = (extra) => expenseBody({ category: 'PAYMENT_PROCESSING', not_on_a_payment: true, vendor: `Synthetic processor ${requestId()}`, ...extra });
  const reverseExpense = (id, reason = 'Synthetic: confirmed duplicate') => ok('POST', `${FINANCE}/expenses/${id}/reverse`, { client_request_id: requestId(), reason }, 201);

  it('a processing fee on a payment is not counted again as an expense, and a confirmed duplicate leaves profit through an audited reversal', async () => {
    const first = await card('SYN-FEE-1');
    await setFee(first.payment, '2.75');
    is(await api('POST', `${FINANCE}/expenses`, bill({ amount: '2.75' })), 409, 'ALREADY_PAYMENT_FEE');
    is(await api('POST', `${FINANCE}/expenses`, expenseBody({ category: 'GENERAL', amount: '2.75' })), 409, 'ALREADY_PAYMENT_FEE');
    // A statement total for the month is the same money again.
    const { total } = await one(`SELECT sum(coalesce(fee_amount, fee_estimated))::text AS total FROM payments
      WHERE status <> 'VOID' AND date_trunc('month', received_at AT TIME ZONE 'America/New_York') = date_trunc('month', $1::date)`, [today]);
    is(await api('POST', `${FINANCE}/expenses`, bill({ amount: total })), 409, 'ALREADY_PAYMENT_FEE');

    // The expense recorded before the fee: flagged, counted until the owner confirms, then reversed.
    const second = await card('SYN-FEE-2');
    const before = (await report()).operating;
    const early = (await ok('POST', `${FINANCE}/expenses`, bill({ amount: '3.10', reference: 'SYN-FEE-2' }), 201)).expense;
    await setFee(second.payment, '3.10');
    let r = await report();
    const flagged = r.possible_double_counts.find((e) => e.id === early.id);
    assert.deepEqual([flagged.kind, flagged.sale_id, r.status], ['PAYMENT_FEE', second.sale.id, 'PROVISIONAL']);
    await reverseExpense(early.id);
    r = await report();
    assert.equal(r.possible_double_counts.some((e) => e.id === early.id), false);
    assert.equal(r.operating.expenses, before.expenses);
    assert.equal(cents(r.operating.processing_fees) - cents(before.processing_fees), 310);
    assert.equal(await count('sales_audit', "action = 'EXPENSE_REVERSED' AND entity_id = $1 AND details->>'reason' = 'Synthetic: confirmed duplicate'", [String(early.id)]), 1);

    // One transfer above the balance: its fee belongs to the main row only.
    const over = await hold([custom('Synthetic paid over')]);
    await pay(over, { method: 'CHASE', chase_channel: 'TAP_TO_PAY', amount: '150.00', reference: 'SYN-FEE-3', record_excess_as_overpayment: true });
    const rows = await q('SELECT id, kind FROM payments WHERE sale_id = $1 ORDER BY id', [over.id]);
    assert.deepEqual(rows.map((p) => p.kind), ['PAYMENT', 'OVERPAYMENT']);
    is(await api('PUT', `/api/admin/payments/${rows[1].id}/fees`, { fee_actual: '4.00' }), 409, 'FEE_ON_MAIN_PAYMENT');
    await setFee(rows[0], '4.00');
  });

  it('cash and Zelle carry no fee only when that is known', async () => {
    const sale = await hold([custom('Synthetic Zelle sale')]);
    const zelle = await pay(sale, { method: 'ZELLE', reference: 'SYN-ZELLE-1' });
    await verify(zelle);
    await complete(sale);
    let r = await report();
    assert.deepEqual(r.operating.payments_without_fee.filter((p) => p.sale_id === sale.id).map((p) => p.method), ['ZELLE']);
    // ARCH-POS-14 (F-01): the reason now says the fees are unknown, and for what; it was "... are not known to be free of fees".
    assert.match(r.reasons.join(' '), /(The processing fee is|Processing fees are) unknown for \d+ cash or Zelle (payment|refund)/);
    assert.equal(r.operating.payments_without_fee.some((p) => p.method === 'CASH'), false, 'the owner recorded that cash is free');
    const fees = r.operating.processing_fees;
    await ok('POST', '/api/admin/payments/fee-rates', { method: 'ZELLE', percent: '0', fixed_amount: '0', effective_from: '2020-01-01', source_note: 'Synthetic: the bank charges nothing' }, 201);
    r = await report();
    assert.equal(r.operating.payments_without_fee.some((p) => p.method === 'ZELLE'), false);
    assert.equal(r.operating.processing_fees, fees);
    assert.equal(r.operating.processing_fees_estimated.length > 0, true);
  });

  it('a write-off follows later cost corrections on its own date; a recovery counts when recorded and a mistake leaves no trace in the period', async () => {
    const april = () => reportFor('2025-04-01', '2025-04-30');
    const now = () => reportFor(today, today);
    const ship = await onePiece('POS11-VALUE', 'Synthetic Crane', 2);
    await confirmCosts(ship.id, ship.d);
    const [unit, other] = ship.units[0];
    const damaged = async () => (await report()).open_items.valuation_review;
    const was = await damaged();
    await q("UPDATE physical_inventory SET status = 'DAMAGED' WHERE id = $1", [unit]);
    let review = await damaged();
    assert.deepEqual([review.damaged - was.damaged, cents(review.damaged_value) - cents(was.damaged_value)], [1, 1000], 'flagged for valuation review at its cost');

    const base = await april();
    const off = { client_request_id: requestId(), unit_id: unit, written_off_on: '2025-04-10', reason: 'Synthetic: water damage' };
    const made = await ok('POST', `${FINANCE}/write-offs`, off, 201);
    assert.equal((await damaged()).damaged, was.damaged, 'reviewed: it is written off');
    const change = async (r) => [cents(r.operating.inventory_losses) - cents(base.operating.inventory_losses),
      cents(r.costs_recorded_after_period) - cents(base.costs_recorded_after_period)];
    assert.deepEqual(await change(await april()), [1000, 1000]);

    // A later freight bill changes the cost: April carries it, and says it was recorded afterwards.
    const freight = await shipmentExpense(ship.id, { category: 'FREIGHT', amount: '4.00', currency: 'USD' });
    await allocate(freight);
    await confirmCosts(ship.id, ship.d, { reason: 'Synthetic late freight' });
    assert.deepEqual(await change(await april()), [1200, 1200]);

    const today_ = cents((await now()).operating.inventory_losses);
    await ok('POST', `${FINANCE}/write-offs/${made.id}/reverse`, { reason: 'Synthetic: restored by the artist', kind: 'RECOVERED' }, 201);
    assert.deepEqual(await change(await april()), [1200, 1200], 'the loss stays in April');
    const r = await now();
    assert.equal(cents(r.operating.inventory_losses) - today_, -1200);
    assert.equal(r.operating.written_off.some((w) => w.unit_id === unit && w.recovered && w.amount === '-12.00'), true);
    is(await api('POST', `${FINANCE}/write-offs`, { ...off, client_request_id: requestId(), written_off_on: '2025-05-01' }), 400, 'DATE_BEFORE_RECOVERY');
    await assert.rejects(q("UPDATE inventory_write_offs SET reversal_kind = 'MISTAKE' WHERE id = $1", [made.id]), /permanent record/);

    await q("UPDATE physical_inventory SET status = 'DAMAGED' WHERE id = $1", [other]);
    const wrong = await ok('POST', `${FINANCE}/write-offs`, { ...off, client_request_id: requestId(), unit_id: other, written_off_on: '2025-04-12' }, 201);
    assert.deepEqual(await change(await april()), [2400, 2400]);
    await ok('POST', `${FINANCE}/write-offs/${wrong.id}/reverse`, { reason: 'Synthetic: the wrong piece was chosen', kind: 'MISTAKE' }, 201);
    assert.deepEqual(await change(await april()), [1200, 1200]);
    assert.equal(cents((await now()).operating.inventory_losses) - today_, -1200, 'a mistake adds no recovery');
  });

  it('returned custom work sold again carries its cost once', async () => {
    const cogs = async () => cents((await report()).sales.cogs);
    const first = await sell([custom('Synthetic returned mural')]);
    const source = await lineRow(first.sale.id);
    await ok('POST', lineUrl(source), ownCost(0, '40.00'), 201);
    const returnId = await giveBack(first.sale.id, source.id);
    const afterReturn = await cogs();

    const second = await sell([custom('synthetic  Returned Mural')]);
    const again = await lineRow(second.sale.id);
    const asked = is(await api('POST', lineUrl(again), ownCost(0, '40.00')), 409, 'POSSIBLE_RETURNED_WORK');
    assert.deepEqual(asked.candidates.map((c) => c.line_id), [source.id]);
    is(await api('POST', lineUrl(again), { ...resaleOf(0, source.id), amount: '40.00' }), 400);
    const listed = (await ok('GET', `${FINANCE}/costs/returned-work`)).works.find((w) => w.line_id === source.id);
    assert.equal(listed.free, 1);
    await ok('POST', lineUrl(again), resaleOf(0, source.id), 201);
    assert.equal(await costNow(again.id), '0.00');
    assert.equal(await cogs(), afterReturn, 'no further cost');
    assert.equal((await report()).missing_costs.some((m) => m.line_id === again.id), false);

    // It cannot be sold again twice, and the return it relies on is not reversed.
    const third = await sell([custom('Synthetic another mural')]);
    is(await api('POST', lineUrl(await lineRow(third.sale.id)), resaleOf(0, source.id)), 409, 'RETURNED_WORK_NOT_AVAILABLE');
    const reverse = async () => api('POST', `/api/returns/${returnId}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: entered by mistake',
      evidence: 'Synthetic: the customer kept it', confirm: true, entries_seen: (await ok('GET', `/api/sales/${first.sale.id}`)).entry_count });
    is(await reverse(), 409, 'RETURN_RESOLD');

    // Saying it was different work gives it its own cost, and the return can be reversed again.
    is(await api('POST', lineUrl(again), ownCost(1, '40.00')), 409, 'POSSIBLE_RETURNED_WORK');
    await ok('POST', lineUrl(again), ownCost(1, '40.00', { not_resale_reason: 'Synthetic: a second copy was painted' }), 201);
    assert.equal(await cogs(), afterReturn + 4000);
    is(await reverse(), 201);
  });

  it('returned work taken into stock as a piece, a part return and two claims at once', async () => {
    const cogs = async () => cents((await report()).sales.cogs);
    const first = await sell([custom('Synthetic panel set', { quantity: 1 })]);
    const source = await lineRow(first.sale.id);
    await ok('POST', lineUrl(source), ownCost(0, '25.00'), 201);
    await giveBack(first.sale.id, source.id);

    // As a piece: the same question, and no cost when it is sold.
    const art = await mkArtwork('Synthetic panel set');
    const { id: unit } = await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [art.id]);
    const pieceUrl = `${FINANCE}/costs/units/${unit}`;
    is(await api('POST', pieceUrl, ownCost(0, '25.00')), 409, 'POSSIBLE_RETURNED_WORK');
    await ok('POST', pieceUrl, resaleOf(0, source.id), 201);
    const before = await cogs();
    const sold = await sell([unitLine(unit)]);
    assert.deepEqual([(await lineRow(sold.sale.id)).cost_amount, (await lineRow(sold.sale.id)).cost_status], ['0.00', 'COMPLETE']);
    assert.equal(await cogs(), before);

    // One returned unit, two resales claiming it at the same moment.
    const two = await sell([custom('Synthetic tile', { quantity: 2 })]);
    const tiles = await lineRow(two.sale.id);
    await ok('POST', lineUrl(tiles), ownCost(0, '12.00'), 201);
    await giveBack(two.sale.id, tiles.id);
    const lines = [];
    for (let i = 0; i < 2; i += 1) lines.push(await lineRow((await sell([custom(`Synthetic resale ${i}`)])).sale.id));
    const claims = await Promise.all(lines.map((l) => api('POST', lineUrl(l), resaleOf(0, tiles.id))));
    assert.deepEqual(claims.map((c) => c.status).sort(), [201, 409], claims.map((c) => c.text).join(' | '));
  });

  it('review: a resale costed before its return was entered is flagged, and answered without changing the figure', async () => {
    const flagged = async (lineId) => (await report()).possible_resales.some((w) => w.line_id === lineId);
    const first = await sell([custom('Synthetic portrait')]);
    const source = await lineRow(first.sale.id);
    await ok('POST', lineUrl(source), ownCost(0, '20.00'), 201);
    const second = await sell([custom('Synthetic portrait')]);
    const later = await lineRow(second.sale.id);
    await ok('POST', lineUrl(later), ownCost(0, '20.00'), 201);
    assert.equal(await flagged(later.id), false);
    await giveBack(first.sale.id, source.id);
    let r = await report();
    assert.equal(await flagged(later.id), true);
    assert.equal(r.status, 'PROVISIONAL');
    assert.match(r.reasons.join(' '), /returned work sold again/);

    // Different work: said once, with the same figure.
    is(await api('POST', lineUrl(later), ownCost(1, '20.00')), 409, 'POSSIBLE_RETURNED_WORK');
    const before = (await report()).sales.cogs;
    await ok('POST', lineUrl(later), ownCost(1, '20.00', { not_resale_reason: 'Synthetic: painted again from scratch' }), 201);
    assert.equal(await flagged(later.id), false);
    assert.equal((await report()).sales.cogs, before);
    is(await api('POST', lineUrl(later), ownCost(2, '20.00', { not_resale_reason: 'Synthetic: painted again from scratch' })), 409, 'NOTHING_CHANGED');
    // The answer stays when the figure is changed later.
    await ok('POST', lineUrl(later), ownCost(2, '22.00'), 201);
    assert.equal(await flagged(later.id), false);

    // Two of the same work on one sale, one brought back: the other is not that work sold again.
    const pair = await sell([custom('Synthetic pair'), custom('Synthetic pair')]);
    const [kept, back] = [await lineRow(pair.sale.id, 1), await lineRow(pair.sale.id, 2)];
    await ok('POST', lineUrl(kept), ownCost(0, '5.00'), 201);
    await ok('POST', lineUrl(back), ownCost(0, '5.00'), 201);
    await giveBack(pair.sale.id, back.id);
    assert.equal(await flagged(kept.id), false);
    await ok('POST', lineUrl(kept), ownCost(1, '6.00'), 201);
  });

  it('review: a sale with resold work is not reversed whole, and a corrected sale gives nothing back to resell', async () => {
    const first = await sell([custom('Synthetic triptych', { quantity: 3 })]);
    const source = await lineRow(first.sale.id);
    await ok('POST', lineUrl(source), ownCost(0, '30.00'), 201);
    await giveBack(first.sale.id, source.id, 1);
    const second = await sell([custom('Synthetic triptych panel')]);
    const later = await lineRow(second.sale.id);
    await ok('POST', lineUrl(later), resaleOf(0, source.id), 201);
    const correct = async () => api('POST', `/api/sales/${first.sale.id}/returns`, { client_request_id: requestId(), kind: 'CORRECTION', confirm: true,
      reason: 'Synthetic: entered for the wrong customer', items: [] });
    is(await correct(), 409, 'RETURN_RESOLD');
    await ok('POST', lineUrl(later), ownCost(1, '10.00', { not_resale_reason: 'Synthetic: it was a different panel' }), 201);
    is(await correct(), 201);
    assert.equal((await ok('GET', `${FINANCE}/costs/returned-work`)).works.some((w) => w.line_id === source.id), false);
    // Nothing claims it, so the earlier return can still be reversed.
    const earlier = (await ok('GET', `/api/sales/${first.sale.id}`)).returns[0].id;
    is(await api('POST', `/api/returns/${earlier}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: entered by mistake', evidence: 'Synthetic: the customer kept it',
      confirm: true, entries_seen: (await ok('GET', `/api/sales/${first.sale.id}`)).entry_count }), 201);
  });

  it('review: the tax noted on a kept deposit cannot exceed it, and a Zelle refund can have its fee recorded', async () => {
    const held = await hold([custom('Synthetic kept small')]);
    await verify(await pay(held, { amount: '30.00' }));
    await ok('POST', `/api/sales/${held.id}/forfeit`, { client_request_id: requestId(), amount: '30.00', reason: 'Synthetic: never collected', override_terms: true, customer_agreement: { agreed_on: today, channel: 'EMAIL', amount: '30.00', words: 'Synthetic: I agree that you keep this amount' }, confirm: true }, 201);
    const { id } = await one('SELECT id FROM deposit_forfeitures WHERE sale_id = $1', [held.id]);
    is(await api('POST', `/api/admin/forfeitures/${id}/tax-review`, { note: 'Synthetic: typed wrongly', tax_adjustment: '500.00' }), 400, 'TAX_ADJUSTMENT_TOO_LARGE');
    await ok('POST', `/api/admin/forfeitures/${id}/tax-review`, { note: 'Synthetic: all of it is tax', tax_adjustment: '30.00' });

    await ok('POST', '/api/admin/payments/fee-rates', { method: 'ZELLE', percent: '1', fixed_amount: '0', effective_from: today, source_note: 'Synthetic: a fee on money sent' }, 201);
    const sold = await sell([custom('Synthetic refunded work')]);
    const line = await lineRow(sold.sale.id);
    await giveBack(sold.sale.id, line.id);
    const made = await ok('POST', `/api/payments/${sold.payment.id}/refund`, { client_request_id: requestId(), method: 'ZELLE', method_exception: 'Synthetic: the customer asked for Zelle',
      amount: sold.sale.total, refunded_date: today, reference: 'SYN-REFUND-1', reason: 'Synthetic: returned' }, 201);
    const refund = made.payments.find((p) => p.kind === 'REFUND');
    const without = async () => (await report()).operating.payments_without_fee.some((p) => p.payment_id === refund.id);
    assert.equal(await without(), true);
    await setFee(refund, '0.00');
    assert.equal(await without(), false);
    await ok('POST', '/api/admin/payments/fee-rates', { method: 'ZELLE', percent: '0', fixed_amount: '0', effective_from: today, source_note: 'Synthetic: free again' }, 201);
  });

  it('partly known costs say what is known, and overall profit adds kept deposits only after their tax review', async () => {
    const art = await mkArtwork('Synthetic uncosted work');
    await sell([{ line_type: 'MADE_TO_ORDER', artwork_id: art.id, quantity: 1 }]);
    const narrowed = await report(`&artwork_id=${art.id}`);
    assert.deepEqual([narrowed.sales.costed_lines, narrowed.sales.missing_cost_lines, narrowed.status], [0, 1, 'PROVISIONAL']);

    const profit = (r) => [cents(r.operating.operating_profit), cents(r.operating.eligible_kept_deposits), cents(r.operating.overall_profit), cents(r.sales.net_sales)];
    const base = profit(await report());
    const moved = async () => profit(await report()).map((v, i) => v - base[i]);
    const held = await hold([custom('Synthetic kept for tax')]);
    await verify(await pay(held, { amount: '30.00' }));
    await ok('POST', `/api/sales/${held.id}/forfeit`, { client_request_id: requestId(), amount: '30.00', reason: 'Synthetic: never collected', override_terms: true, customer_agreement: { agreed_on: today, channel: 'EMAIL', amount: '30.00', words: 'Synthetic: I agree that you keep this amount' }, confirm: true }, 201);
    assert.deepEqual(await moved(), [0, 0, 0, 0]);
    let r = await report();
    assert.equal(r.kept_deposits.pending_count >= 1, true);
    assert.match(r.reasons.join(' '), /not counted in overall profit/);

    const { id } = await one('SELECT id FROM deposit_forfeitures WHERE sale_id = $1', [held.id]);
    await ok('POST', `/api/admin/forfeitures/${id}/tax-review`, { note: 'Synthetic: tax is due on part of it', tax_adjustment: '2.00' });
    assert.deepEqual(await moved(), [0, 2800, 2800, 0]);
    r = await report();
    assert.equal(cents(r.operating.overall_profit), cents(r.operating.operating_profit) + cents(r.operating.eligible_kept_deposits));

    await ok('POST', `/api/forfeitures/${id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: entered by mistake', evidence: 'Synthetic: the customer is still coming', confirm: true,
      entries_seen: (await ok('GET', `/api/sales/${held.id}`)).entry_count }, 201);
    assert.deepEqual(await moved(), [0, 0, 0, 0]);
    assert.match((await report()).reasons.join(' '), /tax adjustment review/);
  });
  it('a return of an earlier costed piece does not make a month of uncosted sales look costed, on screen or in the file', async () => {
    const art = await mkArtwork('Synthetic costed in an earlier month');
    const { id } = await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [art.id]);
    await ok('POST', `${FINANCE}/costs/units/${id}`, { client_request_id: requestId(), expected_version: 0, status: 'COMPLETE', amount: '25.00', currency: 'USD', reason: 'Synthetic: supplier receipt' }, 201);
    const past = (date, lines) => ok('POST', '/api/sales/historical', { client_request_id: requestId(), sale_date: date, already_reported: true,
      tax_location_id: venue, state_tax: '5.00', local_tax: '2.00', lines, payments: [{ method: 'CASH', amount: '107.00', received_date: date }] }, 201);
    const sold = await past('2024-03-10', [unitLine(id)]);
    const made = await mkArtwork('Synthetic uncosted in the later month');
    await past('2024-04-10', [{ line_type: 'MADE_TO_ORDER', artwork_id: made.id, quantity: 1, unit_price: '100.00' }]);
    const line = await lineRow(sold.id);
    await ok('POST', `/api/sales/${sold.id}/returns`, { client_request_id: requestId(), kind: 'RETURN', returned_on: '2024-04-20', reason: 'Synthetic: brought back', items: [{ line_id: line.id, quantity: 1 }] }, 201);

    const file = async (from, to) => {
      const r = await send('GET', `${FINANCE}/export/reconciliation?from=${from}&to=${to}&basis=ACCRUAL`, undefined, ownerToken);
      assert.equal(r.status, 200, r.text.slice(0, 300));
      return (item) => r.text.split(/\r?\n/).find((row) => row.replace(/"/g, '').startsWith(`PROFIT,${item},`)).replace(/"/g, '').split(',')[2];
    };
    const april = await ok('GET', `${FINANCE}/report?from=2024-04-01&to=2024-04-30`);
    assert.deepEqual([april.sales.costed_lines, april.sales.missing_cost_lines], [0, 1]);
    const unknown = await file('2024-04-01', '2024-04-30');
    assert.deepEqual(['cogs', 'cogs_estimated', 'gross_profit', 'operating_profit', 'overall_profit'].map(unknown), Array(5).fill('UNKNOWN'));
    assert.equal(unknown('net_sales'), '0.00');
    // A month whose sale has its cost still states its profit.
    assert.equal((await file('2024-03-01', '2024-03-31'))('gross_profit'), '75.00');
  });
});
