'use strict';
// ARCH-POS-01 (POS-5): sales tax locations and effective-dated rates, on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos01_tax.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Sales and tax records can never
// be deleted, so the suite works in its own database named <that name>_t_pos01 and drops it.
// Every rate, place and figure here is invented. None of them is a real tax rate or rule.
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
const { taxedByRate } = require('../sales/totals');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const PROFILE = process.env.CHITRAKALA_SCHEMA_PROFILE;
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const NAME = `${BASE_DB}_t_pos01`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos5owner', password: password() };
const STAFF = { username: 'pos5seller', password: password() };

let db; let server; let ownerToken; let staffToken; let today; let tomorrow; let yesterday;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos5-request-${next()}`;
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

// ─── synthetic configuration, inventory and sales ──────────────────────────
const locationBody = (extra = {}) => ({ name: `Synthetic venue ${next()}`, kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests', ...extra });
const rateBody = (extra = {}) => ({ state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented for testing', ...extra });
const mkLocation = async (extra) => is(await owner('POST', '/api/admin/tax/locations', locationBody(extra)), 201);
const addRate = async (location, extra) => is(await owner('POST', `/api/admin/tax/locations/${location.id}/rates`, rateBody(extra)), 201);
const mkRated = async (location = {}, rate = {}) => addRate(await mkLocation(location), rate);
const readLocation = async (id) => is(await owner('GET', '/api/admin/tax/locations'), 200).locations.find((l) => l.id === id);

async function mkUnit(price = '100.00') {
  const id = `pos5-art-${next()}`;
  await q("INSERT INTO artworks (id, title, category, price, price_usd) VALUES ($1, $2, 'warli-art', 5000, $3)", [id, `POS5 ${id}`, price]);
  const u = await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [id]);
  return { id: u.id, artwork: id };
}
const unitLine = (unit, extra = {}) => ({ line_type: 'UNIT', physical_inventory_id: unit.id, ...extra });
const custom = (price, extra = {}) => ({ line_type: 'CUSTOM', title: 'Synthetic work', unit_price: price, ...extra });
const cart = (location, lines, extra = {}) => ({ client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: location && location.id, lines, ...extra });
// Carts of typed custom items are the owner's to make; holding, paying and completing them is anyone's who sells.
const draft = async (location, lines, extra, token = ownerToken) => is(await api('POST', '/api/sales', cart(location, lines, extra), token), 201);
const hold = (sale, body = {}) => api('POST', `/api/sales/${sale.id}/hold`, body);
const held = async (location, lines, extra, token) => is(await hold(await draft(location, lines, extra, token)), 200);
const read = async (sale) => is(await api('GET', `/api/sales/${sale.id}`), 200);
async function completeSale(sale) {
  await q(`INSERT INTO payments (sale_id, kind, method, amount, status, client_request_id, received_at, verified_by, verified_at, created_by)
           VALUES ($1, 'PAYMENT', 'CASH', $2, 'VERIFIED', $3, now(), 'pos5seller', now(), 'pos5seller')`, [sale.id, sale.total, requestId()]);
  return is(await api('POST', `/api/sales/${sale.id}/complete`), 200);
}
const past = (location, extra = {}) => ({
  client_request_id: requestId(), sale_date: '2021-03-04', already_reported: true, tax_location_id: location && location.id,
  state_tax: '4.00', local_tax: '1.00', lines: [custom('100.00')], payments: [{ method: 'CASH', amount: '105.00' }], ...extra,
});
const figures = (s) => [s.taxable_total, s.state_tax_total, s.local_tax_total, s.tax_total, s.total];
const rates = (s) => [s.state_rate, s.local_rate];

describe('POS-5: sales tax locations and rates', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 8 });
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos5-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    ({ today, tomorrow, yesterday } = await one(`SELECT d::text AS today, (d + 1)::text AS tomorrow, (d - 1)::text AS yesterday
                                                  FROM (SELECT (now() AT TIME ZONE 'America/New_York')::date AS d) x`));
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

  it('nothing is preloaded: no location and no rate exists until the owner enters one', async () => {
    assert.equal(await count('tax_locations'), 0);
    assert.equal(await count('tax_rates'), 0);
    assert.deepEqual(is(await api('GET', '/api/tax-locations'), 200), { locations: [] });
  });

  it('only the owner configures tax; staff see where they can sell, not the history', async () => {
    const place = await mkRated();
    const attempts = [
      ['GET', '/api/admin/tax/locations'], ['POST', '/api/admin/tax/locations', locationBody()],
      ['PUT', `/api/admin/tax/locations/${place.id}`, locationBody()], ['POST', `/api/admin/tax/locations/${place.id}/rates`, rateBody()],
      ['PUT', `/api/admin/tax/rates/${place.rates[0].id}`, rateBody({ state_rate_percent: '0' })],
    ];
    const before = [await count('tax_locations'), await count('tax_rates'), await count('sales_audit')];
    for (const [method, url, body] of attempts) {
      is(await api(method, url, body), 403, 'OWNER_ONLY', `staff ${method} ${url}`);
      is(await api(method, url, body, null), 401, null, `anonymous ${method} ${url}`);
    }
    assert.deepEqual([await count('tax_locations'), await count('tax_rates'), await count('sales_audit')], before);
    const offered = is(await api('GET', '/api/tax-locations'), 200).locations.find((l) => l.id === place.id);
    assert.deepEqual(offered, { id: place.id, name: place.name, kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests',
      rate_today: { state_rate_percent: '5', local_rate_percent: '2' } });
    is(await api('GET', '/api/tax-locations', undefined, null), 401);
    is(await api('POST', '/api/sales', cart(place, [custom('10.00')], { tax_exempt: true, exempt_reference: 'SYN', exempt_document_ref: 'SYN-DOC' })), 403, 'OWNER_ONLY');
    assert.deepEqual((await q("SELECT action, created_by FROM sales_audit WHERE entity LIKE 'tax%' AND entity_id IN ($1, $2) ORDER BY id",
      [String(place.id), String(place.rates[0].id)])).map((r) => `${r.action} ${r.created_by}`).slice(0, 2),
    ['TAX_LOCATION_CREATED pos5owner', 'TAX_RATE_ADDED pos5owner']);
  });

  it('refuses incomplete or impossible locations and rates, and stores nothing', async () => {
    const place = await mkLocation();
    const badLocations = [{ name: ' ' }, { kind: 'ONLINE' }, { state: 'Z' }, { state: 'Z1' }, { delivery_taxable: 'no' }, { delivery_taxable: false, delivery_exception_note: undefined }, { delivery_taxable: false, delivery_exception_note: 'short' }, { county_code: 'x'.repeat(11) }];
    for (const extra of badLocations) is(await owner('POST', '/api/admin/tax/locations', locationBody(extra)), 400, 'INVALID_INPUT', JSON.stringify(extra));
    const badRates = [{ state_rate_percent: undefined }, { local_rate_percent: '' }, { state_rate_percent: '-1' }, { state_rate_percent: '20.0001' },
      { state_rate_percent: '5%' }, { local_rate_percent: '1.23456' }, { effective_from: undefined }, { effective_from: '2026-02-30' },
      { effective_from: '2026-02-01', effective_to: '2026-01-31' }, { source_note: '' }];
    for (const extra of badRates) is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, rateBody(extra)), 400, 'INVALID_INPUT', JSON.stringify(extra));
    is(await owner('POST', '/api/admin/tax/locations/999999/rates', rateBody()), 404, 'UNKNOWN_TAX_LOCATION');
    is(await owner('PUT', '/api/admin/tax/rates/999999', rateBody()), 404, 'UNKNOWN_TAX_RATE');
    assert.equal(await count('tax_rates', 'tax_location_id = $1', [place.id]), 0);
    const edge = await addRate(place, { state_rate_percent: '20', local_rate_percent: '0' });
    assert.deepEqual([edge.rates[0].state_rate_percent, edge.rates[0].local_rate_percent], ['20', '0']);
  });

  it('a location never has two rates for one day, also when two are saved at the same moment', async () => {
    const place = await mkRated({}, { effective_from: '2030-01-01', effective_to: '2030-12-31' });
    for (const [from, to] of [['2030-06-01', '2030-06-30'], ['2029-01-01', '2030-01-01'], ['2030-12-31', null], ['2029-01-01', null]]) {
      is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, rateBody({ effective_from: from, effective_to: to })), 409, 'RATE_OVERLAP', `${from}..${to}`);
    }
    await addRate(place, { effective_from: '2031-01-01', effective_to: '2031-06-30' });
    const other = await mkLocation();
    for (let round = 0; round < 3; round++) {
      const body = rateBody({ effective_from: `204${round}-01-01`, effective_to: `204${round}-12-31` });
      const answers = await Promise.all([1, 2].map(() => owner('POST', `/api/admin/tax/locations/${other.id}/rates`, body)));
      assert.deepEqual(answers.map((r) => r.status).sort(), [201, 409], answers.map((r) => r.text).join(' | '));
    }
    assert.equal(await count('tax_rates', 'tax_location_id = $1', [other.id]), 3);
  });

  it('a sale is never held without a location, an active location and a rate in force that day', async () => {
    const bare = await mkLocation();
    const gap = await mkRated({}, { effective_from: '2020-01-01', effective_to: yesterday });
    const future = await mkRated({}, { effective_from: tomorrow });
    const retired = await mkRated();
    is(await owner('PUT', `/api/admin/tax/locations/${retired.id}`, { ...locationBody({ name: retired.name }), active: false }), 200);
    assert.equal(is(await api('GET', '/api/tax-locations'), 200).locations.some((l) => l.id === retired.id), false);
    for (const place of [bare, gap, future]) {
      const sale = await draft(place, [custom('10.00')]);
      assert.deepEqual([sale.tax_status, sale.tax_total], ['NOT_CONFIGURED', '0.00']);
      is(await hold(sale), 409, 'NO_TAX_RATE', place.name);
      assert.equal((await read(sale)).status, 'DRAFT');
    }
    is(await api('POST', '/api/sales', cart(retired, [custom('10.00')])), 400, 'UNKNOWN_TAX_LOCATION');
    const none = await draft(null, [custom('10.00')]);
    is(await hold(none), 400, 'TAX_LOCATION_REQUIRED');
    is(await hold(none, { tax_location_id: retired.id }), 400, 'UNKNOWN_TAX_LOCATION');
  });

  it('tax is rounded once on the discounted taxable total; lines and the state and local parts add up to it', async () => {
    const place = await mkRated({ delivery_taxable: false }, { state_rate_percent: '5.125', local_rate_percent: '1.375' });
    const units = [await mkUnit('33.33'), await mkUnit('33.33'), await mkUnit('33.34')];
    const sale = await held(place, [
      unitLine(units[0], { discount_amount: '3.34', discount_reason: 'synthetic' }), unitLine(units[1]), unitLine(units[2]),
      custom('0.05', { quantity: 3 }), { line_type: 'DELIVERY', unit_price: '12.00' },
    ], { ship_to: { state: 'WY' } }, ownerToken);
    // taxable 100.00 - 3.34 + 0.15 = 96.81; at 6.5% = 6.29265 -> 6.29; state 5.125% = 4.9615… -> 4.96; local is the rest
    assert.deepEqual(figures(sale), ['96.81', '4.96', '1.33', '6.29', '115.10']);
    assert.equal(sale.lines.reduce((t, l) => t + Math.round(Number(l.tax_amount) * 100), 0), 629);
    assert.equal(sale.lines.find((l) => l.line_type === 'DELIVERY').tax_amount, '0.00');
    assert.deepEqual([...rates(sale), sale.county_code, sale.tax_date, sale.tax_status], ['0.051250', '0.013750', '999', today, 'FIXED']);
    assert.equal(sale.tax_rate_id, place.rates[0].id);

    const taxedDelivery = await mkRated({ delivery_taxable: true });
    const delivered = await held(taxedDelivery, [custom('10.00'), { line_type: 'DELIVERY', unit_price: '5.00' }], { ship_to: { state: 'WY' } });
    assert.deepEqual(figures(delivered), ['15.00', '0.75', '0.30', '1.05', '16.05']);

    // Half a cent goes up, and a sale discounted to nothing carries no tax.
    const half = await held(await mkRated({}, { state_rate_percent: '5', local_rate_percent: '0' }), [custom('0.10')]);
    assert.deepEqual(figures(half), ['0.10', '0.01', '0.00', '0.01', '0.11']);
    const free = await held(place, [custom('9.99', { discount_amount: '9.99', discount_reason: 'synthetic' })], {}, ownerToken);
    assert.deepEqual(figures(free), ['0.00', '0.00', '0.00', '0.00', '0.00']);
  });

  it('the arithmetic holds for a thousand random carts: to the cent, never a negative part', () => {
    let seed = 12345;
    const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    for (let round = 0; round < 1000; round++) {
      const lines = Array.from({ length: 1 + random(6) }, () => {
        const quantity = 1 + random(3); const unitMinor = random(500000);
        return { quantity, unitMinor, discountMinor: random(quantity * unitMinor + 1), taxable: random(5) > 0 };
      });
      const percent = (n) => `0.${String(n).padStart(6, '0')}`;
      const t = taxedByRate(lines, { stateRate: percent(random(100000)), localRate: percent(random(100000)), exempt: false });
      assert.equal(t.lines.reduce((a, l) => a + l.taxMinor, 0), t.tax);
      assert.equal(t.stateTax + t.localTax, t.tax);
      assert.ok(t.stateTax >= 0 && t.localTax >= 0 && t.lines.every((l) => l.taxMinor >= 0 && (l.taxable || l.taxMinor === 0)));
      assert.equal(t.total, t.subtotal - t.discount + t.tax);
    }
  });

  it('a new rate ends the old one; sales already fixed keep their figures and later sales use the new rate', async () => {
    const place = await mkRated();
    const before = await draft(place, [custom('100.00')]);
    assert.deepEqual([before.tax_status, before.tax_total], ['ESTIMATE', '7.00']);
    const changed = await addRate(place, { state_rate_percent: '6', local_rate_percent: '3', effective_from: today });
    assert.deepEqual(changed.rates.map((r) => [r.effective_from, r.effective_to, r.state_rate_percent]), [['2020-01-01', yesterday, '5'], [today, null, '6']]);
    const after = is(await hold(before), 200);
    assert.deepEqual([...figures(after), ...rates(after)], ['100.00', '6.00', '3.00', '9.00', '109.00', '0.060000', '0.030000']);
    const completed = await completeSale(after);

    // A further change from today would rewrite what that sale used: refused. From tomorrow it is accepted.
    is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, rateBody({ state_rate_percent: '7', effective_from: today })), 409);
    const later = await addRate(place, { state_rate_percent: '8', local_rate_percent: '4', effective_from: tomorrow });
    assert.deepEqual(later.rates.map((r) => [r.effective_to, r.used_by_sales]), [[yesterday, 0], [today, 1], [null, 0]]);
    const still = await held(place, [custom('100.00')]);
    assert.deepEqual(rates(still), ['0.060000', '0.030000'], 'today still has the rate of today');
    assert.deepEqual(figures(await read(completed)), figures(completed));
  });

  it('a rate that sales have used cannot be rewritten; an unused one can be corrected', async () => {
    const place = await mkRated();
    const rate = place.rates[0];
    const put = (id, extra) => owner('PUT', `/api/admin/tax/rates/${id}`, rateBody({ effective_to: null, ...extra }));
    is(await put(rate.id, { state_rate_percent: '4.5' }), 200, null, 'unused: a typing mistake is corrected');
    const sale = await held(place, [custom('100.00')]);
    for (const extra of [{ state_rate_percent: '5' }, { state_rate_percent: '4.5', local_rate_percent: '1' }, { state_rate_percent: '4.5', effective_from: '2021-01-01' }]) {
      is(await put(rate.id, extra), 409, 'RATE_IN_USE', JSON.stringify(extra));
    }
    is(await put(rate.id, { state_rate_percent: '4.5', effective_to: yesterday }), 409, 'RATE_IN_USE', 'cannot end before the sale that used it');
    const ended = is(await put(rate.id, { state_rate_percent: '4.5', effective_to: today, source_note: 'invented, corrected note' }), 200);
    assert.deepEqual([ended.rates[0].effective_to, ended.rates[0].source_note], [today, 'invented, corrected note']);
    await assert.rejects(q('UPDATE tax_rates SET state_rate = 0.01 WHERE id = $1', [rate.id]), /POS01: sales have used this rate/);

    const moved = (extra) => owner('PUT', `/api/admin/tax/locations/${place.id}`, { ...locationBody({ name: place.name }), active: true, ...extra });
    for (const extra of [{ state: 'ZZ' }, { state: 'ON' }]) is(await moved(extra), 400, 'INVALID_INPUT', JSON.stringify(extra)); // United States only
    for (const extra of [{ state: 'VT' }, { county_code: '111' }, { kind: 'STORE' }]) is(await moved(extra), 409, 'LOCATION_IN_USE', JSON.stringify(extra));
    assert.equal(is(await moved({ name: 'Synthetic renamed', delivery_taxable: true }), 200).name, 'Synthetic renamed');
    assert.deepEqual(figures(await read(sale)), figures(sale));
    await assert.rejects(q('UPDATE sales SET state_rate = 0.01 WHERE id = $1', [sale.id]), /POS01: the tax basis of a held sale cannot change/);
  });

  it('a rate change and a sale at the same moment never leave a sale pointing at different figures', async () => {
    for (let round = 0; round < 6; round++) {
      const place = await mkRated();
      const sale = await draft(place, [custom('100.00')]);
      const calls = [
        () => hold(sale),
        () => owner('PUT', `/api/admin/tax/rates/${place.rates[0].id}`, rateBody({ state_rate_percent: '9', effective_to: null })),
      ];
      if (round % 2) calls.reverse();
      await Promise.all(calls.map((c) => c()));
    }
    const wrong = await q(`SELECT s.id FROM sales s JOIN tax_rates r ON r.id = s.tax_rate_id
                            WHERE s.status <> 'CANCELLED' AND (s.state_rate <> r.state_rate OR s.local_rate <> r.local_rate)`);
    assert.deepEqual(wrong, []);
  });

  it('a held sale keeps its figures when its location is retired, and can still be completed', async () => {
    const place = await mkRated();
    const sale = await held(place, [custom('100.00')]);
    is(await owner('PUT', `/api/admin/tax/locations/${place.id}`, { ...locationBody({ name: place.name }), active: false }), 200);
    const done = await completeSale(sale);
    assert.deepEqual([done.status, ...figures(done)], ['COMPLETED', ...figures(sale)]);
  });

  it('an exempt sale carries no tax, keeps the rate it was held under and needs a reference', async () => {
    const place = await mkRated();
    is(await owner('POST', '/api/sales', cart(place, [custom('100.00')], { tax_exempt: true })), 400, 'INVALID_INPUT');
    const sale = await held(place, [custom('100.00')], { tax_exempt: true, exempt_reference: 'SYN-CERT-1', exempt_document_ref: 'SYN-DOC-1' }, ownerToken);
    assert.deepEqual([...figures(sale), sale.tax_exempt, sale.exempt_reference, ...rates(sale)],
      ['0.00', '0.00', '0.00', '0.00', '100.00', true, 'SYN-CERT-1', '0.050000', '0.020000']);
    await assert.rejects(q('UPDATE sales SET tax_exempt = false, exempt_reference = NULL WHERE id = $1', [sale.id]), /POS01: the tax basis/);
    assert.equal((await completeSale(sale)).tax_total, '0.00');
  });

  it('a location saved earlier with a code that is not a US state can still be retired, but no new one can be made', async () => {
    const place = await mkLocation();
    await q("UPDATE tax_locations SET state = 'ZZ' WHERE id = $1", [place.id]);
    const kept = locationBody({ name: place.name, state: 'ZZ' });
    assert.equal(is(await owner('PUT', `/api/admin/tax/locations/${place.id}`, { ...kept, active: false }), 200).active, false);
    is(await owner('POST', '/api/admin/tax/locations', locationBody({ state: 'ZZ' })), 400, 'INVALID_INPUT');
    is(await owner('PUT', `/api/admin/tax/locations/${place.id}`, { ...kept, state: 'ON', active: false }), 400, 'INVALID_INPUT');
  });

  it('a delivery is taxed at its destination: the state must be given and match, and a delivery rate needs a delivery', async () => {
    const venue = await mkRated();
    const elsewhere = await mkRated({ kind: 'DELIVERY', state: 'VT', delivery_taxable: true }, { state_rate_percent: '1', local_rate_percent: '0' });
    const delivery = [custom('100.00'), { line_type: 'DELIVERY', unit_price: '10.00' }];
    is(await hold(await draft(venue, delivery)), 409, 'DELIVERY_DESTINATION_REQUIRED');
    is(await hold(await draft(venue, delivery, { ship_to: { state: 'vt' } })), 409, 'DELIVERY_STATE_MISMATCH');
    is(await hold(await draft(elsewhere, [custom('100.00')])), 409, 'DELIVERY_LOCATION_WITHOUT_DELIVERY');
    const sale = await held(elsewhere, delivery, { ship_to: { state: 'vt', postal: '00000' } });
    assert.deepEqual(figures(sale), ['110.00', '1.10', '0.00', '1.10', '111.10']);
  });

  it('a past sale keeps the tax actually collected, whatever the rates say now or later', async () => {
    const place = await mkRated();
    is(await owner('POST', '/api/sales/historical', past(null)), 400, 'TAX_LOCATION_REQUIRED');
    is(await owner('POST', '/api/sales/historical', past(place, { state_tax: '20.01', local_tax: '0', payments: [{ method: 'CASH', amount: '120.01' }] })), 400, 'TAX_TOO_HIGH');
    is(await owner('POST', '/api/sales/historical', past(place, { local_tax: '20.01', payments: [{ method: 'CASH', amount: '124.01' }] })), 400, 'TAX_TOO_HIGH');
    const sale = is(await owner('POST', '/api/sales/historical', past(place)), 201);
    // The rate on that day would have given 7.00; 5.00 is what was collected, and it is what is kept.
    assert.deepEqual([...figures(sale), ...rates(sale), sale.tax_status], ['100.00', '4.00', '1.00', '5.00', '105.00', null, null, 'AS_COLLECTED']);
    is(await owner('POST', '/api/sales/historical', past(await mkLocation())), 201, null, 'no rate is needed to record what was collected');

    is(await owner('PUT', `/api/admin/tax/rates/${place.rates[0].id}`, rateBody({ state_rate_percent: '12', effective_to: null })), 200, null, 'past sales do not use the rate');
    assert.deepEqual(figures(await read(sale)), figures(sale));
    const exempt = is(await owner('POST', '/api/sales/historical', past(null, {
      tax_exempt: true, exempt_reference: 'SYN-CERT-2', exempt_document_ref: 'SYN-DOC-2', state_tax: '0', local_tax: '0', payments: [{ method: 'CASH', amount: '100.00' }],
    })), 201);
    assert.deepEqual([exempt.tax_total, exempt.tax_exempt], ['0.00', true]);
    is(await api('POST', '/api/sales/historical', past(place)), 403, 'OWNER_ONLY');
  });

  // A sale set aside yesterday. The server clock cannot be moved, so the held state is written as the sales code writes it.
  async function heldYesterday(place, extra = {}, token = ownerToken) {
    const sale = await draft(place, [custom('100.00')], extra, token);
    await q(`UPDATE sales s SET status = 'OPEN', state_rate = r.state_rate, local_rate = r.local_rate, county_code = l.county_code,
                              tax_rate_id = r.id, tax_date = $3, version = s.version + 1
               FROM tax_rates r JOIN tax_locations l ON l.id = r.tax_location_id WHERE s.id = $1 AND r.id = $2`, [sale.id, place.rates[0].id, yesterday]);
    return read(sale);
  }
  const pay = (sale) => q(`INSERT INTO payments (sale_id, kind, method, amount, status, client_request_id, received_at, verified_by, verified_at, created_by)
                           VALUES ($1, 'PAYMENT', 'CASH', $2, 'VERIFIED', $3, now(), 'pos5seller', now(), 'pos5seller')`, [sale.id, sale.total, requestId()]);
  const complete = (sale, body, token = staffToken) => api('POST', `/api/sales/${sale.id}/complete`, body, token);
  const accept = { accept_held_tax_rate: true, reason: 'synthetic: accountant to confirm the timing' };
  const reconciliation = async () => is(await owner('GET', '/api/admin/tax/reconciliation'), 200).sales;

  it('a rate that changed since the sale was held stops completion until the owner accepts the held figures', async () => {
    const place = await mkRated();
    const sale = await heldYesterday(place);
    assert.equal(sale.tax_rate_changed, false);
    await pay(sale);
    await addRate(place, { state_rate_percent: '6', local_rate_percent: '3', effective_from: today });
    const waiting = await read(sale);
    assert.deepEqual([waiting.tax_rate_changed, ...figures(waiting)], [true, ...figures(sale)]);

    const stopped = is(await complete(sale), 409, 'TAX_RATE_CHANGED');
    assert.deepEqual([stopped.held, stopped.current, stopped.total], [
      { state_rate_percent: '5', local_rate_percent: '2' }, { state_rate_percent: '6', local_rate_percent: '3' }, '107.00']);
    is(await complete(sale, undefined, ownerToken), 409, 'TAX_RATE_CHANGED', 'the owner is asked too');
    is(await complete(sale, accept), 403, 'OWNER_ONLY');
    is(await complete(sale, { accept_held_tax_rate: true }, ownerToken), 400, 'INVALID_INPUT');
    const still = await read(sale);
    assert.deepEqual([still.status, still.money.verified, ...figures(still)], ['OPEN', '107.00', ...figures(sale)]);

    const done = is(await complete(sale, accept, ownerToken), 200);
    assert.deepEqual([done.status, done.tax_date, ...figures(done), ...rates(done)], ['COMPLETED', yesterday, ...figures(sale), '0.050000', '0.020000']);
    assert.deepEqual(done.tax_flags, ['RATE_CHANGED_ACCEPTED']);
    const audit = await one("SELECT details, created_by FROM sales_audit WHERE sale_id = $1 AND action = 'TAX_RATE_CHANGE_ACCEPTED'", [sale.id]);
    assert.deepEqual([audit.created_by, audit.details.reason, audit.details.current.state_rate_percent], ['pos5owner', accept.reason, '6']);
    assert.deepEqual((await reconciliation()).find((s) => s.id === sale.id).reasons, ['RATE_CHANGED_ACCEPTED']);
  });

  it('a rate that ran out also stops completion; unchanged percentages and exempt sales do not', async () => {
    const ended = await mkRated();
    const orphan = await heldYesterday(ended);
    await pay(orphan);
    is(await owner('PUT', `/api/admin/tax/rates/${ended.rates[0].id}`, rateBody({ effective_to: yesterday })), 200);
    assert.equal(is(await complete(orphan), 409, 'TAX_RATE_CHANGED').current, null);

    const renewed = await mkRated();
    const same = await heldYesterday(renewed);
    await pay(same);
    await addRate(renewed, { effective_from: today });
    assert.deepEqual(is(await complete(same), 200).tax_flags, []);

    const place = await mkRated();
    const exempt = await heldYesterday(place, { tax_exempt: true, exempt_reference: 'SYN-CERT-3', exempt_document_ref: 'SYN-DOC-3' }, ownerToken);
    await pay(exempt);
    await addRate(place, { state_rate_percent: '6', effective_from: today });
    assert.equal(is(await complete(exempt), 200).tax_total, '0.00');
  });

  it('past sales without a location or county are flagged for tax reconciliation', async () => {
    const noTax = { state_tax: '0', local_tax: '0', payments: [{ method: 'CASH', amount: '100.00' }] };
    const enter = async (body) => is(await owner('POST', '/api/sales/historical', body), 201);
    const nowhere = await enter(past(null, noTax));
    const noCounty = await enter(past(await mkRated({ county_code: null })));
    const complete_ = await enter(past(await mkRated()));
    assert.deepEqual([nowhere.tax_flags, noCounty.tax_flags, complete_.tax_flags], [['MISSING_LOCATION'], ['MISSING_COUNTY'], []]);
    const listed = await reconciliation();
    assert.deepEqual([nowhere, noCounty, complete_].map((s) => (listed.find((x) => x.id === s.id) || {}).reasons), [['MISSING_LOCATION'], ['MISSING_COUNTY'], undefined]);
    assert.deepEqual(Object.keys(listed[0]).sort(), ['channel', 'id', 'reasons', 'sale_date', 'tax_total', 'total']);
    is(await api('GET', '/api/admin/tax/reconciliation'), 403, 'OWNER_ONLY');
  });

  it('an exemption needs a document reference: an identifier, never a link or path, shown only to the owner', async () => {
    const place = await mkRated();
    const exemptCart = (document) => cart(place, [custom('100.00')], { tax_exempt: true, exempt_reference: 'SYN-CERT-4', exempt_document_ref: document });
    for (const document of [undefined, '', 'ab', 'https://example.invalid/a.pdf', '../certificate', 'C:\\scans\\a.pdf', 'two words', 'x'.repeat(101)]) {
      is(await owner('POST', '/api/sales', exemptCart(document)), 400, 'INVALID_INPUT', String(document));
    }
    is(await owner('POST', '/api/sales/historical', past(null, { tax_exempt: true, exempt_reference: 'SYN', state_tax: '0', local_tax: '0', payments: [{ method: 'CASH', amount: '100.00' }] })), 400, 'INVALID_INPUT');
    const sale = is(await owner('POST', '/api/sales', exemptCart('SYN-DOC-4.v2')), 201);
    assert.equal(sale.exempt_document_ref, 'SYN-DOC-4.v2');
    const held_ = is(await hold(sale), 200);
    assert.equal('exempt_document_ref' in held_, false);
    assert.equal('exempt_document_ref' in await read(sale), false);
    assert.equal(is(await owner('GET', `/api/sales/${sale.id}`), 200).exempt_document_ref, 'SYN-DOC-4.v2');
    await assert.rejects(q('UPDATE sales SET exempt_document_ref = $2 WHERE id = $1', [sale.id, 'SYN-OTHER']), /POS01: the tax basis/);
  });
});
