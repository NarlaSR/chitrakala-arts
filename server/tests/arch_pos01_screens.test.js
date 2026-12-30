'use strict';
// ARCH-POS-01 (POS-6): what the sales screens ask of the server: the catalogue search, the sales history search, the
// look before a re-pricing, the duplicate list, and the closed custom-pricing loophole.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos01_screens.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Sales records can never be
// deleted, so the suite works in its own database named <that name>_u_pos01 and drops it. Synthetic data only.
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
const NAME = `${BASE_DB}_u_pos01`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos6owner', password: password() };
const STAFF = { username: 'pos6seller', password: password() };

let db; let server; let ownerToken; let staffToken; let venue; let today; let yesterday; let sized;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos6-request-${next()}`;
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];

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

async function mkArtwork(title, { price = '100.00', status = 'IN_STOCK', sku = null } = {}) {
  const id = `pos6-art-${next()}`;
  await q("INSERT INTO artworks (id, title, category, price, price_usd, status, sku) VALUES ($1, $2, 'warli-art', 5000, $3, $4, $5)", [id, title, price, status, sku]);
  return id;
}
const mkUnit = async (artwork, sizeId = null, status = 'AVAILABLE') =>
  (await one('INSERT INTO physical_inventory (artwork_id, artwork_size_id, status) VALUES ($1, $2, $3) RETURNING id', [artwork, sizeId, status])).id;
const cart = (lines, extra = {}) => ({ client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: venue.id, lines, ...extra });
const unitLine = (id, extra = {}) => ({ line_type: 'UNIT', physical_inventory_id: id, ...extra });
const custom = (price) => ({ line_type: 'CUSTOM', title: 'Synthetic typed item', unit_price: price });
const catalogue = async (query, token) => is(await api('GET', `/api/sales/catalogue${query ? `?q=${encodeURIComponent(query)}` : ''}`, undefined, token), 200);
const history = async (query) => is(await api('GET', `/api/sales?${query}`), 200).sales.map((s) => s.id);

describe('POS-6: the server behind the sales screens', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 6 });
    await q("DELETE FROM pricing_settings WHERE key IN ('fx_rate', 'usd_multiplier')");
    await q("INSERT INTO pricing_settings (key, value) VALUES ('fx_rate', '1'), ('usd_multiplier', '1')");
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos6-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    ({ today, yesterday } = await one("SELECT d::text AS today, (d - 1)::text AS yesterday FROM (SELECT (now() AT TIME ZONE 'America/New_York')::date AS d) x"));
    server = await startServer();
    ownerToken = (await api('POST', '/api/auth/login', OWNER, null)).body.token;
    staffToken = (await api('POST', '/api/auth/login', STAFF, null)).body.token;
    assert.ok(ownerToken && staffToken);
    const place = is(await owner('POST', '/api/admin/tax/locations', { name: 'Synthetic fair', kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests' }), 201);
    venue = is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented' }), 201);
    sized = await mkArtwork('Synthetic sized work', { price: null });
    const small = (await one("INSERT INTO artwork_sizes (artwork_id, size_label, price) VALUES ($1, 'Small', 40) RETURNING id", [sized])).id;
    await mkUnit(sized, small);
    await mkUnit(sized);
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  it('a seller cannot type a price for something that is not in the catalogue', async () => {
    const art = await mkArtwork('Synthetic loophole work', { price: '500.00' });
    const piece = await mkUnit(art);
    const other = await mkUnit(await mkArtwork('Synthetic cheap work', { price: '10.00' }));
    for (const lines of [[custom('1.00')], [unitLine(other), custom('1.00')], [{ line_type: 'DELIVERY', unit_price: '1.00' }]]) {
      is(await api('POST', '/api/sales', cart(lines)), 403, 'PRICE_OVERRIDE_OWNER_ONLY', JSON.stringify(lines));
    }
    const sale = is(await api('POST', '/api/sales', cart([unitLine(other), { line_type: 'DELIVERY', title: 'The big painting', unit_price: '15.00' }])), 201);
    assert.deepEqual(sale.lines.map((l) => l.title), ['Synthetic cheap work', 'Delivery'], 'a seller\'s delivery charge has no wording of its own');
    is(await api('PUT', `/api/sales/${sale.id}`, { ...cart([unitLine(piece), custom('1.00')]), version: sale.version }), 403, 'PRICE_OVERRIDE_OWNER_ONLY');

    // What the owner typed, the seller may sell but not rewrite.
    const theirs = is(await owner('POST', '/api/sales', cart([custom('25.00')])), 201);
    is(await api('PUT', `/api/sales/${theirs.id}`, { ...cart([unitLine(piece)]), version: theirs.version }), 403, 'OWNER_PRICED_DRAFT');
    is(await api('POST', `/api/sales/${theirs.id}/hold`, {}), 200);
    for (const id of [sale.id, theirs.id]) is(await api('POST', `/api/sales/${id}/cancel`, { reason: 'synthetic' }), 200);
  });

  it('a seller cannot sell an artwork that has no catalogue price, at any price or none', async () => {
    const art = await mkArtwork('Synthetic unpriced work', { price: null });
    await q('UPDATE artworks SET price = 0 WHERE id = $1', [art]);
    const piece = await mkUnit(art);
    const order = await mkArtwork('Synthetic unpriced commission', { price: null, status: 'MADE_TO_ORDER' });
    await q('UPDATE artworks SET price = 0 WHERE id = $1', [order]);
    for (const line of [unitLine(piece), unitLine(piece, { unit_price: '1.00' }), { line_type: 'MADE_TO_ORDER', artwork_id: order, unit_price: '1.00' }]) {
      is(await api('POST', '/api/sales', cart([line])), 403, 'PRICE_OVERRIDE_OWNER_ONLY', JSON.stringify(line));
    }
    is(await owner('POST', '/api/sales', cart([unitLine(piece)])), 400, 'PRICE_REQUIRED');

    // The owner prices it; a seller may take the money but not change the cart.
    const theirs = is(await owner('POST', '/api/sales', cart([unitLine(piece, { unit_price: '30.00' })])), 201);
    is(await api('PUT', `/api/sales/${theirs.id}`, { ...cart([unitLine(piece, { unit_price: '1.00' })]), version: theirs.version }), 403, 'OWNER_PRICED_DRAFT');
    assert.equal(is(await api('POST', `/api/sales/${theirs.id}/hold`, {}), 200).total, '32.10');
    is(await api('POST', `/api/sales/${theirs.id}/cancel`, { reason: 'synthetic' }), 200);
  });

  it('a cancelled sale still shows what was on it, and its pieces are free again', async () => {
    const first_ = await mkUnit(await mkArtwork('Synthetic dropped from the cart'));
    const kept = await mkUnit(await mkArtwork('Synthetic Marigold'));
    const sale = is(await api('POST', '/api/sales', cart([unitLine(first_)])), 201);
    const edited = is(await api('PUT', `/api/sales/${sale.id}`, { ...cart([unitLine(kept)]), version: sale.version }), 200);
    is(await api('POST', `/api/sales/${edited.id}/hold`, {}), 200);
    const gone = is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 200);
    assert.deepEqual([gone.lines.map((l) => [l.title, l.unit_price]), gone.total], [[['Synthetic Marigold', '100.00']], '107.00']);

    const [row] = is(await api('GET', '/api/sales?q=marigold&status=CANCELLED'), 200).sales;
    assert.deepEqual([row.id, row.items, row.line_count], [sale.id, 'Synthetic Marigold', 1]);
    assert.deepEqual(await history('q=dropped'), [], 'a line taken out of the cart is not part of the sale');

    assert.equal((await one('SELECT status FROM physical_inventory WHERE id = $1', [kept])).status, 'AVAILABLE');
    assert.equal((await catalogue('marigold')).artworks[0].units[0].on_sale_id, null);
    const again = is(await api('POST', '/api/sales', cart([unitLine(kept)])), 201);
    is(await api('POST', `/api/sales/${again.id}/cancel`, { reason: 'synthetic' }), 200);
  });

  it('the catalogue search offers what can be sold, at catalogue prices, with no cost figure', async () => {
    const art = await mkArtwork('Synthetic Peacock', { price: '120.00', sku: 'SYN-PEA-1' });
    const piece = await mkUnit(art);
    await mkUnit(art, null, 'SOLD');
    const made = await mkArtwork('Synthetic commission', { price: '80.00', status: 'MADE_TO_ORDER' });
    const gone = await mkArtwork('Synthetic sold out');
    await mkUnit(gone, null, 'SOLD');

    for (const query of ['peacock', 'SYN-PEA', String(piece), `#${piece}`]) {
      const found = (await catalogue(query)).artworks.find((a) => a.artwork_id === art);
      assert.ok(found, query);
      assert.deepEqual([found.price, found.units.map((u) => u.id), found.made_to_order], ['120.00', [piece], false]);
    }
    const all = (await catalogue('')).artworks;
    assert.ok(all.some((a) => a.artwork_id === made && a.made_to_order && a.units.length === 0));
    assert.ok(!all.some((a) => a.artwork_id === gone));
    const sizes = all.find((a) => a.artwork_id === sized);
    assert.deepEqual(sizes.units.map((u) => [u.size_label, u.price, u.size_missing]), [['Small', '40.00', false], [null, null, true]]);
    assert.ok(!/cost|price_inr|multiplier|fx_/i.test(JSON.stringify(all)));
    assert.deepEqual((await catalogue('100%')).artworks, [], 'a search is plain text, not a pattern');

    const draft = is(await api('POST', '/api/sales', cart([unitLine(piece)])), 201);
    assert.equal((await catalogue('peacock')).artworks[0].units[0].on_sale_id, draft.id);
    is(await api('GET', '/api/sales/catalogue', undefined, null), 401);
  });

  it('past and current sales are found by number, customer, work, piece or payment reference', async () => {
    const piece = await mkUnit(await mkArtwork('Synthetic Lotus', { sku: 'SYN-LOT-9' }));
    const sale = is(await api('POST', '/api/sales', cart([unitLine(piece)], { customer: { name: 'Synthetic Visitor', phone: '555-0100', email: 'visitor@example.test' } })), 201);
    is(await api('POST', `/api/sales/${sale.id}/hold`, {}), 200);
    is(await api('POST', `/api/sales/${sale.id}/payments`, { client_request_id: requestId(), method: 'ZELLE', amount: '107.00', reference: 'SYN ZZ 42' }), 201);
    for (const query of [`#${sale.id}`, 'synthetic visitor', '555-0100', 'visitor@', 'lotus', 'SYN-LOT', 'synzz42', String(piece)]) {
      assert.ok((await history(`q=${encodeURIComponent(query)}`)).includes(sale.id), query);
    }
    assert.deepEqual(await history('q=nothing-like-this'), []);
    assert.deepEqual(await history('q=visitor&status=OPEN'), [sale.id]);
    assert.deepEqual(await history('q=visitor&status=COMPLETED'), []);
    const [row] = is(await api('GET', '/api/sales?q=lotus'), 200).sales;
    assert.deepEqual([row.items, row.sale_date, row.line_count], ['Synthetic Lotus', today, 1]);
  });

  it('the owner can look at what a new rate would do before applying it', async () => {
    const place = is(await owner('POST', '/api/admin/tax/locations', { name: 'Synthetic hall', kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests' }), 201);
    const rate = (state, local, from) => ({ state_rate_percent: state, local_rate_percent: local, effective_from: from, source_note: 'invented' });
    const rated = is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, rate('5', '2', '2020-01-01')), 201);
    const sale = is(await owner('POST', '/api/sales', cart([custom('100.00')], { tax_location_id: place.id })), 201);
    await q(`UPDATE sales s SET status = 'OPEN', state_rate = r.state_rate, local_rate = r.local_rate, county_code = l.county_code,
                              tax_rate_id = r.id, tax_date = $3, version = s.version + 1
               FROM tax_rates r JOIN tax_locations l ON l.id = r.tax_location_id WHERE s.id = $1 AND r.id = $2`, [sale.id, rated.rates[0].id, yesterday]);
    is(await api('POST', `/api/sales/${sale.id}/payments`, { client_request_id: requestId(), method: 'CASH', amount: '50.00' }), 201);
    is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, rate('6', '3', today)), 201);
    const before_ = await one('SELECT total, state_rate, version FROM sales WHERE id = $1', [sale.id]);
    const look = is(await owner('POST', `/api/sales/${sale.id}/reprice`, { preview: true }), 200);
    assert.deepEqual(look, {
      held: { state_rate_percent: '5', local_rate_percent: '2', tax_total: '7.00', total: '107.00', to_collect: '57.00' },
      current: { state_rate_percent: '6', local_rate_percent: '3', tax_total: '9.00', total: '109.00', to_collect: '59.00' },
      collected: '50.00', below_collected: false,
    });
    assert.deepEqual(await one('SELECT total, state_rate, version FROM sales WHERE id = $1', [sale.id]), before_, 'looking changes nothing');
    is(await api('POST', `/api/sales/${sale.id}/reprice`, { preview: true }), 403, 'OWNER_ONLY');
  });

  it('a waiting duplicate is shown to the owner beside the entry it resembles', async () => {
    const piece = await mkUnit(await mkArtwork('Synthetic twice paid'));
    const sale = is(await api('POST', '/api/sales', cart([unitLine(piece)])), 201);
    is(await api('POST', `/api/sales/${sale.id}/hold`, {}), 200);
    const pay = (extra) => api('POST', `/api/sales/${sale.id}/payments`, { client_request_id: requestId(), method: 'CASH', amount: '10.00', ...extra });
    is(await pay(), 201);
    is(await pay({ duplicate_evidence: 'synthetic: two separate notes' }), 202);
    const request = is(await owner('GET', '/api/admin/payments/duplicates'), 200).requests.find((r) => r.sale_id === sale.id);
    assert.deepEqual([request.status, request.sale_total, request.sale_status, request.matched.map((m) => [m.method, m.amount, m.created_by])],
      ['PENDING', '107.00', 'OPEN', [['CASH', '10.00', 'pos6seller']]]);
  });
});
