'use strict';
// ARCH-INV-10 Staging Gate 1 — full shipment/inventory lifecycle rehearsal + negative tests.
// Node built-in runner: node --test server/tests/arch_inv10_shipment_lifecycle.test.js
//
// SAFETY: this suite spawns the REAL backend (server.js) and drives it over HTTP. The backend's
// startup runs idempotent DDL, default-row inserts, a categories upsert and (on an empty users table)
// creates the default admin. It therefore refuses to run unless DATABASE_URL points at a loopback
// database whose name starts with "chitrakala_scratch_". Anything else => the suite is skipped.
// Create such a database from a schema-only copy; never point this at dev, staging or production.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');

// ── isolation gate ──────────────────────────────────────────────────────────
function gate() {
  try {
    const u = new URL(process.env.DATABASE_URL || '');
    const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
    const name = u.pathname.slice(1);
    if (!loopback) return 'DATABASE_URL host is not loopback';
    if (!/^chitrakala_scratch_[a-z0-9_]+$/.test(name)) return `database "${name}" is not a chitrakala_scratch_* database`;
    return null;
  } catch { return 'DATABASE_URL missing or invalid'; }
}
const SKIP = gate();

const RUN = crypto.randomBytes(3).toString('hex');
const TAG = `G1${RUN}`;               // fixture prefix (kept short: artworks.id is VARCHAR(50))
const ADMIN_PW = crypto.randomBytes(12).toString('hex');
const JWT = crypto.randomBytes(24).toString('hex');

let pool; let server; let base; let token; let serverLog = '';

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej);
});
async function q(sql, params = []) { return (await pool.query(sql, params)).rows; }

async function api(method, url, body, auth = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, body: json };
}

const TABLES = ['artworks', 'artwork_sizes', 'shipments', 'shipment_items', 'physical_inventory',
  'inventory_movements', 'order_requests', 'order_request_items'];
async function snap() {
  const out = {};
  for (const t of TABLES) {
    const r = await q(`SELECT count(*)::int n, coalesce(md5(string_agg(x::text,'|' ORDER BY x::text)),'') h FROM "${t}" x`);
    out[t] = `${r[0].n}:${r[0].h}`;
  }
  return out;
}
// Runs a request that must be rejected and asserts it changed nothing in any inventory/order table.
async function rejected(expectStatus, method, url, body, expectCode) {
  const before = await snap();
  const r = await api(method, url, body);
  assert.equal(r.status, expectStatus, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  if (expectCode) assert.equal(r.body.code, expectCode);
  assert.deepEqual(await snap(), before, `rejected ${method} ${url} left partial changes`);
  return r;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function mkArtwork(title, sizes, extra = {}) {
  await sleep(5); // artwork ids are art-<Date.now()>
  const r = await api('POST', '/api/artworks', {
    title: `${TAG} ${title}`, category: 'g1-test', description: 'Synthetic staging gate fixture artwork',
    status: 'IN_STOCK', sizes, ...extra,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const movements = (piId) => q('SELECT * FROM inventory_movements WHERE physical_inventory_id = $1 ORDER BY id', [piId]);
const movTypes = async (piId) => (await movements(piId)).map(m => m.movement_type);
async function piStatus(id) { return (await q('SELECT status FROM physical_inventory WHERE id=$1', [id]))[0].status; }

describe('ARCH-INV-10 Staging Gate 1 — lifecycle rehearsal', { skip: SKIP || false }, () => {
  const S = {};   // shared state across the ordered lifecycle

  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const who = (await q('SELECT current_database() d, inet_server_addr()::text a'))[0];
    assert.match(who.d, /^chitrakala_scratch_/);
    // Identity marker: seeded directly BEFORE the backend starts; the backend must see it.
    S.markerId = `${TAG}-MARKER`;
    await q(`INSERT INTO artworks (id, title, category, status, created_at, updated_at)
             VALUES ($1,$2,'g1-test','NEEDS_REVIEW',now(),now())`, [S.markerId, `${TAG} identity marker`]);
    // Scratch DB only (gate above): start from an empty users table so startup creates the default
    // admin with THIS run's random password and the suite can be re-run.
    await q('DELETE FROM users');
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      DATABASE_URL: process.env.DATABASE_URL, PORT: String(port), JWT_SECRET: JWT,
      DEFAULT_ADMIN_PASSWORD: ADMIN_PW, NODE_ENV: 'test',
    };
    server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('backend did not start: ' + serverLog.slice(-500))), 40000);
      const onData = (d) => { serverLog += d.toString(); if (serverLog.includes('Server running')) { clearTimeout(t); res(); } };
      server.stdout.on('data', onData); server.stderr.on('data', (d) => { serverLog += d.toString(); });
      server.on('exit', (c) => { clearTimeout(t); rej(new Error('backend exited ' + c + ': ' + serverLog.slice(-500))); });
    });
    // default admin created by startup on the empty scratch users table
    const users = await q('SELECT username FROM users');
    S.adminCreatedByStartup = users.length === 1 && users[0].username === 'admin';
    const login = await api('POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW }, false);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    token = login.body.token;
  });

  after(async () => {
    if (server) { server.removeAllListeners('exit'); server.kill(); }
    if (pool) await pool.end();
  });

  it('backend is bound to the scratch database (marker seen through the API)', async () => {
    const r = await api('GET', '/api/admin/artworks');
    assert.equal(r.status, 200);
    assert.ok(r.body.some(a => a.id === S.markerId), 'backend does not see the marker seeded in the scratch DB');
    assert.equal(S.adminCreatedByStartup, true, 'startup should have created the default admin on an empty users table');
  });

  it('1. creates synthetic artworks with sizes (hidden by default)', async () => {
    S.A = await mkArtwork('Sized A', [{ size: 'Small', price: '1000' }, { size: 'Large', price: '2000' }]);
    S.U = await mkArtwork('Unsized U', []);
    S.U2 = await mkArtwork('Unsized U2 (draft removal)', []);
    S.U3 = await mkArtwork('Unsized U3 (cancelled shipment)', []);
    for (const a of [S.A, S.U, S.U2, S.U3]) assert.equal(a.show_on_website, false);
    const sizes = await q('SELECT id,size_label FROM artwork_sizes WHERE artwork_id=$1 ORDER BY price', [S.A.id]);
    assert.deepEqual(sizes.map(s => s.size_label), ['Small', 'Large']);
    S.sS = sizes[0].id; S.sL = sizes[1].id;
    S.artSnap = await q('SELECT id,status,show_on_website FROM artworks WHERE id = ANY($1) ORDER BY id', [[S.A.id, S.U.id]]);
  });

  it('2-4. DRAFT shipment, items add, PI + CREATED movements, associations', async () => {
    const r = await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-SHIP1`, source_location: 'IN', destination_location: 'US' });
    assert.equal(r.status, 201); assert.equal(r.body.status, 'DRAFT'); S.ship = r.body.id;
    S.sha = (await api('POST', `/api/admin/shipments/${S.ship}/items`, { artwork_id: S.A.id, artwork_size_id: S.sS, quantity: 2 })).body;
    S.shb = (await api('POST', `/api/admin/shipments/${S.ship}/items`, { artwork_id: S.A.id, artwork_size_id: S.sL, quantity: 1 })).body;
    S.shu = (await api('POST', `/api/admin/shipments/${S.ship}/items`, { artwork_id: S.U.id, quantity: 1 })).body;
    for (const x of [S.sha, S.shb, S.shu]) assert.ok(x.shipmentItem.id);
    const pis = await q(`SELECT * FROM physical_inventory WHERE shipment_id=$1 ORDER BY id`, [S.ship]);
    assert.equal(pis.length, 4);
    assert.ok(pis.every(p => p.status === 'PENDING_SHIPMENT'));
    assert.deepEqual(pis.map(p => p.artwork_size_id), [S.sS, S.sS, S.sL, null]);
    assert.deepEqual(pis.map(p => p.artwork_id), [S.A.id, S.A.id, S.A.id, S.U.id]);
    S.u1 = pis[0].id; S.u2 = pis[1].id; S.u3 = pis[2].id; S.u4 = pis[3].id;
    for (const id of [S.u1, S.u2, S.u3, S.u4]) assert.deepEqual(await movTypes(id), ['CREATED']);
  });

  it('negative: wrong artwork/size associations are rejected with no partial change', async () => {
    const add = (b) => ['POST', `/api/admin/shipments/${S.ship}/items`, b];
    await rejected(400, ...add({ artwork_id: S.A.id, quantity: 1 }));                                     // sized, no size
    await rejected(400, ...add({ artwork_id: S.U.id, artwork_size_id: S.sS, quantity: 1 }));              // unsized with size
    await rejected(400, ...add({ artwork_id: S.U2.id, artwork_size_id: S.sL, quantity: 1 }));             // size of another artwork
    await rejected(404, ...add({ artwork_id: `${TAG}-nope`, quantity: 1 }));                              // unknown artwork (status asserted below if differs)
  });

  it('negative: duplicate artwork+size in a shipment is rejected (409)', async () => {
    await rejected(409, 'POST', `/api/admin/shipments/${S.ship}/items`, { artwork_id: S.A.id, artwork_size_id: S.sS, quantity: 1 });
  });

  it('draft item removal deletes its units; movements stay (append-only), invalid ids rejected', async () => {
    const add = await api('POST', `/api/admin/shipments/${S.ship}/items`, { artwork_id: S.U2.id, quantity: 2 });
    assert.equal(add.status, 201);
    const ids = add.body.physicalInventoryRows.map(p => p.id);
    const movBefore = (await q('SELECT count(*)::int n FROM inventory_movements'))[0].n;
    await rejected(404, 'DELETE', `/api/admin/shipments/${S.ship}/items/99999999`);
    const del = await api('DELETE', `/api/admin/shipments/${S.ship}/items/${add.body.shipmentItem.id}`);
    assert.equal(del.status, 200);
    assert.equal((await q('SELECT count(*)::int n FROM physical_inventory WHERE id = ANY($1)', [ids]))[0].n, 0);
    const movAfter = (await q('SELECT count(*)::int n FROM inventory_movements'))[0].n;
    assert.equal(movAfter, movBefore, 'removing a draft item must not delete movement history');
    S.orphanCreated = (await q(`SELECT count(*)::int n FROM inventory_movements WHERE physical_inventory_id IS NULL AND movement_type='CREATED' AND artwork_id=$1`, [S.U2.id]))[0].n;
    assert.equal(S.orphanCreated, 2); // known: FK ON DELETE SET NULL leaves CREATED movements unlinked
  });

  it('5a. invalid / skipped / unknown shipment transitions are rejected with no partial change', async () => {
    const patch = (b) => ['PATCH', `/api/admin/shipments/${S.ship}`, b];
    await rejected(400, ...patch({ status: 'IN_TRANSIT' }));
    await rejected(400, ...patch({ status: 'CUSTOMS' }));
    await rejected(400, ...patch({ status: 'DELIVERED' }));
    await rejected(400, ...patch({ status: 'CLOSED' }));
    await rejected(400, ...patch({ status: 'BOGUS' }));
    await rejected(400, ...patch({ status: 'SHIPPED' }));   // carrier missing
  });

  it('publication safeguard: publishing IN_STOCK with only PENDING units is warned (409), nothing changes', async () => {
    const r = await rejected(409, 'PUT', `/api/artworks/${S.A.id}`, { show_on_website: true });
    assert.equal(r.body.requires_override, true);
    assert.equal((await q('SELECT show_on_website w FROM artworks WHERE id=$1', [S.A.id]))[0].w, false);
  });

  it('5b. DRAFT -> READY_TO_SHIP; one-way; removal blocked; same-status resave is a no-op', async () => {
    const p = (b) => api('PATCH', `/api/admin/shipments/${S.ship}`, b);
    assert.equal((await p({ status: 'READY_TO_SHIP' })).status, 200);
    await rejected(400, 'PATCH', `/api/admin/shipments/${S.ship}`, { status: 'DRAFT' });
    await rejected(400, 'DELETE', `/api/admin/shipments/${S.ship}/items/${S.shb.shipmentItem.id}`);
    const before = await snap();
    assert.equal((await p({ status: 'READY_TO_SHIP' })).status, 200);
    const after = await snap();
    assert.equal(after.physical_inventory, before.physical_inventory);
    assert.equal(after.inventory_movements, before.inventory_movements);
  });

  it('6a. SHIPPED cascades units to IN_TRANSIT with SHIPPED movements; repeating it adds nothing', async () => {
    const p = (b) => api('PATCH', `/api/admin/shipments/${S.ship}`, b);
    assert.equal((await p({ status: 'SHIPPED', carrier: 'DHL' })).status, 200);
    for (const id of [S.u1, S.u2, S.u3, S.u4]) {
      assert.equal(await piStatus(id), 'IN_TRANSIT');
      assert.deepEqual(await movTypes(id), ['CREATED', 'SHIPPED']);
    }
    const before = await snap();
    assert.equal((await p({ status: 'SHIPPED', carrier: 'DHL' })).status, 200);
    assert.deepEqual((await snap()).inventory_movements, before.inventory_movements);
    assert.equal((await q('SELECT count(*)::int n FROM inventory_movements WHERE movement_type=\'SHIPPED\' AND reference_id=$1', [String(S.ship)]))[0].n, 4);
  });

  it('6b. after SHIPPED: cancel/backwards/skip/item changes are rejected', async () => {
    const patch = (b) => ['PATCH', `/api/admin/shipments/${S.ship}`, b];
    await rejected(400, ...patch({ status: 'CANCELLED' }));
    await rejected(400, ...patch({ status: 'DRAFT' }));
    await rejected(400, ...patch({ status: 'READY_TO_SHIP' }));
    await rejected(400, ...patch({ status: 'DELIVERED' }));
    await rejected(400, ...patch({ status: 'CLOSED' }));
    await rejected(400, 'POST', `/api/admin/shipments/${S.ship}/items`, { artwork_id: S.U2.id, quantity: 1 });
    await rejected(400, 'DELETE', `/api/admin/shipments/${S.ship}/items/${S.shu.shipmentItem.id}`);
  });

  it('7. IN_TRANSIT -> CUSTOMS leaves units; DELIVERED cascades to RECEIVED once', async () => {
    const p = (b) => api('PATCH', `/api/admin/shipments/${S.ship}`, b);
    assert.equal((await p({ status: 'IN_TRANSIT' })).status, 200);
    assert.equal((await p({ status: 'CUSTOMS' })).status, 200);
    for (const id of [S.u1, S.u2, S.u3, S.u4]) assert.equal(await piStatus(id), 'IN_TRANSIT');
    assert.equal((await p({ status: 'DELIVERED' })).status, 200);
    for (const id of [S.u1, S.u2, S.u3, S.u4]) {
      assert.equal(await piStatus(id), 'RECEIVED');
      assert.deepEqual(await movTypes(id), ['CREATED', 'SHIPPED', 'RECEIVED']);
    }
    assert.ok((await q('SELECT received_date FROM physical_inventory WHERE id=$1', [S.u1]))[0].received_date);
    const before = await snap();
    assert.equal((await p({ status: 'DELIVERED' })).status, 200);
    assert.deepEqual((await snap()).inventory_movements, before.inventory_movements);
    await rejected(400, 'PATCH', `/api/admin/shipments/${S.ship}`, { status: 'SHIPPED', carrier: 'X' });
    await rejected(400, 'PATCH', `/api/admin/shipments/${S.ship}`, { status: 'CANCELLED' });
  });

  it('8a. invalid unit transitions are rejected with no partial change', async () => {
    const pi = (id, b) => ['PATCH', `/api/admin/physical-inventory/${id}/status`, b];
    await rejected(400, ...pi(S.u1, { status: 'AVAILABLE' }));            // skips INSPECTED
    await rejected(400, ...pi(S.u1, { status: 'RESERVED' }));             // not an admin transition
    await rejected(400, ...pi(S.u1, { status: 'SOLD' }));
    await rejected(400, ...pi(S.u1, { status: 'DAMAGED' }));              // notes required
    await rejected(400, ...pi(S.u1, { status: 'BOGUS' }));
  });

  it('8b. inspection path, DAMAGED needs notes, AVAILABLE; movements recorded', async () => {
    const pi = (id, b) => api('PATCH', `/api/admin/physical-inventory/${id}/status`, b);
    assert.equal((await pi(S.u2, { status: 'INSPECTION_REQUIRED' })).status, 200);
    assert.equal((await pi(S.u2, { status: 'DAMAGED', condition_notes: 'synthetic crack' })).status, 200);
    for (const id of [S.u1, S.u3, S.u4]) {
      assert.equal((await pi(id, { status: 'INSPECTED' })).status, 200);
      assert.equal((await pi(id, { status: 'AVAILABLE' })).status, 200);
    }
    assert.deepEqual(await movTypes(S.u1), ['CREATED', 'SHIPPED', 'RECEIVED', 'INSPECTED', 'ADJUSTED']);
    assert.deepEqual(await movTypes(S.u2), ['CREATED', 'SHIPPED', 'RECEIVED', 'ADJUSTED', 'DAMAGED']);
    await rejected(400, 'PATCH', `/api/admin/physical-inventory/${S.u1}/status`, { status: 'AVAILABLE' }); // repeat
  });

  it('9. publication: allowed once an inspected/available unit exists; omitted flag keeps state; transitions never touched artworks', async () => {
    const pubA = await api('PUT', `/api/artworks/${S.A.id}`, { show_on_website: true });
    assert.equal(pubA.status, 200, JSON.stringify(pubA.body));
    const pubU = await api('PUT', `/api/artworks/${S.U.id}`, { show_on_website: true });
    assert.equal(pubU.status, 200, JSON.stringify(pubU.body));
    const keep = await api('PUT', `/api/artworks/${S.A.id}`, { title: `${TAG} Sized A (renamed)` });
    assert.equal(keep.status, 200);
    const a = (await q('SELECT status, show_on_website FROM artworks WHERE id=$1', [S.A.id]))[0];
    assert.deepEqual(a, { status: 'IN_STOCK', show_on_website: true });
    // artworks untouched by every shipment/unit transition so far apart from the explicit publishes
    assert.deepEqual((await q('SELECT status FROM artworks WHERE id = ANY($1)', [[S.U2.id, S.U3.id]])).map(x => x.status), ['IN_STOCK', 'IN_STOCK']);
    assert.equal((await q('SELECT show_on_website w FROM artworks WHERE id = ANY($1)', [[S.U2.id, S.U3.id]])).some(x => x.w), false);
  });

  it('10-12. order request, reserve, release, re-reserve, duplicate/mismatch rejections', async () => {
    const mk = async (items) => {
      const r = await api('POST', '/api/order-requests', { name: 'Gate One', email: 'g1@example.invalid', items }, false);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return (await api('GET', `/api/admin/order-requests/${r.body.orderRequest.id}`)).body;
    };
    S.o1 = await mk([{ artwork_id: S.A.id, artwork_size_id: S.sS, quantity: 1 }, { artwork_id: S.U.id, quantity: 1 }]);
    S.o2 = await mk([{ artwork_id: S.A.id, artwork_size_id: S.sS, quantity: 1 }]);
    S.o1a = S.o1.items.find(i => i.artwork_id === S.A.id); S.o1u = S.o1.items.find(i => i.artwork_id === S.U.id);
    S.o2a = S.o2.items[0];
    assert.equal(S.o1a.snapshot_price_inr, '1000.00'); assert.equal(S.o1a.artwork_size_id, S.sS);
    const res = (o, item, pi) => ['POST', `/api/admin/order-requests/${o.id}/reserve`, { item_id: item.id, physical_inventory_id: pi }];
    await rejected(400, ...res(S.o1, S.o1a, S.u1));                                 // order not CONFIRMED
    await rejected(400, 'PATCH', `/api/admin/order-requests/${S.o1.id}/status`, { status: 'FULFILLED' }); // NEW cannot fulfil
    for (const o of [S.o1, S.o2]) assert.equal((await api('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'CONFIRMED' })).status, 200);
    await rejected(400, ...res(S.o1, S.o1u, S.u1));                                 // artwork mismatch
    await rejected(400, ...res(S.o2, S.o2a, S.u3));                                 // size mismatch (Large unit, Small line)
    await rejected(409, ...res(S.o2, S.o2a, S.u2));                                 // DAMAGED unit not available
    assert.equal((await api('POST', ...res(S.o1, S.o1a, S.u1).slice(1))).status, 200);
    assert.equal(await piStatus(S.u1), 'RESERVED');
    await rejected(400, ...res(S.o1, S.o1a, S.u1));                                 // line already reserved
    await rejected(409, ...res(S.o2, S.o2a, S.u1));                                 // unit already reserved elsewhere
    // IN_STOCK line without a unit blocks fulfilment, all-or-nothing
    await rejected(400, 'PATCH', `/api/admin/order-requests/${S.o1.id}/status`, { status: 'FULFILLED' });
    assert.equal(await piStatus(S.u1), 'RESERVED');
    // release and re-reserve
    assert.equal((await api('POST', `/api/admin/order-requests/${S.o1.id}/release`, { item_id: S.o1a.id })).status, 200);
    assert.equal(await piStatus(S.u1), 'AVAILABLE');
    await rejected(400, 'POST', `/api/admin/order-requests/${S.o1.id}/release`, { item_id: S.o1a.id });   // not reserved
    assert.equal((await api('POST', ...res(S.o1, S.o1a, S.u1).slice(1))).status, 200);
    assert.equal((await api('POST', ...res(S.o1, S.o1u, S.u4).slice(1))).status, 200);
    assert.deepEqual(await movTypes(S.u1), ['CREATED', 'SHIPPED', 'RECEIVED', 'INSPECTED', 'ADJUSTED', 'RESERVED', 'RESERVATION_RELEASED', 'RESERVED']);
  });

  it('13. legacy unit with NULL size on a sized artwork cannot be reserved ambiguously (SIZE_AMBIGUOUS)', async () => {
    const r = await q(`INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, source, updated_at)
                       VALUES ($1, NULL, 'AVAILABLE', 'g1 legacy fixture', now()) RETURNING id`, [S.A.id]);
    S.legacy = r[0].id;
    // a size-less unit never satisfies a sized line (plain size mismatch)
    await rejected(400, 'POST', `/api/admin/order-requests/${S.o2.id}/reserve`, { item_id: S.o2a.id, physical_inventory_id: S.legacy });
    // legacy size-less LINE + size-less unit on a sized artwork: both NULL is ambiguous, not a match
    const ord = await q(`INSERT INTO order_requests (customer_name, customer_email, status, created_at, updated_at)
                         VALUES ('Legacy G1','legacy-g1@example.invalid','CONFIRMED',now(),now()) RETURNING id`);
    S.legacyOrder = ord[0].id;
    const it2 = await q(`INSERT INTO order_request_items (order_request_id, artwork_id, artwork_size_id, quantity, snapshot_title, snapshot_availability, created_at)
                         VALUES ($1,$2,NULL,1,'legacy line','IN_STOCK',now()) RETURNING id`, [S.legacyOrder, S.A.id]);
    await rejected(409, 'POST', `/api/admin/order-requests/${S.legacyOrder}/reserve`, { item_id: it2[0].id, physical_inventory_id: S.legacy }, 'SIZE_AMBIGUOUS');
  });

  it('14. fulfil -> SOLD; terminal orders are immutable; history intact', async () => {
    const f = await api('PATCH', `/api/admin/order-requests/${S.o1.id}/status`, { status: 'FULFILLED' });
    assert.equal(f.status, 200, JSON.stringify(f.body));
    assert.equal(await piStatus(S.u1), 'SOLD'); assert.equal(await piStatus(S.u4), 'SOLD');
    assert.equal((await movTypes(S.u1)).at(-1), 'SOLD');
    await rejected(409, 'PATCH', `/api/admin/order-requests/${S.o1.id}/status`, { status: 'FULFILLED' });
    await rejected(409, 'PATCH', `/api/admin/order-requests/${S.o1.id}/status`, { status: 'CANCELLED' });
    const o = (await api('GET', `/api/admin/order-requests/${S.o1.id}`)).body;
    assert.deepEqual(o.items.map(i => i.physical_inventory_id).sort(), [S.u1, S.u4].sort());
    // artwork status is NOT auto-changed by selling the last unit
    assert.equal((await q('SELECT status FROM artworks WHERE id=$1', [S.U.id]))[0].status, 'IN_STOCK');
  });

  it('15. movement history is complete, ordered and exposed read-only', async () => {
    const r = await api('GET', `/api/admin/inventory-movements?physical_inventory_id=${S.u1}`);
    assert.equal(r.status, 200);
    const types = r.body.map(m => m.movement_type).reverse();
    assert.deepEqual(types, ['CREATED', 'SHIPPED', 'RECEIVED', 'INSPECTED', 'ADJUSTED', 'RESERVED', 'RESERVATION_RELEASED', 'RESERVED', 'SOLD']);
    const sold = r.body[0];
    assert.equal(sold.reference_type, 'order_request'); assert.equal(sold.reference_id, String(S.o1.id));
    // no mutation routes exist for movements
    for (const m of ['PUT', 'PATCH', 'DELETE', 'POST']) {
      const x = await api(m, `/api/admin/inventory-movements/${sold.id}`, {});
      assert.ok([404, 405].includes(x.status), `${m} movement -> ${x.status}`);
    }
    // append-only across the rest of this suite: remember a fingerprint of existing rows
    S.movFp = (await q(`SELECT id, md5(m::text) h FROM inventory_movements m ORDER BY id`));
  });

  it('16. alerts: sold-out public artworks are DEPLETED; untracked public artwork is UNTRACKED', async () => {
    const n = await api('POST', '/api/artworks', { title: `${TAG} Untracked N`, category: 'g1-test', description: 'Synthetic untracked public artwork', status: 'IN_STOCK', show_on_website: true, sizes: [] });
    assert.equal(n.status, 201, JSON.stringify(n.body));
    S.N = n.body;
    const r = await api('GET', '/api/admin/inventory-alerts');
    assert.equal(r.status, 200);
    const dep = r.body.depleted.map(x => x.artwork_id); const unt = r.body.untracked.map(x => x.artwork_id);
    assert.ok(dep.includes(S.U.id), 'U (all units sold) should be depleted');
    assert.ok(unt.includes(S.N.id), 'N (never tracked) should be untracked');
    assert.ok(!dep.includes(S.N.id));
    const a = r.body.depleted.find(x => x.artwork_id === S.A.id);
    assert.ok(a, 'A/Small is sold+damaged, should be depleted');
    assert.equal(a.sizes.find(s => s.size_id === S.sS).tier, 'DEPLETED');
    assert.equal(a.sizes.find(s => s.size_id === S.sL).tier, 'OK');
  });

  it('17. size integrity: price edit keeps ids and history; removing a referenced size is rejected atomically', async () => {
    const sizesNow = (await q('SELECT id,size_label,price FROM artwork_sizes WHERE artwork_id=$1 ORDER BY price', [S.A.id]));
    const payload = (arr) => ({ sizes: JSON.stringify(arr), title: `${TAG} Sized A (renamed)` });
    // price change on Small keeps id; order snapshot unchanged
    const ok = await api('PUT', `/api/artworks/${S.A.id}`, payload([
      { id: S.sS, size_label: 'Small', price: 1100 }, { id: S.sL, size_label: 'Large', price: 2000 }]));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual((await q('SELECT id FROM artwork_sizes WHERE artwork_id=$1 ORDER BY price', [S.A.id])).map(x => x.id), [S.sS, S.sL]);
    assert.equal((await q('SELECT snapshot_price_inr p, artwork_size_id s FROM order_request_items WHERE id=$1', [S.o1a.id]))[0].p, '1000.00');
    assert.equal((await q('SELECT artwork_size_id s FROM order_request_items WHERE id=$1', [S.o1a.id]))[0].s, S.sS);
    // removing referenced Large (shipment item + unit) is a 409 with nothing changed
    await rejected(409, 'PUT', `/api/artworks/${S.A.id}`, { sizes: JSON.stringify([{ id: S.sS, size_label: 'Small', price: 1100 }]), title: `${TAG} SHOULD NOT SAVE` }, 'SIZE_IN_USE');
    // adding then removing an unreferenced size is fine
    const add = await api('PUT', `/api/artworks/${S.A.id}`, payload([{ id: S.sS, size_label: 'Small', price: 1100 }, { id: S.sL, size_label: 'Large', price: 2000 }, { size_label: 'XL', price: 3000 }]));
    assert.equal(add.status, 200, JSON.stringify(add.body));
    const xl = (await q(`SELECT id FROM artwork_sizes WHERE artwork_id=$1 AND size_label='XL'`, [S.A.id]))[0].id;
    const rm = await api('PUT', `/api/artworks/${S.A.id}`, payload([{ id: S.sS, size_label: 'Small', price: 1100 }, { id: S.sL, size_label: 'Large', price: 2000 }]));
    assert.equal(rm.status, 200);
    assert.equal((await q('SELECT count(*)::int n FROM artwork_sizes WHERE id=$1', [xl]))[0].n, 0);
    assert.ok(sizesNow.length === 2);
  });

  it('18. shipment cancellation (D3, approved 2026-11-28): DRAFT cancel needs a reason, archives its units, then terminal', async () => {
    const r = await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-SHIP2` });
    const id = r.body.id;
    const add = await api('POST', `/api/admin/shipments/${id}/items`, { artwork_id: S.U3.id, quantity: 2 });
    const unitIds = add.body.physicalInventoryRows.map(p => p.id);
    await rejected(400, 'PATCH', `/api/admin/shipments/${id}`, { status: 'CANCELLED' }, 'CANCELLATION_REASON_REQUIRED');
    assert.equal((await api('PATCH', `/api/admin/shipments/${id}`, { status: 'CANCELLED', cancellation_reason: 'gate-1 rehearsal' })).status, 200);
    S.cancelledUnits = (await q('SELECT status FROM physical_inventory WHERE id = ANY($1) ORDER BY id', [unitIds])).map(x => x.status);
    assert.deepEqual(S.cancelledUnits, ['ARCHIVED', 'ARCHIVED']); // units kept, no longer PENDING_SHIPMENT (full D3 coverage: gate3b_customer_ready.test.js)
    for (const st of ['DRAFT', 'READY_TO_SHIP', 'SHIPPED']) await rejected(400, 'PATCH', `/api/admin/shipments/${id}`, { status: st, carrier: 'X' });
    await rejected(400, 'POST', `/api/admin/shipments/${id}/items`, { artwork_id: S.U3.id, quantity: 1 });
    await rejected(400, 'DELETE', `/api/admin/shipments/${id}/items/${add.body.shipmentItem.id}`);
  });

  it('19. order cancellation auto-releases a reserved unit', async () => {
    const created = await api('POST', '/api/order-requests', { name: 'Gate One C', email: 'g1c@example.invalid', items: [{ artwork_id: S.A.id, artwork_size_id: S.sL, quantity: 1 }] }, false);
    assert.equal(created.status, 201);
    const o3 = (await api('GET', `/api/admin/order-requests/${created.body.orderRequest.id}`)).body;
    assert.equal((await api('PATCH', `/api/admin/order-requests/${o3.id}/status`, { status: 'CONFIRMED' })).status, 200);
    assert.equal((await api('POST', `/api/admin/order-requests/${o3.id}/reserve`, { item_id: o3.items[0].id, physical_inventory_id: S.u3 })).status, 200);
    assert.equal(await piStatus(S.u3), 'RESERVED');
    assert.equal((await api('PATCH', `/api/admin/order-requests/${o3.id}/status`, { status: 'CANCELLED' })).status, 200);
    assert.equal(await piStatus(S.u3), 'AVAILABLE');
    assert.equal((await movTypes(S.u3)).at(-1), 'RESERVATION_RELEASED');
    assert.equal((await q('SELECT physical_inventory_id p FROM order_request_items WHERE id=$1', [o3.items[0].id]))[0].p, null);
    assert.equal((await api('PATCH', `/api/admin/order-requests/${S.o2.id}/status`, { status: 'CANCELLED' })).status, 200);
    assert.equal((await api('GET', `/api/admin/order-requests/${S.o2.id}`)).body.status, 'CANCELLED');
    // a cancelled order cannot be reserved or re-opened
    await rejected(409, 'PATCH', `/api/admin/order-requests/${S.o2.id}/status`, { status: 'CONFIRMED' });
    await rejected(400, 'POST', `/api/admin/order-requests/${S.o2.id}/reserve`, { item_id: S.o2a.id, physical_inventory_id: S.u3 });
  });

  it('20. movement history stayed append-only for the whole run and is never rewritten', async () => {
    const now = await q(`SELECT id, md5(m::text) h FROM inventory_movements m ORDER BY id`);
    const lookup = new Map(now.map(r => [r.id, r.h]));
    for (const old of S.movFp) {
      const h = lookup.get(old.id);
      // physical_inventory_id may only change via FK SET NULL (not exercised after step 15)
      assert.equal(h, old.h, `movement ${old.id} was modified after step 15`);
    }
    assert.ok(now.length >= S.movFp.length);
  });
});
