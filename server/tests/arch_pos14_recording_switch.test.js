'use strict';
// ARCH-POS-14: the switch for recording sales and accounts (POS_RECORDING), on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos14_recording_switch.test.js
//
// What it proves: Point of Sale activation does not by itself stop anything from being recorded; the switch does, on
// every route of the sales and accounts modules that writes, and it is off unless POS_RECORDING is exactly "on".
// The route list is taken from what the two modules register, so a route added later is covered without editing this.
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). The suite works in its own
// database named <that name>_rec_pos14 and drops it. Every name and figure here is invented.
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
const { registerSalesRoutes } = require('../sales/routes');
const { registerFinanceRoutes } = require('../finance/routes');
const { recordingOn } = require('../recordingSwitch');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const PROFILE = process.env.CHITRAKALA_SCHEMA_PROFILE;
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const NAME = `${BASE_DB}_rec_pos14`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos14rowner', password: password() };
const STAFF = { username: 'pos14rseller', password: password() };

// Every route the two modules register, exactly as the server registers them.
const ROUTES = (() => {
  const found = [];
  const app = {};
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) app[method] = (url) => found.push({ method: method.toUpperCase(), url });
  const none = () => {};
  const deps = { authenticateToken: none, authenticateAccount: none, pool: { query: none, connect: none }, db: {}, sendEmail: none };
  registerSalesRoutes(app, deps);
  registerFinanceRoutes(app, deps);
  return found;
})();
const WRITES = ROUTES.filter((r) => r.method !== 'GET');

let db; let server; let ownerToken; let staffToken; let ids;
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
async function start(settings = {}) {
  await stop();
  const port = await freePort();
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: URL_, PORT: String(port), JWT_SECRET: JWT, NODE_ENV: 'test', ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}), ...settings };
  const child = spawn(process.execPath, ['server.js'], { cwd: SERVER, env });
  let log = '';
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`backend did not start: ${log.slice(-400)}`)), 40000);
    child.stdout.on('data', (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } });
    child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error(`backend exited ${c}: ${log.slice(-400)}`)); });
  });
  child.removeAllListeners('exit');
  server = { base: `http://127.0.0.1:${port}`, child, log: () => log };
}
async function stop() {
  if (!server || server.child.exitCode !== null) return;
  const gone = new Promise((r) => server.child.once('exit', r)); server.child.kill(); await gone;
  server = null;
}
async function api(method, url, body, token = ownerToken) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(server.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text };
}
const is = (response, status, what) => { assert.equal(response.status, status, `${what || ''} ${response.text}`); return response.body; };

// The whole database, so that "nothing was written" covers every table, not only the ones someone thought of.
async function fingerprint() {
  const tables = await q("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
  const out = {};
  for (const { tablename } of tables) {
    out[tablename] = (await one(`SELECT md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text), '')) AS h FROM public."${tablename}" t`)).h;
  }
  return out;
}

// A real address for each route, so that a route that did run would have something to act on.
const address = (url) => url.replace(/:id\b/, () => {
  if (url.startsWith('/api/payments') || url.startsWith('/api/admin/payments/:id')) return String(ids.payment);
  if (url.startsWith('/api/sales/requests')) return String(ids.request);
  if (url.startsWith('/api/sales/')) return String(ids.sale);
  if (url.startsWith('/api/admin/tax/locations')) return String(ids.location);
  if (url.startsWith('/api/admin/tax/rates')) return String(ids.rate);
  return '1';
});

describe('ARCH-POS-14: the switch for recording sales and accounts', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 4 });
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos14r-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    await start({ POS_RECORDING: 'on' });
    ownerToken = is(await api('POST', '/api/auth/login', OWNER, null), 200).token;
    staffToken = is(await api('POST', '/api/auth/login', STAFF, null), 200).token;
    const place = is(await api('POST', '/api/admin/tax/locations', { name: 'Synthetic venue', kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests' }), 201);
    const rated = is(await api('POST', `/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented for testing' }), 201);
    const request = (await one("INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('Synthetic Buyer', 'buyer@example.invalid', 'CONFIRMED') RETURNING id")).id;
    ids = { location: place.id, rate: rated.rates[0].id, request };
  });

  after(async () => {
    await stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  it('only the exact value "on" switches recording on', () => {
    assert.equal(recordingOn({ POS_RECORDING: 'on' }), true);
    for (const value of [undefined, '', 'off', 'ON', 'On', ' on', 'on ', 'true', '1', 'yes']) {
      assert.equal(recordingOn(value === undefined ? {} : { POS_RECORDING: value }), false, JSON.stringify(value));
    }
  });

  it('the modules register the write routes this suite expects to cover', () => {
    assert.ok(WRITES.length >= 60, `found ${WRITES.length}`);
    for (const url of ['/api/sales', '/api/sales/:id/payments', '/api/payments/:id/refund', '/api/sales/:id/returns', '/api/sales/:id/forfeit', '/api/sales/activation', '/api/admin/finance/expenses']) {
      assert.ok(WRITES.some((r) => r.url === url), url);
    }
  });

  it('Point of Sale activation does not stop recording: with the switch on, a sale and its payment are saved while not activated', async () => {
    assert.equal(is(await api('GET', '/api/sales/activation'), 200).active, false);
    const draft = is(await api('POST', '/api/sales', { client_request_id: 'pos14r-sale-1', channel: 'EXHIBITION', tax_location_id: ids.location, lines: [{ line_type: 'CUSTOM', title: 'Synthetic work', unit_price: '100.00' }] }), 201);
    const held = is(await api('POST', `/api/sales/${draft.id}/hold`, {}), 200);
    const paid = is(await api('POST', `/api/sales/${held.id}/payments`, { client_request_id: 'pos14r-pay-1', method: 'CASH', amount: '10.00', entries_seen: held.entry_count }), 201);
    assert.equal(paid.money.recorded, '10.00');
    ids.sale = held.id; ids.payment = paid.payments[0].id;
  });

  for (const value of [undefined, 'true']) {
    it(`with POS_RECORDING ${value === undefined ? 'unset' : `set to "${value}"`}, every write route answers 409 and nothing in the database changes`, async () => {
      await start(value === undefined ? {} : { POS_RECORDING: value });
      assert.match(server.log(), /Recording sales and accounts: OFF/);
      assert.deepEqual(is(await api('GET', '/api/sales/recording', undefined, staffToken), 200), { recording: 'off' });
      const before_ = await fingerprint();
      const accepted = [];
      for (const route of WRITES) {
        const r = await api(route.method, address(route.url), { confirm: true, note: 'Synthetic: switch test', reason: 'Synthetic', amount: '1.00', method: 'CASH', client_request_id: `pos14r-off-${route.url.length}` });
        if (r.status !== 409 || r.body?.code !== 'RECORDING_OFF') accepted.push(`${route.method} ${route.url} -> ${r.status} ${r.text.slice(0, 120)}`);
        assert.equal((await api(route.method, address(route.url), {}, null)).status, 401, `${route.method} ${route.url} without sign-in`);
      }
      assert.deepEqual(accepted, []);
      // Reading stays possible, and reading changes nothing either.
      for (const route of ROUTES.filter((r) => r.method === 'GET')) {
        const r = await api('GET', address(route.url));
        assert.notEqual(r.body?.code, 'RECORDING_OFF', route.url);
      }
      assert.deepEqual(await fingerprint(), before_);
    });
  }

  it('money recovered and late costs of a cancelled shipment obey the switch too, though the rest of costing was released earlier', async () => {
    await start({ POS_RECORDING: 'on' });
    const shipment = is(await api('POST', '/api/admin/shipments', { reference_number: 'POS14R-CANCEL', source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' }), 201).id;
    is(await api('PATCH', `/api/admin/shipments/${shipment}`, { status: 'CANCELLED', cancellation_reason: 'Synthetic: switch test' }), 200);
    await start({});
    const before_ = await fingerprint();
    for (const [url, body] of [
      ['/api/admin/expenses/1/recoveries', { amount: '1.00' }],
      ['/api/admin/recoveries/1/reverse', { reason: 'Synthetic' }],
      [`/api/admin/shipments/${shipment}/expenses`, { category: 'FREIGHT', treatment: 'SEPARATE', amount: '5.00', currency: 'USD', reference: 'SYN-1', after_cancellation: { incurred_on: '2020-01-01', reason: 'Synthetic' } }],
    ]) {
      const r = await api('POST', url, body);
      assert.deepEqual([r.status, r.body?.code], [409, 'RECORDING_OFF'], `${url} ${r.text}`);
    }
    assert.deepEqual(await fingerprint(), before_);
  });

  it('a staff account is answered the same on the routes it may use, and is still refused the owner\'s', async () => {
    await start({});
    const sale = await api('POST', `/api/sales/${ids.sale}/payments`, { client_request_id: 'pos14r-staff', method: 'CASH', amount: '1.00' }, staffToken);
    assert.deepEqual([sale.status, sale.body.code, sale.body.error], [409, 'RECORDING_OFF', 'Recording sales and accounts is switched off on this system. Nothing was saved.']);
    assert.equal((await api('POST', `/api/payments/${ids.payment}/refund`, {}, staffToken)).status, 403);
  });

  it('switching it on again lets the same sale be paid: the switch holds nothing back afterwards', async () => {
    await start({ POS_RECORDING: 'on' });
    assert.match(server.log(), /Recording sales and accounts: ON/);
    const seen = is(await api('GET', `/api/sales/${ids.sale}`), 200);
    const paid = is(await api('POST', `/api/sales/${ids.sale}/payments`, { client_request_id: 'pos14r-pay-2', method: 'CASH', amount: '5.00', entries_seen: seen.entry_count }), 201);
    assert.equal(paid.money.recorded, '15.00');
  });
});
