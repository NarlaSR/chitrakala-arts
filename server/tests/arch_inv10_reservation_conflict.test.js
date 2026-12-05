'use strict';
// ARCH-INV-10 Gate 2.1 exception - reservation conflict error handling.
// Run: node --test --test-concurrency=1 server/tests/arch_inv10_reservation_conflict.test.js
//
// A database unique violation (SQLSTATE 23505) on uq_ori_physical_inventory_id raised while reserving a unit
// must reach the client as HTTP 409 (code PI_ALREADY_RESERVED), not 500. Only that exact constraint is mapped.
//
// Part 1 (always runs): wiring check of the reserve route.
// Part 2 (HTTP, needs a scratch DB): spawns the REAL backend (startup runs DDL/default-row writes and creates
//   the default admin on an empty users table), so it is skipped unless DATABASE_URL is a loopback database
//   named chitrakala_scratch_*. The scratch DB must already have migrate_arch_inv08_reservation_constraint.sql
//   applied. Never point this at dev, staging or production.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');

// ── Part 1: wiring ───────────────────────────────────────────────────────────
describe('reserve route: constraint-specific 23505 mapping (wiring)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = src.indexOf("app.post('/api/admin/order-requests/:id/reserve'");
  const end = src.indexOf('app.post(', start + 10);
  const block = src.slice(start, end);

  it('route block found', () => { assert.ok(start > 0 && end > start); });
  it('maps 23505 only together with the exact constraint name, to 409 PI_ALREADY_RESERVED', () => {
    assert.match(block, /error\.code === '23505' && error\.constraint === 'uq_ori_physical_inventory_id'/);
    assert.match(block, /status\(409\)\.json\(\{\s*error: '[^']*already linked[^']*',\s*code: 'PI_ALREADY_RESERVED'/);
  });
  it('does not broadly convert 23505 (exactly one comparison, always paired with the constraint name)', () => {
    assert.equal((block.match(/=== '23505'/g) || []).length, 1);
    assert.equal((block.match(/\.code === '23505' && error\.constraint === /g) || []).length, 1);
  });
  it('keeps the existing contracts: PI_NOT_AVAILABLE 409, unknown errors 500', () => {
    assert.match(block, /error\.code === 'PI_NOT_AVAILABLE' \|\| error\.code === 'SIZE_AMBIGUOUS'/);
    assert.match(block, /status\(500\)\.json\(\{ error: 'Failed to reserve physical inventory' \}\)/);
  });
  it('the constraint mapping comes after the named application errors (they keep priority)', () => {
    assert.ok(block.indexOf("'PI_NOT_AVAILABLE'") < block.indexOf("=== '23505'"));
  });
});

// ── Part 2: HTTP against a scratch DB ────────────────────────────────────────
function gate() {
  try {
    const u = new URL(process.env.DATABASE_URL || '');
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname)) return 'DATABASE_URL host is not loopback';
    if (!/^chitrakala_scratch_[a-z0-9_]+$/.test(u.pathname.slice(1))) return 'database is not a chitrakala_scratch_* database';
    return null;
  } catch { return 'DATABASE_URL missing or invalid'; }
}
const SKIP = gate();

const TAG = 'RC' + crypto.randomBytes(3).toString('hex');
const ADMIN_PW = crypto.randomBytes(12).toString('hex');
const JWT = crypto.randomBytes(24).toString('hex');
const TABLES = ['artworks', 'artwork_sizes', 'shipments', 'shipment_items', 'physical_inventory',
  'inventory_movements', 'order_requests', 'order_request_items'];

let pool; let server; let base; let token; let serverLog = ''; let n = 0;
const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
async function snap() {
  const out = {};
  for (const t of TABLES) {
    const r = await q(`SELECT count(*)::int n, coalesce(md5(string_agg(x::text,'|' ORDER BY x::text)),'') h FROM "${t}" x`);
    out[t] = `${r[0].n}:${r[0].h}`;
  }
  return out;
}
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function api(method, url, body, auth = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, body: json };
}
const mkArtwork = async () => { const id = `${TAG}-A${++n}`; await q(`INSERT INTO artworks (id,title,category,status,created_at,updated_at) VALUES ($1,$2,'rc-test','IN_STOCK',now(),now())`, [id, `${TAG} art ${n}`]); return id; };
const mkUnit = async (aid) => (await q(`INSERT INTO physical_inventory (artwork_id,artwork_size_id,status,source,created_at,updated_at) VALUES ($1,NULL,'AVAILABLE','rc-test',now(),now()) RETURNING id`, [aid]))[0].id;
const mkOrder = async () => (await q(`INSERT INTO order_requests (customer_name,customer_email,status,created_at,updated_at) VALUES ('RC Customer','rc@test.invalid','CONFIRMED',now(),now()) RETURNING id`))[0].id;
const mkItem = async (oid, aid) => (await q(`INSERT INTO order_request_items (order_request_id,artwork_id,artwork_size_id,quantity,snapshot_title,snapshot_availability,created_at) VALUES ($1,$2,NULL,1,'RC item','IN_STOCK',now()) RETURNING id`, [oid, aid]))[0].id;
const reserve = (o, item, unit) => api('POST', `/api/admin/order-requests/${o}/reserve`, { item_id: item, physical_inventory_id: unit });

describe('reserve route: HTTP behaviour on a scratch DB', { skip: SKIP || false }, () => {
  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    assert.match((await q('SELECT current_database() d'))[0].d, /^chitrakala_scratch_/);
    const c = await q(`SELECT pg_get_constraintdef(oid) def FROM pg_constraint WHERE conname='uq_ori_physical_inventory_id' AND conrelid='public.order_request_items'::regclass`);
    assert.equal(c.length, 1, 'scratch DB lacks uq_ori_physical_inventory_id: apply migrate_arch_inv08_reservation_constraint.sql to the scratch DB first');
    assert.equal(c[0].def, 'UNIQUE (physical_inventory_id)');
    await q('DELETE FROM users'); // scratch only (gate above): startup creates the default admin with this run's password
    const port = await freePort(); base = `http://127.0.0.1:${port}`;
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      DATABASE_URL: process.env.DATABASE_URL, PORT: String(port), JWT_SECRET: JWT, DEFAULT_ADMIN_PASSWORD: ADMIN_PW, NODE_ENV: 'test' };
    server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('backend did not start: ' + serverLog.slice(-400))), 40000);
      const on = (d) => { serverLog += d.toString(); if (serverLog.includes('Server running')) { clearTimeout(t); res(); } };
      server.stdout.on('data', on); server.stderr.on('data', (d) => { serverLog += d.toString(); });
      server.on('exit', (c2) => { clearTimeout(t); rej(new Error('backend exited ' + c2)); });
    });
    const login = await api('POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW }, false);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    token = login.body.token;
  });
  after(async () => {
    if (server) { server.removeAllListeners('exit'); server.kill(); }
    if (pool) await pool.end();
  });

  it('constraint violation (unit AVAILABLE but still linked) -> 409 PI_ALREADY_RESERVED, nothing changes', async () => {
    const a = await mkArtwork(); const u = await mkUnit(a);
    const o1 = await mkOrder(); const o2 = await mkOrder();
    const i1 = await mkItem(o1, a); const i2 = await mkItem(o2, a);
    assert.equal((await reserve(o1, i1, u)).status, 200);
    await q(`UPDATE physical_inventory SET status='AVAILABLE' WHERE id=$1`, [u]); // simulated corruption: link kept, status reset
    const before = await snap();
    const r = await reserve(o2, i2, u);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'PI_ALREADY_RESERVED');
    assert.match(r.body.error, /already linked to another order request item/);
    assert.doesNotMatch(JSON.stringify(r.body), /uq_ori|duplicate key|23505|constraint|SELECT|UPDATE/i, 'no internals in the response');
    assert.deepEqual(await snap(), before, 'violation left partial changes');
    assert.equal((await q('SELECT status FROM physical_inventory WHERE id=$1', [u]))[0].status, 'AVAILABLE');
    assert.equal((await q('SELECT physical_inventory_id p FROM order_request_items WHERE id=$1', [i2]))[0].p, null);
  });

  it('the database constraint is still enforced (direct SQL still fails with 23505)', async () => {
    const a = await mkArtwork(); const u = await mkUnit(a);
    const o1 = await mkOrder(); const o2 = await mkOrder();
    const i1 = await mkItem(o1, a); const i2 = await mkItem(o2, a);
    await q('UPDATE order_request_items SET physical_inventory_id=$1 WHERE id=$2', [u, i1]);
    await assert.rejects(() => q('UPDATE order_request_items SET physical_inventory_id=$1 WHERE id=$2', [u, i2]),
      (e) => { assert.equal(e.code, '23505'); assert.equal(e.constraint, 'uq_ori_physical_inventory_id'); return true; });
  });

  it('normal duplicate (unit RESERVED) keeps the existing 409 PI_NOT_AVAILABLE contract', async () => {
    const a = await mkArtwork(); const u = await mkUnit(a);
    const o1 = await mkOrder(); const o2 = await mkOrder();
    const i1 = await mkItem(o1, a); const i2 = await mkItem(o2, a);
    assert.equal((await reserve(o1, i1, u)).status, 200);
    const before = await snap();
    const r = await reserve(o2, i2, u);
    assert.equal(r.status, 409); assert.equal(r.body.code, 'PI_NOT_AVAILABLE');
    assert.deepEqual(await snap(), before);
  });

  it('a successful reservation is unaffected (200)', async () => {
    const a = await mkArtwork(); const u = await mkUnit(a);
    const o = await mkOrder(); const i = await mkItem(o, a);
    const r = await reserve(o, i, u);
    assert.equal(r.status, 200); assert.equal(r.body.success, true);
  });
});
