'use strict';
// ARCH-POS-01 (POS-1): authorization boundaries, staff accounts, artwork history protection and CORS on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> node --test --test-concurrency=1 server/tests/arch_pos01_access.test.js
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const safety = require('./helpers/dbTargetSafety');
safety.assertScratchDatabase(); // fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const staffAccounts = require('../scripts/pos/staff-account');

const SERVER = path.join(__dirname, '..');
const JWT = 'pos1-test-jwt-secret-not-used-anywhere-else';
const OWNER = { id: 'pos1-owner', username: 'pos1owner', role: 'admin', password: 'pos1-owner-throwaway-pw' };
const STAFF = { username: 'pos1seller', password: 'pos1-staff-throwaway-pw' };
const DATABASE = decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1));

// Every route without a sign-in, listed on purpose. A new one fails the test until it is added here.
const PUBLIC_ROUTES = [
  'get /api/health', 'get /api/version', 'get /api/health/ready', 'get /api/config/maintenance-mode', 'get /api/config/public-pricing', 'get /api/config/maintenance',
  'post /api/auth/login', 'get /api/images/artworks/:id', 'get /api/images/about', 'get /api/images/logo', 'get /api/artworks',
  'get /api/artworks/:id', 'get /api/categories', 'get /api/categories/:id', 'get /api/contact', 'get /settings',
  'post /api/contact/send-message', 'get /api/settings', 'get /api/about', 'get /api/user/location', 'post /api/order-requests',
].sort();
const STAFF_ROUTES = [
  'get /api/auth/verify', 'get /api/receipts/:id', 'get /api/receipts/:id/pdf', 'get /api/sales', 'get /api/sales/:id', 'get /api/sales/:id/payments/outcome', 'get /api/sales/:id/receipts', 'get /api/sales/activation', 'get /api/sales/catalogue', 'get /api/sales/recording', 'get /api/sales/requests', 'get /api/sales/requests/:id', 'get /api/sales/unfinished', 'get /api/tax-locations',
  'post /api/payments/:id/verify', 'post /api/payments/:id/void', 'post /api/receipts/:id/email', 'post /api/receipts/:id/wording', 'post /api/sales', 'post /api/sales/:id/cancel',
  'post /api/sales/:id/complete', 'post /api/sales/:id/hold', 'post /api/sales/:id/payments', 'post /api/sales/:id/receipts', 'post /api/sales/requests/:id', 'put /api/sales/:id',
];

function registeredRoutes() {
  const server = ['server.js', path.join('sales', 'routes.js')].map((f) => fs.readFileSync(path.join(SERVER, f), 'utf8')).join('\n');
  const routes = [];
  for (const m of server.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]+)\2\s*,\s*([A-Za-z_$][\w$]*)?/g)) {
    const guard = m[4] === 'authenticateToken' ? 'owner' : m[4] === 'authenticateAccount' ? 'account' : 'public';
    routes.push({ method: m[1], url: m[3], guard });
  }
  const invoicing = fs.readFileSync(path.join(SERVER, 'invoicing', 'routes.js'), 'utf8');
  for (const m of invoicing.matchAll(/^\s*route\('(get|post|put|patch|delete)', '([^']+)'/gm)) {
    routes.push({ method: m[1], url: `/api/admin${m[2]}`, guard: 'owner' });
  }
  return routes;
}

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

async function startServer(extraEnv = {}) {
  const port = await freePort();
  let log = '';
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: process.env.DATABASE_URL, PORT: String(port), JWT_SECRET: JWT, NODE_ENV: 'test', POS_RECORDING: 'on', ...extraEnv };
  if (process.env.NODE_OPTIONS) env.NODE_OPTIONS = process.env.NODE_OPTIONS;
  const child = spawn(process.execPath, ['server.js'], { cwd: SERVER, env });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('backend did not start: ' + log.slice(-400))), 40000);
    const on = (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } };
    child.stdout.on('data', on); child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error('backend exited ' + c + ': ' + log.slice(-400))); });
  });
  child.removeAllListeners('exit');
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

async function http(base, method, url, { token, headers = {}, body } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const r = await fetch(base + url, { method: method.toUpperCase(), headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, headers: r.headers };
}
const concrete = (url) => url.replace(/:[A-Za-z_]+/g, '999999');

describe('POS-1 on the real server', () => {
  let pool; let srv; let ownerToken; let staffToken;
  const artworkIds = [];
  const orderIds = [];
  const shipmentIds = [];

  const login = async (username, password) => http(srv.base, 'post', '/api/auth/login', { body: { username, password } });
  const script = (argv, extra = {}) => staffAccounts.run([...argv, '--database', DATABASE], { DATABASE_URL: process.env.DATABASE_URL, ...extra });

  // Artwork images are stored in the database row (image_data), so keeping the row keeps the image.
  async function artwork(suffix) {
    const id = `pos1-${suffix}-${Date.now()}`;
    await pool.query("INSERT INTO artworks (id, title, category, price, image_data, image_mime_type, show_on_website) VALUES ($1, $2, $3, 100, $4, 'image/jpeg', false)",
      [id, `POS1 synthetic ${suffix}`, 'paintings', Buffer.from('synthetic image')]);
    artworkIds.push(id);
    return { id };
  }
  const exists = async (id) => (await pool.query('SELECT 1 FROM artworks WHERE id = $1', [id])).rows.length === 1;
  const remove = (id) => http(srv.base, 'delete', `/api/artworks/${id}`, { token: ownerToken });
  async function inquiry(artworkId, executor = pool) {
    const order = await executor.query("INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('POS1 synthetic', 'pos1@example.test', 'NEW') RETURNING id");
    orderIds.push(order.rows[0].id);
    await executor.query('INSERT INTO order_request_items (order_request_id, artwork_id, quantity, snapshot_title) VALUES ($1, $2, 1, $3)',
      [order.rows[0].id, artworkId, 'POS1 synthetic']);
    return order.rows[0].id;
  }

  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    assert.match((await pool.query('SELECT current_database() d')).rows[0].d, /^chitrakala_scratch_/);
    srv = await startServer();
    await pool.query('DELETE FROM users WHERE username = ANY($1)', [[OWNER.username, STAFF.username]]);
    await pool.query('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)',
      [OWNER.id, OWNER.username, await bcrypt.hash(OWNER.password, 10), OWNER.role]);
    await script(['create', STAFF.username], { STAFF_PASSWORD: STAFF.password });
    const owner = await login(OWNER.username, OWNER.password);
    const staff = await login(STAFF.username, STAFF.password);
    assert.equal(owner.status, 200);
    assert.equal(staff.status, 200);
    assert.equal(staff.body.user.role, 'staff');
    ownerToken = owner.body.token;
    staffToken = staff.body.token;
  });

  after(async () => {
    if (srv) srv.stop();
    if (pool) {
      await pool.query('DELETE FROM physical_inventory WHERE artwork_id = ANY($1)', [artworkIds]);
      await pool.query('DELETE FROM shipment_items WHERE artwork_id = ANY($1)', [artworkIds]);
      await pool.query('DELETE FROM shipments WHERE id = ANY($1)', [shipmentIds]);
      await pool.query('DELETE FROM order_requests WHERE id = ANY($1)', [orderIds]);
      await pool.query('DELETE FROM artworks WHERE id = ANY($1)', [artworkIds]);
      await pool.query('DELETE FROM users WHERE username = ANY($1)', [[OWNER.username, STAFF.username]]);
      await pool.end();
    }
  });

  it('every route is owner-only, staff-capable or on the public list', () => {
    const routes = registeredRoutes();
    assert.ok(routes.filter((r) => r.guard === 'owner').length > 50, 'the route scan found the admin routes');
    assert.deepEqual(routes.filter((r) => r.guard === 'public').map((r) => `${r.method} ${r.url}`).sort(), PUBLIC_ROUTES);
    assert.deepEqual(routes.filter((r) => r.guard === 'account').map((r) => `${r.method} ${r.url}`).sort(), STAFF_ROUTES);
  });

  it('a signed-in staff account is refused by every owner route, and so is a request with no token', async () => {
    const owner = registeredRoutes().filter((r) => r.guard === 'owner');
    for (const r of owner) {
      const asStaff = await http(srv.base, r.method, concrete(r.url), { token: staffToken });
      assert.deepEqual([asStaff.status, asStaff.body && asStaff.body.code], [403, 'OWNER_ONLY'], `staff ${r.method} ${r.url}`);
      const anonymous = await http(srv.base, r.method, concrete(r.url));
      assert.equal(anonymous.status, 401, `anonymous ${r.method} ${r.url}`);
    }
  });

  it('the owner keeps access; both accounts can verify their session', async () => {
    for (const url of ['/api/admin/artworks', '/api/admin/order-requests', '/api/admin/physical-inventory', '/api/admin/shipments', '/api/pricing-settings']) {
      assert.equal((await http(srv.base, 'get', url, { token: ownerToken })).status, 200, url);
    }
    assert.equal((await http(srv.base, 'get', '/api/auth/verify', { token: ownerToken })).body.user.role, 'admin');
    assert.equal((await http(srv.base, 'get', '/api/auth/verify', { token: staffToken })).body.user.role, 'staff');
  });

  it('a staff token cannot be edited into an owner token', async () => {
    const forged = jwt.sign({ id: 'x', username: STAFF.username, role: 'admin' }, 'not-the-server-secret');
    assert.equal((await http(srv.base, 'get', '/api/admin/artworks', { token: forged })).status, 403);
  });

  it('deactivation keeps the account and refuses it at once; reactivation needs a new password', async () => {
    await script(['deactivate', STAFF.username]);
    const row = (await pool.query('SELECT role, password FROM users WHERE username = $1', [STAFF.username])).rows;
    assert.deepEqual(row, [{ role: 'staff_disabled', password: '!deactivated' }]);
    const verify = await http(srv.base, 'get', '/api/auth/verify', { token: staffToken });
    assert.deepEqual([verify.status, verify.body.code], [403, 'ACCOUNT_INACTIVE']);
    assert.equal((await login(STAFF.username, STAFF.password)).status, 401);
    await assert.rejects(script(['reactivate', STAFF.username]), /STAFF_PASSWORD/);
    await script(['reactivate', STAFF.username], { STAFF_PASSWORD: `${STAFF.password}-2` });
    assert.equal((await login(STAFF.username, `${STAFF.password}-2`)).status, 200);
  });

  it('the account script never touches the owner, and only the database that was named', async () => {
    await assert.rejects(script(['deactivate', OWNER.username]), /Nothing was changed/);
    await assert.rejects(script(['create', OWNER.username.toUpperCase()], { STAFF_PASSWORD: STAFF.password }), /already exists/);
    await assert.rejects(script(['create', 'another'], { STAFF_PASSWORD: 'short' }), /STAFF_PASSWORD/);
    await assert.rejects(staffAccounts.run(['list', '--database', 'chitrakala_dev'], { DATABASE_URL: process.env.DATABASE_URL }), /to confirm/);
    assert.equal((await pool.query('SELECT role FROM users WHERE username = $1', [OWNER.username])).rows[0].role, 'admin');
  });

  it('an artwork with an inventory unit is not deleted, and its image stays', async () => {
    const a = await artwork('unit');
    await pool.query("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE')", [a.id]);
    const r = await remove(a.id);
    assert.deepEqual([r.status, r.body.code, r.body.history], [409, 'ARTWORK_HAS_HISTORY', [{ record: 'inventory unit', count: 1 }]]);
    assert.match(r.body.error, /1 inventory unit\b.*Show on Website/);
    const kept = await pool.query('SELECT image_data FROM artworks WHERE id = $1', [a.id]);
    assert.equal(kept.rows[0].image_data.toString(), 'synthetic image');
  });

  it('an artwork named on a website request is not deleted, so the request keeps its artwork', async () => {
    const a = await artwork('inquiry');
    const orderId = await inquiry(a.id);
    assert.equal((await remove(a.id)).status, 409);
    assert.equal((await pool.query('SELECT artwork_id FROM order_request_items WHERE order_request_id = $1', [orderId])).rows[0].artwork_id, a.id);
  });

  it('an artwork on a shipment is not deleted', async () => {
    const a = await artwork('shipment');
    const s = await pool.query('INSERT INTO shipments DEFAULT VALUES RETURNING id');
    shipmentIds.push(s.rows[0].id);
    await pool.query('INSERT INTO shipment_items (shipment_id, artwork_id) VALUES ($1, $2)', [s.rows[0].id, a.id]);
    const r = await remove(a.id);
    assert.deepEqual([r.status, r.body.history], [409, [{ record: 'shipment line', count: 1 }]]);
  });

  it('a request arriving while the artwork is being deleted is seen: the delete waits, then is refused', async () => {
    const a = await artwork('race');
    const client = await pool.connect();
    let pending;
    try {
      await client.query('BEGIN');
      await inquiry(a.id, client);
      pending = remove(a.id);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await client.query('COMMIT');
    } finally { client.release(); }
    assert.equal((await pending).status, 409);
    assert.ok(await exists(a.id));
  });

  it('an artwork with no history is deleted; an unknown one is 404', async () => {
    const a = await artwork('unused');
    assert.equal((await remove(a.id)).status, 200);
    assert.ok(!(await exists(a.id)));
    assert.equal((await remove('pos1-no-such-artwork')).status, 404);
  });

  it('CORS as served: production refuses previews and localhost; staging accepts this project\'s previews', async () => {
    const preview = 'https://chitrakala-arts-git-x-sanjays-projects-7230cec0.vercel.app';
    for (const [name, expected] of [['production', { 'https://www.chitrakala-arts.com': 204, [preview]: 403, 'http://localhost:3000': 403 }],
      ['staging', { [preview]: 204, 'https://other-sanjays-projects-7230cec0.vercel.app': 403 }]]) {
      const s = await startServer({ RAILWAY_ENVIRONMENT_NAME: name });
      try {
        for (const [origin, status] of Object.entries(expected)) {
          const r = await http(s.base, 'options', '/api/artworks', { headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' } });
          assert.equal(r.status, status, `${name} ${origin}`);
          assert.equal(r.headers.get('access-control-allow-origin'), status === 204 ? origin : null);
        }
      } finally { s.stop(); }
    }
  });
});
