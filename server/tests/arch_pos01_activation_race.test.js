'use strict';
// ARCH-POS-01 (POS-8): turning sales recording on while someone fulfils a website request the older way.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos01_activation_race.test.js
//
// Whichever comes first wins and the other sees it: a fulfilment that began before the activation commits first and the
// activation waits for it; one that begins during the activation waits and is then refused. Nothing slips between the
// two. Activation is permanent, so every scenario works in its own database named <that name>_w_race<n>, dropped after.
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Synthetic data only.
const { describe, it } = require('node:test');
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
const OWNER = { username: 'racer', password: crypto.randomBytes(12).toString('hex') };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const settled = (promise) => { const state = { done: false }; promise.then(() => { state.done = true; }, () => { state.done = true; }); return state; };

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

// One scratch database and one backend for the duration of `work`.
async function scenario(n, work) {
  const url = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${BASE_DB}_w_race${n}`; return u.toString(); })();
  const builder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: url }, encoding: 'utf8', timeout: 120000 });
  const built = builder(['--profile', PROFILE]);
  assert.equal(built.status, 0, built.stderr);
  const db = new Pool({ connectionString: url, max: 8 });
  db.on('error', () => {});
  let child;
  try {
    const q = async (sql, params = []) => (await db.query(sql, params)).rows;
    const one = async (sql, params) => (await q(sql, params))[0];
    await q("DELETE FROM pricing_settings WHERE key IN ('fx_rate', 'usd_multiplier')");
    await q("INSERT INTO pricing_settings (key, value) VALUES ('fx_rate', '1'), ('usd_multiplier', '1')");
    await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', ['race-admin', OWNER.username, await bcrypt.hash(OWNER.password, 10), 'admin']);
    const venue = (await one("INSERT INTO tax_locations (name, kind, state, county_code, delivery_taxable, created_by) VALUES ('Race venue', 'VENUE', 'TX', '121', true, 'synthetic') RETURNING id")).id;
    await q("INSERT INTO tax_rates (tax_location_id, state_rate, local_rate, effective_from, created_by) VALUES ($1, 0.0625, 0.02, '2020-01-01', 'synthetic')", [venue]);

    const port = await freePort();
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      DATABASE_URL: url, PORT: String(port), JWT_SECRET: crypto.randomBytes(24).toString('hex'), NODE_ENV: 'test', POS_RECORDING: 'on', ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) };
    child = spawn(process.execPath, ['server.js'], { cwd: SERVER, env });
    let log = '';
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`backend did not start: ${log.slice(-400)}`)), 40000);
      child.stdout.on('data', (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } });
      child.stderr.on('data', (d) => { log += d.toString(); });
      child.on('exit', (c) => { clearTimeout(t); rej(new Error(`backend exited ${c}: ${log.slice(-400)}`)); });
    });
    child.removeAllListeners('exit');
    const base = `http://127.0.0.1:${port}`;
    const login = await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(OWNER) })).json();
    const api = async (method, url_, body) => {
      const r = await fetch(base + url_, { method, headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: r.status, body: json, text };
    };
    // A confirmed US request holding a reserved piece, fulfilled the older way.
    let seq = 0;
    const request = async () => {
      seq += 1;
      const art = `race-art-${seq}`;
      await q("INSERT INTO artworks (id, title, category, status, show_on_website, price, price_usd) VALUES ($1, $2, 'warli-art', 'IN_STOCK', true, 5000, '100.00')", [art, `Race ${art}`]);
      const unit = (await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [art])).id;
      const order = (await one("INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('Synthetic Buyer', 'buyer@example.invalid', 'CONFIRMED') RETURNING id")).id;
      const item = (await one("INSERT INTO order_request_items (order_request_id, artwork_id, quantity, snapshot_title, snapshot_price_usd, snapshot_availability) VALUES ($1, $2, 1, 'Race piece', '100.00', 'IN_STOCK') RETURNING id", [order, art])).id;
      const reserved = await api('POST', `/api/admin/order-requests/${order}/reserve`, { item_id: item, physical_inventory_id: unit });
      assert.equal(reserved.status, 200, reserved.text);
      return { order, unit };
    };
    const state = async (r) => ({ order: (await one('SELECT status FROM order_requests WHERE id = $1', [r.order])).status, unit: (await one('SELECT status FROM physical_inventory WHERE id = $1', [r.unit])).status });
    const fulfil = (r) => api('PATCH', `/api/admin/order-requests/${r.order}/status`, { status: 'FULFILLED' });
    const activate = () => api('POST', '/api/sales/activation', { confirm: true, note: 'Synthetic: race test' });
    await work({ db, q, one, api, request, state, fulfil, activate });
  } finally {
    if (child) child.kill();
    await db.end();
    const dropped = builder(['--drop']);
    assert.equal(dropped.status, 0, dropped.stderr);
  }
}

describe('POS-8: activation racing the older fulfilment', () => {
  it('a fulfilment already under way finishes first; the activation waits for it and then applies to everything after', async () => {
    await scenario(1, async ({ db, q, one, request, state, fulfil, activate }) => {
      const r = await request();
      const under = await db.connect();
      try {
        await under.query('BEGIN');
        await under.query("UPDATE order_requests SET status = 'FULFILLED' WHERE id = $1", [r.order]); // the older way, not yet committed
        const asked = activate();
        const wait = settled(asked);
        await pause(800);
        assert.equal(wait.done, false, 'activation waits for the fulfilment under way');
        assert.ok((await one("SELECT count(*)::int n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).n >= 1, 'and is visibly waiting on the lock');
        await under.query('COMMIT');
      } finally { under.release(); }
      const done = await (async () => { const a = await activate(); return a; })();
      assert.ok([200, 201].includes(done.status), done.text);
      assert.equal((await q('SELECT 1 FROM pos_activation')).length, 1);
      assert.equal((await state(r)).order, 'FULFILLED', 'the fulfilment that began before is kept');
      // From now on it needs a sale.
      const later = await request();
      const refused = await fulfil(later);
      assert.deepEqual([refused.status, refused.body.code, (await state(later)).order], [409, 'SALE_REQUIRED', 'CONFIRMED']);
    });
  });

  it('a fulfilment that begins during the activation waits for it and is then refused, changing nothing', async () => {
    await scenario(2, async ({ db, q, one, request, state, fulfil }) => {
      const r = await request();
      const turning = await db.connect();
      let attempt; let wait;
      try {
        await turning.query('BEGIN');
        await turning.query("SELECT pg_advisory_xact_lock(hashtext('pos01_activation'))");
        await turning.query("INSERT INTO pos_activation (id, activated_by, note) VALUES (1, 'racer', 'Synthetic: race test')"); // not yet committed
        attempt = fulfil(r);
        wait = settled(attempt);
        await pause(800);
        assert.equal(wait.done, false, 'the fulfilment waits for the activation');
        await turning.query('COMMIT');
      } finally { turning.release(); }
      const answer = await attempt;
      assert.deepEqual([answer.status, answer.body.code], [409, 'SALE_REQUIRED'], answer.text);
      assert.deepEqual(await state(r), { order: 'CONFIRMED', unit: 'RESERVED' }, 'nothing was changed');
      assert.equal((await one("SELECT count(*)::int n FROM inventory_movements WHERE physical_inventory_id = $1 AND movement_type = 'SOLD'", [r.unit])).n, 0);
      assert.equal((await q('SELECT 1 FROM pos_activation')).length, 1);
    });
  });

  it('activation and several fulfilments at the same moment: each request is wholly fulfilled or wholly untouched', async () => {
    await scenario(3, async ({ q, request, state, fulfil, activate }) => {
      const rs = [];
      for (let i = 0; i < 6; i += 1) rs.push(await request());
      const [asked, ...answers] = await Promise.all([activate(), ...rs.map((r) => fulfil(r))]);
      assert.ok([200, 201].includes(asked.status), asked.text);
      assert.equal((await q('SELECT 1 FROM pos_activation')).length, 1);
      for (let i = 0; i < rs.length; i += 1) {
        const now = await state(rs[i]);
        if (answers[i].status === 200) assert.deepEqual(now, { order: 'FULFILLED', unit: 'SOLD' }, `request ${i} fulfilled whole`);
        else assert.deepEqual([answers[i].status, answers[i].body.code, now.order, now.unit], [409, 'SALE_REQUIRED', 'CONFIRMED', 'RESERVED'], `request ${i}: ${answers[i].text}`);
      }
      // Whatever the order was, once active a further fulfilment is always refused.
      const after = await request();
      assert.equal((await fulfil(after)).status, 409);
    });
  });
});
